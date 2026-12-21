# -*- coding: utf-8 -*-
"""
IPC 请求处理器
处理 embed、vision、create_agent、health 四种请求类型

设计原则：
    - 每个 handler 职责单一，只处理一种请求类型
    - 统一返回格式，方便 IPC worker 写入响应文件
    - 所有异常都在内部捕获，返回 error 字段，不抛出

============================================================
create_agent 处理器的变更说明
============================================================

【旧版】需要传入 vector_dim 参数
  - 先从 Qwen3VLEmbedding 获取输出维度
  - 传给 create_new_agent(data, caller_jid, vector_dim)
  - create_new_agent 内部用该维度建空表

【新版（模板数据库方案）】
  - create_new_agent 内部直接用模板数据库
  - 模板数据库已包含正确维度的向量
  - 不再需要 vector_dim 参数
  - create_new_agent 签名简化为 (data, caller_jid)

============================================================
运行时限制（云端固定值）
============================================================

纯云端版没有任何硬件限制（不在本地推理），所有限制都来自百炼服务端，
因此不再有「按显存动态计算」的逻辑，改为配置常量：

    - max_images:       单次请求最大图片数量（默认 10，RCLAW_CLOUD_MAX_IMAGES）
    - image_max_px:     图片最大边长（默认 2048，RCLAW_CLOUD_IMAGE_MAX_PX）
    - max_text_tokens:  embed 文本最大 token 数（默认 8000，RCLAW_CLOUD_MAX_TEXT_TOKENS）
    - vision 输出：      不主动截断（不传 max_tokens）

超限处理策略：
    - 图片数量超限：整体拒绝，返回错误提示
    - 图片分辨率超限：自动等比例缩放，静默处理
    - 文本 token 超限（embed）：自动截断，添加标记
    - 文本 token（vision）：不限制，因为脱敏场景需要处理长文本

============================================================
embed 与 vision 的限制差异
============================================================

| 处理器 | 图片数量 | 图片分辨率 | 文本输入 | 输出 |
|--------|---------|-----------|---------|------|
| embed  | 限制    | 缩放      | 截断    | 无   |
| vision | 限制    | 缩放      | 不限制  | 不限制 |

vision 不限制文本输入/输出的原因：
    - 脱敏场景：用户可能传入几万字的文档需要脱敏
    - 图片描述：输入 prompt 很短，但输出可能很长
"""

import time
import base64
from io import BytesIO
from PIL import Image
from utils.config import (
    MAX_IMAGE_SIZE_MB,
    IMAGE_JPEG_QUALITY,
    IMAGE_JPEG_MIN_QUALITY,
)
from utils.logger import log_info, log_error
from models.qwen3_vl_embedding import Qwen3VLEmbedding
from models.qwen3_5_instruct import Qwen35InstructModel
from agent.creator import create_new_agent


# ============================================================
# 辅助函数
# ============================================================

def estimate_tokens(text: str) -> int:
    """
    估算文本的 token 数量
    
    不同语言的 token 估算规则：
        - 中文字符：约 1.5 字符/token（因为中文词汇信息密度高）
        - 英文/数字/符号：约 4 字符/token（英文单词平均长度）
    
    Args:
        text: 输入文本
    
    Returns:
        估算的 token 数量
    """
    if not text:
        return 0
    
    # 统计中文字符（Unicode 范围：4E00-9FFF）
    chinese_chars = sum(1 for c in text if '\u4e00' <= c <= '\u9fff')
    # 其他字符（英文、数字、标点等）
    other_chars = len(text) - chinese_chars
    
    # 中文 1.5 字符/token，英文 4 字符/token
    return int(chinese_chars / 1.5 + other_chars / 4)


