#!/bin/bash
# ============================================================
# setup-proxy.sh —— 给客户机配 nginx 反代 + 自动 TLS（两个域名）
# ============================================================
#
# 用法（在客户服务器上，root 执行）：
#
#   ./setup-proxy.sh                     # 交互式：问两个域名 + 邮箱
#   ./setup-proxy.sh \
#       --main api.example.com \
#       --console console.example.com \
#       --email you@example.com                 # 全自动
#
# 可选参数：
#   --main-port 3000       主程序（RClaw 隧道）本机端口，默认 3000
#   --console-port 8443    中台本机端口，默认 8443
#   --staging              用 Let's Encrypt 测试环境（不占正式配额，调试用）
#   --force-renew          强制重签证书
#   --nginx-stable         从 nginx.org 装稳定版（1.25+，支持 http2 on;）
#                          ⚠️ 会替换发行版 nginx，配置改写到 conf.d/
#   --no-install           不自动安装 nginx/certbot
#   --renew                只续期 + reload（不改配置）
#   --uninstall            删配置（证书保留）
#
# 它做什么：
#   1. 检查/安装 nginx、certbot
#   2. 写 HTTP 配置（ACME 验证 + 跳转 443）
#   3. certbot webroot 签两张证书（主程序、中台各一张）
#   4. 写 HTTPS 反代配置（WebSocket 升级、长超时、大上传）
#   5. 装续期钩子：续期成功后自动 nginx -t && reload
#   6. 开 certbot.timer（每天两次检查续期）
#
# 注意：
#   · 两个域名都要先解析到这台机器；脚本会提示当前解析结果
#   · 主程序/中台**只监听本机或内网**，公网只开 80/443
#   · 中台要给容器访问（172.17.0.1:8443），所以 BIND_HOST 仍是 0.0.0.0，
#     靠安全组只放 80/443 来挡住公网 8443
# ============================================================

set -euo pipefail

MAIN_DOMAIN=""
CONSOLE_DOMAIN=""
EMAIL=""
MAIN_PORT=3000
CONSOLE_PORT=8443
STAGING=0
FORCE=0
NO_INSTALL=0
NGINX_ORG=0
MODE="setup"

CONF=""   # 装完 nginx 再按发行版/nginx.org 决定
CONF_SITES="/etc/nginx/sites-available/rclaw-proxy.conf"
CONF_CONFD="/etc/nginx/conf.d/rclaw-proxy.conf"
WEBROOT="/var/www/certbot"
HOOK="/etc/letsencrypt/renewal-hooks/deploy/rclaw-reload-nginx.sh"

log()  { echo "[$(date '+%H:%M:%S')] $*"; }
die()  { echo "❌ $*" >&2; exit 1; }
need_root() { [ "$(id -u)" = "0" ] || die "请用 root 执行（sudo ./setup-proxy.sh）"; }

# nginx 没在跑时 reload 会失败（set -e 直接把脚本干掉）→ 统一走这里
reload_nginx() {
  if systemctl is-active --quiet nginx 2>/dev/null; then
    systemctl reload nginx
  else
    systemctl start nginx
  fi
}

while [ $# -gt 0 ]; do
  case "$1" in
    --main) shift; MAIN_DOMAIN="${1:-}" ;;
    --console) shift; CONSOLE_DOMAIN="${1:-}" ;;
    --email) shift; EMAIL="${1:-}" ;;
    --main-port) shift; MAIN_PORT="${1:-3000}" ;;
    --console-port) shift; CONSOLE_PORT="${1:-8443}" ;;
    --staging) STAGING=1 ;;
    --force-renew) FORCE=1 ;;
    --no-install) NO_INSTALL=1 ;;
    --nginx-stable) NGINX_ORG=1 ;;
    --renew) MODE="renew" ;;
    --uninstall) MODE="uninstall" ;;
    -h|--help) sed -n '2,45p' "$0"; exit 0 ;;
    *) die "未知参数：$1" ;;
  esac
  shift
done

need_root

# Debian/Ubuntu use apt; Rocky/AlmaLinux/CentOS Stream/RHEL use dnf.
OS_FAMILY=""
if command -v apt-get >/dev/null 2>&1; then
  OS_FAMILY="debian"
elif command -v dnf >/dev/null 2>&1; then
  OS_FAMILY="redhat"
