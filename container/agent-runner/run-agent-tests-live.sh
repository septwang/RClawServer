#!/usr/bin/env bash
# ============================================================
# agent-runner 【带真实服务】容器测试运行器（测试侧脚本）
# ============================================================
#
# 与 run-agent-tests.sh 的唯一区别：
#   · 额外把宿主服务的 IPC 目录挂进容器：-v <DATA_DIR>/ipc/<JID>:/workspace/ipc
#   · 额外注入 JID / BROWSER_TEST_BASE_URL / BROWSER_TEST_PORT
#   → tests/helpers/serviceProbe.ts 的探测会成功
#   → 那些 skipIf(!SERVICE_UP) 的用例（模型 10 条 + 浏览器 10 条）会真跑
#
# 用法（必须是"先起服务，再跑这个脚本"）：
#
#   终端 A（宿主）：起服务
#     cd <repo>
#     npx tsx container/start-host-services.ts
#
#   终端 B（宿主）：起夹具页面服务 + 跑测试容器
#     cd <repo>/container/agent-runner
#     node tests/helpers/localPageServer.mjs 18099 &
#     SERVICES_DATA_DIR=<start-host-services 打印的 IPC_DATA_DIR> \
#       ./run-agent-tests-live.sh tests/utils/modelService.test.ts tests/tools/all-tools.test.ts \
#                                tests/tools/browser.test.ts tests/tools/browser-ops.test.ts \
#                                tests/utils/browserService.test.ts
#
#   或者一条命令搞定（推荐，见 container/run-live-tests.sh）：
#     ./container/run-live-tests.sh
#
# 环境变量：
#   SERVICES_DATA_DIR         宿主服务的数据目录（默认 /tmp/rclaw-host-services/data）
#   SERVICES_JID              服务侧 agent 目录名（默认 agent-test，必须与启动器一致）
#   BROWSER_TEST_BASE_URL     夹具页面地址（默认自动用容器网关 IP:18099）
#   BROWSER_TEST_PORT         夹具页面端口（默认 18099）
#   AGENT_TEST_OUT            日志目录（默认 /tmp/agent-test-live-out）
#   AGENT_TEST_FILE_TIMEOUT   单文件超时秒数（默认 180）
#
# 为什么单文件超时给到 180s（比 offline 版 90s 大）：
#   真要调 dashscope（embed/vision 各一次网络往返），还要真开 Chrome
#   （首次会话 + 导航 1~3s）。90s 会把 vision 用例拦腰砍断。
#
# ============================================================
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
REPO_AGENT_RUNNER="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IMAGE="${AGENT_TEST_IMAGE:-rclaw-agent:latest}"
OUT_DIR="${AGENT_TEST_OUT:-/tmp/agent-test-live-out}"
NPM_CACHE="${AGENT_TEST_NPM:-/tmp/agent-test-npm}"
PER_FILE_TIMEOUT="${AGENT_TEST_FILE_TIMEOUT:-180}"
VITEST_VERSION="${AGENT_TEST_VITEST:-4.1.6}"

SERVICES_DATA_DIR="${SERVICES_DATA_DIR:-/tmp/rclaw-host-services/data}"
SERVICES_JID="${SERVICES_JID:-agent-test}"
BROWSER_TEST_PORT="${BROWSER_TEST_PORT:-18099}"

# ------------------------------------------------------------
# 服务信息自动发现
#   macOS 的 os.tmpdir() 是 /var/folders/...，所以不能写死 /tmp 路径。
#   启动器会把真实路径写到 <SERVICES_TMP_ROOT>/services.env，这里优先读它。
# ------------------------------------------------------------
SERVICES_ENV_FILE="${SERVICES_ENV_FILE:-}"
if [ -z "$SERVICES_ENV_FILE" ]; then
  for cand in /tmp/rclaw-host-services/services.env \
              "${TMPDIR:-/tmp}rclaw-host-services/services.env"; do
    if [ -f "$cand" ]; then SERVICES_ENV_FILE="$cand"; break; fi
  done
