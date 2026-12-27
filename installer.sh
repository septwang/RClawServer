#!/usr/bin/env bash
# RClaw Personal Cloud — one-click installer
# 一键安装：运行时、Chrome/字体、编译、API Key、域名、服务启动、初始邀请码
set -euo pipefail
export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

NODE_VERSION="24.16.0"

LOCALE=cn
LOCALE_SET=0
SKIP_RUNTIME=0
SKIP_DEPS=0
SKIP_BUILD=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --lang) LOCALE="${2:-}"; LOCALE_SET=1; shift 2 ;;
    --skip-runtime) SKIP_RUNTIME=1; shift ;;
    --skip-deps) SKIP_DEPS=1; shift ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --help|-h)
      cat <<'EOF'
RClaw one-click installer
  ./installer.sh                 Interactive (Chinese)
  ./installer.sh --lang en       Interactive (English)
  ./installer.sh --skip-runtime  Skip runtime installation
  ./installer.sh --skip-deps     Skip browser / CJK font installation
  ./installer.sh --skip-build    Skip compilation

Supported Linux (x86_64, systemd): Ubuntu 22.04/24.04, Debian 12/13,
Rocky Linux / AlmaLinux / CentOS Stream / RHEL 9/10.
EOF
      exit 0 ;;
    *) echo "Unknown argument: $1"; exit 1 ;;
  esac
done
if [[ "$LOCALE" != cn && "$LOCALE" != en ]]; then echo "--lang must be cn or en"; exit 1; fi

# First question: interactive language selection (skipped when --lang was given).
if [[ "$LOCALE_SET" != 1 && -t 0 ]]; then
  echo
  echo "请选择语言 / Select language"
  echo "  1) 中文"
  echo "  2) English"
  read -r -p "> " _lang_answer || true
  case "${_lang_answer:-1}" in 2|en|EN|English|english) LOCALE=en ;; *) LOCALE=cn ;; esac
fi

say() { if [[ "$LOCALE" == en ]]; then echo "$2"; else echo "$1"; fi; }
step() { echo; echo "== $* =="; }

if [[ "${EUID:-$(id -u)}" -eq 0 && -z "${SUDO_USER:-}" ]]; then
  echo "Please run this script as a normal user (not root); it calls sudo when needed."
  exit 1
fi

case "$OSTYPE" in
  darwin*) OS=macos ;;
  linux*)  OS=linux ;;
  *) echo "Unsupported OS: $OSTYPE"; exit 1 ;;
esac
step "$(say '检测到系统' 'Detected OS'): $OS ($(uname -m))"

if [[ "$OS" == linux ]]; then
  if [[ ! -r /etc/os-release ]]; then
    echo "Cannot read /etc/os-release; this Linux distribution is not supported."
    exit 1
  fi
  . /etc/os-release
  DISTRO_ID="${ID:-unknown}"
  DISTRO_VERSION="${VERSION_ID:-unknown}"
  DISTRO_NAME="${PRETTY_NAME:-$DISTRO_ID $DISTRO_VERSION}"
  DISTRO_MAJOR="${DISTRO_VERSION%%.*}"
  OS_FAMILY=""
  case "$DISTRO_ID" in
    ubuntu)
      case "$DISTRO_VERSION" in 22.04|24.04) OS_FAMILY=debian ;; esac ;;
    debian)
      case "$DISTRO_MAJOR" in 12|13) OS_FAMILY=debian ;; esac ;;
    rocky|almalinux|centos|rhel)
      case "$DISTRO_MAJOR" in 9|10) OS_FAMILY=redhat ;; esac ;;
  esac
  step "$(say "Linux 发行版: $DISTRO_NAME" "Linux distribution: $DISTRO_NAME")"
  if [[ -z "$OS_FAMILY" ]]; then
    echo "Unsupported Linux distribution: $DISTRO_NAME"
    echo "Supported: Ubuntu 22.04/24.04, Debian 12/13, Rocky/AlmaLinux/CentOS Stream/RHEL 9/10."
    exit 1
  fi
  echo "$(say '包管理器族' 'Package manager family'): $OS_FAMILY"
fi

RUNTIME_READY=0
if [[ "$SKIP_RUNTIME" != 1 ]] && bash "$ROOT/installer-runtime.sh" --lang "$LOCALE" --check >/dev/null 2>&1; then
  RUNTIME_READY=1
