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

# 检测操作系统，选择合适的 Node.js 路径
if [[ "$OSTYPE" == "darwin"* ]]; then
    # macOS ARM64
    NODE_PATH="$SCRIPT_DIR/runtime/node-darwin-arm64/bin/node"
elif [[ "$OSTYPE" == "linux-gnu"* ]] || [[ "$OSTYPE" == "linux-musl"* ]]; then
    # Linux
    if [[ -f "$SCRIPT_DIR/runtime/node-linux-x64/bin/node" ]]; then
        NODE_PATH="$SCRIPT_DIR/runtime/node-linux-x64/bin/node"
    else
        NODE_PATH="node"
    fi
else
    echo "[ERROR] 不支持的操作系统: $OSTYPE"
    echo "[PROGRESS] start|0|不支持的操作系统"
    exit 1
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
echo "[PROGRESS] start|40|检查 API Key..."

# ----------------------------------------------------------------
# 只检查一件事：.env 里有没有一个能用的 API Key
#
# 纯云端版不加载任何本地模型，所以这里**不再检查模型文件/模型服务**
# （那些检查在云端版里没有意义，只会让启动凭白失败）。
# 真正会挡住启动的只有"没配 Key" —— embedding 和 vision 都调不通。
#
# 三个键任一有值即可（优先级：独立 Key > 共用 Key）
# ----------------------------------------------------------------
API_KEY_OK=0
for _k in RCLAW_EMBEDDING_API_KEY RCLAW_VISION_API_KEY DASHSCOPE_API_KEY; do
    _v=$(grep -E "^[[:space:]]*${_k}[[:space:]]*=" .env 2>/dev/null | tail -1 | cut -d= -f2- | tr -d ' "'\''' 2>/dev/null)
    if [[ -n "$_v" ]]; then
        API_KEY_OK=1
        _api_key="$_v"
        break
    fi
done

if [[ "$API_KEY_OK" -eq 0 ]]; then
    echo "[ERROR] .env 里没有可用的 API Key"
    echo "[ERROR] 请在 .env 里配置 DASHSCOPE_API_KEY=sk-xxxx（阿里云百炼）"
    echo "[PROGRESS] start|0|缺少 API Key"
    exit 1
fi

# ----------------------------------------------------------------
# 「有值」不等于「能用」：拿这个 Key 真调一次百炼接口
#
#   - 用最便宜的 text-embedding-v3 发一个单词，只看 HTTP 状态码
#   - 200         → Key 有效
#   - 401 / 403   → Key 无效（或没开通这个服务）
#   - 超时 / 连不上 → **也拒绝启动**：连不上就没法确认 Key 能用，
#     带着一个没验证过的 Key 起服务，后面 embedding 全失败更难查。
#     确实在离线环境跑，用 START_SKIP_KEY_CHECK=1 显式跳过。
#
# 想跳过这一步（比如在完全离线的机器上）：START_SKIP_KEY_CHECK=1 ./start.sh
# ----------------------------------------------------------------
if [[ "${START_SKIP_KEY_CHECK:-0}" != "1" ]]; then
    _base=$(grep -E "^[[:space:]]*RCLAW_EMBEDDING_BASE_URL[[:space:]]*=" .env 2>/dev/null | tail -1 | cut -d= -f2- | tr -d ' "'\''' 2>/dev/null)
    _base=${_base:-https://dashscope.aliyuncs.com/api/v1}
    echo "[INFO] 正在验证 API Key（调一次 text-embedding-v3）..."
    _code=$(curl -s -o /tmp/rclaw-keycheck.json -w "%{http_code}" --max-time 10 \
        -X POST "${_base%/}/services/embeddings/text-embedding/text-embedding" \
        -H "Authorization: Bearer ${_api_key}" \
        -H "Content-Type: application/json" \
        -d '{"model":"text-embedding-v3","input":{"texts":["ping"]}}' 2>/dev/null)
    case "$_code" in
        200)
            echo "[INFO] ✅ API Key 有效"
            ;;
        401|403)
            echo "[ERROR] API Key 无效（HTTP ${_code}）：Key 错了，或这个 Key 没开通百炼的 embedding 服务"
            echo "[ERROR] 到 https://bailian.console.aliyun.com/ 重新生成一个再填进 .env"
            echo "[PROGRESS] start|0|API Key 无效"
            exit 1
            ;;
        000|"")
            echo "[ERROR] 连不上百炼（走不到鉴权这一步），没法确认 API Key 是否可用"
            echo "[ERROR] 检查：这台机器能出外网吗？DNS 通吗？代理配了吗？"
            echo "[ERROR] 如果确定要跳过这项检查：START_SKIP_KEY_CHECK=1 ./start.sh"
            echo "[PROGRESS] start|0|连不上百炼"
            exit 1
            ;;
        *)
            echo "[WARN] 验证 API Key 返回 HTTP ${_code}（不是 200，但也不是鉴权失败），继续启动"
            echo "[WARN] 响应：$(head -c 200 /tmp/rclaw-keycheck.json 2>/dev/null)"
            ;;
    esac
fi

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

# 服务由 systemd 托管：判活用 `sudo systemctl status rclaw`
#   （退出码 0 = active(running)；3 = inactive —— 正好用来判断）
if command -v systemctl >/dev/null 2>&1 && systemctl cat rclaw.service >/dev/null 2>&1; then
    if sudo systemctl status rclaw >/dev/null 2>&1; then
        echo "[INFO] 服务已在运行 (PID: $(systemctl show -p MainPID --value rclaw 2>/dev/null))"
        echo "[PROGRESS] start|100|服务已在运行"
        exit 0
    fi
else
    EXISTING_PID=$(pgrep -f "dist/index.js" 2>/dev/null | head -1)
    if [[ -n "$EXISTING_PID" ]]; then
        echo "[INFO] 服务已在运行 (PID: $EXISTING_PID)"
        echo "[PROGRESS] start|100|服务已在运行"
        exit 0
    fi
fi

# ================================================================
# 进度标记：80%
# ================================================================
echo "[PROGRESS] start|80|启动 RClaw 服务..."

# ================================================================
# 用 systemd 启动（rclaw.service 里跑的是 node dist/index.js）
#
#   本脚本负责"启动前的检查"，真正的服务交给 systemd：
#     - 进程由 systemd 托管（挂了自动拉起、开机自启）
#     - 本脚本退出后服务继续跑，不依赖这个 shell
#   没有 systemd 的环境（macOS 开发机）退回直接起 node。
# ================================================================
if command -v systemctl >/dev/null 2>&1 && systemctl cat rclaw.service >/dev/null 2>&1; then
    echo "[INFO] 用 systemd 启动: systemctl start rclaw"
    sudo systemctl start rclaw
    RC=$?
    if [[ $RC -ne 0 ]]; then
        echo "[ERROR] systemctl start rclaw 失败（退出码 ${RC}）"
        echo "[ERROR] 看详细原因: sudo systemctl status rclaw --no-pager -l"
        echo "[PROGRESS] start|0|systemd 启动失败"
        exit 1
    fi
    PID=$(systemctl show -p MainPID --value rclaw 2>/dev/null)
    echo "[INFO] PID: ${PID:-（systemd 托管）}"
else
    # 没有 systemd：直接起 node（macOS / 容器里调试用）
    echo "[INFO] 没有 systemd，直接启动 node dist/index.js"
    "$NODE_PATH" dist/index.js 2>&1 &
    PID=$!
    echo "[INFO] PID: $PID"
fi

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