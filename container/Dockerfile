# ============================================================
# 构建阶段
# ============================================================
FROM node:24-bookworm-slim AS builder

WORKDIR /app

# ----------------------------------------------------------
# 换国内 Debian 源（清华源），加速 apt-get
# ----------------------------------------------------------
RUN sed -i 's/deb.debian.org/mirrors.aliyun.com/g' /etc/apt/sources.list.d/debian.sources && \
    sed -i 's/security.debian.org/mirrors.aliyun.com/g' /etc/apt/sources.list.d/debian.sources

# ----------------------------------------------------------
# 安装编译工具
# ----------------------------------------------------------
RUN apt-get update && apt-get install -y \
    python3 \
    make \
    g++ \
    cmake \
    && rm -rf /var/lib/apt/lists/*

# ----------------------------------------------------------
# 复制 package.json 和 package-lock.json
# ----------------------------------------------------------
#COPY agent-runner/package*.json ./

# ----------------------------------------------------------
# 安装 npm 依赖
# ----------------------------------------------------------
#RUN npm install && npm audit fix

# ----------------------------------------------------------
# 复制源码
# ----------------------------------------------------------
COPY agent-runner/ ./

# ----------------------------------------------------------
# 编译 TypeScript
# ----------------------------------------------------------
RUN npm run build

# ----------------------------------------------------------
# 删除 devDependencies
# ----------------------------------------------------------
RUN npm prune --production

# ============================================================
# 最终运行镜像
# ============================================================
FROM node:24-bookworm-slim

WORKDIR /app

# 换国内源（和构建阶段一样）
RUN sed -i 's/deb.debian.org/mirrors.aliyun.com/g' /etc/apt/sources.list.d/debian.sources && \
    sed -i 's/security.debian.org/mirrors.aliyun.com/g' /etc/apt/sources.list.d/debian.sources
# ----------------------------------------------------------
# 安装 OpenDataLoader PDF 所需的 Java 运行时 + 中文 locale
# ----------------------------------------------------------
RUN apt-get update && \
    apt-get install -y default-jre-headless locales && \
    echo "zh_CN.UTF-8 UTF-8" > /etc/locale.gen && \
    locale-gen zh_CN.UTF-8 && \
    update-locale LANG=zh_CN.UTF-8 LC_ALL=zh_CN.UTF-8 && \
    rm -rf /var/lib/apt/lists/*

ENV LANG=zh_CN.UTF-8
ENV LC_ALL=zh_CN.UTF-8
# ----------------------------------------------------------
# 从构建阶段复制运行时文件
# ----------------------------------------------------------
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

# ----------------------------------------------------------
# 创建工作目录
# ----------------------------------------------------------
RUN mkdir -p /workspace/group /workspace/global /workspace/extra \
    /workspace/ipc/messages /workspace/ipc/tasks /workspace/ipc/input \
    /workspace/ipc/embedding/requests /workspace/ipc/embedding/responses \
    /workspace/ipc/vision/requests /workspace/ipc/vision/responses \
    /workspace/ipc/browser/requests /workspace/ipc/browser/responses

# ----------------------------------------------------------
# 入口脚本
# Apple Container 只支持目录挂载，不支持文件挂载（如 /dev/null）
# 因此 .env 隐藏通过 mount --bind 在容器内完成，需要 root 权限
# 然后通过 setpriv 降权到主机用户
# ----------------------------------------------------------
    RUN <<'EOF'
cat > /app/entrypoint.sh <<'SCRIPT'
#!/bin/bash
set -e

# Shadow .env so the agent cannot read host secrets (requires root)
if [ "$(id -u)" = "0" ] && [ -f /workspace/project/.env ]; then
  mount --bind /dev/null /workspace/project/.env
fi

# Capture stdin (secrets JSON) to temp file
cat > /tmp/input.json

# Drop privileges if running as root (main-group containers)
if [ "$(id -u)" = "0" ] && [ -n "$RUN_UID" ]; then
  chown "$RUN_UID:$RUN_GID" /tmp/input.json /app/dist
  exec setpriv --reuid="$RUN_UID" --regid="$RUN_GID" --clear-groups -- node /app/dist/src/index.js < /tmp/input.json
fi

exec node /app/dist/src/index.js < /tmp/input.json
SCRIPT
chmod +x /app/entrypoint.sh
EOF

# ----------------------------------------------------------
# 设置目录权限
# ----------------------------------------------------------
RUN chown -R node:node /workspace && chmod 777 /home/node

# ----------------------------------------------------------
# Node.js 生产模式
# ----------------------------------------------------------
ENV NODE_ENV=production

# ----------------------------------------------------------
# 工作目录
# ----------------------------------------------------------
WORKDIR /app

# ----------------------------------------------------------
# 入口脚本读取 stdin JSON，输出 JSON 到 stdout
# ----------------------------------------------------------
ENTRYPOINT ["/app/entrypoint.sh"]
