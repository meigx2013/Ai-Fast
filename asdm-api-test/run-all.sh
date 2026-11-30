#!/usr/bin/env bash
# ============================================================================
# run-all.sh — 批量执行所有领域测试脚本并汇总结果
# 用法:
#   ./run-all.sh                 # 顺序执行 tests/ 下全部领域脚本
#   ./run-all.sh auth user_org   # 只执行指定领域（slug，见文件名 test_<slug>_domain.sh）
#   ./run-all.sh KEY=VALUE ...   # 命令行环境变量（自动 export 并传递给全部领域脚本）
#                                #   ./run-all.sh ASDM_TOKEN=xxx ASDM_ALLOW_WRITES=1 auth
#   ./run-all.sh --env-file .env # 指定环境文件（传递给各领域脚本，由 common.sh 加载；
#                                #   默认自动读取项目根 .env，存在才生效）
# 环境变量传值优先级（高→低）: 命令行 KEY=VALUE > 已导出的进程环境变量 > 环境文件
# 其余环境变量与单个脚本一致（见 common.sh 头部）。
# 报告: 结束后自动调用 gen/report.js 生成 reports/api-test-report-<时间戳>.md
#       （ASDM_NO_REPORT=1 关闭；ASDM_REPORT_DIR 指定输出目录）。
# 结果: 逐域输出 PASS/FAIL/SKIP，末尾汇总；任一域失败或报告生成失败退出码为 1。
# ============================================================================
set -uo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TESTS_DIR="$SCRIPT_DIR/tests"

# ---- 解析命令行参数: KEY=VALUE / --env-file / 领域 slug ----
DOMAINS=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    --env-file)
      if [[ $# -ge 2 && "$2" != -* ]]; then
        ASDM_ENV_FILE="$2"; export ASDM_ENV_FILE; shift 2
      else
        echo "[ERROR] --env-file 缺少参数（用法: --env-file <path>）" >&2; exit 2
      fi
      ;;
    --env-file=*)
      export ASDM_ENV_FILE="${1#--env-file=}"; shift ;;
    [A-Za-z_]*=*)
      _k="${1%%=*}"
      if [[ "$_k" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
        export "$1"
      else
        echo "[WARN] 忽略非法环境变量参数: $1" >&2
      fi
      shift ;;
    -*)
      echo "[ERROR] 未知参数: $1（用法见 --help）" >&2; exit 2 ;;
    *)
      DOMAINS+=("$1"); shift ;;
  esac
done
unset _k 2>/dev/null || true

# 显式指定了 --env-file 但文件不存在时提前告警（各领域脚本由 common.sh 负责实际加载）
if [[ -n "${ASDM_ENV_FILE:-}" && ! -f "$ASDM_ENV_FILE" ]]; then
  echo "[WARN] --env-file 指定的环境文件不存在: $ASDM_ENV_FILE（继续执行，仅环境文件不生效）" >&2
fi

# ---- 结果落盘目录（可用 ASDM_RUN_TS 固定；供 gen/report.js 解析）----
RUN_TS="${ASDM_RUN_TS:-$(date +%Y%m%d_%H%M%S)}"
RESULTS_DIR="$SCRIPT_DIR/results/$RUN_TS"
mkdir -p "$RESULTS_DIR"
printf '%s' "$RUN_TS" > "$SCRIPT_DIR/results/latest-run.txt"

# 未指定领域时执行全部
if [[ ${#DOMAINS[@]} -eq 0 ]]; then
  for f in "$TESTS_DIR"/test_*_domain.sh; do
    DOMAINS+=("$(basename "$f" | sed 's/^test_//; s/_domain\.sh$//')")
  done
fi

TOTAL_PASS=0; TOTAL_FAIL=0; TOTAL_SKIP=0; FAILED_DOMAINS=()
declare -A DOMAIN_RESULT

for d in "${DOMAINS[@]}"; do
  script="$TESTS_DIR/test_${d}_domain.sh"
  if [[ ! -f "$script" ]]; then
    echo "[ERROR] 未找到领域脚本: $script"
    FAILED_DOMAINS+=("$d")
    continue
  fi
  log_file="$RESULTS_DIR/test_${d}_domain.log"
  bash "$script" > "$log_file" 2>&1
  rc=$?
  echo "exit=$rc" >> "$log_file"
  out="$(cat "$log_file")"
  line="$(grep -E '^===== 汇总' <<<"$out" | tail -1)"
  if [[ -z "$line" ]]; then line="(无汇总输出)"; fi
  echo "[$d] exit=$rc  $line"
  DOMAIN_RESULT[$d]="$rc $line"
  p="$(grep -oE 'PASS=[0-9]+' <<<"$line" | cut -d= -f2)"
  f="$(grep -oE 'FAIL=[0-9]+' <<<"$line" | cut -d= -f2)"
  s="$(grep -oE 'SKIP=[0-9]+' <<<"$line" | cut -d= -f2)"
  TOTAL_PASS=$((TOTAL_PASS + ${p:-0}))
  TOTAL_FAIL=$((TOTAL_FAIL + ${f:-0}))
  TOTAL_SKIP=$((TOTAL_SKIP + ${s:-0}))
  [[ $rc -ne 0 ]] && FAILED_DOMAINS+=("$d")
  # 单域失败详情
  if [[ $rc -ne 0 ]]; then
    grep -E '^  \[FAIL\]' <<<"$out" | head -10 | sed 's/^/    /'
  fi
done

echo ""
echo "================ 全部领域汇总 ================"
for d in "${DOMAINS[@]}"; do
  echo "  $d: ${DOMAIN_RESULT[$d]:-未执行}"
done
echo "总计: PASS=$TOTAL_PASS FAIL=$TOTAL_FAIL SKIP=$TOTAL_SKIP"
echo "详细日志: $RESULTS_DIR"

# ---- 生成 Markdown 报告（gen/report.js）----
# 可用 ASDM_NO_REPORT=1 关闭；ASDM_REPORT_DIR 指定输出目录（默认 reports/）。
# 报告脚本在有失败用例时返回 1（属预期），只有脚本自身出错才告警。
REPORT_FAILED=0
if [[ "${ASDM_NO_REPORT:-0}" != "1" ]]; then
  if command -v node >/dev/null 2>&1; then
    report_out="$(node "$SCRIPT_DIR/gen/report.js" "$RUN_TS" --out "${ASDM_REPORT_DIR:-$SCRIPT_DIR/reports}" 2>&1)"
    report_rc=$?
    echo "$report_out"
    if [[ $report_rc -ne 0 && "$report_out" != *"[OK]"* ]]; then
      REPORT_FAILED=1
      echo "[WARN] 报告生成失败（node gen/report.js 返回码 $report_rc），原始日志仍保留在 $RESULTS_DIR" >&2
    fi
  else
    REPORT_FAILED=1
    echo "[WARN] 未找到 node，跳过报告生成（gen/report.js 需要 Node.js）" >&2
  fi
fi

if [[ ${#FAILED_DOMAINS[@]} -gt 0 ]]; then
  echo "失败领域: ${FAILED_DOMAINS[*]}"
  exit 1
fi
if [[ $REPORT_FAILED -eq 1 ]]; then
  exit 1
fi
exit 0
