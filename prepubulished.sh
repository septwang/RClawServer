#!/bin/bash
# ============================================================
# prepubulished.sh —— 一键构建发布产物，并移除源码
# ============================================================
#
# 在项目根目录执行：
#   ./prepubulished.sh
#
# 做什么（按顺序）：
#   1. git 恢复被删的受版本控制文件 + git pull 最新
#   2. npm install（根目录 / console / container/agent-runner /
#      browser-mcp-server/playwright-mcp-main —— 哪个存在装哪个）
#   3. npm run build（同上）
#   4. 进 container/ 执行 ./rebuild-agent.sh --clean --no-cache，
#      然后把镜像存成 container/rclaw-agent.tar（自动判断 docker / container）
#   5. BrowserIpcMcpService、ModelIPCService（存在才做）：
#      建 .venv → pip install -r requirements.txt（清华源）→ 跑各自的打包脚本
#   6. 全部成功后，删除根目录的 src、BrowserIpcMcpService、ModelIPCService
#
# 说明：
#   · 第 1 步的 git checkout 是为了把上次删掉的源码恢复回来（否则 pull 会冲突）
#   · 任何一步失败都会直接停下，且**不会**删除源码（留给你排查）
#   · 日志同时写到 prepubulished.log
#   · 不假设某个目录一定存在（不同版本有的没有 console 或 Python 服务）
# ============================================================

set -euo pipefail
cd "$(dirname "$0")"
ROOT="$(pwd)"

LOG="$ROOT/prepubulished.log"
: > "$LOG"
exec > >(tee -a "$LOG") 2>&1

PIP_MIRROR="https://pypi.tuna.tsinghua.edu.cn/simple"

step() { echo; echo "=========================================================="; echo "== $*"; echo "=========================================================="; }
ok()   { echo "✅ $*"; }
skip() { echo "⏭  跳过：$*"; }

step "0/6 环境检查"
echo "目录: $ROOT"
command -v git >/dev/null || { echo "❌ 没有 git"; exit 1; }
command -v npm >/dev/null || { echo "❌ 没有 npm"; exit 1; }
echo "node: $(node -v 2>/dev/null || echo '?') / npm: $(npm -v 2>/dev/null || echo '?') / python3: $(python3 -V 2>&1 || echo '?')"
ok "环境检查通过"

# ------------------------------------------------------------
step "1/6 git pull 最新"
# 上次发布把 src / BrowserIpcMcpService / ModelIPCService 删了，
# 它们是受版本控制的文件，先恢复，否则 pull 会因为本地删除而失败
git checkout -- . 2>/dev/null || true
git pull --ff-only || { echo "❌ git pull 失败（检查 remote / 凭据）"; exit 1; }
ok "代码已更新到 $(git rev-parse --short HEAD)"

# ------------------------------------------------------------
# 动态发现需要处理的目录（不同版本目录结构略有差异）
NPM_DIRS=()
[ -f "$ROOT/package.json" ] && NPM_DIRS+=(".")
[ -f "$ROOT/console/package.json" ] && NPM_DIRS+=("console")
[ -f "$ROOT/container/agent-runner/package.json" ] && NPM_DIRS+=("container/agent-runner")
[ -f "$ROOT/browser-mcp-server/playwright-mcp-main/package.json" ] && NPM_DIRS+=("browser-mcp-server/playwright-mcp-main")

PY_BUILDS=()   # 元素：目录|打包脚本
[ -f "$ROOT/BrowserIpcMcpService/browser-build.sh" ] && PY_BUILDS+=("BrowserIpcMcpService|browser-build.sh")
[ -f "$ROOT/ModelIPCService/model-build.sh" ] && PY_BUILDS+=("ModelIPCService|model-build.sh")

step "2/6 npm install（${#NPM_DIRS[@]} 处）"
for d in "${NPM_DIRS[@]}"; do
  echo "--- npm install @ $d"
  ( cd "$ROOT/$d" && npm install ) || { echo "❌ npm install 失败：$d"; exit 1; }
done
ok "npm install 完成"

# ------------------------------------------------------------
step "3/6 npm run build（${#NPM_DIRS[@]} 处）"
for d in "${NPM_DIRS[@]}"; do
  echo "--- npm run build @ $d"
  ( cd "$ROOT/$d" && npm run build ) || { echo "❌ npm run build 失败：$d"; exit 1; }
done
ok "npm build 完成"

