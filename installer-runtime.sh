#!/bin/bash
# ============================================================
# RClaw 安装脚本
# ============================================================
# 功能：检测操作系统，安装对应的容器运行时，完成环境初始化
# 支持平台：macOS (Apple Container) / Linux (Docker Engine)
# ============================================================
# 用法：
#   ./installer.sh                     # 默认中文提示
#   ./installer.sh --lang en           # 英文提示
#   ./installer.sh --lang cn           # 中文提示
#   ./installer.sh --help              # 显示帮助
# ============================================================
export PATH="/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin"
set -euo pipefail

# ============================================================
# 颜色输出常量
# ============================================================

# ANSI 颜色转义码，用于终端彩色输出
readonly RED='\033[0;31m'      # 红色 - 错误信息
readonly GREEN='\033[0;32m'    # 绿色 - 成功信息
readonly YELLOW='\033[1;33m'   # 黄色 - 警告信息
readonly BLUE='\033[0;34m'     # 蓝色 - 步骤提示
readonly NC='\033[0m'          # 无色 - 重置颜色


# ============================================================
# 文件路径常量
# ============================================================

# 安装状态文件名（生成在项目根目录）
readonly INSTALL_STATUS_FILE=".rclaw-installed.json"

# 项目子目录名
readonly AGENT_INSTALLER_DIR="agentcontainerInstaller"
readonly CONTAINER_DIR="container"


# ============================================================
# macOS 相关常量
# ============================================================

# Apple Container 的 PKG 安装包名称（位于 agentcontainerInstaller/ 目录下）
readonly MACOS_PKG_NAME="container-installer-signed.pkg"

# Apple Container 的用户数据目录路径（存放内核、镜像等）
# 这是 container 系统运行时读取数据的默认位置
readonly MACOS_USER_DATA_DIR="$HOME/Library/Application Support/com.apple.container"

# 内核文件名（从 kata-static 包中提取）
readonly MACOS_KERNEL_NAME="vmlinux-6.18.15-186"

# 内核软链接名称（container 系统通过此链接找到默认内核）
readonly MACOS_SYMLINK_NAME="default.kernel-arm64"


# ============================================================
# Linux 相关常量
# ============================================================

# Docker 离线安装包名称（位于 agentcontainerInstaller/ 目录下）
readonly LINUX_DOCKER_TGZ_NAME="docker-29.4.1.tgz"


# ============================================================
# 容器镜像常量
# ============================================================

# 容器镜像文件名（位于 container/ 目录下）
readonly IMAGE_FILE_NAME="rclaw-agent.tar"

# 镜像名称（用于检测是否已加载）
readonly IMAGE_NAME="rclaw-agent"


# ============================================================
# 语言配置
# ============================================================

# 默认语言为中文，可通过 --lang 参数覆盖
LANG="${LANG:-cn}"
CHECK_ONLY=0


# ============================================================
# 多语言消息模板
# ============================================================