fi
if [[ "$SKIP_RUNTIME" != 1 ]]; then
  if [[ "$RUNTIME_READY" == 1 ]]; then
    say "已有状态：Docker / 容器服务 / rclaw-agent 镜像已就绪，稍后跳过运行时安装。" "Existing state: Docker, container service and rclaw-agent image are ready; runtime installation will be skipped."
  else
    say "已有状态：容器运行时尚未全部就绪，稍后会检查并安装缺失部分。" "Existing state: container runtime not fully ready; missing parts will be installed later."
  fi
fi

# ------------------------------------------------------------
# 0. Dependency bootstrap: curl, Python 3, Node.js v24.16.0
# ------------------------------------------------------------
ensure_curl() {
  command -v curl >/dev/null 2>&1 && return 0
  say "未找到 curl，尝试安装…" "curl not found; installing..."
  if command -v apt-get >/dev/null 2>&1; then
    sudo apt-get update && sudo apt-get install -y curl ca-certificates
  elif command -v dnf >/dev/null 2>&1; then
    sudo dnf install -y curl ca-certificates
  else
    echo "curl is required. Please install curl and re-run."; exit 1
  fi
}

ensure_python() {
  if command -v python3 >/dev/null 2>&1 && python3 -m venv --help >/dev/null 2>&1 && python3 -c 'import ensurepip' >/dev/null 2>&1; then
    echo "Python: $(python3 --version 2>&1)"; return 0
  fi
  step "$(say '安装 Python 3' 'Installing Python 3')"
  if [[ "$OS" == macos ]]; then
    if command -v brew >/dev/null 2>&1; then
      brew install python
    else
      local ver="3.12.10" pkg="/tmp/rclaw-python.pkg"
      echo "Downloading Python $ver for macOS from python.org..."
      curl -fL --retry 3 -o "$pkg" "https://www.python.org/ftp/python/$ver/python-$ver-macos11.pkg"
      sudo installer -pkg "$pkg" -target /
      rm -f "$pkg"
      export PATH="/Library/Frameworks/Python.framework/Versions/3.12/bin:$PATH"
    fi
  elif command -v apt-get >/dev/null 2>&1; then
    sudo apt-get update && sudo apt-get install -y python3 python3-venv python3-pip
  elif command -v dnf >/dev/null 2>&1; then
    sudo dnf install -y python3 python3-pip
  else
    echo "Python 3 not found. Please install Python 3 and re-run."; exit 1
  fi
  command -v python3 >/dev/null 2>&1 || { echo "Python 3 installation failed"; exit 1; }
  if ! python3 -c 'import ensurepip' >/dev/null 2>&1; then
    echo "Python venv/ensurepip support is still missing (try: sudo apt install python3-venv on Debian/Ubuntu or sudo dnf install python3-pip on RHEL family)"
    exit 1
  fi
  echo "Python: $(python3 --version 2>&1)"
}