def truncate_text_by_tokens(text: str, max_tokens: int) -> str:
    """
    按 token 估算值截断文本（仅用于 embed 处理器）
    
    截断策略：
        1. 如果估算 token 数未超限，直接返回原文本
        2. 如果超限，按比例截断字符数
        3. 在截断点附近调整，确保不截断到半个字符
        4. 添加 "...(已截断)" 标记
    
    Args:
        text: 输入文本
        max_tokens: 最大 token 数
    
    Returns:
        截断后的文本
    """
    if not text:
        return text
    
    # 估算当前 token 数
    estimated = estimate_tokens(text)
    if estimated <= max_tokens:
        return text
    
    # 按比例计算目标字符长度
    ratio = max_tokens / estimated
    target_len = int(len(text) * ratio)
    
    # 调整截断位置，避免截断到半个字符
    # 优先在空格或换行处截断，其次是中文字符边界
    while target_len > 0 and target_len < len(text):
        # 如果是中文字符，直接截断（中文单字完整）
        if '\u4e00' <= text[target_len] <= '\u9fff':
            break
        # 如果是英文/数字，尝试在空格或换行处截断
        if text[target_len].isascii():
            if text[target_len] == ' ' or text[target_len] == '\n':
                break
        target_len -= 1
    
    return text[:target_len] + "...(已截断)"


def compress_image_to_limit(
    img: Image.Image,
    max_size_px: int,
    max_bytes: int,
    initial_quality: int = IMAGE_JPEG_QUALITY,
    min_quality: int = IMAGE_JPEG_MIN_QUALITY
):
    """
    把图片压到「最长边不超过 max_size_px」且「字节数不超过 max_bytes」

    为什么要压缩而不是直接拒绝：
        百炼对单张图片有 10MB 的硬限制，但一张 12MB 的原图缩到 2048px
        再转 JPEG，通常只剩 1MB 左右。先判大小再缩放等于白白拒绝一张
        本来完全可用的图，用户体验很差。

    压缩策略（逐档递进，任何一档达标就停）：
        1. 最长边超过 max_size_px → 等比缩小（只缩不放）
        2. 仍超 max_bytes → 逐档下调 JPEG 质量（initial → min，每档 -10）
        3. 质量降到 min 仍超 → 尺寸按 0.8 倍继续缩，直到达标

    Args:
        img: PIL Image
        max_size_px: 最长边上限（像素）
        max_bytes: 字节数上限
        initial_quality: 初始 JPEG 质量
        min_quality: 最低 JPEG 质量

    Returns:
        (jpeg_bytes, quality, size, scale_reason)
        压缩后的 JPEG 字节、最终质量、最终尺寸、说明文本

    Raises:
        ValueError: 压到极限仍超限（极少见，例如巨幅高噪点图）
    """
    work = img.convert('RGB')
    original_size = work.size

    # 第 1 步：分辨率缩放
    if max_size_px and max(work.size) > max_size_px:
        work.thumbnail((max_size_px, max_size_px))

    quality = initial_quality

    def encode(image, q):
        buf = BytesIO()
        image.save(buf, format='JPEG', quality=q)
        return buf.getvalue()

    data = encode(work, quality)

    # 第 2 步：逐档降质量
    while len(data) > max_bytes and quality > min_quality:
        quality = max(min_quality, quality - 10)
        data = encode(work, quality)

    # 第 3 步：质量见底仍超 → 继续缩尺寸
    #   下限取 max_size_px 的 1/4（且不低于 128px），
    #   避免为了塞进限制把图片无声压成没法看的缩略图
    floor_px = max(128, int((max_size_px or 2048) * 0.25))
    while len(data) > max_bytes and max(work.size) > floor_px:
        new_w = max(floor_px, int(work.width * 0.8))
        new_h = max(floor_px, int(work.height * 0.8))
        if (new_w, new_h) == work.size:
            break
        work = work.resize((new_w, new_h), Image.LANCZOS)
        data = encode(work, quality)

    if len(data) > max_bytes:
        raise ValueError(
            f'图片压缩到 {work.size} / JPEG q{quality} 后仍有 '
            f'{len(data) / 1024 / 1024:.1f}MB，超过上限 {max_bytes / 1024 / 1024:.0f}MB'
        )

    reason = ''
    if work.size != original_size or quality != initial_quality:
        reason = f'{original_size} → {work.size}，JPEG q{quality}'

    return data, quality, work.size, reason


