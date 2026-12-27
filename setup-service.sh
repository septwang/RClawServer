#!/bin/bash
# ============================================================
# setup-service.sh —— 给 RClaw 配 systemd 开机自启（路径自动探测）
# ============================================================
#
# 用法（在项目根目录，root 执行）：
#
#   sudo ./setup-service.sh                 # 配好中台+主程序；只启动中台
#   sudo ./setup-service.sh --start-main    # 顺带把主程序也启动
#   sudo ./setup-service.sh --no-console    # 只配主程序（不装中台）

# 默认行为（重要）：
#   · 中台 rclaw-console.service：写 unit + 开机自启 + **立即启动**
#   · 主程序 rclaw.service      ：写 unit + 开机自启，**不立即启动**
#     （主程序由客户端/业务侧按需拉起，避免服务重启后自动跑起来抢容器）
#   sudo ./setup-service.sh --dry-run       # 只打印 unit 内容，不落盘
#   sudo ./setup-service.sh --no-start      # 装好但不立即启动
#   sudo ./setup-service.sh --uninstall     # 停用并删除 unit
#
# 可选参数：
#   --name rclaw            服务名前缀（主程序 <name>.service，中台 <name>-console.service）
#   --user admin            运行用户，默认取 sudo 前的用户（$SUDO_USER）
#
# 它会自动探测：
#   · 项目根目录（脚本所在目录）
#   · Node 运行时：优先 .node-version 对应的 runtime/node-v<版本>-<平台>-<架构>/bin/node，没有就用系统 node
#   · 中台目录（有 console/package.json 才允许 --console）
#
# 生成的 unit 和手动写的一致，只是路径全部按当前机器填。
# ============================================================

set -euo pipefail
cd "$(dirname "$0")"
ROOT="$(pwd)"

NAME="rclaw"
RUN_USER="${SUDO_USER:-$(id -un)}"
WITH_CONSOLE=1
START_MAIN=0
DRY_RUN=0
NO_START=0
MODE="install"

while [ $# -gt 0 ]; do
  case "$1" in
    --console) WITH_CONSOLE=1 ;;
    --no-console) WITH_CONSOLE=0 ;;
    --start-main) START_MAIN=1 ;;
    --name) shift; NAME="${1:-rclaw}" ;;
    --user) shift; RUN_USER="${1:-$RUN_USER}" ;;
    --dry-run) DRY_RUN=1 ;;
    --no-start) NO_START=1 ;;
    --uninstall) MODE="uninstall" ;;
    -h|--help) sed -n '2,30p' "$0"; exit 0 ;;
    *) echo "未知参数：$1"; exit 1 ;;
  esac
  shift
done

log() { echo "[$(date '+%H:%M:%S')] $*"; }
die() { echo "❌ $*" >&2; exit 1; }

[ "$DRY_RUN" = "1" ] || [ "$(id -u)" = "0" ] || die "请用 root 执行（sudo ./setup-service.sh；只看内容用 --dry-run）"

UNIT_DIR="/etc/systemd/system"
MAIN_UNIT="$UNIT_DIR/$NAME.service"
CONSOLE_UNIT="$UNIT_DIR/$NAME-console.service"

# ---------- 卸载 ----------
if [ "$MODE" = "uninstall" ]; then
  for u in "$MAIN_UNIT" "$CONSOLE_UNIT"; do
    if [ -f "$u" ]; then
      systemctl disable --now "$(basename "$u")" 2>/dev/null || true
      rm -f "$u"
      echo "   已删除 $(basename "$u")"
    fi
  done
  systemctl daemon-reload
  log "✅ 已卸载（代码和 .env 没动）"
  exit 0
fi

# ---------- 探测 Node ----------
OS="$(uname -s | tr '[:upper:]' '[:lower:]')"        # linux / darwin
ARCH="$(uname -m)"                                    # x86_64 / arm64
case "$ARCH" in
  x86_64|amd64) ARCH=x64 ;;
  aarch64|arm64) ARCH=arm64 ;;
esac

NODE_VERSION="$(tr -d '[:space:]' < "$ROOT/.node-version" 2>/dev/null || true)"
NODE_CANDIDATES=()
[ -n "$NODE_VERSION" ] && NODE_CANDIDATES+=("$ROOT/runtime/node-v${NODE_VERSION}-${OS}-${ARCH}/bin/node")
NODE_CANDIDATES+=("$ROOT/runtime/node-${OS}-${ARCH}/bin/node" "$ROOT/runtime/node-linux-x64/bin/node")
for cand in "${NODE_CANDIDATES[@]}"; do
  [ -x "$cand" ] && NODE_BIN="$cand" && break
