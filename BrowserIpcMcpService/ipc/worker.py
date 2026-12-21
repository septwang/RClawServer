# -*- coding: utf-8 -*-
"""
浏览器 MCP 桥接服务 - IPC 工作线程

扫描所有 Agent 的 browser/requests/ 目录，处理请求，写入响应。
完全对标向量服务的 ipc/worker.py。

工作流程：
    1. 轮询 data/ipc/{jid}/browser/requests/ 目录
    2. 按文件名排序，逐个处理 .json 请求文件
    3. 调用对应的 handler 处理请求
    4. 将响应写入 data/ipc/{jid}/browser/responses/{id}.json
    5. 删除已处理的请求文件
    6. 每次轮询后清理超时的空闲会话

原子写入保障：
    - 先写 .tmp 临时文件，再 rename 为目标文件
    - 确保 Agent 不会读到不完整的响应文件
"""

import json
import time
from pathlib import Path
from typing import List

from utils.logger import log_info, log_error
from utils.config import (
    IPC_DIR,
    IPC_POLL_INTERVAL,
    get_agent_requests_dir,
    get_agent_responses_dir,
)
from ipc.handlers import HANDLERS, cleanup_idle_sessions, is_rejected


# ============================================================
# 目录扫描
# ============================================================

def _find_all_request_dirs() -> List[Path]:
    """
    查找所有 Agent 的 browser/requests/ 目录
    
    IPC 目录结构：
        data/ipc/
        ├── agent_001/
        │   ├── browser/
        │   │   ├── requests/    # Agent 写入请求
        │   │   └── responses/   # 本服务写入响应
        │   └── vector/          # 向量服务用
        ├── agent_002/
        │   └── ...
        └── errors/              # 处理失败的请求会移到这里
    
    Returns:
        所有存在的 browser/requests 目录路径列表
    """
    request_dirs = []
    
    if not IPC_DIR.exists():
        return request_dirs
    
    for agent_dir in IPC_DIR.iterdir():
        if not agent_dir.is_dir():
            continue
        
        # 跳过 errors 目录
        if agent_dir.name == "errors":
            continue
        
        # 检查 browser/requests 子目录
        browser_requests = agent_dir / "browser" / "requests"
        if browser_requests.exists() and browser_requests.is_dir():
            request_dirs.append(browser_requests)
    
    return request_dirs


def _get_response_dir(request_dir: Path) -> Path:
    """
    根据请求目录获取对应的响应目录
    
    Args:
        request_dir: browser/requests 目录路径
    
    Returns:
        browser/responses 目录路径
    """
    return request_dir.parent / "responses"


# ============================================================
# 请求处理
# ============================================================

