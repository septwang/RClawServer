# -*- coding: utf-8 -*-
"""
浏览器 MCP 桥接服务 - 请求处理器

管理 MCP 会话池：每个 Agent (jid) 对应一个独立的 cli.js 子进程。
会话超时自动回收（1小时）。

设计原则：
    - 每个 handler 职责单一，只处理一种请求类型
    - 统一返回格式，方便 worker 写入响应文件
    - 所有异常都在内部捕获，返回 error 字段，不抛出
    - 对标向量服务的 handlers.py

会话池结构：
    _sessions = {
        "agent_jid": {
            "process": subprocess.Popen,   # MCP 子进程
            "last_used": timestamp,        # 最后使用时间（用于超时回收）
            "req_id": 0                    # 该会话的请求 ID 计数器
        }
    }
"""

import json
import subprocess
import threading
import time
from pathlib import Path
from typing import Dict, Any
import os
import platform
from utils.logger import log_info, log_error, log_warning
from utils.config import (
    SESSION_TIMEOUT,
    MCP_REQUEST_TIMEOUT,
    get_node_path,
    get_mcp_cli_path,
)
import requests

# ============================================================
# 会话池
# ============================================================

# 会话池结构：
# {
#     "agent_jid": {
#         "process": subprocess.Popen,   # MCP 子进程
#         "last_used": float,            # 最后使用时间戳
#         "req_id": int                  # 该会话的 MCP 请求 ID 计数器
#     }
# }
_sessions: Dict[str, Dict[str, Any]] = {}

# 控制口线程与 worker 线程会同时访问 _sessions → 必须加锁
# 注意：锁只保护【字典操作】；持有 process.terminate()/wait() 时不持锁（否则会阻塞 worker）
_sessions_lock = threading.Lock()


# ============================================================
# 会话管理（内部函数）
# ============================================================

def _create_session(jid: str) -> Dict[str, Any]:
    """
    为指定 Agent 创建新的 MCP 会话
    
    启动一个 cli.js 子进程，完成 MCP 协议握手。
    
    MCP 协议握手流程：
        1. 启动子进程
        2. 发送 initialize 请求
        3. 读取初始化响应
        4. 发送 initialized 通知
    
    Args:
        jid: Agent 的 JID（群组标识）
    
    Returns:
        会话对象，包含 process、last_used、req_id
    """
    log_info(f'[{jid}] 创建新会话...')
    
    # 获取 MCP 服务器路径和 Node.js 运行时路径
    mcp_cli = get_mcp_cli_path()
    node_path = get_node_path()
    
    log_info(f'[{jid}] Node.js: {node_path}')
    log_info(f'[{jid}] MCP CLI: {mcp_cli}')
    
    # 启动 MCP 子进程
    # --isolated 参数确保每个会话使用独立的浏览器 Profile
    #
    # --caps=... 打开【全部】可选能力。cli.js 只传 --isolated 时，
    # filteredTools() 只注册 capability 以 "core" 开头的 21 个工具；
    # 其余工具被 caps 门控，【根本不注册】，agent 在 tools/list 里看不到、
    # 调用只会得到 "Tool ... not found"。
    #
    # 取值来源（以本机 cli.js 的 --help 与 playwright-core/lib/coreBundle.js
    # 里 browserTools[].capability 的静态枚举为准，实测 tools/list 数量）：
    #   vision   (21→27) browser_mouse_wheel / mouse_move_xy / mouse_click_xy /
    #                    mouse_drag_xy / mouse_down / mouse_up          ← 原生滚轮
    #   pdf      (21→22) browser_pdf_save
    #   devtools (21→30) browser_highlight / hide_highlight / pick_locator /
    #                    resume / start_tracing / stop_tracing /
    #                    start_video / stop_video / video_chapter
    #   storage  (21→38) cookie_* / localstorage_* / sessionstorage_* /
    #                    storage_state / set_storage_state
    #   testing  (21→26) browser_verify_* / browser_generate_locator
    #   network  (21→25) browser_route / unroute / route_list / network_state_set
    #   config   (21→22) browser_get_config
    # 全开 = 21 → 64 个工具（互不重叠）。
    # ⚠️ --help 只广告 vision,pdf,devtools 三个值，但 --caps 不做白名单校验
    #    （coreBundle.js 里就是 capabilities.includes(tool.capability)），
    #    另外 "tracing" 是 devtools 的历史别名。
    #
    # ⚠️ 注意：--caps 是【单 token】，逗号分隔，不要拆成多个 argv。
    env = {**os.environ}
    # 都不需要设置，macos必须是chrome，win和linux是默认。Playwright 自动找系统默认浏览器
    # ★截图/PDF 直接落到该 agent 的 media 目录★（2026-10-26）
    # 用运行时基准定位项目根：ROOT_DIR（进程 CWD）→ 兜底向上找含 groups/ 的目录
    # 不能用 __file__ 推算 ✗ 部署到 dist/browser-mcp-service 后会算成 dist ✗
    try:
        from utils.config import ROOT_DIR as _RCLAW_ROOT
    except Exception:
        _RCLAW_ROOT = Path.cwd()
    _root = Path(_RCLAW_ROOT)
    if not (_root / "groups").exists():
        for _anc in Path(__file__).resolve().parents:
            if (_anc / "groups").exists():
                _root = _anc
                break
    media_dir = _root / "groups" / str(jid) / "media"
    try:
        media_dir.mkdir(parents=True, exist_ok=True)
    except Exception as e:
        log_error(f'[{jid}] 创建 media 目录失败: {e}')

    process = subprocess.Popen(
        [node_path, str(mcp_cli), '--isolated',
         '--output-dir', str(media_dir),
         '--caps=vision,pdf,devtools,storage,testing,network,config'],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        cwd=str(mcp_cli.parent),   # 工作目录设为 cli.js 所在目录
        text=True,
        bufsize=1,                  # 行缓冲，确保及时读取响应
        env=env
    )
    
    # MCP 协议握手：发送 initialize 请求
    init_req = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "0.1.0",
            "capabilities": {},
            "clientInfo": {"name": "rclaw-browser", "version": "1.0.0"}
        }
    }
    process.stdin.write(json.dumps(init_req) + '\n')
    process.stdin.flush()
    
    # 读取初始化响应
    resp_line = process.stdout.readline()
    if resp_line:
        log_info(f'[{jid}] MCP 初始化响应: {resp_line[:100]}...')
    
    # 发送 initialized 通知（MCP 协议要求）
    notify = {"jsonrpc": "2.0", "method": "initialized", "params": {}}
    process.stdin.write(json.dumps(notify) + '\n')
    process.stdin.flush()
    
    log_info(f'[{jid}] 会话创建完成')
    
    return {
        "process": process,
        "last_used": time.time(),
        "req_id": 1                     # 初始化用了 id=1，后续从 2 开始
    }


