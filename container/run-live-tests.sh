#!/usr/bin/env bash
# ============================================================
# 【一条命令】起宿主真实服务 + 夹具页面 + 跑容器测试（测试侧脚本）
# ============================================================
#
# 做四件事（可重复执行）：
#   1. 起本地夹具页面服务（宿主，0.0.0.0:18099）—— 浏览器用例的页面
#   2. 起宿主真实服务（模型 embedding/vision + 浏览器 BrowserIpcMcpService）
#      用生产自己的初始化函数：src/channels/internalUtils/init*Service.ts
#   3. 等 <tmp>/services.env 出现（两个服务都 ready 才写）
#   4. 跑容器测试，并把宿主 IPC 目录挂到容器 /workspace/ipc
#
# 用法：
#   ./container/run-live-tests.sh                       # 默认那 5 个"需要服务"的文件
#   ./container/run-live-tests.sh tests/tools/browser-ops.test.ts
#
# 环境变量：
#   SERVICES_TMP_ROOT     临时根（默认 /tmp/rclaw-host-services）
#   SKIP_MODEL_SERVICE=1  不起模型服务（dashscope 不通时只测浏览器）
#   KEEP_SERVICES=1       跑完不杀服务（方便连续调试；默认跑完就杀）
#   RUN_ALL=1             先跑指定文件，再跑全量 tests/
#   TEST_TIMEOUT          等待服务就绪的秒数（默认 420）
#
# ============================================================
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUNNER="$REPO_ROOT/container/agent-runner/run-agent-tests-live.sh"
PAGE_SERVER="$REPO_ROOT/container/agent-runner/tests/helpers/localPageServer.mjs"

SERVICES_TMP_ROOT="${SERVICES_TMP_ROOT:-/tmp/rclaw-host-services}"
export SERVICES_TMP_ROOT
SERVICES_ENV_FILE="$SERVICES_TMP_ROOT/services.env"
BROWSER_TEST_PORT="${BROWSER_TEST_PORT:-18099}"
HOST_LOG="$SERVICES_TMP_ROOT/host-services.log"
PAGE_LOG="$SERVICES_TMP_ROOT/page-server.log"

TEST_TIMEOUT="${TEST_TIMEOUT:-420}"
RUN_ALL="${RUN_ALL:-0}"

if [ "$#" -eq 0 ]; then
  set -- \
    tests/utils/modelService.test.ts \
    tests/tools/all-tools.test.ts \
    tests/tools/browser.test.ts \
    tests/tools/browser-ops.test.ts \
    tests/utils/browserService.test.ts
fi

PIDS_TO_KILL=()
WE_KILL_PATTERNS=()   # 只清理"本脚本自己起的"进程；复用别人起的服务时留它活着

cleanup() {
  if [ "${KEEP_SERVICES:-0}" = "1" ]; then
    echo "[run-live] KEEP_SERVICES=1 -> 保留服务进程"
    return
  fi
  echo "[run-live] 清理本脚本启动的进程..."
  for pid in "${PIDS_TO_KILL[@]:-}"; do
    [ -n "${pid:-}" ] && kill "$pid" 2>/dev/null || true
  done
  for pat in "${WE_KILL_PATTERNS[@]:-}"; do
    [ -n "${pat:-}" ] && pkill -f "$pat" 2>/dev/null || true
  done
}
trap cleanup EXIT

mkdir -p "$SERVICES_TMP_ROOT"

# ------------------------------------------------------------
# 1. fixture page server (host)
# ------------------------------------------------------------
if ! lsof -nP -iTCP:"$BROWSER_TEST_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "[run-live] start fixture page server on :$BROWSER_TEST_PORT"
  node "$PAGE_SERVER" "$BROWSER_TEST_PORT" >"$PAGE_LOG" 2>&1 &
  PIDS_TO_KILL+=("$!")
  sleep 1
else
  echo "[run-live] fixture page server already on :$BROWSER_TEST_PORT"
fi
head -2 "$PAGE_LOG" 2>/dev/null || true

# ------------------------------------------------------------
# 2. host services (model + browser) via production init functions
#
#    ⚠️ 单实例很重要：两个服务实例轮询同一个 IPC 目录会互相抢请求文件，
#       两边都写 responses/<id>.tmp 再 rename，先 rename 的赢，
#       后一个报 FileNotFoundError → 容器侧看到 error → 用例假失败。
#       所以已经有一个活着的 launcher 时，这里直接复用它。
# ------------------------------------------------------------
SERVICES_ALREADY_UP=0
if [ -f "$SERVICES_ENV_FILE" ]; then
  PREV_PID="$(sed -n 's/^SERVICES_LAUNCHER_PID=//p' "$SERVICES_ENV_FILE" | head -1)"
  if [ -n "${PREV_PID:-}" ] && kill -0 "$PREV_PID" 2>/dev/null; then
    echo "[run-live] reusing running host services (pid=$PREV_PID)"
    SERVICES_ALREADY_UP=1
  else
    rm -f "$SERVICES_ENV_FILE"
  fi
fi

if [ "$SERVICES_ALREADY_UP" = "0" ]; then
  echo "[run-live] start host services (log: $HOST_LOG)"
  cd "$REPO_ROOT"
  nohup npx tsx container/start-host-services.ts >"$HOST_LOG" 2>&1 &
  LAUNCHER_PID=$!
  PIDS_TO_KILL+=("$LAUNCHER_PID")
  WE_KILL_PATTERNS+=("start-host-services" "browser-mcp-service" "model-ipc-service")
fi

# ------------------------------------------------------------
# 3. wait until services.env appears
# ------------------------------------------------------------
echo "[run-live] waiting for services (max ${TEST_TIMEOUT}s) ..."
deadline=$(( $(date +%s) + TEST_TIMEOUT ))
while [ ! -f "$SERVICES_ENV_FILE" ]; do
  if [ "$(date +%s)" -gt "$deadline" ]; then
    echo "FAILED: services not ready within ${TEST_TIMEOUT}s; log tail:" >&2
    tail -40 "$HOST_LOG" >&2
    exit 3
  fi
  sleep 3
done
# shellcheck disable=SC1090
. "$SERVICES_ENV_FILE"
echo "[run-live] services ready: JID=$SERVICES_JID DATA_DIR=$SERVICES_DATA_DIR"

# ------------------------------------------------------------
# 4. run container tests
# ------------------------------------------------------------
export SERVICES_JID SERVICES_DATA_DIR
export BROWSER_TEST_PORT
if [ "${SKIP_MODEL_SERVICE:-0}" = "1" ]; then
  echo "[run-live] WARN SKIP_MODEL_SERVICE=1: model tests will skip"
fi

"$RUNNER" "$@"
RC=$?

if [ "$RUN_ALL" = "1" ]; then
  echo "[run-live] === full tests/ run ==="
  "$RUNNER" tests || true
fi

exit $RC
