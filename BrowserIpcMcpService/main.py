#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
RClaw 浏览器 MCP 桥接服务 - 主入口

功能：
    - 启动前检查核心依赖（Node.js 运行时、MCP 服务器）
    - 监听 IPC 目录，接收 Agent 的浏览器操作请求
    - 管理 MCP 会话池：每个 Agent (jid) 对应一个独立的 cli.js 子进程
    - 会话超时自动回收（1小时）
    - 优雅退出：服务停止时，关闭所有子进程，释放资源

架构：
    Agent 容器 → IPC 请求文件 → 本服务 → cli.js 子进程 → Chrome 浏览器

启动方式：
    cd /path/to/RClaw
    python3 browser_service/main.py

退出信号：
    - SIGINT (Ctrl+C)
    - SIGTERM (kill 命令)
    收到信号后优雅退出，清理所有子进程
"""

import sys
import os
import json
import socket
import signal
import threading
import warnings

# ============================================================
# 环境初始化（必须在所有 import 之前）
# ============================================================

# 屏蔽 Python 警告（保持日志干净）
warnings.filterwarnings("ignore")
warnings.filterwarnings("ignore", category=UserWarning)
warnings.filterwarnings("ignore", category=FutureWarning)

# ============================================================
# 导入服务模块
# ============================================================

from utils.logger import log_info, log_error
from utils.config import check_environment, CTRL_SOCKET
from ipc.worker import start_ipc_worker
from ipc.handlers import cleanup_all_sessions, close_session, reject_agent, resume_agent

# ============================================================
# 全局状态
# ============================================================

# 关闭标志（用列表包装，方便在函数间传递引用）
_shutdown_flag = [False]


def signal_handler(signum: int, frame) -> None:
    """
    信号处理函数
    
    处理 SIGTERM（kill 命令）和 SIGINT（Ctrl+C）
    设置关闭标志，让工作循环优雅退出
    
    Args:
        signum: 信号编号
        frame: 当前栈帧（未使用）
    """
    signal_name = signal.Signals(signum).name
    log_info(f'收到信号 {signal_name}，准备退出...')
    _shutdown_flag[0] = True


def _control_listener() -> None:
    """
    本地控制口监听线程（Unix socket）

    协议：一行 JSON，形如 {"action": "close_session", "agent": "<jid>", "reason": "user_cancel"}
    支持的 action：close_session（等同 cancel）

    为什么必须独立线程：
        worker 单线程串行，浏览器调用会阻塞在 readline() 上，期间读不到任何请求文件；
        控制口独立成线程后，可以在 worker 阻塞时立刻 terminate 子进程，
        让那次调用当场断开 —— 这才是真正的"取消即停"。
    """
    sock_path = str(CTRL_SOCKET)
    try:
        CTRL_SOCKET.parent.mkdir(parents=True, exist_ok=True)
        # 清掉上次残留的 socket 文件（否则 bind 会失败）
        if os.path.exists(sock_path):
            os.unlink(sock_path)
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(sock_path)
        os.chmod(sock_path, 0o600)
        srv.listen(8)
    except Exception as e:
        log_error(f'控制口启动失败（取消功能将不可用）: {type(e).__name__}: {e}')
        return

    log_info(f'控制口已就绪: {sock_path}')
    while True:
        try:
            conn, _ = srv.accept()
            with conn:
                raw = conn.recv(4096)
                cmd = json.loads(raw.decode('utf-8') or '{}')
                action = cmd.get('action')
                agent = cmd.get('agent')
                # 【顺序很重要】先回执、再干活 ——
                #   close_session 要 terminate 子进程并 wait，可能耗时数百毫秒到数秒；
                #   而宿主那边只有 200ms 兜底超时，等于没等到回执就断，
                #   之后再怎么写回执都必然是 BrokenPipe。
                #   回执只回答"收到并开始处理"，真正的结果看下面的日志。
                if action == 'cancel' and agent:
                    conn.sendall(b'{"ok":true,"accepted":true}')
                    # 取消 = 关掉正在跑的会话 + 拒接后续请求（两者缺一不可）
                    ok = close_session(agent, cmd.get('reason', 'user_cancel'))
                    reject_agent(agent)
                    log_info(f'[{agent}] 已取消：会话已关，后续请求将被丢弃 (had_session={ok})')
                elif action == 'close_session' and agent:
                    conn.sendall(b'{"ok":true,"accepted":true}')
                    # 保留：只关会话、不拒接（兼容单独使用）
                    ok = close_session(agent, cmd.get('reason', 'cancelled'))
                    log_info(f'[{agent}] 已按请求关闭会话 (had_session={ok})')
                elif action == 'resume' and agent:
                    resume_agent(agent)
                    conn.sendall(b'{"ok":true}')
                else:
                    conn.sendall(b'{"ok":false,"error":"bad request"}')
        except (BrokenPipeError, ConnectionResetError):
            # 宿主过早断开（200ms 兜底 / 后端重启）—— 命令已经执行，不算错误
            log_info('控制口客户端已断开（命令已执行，忽略）')
        except Exception as e:
            # 控制口永远不能把服务搞崩
            log_error(f'控制口处理出错: {type(e).__name__}: {e}')


def main() -> None:
    """
    主入口函数
    
    启动流程：
        1. 注册信号处理（优雅退出）
        2. 检查运行环境（Node.js、MCP 服务器）
        3. 启动 IPC 工作循环（阻塞运行，直到收到退出信号）
        4. 退出时清理所有会话
    """
    # ============================================================
    # 1. 启动日志
    # ============================================================
    log_info('=' * 60)
    log_info('RClaw 浏览器 MCP 桥接服务')
    log_info('=' * 60)
    
    # ============================================================
    # 2. 注册信号处理
    # ============================================================
    signal.signal(signal.SIGTERM, signal_handler)
    signal.signal(signal.SIGINT, signal_handler)
    
    # ============================================================
    # 3. 检查运行环境
    # ============================================================
    log_info('正在检查运行环境...')
    is_ok, errors = check_environment()
    
    if not is_ok:
        log_error('环境检查失败:')
        for err in errors:
            log_error(f'  - {err}')
        log_error('服务启动失败，请确保以下资源存在:')
        log_error('  1. runtime/ 目录（Node.js 运行时）')
        log_error('  2. browser-mcp-server/ 目录（MCP 服务器）')
        sys.exit(1)
    
    log_info('环境检查通过')
    
    # ============================================================
    # 4. 启动服务
    # ============================================================
    log_info('桥接服务已就绪，正在启动 IPC 工作线程...')
    log_info('支持的请求类型: 浏览器操作 (动态), browser_close, fetch, browser_list_tools, health')
    exit_code = 0

    # ============================================================
    # 4.5 启动本地控制口（独立线程）
    #     宿主"点停止"时用它直接关闭该 agent 的会话。
    #     必须是独立线程：worker 会阻塞在浏览器调用上，控制口不能被它拖住。
    # ============================================================
    threading.Thread(target=_control_listener, daemon=True).start()
    
    try:
        # 启动 IPC 工作循环（阻塞运行，直到收到退出信号）
        start_ipc_worker(_shutdown_flag)
        
    except KeyboardInterrupt:
        log_info('收到键盘中断，服务正在停止...')
    except Exception as e:
        log_error(f'服务异常退出: {type(e).__name__}: {e}')
        exit_code = 1
    finally:
        # ============================================================
        # 5. 清理资源（无论正常退出还是异常退出都会执行）
        # ============================================================
        log_info('准备清理所有会话...')
        try:
            cleanup_all_sessions()
        except Exception as e:
            log_error(f'清理会话失败: {e}')
        
        log_info('桥接服务已完全退出')
    
    sys.exit(exit_code)


# ============================================================
# 入口
# ============================================================
if __name__ == '__main__':
    main()