done
if [ -z "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node || true)"
fi
[ -n "$NODE_BIN" ] && [ -x "$NODE_BIN" ] || die "找不到 Node：runtime/ 里没有，系统也没装 node"

NODE_DIR="$(dirname "$NODE_BIN")"
NODE_VER="$("$NODE_BIN" -v 2>/dev/null || echo '?')"

# ---------- 前置检查 ----------
if [ -f "$ROOT/dist/index.js" ]; then :; elif [ "$DRY_RUN" = "1" ]; then
  echo "⚠️  （dry-run）没有 dist/index.js，只演示 unit 内容"
else
  die "没有 dist/index.js —— 先在 $ROOT 跑 npm run build"
fi
[ -f "$ROOT/package.json" ] || die "这里不像 RClaw 项目根目录：缺 package.json"
if [ "$WITH_CONSOLE" = "1" ] && [ ! -d "$ROOT/console" ]; then
  WITH_CONSOLE=0
  echo "ℹ️  没有 console/ 目录：只配主程序"
elif [ "$WITH_CONSOLE" = "1" ] && [ ! -f "$ROOT/console/dist/server.js" ]; then
  WITH_CONSOLE=0
  echo "⚠️  console/dist/server.js 不存在（先 npm run build），这次只配主程序"
fi

# 运行用户必须能读写项目目录
if ! id "$RUN_USER" >/dev/null 2>&1; then
  die "用户不存在：$RUN_USER"
fi

log "项目目录：$ROOT"
log "运行用户：$RUN_USER"
log "Node     ：${NODE_BIN}（${NODE_VER}）"

# docker 组（主程序要创建 agent 容器）
DOCKER_GROUP_LINE=""
if getent group docker >/dev/null 2>&1; then
  DOCKER_GROUP_LINE="SupplementaryGroups=docker"
  log "docker 组：存在（会加 SupplementaryGroups=docker）"
  if ! id -nG "$RUN_USER" | tr ' ' '\n' | grep -qx docker; then
    log "⚠️  $RUN_USER 不在 docker 组：sudo usermod -aG docker ${RUN_USER}（重新登录生效）"
  fi
fi

# ---------- 生成主程序 unit ----------
write_main() {
cat <<EOF
[Unit]
Description=RClaw Application ($NAME)
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
User=$RUN_USER
WorkingDirectory=$ROOT
Environment=NODE_ENV=production
Environment=PATH=$NODE_DIR:/usr/local/bin:/usr/bin:/bin
EnvironmentFile=-$ROOT/.env
ExecStart=$NODE_BIN $ROOT/dist/index.js
Restart=always
RestartSec=5
LimitNOFILE=65535
$DOCKER_GROUP_LINE

[Install]
WantedBy=multi-user.target
EOF
}

# ---------- 生成中台 unit ----------
write_console() {
cat <<EOF
[Unit]
Description=RClaw Console ($NAME-console)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$RUN_USER
WorkingDirectory=$ROOT/console
Environment=NODE_ENV=production
Environment=PATH=$NODE_DIR:/usr/local/bin:/usr/bin:/bin
EnvironmentFile=-$ROOT/console/.env
ExecStart=$NODE_BIN $ROOT/console/dist/server.js
Restart=always
RestartSec=5
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
EOF
}

if [ "$DRY_RUN" = "1" ]; then
  echo "===== $MAIN_UNIT ====="
  write_main
  if [ "$WITH_CONSOLE" = "1" ]; then
    echo
    echo "===== $CONSOLE_UNIT ====="
    write_console
  fi
  exit 0
fi

# ---------- 落盘 ----------
log "写 $MAIN_UNIT"
write_main > "$MAIN_UNIT"
chmod 644 "$MAIN_UNIT"

if [ "$WITH_CONSOLE" = "1" ]; then
  log "写 $CONSOLE_UNIT"
  write_console > "$CONSOLE_UNIT"
  chmod 644 "$CONSOLE_UNIT"
fi

systemctl daemon-reload

# ---------- 启用 ----------
# 约定：中台启动，主程序只 enable 不启动
systemctl enable "$NAME.service" >/dev/null 2>&1 || true

if [ "$WITH_CONSOLE" = "1" ]; then
  systemctl enable "$NAME-console.service" >/dev/null 2>&1 || true
fi

if [ "$NO_START" = "1" ]; then
  log "已 enable（--no-start：中台和主程序都没启动）"
else
  # 1) 中台：配好就启动
  if [ "$WITH_CONSOLE" = "1" ]; then
    systemctl restart "$NAME-console.service"
    log "✅ $NAME-console 已启动"
  fi

  # 2) 主程序：只配置，不启动
  log "⏸  $NAME 已配置（开机自启），**未启动** —— 需要时手动：systemctl start $NAME"

  # 3) 明确要求才启动主程序
  if [ "$START_MAIN" = "1" ]; then
    systemctl restart "$NAME.service"
    log "✅ $NAME 已启动（--start-main）"
  fi
fi

# ---------- 状态 ----------
echo
if [ "$WITH_CONSOLE" = "1" ]; then
  systemctl --no-pager --lines=0 status "$NAME-console.service" 2>/dev/null | head -5 || true
fi
echo "主程序 $NAME.service：$(systemctl is-enabled "$NAME.service" 2>/dev/null || echo disabled) / $(systemctl is-active "$NAME.service" 2>/dev/null || echo inactive)" 

echo
echo "—— 常用命令 ——"
echo "   看状态：systemctl status $NAME（主程序默认不启动）"
[ "$WITH_CONSOLE" = "1" ] && echo "   中台  ：systemctl status $NAME-console"
echo "   看日志：journalctl -u $NAME -f"
echo "   启动主程序：systemctl start $NAME"
echo "   重启  ：systemctl restart $NAME"
echo "   停用  ：systemctl disable --now $NAME"
echo "   卸载  ：sudo $0 --uninstall"