# ============================================================
# 1. embed 处理器：统一多模态向量化
# ============================================================

def handle_embed(req: dict) -> dict:
    """
    统一的多模态向量化接口
    
    功能：
        将文本、图片或图文混合内容转换为语义向量
    
    请求格式：
        {
            "id": "embed-xxx",           # 请求唯一标识
            "type": "embed",             # 固定为 "embed"
            "contents": [                # 内容列表，支持多模态混合
                {"type": "text", "value": "文本内容"},
                {"type": "image", "value": "base64编码的图片"}
            ],
            "instruction": "用于图文匹配检索"  # 可选，用于定制向量
        }
    
    响应格式：
        {
            "id": "embed-xxx",
            "type": "embed",
            "vector": [0.12, -0.34, ...],  # 向量数组
            "dimension": 2048,             # 向量维度
            "elapsed_ms": 315,             # 处理耗时（毫秒）
            "error": null                  # 错误信息（成功时为 null）
        }
    
    处理流程：
        1. 参数校验
        2. 图片数量校验（超限则拒绝）
        3. 文本 token 截断（超限则截断）
        4. 图片解码、校验、缩放
        5. 调用 embedding 模型向量化
        6. 返回结果
    
    超限处理：
        - 图片数量 > provider.max_image_count：返回错误，不处理
        - 文本 token > provider.max_text_tokens：截断并添加标记
        - 图片文件 > MAX_IMAGE_SIZE_MB：返回错误
        - 图片分辨率 > provider.image_max_px：静默缩放
    """
    req_id = req['id']
    contents = req.get('contents', [])
    instruction = req.get('instruction')
    
    start_time = time.time()
    
    try:
        # ============================================================
        # 1. 参数校验
        # ============================================================
        if not contents:
            raise ValueError('contents is required and cannot be empty')
        
        # 获取 provider 实例（云端只建立 HTTP 配置，毫秒级）
        qwen = Qwen3VLEmbedding.get_instance()
        max_images = qwen.max_image_count
        image_max_px = qwen.image_max_px
        
        # ============================================================
        # 2. 图片数量校验（百炼服务端限制）
        # ============================================================
        image_count = sum(1 for item in contents if item.get('type') == 'image')
        if image_count > max_images:
            raise ValueError(
                f'Too many images: got {image_count}, max {max_images}. '
                f'Please reduce the number of images and try again.'
            )
        
        # ============================================================
        # 3. 文本 token 截断（云端上限，来自百炼模型能力）
        # ============================================================
        # 收集所有文本内容
        total_text = ''
        for item in contents:
            if item.get('type') == 'text':
                total_text += item.get('value', '')
        
        # 估算 token 数，超限则截断
        max_text_tokens = qwen.max_text_tokens
        
        if estimate_tokens(total_text) > max_text_tokens:
            log_info(f'[embed] 文本超限，正在截断...')
            for item in contents:
                if item.get('type') == 'text':
                    old_value = item.get('value', '')
                    if old_value:
                        item['value'] = truncate_text_by_tokens(old_value, max_text_tokens)
        
        # ============================================================
        # 4. 图片解码、校验和缩放
        # ============================================================
        for item in contents:
            if item.get('type') == 'image':
                # 4.1 去除 data URL 前缀
                image_b64 = item.get('value', '')
                if image_b64.startswith('data:'):
                    image_b64 = image_b64.split(',', 1)[1]
                
                # 4.2 解码 base64
                image_bytes = base64.b64decode(image_b64)
                
                # 4.3 打开图片
                try:
                    img = Image.open(BytesIO(image_bytes)).convert('RGB')
                except Exception as e:
                    raise ValueError(f'Image decode failed: {e}')
                
                # 4.4 缩放 + 压缩到上限内（超限不直接拒绝，先压）
                data, quality, size, reason = compress_image_to_limit(
                    img, image_max_px, MAX_IMAGE_SIZE_MB * 1024 * 1024
                )
                if reason:
                    log_info(f'[embed] 图片已压缩: {reason}，{len(data) / 1024:.0f}KB')
                
                # 4.5 重新编码为 base64
                item['value'] = base64.b64encode(data).decode('utf-8')
        
        # ============================================================
        # 5. 调用 embedding 向量化（instruction 由 provider 自行映射）
        # ============================================================
        vector = qwen.embed(contents=contents, instruction=instruction)
        
        elapsed_ms = int((time.time() - start_time) * 1000)
        log_info(f'[embed] 向量化完成, 维度: {qwen.output_dim}, 耗时: {elapsed_ms}ms')
        
        return {
            'id': req_id,
            'type': 'embed',
            'vector': vector,
            'dimension': qwen.output_dim,
            'elapsed_ms': elapsed_ms,
            'error': None
        }
        
    except Exception as e:
        log_error(f'embed 处理失败: {type(e).__name__}: {e}')
        return {
            'id': req_id,
            'type': 'embed',
            'vector': None,
            'dimension': 0,
            'elapsed_ms': int((time.time() - start_time) * 1000),
            'error': str(e)
        }