# 用法：get_message "消息键名" [参数...]
# 根据当前 LANG 变量返回对应语言的字符串
get_message() {
    local key="$1"
    shift
    case "$key" in
        
        # ==================== 通用 ====================
        step_detect_os)
            if [[ "$LANG" == "en" ]]; then
                echo "Detecting operating system..."
            else
                echo "检测操作系统..."
            fi
            ;;
        os_detected)
            if [[ "$LANG" == "en" ]]; then
                echo "Detected: $1 (architecture: $2)"
            else
                echo "检测到: $1 (架构: $2)"
            fi
            ;;
        unsupported_os)
            if [[ "$LANG" == "en" ]]; then
                echo "Unsupported operating system: $1"
            else
                echo "不支持的操作系统: $1"
            fi
            ;;
        unsupported_os_hint)
            if [[ "$LANG" == "en" ]]; then
                echo "RClaw only supports macOS and Linux"
            else
                echo "RClaw 仅支持 macOS 和 Linux"
            fi
            ;;
        
        # ==================== 安装检测 ====================
        step_check_installed)
            if [[ "$LANG" == "en" ]]; then
                echo "Checking installation status..."
            else
                echo "检查安装状态..."
            fi
            ;;
        already_installed)
            if [[ "$LANG" == "en" ]]; then
                echo "RClaw is already installed"
            else
                echo "RClaw 已安装"
            fi
            ;;
        already_installed_detail)
            if [[ "$LANG" == "en" ]]; then
                echo "  - Status file: $1"
                echo "  - Container command: found"
                echo "  - Container service: running"
                echo "  - Container image: loaded"
            else
                echo "  - 状态文件: $1"
                echo "  - 容器命令: 存在"
                echo "  - 容器服务: 运行中"
                echo "  - 容器镜像: 已加载"
            fi
            ;;
        already_installed_hint)
            if [[ "$LANG" == "en" ]]; then
                echo "To reinstall, delete $1 first"
            else
                echo "如需重新安装，请先删除 $1"
            fi
            ;;
        status_file_invalid)
            if [[ "$LANG" == "en" ]]; then
                echo "Status file is incomplete, reinstalling..."
            else
                echo "状态文件不完整，将重新安装..."
            fi
            ;;
        container_cmd_not_found)
            if [[ "$LANG" == "en" ]]; then
                echo "Container command not found, reinstalling..."
            else
                echo "容器命令未找到，将重新安装..."
            fi
            ;;
        container_service_not_running)
            if [[ "$LANG" == "en" ]]; then
                echo "Container service is not running, reinstalling..."
            else
                echo "容器服务未运行，将重新安装..."
            fi
            ;;
        image_not_loaded)
            if [[ "$LANG" == "en" ]]; then
                echo "Container image not loaded, reinstalling..."
            else
                echo "容器镜像未加载，将重新安装..."
            fi
            ;;
        
        # ==================== macOS 安装 ====================
        step_install_macos)
            if [[ "$LANG" == "en" ]]; then
                echo "Installing Apple Container (macOS)..."
            else
                echo "安装 Apple Container (macOS)..."
            fi
            ;;
        pkg_not_found)
            if [[ "$LANG" == "en" ]]; then
                echo "Installer package not found: $1"
            else
                echo "找不到安装包: $1"
            fi
            ;;
        pkg_installed)
            if [[ "$LANG" == "en" ]]; then
                echo "container command already exists, skipping PKG installation"
            else
                echo "container 命令已存在，跳过 PKG 安装"
            fi
            ;;
        pkg_installing)
            if [[ "$LANG" == "en" ]]; then
                echo "Installing container (may require sudo password)..."
            else
                echo "正在安装 container (可能需要 sudo 密码)..."
            fi
            ;;
        pkg_install_done)
            if [[ "$LANG" == "en" ]]; then
                echo "PKG installation complete"
            else
                echo "PKG 安装完成"
            fi
            ;;
        container_cmd_not_found_after_install)
            if [[ "$LANG" == "en" ]]; then
                echo "container command not found after installation, installation may have failed"
            else
                echo "安装后 container 命令仍未找到，安装可能失败"
            fi
            ;;
        
        # ==================== macOS 用户数据目录 ====================
        step_restore_data)
            if [[ "$LANG" == "en" ]]; then
                echo "Restoring user data directory..."
            else
                echo "恢复用户数据目录..."
            fi
            ;;
        data_dir_exists)
            if [[ "$LANG" == "en" ]]; then
                echo "User data directory already exists and is complete, skipping restore"
            else
                echo "用户数据目录已存在且完整，跳过恢复"
            fi
            ;;
        backup_dir_not_found)
            if [[ "$LANG" == "en" ]]; then
                echo "Backup directory not found: $1"
            else
                echo "找不到备份目录: $1"
            fi
            ;;
        data_dir_created)
            if [[ "$LANG" == "en" ]]; then
                echo "User data directory created"
            else
                echo "用户数据目录已创建"
            fi
            ;;
        
        # ==================== macOS Container 系统 ====================
        step_start_container_system)
            if [[ "$LANG" == "en" ]]; then
                echo "Starting container system..."
            else
                echo "启动 container 系统..."
            fi
            ;;
        container_system_running)
            if [[ "$LANG" == "en" ]]; then
                echo "container system already running, skipping start"
            else
                echo "container 系统已在运行，跳过启动"
            fi
            ;;
        container_system_started)
            if [[ "$LANG" == "en" ]]; then
                echo "container system started"
            else
                echo "container 系统已启动"
            fi
            ;;
        
        # ==================== macOS 内核 ====================
        step_set_kernel)
            if [[ "$LANG" == "en" ]]; then
                echo "Setting kernel..."
            else
                echo "设置内核..."
            fi
            ;;
        kernel_already_set)
            if [[ "$LANG" == "en" ]]; then
                echo "Kernel already set, skipping"
            else
                echo "内核已设置，跳过"
            fi
            ;;
        kernel_file_not_found)
            if [[ "$LANG" == "en" ]]; then
                echo "Kernel file not found: $1"
            else
                echo "找不到内核文件: $1"
            fi
            ;;
        kernel_set_done)
            if [[ "$LANG" == "en" ]]; then
                echo "Kernel set complete"
            else
                echo "内核设置完成"
            fi
            ;;
        
        # ==================== Linux Docker 安装 ====================
        step_install_linux)
            if [[ "$LANG" == "en" ]]; then
                echo "Installing Docker Engine (Linux)..."
            else
                echo "安装 Docker Engine (Linux)..."
            fi
            ;;
        docker_tgz_not_found)
            if [[ "$LANG" == "en" ]]; then
                echo "Docker installer not found: $1"
            else
                echo "找不到 Docker 安装包: $1"
            fi
            ;;
        docker_installed)
            if [[ "$LANG" == "en" ]]; then
                echo "Docker already installed, skipping installation"
            else
                echo "Docker 已安装，跳过安装"
            fi
            ;;
        docker_installing)
            if [[ "$LANG" == "en" ]]; then
                echo "Installing Docker (may require sudo password)..."
            else
                echo "正在安装 Docker (可能需要 sudo 密码)..."
            fi
            ;;
        docker_install_done)
            if [[ "$LANG" == "en" ]]; then
                echo "Docker installation complete"
            else
                echo "Docker 安装完成"
            fi
            ;;
        docker_install_failed)
            if [[ "$LANG" == "en" ]]; then
                echo "Docker installation failed"
            else
                echo "Docker 安装失败"
            fi
            ;;
        
        # ==================== Linux Docker 用户组 ====================
        step_config_docker_group)
            if [[ "$LANG" == "en" ]]; then
                echo "Configuring Docker user group..."
            else
                echo "配置 Docker 用户组..."
            fi
            ;;
        docker_group_created)
            if [[ "$LANG" == "en" ]]; then
                echo "docker group created"
            else
                echo "docker 用户组已创建"
            fi
            ;;
        docker_group_exists)
            if [[ "$LANG" == "en" ]]; then
                echo "docker group already exists"
            else
                echo "docker 用户组已存在"
            fi
            ;;
        user_in_docker_group)
            if [[ "$LANG" == "en" ]]; then
                echo "User $1 is already in docker group"
            else
                echo "用户 $1 已在 docker 组中"
            fi
            ;;
        user_added_to_docker)
            if [[ "$LANG" == "en" ]]; then
                echo "User $1 added to docker group"
            else
                echo "用户 $1 已加入 docker 组"
            fi
            ;;
        need_relogin)
            if [[ "$LANG" == "en" ]]; then
                echo "NOTE: You need to re-login for group permission to take effect"
            else
                echo "注意: 需要重新登录才能生效"
            fi
            ;;
        
        # ==================== Linux Docker 服务 ====================
        step_start_docker_service)
            if [[ "$LANG" == "en" ]]; then
                echo "Starting Docker service..."
            else
                echo "启动 Docker 服务..."
            fi
            ;;
        docker_service_running)
            if [[ "$LANG" == "en" ]]; then
                echo "Docker service already running"
            else
                echo "Docker 服务已在运行"
            fi
            ;;
        docker_service_started)
            if [[ "$LANG" == "en" ]]; then
                echo "Docker service started"
            else
                echo "Docker 服务已启动"
            fi
            ;;
        docker_daemon_running)
            if [[ "$LANG" == "en" ]]; then
                echo "Docker daemon already running"
            else
                echo "Docker 守护进程已在运行"
            fi
            ;;
        docker_daemon_started)
            if [[ "$LANG" == "en" ]]; then
                echo "Docker daemon started"
            else
                echo "Docker 守护进程已启动"
            fi
            ;;
        docker_service_ok)
            if [[ "$LANG" == "en" ]]; then
                echo "Docker service is running normally"
            else
                echo "Docker 服务运行正常"
            fi
            ;;
        docker_service_warn)
            if [[ "$LANG" == "en" ]]; then
                echo "WARNING: Docker service may not be running properly, please check"
            else
                echo "警告: Docker 服务可能未正常运行，请检查"
            fi
            ;;
        docker_relogin_hint)
            if [[ "$LANG" == "en" ]]; then
                echo "You may need to re-login to apply user group permissions"
            else
                echo "可能需要重新登录以应用用户组权限"
            fi
            ;;
        
        # ==================== 镜像加载 ====================
        step_load_image)
            if [[ "$LANG" == "en" ]]; then
                echo "Loading container image..."
            else
                echo "加载容器镜像..."
            fi
            ;;
        image_file_not_found)
            if [[ "$LANG" == "en" ]]; then
                echo "No prebuilt image tar at $1 (it will be built from source later)"
            else
                echo "未提供预构建镜像 $1（稍后会从源码构建 rclaw-agent:latest）"
            fi
            ;;
        image_file_skip)
            if [[ "$LANG" == "en" ]]; then
                echo "Skipping image tar load — the main installer builds the image from source later"
            else
                echo "跳过镜像 tar 加载 — 主安装脚本稍后会从源码构建镜像"
            fi
            ;;
        image_already_loaded_macos)
            if [[ "$LANG" == "en" ]]; then
                echo "Image already loaded (container), skipping"
            else
                echo "镜像已加载 (container)，跳过"
            fi
            ;;
        image_already_loaded_linux)
            if [[ "$LANG" == "en" ]]; then
                echo "Image already loaded (docker), skipping"
            else
                echo "镜像已加载 (docker)，跳过"
            fi
            ;;
        image_load_done_macos)
            if [[ "$LANG" == "en" ]]; then
                echo "Image loaded (container)"
            else
                echo "镜像加载完成 (container)"
            fi
            ;;
        image_load_done_linux)
            if [[ "$LANG" == "en" ]]; then
                echo "Image loaded (docker)"
            else
                echo "镜像加载完成 (docker)"
            fi
            ;;
        image_load_failed_macos)
            if [[ "$LANG" == "en" ]]; then
                echo "Image load failed (container)"
            else
                echo "镜像加载失败 (container)"
            fi
            ;;
        image_load_failed_linux)
            if [[ "$LANG" == "en" ]]; then
                echo "Image load failed (docker)"
            else
                echo "镜像加载失败 (docker)"
            fi
            ;;
        
        # ==================== 状态文件 ====================
        step_write_status)
            if [[ "$LANG" == "en" ]]; then
                echo "Writing installation status..."
            else
                echo "生成安装状态文件..."
            fi
            ;;
        status_written)
            if [[ "$LANG" == "en" ]]; then
                echo "Installation status saved: $1"
            else
                echo "安装状态已保存: $1"
            fi
            ;;
        
        # ==================== 完成 ====================
        runtime_step_done)
            if [[ "$LANG" == "en" ]]; then
                echo "Container runtime step complete — continuing with the main installer..."
            else
                echo "容器运行时步骤完成 — 继续主安装脚本的后续步骤…"
            fi
            ;;
        install_complete_title)
            if [[ "$LANG" == "en" ]]; then
                echo "Container runtime is ready"
            else
                echo "容器运行时已就绪"
            fi
            ;;
        install_complete_next)
            if [[ "$LANG" == "en" ]]; then
                echo "For the full installation, run ./installer.sh (Chrome, API key, build, deployment)"
            else
                echo "如需完整安装，请运行 ./installer.sh（继续 Chrome / API Key / 编译 / 部署）"
            fi
            ;;
        install_complete_status)
            if [[ "$LANG" == "en" ]]; then
                echo "Status file: $1"
            else
                echo "状态文件: $1"
            fi
            ;;
        
        # ==================== 进度输出 ====================
        progress_detect)
            if [[ "$LANG" == "en" ]]; then
                echo "Detecting system..."
            else
                echo "检测系统..."
            fi
            ;;
        progress_install_container)
            if [[ "$LANG" == "en" ]]; then
                echo "Installing container runtime..."
            else
                echo "安装容器运行时..."
            fi
            ;;
        progress_restore_data)
            if [[ "$LANG" == "en" ]]; then
                echo "Restoring user data..."
            else
                echo "恢复用户数据..."
            fi
            ;;
        progress_start_container)
            if [[ "$LANG" == "en" ]]; then
                echo "Starting container system..."
            else
                echo "启动 container 系统..."
            fi
            ;;
        progress_set_kernel)
            if [[ "$LANG" == "en" ]]; then
                echo "Setting kernel..."
            else
                echo "设置内核..."
            fi
            ;;
        progress_config_docker)
            if [[ "$LANG" == "en" ]]; then
                echo "Configuring Docker..."
            else
                echo "配置 Docker..."
            fi
            ;;
        progress_start_docker)
            if [[ "$LANG" == "en" ]]; then
                echo "Starting Docker..."
            else
                echo "启动 Docker..."
            fi
            ;;
        progress_load_image)
            if [[ "$LANG" == "en" ]]; then
                echo "Loading image..."
            else
                echo "加载镜像..."
            fi
            ;;
        progress_write_status)
            if [[ "$LANG" == "en" ]]; then
                echo "Writing status..."
            else
                echo "生成状态文件..."
            fi
            ;;
        
        # ==================== 帮助 ====================
        help_header)
            if [[ "$LANG" == "en" ]]; then
                echo "RClaw Install Script"
            else
                echo "RClaw 安装脚本"
            fi
            ;;
        help_usage)
            if [[ "$LANG" == "en" ]]; then
                echo "Usage: ./installer.sh [OPTIONS]"
            else
                echo "用法: ./installer.sh [选项]"
            fi
            ;;
        help_options)
            if [[ "$LANG" == "en" ]]; then
                echo "Options:"
            else
                echo "选项:"
            fi
            ;;
        help_lang)
            if [[ "$LANG" == "en" ]]; then
                echo "  --lang en|cn    Set language (English/Chinese)"
            else
                echo "  --lang en|cn    设置语言 (英文/中文)"
            fi
            ;;
        help_help)
            if [[ "$LANG" == "en" ]]; then
                echo "  --help          Show this help message"
            else
                echo "  --help          显示帮助信息"
            fi
            ;;
        
        *)  # 未匹配到任何键，返回键名本身（用于调试）
            echo "$key"
            ;;
    esac
}


