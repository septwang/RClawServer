# -*- coding: utf-8 -*-
"""
日志工具模块

提供统一的日志输出格式。
所有日志带时间戳和 [Browser] 标识，方便区分不同服务。
"""

from datetime import datetime


def log_info(msg: str) -> None:
    """输出 INFO 级别日志"""
    timestamp = datetime.now().strftime('%H:%M:%S.%f')[:-3]
    print(f'[{timestamp}] INFO [BROWSER] {msg}', flush=True)


def log_error(msg: str) -> None:
    """输出 ERROR 级别日志"""
    timestamp = datetime.now().strftime('%H:%M:%S.%f')[:-3]
    print(f'[{timestamp}] ERROR [BROWSER] {msg}', flush=True)


def log_warning(msg: str) -> None:
    """输出 WARNING 级别日志"""
    timestamp = datetime.now().strftime('%H:%M:%S.%f')[:-3]
    print(f'[{timestamp}] WARN [BROWSER] {msg}', flush=True)