# ============================================================
# 2. vision 处理器：统一多模态视觉理解
# ============================================================

def handle_vision(req: dict) -> dict:
    """
    统一的多模态视觉理解接口
    
    功能：
        让 LLM 理解图片内容，支持文字提取、图片描述、视觉问答等
    
    请求格式：
        {
            "id": "vision-xxx",           # 请求唯一标识
            "type": "vision",             # 固定为 "vision"
            "images": ["base64...", "base64..."],  # 图片列表
            "prompt": "对比这两张图片的差异",       # 用户指令
            "system_instruction": "你是合同审核大师"  # 可选，系统指令
        }
    
    响应格式：
        {
            "id": "vision-xxx",
            "type": "vision",
            "text": "分析结果...",         # 模型生成的文本
            "elapsed_ms": 1234,           # 处理耗时（毫秒）
            "error": null                 # 错误信息（成功时为 null）
        }
    
    处理流程：
        1. 参数校验
        2. 图片数量校验（超限则拒绝）
        3. 图片解码、校验、缩放
        4. 调用 vision 模型理解图片
        5. 返回结果
    
    超限处理：
        - 图片数量 > provider.max_image_count：返回错误，不处理
        - 图片文件 > MAX_IMAGE_SIZE_MB：返回错误
        - 图片分辨率 > provider.image_max_px：静默缩放
    
    重要说明：
        - 文本输入不限制 token 数（脱敏场景需要处理长文本）
        - 输出不限制 token 数（脱敏结果可能很长）
        - 不向百炼传 max_tokens，由服务端使用模型默认上限
    """
    req_id = req['id']
    images_b64 = req.get('images', [])
    prompt = req.get('prompt')
    system_instruction = req.get('system_instruction')
    
    # ============================================================
    # 1. 参数校验
    # ============================================================
    if not prompt:
        return {
            'id': req_id,
            'type': 'vision',
            'text': '',
            'elapsed_ms': 0,
            'error': 'prompt is required'
        }
    
    # ============================================================
    # 2. 图片数量校验（百炼服务端限制）
    # ============================================================
    model = Qwen35InstructModel.get_instance()
    max_images = model.max_image_count
    image_max_px = model.image_max_px
    
    if len(images_b64) > max_images:
        return {
            'id': req_id,
            'type': 'vision',
            'text': '',
            'elapsed_ms': 0,
            'error': f'Too many images: got {len(images_b64)}, max {max_images}. Please reduce the number of images and try again.'
        }
    
    start_time = time.time()
    
    try:
        # ============================================================
        # 3. 解码、校验和缩放所有图片
        # ============================================================
        pil_images = []
        for idx, img_b64 in enumerate(images_b64):
            # 3.1 去除 data URL 前缀
            if img_b64.startswith('data:'):
                img_b64 = img_b64.split(',', 1)[1]
            
            # 3.2 解码 base64
            image_bytes = base64.b64decode(img_b64)
            
            # 3.3 打开图片
            try:
                img = Image.open(BytesIO(image_bytes)).convert('RGB')
            except Exception as e:
                raise ValueError(f'Image {idx} decode failed: {e}')
            
            # 3.4 缩放 + 压缩到上限内（超限不直接拒绝，先压）
            data, quality, size, reason = compress_image_to_limit(
                img, image_max_px, MAX_IMAGE_SIZE_MB * 1024 * 1024
            )
            if reason:
                log_info(f'[vision] 图片 {idx} 已压缩: {reason}，{len(data) / 1024:.0f}KB')
            
            # 3.5 从压缩后的字节还原为 PIL Image（保证发给云端的就是压缩后的）
            pil_images.append(Image.open(BytesIO(data)).convert('RGB'))
        
        # ============================================================
        # 4. 调用 vision provider 理解图片
        # 
        # 注意：文本输入和输出都不做限制
        #   - 脱敏场景：用户可能传入几万字的文档
        #   - prompt 原样传入，不截断
        #   - provider 内部不做输出长度限制
        # ============================================================
        text = model.vision(
            images=pil_images, 
            prompt=prompt,                      # 原样传入，不截断
            system_instruction=system_instruction
        )
        
        elapsed_ms = int((time.time() - start_time) * 1000)
        log_info(f'[vision] 处理完成，图片数: {len(pil_images)}，输入文本长度: {len(prompt)}，输出文本长度: {len(text)}，耗时: {elapsed_ms}ms')
        
        return {
            'id': req_id,
            'type': 'vision',
            'text': text,
            'elapsed_ms': elapsed_ms,
            'error': None
        }
        
    except Exception as e:
        log_error(f'vision 处理失败: {type(e).__name__}: {e}')
        return {
            'id': req_id,
            'type': 'vision',
            'text': '',
            'elapsed_ms': int((time.time() - start_time) * 1000),
            'error': str(e)
        }


