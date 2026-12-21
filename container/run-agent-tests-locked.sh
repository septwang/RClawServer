#!/usr/bin/env bash
# ============================================================
# 串行化容器测试运行（给"多个 agent 同时改不同测试文件"用）
# ============================================================
#
# 为什么需要：宿主 kill 掉的是宿主进程，容器里的 vitest 不会死，
# 两个容器同时跑会往同一份日志里写 → 结果重复/串台。用户明确踩过。
# 所以所有容器运行都先抢一个 mkdir 锁。
#
# macOS 默认没有 flock(1)，所以用 mkdir 原子性做锁。
#
# 用法（跟 run-agent-tests.sh 一样，只是会先排队）：
#   AGENT_TEST_OUT=/tmp/agent-test-out-mine ./container/run-agent-tests-locked.sh tests/tools/forget.test.ts
# ============================================================
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOCKDIR="${AGENT_TEST_LOCK:-/tmp/agent-test-container.lock}"
WAIT_MAX="${AGENT_TEST_LOCK_WAIT:-3600}"   # 最多排队 1 小时
i=0

while ! mkdir "$LOCKDIR" 2>/dev/null; do
  i=$((i + 5))
  if [ "$i" -ge "$WAIT_MAX" ]; then
    echo "[lock] 等锁超过 ${WAIT_MAX}s，放弃。若确认没有别的容器在跑，可 rm -rf $LOCKDIR" >&2
    exit 1
  fi
  # 陈旧锁自愈：锁目录 30 分钟没更新且没有 container 进程，就回收
  if [ -n "$(find "$LOCKDIR" -maxdepth 0 -mmin +30 2>/dev/null)" ] && ! pgrep -f "container run" >/dev/null 2>&1; then
    echo "[lock] 回收陈旧锁 $LOCKDIR" >&2
    rmdir "$LOCKDIR" 2>/dev/null || true
    continue
  fi
  echo "[lock] 已有容器在跑，等待中… (${i}s)"
  sleep 5
done

cleanup() { rmdir "$LOCKDIR" 2>/dev/null || true; }
trap cleanup EXIT INT TERM

"$HERE/run-agent-tests.sh" "$@"
