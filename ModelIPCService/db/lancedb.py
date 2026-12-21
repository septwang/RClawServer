# -*- coding: utf-8 -*-
"""
向量数据库初始化模块（模板数据库版）

============================================================
职责：
  1. 复制预构建的模板 LanceDB 数据库到 Agent 目录
  2. 更新 4 个配置文件的占位记录为实际内容

============================================================
设计演进（重要！务必阅读！）
============================================================

【第一版 - 逐个向量化方案】
  创建 Agent 时：
    1. 动态获取向量维度
    2. 创建 7 个 LanceDB 空表
    3. 逐个向量化 40+ 个内置工具（每个 3-6 秒）
    4. 逐个向量化内置 Skills
    5. 向量化 4 个配置文件
  问题：
    - 创建 Agent 耗时 2-3 分钟
    - 大量重复向量化

【第二版 - 模板数据库方案（当前版本）】
  核心思路：
    - 内置工具和 Skills 的向量是固定不变的
    - 提前用 initLanceDB.py 构建模板数据库
    - 创建 Agent 时直接复制模板数据库 + 只更新 4 个配置文件占位记录
  优势：
    - 创建 Agent 从 2-3 分钟降到 5-10 秒
    - 代码大幅简化

模板数据库位置：
  RClaw-linux/lancedb_template/memory.lance/

生成方式：
  cd RClaw-linux
  source VectorIPCService/.venv/bin/activate
  python3 lancedb_template/initLanceDB.py

增量更新：
  脚本使用 template_state.json 记录每个工具/Skill 的 SHA256 哈希
  后续运行只处理有变化的文件，其他跳过

模板数据库结构（7 个表）：
  conversations.lance — 空表（等待存储对话历史）
  memories.lance     — 4 条占位记录（{{claude}}、{{memory}}、{{rules}}、{{soul}}）
  tools.lance        — 所有内置工具的向量数据
  documents.lance    — 空表（等待存储上传文档）
  summaries.lance    — 空表（等待存储文档摘要）
  images.lance       — 空表（等待存储图片向量）
  skills.lance       — 所有内置 Skills 的向量数据

占位记录更新规则：
  模板中 4 条占位记录的 text 字段为：
    "# 文件: CLAUDE.md\n\n{{claude}}"
    "# 文件: MEMORY.md\n\n{{memory}}"
    "# 文件: RULES.md\n\n{{rules}}"
    "# 文件: SOUL.md\n\n{{soul}}"
  创建 Agent 时替换占位符为用户实际填写的内容并重新向量化

============================================================
踩坑记录
============================================================

【坑1】模板数据库路径
  模板数据库位于 RClaw-linux/lancedb_template/memory.lance/
  生产环境需确保该目录存在且有读权限
  容器内需挂载该目录

【坑2】向量维度一致性
  模板数据库的向量维度必须与当前向量服务一致
  更换 Embedding 模型后必须重新生成模板数据库

【坑3】权限
  LanceDB 是纯文件数据库，复制后属主继承当前用户
  在 Docker 容器内需确保有写权限

【坑4】删除旧占位记录
  模板数据库的 id 在不同环境下不同
  不能硬编码 id 来删除，需要通过 tags 匹配定位
  
【坑5】原本表么有主键，重新添加了主键id
  原本表么有主键，重新添加了主键id
============================================================
"""

import os
import time
import shutil
import lancedb
from models.qwen3_vl_embedding import Qwen3VLEmbedding
from utils.config import SCRIPT_DIR
from utils.logger import log_info, log_error, log_warning


# ============================================================
# 路径常量
# ============================================================

# 模板数据库路径（项目根目录下，由 initLanceDB.py 生成）
TEMPLATE_DB_PATH = os.path.join(SCRIPT_DIR, 'lancedb_template', 'memory.lance')


# ============================================================
# 公开 API
# ============================================================