# ------------------------------------------------------------
step "4/6 构建 rclaw-agent 镜像并保存 tar"
if [ -x "$ROOT/container/rebuild-agent.sh" ]; then
  ( cd "$ROOT/container" && ./rebuild-agent.sh --clean --no-cache ) \
    || { echo "❌ rebuild-agent.sh 失败"; exit 1; }

  cd "$ROOT/container"
  if [ "$(uname -s)" = "Darwin" ] && command -v container >/dev/null 2>&1; then
    echo "--- macOS / Apple Container：container image save"
    container image save -o rclaw-agent.tar rclaw-agent:latest
  elif command -v docker >/dev/null 2>&1; then
    echo "--- Docker：docker save"
    docker save -o rclaw-agent.tar rclaw-agent:latest
  else
    echo "❌ 既没有 container 也没有 docker，无法保存镜像"
    exit 1
  fi
  [ -s "rclaw-agent.tar" ] || { echo "❌ rclaw-agent.tar 没生成"; exit 1; }
  ok "镜像已保存：container/rclaw-agent.tar（$(du -h rclaw-agent.tar | cut -f1)）"
  cd "$ROOT"
else
  skip "container/rebuild-agent.sh 不存在"
fi

# ------------------------------------------------------------
step "5/6 构建 Python 服务（${#PY_BUILDS[@]} 个）"
if [ "${#PY_BUILDS[@]}" -eq 0 ]; then
  skip "没有 BrowserIpcMcpService / ModelIPCService"
else
  command -v python3 >/dev/null || { echo "❌ 没有 python3"; exit 1; }
  for item in "${PY_BUILDS[@]}"; do
    dir="${item%%|*}"
    script="${item##*|}"
    echo "--- $dir"
    cd "$ROOT/$dir"
    [ -d ".venv" ] || python3 -m venv .venv
    # shellcheck disable=SC1091
    source .venv/bin/activate
    python -m pip install -U pip -i "$PIP_MIRROR" >/dev/null
    pip install -r requirements.txt -i "$PIP_MIRROR" || { echo "❌ pip install 失败：$dir"; exit 1; }
    bash "$script" || { echo "❌ 打包失败：$dir/$script"; exit 1; }
    deactivate
    cd "$ROOT"
  done

  [ -e "$ROOT/dist/model-ipc-service/model-ipc-service" ] || echo "⚠️  没看到 dist/model-ipc-service/model-ipc-service"
  [ -e "$ROOT/dist/browser-mcp-service/browser-mcp-service" ] || echo "⚠️  没看到 dist/browser-mcp-service/browser-mcp-service"
  ok "Python 服务打包完成"
fi

# ------------------------------------------------------------
step "5.5/6 生成向量模板库（lancedb_template/memory.lance）"
# 模板库是构建产物，不进 git（.gitignore 已排除），必须在这里生成，
# 否则打包出去的实例一跑 initLanceDB 就会报 tools.lance/data 缺文件。
if [ -f "$ROOT/lancedb_template/initLanceDB.py" ] && [ -x "$ROOT/ModelIPCService/.venv/bin/python" ]; then
  ( cd "$ROOT" && "$ROOT/ModelIPCService/.venv/bin/python" lancedb_template/initLanceDB.py )     && ok "模板库已生成（$ROOT/lancedb_template/memory.lance）"     || echo "⚠️  模板库生成失败：检查 .env 的 DASHSCOPE_API_KEY 和出网"
else
  skip "没有 lancedb_template/initLanceDB.py 或 ModelIPCService/.venv"
fi

# ------------------------------------------------------------
step "6/6 移除源码"
for p in "src" "BrowserIpcMcpService" "ModelIPCService"; do
  if [ -e "$ROOT/$p" ]; then
    rm -rf "$ROOT/$p"
    echo "   已删除 $p"
  fi
done
ok "源码已移除（dist 与 console/dist 保留）"

# ------------------------------------------------------------
step "完成"
echo "产物清单："
for f in dist/index.js console/dist/server.js \
         dist/model-ipc-service/model-ipc-service \
         dist/browser-mcp-service/browser-mcp-service \
         container/rclaw-agent.tar container/agent-runner/dist/builtin; do
  if [ -e "$ROOT/$f" ]; then
    printf "  ✅ %-58s %s\n" "$f" "$(du -sh "$ROOT/$f" 2>/dev/null | cut -f1)"
  else
    printf "  ⏭  %-58s 不存在\n" "$f"
  fi
done
echo
echo "日志：$LOG"
echo "接下来可以打包了（注意 .env / store / groups 不要进包）"
