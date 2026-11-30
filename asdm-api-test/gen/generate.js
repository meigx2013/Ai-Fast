#!/usr/bin/env node
/**
 * generate.js — 从 gen/domains.json 生成分领域幂等测试脚本 tests/test_<slug>_domain.sh
 * 用法: node gen/generate.js
 * 幂等策略:
 *   GET/HEAD  → 直接调用，断言 HTTP 状态码 + 响应顶层结构（404→SKIP 资源不存在）
 *   写操作    → 默认 GUARDED（ASDM_ALLOW_WRITES=1 才执行）：
 *               POST 唯一性字段注入 __RUN_ID__ / requestId 固定幂等键；
 *               能配对同域 DELETE 的 POST 走「创建→提取ID→删除→再删(幂等)」链；
 *               PUT/PATCH 对默认 ID 更新，404→SKIP；
 *               DELETE 用 DUMMY_ID 校验「删除不存在资源」的幂等语义（200/404 皆可）。
 *   危险接口  → 永久 SKIP（改密码/登出/注册/实例生命周期/清库类/multipart 文件）。
 */
'use strict';
const fs = require('fs');
const path = require('path');

const GEN_DIR = __dirname;
const ROOT = path.resolve(GEN_DIR, '..');
const OUT_DIR = path.join(ROOT, 'tests');
const summary = JSON.parse(fs.readFileSync(path.join(GEN_DIR, 'domains.json'), 'utf8'));

// ===== 常量 =====
const UNIQUE_KEYS = ['email', 'username', 'name', 'displayName', 'title', 'nickname'];
const IDEMPOTENT_KEYS = ['requestId', 'requestID', 'idempotencyKey', 'idempotency-key'];
const DANGER_SEGMENTS = new Set([
  'restart', 'stop', 'start', 'shutdown', 'migrate', 'migration', 'reset',
  'clean', 'purge', 'clear', 'rebuild', 'terminate', 'restore', 'delete-all', 'deleteall', 'cleanup',
]);
// 永久黑名单（写方法）
const HARD_BLACKLIST = [
  { match: a => a.path === '/api/auth/change-password' && a.method === 'POST', why: '修改真实账号密码，禁止自动执行' },
  { match: a => a.path === '/api/auth/logout' && a.method === 'POST', why: '会使当前 JWT 失效，影响后续用例' },
  { match: a => a.path === '/api/auth/register' && a.method === 'POST', why: '创建真实用户且无自清理接口（SIT 注册通常禁用，可用 register-status 预检）' },
];

