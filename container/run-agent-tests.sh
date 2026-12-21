#!/usr/bin/env bash
# ============================================================
# agent-runner 容器内测试运行器（测试侧脚本，不改生产代码）
# ============================================================
#
# 用法：
#   ./container/run-agent-tests.sh                                  # 全量（61 个文件）
#   ./container/run-agent-tests.sh tests/tools/forget.test.ts       # 单文件
#   ./container/run-agent-tests.sh tests/tools/forget.test.ts tests/tools/remember.test.ts
#   ./container/run-agent-tests.sh 'tests/utils'                     # 一个目录
#
#   —— 多个参数会在【同一个容器】里依次跑完（只装一次 vitest），这是最省时间的用法。
#
# 环境变量：
#   AGENT_TEST_OUT            结论日志目录（默认 /tmp/agent-test-out2）
#   AGENT_TEST_FILE_TIMEOUT   单文件超时秒数（默认 90）
#
# 产出：
#   $AGENT_TEST_OUT/perfile.log   原始逐文件日志
#   $AGENT_TEST_OUT/summary.tsv   file \t rc \t 统计行…
#
# 为什么这么写（全是踩过的坑）：
#   1. vitest 输出【绝不接管道】。worker 被 timeout 强杀后仍持有管道写端，
#      接 `| grep` 会让整个循环永久挂住 → 一律先重定向到文件，再 grep 文件。
#   2. 【同一时刻只跑一个容器】。宿主 kill 掉的是宿主进程，容器内进程不会死；
#      两个容器同时写同一份日志会导致结果重复/串台。
#      多 agent 并发时用 run-agent-tests-locked.sh（mkdir 锁）。
#   3. 每个文件单独跑（vitest run <file>），单文件超时 90s + kill 宽限 5s，
#      这样任何一个文件挂住都不会拖垮全量。
#   4. tests 目录必须挂成【可写】(rw)：vector_metric.test.ts 要写 tests/.metric-db/。
#   5. ⚠️ 不要用 `-v 主机文件:/app/文件` 这种【单文件挂载】去挂 vitest.config.ts /
#      package.json。单文件挂载钉住的是 inode；宿主机保存文件时通常是
#      "写临时文件再 rename"（换 inode），于是【已经在跑的容器】里
#      /app/vitest.config.ts 会突然变成 "No such file or directory"，
#      之后所有文件全部报 `Build failed with 1 error`。
#      所以：整个仓库目录挂到 /repo-src:ro，进容器后 cp 出来。
#   6. ⚠️ 这个容器只有 1GB 内存（cgroup memory.max=1073741824），
#      Node 默认堆上限约 560MB。测试里如果出现"无限循环 + 往数组里 push"
#      这种错误，worker 会直接 OOM 退出，vitest 只报
#      `[vitest-pool]: Worker forks emitted error / Worker exited unexpectedly`，
#      看不到具体是哪个用例 —— 遇到这种"没有任何断言输出就整文件挂掉"，
#      先用二分法缩小到具体 describe/it（改成 head -n 截断的副本跑）。
#      实测案例：index_documents.test.ts 里手抄的 chunkContent() 少了终止保护，
#      chunkContent('hello world', 500, 50) 死循环，1 秒堆到 512MB。
# ============================================================
set -uo pipefail

REPO_AGENT_RUNNER="$(cd "$(dirname "${BASH_SOURCE[0]}")/agent-runner" && pwd)"
IMAGE="${AGENT_TEST_IMAGE:-rclaw-agent:latest}"
OUT_DIR="${AGENT_TEST_OUT:-/tmp/agent-test-out2}"
NPM_CACHE="${AGENT_TEST_NPM:-/tmp/agent-test-npm}"
PER_FILE_TIMEOUT="${AGENT_TEST_FILE_TIMEOUT:-90}"
VITEST_VERSION="${AGENT_TEST_VITEST:-4.1.6}"

