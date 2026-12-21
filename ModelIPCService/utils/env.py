# -*- coding: utf-8 -*-
"""
环境变量读取工具
"""

import os
from utils.logger import log_error

def get_env_value(filepath: str, key: str) -> str:
    """
    从 .env 文件读取指定 key 的值
    
    Args:
        filepath: .env 文件路径
        key: 要读取的键名
    
    Returns:
        键值，不存在返回 None
    """
    try:
        if not os.path.exists(filepath):
            return None
        with open(filepath, 'r', encoding='utf-8') as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith('#'):
                    continue
                if line.startswith(f'{key}='):
                    return line.split('=', 1)[1].strip()
    except Exception:
        pass
    return None

def update_env_file(filepath: str, key: str, value: str) -> bool:
    """
    更新 .env 文件中的键值对
    
    Args:
        filepath: .env 文件路径
        key: 要更新的键名
        value: 新值
    
    Returns:
        是否更新成功
    """
    try:
        lines = []
        if os.path.exists(filepath):
            with open(filepath, 'r', encoding='utf-8') as f:
                lines = f.readlines()
        updated = False
        for i, line in enumerate(lines):
            if line.startswith(f'{key}='):
                lines[i] = f'{key}={value}\n'
                updated = True
                break
        if not updated:
            lines.append(f'{key}={value}\n')
        with open(filepath, 'w', encoding='utf-8') as f:
            f.writelines(lines)
        return True
    except Exception as e:
        log_error(f'更新 .env 失败 {filepath}: {e}')
        return False