def _get_session(jid: str) -> Dict[str, Any]:
    """
    获取或创建 Agent 的会话
    
    如果会话不存在，创建新会话。
    每次调用都会更新 last_used 时间戳，用于超时回收。
    
    Args:
        jid: Agent 的 JID
    
    Returns:
        会话对象
    """
    with _sessions_lock:
        if jid not in _sessions:
            _sessions[jid] = _create_session(jid)
        else:
            _sessions[jid]["last_used"] = time.time()
        
        return _sessions[jid]


def _destroy_session(jid: str) -> None:
    """
    销毁指定 Agent 的会话
    
    终止子进程并清理会话池记录。
    如果进程无法正常终止，强制 kill。
    
    Args:
        jid: Agent 的 JID
    """
    # 先在锁内把会话从池中取走（并发的 close 只有一个能拿到 process）
    with _sessions_lock:
        if jid not in _sessions:
            return
        session = _sessions.pop(jid)
    
    process = session["process"]
    
    try:
        # 尝试优雅终止
        process.terminate()
        process.wait(timeout=5)
        log_info(f'[{jid}] 会话已终止')
    except subprocess.TimeoutExpired:
        # 超时则强制 kill
        log_warning(f'[{jid}] 会话终止超时，强制杀死')
        process.kill()
        process.wait()
    except Exception as e:
        log_error(f'[{jid}] 销毁会话时出错: {e}')
        try:
            process.kill()
        except:
            pass
    finally:
        log_info(f'[{jid}] 会话已从池中移除')


# ============================================================
# 会话池清理（供 worker 调用）
# ============================================================

def cleanup_idle_sessions() -> None:
    """
    清理超时的空闲会话
    
    在 worker 的每次轮询中调用。
    超时的会话会被直接销毁，不发送通知。
    （MCP 服务器自己会在超时时返回响应，Agent 会收到）
    """
    now = time.time()
    idle_jids = []
    
    for jid, session in _sessions.items():
        if now - session["last_used"] > SESSION_TIMEOUT:
            idle_jids.append(jid)
    
    for jid in idle_jids:
        log_info(f'[{jid}] 会话空闲超过 {SESSION_TIMEOUT} 秒，回收')
        _destroy_session(jid)