# ============================================================
# 3. create_agent 处理器：创建副 Agent（模板数据库版）
# ============================================================

def handle_create_agent(req: dict) -> dict:
    """
    处理创建 Agent 请求（模板数据库版）
    
    功能：
        创建副 Agent，只有主 Agent 可以调用此接口
    
    请求格式：
        {
            "id": "create_agent-xxx",     # 请求唯一标识
            "type": "create_agent",       # 固定为 "create_agent"
            "caller_jid": "main_agent_jid",  # 调用者 JID（必须是主 Agent）
            "jid": "finance_agent",       # 新 Agent 的 JID
            "name": "财务助手",            # 新 Agent 的名称
            "claude": "...",              # CLAUDE.md 内容
            "memory": "...",              # MEMORY.md 内容
            "rules": "...",               # RULES.md 内容
            "soul": "...",                # SOUL.md 内容
            "model": {                    # 模型配置
                "provider": "deepseek",
                "apiKey": "sk-xxx",
                "model": "deepseek-chat",
                "baseUrl": "...",
                "temperature": 0.7,
                "maxTokens": 4096
            }
        }
    
    响应格式：
        {
            "id": "create_agent-xxx",
            "type": "create_agent",
            "success": true,              # 是否成功
            "jid": "finance_agent",       # 新 Agent 的 JID
            "name": "财务助手",            # 新 Agent 的名称
            "error": null                 # 错误信息
        }
    
    处理流程：
        1. 验证调用者是否为主 Agent
        2. 调用 create_new_agent 执行创建
        3. 返回结果
    
    注意：
        - 此接口使用模板数据库方案，无需传入 vector_dim
        - 创建耗时约 5-10 秒
    """
    req_id = req['id']
    caller_jid = req.get('caller_jid')
    
    try:
        if not caller_jid:
            raise ValueError('caller_jid is required')
        
        result = create_new_agent(req, caller_jid)
        
        return {
            'id': req_id,
            'type': 'create_agent',
            'success': result.get('success', False),
            'jid': result.get('jid'),
            'name': result.get('name'),
            'error': result.get('error')
        }
        
    except Exception as e:
        log_error(f'create_agent 处理失败: {type(e).__name__}: {e}')
        return {
            'id': req_id,
            'type': 'create_agent',
            'success': False,
            'jid': None,
            'name': None,
            'error': str(e)
        }


