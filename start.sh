#!/bin/bash
# ============================================================
# start.sh - RClaw 启动脚本
# ============================================================
# 职责：
#   1. 检查系统环境、安装状态、模型、Node.js
#   2. 检查是否已有运行实例
#   3. 启动 Node 服务（后台运行，不阻塞）
#   4. 输出进度标记到 stdout，供 Manager 捕获显示
#   5. 等待健康检查通过后输出 100%
# ============================================================
# 修改记录：
#   - 2026-06-29: Node 后台运行，不阻塞脚本
#     原因：脚本继续执行健康检查，Manager 继续捕获输出
# ============================================================

export PATH="/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# ================================================================
# 进度标记：10%
# ================================================================
echo "[PROGRESS] start|10|检查系统环境..."

# 检测操作系统，找到 .node-version 指定的内置 Node
NODE_VERSION="$(tr -d '[:space:]' < "$SCRIPT_DIR/.node-version" 2>/dev/null || true)"
NODE_ARCH="$(uname -m)"
case "$NODE_ARCH" in
    x86_64|amd64) NODE_ARCH=x64 ;;
    aarch64|arm64) NODE_ARCH=arm64 ;;
esac
if [[ "$OSTYPE" == "darwin"* ]]; then
    NODE_OS="darwin"
elif [[ "$OSTYPE" == "linux-gnu"* ]] || [[ "$OSTYPE" == "linux-musl"* ]]; then
    NODE_OS="linux"
else
    echo "[ERROR] 不支持的操作系统: $OSTYPE"
    echo "[PROGRESS] start|0|不支持的操作系统"
    exit 1
fi
NODE_PATH=""
if [[ -n "$NODE_VERSION" && -x "$SCRIPT_DIR/runtime/node-v${NODE_VERSION}-${NODE_OS}-${NODE_ARCH}/bin/node" ]]; then
    NODE_PATH="$SCRIPT_DIR/runtime/node-v${NODE_VERSION}-${NODE_OS}-${NODE_ARCH}/bin/node"
elif [[ -x "$SCRIPT_DIR/runtime/node-${NODE_OS}-${NODE_ARCH}/bin/node" ]]; then
    NODE_PATH="$SCRIPT_DIR/runtime/node-${NODE_OS}-${NODE_ARCH}/bin/node"
elif [[ "$NODE_OS" == "linux" && -x "$SCRIPT_DIR/runtime/node-linux-x64/bin/node" ]]; then
    NODE_PATH="$SCRIPT_DIR/runtime/node-linux-x64/bin/node"
elif command -v node >/dev/null 2>&1; then
    NODE_PATH="$(command -v node)"
else
    NODE_PATH="node"
fi

# ================================================================
# 进度标记：20%
# ================================================================
echo "[PROGRESS] start|20|检查安装状态..."

# ----------------------------------------------------------------
# 【2026-09 云端版调整】这里原本有两道"标记文件"检查：
#
#   [[ ! -f ".rclaw-installed.json"  ]] && exit 1   # 由 installer.sh 生成
#   [[ ! -f ".model-downloaded.json" ]] && exit 1   # 由 DownloadModels/ 生成
#
# 对本项目（纯云端版）这两道检查都是多余且有害的：
#   1. .model-downloaded.json —— 云端版**不加载任何本地模型**，
#      根本没有"下载模型"这一步，这个标记永远不会被生成；
#   2. .rclaw-installed.json —— 它只是 installer.sh 的收尾产物，
#      而 start.sh 真正依赖的东西（node_modules / dist/index.js /
#      ModelIPCService/.venv）下面都会各自检查，
#      再多要一个标记文件只会让启动永远失败。
#
# 所以这里只保留进度输出，不再因为标记文件缺失而退出。
# 真正的启动前置条件在下面逐个检查（Node、dist/index.js 等）。
# ----------------------------------------------------------------

# ================================================================
# 进度标记：40%
# ================================================================
echo "[PROGRESS] start|40|检查模型..."

# ================================================================
# 进度标记：50%
# ================================================================
echo "[PROGRESS] start|50|检查 Node.js..."