else
  die "不支持的包管理器：需要 apt-get 或 dnf"
fi

# ---------- 只续期 ----------
if [ "$MODE" = "renew" ]; then
  log "续期证书…"
  certbot renew --quiet || die "certbot renew 失败"
  nginx -t && reload_nginx
  log "✅ 续期完成并已 reload nginx"
  exit 0
fi

# ---------- 卸载 ----------
if [ "$MODE" = "uninstall" ]; then
  rm -f "$CONF_SITES" "$CONF_CONFD" /etc/nginx/sites-enabled/rclaw-proxy.conf
  nginx -t && reload_nginx || true
  log "✅ 已删除 nginx 配置（证书保留在 /etc/letsencrypt）"
  exit 0
fi

# ---------- 交互补齐参数 ----------
if [ -z "$MAIN_DOMAIN" ]; then
  read -rp "主程序域名（例如 api.example.com）: " MAIN_DOMAIN
fi
if [ -z "$CONSOLE_DOMAIN" ]; then
  read -rp "中台域名（例如 console.example.com）: " CONSOLE_DOMAIN
fi
if [ -z "$EMAIL" ]; then
  read -rp "证书通知邮箱: " EMAIL
fi

[ -n "$MAIN_DOMAIN" ] || die "主程序域名不能为空"
[ -n "$CONSOLE_DOMAIN" ] || die "中台域名不能为空"
[ -n "$EMAIL" ] || die "邮箱不能为空（Let's Encrypt 要求）"
[ "$MAIN_DOMAIN" != "$CONSOLE_DOMAIN" ] || die "两个域名不能相同"

# ---------- 依赖 ----------
if ! command -v nginx >/dev/null 2>&1 || ! command -v certbot >/dev/null 2>&1; then
  if [ "$NO_INSTALL" = "1" ]; then
    die "缺 nginx 或 certbot，且指定了 --no-install"
  fi
  if [ "$NGINX_ORG" = "1" ] && [ "$OS_FAMILY" = "debian" ]; then
    log "从 nginx.org 安装稳定版（会替换发行版 nginx）…"
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl gnupg2 ca-certificates lsb-release
    curl -fsSL https://nginx.org/keys/nginx_signing.key \
      | gpg --dearmor -o /usr/share/keyrings/nginx-archive-keyring.gpg
    . /etc/os-release
    echo "deb [signed-by=/usr/share/keyrings/nginx-archive-keyring.gpg] http://nginx.org/packages/ubuntu ${VERSION_CODENAME} nginx" \
      > /etc/apt/sources.list.d/nginx.list
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nginx
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq certbot python3-certbot-nginx
  elif [ "$OS_FAMILY" = "redhat" ]; then
    if [ "$NGINX_ORG" = "1" ]; then
      log "nginx.org 稳定版分支仅用于 Debian/Ubuntu，RHEL 系改用发行版 nginx"
    fi
    log "安装 nginx + certbot（dnf / EPEL）…"
    dnf install -y epel-release || log "⚠️ epel-release 安装失败；如 certbot 不可用请手动启用 EPEL"
    dnf install -y nginx certbot python3-certbot-nginx
  else
    log "安装 nginx + certbot…"
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nginx certbot python3-certbot-nginx
  fi
fi
command -v nginx >/dev/null || die "nginx 装不上"
command -v certbot >/dev/null || die "certbot 装不上"

# RHEL 系：firewalld 默认会挡 80/443；SELinux 默认会挡 nginx 连接本机 upstream。
if command -v firewall-cmd >/dev/null 2>&1 && systemctl is-active --quiet firewalld; then
  firewall-cmd --permanent --add-service=http >/dev/null 2>&1 || true
  firewall-cmd --permanent --add-service=https >/dev/null 2>&1 || true
  firewall-cmd --reload >/dev/null 2>&1 || true
  log "firewalld 已放行 http/https"
fi
if command -v getenforce >/dev/null 2>&1 && [ "$(getenforce 2>/dev/null || true)" != "Disabled" ] && command -v setsebool >/dev/null 2>&1; then
  setsebool -P httpd_can_network_connect 1 || log "⚠️ 设置 SELinux httpd_can_network_connect 失败"
fi