def cleanup_all_sessions() -> None:
    """
    清理所有会话（服务退出时调用）
    
    确保所有 MCP 子进程都被正确终止，不会变成孤儿进程。
    """
    log_info(f'正在清理所有会话（共 {len(_sessions)} 个）...')
    for jid in list(_sessions.keys()):
        _destroy_session(jid)
    log_info('所有会话已清理')


# ============================================================
# 取消状态（供控制口调用）
# ============================================================
#
# 用户点停止后，该 agent 在下一条消息派发前【不再受理任何请求】。
# 与 close_session 互补：close_session 干掉"正在跑的那次"，
# 拒接状态挡住"后面的每一次"（否则工具会立刻重建会话，继续跑）。
# set 的 add/discard/in 在 GIL 下都是单条原子操作，无需加锁。
_rejected_agents: set = set()


def reject_agent(jid: str) -> None:
    _rejected_agents.add(jid)


def resume_agent(jid: str) -> None:
    _rejected_agents.discard(jid)


def is_rejected(jid: str) -> bool:
    return jid in _rejected_agents


def close_session(jid: str, reason: str = 'cancelled') -> bool:
    """
    关闭指定 Agent 的浏览器会话（供控制口调用）

    为什么需要它（而不是写一条 browser_close 请求文件）：
        worker 是【单线程串行】的，一次浏览器调用会阻塞在
        process.stdout.readline() 上；期间写进 requests/ 的文件根本不会被读到，
        取消就会一直卡在那次调用后面。控制口跑在【独立线程】里，
        可以立即 terminate 子进程，让那次阻塞调用当场断开。

    Args:
        jid:    Agent 的 JID（容器侧 config.jid，即宿主的 chatJid）
        reason: 关闭原因（仅日志用）

    Returns:
        True = 确实关闭了一个会话；False = 该 jid 当前没有会话（无害）
    """
    with _sessions_lock:
        exists = jid in _sessions

    if not exists:
        log_info(f'[{jid}] 收到关闭指令({reason})，但当前没有会话')
        return False

    log_info(f'[{jid}] 收到关闭指令({reason})，正在终止浏览器会话...')
    _destroy_session(jid)
    return True


# ============================================================
# MCP 响应解析（内部函数）
# ============================================================

def _parse_mcp_response(mcp_resp: Dict[str, Any]) -> Any:
    """
    从 MCP 响应中提取实际内容
    
    MCP 协议规定响应格式为：
        {
            "jsonrpc": "2.0",
            "id": 1,
            "result": {
                "content": [
                    {"type": "text", "text": "..."}
                ]
            }
        }
    
    本函数提取 content[0].text，如果它是 JSON 则解析，否则原样返回。
    
    Args:
        mcp_resp: MCP 服务器返回的完整响应
    
    Returns:
        提取出的实际内容（可能是 dict、list、str 等）
    """
    result = mcp_resp.get("result", {})
    
    # 如果 result 本身不是 dict，直接返回
    if not isinstance(result, dict):
        return result
    
    content = result.get("content", [])
    if not content or not isinstance(content, list):
        return result
    
    first_item = content[0]
    if not isinstance(first_item, dict):
        return result
    
    # 只处理 text 类型的内容
    if first_item.get("type") != "text":
        return result
    
    text = first_item.get("text", "")
    
    # 尝试解析为 JSON，失败则返回原文本
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return text


# ============================================================
# 请求处理器
# ============================================================