fi
if [ -n "$SERVICES_ENV_FILE" ] && [ -f "$SERVICES_ENV_FILE" ]; then
  # shellcheck disable=SC1090
  . "$SERVICES_ENV_FILE"
  SERVICES_DATA_DIR="${SERVICES_DATA_DIR_OVERRIDE:-$SERVICES_DATA_DIR}"
  SERVICES_JID="${SERVICES_JID_OVERRIDE:-$SERVICES_JID}"
  echo "services.env: $SERVICES_ENV_FILE"
fi

IPC_HOST_DIR="${SERVICES_HOST_IPC_DIR:-$SERVICES_DATA_DIR/ipc/$SERVICES_JID}"

if [ "$#" -eq 0 ]; then
  set -- tests
fi

# ------------------------------------------------------------
# 前置检查：IPC 目录必须存在，否则挂了也是白挂（探测一定失败）
# ------------------------------------------------------------
if [ ! -d "$IPC_HOST_DIR" ]; then
  echo "❌ 找不到服务 IPC 目录：$IPC_HOST_DIR" >&2
  echo "   先起服务：npx tsx container/start-host-services.ts" >&2
  echo "   （或设置 SERVICES_DATA_DIR / SERVICES_JID 指向正确位置）" >&2
  exit 2
fi

mkdir -p "$OUT_DIR" "$NPM_CACHE"

# 在宿主机上把文件清单算好（容器里再 find 会受挂载范围限制）
: > "$OUT_DIR/list.txt"
for p in "$@"; do
  if [ -d "$REPO_AGENT_RUNNER/$p" ]; then
    find "$REPO_AGENT_RUNNER/$p" -name '*.test.ts' 2>/dev/null
  elif [ -f "$REPO_AGENT_RUNNER/$p" ]; then
    printf '%s\n' "$REPO_AGENT_RUNNER/$p"
  else
    echo "⚠️  找不到：$p" >&2
  fi
done | sed "s#^$REPO_AGENT_RUNNER/##" | sort -u >> "$OUT_DIR/list.txt"

N_FILES="$(wc -l < "$OUT_DIR/list.txt" | tr -d ' ')"
echo "repo        : $REPO_AGENT_RUNNER"
echo "image       : $IMAGE"
echo "ipc mount   : $IPC_HOST_DIR -> /workspace/ipc"
echo "jid         : $SERVICES_JID"
echo "out         : $OUT_DIR"
echo "files       : $N_FILES"
echo

cd "$REPO_AGENT_RUNNER"

# ------------------------------------------------------------
# 清掉上一轮留下的 IPC 垃圾（在宿主侧做，且只删【超过 60 秒】的老文件）
#
# ⚠️ 为什么不能"在容器里无脑 rm -f requests/*.json responses/*.json"：
#    浏览器服务写响应是 tmp → rename 两步；如果正好在两步之间把 .tmp 删掉，
#    rename 就变成 FileNotFoundError，响应永远不会出现，容器侧就会
#    `throw new Error(response.error)`，用例大批量假失败。
#    （实测踩到过：12 条用例报
#      "No such file or directory: ...responses/<id>.tmp -> ...responses/<id>.json"）
#    按 mtime 过滤 >60s 就绝不会碰到正在进行中的请求。
# ------------------------------------------------------------
if command -v find >/dev/null 2>&1; then
  for ch in browser embedding vision; do
    find "$IPC_HOST_DIR/$ch/requests" -maxdepth 1 -name '*.json' -mmin +1 -delete 2>/dev/null || true
    find "$IPC_HOST_DIR/$ch/responses" -maxdepth 1 -name '*.json' -mmin +1 -delete 2>/dev/null || true
    find "$IPC_HOST_DIR/$ch/requests" -maxdepth 1 -name '*.tmp' -mmin +1 -delete 2>/dev/null || true
    find "$IPC_HOST_DIR/$ch/responses" -maxdepth 1 -name '*.tmp' -mmin +1 -delete 2>/dev/null || true
  done
  find "$IPC_HOST_DIR/_health_check" -name '*.json' -mmin +1 -delete 2>/dev/null || true