if [[ ! -f "$NODE_PATH" ]] && [[ "$NODE_PATH" != "node" ]]; then
    echo "[ERROR] 找不到 Node.js: $NODE_PATH"
    echo "[PROGRESS] start|0|找不到 Node.js"
    exit 1
fi

# ================================================================
# 进度标记：60%
# ================================================================
echo "[PROGRESS] start|60|检查服务文件..."

if [[ ! -f "dist/index.js" ]]; then
    echo "[ERROR] 找不到 dist/index.js"
    echo "[PROGRESS] start|0|找不到 dist/index.js"
    exit 1
fi

# ================================================================
# 进度标记：70%
# ================================================================
echo "[PROGRESS] start|70|检查是否已有运行实例..."

EXISTING_PID=$(pgrep -f "dist/index.js" 2>/dev/null | head -1)
if [[ -n "$EXISTING_PID" ]]; then
    echo "[INFO] 服务已在运行 (PID: $EXISTING_PID)"
    echo "[PROGRESS] start|100|服务已在运行"
    exit 0
fi

# ================================================================
# 进度标记：80%
# ================================================================
echo "[PROGRESS] start|80|启动 RClaw 服务..."

# ================================================================
# 启动 Node 服务
# 后台运行（&），不阻塞脚本继续执行
# stdout/stderr 保持默认，Manager 通过管道捕获
# ================================================================
"$NODE_PATH" dist/index.js 2>&1 &

# 记录进程 ID
PID=$!
echo "[INFO] PID: $PID"

# ================================================================
# 进度标记：90%
# ================================================================
echo "[PROGRESS] start|90|等待服务就绪..."

# ================================================================
# 轮询健康检查，等待服务完全启动
# ================================================================
# 【2026-09 修复】原来这里是无超时的死循环：
#     while ! curl ... ; do sleep 2; done
# 后果是 RClaw 一旦启动失败，循环永远转下去 ——
#   - 日志停在 "start|90" 之后再无下文，分不清"还在启动"还是"早就挂了"
#   - 调用方（如数据中台的重启按钮）永远等不到脚本退出码
#   - 一个 bash + 一个 sleep 无限空转
# 现在最多等 START_WAIT_MAX 秒，超时明确报错并以非 0 退出。
START_WAIT_MAX=60
START_WAIT_ELAPSED=0

while ! curl -s --max-time 2 http://127.0.0.1:3000/health 2>/dev/null | grep -q '"status":"ok"'; do
    sleep 2
    START_WAIT_ELAPSED=$((START_WAIT_ELAPSED + 2))

    # 进程已经死了就别再等了，直接报错
    #
    # ⚠️ 下面必须写成 ${PID} 加花括号，不能只写 $PID 后面直接跟中文：
    #    bash 在 UTF-8 locale 下会把紧跟变量名的多字节字符的首字节
    #    当成变量名的一部分，导致变量展开为空、并吞掉该字符的一个字节。
    #    （实测：「$PID + 全角右括号」会输出成乱码。）
    #    加花括号显式界定变量名即可规避。
    if ! kill -0 "$PID" 2>/dev/null; then
        echo "[ERROR] RClaw 进程已退出（PID ${PID}），启动失败"
        echo "[PROGRESS] start|0|启动失败"
        exit 1
    fi

    if [ "$START_WAIT_ELAPSED" -ge "$START_WAIT_MAX" ]; then
        echo "[ERROR] 等待 ${START_WAIT_MAX} 秒仍未就绪，RClaw 启动失败"
        echo "[ERROR] 请检查上方 Node 输出中的报错原因"
        echo "[PROGRESS] start|0|启动超时"
        exit 1
    fi
done

# ================================================================
# 进度标记：100%
# ================================================================
echo "[INFO] ✅ 服务就绪"
echo "[PROGRESS] start|100|服务已就绪"

# ================================================================
# 脚本结束，但 Node 进程仍在后台运行
# Manager 通过管道捕获 Node 的输出
# ================================================================