def handle_request(req: Dict[str, Any]) -> Dict[str, Any]:
    """
    处理所有 MCP 工具请求（动态入口）
    
    这是大多数浏览器操作的入口，包括：
        - browser_navigate: 导航到 URL
        - browser_click: 点击元素
        - browser_type: 输入文本
        - browser_snapshot: 获取页面快照
        - browser_screenshot: 截图
        - browser_wait_for: 等待
        - browser_tabs: 标签页管理
        - browser_press_key: 按键
        - browser_hover: 悬停
        - browser_evaluate: 执行 JavaScript
    
    请求格式：
        {
            "id": "xxx",
            "type": "browser_navigate",
            "session_id": "agent_jid",   // 可选，默认 "default"
            "url": "https://...",        // 工具特定参数
            ...
        }
    
    响应格式：
        {
            "id": "xxx",
            "type": "browser_navigate",
            "result": { ... },
            "elapsed_ms": 123,
            "error": null
        }
    
    Args:
        req: 请求数据
    
    Returns:
        响应数据
    """
    req_id = req.get("id", "unknown")
    tool_name = req.get("type", "unknown")
    jid = req.get("session_id", "default")
    start_time = time.time()
    
    try:
        # 获取会话
        session = _get_session(jid)
        process = session["process"]
        
        # 生成 MCP 请求 ID（每个会话独立递增）
        session["req_id"] += 1
        mcp_req_id = session["req_id"]
        
        # 提取工具参数（排除 id、type、session_id）
        arguments = {
            k: v for k, v in req.items()
            if k not in ("id", "type", "session_id")
        }
        
        # 构建 MCP tools/call 请求
        mcp_req = {
            "jsonrpc": "2.0",
            "id": mcp_req_id,
            "method": "tools/call",
            "params": {
                "name": tool_name,
                "arguments": arguments
            }
        }
        
        log_info(f'[{jid}] 转发请求: {tool_name} (MCP id={mcp_req_id})')
        process.stdin.write(json.dumps(mcp_req) + '\n')
        process.stdin.flush()
        
        # 读取 MCP 响应
        resp_line = process.stdout.readline()
        if not resp_line:
            raise Exception("MCP 服务器无响应")
        
        mcp_resp = json.loads(resp_line)
        log_info(f'[{jid}] MCP 原始响应: {json.dumps(mcp_resp, ensure_ascii=False)[:500]}')
        elapsed_ms = int((time.time() - start_time) * 1000)
        
        # 检查 MCP 错误
        if "error" in mcp_resp:
            return {
                "id": req_id,
                "type": tool_name,
                "result": None,
                "elapsed_ms": elapsed_ms,
                "error": str(mcp_resp["error"])
            }
        
        # 解析响应内容
        parsed_result = _parse_mcp_response(mcp_resp)
        
        log_info(f'[{jid}] 请求完成: {tool_name} ({elapsed_ms}ms)')
        
        return {
            "id": req_id,
            "type": tool_name,
            "result": parsed_result,
            "elapsed_ms": elapsed_ms,
            "error": None
        }
        
    except Exception as e:
        elapsed_ms = int((time.time() - start_time) * 1000)
        log_error(f'[{jid}] 处理失败: {tool_name} - {type(e).__name__}: {e}')
        return {
            "id": req_id,
            "type": tool_name,
            "result": None,
            "elapsed_ms": elapsed_ms,
            "error": str(e)
        }


def handle_fetch(req: Dict[str, Any]) -> Dict[str, Any]:
    """
    轻量级 HTTP 抓取，不走浏览器。
    专用于开放 API（天气、新闻等），不解析 HTML。
    
    请求格式：
        {
            "id": "xxx",
            "type": "browser_fetch",
            "url": "https://wttr.in/Shanghai?format=3"
        }
    
    响应格式：
        {
            "id": "xxx",
            "type": "browser_fetch",
            "result": {
                "content": "Shanghai: ⛅️ +14°C",
                "url": "...",
                "status": 200
            },
            "elapsed_ms": 123,
            "error": null
        }
    """
    req_id = req.get("id", "unknown")
    url = req.get("url", "")
    start_time = time.time()
    
    if not url:
        return {
            "id": req_id, "type": "browser_fetch",
            "result": None, "elapsed_ms": 0,
            "error": "url is required"
        }
    
    try:
        r = requests.get(url, 
            headers={'User-Agent': 'Mozilla/5.0'},
            timeout=15
        )
        elapsed_ms = int((time.time() - start_time) * 1000)
        log_info(f'[fetch] 抓取成功: {url[:80]} ({r.status_code}, {len(r.text)} 字符, {elapsed_ms}ms)')
        
        return {
            "id": req_id, "type": "browser_fetch",
            "result": {
                "content": r.text[:5000],  # 截断避免过大
                "url": r.url,
                "status": r.status_code
            },
            "elapsed_ms": elapsed_ms,
            "error": None
        }
        
    except Exception as e:
        elapsed_ms = int((time.time() - start_time) * 1000)
        log_error(f'[fetch] 抓取失败: {url[:80]} - {e}')
        return {
            "id": req_id, "type": "browser_fetch",
            "result": None, "elapsed_ms": elapsed_ms,
            "error": str(e)
        }


