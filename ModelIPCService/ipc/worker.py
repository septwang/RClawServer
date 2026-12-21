# -*- coding: utf-8 -*-
"""
IPC 工作线程
按服务类型扫描所有 Agent 的 embedding/requests 或 vision/requests 目录，处理请求，写入响应
"""

import json
import time
from pathlib import Path
from utils.config import DATA_DIR, IPC_POLL_INTERVAL
from utils.logger import log_info, log_error
from ipc.handlers import HANDLERS

# IPC 基础目录
IPC_BASE_DIR = Path(DATA_DIR) / 'ipc'


# 服务类型 → 子目录名 映射
SERVICE_TYPE_DIRS = {
    'embedding': ['embedding'],
    'vision': ['vision'],
}

# 服务类型 → 允许处理的 handler 映射
# 注意：vision 进程的 health 用 handle_health_vision（检查 Vision 模型），
# 不能用 handle_health，否则会触发 Embedding 模型懒加载、多占内存
SERVICE_TYPE_HANDLERS = {
    'embedding': {
        'embed': HANDLERS['embed'],
        'create_agent': HANDLERS['create_agent'],
        'health': HANDLERS['health'],
    },
    'vision': {
        'vision': HANDLERS['vision'],
        'health': HANDLERS['health_vision'],
    },
}


def find_all_request_dirs(service_type: str):
    """查找所有 Agent 对应服务类型的 requests/ 目录"""
    request_dirs = []
    
    if not IPC_BASE_DIR.exists():
        return request_dirs
    
    sub_dirs = SERVICE_TYPE_DIRS[service_type]
    
    for agent_dir in IPC_BASE_DIR.iterdir():
        if not agent_dir.is_dir():
            continue
        
        if agent_dir.name == 'errors':
            continue
        
        for sub in sub_dirs:
            svc_requests = agent_dir / sub / 'requests'
            if svc_requests.exists() and svc_requests.is_dir():
                request_dirs.append(svc_requests)
    
    return request_dirs


def get_response_dir(request_dir: Path) -> Path:
    """根据请求目录获取对应的响应目录"""
    return request_dir.parent / 'responses'


# ============================================================
# 取消状态（供控制口调用）
# ============================================================
#
# 用户点停止后，该 agent 在下一条消息派发前【不再受理任何请求】。
# 为什么必须这样：模型服务是无状态的，若照常受理，容器里工具循环
# 后续的请求都会被执行（继续烧钱）。
# set 的 add/discard/in 在 GIL 下都是单条原子操作，无需加锁。
_rejected_agents: set = set()


def reject_agent(agent: str) -> None:
    """用户取消 → 拒接该 agent 的请求（直到 resume_agent）"""
    _rejected_agents.add(agent)


def resume_agent(agent: str) -> None:
    """下一条消息派发 → 恢复受理"""
    _rejected_agents.discard(agent)


def is_rejected(agent: str) -> bool:
    return agent in _rejected_agents


def process_request(request_file: Path, response_dir: Path, agent_name: str, handlers: dict):
    """处理单个请求文件"""
    req_id = None
    req_type = None
    
    try:
        with open(request_file, 'r', encoding='utf-8') as f:
            req = json.load(f)
        
        req_id = req.get('id', request_file.stem)
        req_type = req.get('type', 'unknown')
        
        log_info(f'[{agent_name}] 收到请求: {req_type} (id={req_id})')
        
        # 【取消】该 agent 已被用户取消（下一条消息派发前不再受理）
        # 必须回一个响应：容器里的 waitForResponse 是死等，静默丢弃会让工具永远卡住
        if is_rejected(agent_name):
            log_info(f'[{agent_name}] 已取消，丢弃请求: {req_type} (id={req_id})')
            response_dir.mkdir(parents=True, exist_ok=True)
            _rf = response_dir / f'{req_id}.json'
            _tmp = _rf.with_suffix('.tmp')
            with open(_tmp, 'w', encoding='utf-8') as f:
                json.dump({'id': req_id, 'type': req_type, 'error': 'cancelled'}, f, ensure_ascii=False)
            _tmp.rename(_rf)
            return
        
        handler = handlers.get(req_type)
        if handler is None:
            raise ValueError(f'Unknown request type: {req_type}')
        
        response = handler(req)
        
        response_dir.mkdir(parents=True, exist_ok=True)
        
        response_file = response_dir / f'{req_id}.json'
        temp_file = response_file.with_suffix('.tmp')
        
        with open(temp_file, 'w', encoding='utf-8') as f:
            json.dump(response, f, ensure_ascii=False)
        
        temp_file.rename(response_file)
        log_info(f'[{agent_name}] 响应已写入: {req_id}.json')
        
    except Exception as e:
        log_error(f'[{agent_name}] 处理请求失败: {request_file.name} - {type(e).__name__}: {e}')
        
        if req_id:
            error_response = {
                'id': req_id,
                'type': req_type or 'unknown',
                'error': str(e)
            }
            try:
                response_dir.mkdir(parents=True, exist_ok=True)
                response_file = response_dir / f'{req_id}.json'
                temp_file = response_file.with_suffix('.tmp')
                with open(temp_file, 'w', encoding='utf-8') as f:
                    json.dump(error_response, f, ensure_ascii=False)
                temp_file.rename(response_file)
            except Exception:
                pass
    
    finally:
        try:
            request_file.unlink()
        except Exception:
            pass


def start_ipc_worker(shutdown_flag: list, service_type: str):
    """
    启动 IPC 工作循环
    
    Args:
        shutdown_flag: 长度为 1 的列表，shutdown_flag[0] 为 True 时退出循环
        service_type: 服务类型（embedding / vision），决定扫描哪些目录
    """
    # 构建本进程允许处理的 handler 映射
    handlers = SERVICE_TYPE_HANDLERS[service_type]
    
    log_info('IPC 工作线程已启动')
    log_info(f'IPC 基础目录: {IPC_BASE_DIR}')
    log_info(f'服务类型: {service_type}，监听目录: {", ".join(SERVICE_TYPE_DIRS[service_type])}，handlers: {", ".join(sorted(handlers.keys()))}')
    
    while not shutdown_flag[0]:
        try:
            request_dirs = find_all_request_dirs(service_type)
            
            for request_dir in request_dirs:
                agent_name = request_dir.parent.parent.name
                response_dir = get_response_dir(request_dir)
                
                request_files = sorted(request_dir.glob('*.json'))
                
                for req_file in request_files:
                    process_request(req_file, response_dir, agent_name, handlers)
            
            time.sleep(IPC_POLL_INTERVAL)
            
        except Exception as e:
            log_error(f'IPC 工作循环异常: {e}')
            time.sleep(1)
    
    log_info('IPC 工作线程已退出')
