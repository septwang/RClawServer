# -*- coding: utf-8 -*-
"""
Agent 创建模块（模板数据库版）

============================================================
职责：
  1. 验证调用者权限（只有主 Agent 可以创建副 Agent）
  2. 创建 Agent 目录结构和配置文件
  3. 复制模板向量数据库（秒级完成）
  4. 更新配置文件的占位记录为实际内容
  5. 更新用户向导数据

============================================================
设计演进（重要！务必阅读！）
============================================================

【第一版 - 逐个向量化方案】
  创建 Agent 时：
    1. 动态获取向量维度
    2. 创建 7 个 LanceDB 空表
    3. 逐个向量化 40+ 个内置工具
    4. 逐个向量化内置 Skills
    5. 向量化 4 个配置文件
  问题：
    - 创建 Agent 耗时 2-3 分钟
    - 大量重复向量化
    - 用户体验差

【第二版 - 模板数据库方案（当前版本）】
  核心思路：
    - 内置工具和 Skills 的向量是固定不变的
    - 提前用 initLanceDB.py 构建模板数据库
    - 创建 Agent 时直接复制模板数据库 + 只更新 4 个配置文件占位记录
  优势：
    - 创建 Agent 从 2-3 分钟降到 5-10 秒
    - 代码大幅简化
    - 不再需要 vector_dim 参数（模板数据库已包含正确维度的向量）

模板数据库结构：
  lancedb_template/memory.lance/
  ├── conversations.lance  (空表)
  ├── memories.lance       (4 条占位记录)
  ├── tools.lance          (所有内置工具向量)
  ├── documents.lance      (空表)
  ├── summaries.lance      (空表)
  ├── images.lance         (空表)
  └── skills.lance         (所有内置 Skills 向量)

占位记录格式：
  "# 文件: CLAUDE.md\n\n{{claude}}"
  "# 文件: MEMORY.md\n\n{{memory}}"
  "# 文件: RULES.md\n\n{{rules}}"
  "# 文件: SOUL.md\n\n{{soul}}"

============================================================
踩坑记录
============================================================

【坑1】不再需要 vector_dim 参数
  旧版需要从向量服务动态获取维度来建表
  新版模板数据库已包含正确维度的向量，不再需要此参数

【坑2】占位记录更新
  模板数据库的 id 在不同环境下不同
  不能硬编码 id 来删除旧记录，需通过 tags 匹配定位

【坑3】权限校验
  只有主 Agent 可以创建副 Agent
  校验逻辑在 check_is_main_agent 中

【坑4】不写入 messages.db
  Agent 创建由向量服务完成，主程序 IPC watcher 负责调用 registerGroup 完成注册
============================================================
"""

import os
import json
import shutil
from utils.config import GROUPS_DIR, SCRIPT_DIR
from utils.logger import log_info, log_error, log_warning
from utils.validator import is_valid_group_folder
from db.sqlite import check_is_main_agent, get_user_id_by_agent_jid, update_user_wizard_data
from db.lancedb import init_agent_from_template