# ============================================================
# 日志函数
# ============================================================

# 输出信息日志（绿色）
log_info() {
    local msg_key="$1"
    shift
    local msg=$(get_message "$msg_key" "$@")
    echo -e "${GREEN}[INFO]${NC} $msg"
}

# 输出警告日志（黄色）
log_warn() {
    local msg_key="$1"
    shift
    local msg=$(get_message "$msg_key" "$@")
    echo -e "${YELLOW}[WARN]${NC} $msg"
}

# 输出错误日志（红色）
log_error() {
    local msg_key="$1"
    shift
    local msg=$(get_message "$msg_key" "$@")
    echo -e "${RED}[ERROR]${NC} $msg"
}

# 输出步骤日志（蓝色）
log_step() {
    local msg_key="$1"
    shift
    local msg=$(get_message "$msg_key" "$@")
    echo -e "${BLUE}[STEP]${NC} $msg"
}


# ============================================================
# 进度输出函数
# ============================================================

# 输出结构化进度信息，供 Swift 应用解析
# 格式: [PROGRESS] 步骤名|百分比|消息
progress() {
    local step="$1"
    local percent="$2"
    local msg_key="$3"
    shift 3
    local msg=$(get_message "$msg_key" "$@")
    echo "[PROGRESS] $step|$percent|$msg"
}