fi

container run --rm --entrypoint /bin/bash \
  -v "$PWD:/repo-src:ro" \
  -v "$PWD/tests:/app/tests" \
  -v "$PWD/dist:/app/dist:ro" \
  -v "$IPC_HOST_DIR:/workspace/ipc" \
  -v "$OUT_DIR:/out" -v "$NPM_CACHE:/root/.npm" \
  -e "JID=$SERVICES_JID" \
  -e "BROWSER_TEST_PORT=$BROWSER_TEST_PORT" \
  ${BROWSER_TEST_BASE_URL:+-e "BROWSER_TEST_BASE_URL=$BROWSER_TEST_BASE_URL"} \
  "$IMAGE" -lc "
    cd /app
    : > /out/perfile.log
    cp /repo-src/vitest.config.ts /app/vitest.config.ts
    cp /repo-src/package.json /app/package.json
    npm i --no-save --no-package-lock vitest@${VITEST_VERSION} >/tmp/npm.log 2>&1
    if [ ! -d node_modules/@lancedb/lancedb ] || [ ! -d node_modules/vitest ]; then
      echo \"[harness] npm i 之后依赖不完整，重试一次\" >> /out/perfile.log
      tail -5 /tmp/npm.log >> /out/perfile.log
      npm i --no-save --no-package-lock >/tmp/npm2.log 2>&1
      npm i --no-save --no-package-lock vitest@${VITEST_VERSION} >>/tmp/npm2.log 2>&1
      tail -5 /tmp/npm2.log >> /out/perfile.log
    fi
    echo \"[harness] JID=\$JID BROWSER_TEST_BASE_URL=\$BROWSER_TEST_BASE_URL\" >> /out/perfile.log
    while IFS= read -r f; do
      [ -z \"\$f\" ] && continue
      echo \"===FILE \$f\" >> /out/perfile.log
      timeout -k 5 ${PER_FILE_TIMEOUT} npx vitest run \"\$f\" > /out/one.log 2>&1
      rc=\$?
      echo \"===RC \$rc\" >> /out/perfile.log
      # 绝不接管道：先落盘再 grep
      sed 's/\x1b\[[0-9;]*m//g' /out/one.log \
        | grep -aE 'Tests +[0-9]+|Test Files|Error:|No test files found|FAIL|browser-ops\]' \
        | head -12 >> /out/perfile.log
      pkill -f vitest >/dev/null 2>&1 || true
    done < /out/list.txt
    echo DONE >> /out/perfile.log
  "

# ------------------------------------------------------------
# summary.tsv：file \t rc \t 统计行
# ------------------------------------------------------------
awk '
  function rec() { return f "\t" rc "\t" stats }
  /^===FILE / { if (f != "") print rec(); f=$2; rc=""; stats=""; next }
  /^===RC /   { rc=$2; next }
  {
    if (f != "" && ($0 ~ /Tests[ ]+[0-9]/ || $0 ~ /Test Files/)) {
      s=$0; gsub(/^[ \t]+/, "", s)
      stats = (stats == "" ? s : stats " | " s)
    }
  }
  END { if (f != "") print rec() }
' "$OUT_DIR/perfile.log" > "$OUT_DIR/summary.tsv"

echo "=== 逐文件结论表 $OUT_DIR/summary.tsv ==="
sed 's/\t/  |  /g' "$OUT_DIR/summary.tsv"
echo
echo "rc=0 通过: $(awk -F'\t' '$2==0' "$OUT_DIR/summary.tsv" | wc -l | tr -d ' ')"
echo "rc≠0 失败: $(awk -F'\t' '$2!=0' "$OUT_DIR/summary.tsv" | wc -l | tr -d ' ')"