# ---------- nginx 版本：决定 http2 写法 ----------
#   1.25.1+ ：listen 443 ssl; + http2 on;
#   1.25 以前：listen 443 ssl http2;（http2 on 会报 unknown directive）
NGX_VER="$(nginx -v 2>&1 | sed -n 's#.*nginx/\([0-9][0-9.]*\).*#\1#p')"
if printf '%s\n%s\n' "1.25.1" "${NGX_VER:-0}" | sort -V -C 2>/dev/null; then
  LISTEN443="listen 443 ssl;"
  H2_LINE="http2 on;"
else
  LISTEN443="listen 443 ssl http2;"
  H2_LINE=""
fi
log "nginx 版本 ${NGX_VER:-未知}，http2 写法：${LISTEN443}"

# nginx.org 的包默认不 include sites-enabled/，配置直接写 conf.d/
# ★用 nginx.conf 本身判断★：nginx -T 在配置已损坏时会失败，导致误判到 conf.d
if grep -qE 'include[[:space:]]+.*sites-enabled' /etc/nginx/nginx.conf 2>/dev/null; then
  CONF="$CONF_SITES"
else
  CONF="$CONF_CONFD"
fi
log "配置文件：$CONF"

# 只保留一份配置：清掉另一侧的旧文件/悬挂软链，避免 server_name 冲突
if [ "$CONF" = "$CONF_SITES" ]; then
  rm -f "$CONF_CONFD"
else
  rm -f "$CONF_SITES" /etc/nginx/sites-enabled/rclaw-proxy.conf
fi


# ---------- 解析提示 ----------
for d in "$MAIN_DOMAIN" "$CONSOLE_DOMAIN"; do
  ip="$(getent hosts "$d" | awk '{print $1; exit}' || true)"
  if [ -z "$ip" ]; then
    log "⚠️  $d 解析不到 IP —— 证书签发会失败，先把 DNS 指过来"
  else
    log "    $d → $ip（请确认是本机公网 IP）"
  fi
done

# ---------- 端口监听提示 ----------
for p in "$MAIN_PORT" "$CONSOLE_PORT"; do
  if ss -lnt 2>/dev/null | awk '{print $4}' | grep -qE "[:.]$p$"; then
    log "    ✅ 本机 $p 端口在监听"
  else
    log "⚠️  本机 $p 端口没在监听 —— 反代会 502，先确认服务已启动"
  fi
done

mkdir -p "$WEBROOT"


BACKUP="/tmp/rclaw-proxy.conf.bak.$$"
[ -f "$CONF" ] && cp "$CONF" "$BACKUP"