# ============================================================
# 获取脚本所在目录
# ============================================================

# 获取脚本所在绝对路径，确保后续所有操作都基于项目根目录
readonly SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"


# ============================================================
# 解析命令行参数
# ============================================================

while [[ $# -gt 0 ]]; do
    case $1 in
        --lang)
            if [[ "$2" == "en" || "$2" == "cn" ]]; then
                LANG="$2"
                shift 2
            else
                echo "Error: --lang must be 'en' or 'cn'"
                exit 1
            fi
            ;;
        --check)
            CHECK_ONLY=1
            shift
            ;;
        --help)
            echo ""
            echo "=========================================="
            echo "$(get_message help_header)"
            echo "=========================================="
            echo "$(get_message help_usage)"
            echo ""
            echo "$(get_message help_options)"
            echo "  $(get_message help_lang)"
            echo "  $(get_message help_help)"
            echo ""
            echo "示例 / Example:"
            echo "  ./installer.sh              # 中文提示"
            echo "  ./installer.sh --lang en    # English prompts"
            echo "  ./installer.sh --lang cn    # 中文提示"
            exit 0
            ;;
        *)
            echo "未知参数: $1"
            echo "使用 --help 查看帮助"
            exit 1
            ;;
    esac
done


# ============================================================
# 检测操作系统和架构
# ============================================================

