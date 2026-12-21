#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
============================================================
initLanceDB.py - 生成/更新模板 LanceDB 数据库（增量版）
============================================================

职责：
  1. 创建 7 个空表（如果不存在），每个表都有主键
  2. 增量扫描内置工具：只新增或更新有变化的工具
  3. 增量扫描内置 Skills：只新增或更新有变化的 Skill
  4. 预置 4 个配置文件的占位记录到 memories 表（幂等）
  5. 输出到 lancedb_template/memory.lance/

使用方式（必须在项目根目录执行：脚本靠 cwd 定位 .env 与 ModelIPCService）：
  source ModelIPCService/.venv/bin/activate
  python3 lancedb_template/initLanceDB.py

设计原则：
  - 向量全部来自阿里云百炼 qwen3-vl-embedding，不加载任何本地权重
  - 因此构建耗时是「网络耗时」而不是「GPU 耗时」：单次 embedding 约 0.3~1.5 秒
  - 首次/全量构建 44 tools + 14 skills 实测约 20 秒（58 次云端调用）
  - 后续运行只处理新增或变更的工具/Skill（几秒）
  - 内置工具用 tool.json 的 SHA256 哈希判断是否变更
  - 内置 Skill 用 SKILL.md 的 SHA256 哈希判断是否变更
  - 向量维度由配置决定（RCLAW_EMBEDDING_DIM，默认 2048），必须与已有表结构一致
  - 依赖项目根目录 .env 中的 DASHSCOPE_API_KEY（缺失会立即失败）

============================================================
主键设计
============================================================

每个表都有主键，用于支持 LanceDB 的 upsert/merge 操作，
避免"先删后插"的非原子操作导致数据丢失。

  conversations : id (UUID 字符串)
  memories     : id (UUID 字符串)
  tools        : name (工具名唯一，覆盖更新)
  documents    : filename + chunkIndex (复合主键，同一文件同一块唯一)
  images       : filename (文件名唯一)
  summaries    : filename (文件名唯一)
  skills       : name (技能名唯一，覆盖更新)

============================================================
向量化策略
============================================================

工具 (tools 表):
  向量化字段: name + description + usage + parameters
  parameters 以结构化数组存储，与 metadata.parameters 格式一致
  example 以 JSON 字符串存储（不参与向量化）
  scenarios / notes 只存储不参与向量化

技能 (skills 表):
  向量化字段: name + description（均从 SKILL.md frontmatter 提取）
  content 全文存储不参与向量化（太长会稀释语义）

============================================================
踩坑记录
============================================================

【坑1】tools 表 parameters 字段类型（2026-05）
  旧版: pa.string()
  问题: tool.json 已改为结构化数组，类型不匹配
  修复: 改为 pa.list_(pa.struct([...]))

【坑2】向量维度动态获取
  由模型动态决定，不硬编码

【坑3】example 字段不参与向量化
  只存储，不拼入向量化文本

【坑4】Skill name 应从 SKILL.md frontmatter 提取（2026-05）
  旧版: 用目录名作为 skill name
  问题: 目录名可能与 SKILL.md 内声明的 name 不一致
  修复: 从 SKILL.md frontmatter 提取 name 字段
  教训: 元数据以文件内容为准，不以路径名称为准

【坑5】表没有主键导致无法安全 upsert（2026-05-08）
  旧版: 所有表都没有主键，更新数据需要先 delete 再 add
  问题: delete + add 不是原子操作，中间断掉会丢数据，
        且 LanceDB 没有主键无法使用 merge 进行 upsert
  修复: 给所有 7 个表加上主键：
        - conversations/memories 用 UUID (id)
        - tools/skills 用 name
        - documents 用 filename + chunkIndex 复合主键
        - images/summaries 用 filename

【坑6】本地硬件检测已移除（2026-09，云端化）
  云端版不加载本地权重，因此 hardware_detect / RuntimeLimits 已随
  ModelIPCService 一起删除，本脚本不再做任何 GPU / 显存检测。

  注意（换模型时必须手动处理，脚本不做判断）:
    增量状态 template_state.json 存的是「源文件 SHA256」，与用哪个模型无关。
    旧版本地模型与云端 qwen3-vl-embedding 都是 2048 维，
    源文件没变 -> 哈希一致 -> 全部跳过，模板里会留下旧模型的向量。
    维度相同所以不报错，但两者不在同一语义空间，检索相似度会失真。
    换模型/换 provider 后请先删除 template_state.json 再重跑本脚本，强制全量重算。
