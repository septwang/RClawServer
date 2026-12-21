#!/bin/bash
# ============================================================
# Agent 容器重建脚本
# 用法: ./rebuild-agent.sh [--clean] [--no-cache]
# 位置: container/ 目录下，和 Dockerfile 同级
# ============================================================

set -e

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

CLEAN_SESSION=false
NO_CACHE=false

for arg in "$@"; do
    case $arg in
        --clean) CLEAN_SESSION=true ;;
        --no-cache) NO_CACHE=true ;;
        *)
            echo "未知参数: $arg"
            echo "用法: ./rebuild-agent.sh [--clean] [--no-cache]"
            exit 1
            ;;
    esac
done

echo -e "${YELLOW}========================================${NC}"
echo -e "${YELLOW}   Agent 容器重建脚本${NC}"
echo -e "${YELLOW}========================================${NC}"

# 定位到 container/ 目录
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

# 删除旧容器
echo -e "${GREEN}1. 删除旧容器...${NC}"
docker ps -a | grep rclaw-agent | awk '{print $1}' | xargs -r docker rm -f 2>/dev/null || true

# 删除旧镜像
echo -e "${GREEN}2. 删除旧镜像...${NC}"
docker rmi rclaw-agent:latest -f 2>/dev/null || true

# 清理 session（session 在项目根目录的 data/session/）
if [ "$CLEAN_SESSION" = true ]; then
    echo -e "${GREEN}3. 清理 session 缓存...${NC}"
    rm -rf ../data/session/*
    echo -e "   ✅ session 已清理"
else
    echo -e "${YELLOW}3. 跳过 session 清理 (使用 --clean 可清理)${NC}"
fi

# 清理 Docker 缓存
if [ "$NO_CACHE" = true ]; then
    echo -e "${GREEN}4. 清理 Docker 缓存...${NC}"
    docker system prune -f
else
    echo -e "${YELLOW}4. 跳过 Docker 缓存清理 (使用 --no-cache 可清理)${NC}"
fi

# 加载 node 基础镜像
echo -e "${GREEN}5. 加载 node 基础镜像...${NC}"
NODE_TAR="node-24-bookworm-slim.tar"
if [ -f "$NODE_TAR" ]; then
    echo -e "${GREEN}   → 从本地加载 node:24-bookworm-slim 镜像...${NC}"
    docker load -i "$NODE_TAR"
else
    echo -e "${YELLOW}   ⚠ 未找到 $NODE_TAR，将从远程拉取${NC}"
fi

# 进入 agent-runner 编译 TypeScript
cd agent-runner
echo -e "${GREEN}8. 编译 TypeScript...${NC}"
npm run build

# 返回 container/ 构建镜像
cd ..
echo -e "${GREEN}9. 构建 Docker 镜像...${NC}"

if [ "$NO_CACHE" = true ]; then
    docker build --no-cache -t rclaw-agent:latest .
else
    docker build -t rclaw-agent:latest .
fi

# 确认镜像
echo -e "${GREEN}10. 新镜像信息:${NC}"
docker images | grep rclaw-agent

echo -e "${GREEN}========================================${NC}"
echo -e "${GREEN}✅ 重建完成！${NC}"
echo -e "${YELLOW}查看日志: docker logs -f \$(docker ps -q --filter ancestor=rclaw-agent:latest)${NC}"