ensure_node() {
  if command -v node >/dev/null 2>&1 && [[ "$(node -p 'process.versions.node' 2>/dev/null || true)" == "$NODE_VERSION" ]]; then
    echo "Node.js: $(node -v)"; return 0
  fi
  local node_os node_arch
  case "$OS" in linux) node_os=linux ;; macos) node_os=darwin ;; esac
  case "$(uname -m)" in x86_64|amd64) node_arch=x64 ;; arm64|aarch64) node_arch=arm64 ;; armv7l|armv7) node_arch=armv7l ;; *) echo "Unsupported architecture for Node.js: $(uname -m)"; exit 1 ;; esac

  local runtime_dir="$ROOT/runtime/node-${node_os}-${node_arch}"
  local bundled="$runtime_dir/bin/node"
  if [[ -x "$bundled" ]] && [[ "$("$bundled" -p 'process.versions.node' 2>/dev/null || true)" == "$NODE_VERSION" ]]; then
    export PATH="$runtime_dir/bin:$PATH"
    echo "Node.js: $("$bundled" -v) (bundled runtime)"; return 0
  fi

  # 上一次曾把 Node 解压到 runtime/node-v<version>-<os>-<arch>。
  # 如果这个目录已是目标版本，移回原来的 runtime/node-<os>-<arch>，无需重下。
  local staged="$ROOT/runtime/node-v${NODE_VERSION}-${node_os}-${node_arch}"
  if [[ -x "$staged/bin/node" ]] && [[ "$("$staged/bin/node" -p 'process.versions.node' 2>/dev/null || true)" == "$NODE_VERSION" ]]; then
    rm -rf "$runtime_dir"
    mv "$staged" "$runtime_dir"
    export PATH="$runtime_dir/bin:$PATH"
    echo "Node.js: $("$runtime_dir/bin/node" -v) (bundled runtime)"; return 0
  fi

  step "$(say "下载 Node.js v$NODE_VERSION" "Downloading Node.js v$NODE_VERSION")"
  local sums file expected tmp actual
  sums="$(curl -fsSL --retry 3 "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt")" || { echo "Could not download Node checksums"; exit 1; }
  file="$(printf '%s\n' "$sums" | awk '{print $2}' | grep -E "^node-v[0-9.]+-${node_os}-${node_arch}\\.tar\\.gz$" | head -1)"
  [[ -n "$file" ]] || { echo "Could not find Node.js $NODE_VERSION build for $node_os-$node_arch"; exit 1; }
  expected="$(printf '%s\n' "$sums" | awk -v f="$file" '$2 == f {print $1; exit}')"
  tmp="$ROOT/.rclaw-node.tar.gz"
  curl -fL --retry 3 -o "$tmp" "https://nodejs.org/dist/v$NODE_VERSION/$file"
  if command -v sha256sum >/dev/null 2>&1; then actual="$(sha256sum "$tmp" | awk '{print $1}')"; else actual="$(shasum -a 256 "$tmp" | awk '{print $1}')"; fi
  if [[ "$actual" != "$expected" ]]; then echo "Node.js checksum mismatch"; rm -f "$tmp"; exit 1; fi
  mkdir -p "$ROOT/runtime"
  rm -rf "$runtime_dir"
  mkdir -p "$runtime_dir"
  tar --strip-components=1 -xzf "$tmp" -C "$runtime_dir"
  rm -f "$tmp"
  export PATH="$runtime_dir/bin:$PATH"
  echo "Node.js: $(node -v)"
}

# Large static assets are served with Range support. HTTP/2 connections through
# the CDN have occasionally reset mid-transfer, so these downloads use HTTP/1.1
# with an explicit resume loop. A partial file is kept for the next retry.
download_resumable() {
  local url="$1" dest="$2" attempts="${3:-8}" i rc
  for ((i=1; i<=attempts; i++)); do
    rc=0
    curl -fL --http1.1 --connect-timeout 20 --speed-time 60 --speed-limit 1024 \
      -C - --retry 0 -o "$dest" "$url" || rc=$?
    [[ $rc -eq 0 ]] && return 0
    if [[ $rc -eq 33 || $rc -eq 36 ]]; then
      say "断点续传被服务器拒绝（curl $rc），改为从 0 重新下载…" "Resume was rejected (curl $rc); restarting from zero."
      rm -f -- "$dest"
    else
      say "下载中断（curl $rc），将从已下载的部分继续…（$i/$attempts）" "Download interrupted (curl $rc); will resume from the saved part ($i/$attempts)..."
    fi
    sleep 2
  done
  echo "Download failed after $attempts attempts."
  return 1
}

step "$(say '检查运行依赖' 'Checking runtime dependencies')"
ensure_curl
ensure_python
ensure_node

