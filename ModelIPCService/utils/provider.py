# -*- coding: utf-8 -*-
"""
云端 Provider 配置解析与工厂（纯云端版）

============================================================
本文件职责
============================================================

  1. 解析环境变量 / .env，得到 embedding 与 vision 的云端配置
  2. 校验关键字段（尤其是 API Key），尽早失败
  3. 创建对应的云端 provider 实例

============================================================
与本地版的差异
============================================================

  本地版（RClaw-linux / RClaw-mac）：
      通过 RCLAW_EMBEDDING_PROVIDER=local|dashscope 在本地权重与云端之间切换，
      因此需要 provider 分支、本地权重路径检查、缺 torch 时的降级提示。

  云端版（本文件）：
      **没有 local 分支，没有本地模型权重**，embedding 与 vision 恒为云端。
      因此这里不再解析 provider 名称，只解析「用哪个模型、哪个地址、哪个 Key」。

============================================================
环境变量契约
============================================================

  取值优先级：进程环境变量 > 项目根目录 .env > 代码默认值
  命名兼容：带不带 RCLAW_ 前缀等价，任选其一
    RCLAW_EMBEDDING_MODEL / EMBEDDING_MODEL

  ---- Embedding（多模态向量）----
    RCLAW_EMBEDDING_MODEL        默认 qwen3-vl-embedding
    RCLAW_EMBEDDING_DIM          默认 2048（必须与模板库一致）
    RCLAW_EMBEDDING_BASE_URL     默认北京区原生接口根
    RCLAW_EMBEDDING_API_KEY      为空时回退 DASHSCOPE_API_KEY

  ---- Vision（视觉理解）----
    RCLAW_VISION_MODEL           默认 qwen3-vl-plus
    RCLAW_VISION_BASE_URL        默认北京区原生接口根（与 embedding 同根）
    RCLAW_VISION_API_KEY         为空时回退 DASHSCOPE_API_KEY

  说明：vision 走的是 SDK 的 MultiModalConversation（原生接口
        /services/aigc/multimodal-generation/generation），
        不是 OpenAI 兼容的 /chat/completions，因此 base_url 必须填原生根。
        历史上曾接受 DASHSCOPE_OPENAI_BASE_URL，该键名本身指向错误的
        路由，已移除；如仍设置请改用 RCLAW_VISION_BASE_URL。

  ---- 通用 ----
    DASHSCOPE_API_KEY            阿里云百炼 API Key（embedding / vision 共用）
    RCLAW_CLOUD_TIMEOUT          请求超时秒数，默认 120
    RCLAW_CLOUD_IMAGE_MAX_PX     图片最长边，默认 2048
    RCLAW_CLOUD_MAX_IMAGES       单请求图片上限，默认 10
    RCLAW_CLOUD_MAX_TEXT_TOKENS  embed 文本 token 上限，默认 8000
"""

import os
import time

from utils.config import (
    ROOT_ENV,
    DEFAULT_EMBEDDING_MODEL,
    DEFAULT_VISION_MODEL,
    DEFAULT_EMBEDDING_DIM,
    DEFAULT_DASHSCOPE_NATIVE_BASE,
    DEFAULT_CLOUD_TIMEOUT,
    DEFAULT_CLOUD_MAX_IMAGES,
    DEFAULT_CLOUD_IMAGE_MAX_PX,
    CLOUD_MAX_TEXT_TOKENS,
)
from utils.logger import log_info, log_warning

# ============================================================
# 环境变量读取
# ============================================================

def read_env_file() -> dict:
    """
    读取项目根目录 .env 到一个字典（只读，不注入 os.environ）

    Returns:
        {key: value}，读取失败返回空字典
    """
    result = {}
    try:
        if not os.path.exists(ROOT_ENV):
            return result
        with open(ROOT_ENV, 'r', encoding='utf-8') as f:
            for line in f:
                line = line.strip()
                if not line or line.startswith('#'):
                    continue
                if '=' not in line:
                    continue
                key, value = line.split('=', 1)
                result[key.strip()] = value.strip().strip('"').strip("'")
    except Exception as e:
        log_warning(f'读取 .env 失败（忽略）: {e}')
    return result