def create_new_agent(data: dict, caller_jid: str) -> dict:
    """
    创建新 Agent（模板数据库版）
    
    流程：
      1. 验证 caller_jid 是否为主 Agent
      2. 获取请求参数
      3. 创建 Agent 目录结构
      4. 写入配置文件（CLAUDE.md、MEMORY.md、RULES.md、SOUL.md、.env）
      5. 复制模型插件
      6. 复制模板数据库 + 更新占位记录（秒级完成，替代原来的逐个向量化）
      7. 更新 local-users.db 的 wizard_data
      8. 返回成功结果
    
    注意：不写入 messages.db，由主程序 IPC watcher 调用 registerGroup 完成
    
    Args:
        data: Agent 配置数据
            {
                'jid': 'agent_001',
                'name': '财务助手',
                'claude': '你是财务助手...',
                'memory': '',
                'rules': '',
                'soul': '',
                'model': {
                    'provider': 'deepseek',
                    'apiKey': 'sk-xxx',
                    'model': 'deepseek-chat',
                    'baseUrl': '',
                    'temperature': 0.7,
                    'maxTokens': 4096
                }
            }
        caller_jid: 调用者 JID（主 Agent 的 JID）
    
    Returns:
        执行结果字典
            成功: {'success': True, 'jid': 'agent_001', 'name': '财务助手'}
            失败: {'success': False, 'error': '错误信息'}
    
    Example:
        >>> result = create_new_agent({
        ...     'jid': 'finance_agent',
        ...     'name': '财务助手',
        ...     'claude': '你是财务助手',
        ...     'model': {'provider': 'deepseek', 'apiKey': 'sk-xxx', 'model': 'deepseek-chat'}
        ... }, 'daguanjia')
        >>> print(result['success'])  # True
    """
    try:
        # ============================================================
        # 1. 验证调用者是否为主 Agent
        # ============================================================
        if not check_is_main_agent(caller_jid):
            error_msg = f'Agent {caller_jid} 不是主 Agent，拒绝注册请求'
            log_info(error_msg)
            return {'success': False, 'error': error_msg}
        
        # ============================================================
        # 2. 获取请求参数
        # ============================================================
        new_jid = data.get('jid')
        name = data.get('name', new_jid)
        claude = data.get('claude', f'你是 {name}')
        memory = data.get('memory', '')
        rules = data.get('rules', '')
        soul = data.get('soul', '')
        model = data.get('model', {})

        model_provider = model.get('provider', '')
        model_api_key = model.get('apiKey', '')
        model_name = model.get('model', '')
        model_base_url = model.get('baseUrl', '')
        model_temperature = model.get('temperature', 0.7)
        model_max_tokens = model.get('maxTokens', 4096)

        # 参数校验
        if not new_jid:
            return {'success': False, 'error': 'jid is required'}
        
        if not model_provider or not model_api_key or not model_name:
            return {'success': False, 'error': 'Incomplete agent configuration: missing model settings'}
        
        if not is_valid_group_folder(new_jid):
            return {'success': False, 'error': 'Invalid agent folder name'}

        # ============================================================
        # 3. 创建目录结构
        # ============================================================
        os.makedirs(GROUPS_DIR, exist_ok=True)
        group_path = os.path.join(GROUPS_DIR, new_jid)

        if os.path.exists(group_path):
            return {'success': False, 'error': f'Agent {new_jid} already exists'}

        os.makedirs(group_path)
        os.makedirs(os.path.join(group_path, 'media'), exist_ok=True)
        os.makedirs(os.path.join(group_path, 'sessions'), exist_ok=True)
        os.makedirs(os.path.join(group_path, 'logs'), exist_ok=True)
        os.makedirs(os.path.join(group_path, 'plugins', 'tools'), exist_ok=True)
        os.makedirs(os.path.join(group_path, 'plugins', 'models'), exist_ok=True)
        os.makedirs(os.path.join(group_path, 'plugins', 'skills'), exist_ok=True)
        os.makedirs(os.path.join(group_path, 'audit'), exist_ok=True)

        log_info(f'创建 Agent 目录: {group_path}')

        # ============================================================
        # 4. 写入配置文件
        # ============================================================
        # 写入 4 个 Agent 定义文件
        with open(os.path.join(group_path, 'CLAUDE.md'), 'w', encoding='utf-8') as f:
            f.write(claude)
        with open(os.path.join(group_path, 'MEMORY.md'), 'w', encoding='utf-8') as f:
            f.write(memory)
        with open(os.path.join(group_path, 'RULES.md'), 'w', encoding='utf-8') as f:
            f.write(rules)
        with open(os.path.join(group_path, 'SOUL.md'), 'w', encoding='utf-8') as f:
            f.write(soul)
        # ============================================================
        # 复制模型插件（非内置模型需要复制到 Agent 目录）
        # ============================================================
        BUILTIN_MODELS_DIR = os.path.join(SCRIPT_DIR, 'container', 'agent-runner', 'dist', 'builtin', 'models')
        GLOBAL_MODELS_DIR = os.path.join(SCRIPT_DIR, 'plugins', 'models')

        builtin_model_path = os.path.join(BUILTIN_MODELS_DIR, model_provider)
        global_model_path = os.path.join(GLOBAL_MODELS_DIR, model_provider)

        is_builtin = os.path.exists(builtin_model_path)

        if not is_builtin and os.path.exists(global_model_path):
            agent_model_path = os.path.join(group_path, 'plugins', 'models', model_provider)
            shutil.copytree(global_model_path, agent_model_path)
            log_info(f'复制仓库模型到 Agent: {model_provider}')
            
        # 写入 .env 文件（Agent 环境变量配置）
        env_content = f"""MAX_TURNS=30
MODEL_PROVIDER={model_provider}
MODEL_API_KEY={model_api_key}
MODEL_NAME={model_name}
MODEL_BASE_URL={model_base_url}
MODEL_TEMPERATURE={model_temperature}
MODEL_MAX_TOKENS={model_max_tokens}
"""
        with open(os.path.join(group_path, '.env'), 'w', encoding='utf-8') as f:
            f.write(env_content)

        log_info('写入配置文件完成')

        # ============================================================
        # 5. 复制模板数据库 + 更新占位记录
        # ============================================================
        # 【第二版变更】替代原来的 init_agent_tables + preload_agent_configs
        # 两步耗时从 2-3 分钟降到 5-10 秒
        # 不再需要 vector_dim 参数（模板数据库已包含正确维度的向量）
        # ============================================================
        try:
            init_agent_from_template(group_path, claude, memory, rules, soul)
            log_info('向量数据库初始化完成（模板复制 + 占位记录更新）')
        except Exception as e:
            log_error(f'初始化向量数据库失败: {e}')
            if os.path.exists(group_path):
                shutil.rmtree(group_path)
                log_info(f'已清理失败的目录: {group_path}')
            raise Exception(f'初始化向量数据库失败: {e}')

        # ============================================================
        # 6. 更新 local-users.db 的 wizard_data
        # ============================================================
        user_id = get_user_id_by_agent_jid(caller_jid)
        if user_id:
            agent_config = {
                'name': name,
                'isMain': False,
                'initStep': 8,
                'config': {
                    'claude': claude,
                    'memory': memory,
                    'rules': rules,
                    'soul': soul,
                    'model': {
                        'provider': model_provider,
                        'apiKey': model_api_key,
                        'model': model_name,
                        'baseUrl': model_base_url,
                        'temperature': model_temperature,
                        'maxTokens': model_max_tokens
                    }
                }
            }
            update_user_wizard_data(user_id, new_jid, agent_config)
            log_info(f'更新 wizard_data 完成，用户: {user_id}')

            # ★通知后端：agent 列表变了★（用户 2026-10-18）
            #   主 agent 建副 agent 走的是 Python（model-ipc-service），后端不参与 ✗
            #   ⇒ 由这里主动回调后端内部接口 ⇒ 后端推 {type:'agents_changed'} 给该用户所有在线设备
            #   ⇒ App 立刻刷新 agent 列表 ✓（不用退出到实例 ✓）
            #   用 stdlib 的 urllib（不依赖 requests ✓）；失败只记日志，绝不影响创建 ✓
            try:
                import urllib.request
                _port = os.environ.get('BACKEND_PORT', '3000')
                _req = urllib.request.Request(
                    f'http://127.0.0.1:{_port}/api/internal/agents-changed',
                    data=json.dumps({'userId': user_id}).encode('utf-8'),
                    headers={'Content-Type': 'application/json'},
                    method='POST',
                )
                with urllib.request.urlopen(_req, timeout=2) as _resp:
                    _resp.read()
                log_info('已通知后端刷新 agent 列表')
            except Exception as _e:
                log_info(f'通知后端失败（忽略，不影响创建）: {_e}')
        else:
            log_warning(f'未找到调用者 {caller_jid} 所属的用户，跳过 wizard_data 更新')

        log_info(f'成功创建 Agent: {new_jid} ({name})')
        return {'success': True, 'jid': new_jid, 'name': name}

    except Exception as e:
        log_error(f'创建 Agent 失败: {e}')
        return {'success': False, 'error': str(e)}