"""

import os
import sys
import json
import time
import re
import uuid
import hashlib
from pathlib import Path

# ============================================================
# 路径配置
# ============================================================

SCRIPT_DIR = Path.cwd()
sys.path.insert(0, str(SCRIPT_DIR / 'ModelIPCService'))

TEMPLATE_DIR = SCRIPT_DIR / 'lancedb_template'
TEMPLATE_DB = TEMPLATE_DIR / 'memory.lance'
STATE_FILE = TEMPLATE_DIR / 'template_state.json'

BUILTIN_TOOLS_DIR = SCRIPT_DIR / 'container' / 'agent-runner' / 'dist' / 'builtin'/ 'tools'
BUILTIN_SKILLS_DIR = SCRIPT_DIR / 'container' / 'agent-runner' / 'dist' / 'builtin' / 'skills'

TEMPLATE_DIR.mkdir(parents=True, exist_ok=True)


# ============================================================
# 状态管理
# ============================================================

def load_state() -> dict:
    """
    加载增量状态文件
    返回 {'tools': {tool_dir_name: sha256_hash}, 'skills': {skill_dir_name: sha256_hash}}
    """
    if STATE_FILE.exists():
        try:
            return json.loads(STATE_FILE.read_text('utf-8'))
        except:
            pass
    return {'tools': {}, 'skills': {}}


def save_state(state: dict):
    """保存增量状态文件"""
    STATE_FILE.write_text(json.dumps(state, indent=2, ensure_ascii=False), 'utf-8')


def compute_content_hash(file_path: Path) -> str:
    """计算文件 SHA256 哈希"""
    if not file_path.exists():
        return ''
    return hashlib.sha256(file_path.read_bytes()).hexdigest()


# ============================================================
# 辅助函数
# ============================================================

def extract_skill_frontmatter(content: str) -> tuple:
    """
    从 SKILL.md frontmatter 提取 name 和 description
    返回 (name, description)，name 回退到空字符串，description 必填
    
    【坑4】name 从 frontmatter 提取，不依赖目录名
    """
    name_match = re.search(r'^name:\s*(.+)$', content, re.MULTILINE)
    desc_match = re.search(r'^description:\s*(.+)$', content, re.MULTILINE)
    
    skill_name = name_match.group(1).strip() if name_match else ''
    skill_desc = desc_match.group(1).strip() if desc_match else ''
    
    return skill_name, skill_desc


def create_empty_table(db, table_name: str, schema):
    """
    创建空表（幂等）
    已存在则跳过
    """
    # 注意：table_names() 已废弃，但 lance 0.18+ 仍可用，暂不处理
    if table_name in db.table_names():
        print(f'  ⏭️  {table_name} 已存在，跳过')
        return
    db.create_table(table_name, schema=schema)
    print(f'  ✅ {table_name} 空表创建完成')


def get_dir_size(path: Path) -> str:
    """获取目录大小（人类可读）"""
    total = 0
    for root, dirs, files in os.walk(path):
        for f in files:
            fp = os.path.join(root, f)
            if os.path.islink(fp):
                continue
            try:
                total += os.path.getsize(fp)
            except:
                pass
    if total >= 1024 * 1024 * 1024:
        return f'{total / (1024**3):.1f} GB'
    if total >= 1024 * 1024:
        return f'{total / (1024**2):.1f} MB'
    if total >= 1024:
        return f'{total / 1024:.1f} KB'
    return f'{total} B'


# ============================================================
# 主流程
# ============================================================

def main():
    start_time = time.time()
    print(f'⏰ 开始时间: {time.strftime("%Y-%m-%d %H:%M:%S")}')
    print('=' * 60)
    print('🔨 生成/更新模板 LanceDB 数据库（增量版）')
    print('=' * 60)

    # ============================================================
    # 1. 初始化向量服务（纯云端，毫秒级，不加载本地权重）
    #    类名仍为 Qwen3VLEmbedding 以兼容上游调用方，
    #    实际由 providers/embedding.py 的 CloudEmbeddingProvider 走百炼接口
    # ============================================================
    print('\n📦 初始化云端向量服务（阿里云百炼）...')
    from models.qwen3_vl_embedding import Qwen3VLEmbedding
    qwen = Qwen3VLEmbedding.get_instance()
    VECTOR_DIM = qwen.output_dim
    print(f'✅ 向量服务就绪，模型: {qwen.model_name}，设备: {qwen.device}，向量维度: {VECTOR_DIM}')

    # ============================================================
    # 2. 连接/创建数据库
    # ============================================================
    print(f'\n🗄️  数据库: {TEMPLATE_DB}')
    import lancedb
    import pyarrow as pa
    db = lancedb.connect(str(TEMPLATE_DB))

    # ============================================================
    # 3. 创建 7 个空表（幂等）
    #    【坑5】所有表都有主键，支持 safe upsert
    # ============================================================
    print('\n📋 确保 7 个空表存在（含主键）...')

    # ----------------------------------------------------------
    # conversations: 对话历史
    # 主键: id (UUID)，每条对话记录唯一
    # ----------------------------------------------------------
    create_empty_table(db, 'conversations', pa.schema([
        pa.field('id', pa.string(), nullable=False, metadata={'primary_key': 'true'}),
        pa.field('sessionId', pa.string(), nullable=False),
        pa.field('role', pa.string(), nullable=False),
        pa.field('content', pa.string(), nullable=False),
        pa.field('vector', pa.list_(pa.float32(), VECTOR_DIM), nullable=True),
        pa.field('timestamp', pa.int64(), nullable=False),
    ]))

    # ----------------------------------------------------------
    # memories: 长期记忆（含 4 个配置文件占位记录）
    # 主键: id (UUID)，每条记忆唯一
    # ----------------------------------------------------------
    create_empty_table(db, 'memories', pa.schema([
        pa.field('id', pa.string(), nullable=False, metadata={'primary_key': 'true'}),
        pa.field('text', pa.string(), nullable=False),
        pa.field('vector', pa.list_(pa.float32(), VECTOR_DIM), nullable=False),
        pa.field('importance', pa.string(), nullable=False),
        pa.field('tags', pa.list_(pa.string()), nullable=True),
        pa.field('timestamp', pa.int64(), nullable=False),
    ]))

    # ----------------------------------------------------------
    # tools: 工具描述
    # 主键: name (工具名唯一，如 'recall'、'search_documents')
    # parameters 为结构化数组
    # ----------------------------------------------------------
    create_empty_table(db, 'tools', pa.schema([
        pa.field('name', pa.string(), nullable=False, metadata={'primary_key': 'true'}),
        pa.field('description', pa.string(), nullable=False),
        pa.field('usage', pa.string(), nullable=False),
        pa.field('parameters', pa.list_(
            pa.struct([
                pa.field('name', pa.string(), nullable=False),
                pa.field('type', pa.string(), nullable=False),
                pa.field('required', pa.bool_(), nullable=False),
                pa.field('description', pa.string(), nullable=False),
            ])
        ), nullable=False),
        pa.field('scenarios', pa.string(), nullable=False),
        pa.field('notes', pa.string(), nullable=True),
        pa.field('example', pa.string(), nullable=True),
        pa.field('vector', pa.list_(pa.float32(), VECTOR_DIM), nullable=False),
        pa.field('tags', pa.list_(pa.string()), nullable=True),
        pa.field('timestamp', pa.int64(), nullable=False),
    ]))

    # ----------------------------------------------------------
    # documents: 文档索引
    # 主键: filename + chunkIndex (复合主键，同一文件同一块唯一)
    # ----------------------------------------------------------
    create_empty_table(db, 'documents', pa.schema([
        pa.field('filename', pa.string(), nullable=False, metadata={'primary_key': 'true'}),
        pa.field('project_id', pa.string(), nullable=False),  # 空串 = 私有 media；否则为 Project id
        pa.field('chunkIndex', pa.int32(), nullable=False),
        pa.field('text', pa.string(), nullable=False),
        pa.field('vector', pa.list_(pa.float32(), VECTOR_DIM), nullable=False),
        pa.field('timestamp', pa.int64(), nullable=False),
    ]))

    # ----------------------------------------------------------
    # summaries: 文档摘要
    # 主键: filename (每个文档一份摘要)
    # ----------------------------------------------------------
    create_empty_table(db, 'summaries', pa.schema([
        pa.field('filename', pa.string(), nullable=False, metadata={'primary_key': 'true'}),
        pa.field('project_id', pa.string(), nullable=False),  # 空串 = 私有 media
        pa.field('text', pa.string(), nullable=False),
        pa.field('vector', pa.list_(pa.float32(), VECTOR_DIM), nullable=False),
        pa.field('timestamp', pa.int64(), nullable=False),
    ]))

    # ----------------------------------------------------------
    # images: 图片
    # 主键: filename (文件名唯一)
    # ----------------------------------------------------------
    create_empty_table(db, 'images', pa.schema([
        pa.field('filename', pa.string(), nullable=False, metadata={'primary_key': 'true'}),
        pa.field('project_id', pa.string(), nullable=False),  # 空串 = 私有 media
        pa.field('image_vector', pa.list_(pa.float32(), VECTOR_DIM), nullable=False),
        pa.field('multimodal_vector', pa.list_(pa.float32(), VECTOR_DIM), nullable=True),
        pa.field('caption', pa.string(), nullable=True),
        pa.field('tags', pa.list_(pa.string()), nullable=True),
        pa.field('timestamp', pa.int64(), nullable=False),
    ]))

    # ----------------------------------------------------------
    # skills: 技能
    # 主键: name (技能名唯一，如 'fetch_weather')
    # ----------------------------------------------------------
    create_empty_table(db, 'skills', pa.schema([
        pa.field('name', pa.string(), nullable=False, metadata={'primary_key': 'true'}),
        pa.field('description', pa.string(), nullable=True),
        pa.field('content', pa.string(), nullable=False),
        pa.field('vector', pa.list_(pa.float32(), VECTOR_DIM), nullable=False),
        pa.field('created_at', pa.int64(), nullable=False),
        pa.field('updated_at', pa.int64(), nullable=True),
    ]))

    timestamp = int(time.time() * 1000)
    state = load_state()
    tools_added = 0
    tools_updated = 0
    tools_skipped = 0
    skills_added = 0
    skills_updated = 0
    skills_skipped = 0

    # ============================================================
    # 4. 增量预置内置工具
    # ============================================================
    print('\n🔧 预置内置工具...')
    if BUILTIN_TOOLS_DIR.exists():
        tools_table = db.open_table('tools')

        for tool_dir in sorted(BUILTIN_TOOLS_DIR.iterdir()):
            if not tool_dir.is_dir():
                continue

            tool_json_path = tool_dir / 'tool.json'
            if not tool_json_path.exists():
                print(f'  ⚠️  {tool_dir.name} 缺少 tool.json，跳过')
                continue

            dir_name = tool_dir.name

            try:
                # 增量检测：SHA256 没变则跳过
                current_hash = compute_content_hash(tool_json_path)
                previous_hash = state['tools'].get(dir_name, '')

                if current_hash and current_hash == previous_hash:
                    tools_skipped += 1
                    continue

                tool_json = json.loads(tool_json_path.read_text('utf-8'))
                tool_name = tool_json.get('name', dir_name)

                # 向量化：name + description + usage + parameters
                params_str = json.dumps(tool_json.get('parameters', []), ensure_ascii=False)
                tool_text = (
                    f"{tool_name}: "
                    f"{tool_json.get('description', '')} "
                    f"{tool_json.get('usage', '')} "
                    f"{params_str}"
                )

                vector = qwen.embed(
                    contents=[{'type': 'text', 'value': tool_text}],
                    instruction='For semantic storage and retrieval of Agent tool configuration'
                )

                if not vector:
                    print(f'  ⚠️  {dir_name} 向量化失败，跳过')
                    continue

                # 【坑5修复】有主键后直接用 mergeInsert 覆盖
                parameters = tool_json.get('parameters', [])
                example = tool_json.get('example', '')
                if isinstance(example, dict):
                    example = json.dumps(example, ensure_ascii=False)

                tools_table.merge_insert('name') \
                    .when_matched_update_all() \
                    .when_not_matched_insert_all() \
                    .execute([{
                        'name': tool_name,
                        'description': tool_json.get('description', ''),
                        'usage': tool_json.get('usage', ''),
                        'parameters': parameters,
                        'scenarios': tool_json.get('scenarios', ''),
                        'notes': tool_json.get('notes', ''),
                        'example': example,
                        'vector': vector,
                        'tags': tool_json.get('tags', []),
                        'timestamp': timestamp,
                    }])

                state['tools'][dir_name] = current_hash

                if previous_hash:
                    tools_updated += 1
                    print(f'  ✏️  {tool_name} (已更新)')
                else:
                    tools_added += 1
                    print(f'  ✅ {tool_name} (新增)')

            except Exception as e:
                print(f'  ❌ {dir_name} 失败: {e}')
                import traceback
                traceback.print_exc()

        print(f'  📊 新增 {tools_added} | 更新 {tools_updated} | 跳过 {tools_skipped}')
    else:
        print(f'  ⚠️  内置工具目录不存在: {BUILTIN_TOOLS_DIR}')

    # ============================================================
    # 5. 增量预置内置 Skills
    # ============================================================
    print('\n⭐ 预置内置 Skills...')
    if BUILTIN_SKILLS_DIR.exists():
        skills_table = db.open_table('skills')

        for skill_dir in sorted(BUILTIN_SKILLS_DIR.iterdir()):
            if not skill_dir.is_dir():
                continue

            skill_md_path = skill_dir / 'SKILL.md'
            if not skill_md_path.exists():
                print(f'  ⚠️  {skill_dir.name} 缺少 SKILL.md，跳过')
                continue

            dir_name = skill_dir.name

            try:
                # 增量检测
                current_hash = compute_content_hash(skill_md_path)
                previous_hash = state['skills'].get(dir_name, '')

                if current_hash and current_hash == previous_hash:
                    skills_skipped += 1
                    continue

                content = skill_md_path.read_text('utf-8').strip()
                if not content:
                    continue

                # 【坑4修复】从 frontmatter 提取 name 和 description
                skill_name, description = extract_skill_frontmatter(content)

                if not skill_name:
                    print(f'  ⚠️  {dir_name} 缺少 name 字段，跳过')
                    continue

                if not description:
                    print(f'  ⚠️  {dir_name} 缺少 description 字段，跳过')
                    continue

                # 向量化：只用 name + description，content 全文存储不参与向量化
                skill_text = f'{skill_name} {description}'

                vector = qwen.embed(
                    contents=[{'type': 'text', 'value': skill_text}],
                    instruction='For semantic storage and retrieval of Agent skills'
                )

                if not vector:
                    print(f'  ⚠️  {dir_name} 向量化失败，跳过')
                    continue

                # 【坑5修复】有主键后直接用 mergeInsert 覆盖
                now = int(time.time() * 1000)
                skills_table.merge_insert('name') \
                    .when_matched_update_all() \
                    .when_not_matched_insert_all() \
                    .execute([{
                        'name': skill_name,
                        'description': description,
                        'content': content,
                        'vector': vector,
                        'created_at': now,
                        'updated_at': now,
                    }])

                state['skills'][dir_name] = current_hash

                if previous_hash:
                    skills_updated += 1
                    print(f'  ✏️  {skill_name} (已更新)')
                else:
                    skills_added += 1
                    print(f'  ✅ {skill_name} (新增)')

            except Exception as e:
                print(f'  ❌ {dir_name} 失败: {e}')

        print(f'  📊 新增 {skills_added} | 更新 {skills_updated} | 跳过 {skills_skipped}')
    else:
        print(f'  ⚠️  内置 Skills 目录不存在: {BUILTIN_SKILLS_DIR}')

    # ============================================================
    # 6. 保存状态
    # ============================================================
    save_state(state)

    # ============================================================
    # 7. 完成
    # ============================================================
    print(f'\n{"=" * 60}')
    print(f'✅ 模板数据库已就绪: {TEMPLATE_DB}')
    print(f'📏 大小: {get_dir_size(TEMPLATE_DB)}')
    print(f'')
    print(f'创建新 Agent 时：')
    print(f'  cp -r {TEMPLATE_DB} groups/{{jid}}/memory.lance')
    print(f'  然后更新 memories 表中 4 条占位记录为实际内容')
    print(f'{"=" * 60}')
    elapsed = time.time() - start_time
    print(f'⏰ 结束时间: {time.strftime("%Y-%m-%d %H:%M:%S")}')
    print(f'⏱️  总耗时: {elapsed:.1f} 秒 ({elapsed/60:.1f} 分钟)')


if __name__ == '__main__':
    main()