detect_os() {
    log_step "step_detect_os"
    progress "detect" 5 "progress_detect"
    
    if [[ "$OSTYPE" == "darwin"* ]]; then
        OS="macos"
        ARCH=$(uname -m)
        log_info "os_detected" "macOS" "$ARCH"
    elif [[ "$OSTYPE" == "linux-gnu"* ]]; then
        OS="linux"
        ARCH=$(uname -m)
        log_info "os_detected" "Linux" "$ARCH"
    else
        log_error "unsupported_os" "$OSTYPE"
        log_error "unsupported_os_hint"
        exit 1
    fi
}


# ============================================================
# 检查容器服务是否运行
# ============================================================

check_container_service() {
    if [[ "$OS" == "macos" ]]; then
        # macOS: 使用 container system status 命令检查
        if container system status 2>/dev/null | grep -q "status.*running"; then
            return 0
        else
            return 1
        fi
    elif [[ "$OS" == "linux" ]]; then
        # Linux: 使用 docker info 命令检查
        if docker info &> /dev/null; then
            return 0
        else
            return 1
        fi
    fi
    return 1
}


# ============================================================
# 检查镜像是否已加载
# ============================================================

check_image_loaded() {
    if [[ "$OS" == "macos" ]]; then
        if container image list 2>/dev/null | grep -q "$IMAGE_NAME"; then
            return 0
        else
            return 1
        fi
    elif [[ "$OS" == "linux" ]]; then
        if docker images 2>/dev/null | grep -q "$IMAGE_NAME"; then
            return 0
        else
            return 1
        fi
    fi
    return 1
}