# ---------- 1. HTTP 配置（只为签证书） ----------
log "写 HTTP 配置（ACME 验证用）…"
cat > "$CONF" <<EOF
# 由 setup-proxy.sh 生成 —— 改这里请重跑脚本
server {
    listen 80;
    server_name $MAIN_DOMAIN;
    location /.well-known/acme-challenge/ { root $WEBROOT; }
    location / { return 301 https://\$host\$request_uri; }
}
server {
    listen 80;
    server_name $CONSOLE_DOMAIN;
    location /.well-known/acme-challenge/ { root $WEBROOT; }
    location / { return 301 https://\$host\$request_uri; }
}
EOF

if [ "$CONF" = "$CONF_SITES" ]; then
  ln -sf "$CONF" /etc/nginx/sites-enabled/rclaw-proxy.conf
  [ -e /etc/nginx/sites-enabled/default ] && rm -f /etc/nginx/sites-enabled/default
else
  # 用 conf.d 时清理 sites 那边的旧文件/悬挂软链（否则 nginx.conf 的 include 会报错）
  rm -f "$CONF_SITES" /etc/nginx/sites-enabled/rclaw-proxy.conf
fi
nginx -t
reload_nginx

# ---------- 2. 签证书 ----------
CERTBOT_ARGS=(--webroot -w "$WEBROOT" --email "$EMAIL" --agree-tos --non-interactive)
[ "$STAGING" = "1" ] && CERTBOT_ARGS+=(--staging)
[ "$FORCE" = "1" ] && CERTBOT_ARGS+=(--force-renewal)

log "申请主程序证书：$MAIN_DOMAIN"
certbot certonly "${CERTBOT_ARGS[@]}" -d "$MAIN_DOMAIN" || die "主程序证书签发失败（检查 DNS / 80 端口是否可达）"

log "申请中台证书：$CONSOLE_DOMAIN"
certbot certonly "${CERTBOT_ARGS[@]}" -d "$CONSOLE_DOMAIN" || die "中台证书签发失败（检查 DNS / 80 端口是否可达）"

# ---------- 3. HTTPS 反代配置 ----------
log "写 HTTPS 反代配置…"
cat > "$CONF" <<EOF
# 由 setup-proxy.sh 生成 —— 改这里请重跑脚本
# 主程序（RClaw 隧道）
server {
    listen 80;
    server_name $MAIN_DOMAIN;
    location /.well-known/acme-challenge/ { root $WEBROOT; }
    location / { return 301 https://\$host\$request_uri; }
}
server {
    ${LISTEN443}
    ${H2_LINE}
    server_name $MAIN_DOMAIN;

    ssl_certificate     /etc/letsencrypt/live/$MAIN_DOMAIN/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/$MAIN_DOMAIN/privkey.pem;

    client_max_body_size 100m;

    location / {
        proxy_pass http://127.0.0.1:$MAIN_PORT;
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        proxy_buffering off;
    }
}

# 中台
server {
    listen 80;
    server_name $CONSOLE_DOMAIN;
    location /.well-known/acme-challenge/ { root $WEBROOT; }
    location / { return 301 https://\$host\$request_uri; }
}
server {
    ${LISTEN443}
    ${H2_LINE}
    server_name $CONSOLE_DOMAIN;

    ssl_certificate     /etc/letsencrypt/live/$CONSOLE_DOMAIN/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/$CONSOLE_DOMAIN/privkey.pem;

    client_max_body_size 30m;

    location / {
        proxy_pass http://127.0.0.1:$CONSOLE_PORT;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 120s;
    }
}
EOF

# ---------- 4. 续期钩子 ----------
mkdir -p "$(dirname "$HOOK")"
cat > "$HOOK" <<'EOF'
#!/bin/bash
# certbot 续期成功后 reload nginx
nginx -t && systemctl reload nginx
EOF
chmod +x "$HOOK"

# ---------- 5. 定时续期 ----------
CERTBOT_TIMER=""
for t in certbot.timer certbot-renew.timer; do
  if systemctl list-unit-files --no-legend "$t" 2>/dev/null | grep -q "^$t"; then CERTBOT_TIMER="$t"; break; fi
done
if [ -n "$CERTBOT_TIMER" ]; then
  systemctl enable --now "$CERTBOT_TIMER" >/dev/null 2>&1 || true
  log "$CERTBOT_TIMER 已启用（自动续期）"
else
    log "⚠️  没找到 certbot.timer / certbot-renew.timer，用 cron 兜底（每天 03:17 续期）"
    ( crontab -l 2>/dev/null | grep -v 'certbot renew' ;
      echo "17 3 * * * certbot renew --quiet && nginx -t && systemctl reload nginx" ) | crontab -
fi

# ---------- 6. 生效（失败自动回滚） ----------
if ! nginx -t; then
  log "❌ nginx 校验失败，回滚到上一份配置"
  if [ -f "$BACKUP" ]; then
    cp "$BACKUP" "$CONF"
    if nginx -t; then reload_nginx; log "已回滚并恢复运行"; fi
  fi
  die "配置未生效（nginx ${NGX_VER:-未知}）"
fi
[ -f "$BACKUP" ] && rm -f "$BACKUP"
reload_nginx
log "✅ 完成"
echo
echo "—— 访问地址 ——"
echo "   主程序：https://$MAIN_DOMAIN   → 127.0.0.1:$MAIN_PORT"
echo "   中台  ：https://$CONSOLE_DOMAIN → 127.0.0.1:$CONSOLE_PORT"
echo
echo "—— 接下来 ——"
echo "   1. 安全组只放 22 / 80 / 443（8443、3000 不要对外）"
echo "   2. 中台 console/.env 里 PUBLIC_BASE_URL=https://$CONSOLE_DOMAIN"
echo "   3. 证书续期：certbot.timer 自动跑；手动：$0 --renew"
echo "   4. 换域名：重跑本脚本；只删配置：$0 --uninstall"
echo "   5. 当前 nginx：${NGX_VER:-未知}（配置：$CONF）"