# Download the hidden runtime assets from the official website unless they
# are already present locally (e.g. a full offline bundle was extracted).
fetch_installer_assets() {
  if [[ "$OS" == linux ]]; then platform=linux; else platform=macos; fi
  local missing=0
  [[ -f agentcontainerInstaller/docker-29.4.1.tgz || "$OS" == macos ]] || missing=1
  [[ -f container/node-24-bookworm-slim.tar ]] || missing=1
  if [[ "$OS" == macos ]]; then
    [[ -f agentcontainerInstaller/container-installer-signed.pkg ]] || missing=1
    [[ -f agentcontainerInstaller/vmlinux-6.18.15-186 ]] || missing=1
    [[ -d agentcontainerInstaller/com.apple.container ]] || missing=1
  fi
  [[ "$missing" == 1 ]] || { echo "Local installer assets present; skipping download."; return 0; }

  local site="${RCLAW_SITE_URL:-https://rclaw.me}"
  command -v curl >/dev/null 2>&1 || { echo "curl is required to download installer assets."; exit 1; }
  command -v python3 >/dev/null 2>&1 || { echo "python3 is required to read installer asset metadata."; exit 1; }
  local meta url sha
  meta="$(curl -fsSL "$site/api/installer-assets?platform=$platform")" || { echo "No installer asset is published for $platform on $site"; exit 1; }
  url="$(printf '%s' "$meta" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("url") or "")')"
  sha="$(printf '%s' "$meta" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("sha256") or "")')"
  [[ -n "$url" && -n "$sha" ]] || { echo "Installer asset metadata is incomplete."; exit 1; }
  local tmp="$ROOT/.rclaw-installer-asset.tar.gz"
  checksum_file() {
    if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'; else shasum -a 256 "$1" | awk '{print $1}'; fi
  }
  local actual=""
  if [[ -s "$tmp" ]]; then
    actual="$(checksum_file "$tmp")"
    if [[ "$actual" == "$sha" ]]; then
      echo "Installer asset archive already downloaded and verified; skipping download."
    else
      echo "Resuming partial installer asset download ($(wc -c < "$tmp") bytes saved)..."
      actual=""
    fi
  fi
  if [[ -z "$actual" ]]; then
    echo "Downloading installer assets: $url (resumable, HTTP/1.1)"
    if ! download_resumable "$url" "$tmp" 8; then
      echo "Installer asset download failed. Re-run the installer to resume from the saved partial file."
      exit 1
    fi
    actual="$(checksum_file "$tmp")"
  fi
  if [[ "$actual" != "$sha" ]]; then echo "SHA256 mismatch for installer assets (expected $sha, got $actual)"; rm -f "$tmp"; exit 1; fi
  tar -xzf "$tmp" -C "$ROOT"
  rm -f "$tmp"
  echo "Installer assets downloaded and verified."
}
step "$(say '准备官网安装资源包' 'Preparing installer assets from rclaw.me')"
fetch_installer_assets

# ------------------------------------------------------------
# 1. 运行时（旧 installer 负责 Docker / Apple Container + 镜像 load）
# ------------------------------------------------------------
if [[ "$SKIP_RUNTIME" != 1 ]]; then
  if [[ "$RUNTIME_READY" == 1 ]]; then
    step "$(say '容器运行时已就绪，跳过安装' 'Container runtime already ready — skipping install')"
  else
    step "$(say '安装容器运行时' 'Installing container runtime')"
    RCLAW_FROM_MAIN=1 bash "$ROOT/installer-runtime.sh" --lang "$LOCALE"
  fi
fi

# Docker group was just changed in this shell? Re-enter with the group.
if [[ "$OS" == linux ]] && command -v docker >/dev/null 2>&1 && ! docker info >/dev/null 2>&1; then
  if id -nG "${USER:-$(id -un)}" 2>/dev/null | grep -qw docker; then
    say "已加入 docker 组，自动重新进入脚本…" "Added to docker group; re-entering the installer..."
    reexec_args=("$ROOT/installer.sh" --lang "$LOCALE" --skip-runtime)
    [[ "$SKIP_DEPS" == 1 ]] && reexec_args+=(--skip-deps)
    [[ "$SKIP_BUILD" == 1 ]] && reexec_args+=(--skip-build)
    exec sg docker -c "$(printf '%q ' "${reexec_args[@]}")"
  else
    echo "Docker is not accessible. Add the user to the docker group and re-login."; exit 1
  fi
fi
if [[ "$OS" == linux ]] && ! docker info >/dev/null 2>&1; then
  echo "Docker is not accessible after runtime installation."; exit 1
fi