def pick(env_file: dict, *keys) -> str:
    """
    按顺序取值：进程环境变量优先，其次 .env，都没有返回空字符串
    """
    for key in keys:
        value = os.environ.get(key)
        if value is not None and value.strip() != '':
            return value.strip()
    for key in keys:
        value = env_file.get(key)
        if value is not None and value.strip() != '':
            return value.strip()
    return ''


def _parse_number(raw: str, default, cast, field: str):
    """解析数值型环境变量，非法值回退默认并告警"""
    if not raw:
        return default
    try:
        return cast(raw)
    except Exception:
        log_warning(f'{field}="{raw}" 非法，使用默认 {default}')
        return default


def _normalize_base_url(base_url: str, default: str) -> str:
    """去掉尾部斜杠；为空时用默认值；缺协议头自动补 https://"""
    value = (base_url or '').strip()
    if not value:
        return default
    if not value.startswith(('http://', 'https://')):
        log_warning(f'base_url 缺少协议头，已自动补 https:// : {value}')
        value = 'https://' + value.lstrip('/')
    return value.rstrip('/')


# ============================================================
# 配置对象
# ============================================================

class EmbeddingConfig:
    """Embedding 云端配置"""

    def __init__(self, model, dimension, base_url, api_key,
                 timeout, image_max_px, max_images, max_text_tokens):
        self.provider = 'dashscope'
        self.model = model
        self.dimension = dimension
        self.base_url = base_url
        self.api_key = api_key
        self.timeout = timeout
        self.image_max_px = image_max_px
        self.max_images = max_images
        self.max_text_tokens = max_text_tokens

    def describe(self) -> str:
        return '%s (model=%s, dim=%d, base_url=%s, api_key=%s)' % (
            self.provider, self.model, self.dimension, self.base_url,
            '已配置' if self.api_key else '缺失'
        )


class VisionConfig:
    """Vision 云端配置"""

    def __init__(self, model, base_url, api_key,
                 timeout, image_max_px, max_images):
        self.provider = 'dashscope'
        self.model = model
        self.base_url = base_url
        self.api_key = api_key
        self.timeout = timeout
        self.image_max_px = image_max_px
        self.max_images = max_images

    def describe(self) -> str:
        return '%s (model=%s, base_url=%s, api_key=%s)' % (
            self.provider, self.model, self.base_url,
            '已配置' if self.api_key else '缺失'
        )


# ============================================================
# 解析
# ============================================================

def load_embedding_config() -> EmbeddingConfig:
    """解析 embedding 的云端配置"""
    env_file = read_env_file()

    model = pick(env_file, 'RCLAW_EMBEDDING_MODEL', 'EMBEDDING_MODEL') or DEFAULT_EMBEDDING_MODEL

    raw_dim = pick(env_file, 'RCLAW_EMBEDDING_DIM', 'EMBEDDING_DIM')
    dimension = _parse_number(raw_dim, DEFAULT_EMBEDDING_DIM, int, 'RCLAW_EMBEDDING_DIM')
    if dimension <= 0:
        log_warning(f'RCLAW_EMBEDDING_DIM={dimension} 非法，使用默认 {DEFAULT_EMBEDDING_DIM}')
        dimension = DEFAULT_EMBEDDING_DIM

    if dimension != DEFAULT_EMBEDDING_DIM:
        log_warning(
            f'向量维度被设置为 {dimension}，与模板数据库的 {DEFAULT_EMBEDDING_DIM} 维不一致。'
            f'已有 Agent 的 memory.lance 将无法写入，需重建模板数据库并重新索引：'
            f' python3 lancedb_template/initLanceDB.py'
        )

    base_url = _normalize_base_url(
        pick(env_file, 'RCLAW_EMBEDDING_BASE_URL', 'EMBEDDING_BASE_URL', 'DASHSCOPE_BASE_URL'),
        DEFAULT_DASHSCOPE_NATIVE_BASE
    )
    api_key = pick(
        env_file,
        'RCLAW_EMBEDDING_API_KEY', 'EMBEDDING_API_KEY',
        'DASHSCOPE_API_KEY', 'RCLAW_DASHSCOPE_API_KEY'
    )

    return EmbeddingConfig(
        model=model,
        dimension=dimension,
        base_url=base_url,
        api_key=api_key,
        timeout=_parse_number(
            pick(env_file, 'RCLAW_CLOUD_TIMEOUT'),
            DEFAULT_CLOUD_TIMEOUT, float, 'RCLAW_CLOUD_TIMEOUT'
        ),
        image_max_px=_parse_number(
            pick(env_file, 'RCLAW_CLOUD_IMAGE_MAX_PX'),
            DEFAULT_CLOUD_IMAGE_MAX_PX, int, 'RCLAW_CLOUD_IMAGE_MAX_PX'
        ),
        max_images=_parse_number(
            pick(env_file, 'RCLAW_CLOUD_MAX_IMAGES'),
            DEFAULT_CLOUD_MAX_IMAGES, int, 'RCLAW_CLOUD_MAX_IMAGES'
        ),
        max_text_tokens=_parse_number(
            pick(env_file, 'RCLAW_CLOUD_MAX_TEXT_TOKENS'),
            CLOUD_MAX_TEXT_TOKENS, int, 'RCLAW_CLOUD_MAX_TEXT_TOKENS'
        ),
    )