def handle_close(req: Dict[str, Any]) -> Dict[str, Any]:
    """
    关闭浏览器会话
    
    Agent 主动调用，销毁对应的 MCP 子进程。
    
    请求格式：
        {
            "id": "xxx",
            "type": "browser_close",
            "session_id": "agent_jid"   // 可选，默认 "default"
        }
    
    响应格式：
        {
            "id": "xxx",
            "type": "browser_close",
            "result": {"success": true, "message": "..."},
            "elapsed_ms": 0,
            "error": null
        }
    
    Args:
        req: 请求数据
    
    Returns:
        响应数据
    """
    req_id = req.get("id", "unknown")
    jid = req.get("session_id", "default")
    
    try:
        _destroy_session(jid)
        return {
            "id": req_id,
            "type": "browser_close",
            "result": {"success": True, "message": f"会话 {jid} 已关闭"},
            "elapsed_ms": 0,
            "error": None
        }
    except Exception as e:
        log_error(f'[{jid}] 关闭会话失败: {e}')
        return {
            "id": req_id,
            "type": "browser_close",
            "result": None,
            "elapsed_ms": 0,
            "error": str(e)
        }


def handle_list_tools(req: Dict[str, Any]) -> Dict[str, Any]:
    """
    列出所有可用的浏览器工具
    
    从 MCP 服务器获取工具列表，返回给 Agent。
    
    请求格式：
        {
            "id": "xxx",
            "type": "browser_list_tools",
            "session_id": "agent_jid"   // 可选，默认 "default"
        }
    
    响应格式：
        {
            "id": "xxx",
            "type": "browser_list_tools",
            "result": {
                "tools": [{"name": "...", "description": "..."}, ...],
                "count": 10
            },
            "elapsed_ms": 0,
            "error": null
        }
    
    Args:
        req: 请求数据
    
    Returns:
        响应数据
    """
    req_id = req.get("id", "unknown")
    jid = req.get("session_id", "default")
    
    try:
        session = _get_session(jid)
        process = session["process"]
        
        # 生成请求 ID
        session["req_id"] += 1
        mcp_req_id = session["req_id"]
        
        # 构建 MCP tools/list 请求
        mcp_req = {
            "jsonrpc": "2.0",
            "id": mcp_req_id,
            "method": "tools/list",
            "params": {}
        }
        
        process.stdin.write(json.dumps(mcp_req) + '\n')
        process.stdin.flush()
        
        # 读取响应
        resp_line = process.stdout.readline()
        mcp_resp = json.loads(resp_line)
        
        # 提取工具列表
        tools = mcp_resp.get("result", {}).get("tools", [])
        simplified = [
            {"name": t.get("name", ""), "description": t.get("description", "")}
            for t in tools
        ]
        
        log_info(f'[{jid}] 获取工具列表: {len(simplified)} 个工具')
        
        return {
            "id": req_id,
            "type": "browser_list_tools",
            "result": {"tools": simplified, "count": len(simplified)},
            "elapsed_ms": 0,
            "error": None
        }
        
    except Exception as e:
        log_error(f'[{jid}] 获取工具列表失败: {e}')
        return {
            "id": req_id,
            "type": "browser_list_tools",
            "result": None,
            "elapsed_ms": 0,
            "error": str(e)
        }


def handle_health(req: Dict[str, Any]) -> Dict[str, Any]:
    """
    健康检查
    
    返回当前服务的状态，包括活跃会话数量。
    
    请求格式：
        {
            "id": "xxx",
            "type": "health"
        }
    
    响应格式：
        {
            "id": "xxx",
            "type": "health",
            "result": {
                "status": "ok",
                "active_sessions": 3,
                "sessions": ["agent1", "agent2", "agent3"]
            },
            "elapsed_ms": 0,
            "error": null
        }
    
    Args:
        req: 请求数据
    
    Returns:
        响应数据
    """
    req_id = req.get("id", "unknown")
    
    return {
        "id": req_id,
        "type": "health",
        "result": {
            "status": "ok",
            "active_sessions": len(_sessions),
            "sessions": list(_sessions.keys())
        },
        "elapsed_ms": 0,
        "error": None
    }


# ============================================================
# 处理器映射表（更新版）
# ============================================================

HANDLERS = {
    "_dynamic": handle_request,      # 所有 Playwright MCP 工具请求（需要浏览器会话）
    "browser_close": handle_close,   # 关闭浏览器会话并销毁子进程
    "browser_fetch": handle_fetch,   # NEW: 使用 request 进行轻量级 HTTP 抓取，无需浏览器
    "browser_list_tools": handle_list_tools, # 列出当前 MCP 会话真实注册的全部工具（请求 type 与 handler 同名，带 browser_ 前缀）
    "health": handle_health,         # 健康检查（返回活跃会话数）
}