# ------------------------------------------------------------
# 2. Browser and CJK fonts
# ------------------------------------------------------------
if [[ "$SKIP_DEPS" != 1 ]]; then
  step "$(say '检查 / 安装 Google Chrome 与中文字体' 'Checking / installing Google Chrome and CJK fonts')"
  if [[ "$OS" == linux ]]; then
    CHROME_BIN="$(command -v google-chrome-stable || command -v google-chrome || true)"
    if [[ -n "$CHROME_BIN" ]]; then
      echo "Google Chrome: 已安装 — $("$CHROME_BIN" --version 2>/dev/null || echo "$CHROME_BIN")"
    else
      echo "Google Chrome: 未安装"
    fi
    FONTS_OK=0
    if command -v fc-list >/dev/null 2>&1 && fc-list :lang=zh 2>/dev/null | grep -q .; then FONTS_OK=1; fi
    if [[ "$FONTS_OK" == 1 ]]; then echo "中文字体: 已安装"; else echo "中文字体: 未检测到"; fi
    if [[ -n "$CHROME_BIN" && "$FONTS_OK" == 1 ]]; then
      echo "Chrome 与中文字体已就绪，跳过安装。"
    elif [[ "$OS_FAMILY" == debian ]]; then
      sudo apt-get update
      sudo apt-get install -y ca-certificates curl gnupg fonts-noto-cjk
      if [[ -z "$CHROME_BIN" ]]; then
        if [[ "$(uname -m)" == x86_64 ]]; then
          tmp_deb="$(mktemp --suffix=.deb)"
          curl -fL -o "$tmp_deb" https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb
          sudo apt-get install -y "$tmp_deb" || echo "Warning: Chrome install failed; browser tools need Chrome."
          rm -f "$tmp_deb"
        else
          echo "Warning: Google Chrome package for this architecture must be installed manually."
        fi
      fi
    elif [[ "$OS_FAMILY" == redhat ]]; then
      sudo dnf install -y ca-certificates curl gnupg2 fontconfig
      if [[ "$FONTS_OK" != 1 ]]; then
        sudo dnf install -y google-noto-sans-cjk-ttc-fonts 2>/dev/null || sudo dnf install -y google-noto-sans-cjk-fonts || echo "Warning: Noto CJK fonts install failed."
      fi
      if [[ -z "$CHROME_BIN" ]]; then
        if [[ "$(uname -m)" == x86_64 ]]; then
          tmp_rpm="$(mktemp --suffix=.rpm)"
          curl -fL -o "$tmp_rpm" https://dl.google.com/linux/direct/google-chrome-stable_current_x86_64.rpm
          sudo dnf install -y "$tmp_rpm" || echo "Warning: Chrome install failed; browser tools need Chrome."
          rm -f "$tmp_rpm"
        else
          echo "Warning: Google Chrome package for this architecture must be installed manually."
        fi
      fi
    else
      echo "Warning: unsupported package manager family: $OS_FAMILY"
    fi
  else
    if [[ -d "/Applications/Google Chrome.app" || -d "$HOME/Applications/Google Chrome.app" ]]; then
      echo "Google Chrome: 已安装"
    else
      echo
      echo "⚠️  macOS: 请自行安装 Google Chrome（浏览器工具需要它）: https://www.google.com/chrome/"
      say "安装完成后按回车继续…" "Install it, then press Enter to continue..."
      read -r _ || true
    fi
  fi
fi

# ------------------------------------------------------------
# 3. API Key
# ------------------------------------------------------------
step "$(say '配置阿里云百炼 API Key' 'Configure the Alibaba Cloud Bailian API key')"
[[ -f .env ]] || cp .env.example .env

# Read a value from .env without printing it.
get_env_value() { grep -m1 "^$1=" .env 2>/dev/null | cut -d= -f2- || true; }
set_env_value() {
  local key="$1" value="$2"
  RCLAW_ENV_VALUE="$value" python3 - "$key" <<'PY'
import os, sys
from pathlib import Path
key = sys.argv[1]; value = os.environ['RCLAW_ENV_VALUE']
p = Path('.env'); lines = p.read_text().splitlines()
found = False
for i, line in enumerate(lines):
    if line.strip().startswith(key + '='):
        lines[i] = key + '=' + value; found = True
if not found:
    lines.append(key + '=' + value)
p.write_text('\n'.join(lines) + '\n')
PY
  chmod 600 .env
}

dashscope_models_url() {
  local base="${RCLAW_EMBEDDING_BASE_URL:-$(get_env_value RCLAW_EMBEDDING_BASE_URL)}"
  base="${base:-https://dashscope.aliyuncs.com/api/v1}"
  base="${base%/}"
  base="${base%/api/v1}"
  base="${base%/compatible-mode/v1}"
  printf '%s/api/v1/models\n' "$base"
}

