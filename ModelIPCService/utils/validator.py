# -*- coding: utf-8 -*-
"""
文件夹名称验证工具
"""

import re

def is_valid_group_folder(folder_name: str) -> bool:
    """
    验证群组文件夹名称是否合法
    
    规则：
      - 只能包含字母、数字、下划线、连字符、点号
      - 不能以点号开头（防止隐藏目录）
      - 不能包含路径遍历字符（../, ./, 等）
      - 长度在 1-255 之间
    
    Args:
        folder_name: 文件夹名称
    
    Returns:
        是否合法
    """
    if not folder_name or not isinstance(folder_name, str):
        return False
    
    if len(folder_name) < 1 or len(folder_name) > 255:
        return False
    
    if folder_name.startswith('.'):
        return False
    
    if '..' in folder_name or '/' in folder_name or '\\' in folder_name:
        return False
    
    pattern = r'^[a-zA-Z0-9_\-\.]+$'
    if not re.match(pattern, folder_name):
        return False
    
    return True
