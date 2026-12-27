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
# 1. 停止主程序
# ============================================================
echo ""
echo -e "${YELLOW}🔍 检查 RClaw 主程序...${NC}"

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