validate_dashscope_key() {
  local key="$1" url status body detail count
  url="$(dashscope_models_url)"
  body="$(mktemp)"
  status="$(curl -sS --max-time 25 -o "$body" -w '%{http_code}' -H "Authorization: Bearer $key" "$url" || true)"
  if [[ "$status" == "200" ]]; then
    count="$(python3 -c 'import json,sys
try:
    d=json.load(open(sys.argv[1])); print(len(d.get("data") or d.get("models") or []))
except Exception:
    print("")' "$body" 2>/dev/null || true)"
    echo "✓ 阿里云百炼 Key 验证通过（${count:-?} 个模型可见）"
    rm -f "$body"
    return 0
  fi
  detail="$(python3 -c 'import json,sys
try:
    d=json.load(open(sys.argv[1])); print(": ".join(x for x in (d.get("code"), d.get("message")) if x))
except Exception:
    pass' "$body" 2>/dev/null || true)"
  echo "✗ 阿里云百炼 Key 验证失败（HTTP ${status:-无响应}）${detail:+ — $detail}"
  rm -f "$body"
  return 1
}

CURRENT_KEY="${DASHSCOPE_API_KEY:-$(get_env_value DASHSCOPE_API_KEY)}"
KEY_VALID=0
if [[ -n "$CURRENT_KEY" ]]; then
  say "已检测到 DASHSCOPE_API_KEY，正在验证…" "DASHSCOPE_API_KEY found; verifying..."
  if validate_dashscope_key "$CURRENT_KEY"; then KEY_VALID=1; fi
fi
if [[ "$KEY_VALID" != 1 ]]; then
  echo "阿里云百炼: https://bailian.console.aliyun.com/ → API-KEY 管理"
  echo "Embedding 和 Vision 共用同一个 Key (sk-...)。输入会直接显示在终端。"
  while [[ "$KEY_VALID" != 1 ]]; do
    read -r -p "DASHSCOPE_API_KEY: " CURRENT_KEY
    if [[ "$CURRENT_KEY" != sk-* || "$CURRENT_KEY" =~ [[:space:]] ]]; then
      echo "Key 必须以 sk- 开头且不含空白"
      CURRENT_KEY=""
      continue
    fi
    echo "已录入：$CURRENT_KEY"
    if validate_dashscope_key "$CURRENT_KEY"; then KEY_VALID=1; break; fi
    CURRENT_KEY=""
  done
  set_env_value DASHSCOPE_API_KEY "$CURRENT_KEY"
fi
export DASHSCOPE_API_KEY="$CURRENT_KEY"

# ------------------------------------------------------------
# 4. Build everything
# ------------------------------------------------------------
if [[ "$SKIP_BUILD" != 1 ]]; then
  step "$(say '编译 Node / Python 组件' 'Building Node / Python components')"
  for d in "." "console" "container/agent-runner" "browser-mcp-server/playwright-mcp-main"; do
    if [[ -f "$d/package.json" ]]; then
      (cd "$d" && npm install && npm run build)
    fi
  done
  for d in "ModelIPCService" "BrowserIpcMcpService"; do
    if [[ -d "$d" ]]; then
      if [[ "$d" == ModelIPCService ]]; then build_script=model-build.sh; else build_script=browser-build.sh; fi
      (
        cd "$d"
        if [[ ! -x .venv/bin/python ]] || ! .venv/bin/python -m pip --version >/dev/null 2>&1; then
          echo "Creating a clean Python virtualenv in $d..."
          rm -rf .venv
          python3 -m venv .venv
        fi
        source .venv/bin/activate
        python -m pip install -r requirements.txt
        bash "$build_script"
      )
    fi
  done
  step "$(say '生成 LanceDB 模板' 'Generating LanceDB template')"
  if [[ -x ModelIPCService/.venv/bin/python ]]; then
    ModelIPCService/.venv/bin/python lancedb_template/initLanceDB.py
  else
    python3 lancedb_template/initLanceDB.py
  fi
  step "$(say '构建 rclaw-agent 镜像' 'Building rclaw-agent image')"
  (cd container && ./rebuild-agent.sh)
fi

