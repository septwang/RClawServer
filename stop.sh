#!/bin/bash
# ============================================================
# stop.sh - RClaw 停止脚本
# ============================================================

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
CYAN='\033[0;36m'
NC='\033[0m'

echo -e "${CYAN}=========================================="
echo "🛑 RClaw 停止脚本"
echo -e "==========================================${NC}"

STOPPED_ANY=false

# ============================================================
# 1. 停止主程序（systemd 托管时用 systemctl stop）
# ============================================================
echo ""
echo -e "${YELLOW}🔍 检查 RClaw 主程序...${NC}"

if command -v systemctl >/dev/null 2>&1; then
    # 先看活着没：status 退出码 0 = active
    if sudo systemctl status rclaw >/dev/null 2>&1; then
        echo "   服务在运行，执行: sudo systemctl stop rclaw"
        sudo systemctl stop rclaw
        RC=$?
        if [[ $RC -ne 0 ]]; then
            echo -e "   ${RED}❌ systemctl stop rclaw 失败（退出码 ${RC}）${NC}"
            echo "   看详细原因: sudo systemctl status rclaw --no-pager -l"
        else
            echo -e "   ${GREEN}✅ RClaw 主程序已停止${NC}"
            STOPPED_ANY=true
        fi
    else
        # status 非 0：可能是 inactive，也可能是这个 unit 不存在 —— 再看一眼
        if systemctl cat rclaw.service >/dev/null 2>&1; then
            echo "   RClaw 主程序未运行（unit 存在，当前 inactive）"
        else
            echo "   没有 rclaw.service，按进程停"
            MAIN_PIDS=$(pgrep -f "dist/index.js" 2>/dev/null || true)
            if [ -n "$MAIN_PIDS" ]; then
                echo "   发现进程: $MAIN_PIDS（可能需要 sudo，用 kill -TERM）"
                sudo kill $MAIN_PIDS 2>/dev/null || kill $MAIN_PIDS 2>/dev/null || true
                sleep 3
                STILL=$(pgrep -f "dist/index.js" 2>/dev/null || true)
                if [ -n "$STILL" ]; then
                    sudo kill -9 $STILL 2>/dev/null || kill -9 $STILL 2>/dev/null || true
                fi
                echo -e "   ${GREEN}✅ 已按进程停止${NC}"
                STOPPED_ANY=true
            fi
        fi
    fi
else
    # 没有 systemd（macOS / 容器）：按进程停
    MAIN_PIDS=$(pgrep -f "dist/index.js" 2>/dev/null || true)
    if [ -z "$MAIN_PIDS" ]; then
        echo "   RClaw 主程序未运行"
    else
        echo "   发现 RClaw 主程序进程: $MAIN_PIDS"
        for pid in $MAIN_PIDS; do
            echo "   正在停止 PID $pid..."
            kill $pid 2>/dev/null || true
        done
        sleep 5
        REMAINING=$(pgrep -f "dist/index.js" 2>/dev/null || true)
        if [ -n "$REMAINING" ]; then
            echo "   进程未响应，强制终止..."
            for pid in $REMAINING; do
                kill -9 $pid 2>/dev/null || true
            done
            echo -e "   ${YELLOW}⚠️  已强制终止${NC}"
        else
            echo -e "   ${GREEN}✅ RClaw 主程序已停止${NC}"
        fi
        STOPPED_ANY=true
    fi
fi

# ============================================================
# 1b. 兜底：按端口强杀
# ============================================================
#   为什么还要这一步：
#     systemd 的 unit 名/命令行可能跟脚本假设的不一样
#     （比如不是 rclaw.service、或者跑的是 tsx 而不是 node dist/index.js），
#     这时候上面两条路都找不到它 —— 但**端口是硬的**：
#     3000/3001/3004 只要还占着，就是主程序还在。
#   用 fuser/lsof 两个都试，谁在就杀谁。
echo ""
echo -e "${YELLOW}🔍 兜底检查端口 3000/3001/3004...${NC}"