def _process_request(
    request_file: Path,
    response_dir: Path,
    agent_name: str
) -> None:
    """
    处理单个请求文件
    
    流程：
        1. 读取并解析 JSON 请求
        2. 根据 type 字段查找对应的 handler
        3. 执行 handler 获取响应
        4. 原子写入响应文件
        5. 删除请求文件
    
    如果处理失败：
        - 写入包含错误信息的响应文件
        - 仍然删除请求文件（避免重复处理导致死循环）
    
    Args:
        request_file: 请求文件路径
        response_dir: 响应目录路径
        agent_name: Agent 名称（即 jid，用于日志）
    """
    req_id = None
    req_type = None
    
    try:
        # 1. 读取请求
        with open(request_file, 'r', encoding='utf-8') as f:
            req = json.load(f)
        
        req_id = req.get('id', request_file.stem)
        req_type = req.get('type', 'unknown')
        
        log_info(f'[{agent_name}] 收到请求: {req_type} (id={req_id})')

        # 【取消】该 agent 已被用户取消（下一条消息派发前不再受理）
        # 必须回一个响应，否则容器里的 waitForResponse 会死等
        if is_rejected(agent_name):
            log_info(f'[{agent_name}] 已取消，丢弃请求: {req_type} (id={req_id})')
            response_dir.mkdir(parents=True, exist_ok=True)
            _rf = response_dir / f'{req_id}.json'
            _tmp = _rf.with_suffix('.tmp')
            with open(_tmp, 'w', encoding='utf-8') as f:
                json.dump({'id': req_id, 'type': req_type, 'error': 'cancelled'}, f, ensure_ascii=False)
            _tmp.rename(_rf)
            try:
                request_file.unlink()
            except Exception:
                pass
            return
        
        # 2. 查找处理器
        # 优先精确匹配，否则使用动态处理器
        handler = HANDLERS.get(req_type)
        if handler is None:
            handler = HANDLERS.get('_dynamic')
        
        if handler is None:
            raise ValueError(f'未知的请求类型: {req_type}')
        
        # 3. 执行处理器
        response = handler(req)

        # ★把宿主 media 绝对路径改写成容器路径★（2026-10-26）
        #   playwright-mcp 返回的是 "Screenshot saved to /<宿主>/groups/<agent>/media/x.png"
        #   容器里没有这个路径 ✗ ⇒ 统一换成 /workspace/group/media/x.png ✓
        #   agent 拿到就能直接 read_image / send_media ✓
        try:
            _txt = json.dumps(response, ensure_ascii=False)
            if '/groups/' in _txt and '/media/' in _txt:
                import re as _re
                _pat = r"/[^\s\"]*/groups/[^/\s\"]+/media/"
                _txt = _re.sub(_pat, "/workspace/group/media/", _txt)
                response = json.loads(_txt)
        except Exception:
            pass

        # 4. 写入响应（原子操作）
        response_dir.mkdir(parents=True, exist_ok=True)
        response_file = response_dir / f'{req_id}.json'
        temp_file = response_file.with_suffix('.tmp')
        
        with open(temp_file, 'w', encoding='utf-8') as f:
            json.dump(response, f, ensure_ascii=False, indent=2)
        
        temp_file.rename(response_file)
        log_info(f'[{agent_name}] 响应已写入: {req_id}.json')
        
    except Exception as e:
        log_error(f'[{agent_name}] 处理请求失败: {request_file.name} - {type(e).__name__}: {e}')
        
        # 写入错误响应
        if req_id:
            error_response = {
                'id': req_id,
                'type': req_type or 'unknown',
                'result': None,
                'elapsed_ms': 0,
                'error': str(e)
            }
            try:
                response_dir.mkdir(parents=True, exist_ok=True)
                response_file = response_dir / f'{req_id}.json'
                temp_file = response_file.with_suffix('.tmp')
                with open(temp_file, 'w', encoding='utf-8') as f:
                    json.dump(error_response, f, ensure_ascii=False, indent=2)
                temp_file.rename(response_file)
            except Exception:
                pass
    
    finally:
        # 5. 删除请求文件（无论成功还是失败）
        # 如果不删除，会导致重复处理死循环
        try:
            request_file.unlink()
        except Exception:
            pass


# ============================================================
# 工作循环
# ============================================================

def start_ipc_worker(shutdown_flag: list) -> None:
    """
    启动 IPC 工作循环
    
    这是一个阻塞函数，会持续运行直到 shutdown_flag[0] 变为 True。
    
    每次循环：
        1. 扫描所有 Agent 的请求目录
        2. 处理每个目录中的待处理请求
        3. 清理超时的空闲会话
        4. 休眠 IPC_POLL_INTERVAL 秒
    
    Args:
        shutdown_flag: 长度为 1 的列表，shutdown_flag[0] 为 True 时退出循环
    """
    log_info('IPC 工作线程已启动')
    log_info(f'IPC 基础目录: {IPC_DIR}')
    
    while not shutdown_flag[0]:
        try:
            # 1. 扫描所有请求目录
            request_dirs = _find_all_request_dirs()
            
            # 2. 处理每个目录中的请求
            for request_dir in request_dirs:
                # 从路径中提取 agent_name
                # data/ipc/{agent_name}/browser/requests
                agent_name = request_dir.parent.parent.name
                response_dir = _get_response_dir(request_dir)
                
                # 获取所有请求文件，按文件名排序（保证处理顺序）
                request_files = sorted(request_dir.glob('*.json'))
                
                for req_file in request_files:
                    _process_request(req_file, response_dir, agent_name)
            
            # 3. 清理超时会话
            cleanup_idle_sessions()
            
            # 4. 休眠
            time.sleep(IPC_POLL_INTERVAL)
            
        except Exception as e:
            log_error(f'IPC 工作循环异常: {type(e).__name__}: {e}')
            # 发生异常时短暂休眠，避免疯狂报错
            time.sleep(1)
    
    log_info('IPC 工作线程已退出')