# ============================================================
# 检查是否已完整安装
# ============================================================

check_installed() {
    log_step "step_check_installed"
    
    # 1. 检查状态文件是否存在
    if [[ ! -f "$INSTALL_STATUS_FILE" ]]; then
        return 1
    fi
    
    # 2. 检查状态文件内容是否有效（包含 "installed": true）
    if ! grep -q '"installed": true' "$INSTALL_STATUS_FILE" 2>/dev/null; then
        log_warn "status_file_invalid"
        return 1
    fi
    
    # 3. 检查容器命令是否存在
    local container_cmd_exists=false
    if [[ "$OS" == "macos" ]]; then
        if command -v container &> /dev/null; then
            container_cmd_exists=true
        fi
    elif [[ "$OS" == "linux" ]]; then
        if command -v docker &> /dev/null; then
            container_cmd_exists=true
        fi
    fi
    
    if [[ "$container_cmd_exists" == false ]]; then
        log_warn "container_cmd_not_found"
        return 1
    fi
    
    # 4. 检查容器服务是否运行
    if ! check_container_service; then
        log_warn "container_service_not_running"
        return 1
    fi
    
    # 5. 检查镜像是否存在
    if ! check_image_loaded; then
        log_warn "image_not_loaded"
        return 1
    fi
    
    # 所有检查通过，安装完整
    log_info "already_installed"
    echo ""
    log_info "already_installed_detail" "$INSTALL_STATUS_FILE"
    echo ""
    log_info "already_installed_hint" "$INSTALL_STATUS_FILE"
    return 0
}


# ============================================================
# macOS: 安装 Apple Container
# ============================================================

install_macos_container() {
    log_step "step_install_macos"
    progress "install_container" 20 "progress_install_container"
    
    # --- 1. 检查 PKG 安装包是否存在 ---
    local pkg_path="$SCRIPT_DIR/$AGENT_INSTALLER_DIR/$MACOS_PKG_NAME"
    if [[ ! -f "$pkg_path" ]]; then
        log_error "pkg_not_found" "$pkg_path"
        exit 1
    fi
    
    # --- 2. 安装 PKG（如果尚未安装） ---
    if command -v container &> /dev/null; then
        log_info "pkg_installed"
    else
        log_info "pkg_installing"
        # installer 命令需要管理员权限，会弹出密码提示
        sudo installer -pkg "$pkg_path" -target /
        log_info "pkg_install_done"
    fi
    
    # --- 3. 恢复用户数据目录（含内核和 vminit 镜像） ---
    log_step "step_restore_data"
    progress "restore_data" 35 "progress_restore_data"
    
    local backup_dir="$SCRIPT_DIR/$AGENT_INSTALLER_DIR/com.apple.container"
    
    # 检查数据目录是否完整（内核文件存在即视为完整）
    if [[ -d "$MACOS_USER_DATA_DIR/kernels" ]] && [[ -f "$MACOS_USER_DATA_DIR/kernels/$MACOS_KERNEL_NAME" ]]; then
        log_info "data_dir_exists"
    else
        if [[ ! -d "$backup_dir" ]]; then
            log_error "backup_dir_not_found" "$backup_dir"
            exit 1
        fi
        # 删除旧的不完整目录
        if [[ -d "$MACOS_USER_DATA_DIR" ]]; then
            rm -rf "$MACOS_USER_DATA_DIR"
        fi
        cp -r "$backup_dir" "$MACOS_USER_DATA_DIR"
        log_info "data_dir_created"
    fi
    
    # --- 4. 启动 container 系统（跳过内核安装） ---
    log_step "step_start_container_system"
    progress "start_container" 50 "progress_start_container"
    
    if check_container_service; then
        log_info "container_system_running"
    else
        container system start --disable-kernel-install
        log_info "container_system_started"
    fi
    
    # --- 5. 设置内核（检查文件是否存在，有则跳过） ---
    log_step "step_set_kernel"
    progress "set_kernel" 60 "progress_set_kernel"
    
    if [[ -f "$MACOS_USER_DATA_DIR/kernels/$MACOS_KERNEL_NAME" ]] && \
       [[ -L "$MACOS_USER_DATA_DIR/kernels/$MACOS_SYMLINK_NAME" ]]; then
        log_info "kernel_already_set"
    else
        local kernel_file="$SCRIPT_DIR/$AGENT_INSTALLER_DIR/$MACOS_KERNEL_NAME"
        if [[ ! -f "$kernel_file" ]]; then
            log_error "kernel_file_not_found" "$kernel_file"
            exit 1
        fi
        container system kernel set --binary "$kernel_file"
        log_info "kernel_set_done"
    fi
    
    # --- 6. 验证安装 ---
    if ! command -v container &> /dev/null; then
        log_error "container_cmd_not_found_after_install"
        exit 1
    fi
}