// ===== 工具函数 =====
function bquote(s) { // 安全嵌入 bash 双引号字符串
  return String(s).replace(/[\\"`$]/g, ' ').replace(/[\r\n]+/g, ' ').trim();
}
function shellSingleQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'";
}
function normalizeSegs(p) {
  return p.split('/').filter(Boolean).map(s => (s.startsWith(':') || s.startsWith('*') ? '*' : s));
}
function pathVarNames(p) { // 提取路径变量名（含 :id\d+ 这类怪变量，取字母数字前缀）
  const out = [];
  for (const seg of p.split('/')) {
    if (seg.startsWith(':')) out.push(seg.slice(1).replace(/[^\w]/g, '') || 'id');
    else if (seg.startsWith('*')) out.push('id');
  }
  return out;
}
function genPathExpr(p, idExprMap) { // 路径变量 → $(path_id xxx) 或 ${DUMMY_ID} 或 ${rid}
  return p.split('/').map(seg => {
    if (!seg) return '';
    if (seg.startsWith(':')) {
      const name = seg.slice(1).replace(/[^\w]/g, '') || 'id';
      if (idExprMap && idExprMap[name] !== undefined) return idExprMap[name];
      return `$(path_id ${name})`;
    }
    if (seg.startsWith('*')) return idExprMap && idExprMap['*'] !== undefined ? idExprMap['*'] : '$(path_id id)';
    return seg;
  }).join('/').replace(/^\/\//, '/');
}
function encodeQuery(api) {
  const ov = QUERY_OVERRIDES[`${api.method} ${api.path}`];
  if (ov !== undefined) return ov;
  if (!api.query || !api.query.length) return '';
  return api.query.map(q => {
    let v = String(q.value);
    if (v === '__PAT__') return `${q.key}=\${PAT}`;
    return `${q.key}=${encodeURIComponent(v)}`;
  }).join('&');
}

// body 唯一性字段注入 __RUN_ID__ 标记；幂等键固定；过期日期字段推远
function markBody(raw) {
  let o;
  try { o = JSON.parse(raw); } catch (e) { return { raw, marked: false }; }
  let marked = false;
  (function walk(x) {
    if (Array.isArray(x)) { x.forEach(walk); return; }
    if (x && typeof x === 'object') {
      for (const k of Object.keys(x)) {
        const v = x[k];
        if (typeof v === 'string' && IDEMPOTENT_KEYS.includes(k)) { x[k] = 'asdm-shell-idem-fixed'; marked = true; }
        else if (typeof v === 'string' && /^(expires?At|expiryAt|expireAt|validUntil)$/i.test(k) && /^\d{4}-\d{2}-\d{2}/.test(v)) {
          const year = parseInt(v.slice(0, 4), 10);
          if (year <= 2030) { x[k] = '2099-01-01T00:00:00'; marked = true; }
        }
        else if (typeof v === 'string' && UNIQUE_KEYS.includes(k) && v && !v.includes('__RUN_ID__')) {
          x[k] = k === 'email' ? `auto___RUN_ID__@example.com` : `${v}__RUN_ID__`;
          marked = true;
        } else walk(v);
      }
    }
  })(o);
  return marked ? { raw: JSON.stringify(o, null, 1), marked: true } : { raw, marked: false };
}

// ===== SIT 服务端校验特判样例修正（key: "METHOD path"，重新生成时稳定生效）=====
// 根因均为 SIT 实测：PAT expiresAt 只接受 epoch 秒且 ≤1 年；users-sso 的 provisionMappings
// 样例 ["string"] 会导致请求体解析失败（服务端期望对象数组，省略该可选字段即可创建成功）
const BODY_OVERRIDES = {
  'POST /api/auth/personal-access-tokens': {
    name: 'example__RUN_ID__',
    expiresAt: '__EXPIRES_AT__',
  },
  'POST /api/users-sso': {
    iamLoginNo: 'auto___RUN_ID__',
    email: 'auto___RUN_ID__@example.com',
    username: 'example__RUN_ID__',
  },
  // SIT 实测：provisionMappings 为 List<ProvisionMapping>，样例 ["string"] 会 400 请求体解析失败；
  // 该字段可选，创建时省略即可（后续单独用 rule-mappings 接口覆盖）
  'POST /api/admin/users': {
    email: 'auto___RUN_ID__@example.com',
    password: 'Admin@123',
    firstName: 'example',
    lastName: 'example',
    status: 1,
  },
  'POST /api/admin/super-admins': {
    // 邮箱需与 POST /api/admin/users 的 auto_<RUN_ID> 区分，否则同一次运行内会 409 Email already exists
    email: 'auto-sa___RUN_ID__@example.com',
    password: 'Admin@123',
    firstName: 'example',
    lastName: 'example',
  },
  // SIT 实测：status 为必填（缺失返回 400 Account status is required）；operations 为对象数组，
  // 样例 ["string"] 会 400 请求体解析失败
  'PUT /api/admin/users/:userId': {
    firstName: 'example',
    lastName: 'example',
    status: 1,
  },
  // SIT 实测：inheritanceMode 仅接受 default / manual / disabled（"string"/INHERIT 均 400）
  'PUT /_api/project/collections/:uid/inheritance-policy': {
    collectionId: '__TEST_COLLECTION_ID__',
    inheritanceMode: 'default',
    confirmReachabilityReconcile: true,
  },
  'POST /_api/project/collections/:uid/inheritance-policy/preview': {
    collectionId: '__TEST_COLLECTION_ID__',
    inheritanceMode: 'default',
    confirmReachabilityReconcile: true,
  },
};

// ===== 查询参数特判（Postman 占位值在 SIT 会被 400 拒绝）=====
// 步骤内容原样写入生成脚本，可包含运行期变量（调用前请确保对应变量有默认值）
const QUERY_OVERRIDES = {
  // scope 仅接受 organization / project，且分别要求 collectionUid / projectUid
  'GET /api/admin/resources': 'scope=organization&collectionUid=${ASDM_TEST_collectionUid:-org-1}&page=0&size=10',
  // collectionId 需为组织数字 ID（"string"/collectionUid 均 404）
  'GET /api/invitations/search-users': 'collectionId=${ASDM_TEST_collectionId:-1}&page=0&size=10',
};


// 生成 body 构造代码块：含 __RUN_ID__ / "__EXPIRES_AT__" / "__DUMMY_ID__" 占位符时用 sed 运行期替换
// （带引号占位符替换为不带引号的数值，保证 JSON 数字类型）
function genBodyBlock(raw, marked) {
  const subs = [];
  if (marked || raw.includes('__RUN_ID__')) subs.push('s|__RUN_ID__|${RUN_ID}|g');
  if (raw.includes('"__EXPIRES_AT__"')) subs.push('s|\\"__EXPIRES_AT__\\"|${EXPIRES_AT}|g');
  if (raw.includes('"__DUMMY_ID__"')) subs.push('s|\\"__DUMMY_ID__\\"|${DUMMY_ID}|g');
  if (raw.includes('"__TEST_COLLECTION_ID__"')) subs.push('s|\\"__TEST_COLLECTION_ID__\\"|${ASDM_TEST_collectionId:-1}|g');
  if (raw.includes('"__TEST_COLLECTION_ID_STR__"')) subs.push('s|\\"__TEST_COLLECTION_ID_STR__\\"|\\"${ASDM_TEST_collectionId:-1}\\"|g');
  if (raw.includes('"__USER_MAPPING_ID__"')) subs.push('s|\\"__USER_MAPPING_ID__\\"|${USER_MAPPING_ID}|g');
  const heredoc = `<<'JSONEOF'\n${raw}\nJSONEOF\n)"`;
  if (!subs.length) return `  local body; body="$(cat ${heredoc}\n`;
  return `  local body; body="$(sed "${subs.join('; ')}" ${heredoc}\n`;
}

// DELETE 幂等校验用的体哑化：数字字面量 → "__DUMMY_ID__"（防误删真实 ID，如 userIds:[1]）
function dummyzeBody(raw) {
  let o;
  try { o = JSON.parse(raw); } catch (e) { return raw; }
  let changed = false;
  (function walk(x) {
    if (Array.isArray(x)) {
      x.forEach((v, i) => {
        if (typeof v === 'number' && isFinite(v)) { x[i] = '__DUMMY_ID__'; changed = true; }
        else walk(v);
      });
      return;
    }
    if (x && typeof x === 'object') {
      for (const k of Object.keys(x)) {
        const v = x[k];
        if (typeof v === 'number' && isFinite(v)) { x[k] = '__DUMMY_ID__'; changed = true; }
        else walk(v);
      }
    }
  })(o);
  return changed ? JSON.stringify(o, null, 1) : raw;
}

// ===== 定制用例（SIT 实测需要多步准备/清理的接口）=====
// key: "METHOD path"。返回完整 bash 函数代码；未命中则走通用生成逻辑。
const CASE_LABEL = (api) => bquote(`${api.method} ${api.path}`);
const CASE_DESC = (api) => bquote((api.desc || '').slice(0, 60));

// 写操作里的 userId 一律使用本次运行创建的临时用户；缺失时退化为 DUMMY_ID（404→SKIP），
// 避免误改真实账号（默认值 1 曾是超级管理员）
const WRITE_USER_ID_EXPR = '${ASDM_TEST_userId:-${DUMMY_ID}}';

const SPECIAL_CASES = {
  // 创建临时用户，记录 userId 供后续用户类用例复用（该接口无删除能力，会残留测试用户）
  'POST /api/admin/users': (api, fn) => {
    const bodyBlock = genBodyBlock(markBody(JSON.stringify(BODY_OVERRIDES['POST /api/admin/users'], null, 1)).raw, true);
    return `# seq${api.seq} ${bquote(api.folder)} | auth=${api.auth}（定制：创建临时用户并注入 ASDM_TEST_userId）
${fn}() {
  local label="${CASE_LABEL(api)} — ${CASE_DESC(api)}"
  writes_allowed "\$label" || return 0
  need_auth jwt "\$label" || return 0
${bodyBlock}  req jwt POST "/api/admin/users" "\$body" ""
  if ! expect_status "\$label" 200; then return 1; fi
  expect_json_top "\$label"
  local rid; rid="\$(extract_id)"
  if [[ -n "\$rid" ]]; then
    export ASDM_TEST_userId="\$rid"
    note "后续 userId 用例使用本次新建临时用户 id=\$rid（该接口无删除能力，SIT 会残留测试用户）"
  else
    note "未能提取新用户 id，后续写类用例将回退 DUMMY_ID：\$(head -c 200 <<<"\$BODY")"
  fi
}
`;
  },

  // 创建超管后立即降级，避免遗留提权账号
  'POST /api/admin/super-admins': (api, fn) => {
    const bodyBlock = genBodyBlock(markBody(JSON.stringify(BODY_OVERRIDES['POST /api/admin/super-admins'], null, 1)).raw, true);
    return `# seq${api.seq} ${bquote(api.folder)} | auth=${api.auth}（定制：创建后立即降级，避免遗留超管）
${fn}() {
  local label="${CASE_LABEL(api)} — ${CASE_DESC(api)}"
  writes_allowed "\$label" || return 0
  need_auth jwt "\$label" || return 0
${bodyBlock}  req jwt POST "/api/admin/super-admins" "\$body" ""
  if ! expect_status "\$label" 200; then return 1; fi
  expect_json_top "\$label"
  local rid; rid="\$(json_get "\$BODY" '.data.userId')"
  [[ -n "\$rid" ]] || rid="\$(extract_id)"
  if [[ -z "\$rid" ]]; then
    note "未能提取新用户 id，请人工核查超管残留：\$(head -c 200 <<<"\$BODY")"
    return 0
  fi
  # 清理：降级刚创建的超管（用户本身无删除接口，会残留为普通用户）
  req jwt POST "/api/admin/super-admins/\${rid}/demote" "" ""
  expect_status "\$label 清理降级" 200 404
}
`;
  },

  // 提升为超管后立即降级，保持环境不变
  'POST /api/admin/super-admins/:userId/promote': (api, fn) => `# seq${api.seq} ${bquote(api.folder)} | auth=${api.auth}（定制：提升后立即降级还原）
${fn}() {
  local label="${CASE_LABEL(api)} — ${CASE_DESC(api)}"
  writes_allowed "\$label" || return 0
  need_auth jwt "\$label" || return 0
  local uid="${WRITE_USER_ID_EXPR}"
  req jwt POST "/api/admin/super-admins/\${uid}/promote" "" ""
  if ! expect_status "\$label" 200 404; then return 1; fi
  if [[ "\$STATUS" == "200" ]]; then
    req jwt POST "/api/admin/super-admins/\${uid}/demote" "" ""
    expect_status "\$label 清理降级" 200 404
  fi
}
`,

  // 超管接口的其余写操作：仅作用于临时用户，避免误改真实账号（默认 userId=1 是超管）
  'POST /api/admin/super-admins/:userId/demote': (api, fn) => `# seq${api.seq} ${bquote(api.folder)} | auth=${api.auth}（定制：仅作用于临时用户）
${fn}() {
  local label="${CASE_LABEL(api)} — ${CASE_DESC(api)}"
  writes_allowed "\$label" || return 0
  need_auth jwt "\$label" || return 0
  req jwt POST "/api/admin/super-admins/${WRITE_USER_ID_EXPR}/demote" "" ""
  expect_status "\$label" 200 404
}
`,
  'POST /api/admin/super-admins/:userId/reset-password': (api, fn) => {
    const bodyBlock = genBodyBlock('{\n  "password": "Admin@123"\n}', false);
    return `# seq${api.seq} ${bquote(api.folder)} | auth=${api.auth}（定制：仅作用于临时用户）
${fn}() {
  local label="${CASE_LABEL(api)} — ${CASE_DESC(api)}"
  writes_allowed "\$label" || return 0
  need_auth jwt "\$label" || return 0
${bodyBlock}  req jwt POST "/api/admin/super-admins/${WRITE_USER_ID_EXPR}/reset-password" "\$body" ""
  expect_status "\$label" 200 404
}
`;
  },

  // 权限保存需要已存在的 mappingId：先建临时 org-admin 映射，保存后删除
  'PUT /api/admin/users/:userId/profile-permission': (api, fn) => {
    const bodyBlock = genBodyBlock(JSON.stringify({
      firstName: 'example',
      lastName: 'example',
      ruleName: 'org-admin',
      collectionId: '__TEST_COLLECTION_ID_STR__',
      projectId: '*',
      accessLevel: 'user',
      mappingId: '__USER_MAPPING_ID__',
    }, null, 1), false);
    return `# seq${api.seq} ${bquote(api.folder)} | auth=${api.auth}（定制：先建角色映射再保存权限）
${fn}() {
  local label="${CASE_LABEL(api)} — ${CASE_DESC(api)}"
  writes_allowed "\$label" || return 0
  need_auth jwt "\$label" || return 0
  local uid="${WRITE_USER_ID_EXPR}"
  if ! asdm_create_user_mapping "\$uid"; then
    log_skip "\$label — 前置角色映射创建失败（userId=\$uid），无法验证权限保存"
    return 0
  fi
  local mid="\$USER_MAPPING_ID"
${bodyBlock}  req jwt PUT "/api/admin/users/\${uid}/profile-permission" "\$body" ""
  local rc=0
  expect_status "\$label" 200 || rc=1
  if [[ "\$rc" == "0" ]]; then expect_json_top "\$label" || rc=1; fi
  # 清理：删除前置角色映射
  asdm_delete_user_mapping "\$uid" "\$mid"
  expect_status "\$label 清理映射" 200 404 || rc=1
  return "\$rc"
}
`;
  },

  // 移除访问本身就是清理动作：不再做配对删除（通用配对会误把返回计数当 userId）
  'POST /api/admin/users/:userId/remove-access': (api, fn) => {
    const bodyBlock = genBodyBlock(JSON.stringify({
      collectionId: '__TEST_COLLECTION_ID_STR__',
      projectId: '*',
    }, null, 1), false);
    return `# seq${api.seq} ${bquote(api.folder)} | auth=${api.auth}（定制：真实作用域，不做配对删除）
${fn}() {
  local label="${CASE_LABEL(api)} — ${CASE_DESC(api)}"
  writes_allowed "\$label" || return 0
  need_auth jwt "\$label" || return 0
${bodyBlock}  req jwt POST "/api/admin/users/${WRITE_USER_ID_EXPR}/remove-access" "\$body" ""
  if ! expect_status "\$label" 200; then return 1; fi
  expect_json_top "\$label"
  note "已移除角色映射条数：\$(json_get "\$BODY" '.data')"
}
`;
  },

  // 创建映射：合法 ruleName=org-admin；清理时用 userId+mappingId（通用配对会把 mappingId 当 userId）
  'POST /api/admin/users/:userId/rule-mappings': (api, fn) => `# seq${api.seq} ${bquote(api.folder)} | auth=${api.auth}（定制：合法角色 + 正确配对清理）
${fn}() {
  local label="${CASE_LABEL(api)} — ${CASE_DESC(api)}"
  writes_allowed "\$label" || return 0
  need_auth jwt "\$label" || return 0
  local uid="${WRITE_USER_ID_EXPR}"
  if ! asdm_create_user_mapping "\$uid"; then
    expect_status "\$label" 200
    return 1
  fi
  expect_status "\$label" 200
  expect_json_top "\$label"
  asdm_delete_user_mapping "\$uid" "\$USER_MAPPING_ID"
  if ! expect_status "\$label 清理删除" 200 404; then return 1; fi
  asdm_delete_user_mapping "\$uid" "\$USER_MAPPING_ID"
  expect_status "\$label 二次删除(幂等)" 200 404
}
`,

  // 更新映射角色：先建临时映射，更新后删除
  'PUT /api/admin/users/:userId/rule-mappings/:mappingId': (api, fn) => {
    const bodyBlock = genBodyBlock(JSON.stringify({ ruleName: 'org-admin', projectId: '*' }, null, 1), false);
    return `# seq${api.seq} ${bquote(api.folder)} | auth=${api.auth}（定制：先建映射再更新）
${fn}() {
  local label="${CASE_LABEL(api)} — ${CASE_DESC(api)}"
  writes_allowed "\$label" || return 0
  need_auth jwt "\$label" || return 0
  local uid="${WRITE_USER_ID_EXPR}"
  if ! asdm_create_user_mapping "\$uid"; then
    log_skip "\$label — 前置角色映射创建失败（userId=\$uid），跳过"
    return 0
  fi
  local mid="\$USER_MAPPING_ID"
${bodyBlock}  req jwt PUT "/api/admin/users/\${uid}/rule-mappings/\${mid}" "\$body" ""
  local rc=0
  expect_status_missing "\$label" 200 404 || rc=1
  asdm_delete_user_mapping "\$uid" "\$mid"
  expect_status "\$label 清理删除" 200 404 || rc=1
  return "\$rc"
}
`;
  },

  // 读 Token 前先确保存在（否则空组织返回 404），读完撤销，保持环境无残留
  'GET /api/v1/collections/:collectionId/open-access-token': (api, fn) => `# seq${api.seq} ${bquote(api.folder)} | auth=${api.auth}（定制：临时创建→读取→撤销）
${fn}() {
  local label="${CASE_LABEL(api)} — ${CASE_DESC(api)}"
  need_auth jwt "\$label" || return 0
  local cid="\${ASDM_TEST_collectionId:-1}"
  if [[ "\$ALLOW_WRITES" != "1" ]]; then
    req jwt GET "/api/v1/collections/\${cid}/open-access-token" "" ""
    expect_read_ok "\$label" 200
    return 0
  fi
  # 前置：组织无 Token 时 GET 会 404，先创建（已存在 409 亦可继续读取）
  req jwt POST "/api/v1/collections/\${cid}/open-access-token" "" ""
  if [[ "\$STATUS" != "200" && "\$STATUS" != "409" ]]; then
    expect_status "\$label 前置创建Token" 200 409
    return 1
  fi
  req jwt GET "/api/v1/collections/\${cid}/open-access-token" "" ""
  if ! expect_read_ok "\$label" 200; then return 1; fi
  # 清理：撤销前置创建的 Token，避免残留
  req jwt DELETE "/api/v1/collections/\${cid}/open-access-token" "" ""
  expect_status "\$label 清理撤销Token" 200 404
}
`,

  // 创建 Token 后按 collectionId 撤销（通用配对逻辑会误用响应里的 tokenId）
  'POST /api/v1/collections/:collectionId/open-access-token': (api, fn) => `# seq${api.seq} ${bquote(api.folder)} | auth=${api.auth}（定制：创建→按 collectionId 撤销→二次撤销幂等）
${fn}() {
  local label="${CASE_LABEL(api)} — ${CASE_DESC(api)}"
  writes_allowed "\$label" || return 0
  need_auth jwt "\$label" || return 0
  local cid="\${ASDM_TEST_collectionId:-1}"
  req jwt POST "/api/v1/collections/\${cid}/open-access-token" "" ""
  if ! expect_status "\$label" 200; then return 1; fi
  expect_json_top "\$label"
  req jwt DELETE "/api/v1/collections/\${cid}/open-access-token" "" ""
  if ! expect_status "\$label 清理删除" 200 404; then return 1; fi
  req jwt DELETE "/api/v1/collections/\${cid}/open-access-token" "" ""
  expect_status "\$label 二次删除(幂等)" 200 404
}
`,

  // 组织合并/移动：临时创建两个组织，避免对真实组织做破坏性操作
  'POST /_api/project/collections/:id/merge': (api, fn) => orgTempPairCase(api, fn, 'merge'),
  'POST /_api/project/collections/:id/merge/preview': (api, fn) => orgTempPairCase(api, fn, 'merge-preview'),
  'POST /_api/project/collections/:id/move': (api, fn) => orgTempPairCase(api, fn, 'move'),
  'POST /_api/project/collections/:id/move/preview': (api, fn) => orgTempPairCase(api, fn, 'move-preview'),

  // 组织同步触发：会批量改名/移除真实组织，默认跳过，需显式 opt-in
  'POST /_api/org-mapping/sync/trigger': (api, fn) => `# seq${api.seq} ${bquote(api.folder)} | auth=${api.auth}（定制：默认跳过，ASDM_ALLOW_HEAVY_SYNC=1 才执行）
${fn}() {
  local label="${CASE_LABEL(api)} — ${CASE_DESC(api)}"
  if [[ "\${ASDM_ALLOW_HEAVY_SYNC:-0}" != "1" ]]; then
    log_skip "\$label — 会触发真实组织/成员同步（可能批量改名/移除），默认跳过；确认影响后设置 ASDM_ALLOW_HEAVY_SYNC=1 启用"
    return 0
  fi
  writes_allowed "\$label" || return 0
  need_auth jwt "\$label" || return 0
  local body; body="{\\"operatorId\\":\${ASDM_SYNC_OPERATOR_ID:-1},\\"syncType\\":\\"\${ASDM_SYNC_TYPE:-ORGANIZATION}\\"}"
  req jwt POST "/_api/org-mapping/sync/trigger" "\$body" ""
  expect_status "\$label" 200
}
`,

  // 重试失败行：需要真实 syncLogId（无同步记录时 404→SKIP），请求体须为对象
  'POST /_api/org-mapping/sync/logs/:syncLogId/retry': (api, fn) => `# seq${api.seq} ${bquote(api.folder)} | auth=${api.auth}（定制：对象请求体 + 无记录时 SKIP）
${fn}() {
  local label="${CASE_LABEL(api)} — ${CASE_DESC(api)}"
  writes_allowed "\$label" || return 0
  need_auth none "\$label" || return 0
  local body; body="{\\"operatorId\\":\${ASDM_SYNC_OPERATOR_ID:-1}}"
  req jwt POST "/_api/org-mapping/sync/logs/\$(path_id syncLogId)/retry" "\$body" ""
  expect_status_missing "\$label" 200 404
}
`,
};

// 组织 merge/move 用例生成器：临时组织对 + 结束后清理
function orgTempPairCase(api, fn, mode) {
  const isMerge = mode.startsWith('merge');
  const isPreview = mode.endsWith('preview');
  const sub = isMerge ? (isPreview ? '/merge/preview' : '/merge') : (isPreview ? '/move/preview' : '/move');
  const createHint = isMerge ? '合并源/目标' : '移动源/目标';
  const moveBack = (!isMerge && !isPreview) ? `
  # 还原：把目标组织移回顶层（避免遗留层级变更）
  req jwt POST "/_api/project/collections/\${tgt}/move" "{\\"newParentId\\":null,\\"includeDescendants\\":true}" "" || true
` : '';
  const payload = isMerge
    ? '"{\\"targetId\\":${tgt}}"'
    : '"{\\"newParentId\\":${src},\\"includeDescendants\\":true}"';
  const pathVar = isMerge ? 'src' : 'tgt';
  return `# seq${api.seq} ${bquote(api.folder)} | auth=${api.auth}（定制：临时组织对，避免破坏真实组织）
${fn}() {
  local label="${CASE_LABEL(api)} — ${CASE_DESC(api)}"
  writes_allowed "\$label" || return 0
  need_auth jwt "\$label" || return 0
  local src tgt
  if ! asdm_create_temp_org; then
    log_skip "\$label — 临时组织创建失败，无法构造${createHint}场景"
    return 0
  fi
  src="\$TEMP_ORG_ID"
  if ! asdm_create_temp_org; then
    log_skip "\$label — 临时组织创建失败，无法构造${createHint}场景"
    asdm_delete_temp_org "\$src"
    return 0
  fi
  tgt="\$TEMP_ORG_ID"
  req jwt POST "/_api/project/collections/\${${pathVar}}${sub}" ${payload} ""
  if ! expect_status "\$label" 200; then
    asdm_delete_temp_org "\$tgt"; asdm_delete_temp_org "\$src"
    return 1
  fi
  expect_json_top "\$label"
${moveBack}  # 清理：删除临时组织（合并后源组织已被软删除，删除返回 404 亦视为已清理）
  asdm_delete_temp_org "\$tgt"
  asdm_delete_temp_org "\$src"
  note "已清理临时组织 src=\$src tgt=\$tgt"
}
`;
}

// POST → DELETE 配对（取公共前缀最大、长度差 ≤1 且 DELETE 尾段为变量）
function findDeletePair(post, deletes) {
  const pn = normalizeSegs(post.path);
  let best = null, bestScore = -1;
  for (const del of deletes) {
    const dn = normalizeSegs(del.path);
    if (dn.length !== pn.length && dn.length !== pn.length + 1) continue;
    if (dn.length === pn.length + 1 && dn[dn.length - 1] !== '*') continue;
    let common = 0;
    while (common < Math.min(pn.length, dn.length) && pn[common] === dn[common]) common++;
    const need = Math.max(2, Math.min(pn.length, dn.length) - 1);
    if (common >= need && common > bestScore) { best = del; bestScore = common; }
  }
  return best;
}

// ===== 用例函数生成 =====
function genCase(api, domain, deletes, fn) {
  const label = bquote(`${api.method} ${api.path}`);
  const desc = bquote((api.desc || '').slice(0, 60));
  const L = (s) => s; // 行收集器占位

  // --- 定制用例（多步准备/清理、请求体需对象结构等）---
  const special = SPECIAL_CASES[`${api.method} ${api.path}`];
  if (special) return special(api, fn);

  // --- login 特判 ---
  if (api.path === '/api/auth/login' && api.method === 'POST') {
    return `# seq${api.seq} ${bquote(api.folder)} | auth=${api.auth}
${fn}() {
  # 登录前置：已由 login_if_needed() 覆盖（失败会在控制台与汇总中体现）
  if [[ -n "\$TOKEN" ]]; then
    log_pass "${label} — 已由 login_if_needed 覆盖（ASDM_TOKEN 或登录成功）"
  else
    log_skip "${label} — 登录失败，见 login_if_needed 输出"
  fi
}
`;
  }

  // --- PAT lookup 特判（SIT 实测：请求体须为 text/plain 裸 PAT 值，JSON 字符串会 404；
  //     且须先创建临时 PAT——样例 "string" 永远查不到；清理删除的是前置创建的临时 PAT，不动真实凭据）---
  if (api.method === 'POST' && api.path === '/api/auth/personal-access-tokens/lookup') {
    const cb = genBodyBlock('{\n "name": "lookup_probe___RUN_ID__",\n "expiresAt": "__EXPIRES_AT__"\n}', false);
    return `# seq${api.seq} ${bquote(api.folder)} | auth=${api.auth}（定制用例：预创建临时 PAT → text/plain lookup → 配对清理）
${fn}() {
  local label="${label} — ${desc}"
  writes_allowed "\$label" || return 0
  need_auth jwt "\$label" || return 0
${cb}  req jwt POST "/api/auth/personal-access-tokens" "\$body" ""
  if ! expect_status "\$label 前置创建临时PAT" 200; then
    log_skip "\$label — 前置创建 PAT 失败，无法验证 lookup（见 POST /api/auth/personal-access-tokens 用例）"
    return 0
  fi
  local tok rid
  tok="\$(json_get "\$BODY" '.data.token')"
  rid="\$(json_get "\$BODY" '.data.tokenId')"
  if [[ -z "\$tok" || -z "\$rid" ]]; then
    note "未能提取临时 PAT token/tokenId，跳过 lookup：\$(head -c 200 <<<"\$BODY")"
    return 0
  fi
  # lookup：服务端要求 Content-Type: text/plain，请求体为裸 PAT 值（JSON 引号包裹会 404）
  req public POST "/api/auth/personal-access-tokens/lookup" "\$tok" "" text/plain
  if ! expect_status "\$label" 200; then
    req jwt DELETE "/api/auth/personal-access-tokens/\${rid}" "" "" || true
    return 1
  fi
  expect_json_top "\$label"
  # 清理：删除前置创建的临时 PAT（lookup 本身无副作用）
  req jwt DELETE "/api/auth/personal-access-tokens/\${rid}" "" ""
  if ! expect_status "\$label 清理删除" 200 404; then return 1; fi
  # 幂等：再次删除应成功或 404
  req jwt DELETE "/api/auth/personal-access-tokens/\${rid}" "" ""
  expect_status "\$label 二次删除(幂等)" 200 404
}
`;
  }

  // --- formdata ---
  if (api.body && api.body.mode === 'formdata') {
    return `# seq${api.seq} ${bquote(api.folder)} | auth=${api.auth}
${fn}() {
  log_skip "${label} — 需要 multipart 文件上传，无法幂等自动执行（${desc}）"
}
`;
  }

  // --- 永久黑名单（写方法）---
  if (api.method !== 'GET' && api.method !== 'HEAD') {
    const hb = HARD_BLACKLIST.find(x => x.match(api));
    const segs = api.path.split('/').filter(Boolean);
    const danger = segs.some(s => DANGER_SEGMENTS.has(s));
    const staticDelete = api.method === 'DELETE' && !segs.some(s => s.startsWith(':') || s.startsWith('*'));
    if (hb) {
      return `# seq${api.seq} ${bquote(api.folder)} | auth=${api.auth}
${fn}() {
  log_skip "${label} — 永久跳过：${bquote(hb.why)}"
}
`;
    }
    if (danger) {
      return `# seq${api.seq} ${bquote(api.folder)} | auth=${api.auth}
${fn}() {
  log_skip "${label} — 永久跳过：路径含状态变更/清理类操作段（${segs.filter(s => DANGER_SEGMENTS.has(s)).join('/')}），避免破坏环境"
}
`;
    }
    if (staticDelete) {
      return `# seq${api.seq} ${bquote(api.folder)} | auth=${api.auth}
${fn}() {
  log_skip "${label} — 永久跳过：静态路径整体删除，无法限定删除范围"
}
`;
    }
  }

  const isRead = api.method === 'GET' || api.method === 'HEAD';
  const pathVars = pathVarNames(api.path);
  const query = encodeQuery(api);
  const queryArgD = query ? `"${query.replace(/"/g, '\\"')}"` : '""';
  const hasBody = api.body && api.body.mode === 'raw' && api.body.raw;
  // 特判样例修正优先于 api.json 原始样例
  const effRaw = BODY_OVERRIDES[`${api.method} ${api.path}`]
    ? JSON.stringify(BODY_OVERRIDES[`${api.method} ${api.path}`], null, 1)
    : (hasBody ? api.body.raw : null);

  // --- 读接口 ---
  if (isRead) {
    const pathExpr = genPathExpr(api.path);
    const ssoish = /sso/i.test(api.folder) || /sso/i.test(api.path);
    const codes = ssoish ? '200 301 302' : String(api.expected || 200);
    return `# seq${api.seq} ${bquote(api.folder)} | auth=${api.auth}
${fn}() {
  local label="${label} — ${desc}"
  need_auth ${api.auth} "\$label" || return 0
  req ${api.auth} ${api.method} "${pathExpr}" "" ${queryArgD}
  expect_read_ok "\$label" ${codes}
}
`;
  }

  // --- 写接口（GUARDED）---
  const authGuard = `writes_allowed "\$label" || return 0
  need_auth ${api.auth} "\$label" || return 0`;
  const pair = api.method === 'POST' ? findDeletePair(api, deletes) : null;

  if (pair) {
    // 创建→提取ID→删除→再删（幂等）
    const pairLabel = `${api.method} ${pair.path}`;
    // DELETE 配对路径：第一个变量用 ${rid}
    let firstVarReplaced = false;
    const idMap = {};
    const delSegs = pair.path.split('/');
    for (let i = 0; i < delSegs.length; i++) {
      const s = delSegs[i];
      if ((s.startsWith(':') || s.startsWith('*')) && !firstVarReplaced) {
        firstVarReplaced = true;
        delSegs[i] = '\${rid}';
      } else if (s.startsWith(':')) {
        delSegs[i] = `\$(path_id ${s.slice(1).replace(/[^\w]/g, '') || 'id'})`;
      } else if (s.startsWith('*')) {
        delSegs[i] = '$(path_id id)';
      }
    }
    const delPath = delSegs.join('/');
    let bodyBlock = '';
    if (effRaw !== null) {
      const mb = markBody(effRaw);
      bodyBlock = genBodyBlock(mb.raw, mb.marked);
    }
    const postPathExpr = genPathExpr(api.path, domain.slug === 'user_org' ? { userId: WRITE_USER_ID_EXPR } : undefined);
    return `# seq${api.seq} ${bquote(api.folder)} | auth=${api.auth}（配对清理: ${bquote(pairLabel)}）
${fn}() {
  local label="${label} — ${desc}"
  ${authGuard}
${bodyBlock}  req ${api.auth} ${api.method} "${postPathExpr}" ${effRaw !== null ? '"$body"' : '""'} ${queryArgD}
  if ! expect_status "\$label" ${api.expected || 200}; then return 1; fi
  expect_json_top "\$label"
  local rid; rid="\$(extract_id)"
  if [[ -z "\$rid" ]]; then
    note "未能从响应提取资源 ID，跳过配对清理（请检查是否残留测试数据）：\$(head -c 200 <<<"\$BODY")"
    return 0
  fi
  # 清理：${bquote(pairLabel)}
  req ${pair.auth} DELETE "${delPath}" "" ${pair.query && pair.query.length ? `"${encodeQuery(pair).replace(/"/g, '\\"')}"` : '""'}
  if ! expect_status "\$label 清理删除" ${pair.expected || 200} 404; then return 1; fi
  # 幂等：再次删除应成功或 404
  req ${pair.auth} DELETE "${delPath}" "" ${pair.query && pair.query.length ? `"${encodeQuery(pair).replace(/"/g, '\\"')}"` : '""'}
  expect_status "\$label 二次删除(幂等)" ${pair.expected || 200} 404
}
`;
  }

  // --- 无配对的写接口 ---
  if (api.method === 'DELETE') {
    const pathExpr = genPathExpr(api.path, { __dummy: true });
    // DELETE 统一用 DUMMY_ID 替换变量段，防误删真实资源
    const dummyPath = api.path.split('/').map(s =>
      (s.startsWith(':') || s.startsWith('*')) ? '\${DUMMY_ID}' : s
    ).join('/');
    // 若接口定义了 JSON 请求体（如 batch remove 的 userIds），哑化数字后随请求发送（空体会被 400 拒绝）
    let delBodyBlock = '';
    let delHasBody = false;
    if (effRaw !== null) {
      const dz = dummyzeBody(effRaw);
      if (dz.includes('"__DUMMY_ID__"')) {
        delBodyBlock = genBodyBlock(dz, false);
        delHasBody = true;
      }
    }
    return `# seq${api.seq} ${bquote(api.folder)} | auth=${api.auth}
${fn}() {
  local label="${label} — ${desc}"
  ${authGuard}
  # 幂等语义校验：删除"大概率不存在"的资源（DUMMY_ID），期望 200（服务端幂等）或 404
${delBodyBlock}  req ${api.auth} DELETE "${dummyPath}" ${delHasBody ? '"$body"' : '""'} ${queryArgD}
  expect_status "\$label (幂等删除校验)" 200 404
}
`;
  }

  // PUT/PATCH/POST 未配对
  const pathExpr = genPathExpr(api.path, domain.slug === 'user_org' ? { userId: WRITE_USER_ID_EXPR } : undefined);
  let bodyBlock = '';
  if (effRaw !== null) {
    const mb = markBody(effRaw);
    bodyBlock = genBodyBlock(mb.raw, mb.marked);
  }
  const expectLine = (api.method === 'PUT' || api.method === 'PATCH')
    ? 'expect_status_missing "\$label" 200 404  # 404→资源不存在(默认ID)，记 SKIP'
    : 'expect_status "\$label" 200\n  expect_json_top "\$label"';
  return `# seq${api.seq} ${bquote(api.folder)} | auth=${api.auth}（无配对删除接口，失败请人工核查数据残留）
${fn}() {
  local label="${label} — ${desc}"
  ${authGuard}
${bodyBlock}  req ${api.auth} ${api.method} "${pathExpr}" ${effRaw !== null ? '"$body"' : '""'} ${queryArgD}
  ${expectLine}
}
`;
}

// ===== 主流程 =====
fs.mkdirSync(OUT_DIR, { recursive: true });
const report = [];
for (const dom of summary.domains) {
  const apis = dom.apis;
  const deletes = apis.filter(a => a.method === 'DELETE');
  const used = new Map();
  const cases = [];
  let stats = { read: 0, guarded: 0, paired: 0, skipHard: 0 };

  for (const api of apis) {
    // 函数名: <slug>_<method>_<pathslug>
    let base = `${dom.slug}_${api.method.toLowerCase()}_${api.path}`
      .replace(/^\//, '')
      .replace(/[:\/]+/g, '_')
      .replace(/[^\w]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 70);
    let fn = base, i = 2;
    while (used.has(fn)) { fn = `${base}_${i++}`; }
    used.set(fn, api.seq);
    cases.push(genCase(api, dom, deletes, fn));

    const isRead = api.method === 'GET' || api.method === 'HEAD';
    const hard = !isRead && (
      HARD_BLACKLIST.some(x => x.match(api)) ||
      api.path.split('/').filter(Boolean).some(s => DANGER_SEGMENTS.has(s)) ||
      (api.method === 'DELETE' && !api.path.split('/').filter(Boolean).some(s => s.startsWith(':') || s.startsWith('*'))) ||
      (api.body && api.body.mode === 'formdata'));
    if (isRead) stats.read++;
    else if (hard) stats.skipHard++;
    else { stats.guarded++; if (api.method === 'POST' && findDeletePair(api, deletes)) stats.paired++; }
  }

  const header = `#!/usr/bin/env bash
# ============================================================================
# ${dom.name} — 幂等自动化测试（由 gen/generate.js 从 api.json 生成，勿手工修改）
# 重新生成: node gen/generate.js
# 覆盖服务: ${dom.services.join(', ')}
# 接口总数: ${apis.length}（读 ${stats.read} 直测 / 写 ${stats.guarded} 受控[含配对清理 ${stats.paired}] / 永久跳过 ${stats.skipHard}）
# 环境变量: ASDM_BASE_URL / ASDM_LOGIN_EMAIL / ASDM_LOGIN_PASSWORD / ASDM_TOKEN /
#           ASDM_PAT / ASDM_INTERNAL_TOKEN / ASDM_OPEN_ACCESS_TOKEN / ASDM_CITIC_SECRET /
#           ASDM_ALLOW_WRITES=1（执行写操作）/ ASDM_TEST_<参数名>（路径参数覆盖）
# 传值方式: 命令行 KEY=VALUE（本脚本 ASDM_TOKEN=xxx ...）/ export 环境变量 /
#           环境文件（默认项目根 .env，或 --env-file <path> / ASDM_ENV_FILE 指定，仅填充未设置项）
# ============================================================================
set -euo pipefail
SCRIPT_DIR="\$(cd "\$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
source "\$SCRIPT_DIR/../common.sh"

# ===== 被测接口用例 =====
`;
  const fns = [...used.keys()];
  const mainBody = apis.map(a => `  ${fns[apis.indexOf(a)]} || true`).join('\n');
  // 用户与组织域需要真实组织/集合 ID：启动时创建一个临时组织并注入 uid/collectionUid/collectionId
  const prelude = dom.slug === 'user_org' ? '  asdm_setup_shared_temp_org\n' : '';

  const script = header + cases.join('\n') + `
# ===== 入口 =====
main() {
  set +e   # 单用例失败不中断
  echo ""
  echo "========== ${dom.name} (${apis.length} apis) =========="
  login_if_needed || true
${prelude}${mainBody}
  finish
}
main "\$@"
`;
  fs.writeFileSync(path.join(OUT_DIR, dom.script), script);
  report.push({ domain: dom.name, script: dom.script, total: apis.length, ...stats });
}

console.log('生成完成 → tests/');
for (const r of report) {
  console.log(`${r.domain.padEnd(10)} ${r.script.padEnd(32)} total=${r.total} 读直测=${r.read} 写受控=${r.guarded}(配对=${r.paired}) 永久跳过=${r.skipHard}`);
}
