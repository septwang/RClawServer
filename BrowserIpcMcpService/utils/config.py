# -*- coding: utf-8 -*-
"""
浏览器 MCP 桥接服务配置文件

统一管理所有路径、超时时间等配置项。
完全对标向量服务的 config.py。

路径原则：
    - 启动目录就是 RClaw 项目根目录
    - 所有外部资源（runtime/、browser-mcp-server/、data/）都从 ROOT_DIR 找
    - 不使用相对路径猜来猜去，直接用 os.getcwd() 获取启动目录

使用方式：
    from browser_service.utils.config import (
        ROOT_DIR, RUNTIME_DIR, MCP_DIR, DATA_DIR, IPC_DIR,
        SESSION_TIMEOUT, IPC_POLL_INTERVAL, MCP_REQUEST_TIMEOUT,
        get_node_path, get_mcp_cli_path,
        get_agent_requests_dir, get_agent_responses_dir,
        check_environment
    )
"""

import os
import platform
from pathlib import Path

# ============================================================
# 项目根目录
# ============================================================

# 服务启动时的工作目录就是 RClaw 根目录
# 这是最简单、最可靠的方式，不依赖 __file__ 的相对位置
ROOT_DIR = Path(os.getcwd())

# ============================================================
# 外部资源路径（从项目根目录找）
# ============================================================

# 运行时目录：存放 Node.js 等外部运行时文件
# 目录结构：RClaw/runtime/
RUNTIME_DIR = ROOT_DIR / "runtime"

# MCP 服务器目录：存放 Playwright MCP 服务器的代码
# 目录结构：RClaw/browser-mcp-server/playwright-mcp-main/packages/playwright-mcp/
MCP_DIR = ROOT_DIR / "browser-mcp-server" / "playwright-mcp-main" / "packages" / "playwright-mcp"

# 数据目录：与主程序共用，存放数据库、IPC 文件等
# 目录结构：RClaw/data/
DATA_DIR = ROOT_DIR / "data"

# IPC 目录：存放所有 Agent 的进程间通信文件
# 目录结构：RClaw/data/ipc/
IPC_DIR = DATA_DIR / "ipc"

# 本地控制口（Unix socket）：宿主用它发"取消/关闭会话"指令
# 放在 data/run/ 下（私有目录 ✓ 不在 /tmp ✓）；宿主侧算出的路径必须与这里一致
CTRL_SOCKET = DATA_DIR / "run" / "browser.sock"

# ============================================================
# 服务配置
# ============================================================

# 会话超时时间（秒）：1 小时
# 一个 Agent 的浏览器会话在空闲超过此时间后，会被自动回收
# 回收时直接销毁子进程，不发送通知（MCP 服务器自己会在超时时返回响应）
SESSION_TIMEOUT = 3600

# IPC 轮询间隔（秒）
# worker 线程每次扫描所有 Agent 请求目录的间隔时间
# 1 秒是响应性和 CPU 占用的平衡点
IPC_POLL_INTERVAL = 1

# MCP 请求超时时间（秒）
# 单个 MCP 请求（如导航、点击、截图）的最大等待时间
# 超过此时间会返回超时错误
MCP_REQUEST_TIMEOUT = 30

# ============================================================
# 平台相关函数
# ============================================================

def get_node_path() -> str:
    """
    根据操作系统返回正确的 Node.js 运行时路径
    
    不同平台的 Node.js 二进制存放位置不同：
        - Linux: runtime/node-v<version>-linux-<arch>/bin/node
        - macOS: runtime/node-v<version>-darwin-<arch>/bin/node
        - Windows: 直接回退到系统安装的 node
    
    Returns:
        Node.js 可执行文件的绝对路径（字符串）
        如果内置运行时不存在，回退到系统 PATH 中的 "node"
    """
    system = platform.system()
    if system not in ("Linux", "Darwin"):
        return "node"
    os_name = system.lower()
    arch = {"x86_64": "x64", "amd64": "x64", "aarch64": "arm64", "arm64": "arm64"}.get(
        platform.machine().lower()
    )
    if not arch:
        return "node"

    try:
        version = (ROOT_DIR / ".node-version").read_text().strip()
    except OSError:
        version = ""
    candidates = []
    if version:
        candidates.append(RUNTIME_DIR / f"node-v{version}-{os_name}-{arch}" / "bin" / "node")
    candidates.append(RUNTIME_DIR / f"node-{os_name}-{arch}" / "bin" / "node")
    candidates.append(RUNTIME_DIR / ("node-linux-x64" if system == "Linux" else "node-darwin-arm64") / "bin" / "node")
    for candidate in candidates:
        if candidate.exists():
            return str(candidate)
    return "node"


def get_mcp_cli_path() -> Path:
    """
    获取 MCP 服务器入口文件路径
    
    MCP 服务器的主入口是 cli.js，用于启动 Playwright 浏览器控制服务
    
    Returns:
        cli.js 文件的完整路径（Path 对象）
    """
    return MCP_DIR / "cli.js"


def get_agent_requests_dir(jid: str) -> Path:
    """
    获取指定 Agent 的浏览器请求目录
    
    Agent 将浏览器操作请求（导航、点击、截图等）写入此目录。
    本服务的 worker 线程会轮询此目录，处理请求文件。
    
    目录结构：data/ipc/{jid}/browser/requests/
    
    Args:
        jid: Agent 的 JID（群组标识符）
    
    Returns:
        请求目录的完整路径（Path 对象）
    """
    return IPC_DIR / jid / "browser" / "requests"


def get_agent_responses_dir(jid: str) -> Path:
    """
    获取指定 Agent 的浏览器响应目录
    
    本服务处理完请求后，将响应写入此目录。
    Agent 轮询此目录获取操作结果。
    
    目录结构：data/ipc/{jid}/browser/responses/
    
    Args:
        jid: Agent 的 JID（群组标识符）
    
    Returns:
        响应目录的完整路径（Path 对象）
    """
    return IPC_DIR / jid / "browser" / "responses"


def check_environment() -> tuple[bool, list[str]]:
    """
    启动前检查必要的文件和目录是否存在
    
    检查项：
        1. MCP 服务器的 cli.js 是否存在
        2. Node.js 运行时是否存在
    
    Returns:
        (是否通过检查, 错误信息列表)
        如果通过检查，返回 (True, [])
        如果未通过，返回 (False, ["错误1", "错误2", ...])
    """
    errors = []
    
    # 检查 MCP 服务器入口文件
    cli_path = get_mcp_cli_path()
    if not cli_path.exists():
        errors.append(f'MCP 服务器入口文件不存在: {cli_path}')
    
    # 检查 Node.js 运行时
    node_path = get_node_path()
    if node_path != "node" and not Path(node_path).exists():
        errors.append(f'Node.js 运行时不存在: {node_path}')
    
    return len(errors) == 0, errors