# ============================================================
# Linux: 安装 Docker Engine
# ============================================================

# 离线 Docker 包只包含二进制（docker / dockerd / containerd 等），
# 全新 Ubuntu 没有 docker.service。缺少时补一份静态二进制用 unit；
# 已有发行版 unit 的机器不覆盖。
ensure_docker_systemd_units() {
    if ! systemctl cat docker.service >/dev/null 2>&1; then
        sudo tee /etc/systemd/system/docker.service >/dev/null <<'EOF'
[Unit]
Description=Docker Application Container Engine
Documentation=https://docs.docker.com
After=network-online.target containerd.service
Wants=network-online.target
Requires=containerd.service

[Service]
Type=notify
ExecStart=/usr/local/bin/dockerd --host=unix:///var/run/docker.sock --containerd=/run/containerd/containerd.sock --group=docker
ExecReload=/bin/kill -s HUP $MAINPID
TimeoutStartSec=0
RestartSec=5
Restart=always
StartLimitBurst=0
LimitNOFILE=infinity
LimitNPROC=infinity
LimitCORE=infinity
TasksMax=infinity
Delegate=yes
KillMode=process
OOMScoreAdjust=-500

[Install]
WantedBy=multi-user.target
EOF
    fi

    if ! systemctl cat containerd.service >/dev/null 2>&1; then
        sudo tee /etc/systemd/system/containerd.service >/dev/null <<'EOF'
[Unit]
Description=containerd container runtime
Documentation=https://containerd.io
After=network.target local-fs.target

[Service]
ExecStartPre=-/sbin/modprobe overlay
ExecStart=/usr/local/bin/containerd
Type=notify
Delegate=yes
KillMode=process
Restart=always
RestartSec=5
LimitNPROC=infinity
LimitCORE=infinity
LimitNOFILE=1048576
TasksMax=infinity
OOMScoreAdjust=-999

[Install]
WantedBy=multi-user.target
EOF
    fi

    sudo systemctl daemon-reload
}

install_linux_docker() {
    log_step "step_install_linux"
    progress "install_container" 20 "progress_install_container"
    
    # --- 1. 检查 Docker 安装包是否存在 ---
    local docker_tgz="$SCRIPT_DIR/$AGENT_INSTALLER_DIR/$LINUX_DOCKER_TGZ_NAME"
    if [[ ! -f "$docker_tgz" ]]; then
        log_error "docker_tgz_not_found" "$docker_tgz"
        exit 1
    fi
    
    # --- 2. 安装 Docker（如果尚未安装） ---
    if command -v docker &> /dev/null; then
        log_info "docker_installed"
        local docker_version=$(docker --version | head -n1)
        echo -e "${GREEN}[INFO]${NC} $docker_version"
    else
        log_info "docker_installing"
        # 解压 Docker 二进制包到 /usr/local/bin
        sudo tar -xzf "$docker_tgz" -C /usr/local/bin/ --strip-components=1
        
        if ! command -v docker &> /dev/null; then
            log_error "docker_install_failed"
            exit 1
        fi
        log_info "docker_install_done"
    fi
    
    # --- 3. 配置 Docker 用户组 ---
    log_step "step_config_docker_group"
    progress "config_docker" 40 "progress_config_docker"
    
    # 创建 docker 用户组（如果不存在）
    if ! getent group docker &> /dev/null; then
        sudo groupadd docker
        log_info "docker_group_created"
    else
        log_info "docker_group_exists"
    fi
    
    # 将当前用户加入 docker 组（避免每次使用都需要 sudo）
    if groups "$USER" | grep -q docker; then
        log_info "user_in_docker_group" "$USER"
    else
        sudo usermod -aG docker "$USER"
        log_info "user_added_to_docker" "$USER"
        log_warn "need_relogin"
    fi
    
    # --- 4. 启动 Docker 服务 ---
    log_step "step_start_docker_service"
    progress "start_docker" 50 "progress_start_docker"
    
    if command -v systemctl &> /dev/null; then
        # 使用 systemd 管理 Docker
        ensure_docker_systemd_units
        if systemctl is-active docker &> /dev/null; then
            log_info "docker_service_running"
        else
            sudo systemctl enable containerd.service docker.service
            sudo systemctl start containerd.service docker.service
            log_info "docker_service_started"
        fi

        # dockerd 可能刚启动、socket 还没就绪。用 sudo 检查，避免
        # 当前 shell 还未拿到新 docker 组权限导致误判。
        local _i
        for _i in $(seq 1 20); do
            sudo docker info &>/dev/null && break
            sleep 1
        done
    else
        # 无 systemd，直接启动 dockerd 守护进程
        if pgrep -f "dockerd" > /dev/null; then
            log_info "docker_daemon_running"
        else
            sudo dockerd &
            sleep 3
            log_info "docker_daemon_started"
        fi
    fi
    
    # --- 5. 验证 Docker 服务 ---
    if sudo docker info &> /dev/null; then
        log_info "docker_service_ok"
    else
        log_warn "docker_service_warn"
        log_warn "docker_relogin_hint"
    fi
}