for _port in 3000 3001 3004; do
    _pids=""
    if command -v fuser >/dev/null 2>&1; then
        _pids=$(sudo fuser ${_port}/tcp 2>/dev/null || true)
    elif command -v lsof >/dev/null 2>&1; then
        _pids=$(sudo lsof -ti:${_port} 2>/dev/null || true)
    fi
    _pids=$(echo "$_pids" | tr -s ' ' '\n' | grep -E '^[0-9]+$' | sort -u | tr '\n' ' ')
    if [ -n "$_pids" ]; then
        echo "   端口 ${_port} 仍被占用: ${_pids}，强制停止"
        sudo kill -TERM $_pids 2>/dev/null || true
        sleep 2
        for _p in $_pids; do
            kill -0 "$_p" 2>/dev/null && sudo kill -9 "$_p" 2>/dev/null || true
        done
        STOPPED_ANY=true
    else
        echo "   端口 ${_port} 已空闲"
    fi
done

# ============================================================
# 2. 停止浏览器服务
# ============================================================
echo ""
echo -e "${YELLOW}🔍 检查浏览器服务...${NC}"

BROWSER_PIDS=$(pgrep -f "browser-mcp-service" 2>/dev/null || true)

if [ -z "$BROWSER_PIDS" ]; then
    echo "   浏览器服务未运行"
else
    echo "   发现浏览器服务进程: $BROWSER_PIDS"
    for pid in $BROWSER_PIDS; do
        echo "   正在停止 PID $pid..."
        kill $pid 2>/dev/null || true
    done
    sleep 5

    REMAINING=$(pgrep -f "browser-mcp-service" 2>/dev/null || true)
    if [ -n "$REMAINING" ]; then
        for pid in $REMAINING; do
            kill -9 $pid 2>/dev/null || true
        done
    fi
    echo -e "   ${GREEN}✅ 浏览器服务已停止${NC}"
    STOPPED_ANY=true
fi

# ============================================================
# 3. 停止模型服务
# ============================================================
echo ""
echo -e "${YELLOW}🔍 检查模型服务...${NC}"

MODEL_PIDS=$(pgrep -f "model-ipc-service" 2>/dev/null || true)

if [ -z "$MODEL_PIDS" ]; then
    echo "   模型服务未运行"
else
    echo "   发现模型服务进程: $MODEL_PIDS"
    for pid in $MODEL_PIDS; do
        echo "   正在停止 PID $pid..."
        kill $pid 2>/dev/null || true
    done
    sleep 5

    REMAINING=$(pgrep -f "model-ipc-service" 2>/dev/null || true)
    if [ -n "$REMAINING" ]; then
        for pid in $REMAINING; do
            kill -9 $pid 2>/dev/null || true
        done
    fi
    echo -e "   ${GREEN}✅ 模型服务已停止${NC}"
    STOPPED_ANY=true
fi

# ============================================================
# 4. 停止残留容器 (macOS)
# ============================================================
echo ""
echo -e "${YELLOW}🔍 检查残留容器...${NC}"

if command -v container &> /dev/null; then
    # 注意：本环境 container ls -q --filter 不生效，改用 container list + grep
    RCLAW_CONTAINERS=$(container list 2>/dev/null | grep "rclaw-" | awk '{print $1}' || true)
    if [ -n "$RCLAW_CONTAINERS" ]; then
        echo "   发现残留容器，正在清理..."
        for container_id in $RCLAW_CONTAINERS; do
            container stop $container_id 2>/dev/null || true
        done
        echo -e "   ${GREEN}✅ 残留容器已清理${NC}"
        STOPPED_ANY=true
    else
        echo "   无残留容器"
    fi
fi

# ============================================================
# 5. 停止残留容器 (Linux)
# ============================================================
if command -v docker &> /dev/null; then
    RCLAW_CONTAINERS=$(docker ps -q --filter "name=rclaw-" 2>/dev/null || true)
    if [ -n "$RCLAW_CONTAINERS" ]; then
        echo "   发现残留容器，正在清理..."
        for container_id in $RCLAW_CONTAINERS; do
            docker stop $container_id 2>/dev/null || true
        done
        echo -e "   ${GREEN}✅ 残留容器已清理${NC}"
        STOPPED_ANY=true
    else
        echo "   无残留容器"
    fi
fi

# ============================================================
# 6. 结果
# ============================================================
echo ""
echo -e "${CYAN}=========================================="
if [ "$STOPPED_ANY" = true ]; then
    echo -e "${GREEN}✅ RClaw 已停止${NC}"
else
    echo -e "${YELLOW}⚠️  RClaw 未在运行${NC}"
fi
echo -e "==========================================${NC}"