if [ "$#" -eq 0 ]; then
  set -- tests
fi

mkdir -p "$OUT_DIR" "$NPM_CACHE"

# 在宿主机上把文件清单算好（容器里再 find 会受挂载范围限制、也不好处理多参数）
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
echo "repo   : $REPO_AGENT_RUNNER"
echo "image  : $IMAGE"
echo "out    : $OUT_DIR"
echo "files  : $N_FILES"
echo

cd "$REPO_AGENT_RUNNER"

container run --rm --entrypoint /bin/bash \
  -v "$PWD:/repo-src:ro" \
  -v "$PWD/tests:/app/tests" \
  -v "$PWD/dist:/app/dist:ro" \
  -v "$OUT_DIR:/out" -v "$NPM_CACHE:/root/.npm" \
  "$IMAGE" -lc "
    cd /app
    : > /out/perfile.log
    # 从目录挂载里把测试侧配置拷进容器（避免单文件挂载换 inode 就断）
    cp /repo-src/vitest.config.ts /app/vitest.config.ts
    cp /repo-src/package.json /app/package.json
    # 每次都在容器内装 vitest（容器是一次性的；npm 缓存挂在 /root/.npm 所以很快）
    #
    # ⚠️ 必须先把 package.json 拷进来再 npm i：
    #    镜像的 /app 里【没有 package-lock.json】，而 npm i <pkg> 会按 package.json
    #    重建依赖树；如果 package.json 不是那份列全了 dependencies 的，npm 会把
    #    镜像预装的 287 个包当成 extraneous 全部删掉（实测输出：
    #    【added 44 packages, and removed 287 packages】→ lancedb 等全部找不到。
    #    （注意：这段注释里不能出现反引号 —— 整段是宿主机的双引号字符串，
    #      反引号会被宿主机当命令替换执行。）
    npm i --no-save --no-package-lock vitest@${VITEST_VERSION} >/tmp/npm.log 2>&1
    # 保险：万一 registry 抖动导致依赖被剪掉，补一次并打印 npm 日志尾部
    if [ ! -d node_modules/@lancedb/lancedb ] || [ ! -d node_modules/vitest ]; then
      echo \"[harness] npm i 之后依赖不完整，重试一次\" >> /out/perfile.log
      tail -5 /tmp/npm.log >> /out/perfile.log
      npm i --no-save --no-package-lock >/tmp/npm2.log 2>&1
      npm i --no-save --no-package-lock vitest@${VITEST_VERSION} >>/tmp/npm2.log 2>&1
      tail -5 /tmp/npm2.log >> /out/perfile.log
    fi
    while IFS= read -r f; do
      [ -z \"\$f\" ] && continue
      echo \"===FILE \$f\" >> /out/perfile.log
      timeout -k 5 ${PER_FILE_TIMEOUT} npx vitest run \"\$f\" > /out/one.log 2>&1
      rc=\$?
      echo \"===RC \$rc\" >> /out/perfile.log
      # 绝不接管道：先落盘再 grep
      sed 's/\x1b\[[0-9;]*m//g' /out/one.log \
        | grep -aE 'Tests +[0-9]+|Test Files|Error:|No test files found|FAIL' \
        | head -8 >> /out/perfile.log
      pkill -f vitest >/dev/null 2>&1 || true
    done < /out/list.txt
    echo DONE >> /out/perfile.log
  "

# ------------------------------------------------------------
# 生成 summary.tsv：file \t rc \t 统计行（便于核对 61 个文件）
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
if [ "$N_FILES" -le 20 ]; then
  sed 's/\t/  |  /g' "$OUT_DIR/summary.tsv"
fi
echo
echo "rc=0 通过: $(awk -F'\t' '$2==0' "$OUT_DIR/summary.tsv" | wc -l | tr -d ' ')"
echo "rc≠0 失败: $(awk -F'\t' '$2!=0' "$OUT_DIR/summary.tsv" | wc -l | tr -d ' ')"