# ============================================================
# 加载容器镜像
# ============================================================

load_container_image() {
    log_step "step_load_image"
    progress "load_image" 70 "progress_load_image"
    
    local image_file="$SCRIPT_DIR/$CONTAINER_DIR/$IMAGE_FILE_NAME"
    
    # 镜像已存在：不必要求预构建 tar
    if check_image_loaded; then
        if [[ "$OS" == "macos" ]]; then
            log_info "image_already_loaded_macos"
        else
            log_info "image_already_loaded_linux"
        fi
        return 0
    fi
    
    # 官网资源包不带预构建 rclaw-agent.tar；稍后由主安装脚本从源码构建。
    if [[ ! -f "$image_file" ]]; then
        log_info "image_file_not_found" "$image_file"
        log_info "image_file_skip"
        return 0
    fi

    # 加载镜像
    if [[ "$OS" == "macos" ]]; then
        container image load -i "$image_file"
        if check_image_loaded; then
            log_info "image_load_done_macos"
        else
            log_error "image_load_failed_macos"
            exit 1
        fi
    elif [[ "$OS" == "linux" ]]; then
        docker load -i "$image_file"
        if check_image_loaded; then
            log_info "image_load_done_linux"
        else
            log_error "image_load_failed_linux"
            exit 1
        fi    fi
}


# ============================================================
# 生成安装状态 JSON 文件
# ============================================================

write_install_status() {
    log_step "step_write_status"
    progress "write_status" 90 "progress_write_status"
    
    # 获取容器版本信息
    local container_version="unknown"
    if [[ "$OS" == "macos" ]]; then
        if command -v container &> /dev/null; then
            container_version=$(container --version 2>/dev/null | awk '{print $4}' | head -n1 || echo "unknown")
        fi
    elif [[ "$OS" == "linux" ]]; then
        if command -v docker &> /dev/null; then
            container_version=$(docker --version 2>/dev/null | awk '{print $3}' | sed 's/,//' || echo "unknown")
        fi
    fi
    
    # 写入 JSON 状态文件
    cat > "$INSTALL_STATUS_FILE" << EOF
{
  "installed": true,
  "install_time": "$(date -u +"%Y-%m-%dT%H:%M:%SZ")",
  "os": "$OS",
  "arch": "$ARCH",
  "container": "$container_version",
  "version": "1.0.0"
}
EOF
    
    log_info "status_written" "$INSTALL_STATUS_FILE"
}


# ============================================================
# 主函数
# ============================================================

main() {
    echo ""
    echo "=========================================="
    if [[ "$LANG" == "en" ]]; then
        echo "  RClaw Installation Script"
    else
        echo "  RClaw 安装脚本"
    fi
    echo "=========================================="
    echo ""
    
    # 1. 检测操作系统
    detect_os
    
    # 2. 检查是否已完整安装（状态文件 + 容器命令 + 容器服务 + 镜像）
    if check_installed; then
        exit 0
    fi
    if [[ "$CHECK_ONLY" == 1 ]]; then
        exit 1
    fi
    
    # 3. 安装容器运行时
    if [[ "$OS" == "macos" ]]; then
        install_macos_container
    elif [[ "$OS" == "linux" ]]; then
        install_linux_docker
    fi
    
    # 4. 加载容器镜像
    load_container_image
    
    # 5. 生成状态文件
    write_install_status
    
    # 6. 输出完成信息
    if [[ "${RCLAW_FROM_MAIN:-0}" == "1" ]]; then
        echo "  $(get_message runtime_step_done)"
    else
        echo ""
        echo "=========================================="
        echo -e "${GREEN}[INFO] $(get_message install_complete_title)${NC}"
        echo "=========================================="
        echo "  $(get_message install_complete_status "$INSTALL_STATUS_FILE")"
        echo ""
        echo "  $(get_message install_complete_next)"
        echo "=========================================="
    fi
}


# ============================================================
# 执行主函数
# ============================================================

main "$@"
