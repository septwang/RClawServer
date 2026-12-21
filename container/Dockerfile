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
# python3 + make + g++ + cmake：编译 C++ 原生模块
# ----------------------------------------------------------
RUN apt-get update && apt-get install -y \
    python3 \
    make \
    g++ \
    cmake \
    && rm -rf /var/lib/apt/lists/*

# ----------------------------------------------------------
# 复制 package.json 和 package-lock.json
# 先复制这两个文件是为了利用 Docker 的层缓存：
# 如果依赖没变，下次构建可以跳过 npm install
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
# 删除 devDependencies，减小最终镜像体积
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
# 从构建阶段复制运行时需要的文件
# node_modules：包含已编译的原生模块
# dist：TypeScript 编译后的 JavaScript 文件
# ----------------------------------------------------------
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

# ----------------------------------------------------------
# 设置 Node.js 生产模式
# ----------------------------------------------------------
ENV NODE_ENV=production

# ----------------------------------------------------------
# ★以非 root 运行（别删）★
#   基础镜像自带 node(1000)，但没设 USER → 默认 root；root 往 bind mount
#   （= 宿主机 groups/{jid}）里写的文件，后端（uid 1000）读不了也删不掉。
#   容器内没有需要 root 的操作（可写路径都是 bind mount）。
#   /home/node 放开权限：宿主机 uid 不是 1000 时（如 macOS 501）HOME 也要能写。
# ----------------------------------------------------------
RUN chmod 777 /home/node

USER node

# ----------------------------------------------------------
# 启动 Agent
# ----------------------------------------------------------
CMD ["node", "dist/src/index.js"]