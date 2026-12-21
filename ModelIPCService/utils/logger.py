# -*- coding: utf-8 -*-
"""
日志工具模块

前缀标签由 main.py 启动时通过 set_tag() 设置：
    - embedding 进程: [EMBEDDING]
    - vision 进程:    [VISION]
    - all（单进程）:  [MODEL]
"""

from datetime import datetime

_TAG = 'MODEL'

def set_tag(tag: str):
    """设置日志前缀标签（在启动早期调用）"""
    global _TAG
    _TAG = tag

def log_info(msg: str):
    """输出 INFO 级别日志"""
    timestamp = datetime.now().strftime('%H:%M:%S.%f')[:-3]
    print(f'[{timestamp}] INFO [{_TAG}] {msg}', flush=True)

def log_error(msg: str):
    """输出 ERROR 级别日志"""
    timestamp = datetime.now().strftime('%H:%M:%S.%f')[:-3]
    print(f'[{timestamp}] ERROR [{_TAG}] {msg}', flush=True)

def log_warning(msg: str):
    """输出 WARNING 级别日志"""
    timestamp = datetime.now().strftime('%H:%M:%S.%f')[:-3]
    print(f'[{timestamp}] WARN [{_TAG}] {msg}', flush=True)
