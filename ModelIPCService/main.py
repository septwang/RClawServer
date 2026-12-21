#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
RClaw-SaaS 模型服务 —— 纯云端版（单一项目，多进程启动）

============================================================
与本地版（RClaw-linux / RClaw-mac）的差异
============================================================

  本地版：
    - 启动时预加载本地模型权重（Qwen3-VL-Embedding / Qwen3.5-Instruct）
    - 用 hardware_detect 探测显存 / 内存，动态计算运行限制
    - 依赖 torch / transformers，模型权重约 8G+

  云端版（本文件）：
    - **不加载任何本地模型**，embedding / vision 全部走阿里云百炼 HTTP 接口
    - 因此不需要硬件检测、不需要模型权重、不需要 torch
    - 只需要一个 DASHSCOPE_API_KEY

============================================================
功能说明
============================================================

    - 通过文件系统 IPC 与 Agent 容器通信
    - 支持五种请求类型：
        * embed        : 统一多模态向量化（文本/图片/图文混合）
        * vision       : 统一多模态视觉理解（LLM 自由传入 prompt）
        * create_agent : 创建副 Agent
        * health       : 健康检查（embedding 进程）
        * health_vision: 健康检查（vision 进程）
    - 同一项目，通过 --service-type 启动独立进程（二选一）：
        * --service-type embedding : 只处理 embedding 请求
        * --service-type vision    : 只处理 vision 请求

============================================================
启动方式
============================================================

    python3 main.py --service-type embedding
    python3 main.py --service-type vision

  环境变量（详见根目录 .env.example）：
    DASHSCOPE_API_KEY              必填，阿里云百炼 API Key
    RCLAW_EMBEDDING_MODEL          可选，默认 qwen3-vl-embedding
    RCLAW_EMBEDDING_DIM            可选，默认 2048（须与模板库一致）
    RCLAW_EMBEDDING_BASE_URL       可选，默认北京区原生接口
    RCLAW_VISION_MODEL             可选，默认 qwen3-vl-plus
    RCLAW_VISION_BASE_URL          可选，默认北京区原生接口（与 embedding 同根）
    RCLAW_CLOUD_TIMEOUT            可选，默认 120 秒

============================================================
架构说明
============================================================

    - 纯 IPC 通信，零本地推理依赖
    - 每个 Agent 有独立的 IPC 命名空间
    - 请求处理完自动清理，不留残留文件
    - 进程启动是毫秒级的（没有模型加载等待）