def load_vision_config() -> VisionConfig:
    """解析 vision 的云端配置"""
    env_file = read_env_file()

    model = pick(env_file, 'RCLAW_VISION_MODEL', 'VISION_MODEL') or DEFAULT_VISION_MODEL

    # vision 与 embedding 共用同一个「原生接口根」，见 utils/config.py 的说明。
    # 若误填 OpenAI 兼容根（.../compatible-mode/v1），SDK 会拼出不存在的
    # /services/aigc/multimodal-generation/generation 路径并返回 404，
    # 因此这里对明显的兼容根做一次拦截，把问题提前到启动阶段。
    base_url = _normalize_base_url(
        pick(env_file, 'RCLAW_VISION_BASE_URL', 'VISION_BASE_URL'),
        DEFAULT_DASHSCOPE_NATIVE_BASE
    )
    if 'compatible-mode' in base_url:
        raise RuntimeError(
            f'RCLAW_VISION_BASE_URL 指向了 OpenAI 兼容根，但 vision 使用的是原生接口：{base_url}。\n'
            f'OpenAI 兼容根只服务 /chat/completions，不提供 '
            f'/services/aigc/multimodal-generation/generation（会 404）。\n'
            f'请改为原生接口根，例如：https://dashscope.aliyuncs.com/api/v1\n'
            f'（新加坡/国际区：https://dashscope-intl.aliyuncs.com/api/v1）'
        )
    api_key = pick(
        env_file,
        'RCLAW_VISION_API_KEY', 'VISION_API_KEY',
        'DASHSCOPE_API_KEY', 'RCLAW_DASHSCOPE_API_KEY'
    )

    return VisionConfig(
        model=model,
        base_url=base_url,
        api_key=api_key,
        timeout=_parse_number(
            pick(env_file, 'RCLAW_CLOUD_TIMEOUT'),
            DEFAULT_CLOUD_TIMEOUT, float, 'RCLAW_CLOUD_TIMEOUT'
        ),
        image_max_px=_parse_number(
            pick(env_file, 'RCLAW_CLOUD_IMAGE_MAX_PX'),
            DEFAULT_CLOUD_IMAGE_MAX_PX, int, 'RCLAW_CLOUD_IMAGE_MAX_PX'
        ),
        max_images=_parse_number(
            pick(env_file, 'RCLAW_CLOUD_MAX_IMAGES'),
            DEFAULT_CLOUD_MAX_IMAGES, int, 'RCLAW_CLOUD_MAX_IMAGES'
        ),
    )


def validate_config(config) -> None:
    """
    校验配置完整性。

    云端部署缺少 API Key 属于致命错误，必须尽早失败，
    否则服务会「启动成功但每个请求都报错」，排查成本高。
    """
    if not getattr(config, 'api_key', ''):
        raise RuntimeError(
            f'{config.provider} 需要 API Key，但未找到。请设置环境变量 '
            f'DASHSCOPE_API_KEY（或 RCLAW_EMBEDDING_API_KEY / RCLAW_VISION_API_KEY），'
            f'也可以写入项目根目录的 .env 文件'
        )


