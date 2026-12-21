# -*- coding: utf-8 -*-
"""
SQLite 数据库操作模块
"""

import sqlite3
import json
from utils.config import DB_PATH, LOCAL_DB_PATH
from utils.logger import log_error, log_info

def check_is_main_agent(jid: str) -> bool:
    """
    检查指定 jid 是否是主 Agent
    
    Args:
        jid: Agent ID
    
    Returns:
        是否是主 Agent
    """
    try:
        with sqlite3.connect(DB_PATH) as conn:
            cursor = conn.cursor()
            cursor.execute('SELECT is_main FROM registered_groups WHERE jid = ?', (jid,))
            row = cursor.fetchone()
            return row is not None and row[0] == 1
    except Exception as e:
        log_error(f'查询数据库失败: {e}')
        return False

def get_user_id_by_agent_jid(agent_jid: str) -> str:
    """
    根据 Agent jid 查找所属用户 ID
    
    Args:
        agent_jid: Agent ID
    
    Returns:
        用户 ID，找不到返回 None
    """
    try:
        with sqlite3.connect(LOCAL_DB_PATH) as conn:
            cursor = conn.cursor()
            cursor.execute('SELECT id, wizard_data FROM users')
            rows = cursor.fetchall()
        
        for user_id, wizard_data_str in rows:
            if wizard_data_str:
                try:
                    wizard_data = json.loads(wizard_data_str)
                    if wizard_data.get('agents', {}).get(agent_jid):
                        return user_id
                except json.JSONDecodeError:
                    pass
        return None
    except Exception as e:
        log_error(f'查找用户失败: {e}')
        return None

def update_user_wizard_data(user_id: str, new_agent_jid: str, agent_config: dict) -> bool:
    """
    更新用户的 wizard_data，添加新 Agent
    
    Args:
        user_id: 用户 ID
        new_agent_jid: 新 Agent ID
        agent_config: Agent 配置
    
    Returns:
        是否更新成功
    """
    try:
        with sqlite3.connect(LOCAL_DB_PATH) as conn:
            cursor = conn.cursor()
            cursor.execute('SELECT wizard_data FROM users WHERE id = ?', (user_id,))
            row = cursor.fetchone()
            wizard_data = json.loads(row[0]) if row and row[0] else {'agents': {}}
            if 'agents' not in wizard_data:
                wizard_data['agents'] = {}
            wizard_data['agents'][new_agent_jid] = agent_config
            cursor.execute('UPDATE users SET wizard_data = ? WHERE id = ?',
                           (json.dumps(wizard_data), user_id))
            conn.commit()
            log_info(f'已更新用户 {user_id} 的 wizard_data，添加 Agent {new_agent_jid}')
            return True
    except Exception as e:
        log_error(f'更新 wizard_data 失败: {e}')
        return False