def init_agent_from_template(
    agent_path: str,
    claude: str = '',
    memory: str = '',
    rules: str = '',
    soul: str = ''
) -> int:
    """
    基于模板数据库初始化 Agent 的向量库
    
    流程：
      1. 复制模板数据库到 Agent 目录（秒级完成）
      2. 更新 4 个配置文件的占位记录为实际内容（每条几秒）
    
    模板数据库包含：
      - 7 个空表
      - 所有内置工具的向量数据（tools 表）
      - 所有内置 Skills 的向量数据（skills 表）
      - 4 个配置文件的占位记录（memories 表）
    
    Args:
        agent_path: Agent 目录路径（如 groups/daguanjia/）
        claude: CLAUDE.md 内容（Agent 角色定义）
        memory: MEMORY.md 内容（长期记忆）
        rules: RULES.md 内容（行为规则）
        soul: SOUL.md 内容（个性特征）
    
    Returns:
        更新的占位记录数量（通常为 4）
    
    Raises:
        FileNotFoundError: 模板数据库不存在
    
    Example:
        >>> init_agent_from_template('/path/to/groups/daguanjia', '你是助手', '', '', '')
        4
    """
    target_db_path = os.path.join(agent_path, 'memory.lance')
    
    # ============================================================
    # 1. 检查模板数据库是否存在
    # ============================================================
    if not os.path.exists(TEMPLATE_DB_PATH):
        log_error(f'模板数据库不存在: {TEMPLATE_DB_PATH}')
        log_error('请先运行: python3 lancedb_template/initLanceDB.py')
        raise FileNotFoundError(f'Template database not found: {TEMPLATE_DB_PATH}')
    
    # ============================================================
    # 2. 复制模板数据库到 Agent 目录
    # ============================================================
    log_info(f'复制模板数据库: {TEMPLATE_DB_PATH} → {target_db_path}')
    shutil.copytree(TEMPLATE_DB_PATH, target_db_path)
    log_info('模板数据库复制完成（含 7 个空表 + 内置工具/Skills 向量）')
    
    # ============================================================
    # 3. 更新 4 个配置文件的占位记录
    # ============================================================
    # 模板中的占位记录：
    #   text = "# 文件: CLAUDE.md\n\n{{claude}}"
    #   text = "# 文件: MEMORY.md\n\n{{memory}}"
    #   text = "# 文件: RULES.md\n\n{{rules}}"
    #   text = "# 文件: SOUL.md\n\n{{soul}}"
    # 需要替换为用户实际填写的内容并重新向量化
    log_info('更新配置文件实际内容...')
    
    db = lancedb.connect(target_db_path)
    memories_table = db.open_table('memories')
    qwen = Qwen3VLEmbedding.get_instance()
    timestamp = int(time.time() * 1000)
    updated_count = 0
    
    # ------------------------------------------------------------
    # 定义 4 个配置文件：文件名、内容、标签、重要性
    # ------------------------------------------------------------
    config_files = [
        {
            'file_name': 'CLAUDE.md',
            'content': claude or '',
            'tags': ['role', 'personality', 'agent_config', 'preloaded'],
            'importance': 'high'
        },
        {
            'file_name': 'MEMORY.md',
            'content': memory or '',
            'tags': ['memory', 'facts', 'agent_config', 'preloaded'],
            'importance': 'high'
        },
        {
            'file_name': 'RULES.md',
            'content': rules or '',
            'tags': ['rules', 'constraints', 'agent_config', 'preloaded'],
            'importance': 'high'
        },
        {
            'file_name': 'SOUL.md',
            'content': soul or '',
            'tags': ['soul', 'character', 'agent_config', 'preloaded'],
            'importance': 'high'
        },
    ]
    
    for file in config_files:
        # 构建完整内容（与模板中的格式严格一致）
        full_content = f"# 文件: {file['file_name']}\n\n{file['content']}"

        # 生成固定 id
        record_id = f'config-{file["file_name"].split(".")[0].lower()}'

        # 向量化新内容
        vector = qwen.embed(
          contents=[{'type': 'text', 'value': full_content}],
          instruction='For semantic storage and retrieval of Agent identity, long-term memory, rules, and soul'
        )

        if vector:
            memories_table.merge_insert('id') \
                .when_matched_update_all() \
                .when_not_matched_insert_all() \
                .execute([{
                    'id': record_id,
                    'text': full_content,
                    'vector': vector,
                    'importance': file['importance'],
                    'tags': file['tags'],
                    'timestamp': timestamp
                }])  
      
            updated_count += 1
            log_info(f'  已更新: {file["file_name"]}')
        else:
            log_warning(f'  {file["file_name"]} 向量化失败，跳过')
    
    log_info(f'配置文件更新完成，共更新 {updated_count} 条记录')
    return updated_count