def describe(service: str) -> str:
    """返回给定服务的配置描述（单行，便于日志检索）"""
    if service == 'embedding':
        return load_embedding_config().describe()
    if service == 'vision':
        return load_vision_config().describe()
    raise ValueError(f'未知服务类型: {service}')


# ============================================================
# 工厂
# ============================================================

def create_embedding_provider():
    """创建 embedding provider（云端，毫秒级，不加载任何本地资源）"""
    config = load_embedding_config()
    validate_config(config)

    from providers.embedding import CloudEmbeddingProvider
    return CloudEmbeddingProvider(config)


def create_vision_provider():
    """创建 vision provider（云端，毫秒级，不加载任何本地资源）"""
    config = load_vision_config()
    validate_config(config)

    from providers.vision import CloudVisionProvider
    return CloudVisionProvider(config)


# ============================================================
# 启动自检
# ============================================================

# 启动时是否真实验证 API Key
#   true （默认）：启动时发一次最小请求，Key 无效直接启动失败
#   false        ：只校验「Key 存在非空」，速度更快但不验证有效性
SKIP_PREFLIGHT_ENV = 'RCLAW_SKIP_PREFLIGHT'
_TRUTHY = ('1', 'true', 'yes', 'on')


def should_skip_preflight() -> bool:
    """读取 RCLAW_SKIP_PREFLIGHT，决定是否跳过真实 API Key 验证"""
    raw = pick(read_env_file(), SKIP_PREFLIGHT_ENV)
    return raw.strip().lower() in _TRUTHY


def preflight(service: str) -> dict:
    """
    真实调用一次最小请求，验证 API Key 是否可用

    为什么需要这一步：
        「Key 非空」不等于「Key 有效」。
        sk-打错的Key 能让服务正常启动，直到用户第一次发请求才暴露，
        症状是「服务起来了但每次都失败」，排查成本高。
        这里用一次几 token 的调用把问题提前到启动阶段。

    成本：
        embedding 约 5 个文本 token，vision 约 3 个输出 token，可忽略。

    Returns:
        {'provider', 'model', 'dimension'|None, 'elapsed_ms', 'skipped'}

    Raises:
        Exception: Key 无效 / 欠费 / 网络不通 / 模型不可用（由调用方决定是否致命）
    """
    if should_skip_preflight():
        log_warning(f'已设置 {SKIP_PREFLIGHT_ENV}，跳过 API Key 真实校验')
        return {'skipped': True}

    start = time.time()

    if service == 'embedding':
        provider = create_embedding_provider()
        vector = provider.embed([{'type': 'text', 'value': 'ok'}])
        elapsed_ms = int((time.time() - start) * 1000)
        return {
            'provider': provider.provider_name,
            'model': provider.model_name,
            'dimension': len(vector),
            'elapsed_ms': elapsed_ms,
            'skipped': False,
        }

    if service == 'vision':
        provider = create_vision_provider()
        text = provider.vision('只回复：ok')
        elapsed_ms = int((time.time() - start) * 1000)
        return {
            'provider': provider.provider_name,
            'model': provider.model_name,
            'dimension': None,
            'elapsed_ms': elapsed_ms,
            'skipped': False,
        }

    raise ValueError(f'未知服务类型: {service}')


def check_startup(service: str, preflight_api: bool = False) -> str:
    """
    启动时的统一自检：解析配置 + 校验 + （可选）真实调用验证 + 返回描述文本

    失败直接抛异常，由 main.py sys.exit(1)，避免「起来了但用不了」。

    Args:
        service: embedding | vision
        preflight_api: 是否发一次最小真实请求验证 Key（main.py 传 True；
                       provider_check.py 的离线用例传 False 以避免联网）
    """
    config = load_embedding_config() if service == 'embedding' else load_vision_config()
    validate_config(config)
    desc = config.describe()
    log_info(f'{service} 配置: {desc}')

    if preflight_api:
        result = preflight(service)
        if result.get('skipped'):
            return desc
        if result.get('dimension'):
            log_info(
                f'{service} API Key 校验通过（真实调用 {result["elapsed_ms"]}ms，'
                f'返回维度 {result["dimension"]}）'
            )
        else:
            log_info(f'{service} API Key 校验通过（真实调用 {result["elapsed_ms"]}ms）')

    return desc