"""

# ============================================================
# 环境初始化（必须在所有 import 之前）
# ============================================================

import sys
import os
import json
import socket
import signal
import threading


# ------------------------------------------------------------
# 屏蔽 Python 警告
# ------------------------------------------------------------
import warnings
warnings.filterwarnings("ignore")
warnings.filterwarnings("ignore", category=UserWarning)
warnings.filterwarnings("ignore", category=FutureWarning)

# ============================================================
# 导入服务模块
# ============================================================
from utils.logger import log_info, log_error
from ipc.worker import start_ipc_worker, reject_agent, resume_agent
from utils import provider as provider_factory
from utils.config import ctrl_socket_path


# ============================================================
# 全局状态
# ============================================================

# 关闭标志（用列表包装，方便在函数间传递引用）
_shutdown_flag = [False]


def signal_handler(signum, frame):
    """
    信号处理函数
    处理 SIGTERM（kill 命令）和 SIGINT（Ctrl+C）
    """
    log_info(f'收到信号 {signum}，准备退出...')
    _shutdown_flag[0] = True


def _control_listener(service_type: str) -> None:
    """本地控制口监听线程（Unix socket）

    协议：一行 JSON，形如 {"action": "cancel"|"resume", "agent": "<jid>"}
    独立线程：worker 单线程串行，浏览器/推理调用会阻塞它，控制口不能被拖住。
    """
    sock_path = ctrl_socket_path(service_type)
    try:
        os.makedirs(os.path.dirname(sock_path), exist_ok=True)
        if os.path.exists(sock_path):
            os.unlink(sock_path)          # 清掉上次残留，否则 bind 失败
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
                cmd = json.loads(conn.recv(4096).decode('utf-8') or '{}')
                action = cmd.get('action')
                agent = cmd.get('agent')
                # 【顺序很重要】先回执、再干活（与浏览器服务同一约定）——
                #   回执只回答"收到并开始处理"，避免宿主 200ms 兜底超时后必然 BrokenPipe。
                if action == 'cancel' and agent:
                    conn.sendall(b'{"ok":true,"accepted":true}')
                    reject_agent(agent)
                    log_info(f'[{agent}] 已取消：后续请求将被丢弃')
                elif action == 'resume' and agent:
                    resume_agent(agent)
                    conn.sendall(b'{"ok":true}')
                else:
                    conn.sendall(b'{"ok":false,"error":"bad request"}')
        except (BrokenPipeError, ConnectionResetError):
            # 宿主过早断开（200ms 兜底 / 后端重启）—— 命令已经执行，不算错误
            log_info('控制口客户端已断开（命令已执行，忽略）')
        except Exception as e:
            log_error(f'控制口处理出错: {type(e).__name__}: {e}')


def main():
    """
    主入口函数

    启动流程：
        0. 解析服务类型（--service-type embedding|vision）
        1. 注册信号处理（优雅退出）
        2. 解析并校验云端配置（缺 API Key 立即失败）
        3. 初始化对应 provider
        4. 启动 IPC 工作循环（只处理本服务类型的请求）
    """
    # ============================================================
    # 0. 解析服务类型参数（必须指定 embedding 或 vision）
    # ============================================================
    service_type = None
    if len(sys.argv) > 1:
        for i, arg in enumerate(sys.argv):
            if arg == "--service-type" and i + 1 < len(sys.argv):
                service_type = sys.argv[i + 1]
    
    if service_type not in ("embedding", "vision"):
        if service_type is None:
            log_error('缺少 --service-type 参数，必须指定服务类型')
        else:
            log_error(f'无效的服务类型: {service_type}')
        
        log_info('')
        log_info('用法: python3 main.py --service-type {embedding|vision}')
        log_info('')
        log_info('示例:')
        log_info('    python3 main.py --service-type embedding   # 启动 Embedding 服务（处理 embed / create_agent / health）')
        log_info('    python3 main.py --service-type vision      # 启动 Vision 服务（处理 vision / health）')
        sys.exit(1)
    
    # ============================================================
    # 1. 启动日志（按服务类型设置日志前缀）
    # ============================================================
    from utils.logger import set_tag
    set_tag(service_type.upper())
    
    log_info('=' * 60)
    log_info(f'RClaw 模型服务 - 纯云端版 (service_type: {service_type})')
    log_info('=' * 60)
    
    # ============================================================
    # 2. 解析云端配置 + 真实验证 API Key
    #
    # 必须在启动 IPC 循环之前完成：
    #   - 缺 Key        → 立即失败
    #   - Key 无效/欠费  → 通过一次最小真实调用（几 token）提前暴露
    # 否则会出现「服务起来了但每个请求都失败」，排查成本高。
    # 如不需要真实验证（例如纯离线环境），设置 RCLAW_SKIP_PREFLIGHT=1
    # ============================================================
    try:
        config_desc = provider_factory.check_startup(service_type, preflight_api=True)
    except Exception as e:
        log_error(f'启动自检失败: {type(e).__name__}: {e}')
        log_info('')
        log_info('请检查项目根目录 .env，或直接设置环境变量：')
        log_info('    DASHSCOPE_API_KEY=sk-xxxxxxxxxxxxxxxx   # 必填，阿里云百炼 API Key')
        log_info('    RCLAW_EMBEDDING_MODEL=qwen3-vl-embedding   # 可选')
        log_info('    RCLAW_VISION_MODEL=qwen3-vl-plus           # 可选')
        log_info('')
        log_info('常见原因：')
        log_info('    1. API Key 拼写错误或已失效（百炼控制台 → API-KEY 管理）')
        log_info('    2. 账号欠费或模型未开通')
        log_info('    3. 服务器无法访问 dashscope.aliyuncs.com（网络/代理/防火墙）')
        log_info('    4. 地域不匹配：新加坡区需改 RCLAW_*_BASE_URL 为 dashscope-intl')
        log_info('')
        log_info('完整说明见根目录 .env.example')
        log_info(f'如需跳过 Key 真实校验（不推荐）：设置 {provider_factory.SKIP_PREFLIGHT_ENV}=1')
        sys.exit(1)
    
    log_info(f'service_type: {service_type}')
    log_info(f'provider: {config_desc}')
    
    # ============================================================
    # 3. 注册信号处理
    # ============================================================
    signal.signal(signal.SIGTERM, signal_handler)
    signal.signal(signal.SIGINT, signal_handler)
    
    # ============================================================
    # 4. 初始化 provider（只建立 HTTP 配置，毫秒级）
    # ============================================================
    if service_type == "embedding":
        try:
            from models.qwen3_vl_embedding import Qwen3VLEmbedding
            qwen = Qwen3VLEmbedding.get_instance()
            
            log_info(
                f'Embedding provider 就绪，模型: {qwen.model_name}，'
                f'向量维度: {qwen.output_dim}，接口设备: {qwen.device}'
            )
            log_info(f'单请求图片上限: {qwen.max_image_count}，图片最长边: {qwen.image_max_px}px')
            log_info('=' * 60)
        except Exception as e:
            log_error(f'Embedding provider 初始化失败: {type(e).__name__}: {e}')
            sys.exit(1)
    
    if service_type == "vision":
        try:
            from models.qwen3_5_instruct import Qwen35InstructModel
            vision = Qwen35InstructModel.get_instance()
            
            log_info(
                f'Vision provider 就绪，模型: {vision.model_name}，接口设备: {vision.device}'
            )
            log_info(f'单请求图片上限: {vision.max_image_count}，图片最长边: {vision.image_max_px}px')
        except Exception as e:
            log_error(f'Vision provider 初始化失败: {type(e).__name__}: {e}')
            sys.exit(1)
    
    # ============================================================
    # 5. 启动服务
    # ============================================================
    log_info(f'模型服务已就绪 (service_type: {service_type})，等待 IPC 请求...')
    
    exit_code = 0
    
    try:
        # 启动本地控制口（独立线程）——宿主"点停止"时用它拒接该 agent 的请求
        threading.Thread(target=_control_listener, args=(service_type,), daemon=True).start()

        start_ipc_worker(_shutdown_flag, service_type=service_type)
    except KeyboardInterrupt:
        log_info('收到中断信号，服务正在停止...')
    except Exception as e:
        log_error(f'服务异常退出: {type(e).__name__}: {e}')
        exit_code = 1
    finally:
        # 云端没有本地模型资源需要释放，这里只是重置单例引用
        log_info('服务已停止')
    
    sys.exit(exit_code)


if __name__ == '__main__':
    import multiprocessing
    multiprocessing.freeze_support()
    main()