# ------------------------------------------------------------
# 5. Domain (Linux: setup-proxy.sh; macOS: not supported by that helper)
# ------------------------------------------------------------
CONSOLE_URL=""
USE_PROXY=0
MAIN_DOMAIN=""; CONSOLE_DOMAIN=""; EMAIL=""
if [[ "$OS" == linux ]]; then
  read -r -p "$(say '有已解析到本机的域名吗？[y/N]: ' 'Do you have a domain pointing to this server? [y/N]: ')" has_domain || true
  case "${has_domain:-}" in
    y*|Y*)
      read -r -p "$(say '主程序域名（如 api.example.com）: ' 'Main service domain (e.g. api.example.com): ')" MAIN_DOMAIN
      read -r -p "$(say '中台域名（如 console.example.com）: ' 'Console domain (e.g. console.example.com): ')" CONSOLE_DOMAIN
      read -r -p "$(say 'Let'\''s Encrypt 邮箱: ' 'Let'\''s Encrypt email: ')" EMAIL
      if [[ -n "$MAIN_DOMAIN" && -n "$CONSOLE_DOMAIN" && -n "$EMAIL" ]]; then USE_PROXY=1; fi
      ;;
  esac
fi

# ------------------------------------------------------------
# 6. Start services
# ------------------------------------------------------------
step "$(say '配置并启动服务' 'Configuring and starting services')"
if [[ "$OS" == linux ]]; then
  if [[ "$USE_PROXY" == 1 ]]; then
    sudo "$ROOT/setup-service.sh" --start-main
    sudo "$ROOT/setup-proxy.sh" --main "$MAIN_DOMAIN" --console "$CONSOLE_DOMAIN" --email "$EMAIL"
    CONSOLE_URL="https://$CONSOLE_DOMAIN/"
  else
    sudo "$ROOT/setup-service.sh" --start-main
    HOST_IP="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
    CONSOLE_URL="http://${HOST_IP:-<server-ip>}:8443/"
  fi
else
  # macOS: LaunchAgents start at login and immediately (no systemd).
  LA="$HOME/Library/LaunchAgents"; mkdir -p "$LA" "$ROOT/logs"
  NODE_BIN="$(command -v node || true)"
  if [[ -z "$NODE_BIN" ]]; then echo "node not found in PATH"; exit 1; fi
  write_agent() {
    local label="$1" wd="$2" script="$3" out="$4"
    local plist="$LA/$label.plist"
    python3 - "$plist" "$label" "$wd" "$script" "$out" "$NODE_BIN" <<'PY'
import plistlib, sys
plist, label, wd, script, out, node = sys.argv[1:]
dict_ = {'Label': label, 'WorkingDirectory': wd, 'RunAtLoad': True,
         'ProgramArguments': ['/bin/bash', '-lc', f'cd "{wd}" && exec "{node}" {script} >> "{out}" 2>&1'],
         'StandardOutPath': out, 'StandardErrorPath': out}
with open(plist, 'wb') as f: plistlib.dump(dict_, f)
PY
    launchctl bootout "gui/$(id -u)" "$plist" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$plist"
  }
  write_agent com.rclaw.main "$ROOT" 'dist/index.js' "$ROOT/logs/launchd-main.log"
  write_agent com.rclaw.console "$ROOT/console" 'dist/server.js' "$ROOT/logs/launchd-console.log"
  IP="$(ipconfig getifaddr en0 2>/dev/null || true)"
  CONSOLE_URL="http://${IP:-<server-ip>}:8443/"
  echo "macOS service helper uses launchd: ~/Library/LaunchAgents/com.rclaw.{main,console}.plist"
fi

# ------------------------------------------------------------
# 7. Wait for the bootstrap invite and print it
# ------------------------------------------------------------
step "$(say '等待主程序生成初始化邀请码' 'Waiting for the bootstrap invite code')"
INVITE="$ROOT/store/initial-admin-invite.txt"
for _ in $(seq 1 60); do [[ -f "$INVITE" ]] && break; sleep 1; done
echo
echo "============================================================"
say "RClaw 安装完成" "RClaw installation complete"
echo "  中台 / Console : $CONSOLE_URL"
if [[ -s "$INVITE" ]]; then
  echo "  初始邀请码 / Bootstrap invite: $(cat "$INVITE")"
  say "  用这个邀请码在 RClaw Connector 注册第一个账号，之后用该账号登录中台。" "  Register the first account in RClaw Connector with this code, then sign in to the console."
else
  say "  未找到初始化邀请码：可能已经初始化过（已有用户），或主程序还没就绪。" "  Bootstrap invite not found: the instance may already be initialized, or the main service is not ready yet."
  echo "  $INVITE"
fi
echo "============================================================"