# ============================================================
# 4. health 处理器：健康检查
# ============================================================

def handle_health(req: dict) -> dict:
    """
    处理健康检查请求
    
    功能：
        检查向量服务是否正常运行，模型是否已加载
    
    请求格式：
        {
            "id": "health-xxx",
            "type": "health"
        }
    
    响应格式：
        {
            "id": "health-xxx",
            "type": "health",
            "status": "ok",               # ok / error
            "model_loaded": true,         # provider 是否就绪
            "dimension": 2048,            # 向量维度
            "device": "cloud",            # 纯云端版恒为 cloud
            "provider": "dashscope",      # dashscope（云端）/ local（本地版）
            "model": "qwen3-vl-embedding",# 模型名
            "max_images": 10,             # 单请求图片上限
            "error": null
        }
    
    用途：
        - 主程序启动后检查向量服务是否就绪
        - 监控系统定期探测服务健康状态
    """
    req_id = req['id']
    
    try:
        qwen = Qwen3VLEmbedding.get_instance()
        
        return {
            'id': req_id,
            'type': 'health',
            'status': 'ok',
            'model_loaded': qwen.model is not None,
            'dimension': qwen.output_dim,
            'device': qwen.device,
            'provider': qwen.provider_name,
            'model': qwen.model_name,
            'max_images': qwen.max_image_count,
            'error': None
        }
        
    except Exception as e:
        return {
            'id': req_id,
            'type': 'health',
            'status': 'error',
            'model_loaded': False,
            'dimension': 0,
            'device': 'unknown',
            'provider': 'unknown',
            'error': str(e)
        }


# ============================================================
# 5. health_vision 处理器：Vision 进程专用健康检查
# ============================================================

def handle_health_vision(req: dict) -> dict:
    """
    处理健康检查请求（Vision 进程专用）
    
    与 handle_health 的区别：
        - handle_health 检查 Embedding 模型（Qwen3VLEmbedding）
        - 本处理器检查 Vision 模型（Qwen35InstructModel），
          不触发 Embedding 模型懒加载，避免 Vision 进程多占内存
        
    响应格式与 handle_health 一致，但没有 dimension 字段（Vision 模型无向量维度）。
    用途：
        - 主程序启动后分别检查 embedding / vision 两个进程的就绪状态
    """
    req_id = req['id']
    
    try:
        model = Qwen35InstructModel.get_instance()
        
        return {
            'id': req_id,
            'type': 'health',
            'status': 'ok',
            'model_loaded': model.model is not None,
            'device': model.device,
            'provider': model.provider_name,
            'model': model.model_name,
            'max_images': model.max_image_count,
            'error': None
        }
        
    except Exception as e:
        return {
            'id': req_id,
            'type': 'health',
            'status': 'error',
            'model_loaded': False,
            'device': 'unknown',
            'provider': 'unknown',
            'error': str(e)
        }


# ============================================================
# 处理器映射表
# ============================================================

HANDLERS = {
    'embed': handle_embed,
    'vision': handle_vision,
    'create_agent': handle_create_agent,
    'health': handle_health,
    'health_vision': handle_health_vision,
}