# -*- coding: utf-8 -*-
"""
阿里云百炼 —— 多模态向量 provider（embedding，官方 SDK）

============================================================
实现方式
============================================================

  用阿里官方 dashscope SDK，不再自己写 HTTP 适配：

      dashscope.MultiModalEmbedding.call(
          model="qwen3-vl-embedding",
          input=[{"text": "..."}, {"image": "data:image/jpeg;base64,..."}],
          dimension=2048,
          enable_fusion=True,
          instruct="...",
      )

  鉴权（api_key）、接口地址（base_http_api_url）、图片编码都由 SDK 处理，
  所以只要给 api_key + base_url + model 就能直接调用。

============================================================
为什么走多模态向量 + enable_fusion
============================================================

  百炼的向量模型分两条产品线：
    1. 纯文本向量（text-embedding-v4 等）→ OpenAI 兼容 /v1/embeddings
    2. 多模态向量（qwen3-vl-embedding 等）→ MultiModalEmbedding
  官方 SDK 提供的是第 2 条（多模态），正好覆盖 RClaw 的图文混合需求。

  RClaw 的向量语义是「一次请求的全部内容压成 1 个向量」，
  对应 enable_fusion=True（响应 type 为 fusion）。
  维度取 2048，与 lancedb_template 一致，因此不需要重建模板库。

============================================================
接口契约（被 handlers.py / db/lancedb.py / initLanceDB.py 使用）
============================================================

  embed(contents, instruction=None) -> List[float]
      contents: [{"type": "text", "value": "..."} |
                 {"type": "image", "value": "<base64 或 data URL>"}]
"""

import base64
from io import BytesIO
from typing import Dict, List, Optional

from PIL import Image

from providers.client import DashScopeClient, ProviderError
from utils.logger import log_info

# 百炼对单张图片的大小限制：10 MB
# 说明：正常链路（ipc/handlers.py）会先调用 compress_image_to_limit()
#       把图片压到限制以内再进来，所以这里通常不会触发。
#       但 db/lancedb.py、lancedb_template/initLanceDB.py 等调用方会
#       直接调 qwen.embed() 绕过 handlers，因此这里必须自己兜底校验，
#       否则会收到服务端一个语焉不详的错误。
MAX_IMAGE_BYTES = 10 * 1024 * 1024

# Pillow 格式名 → MIME 子类型
_MIME_BY_FORMAT = {
    'JPEG': 'jpeg',
    'PNG': 'png',
    'WEBP': 'webp',
    'BMP': 'bmp',
    'TIFF': 'tiff',
    'ICO': 'ico',
    'DIB': 'bmp',
    'SGI': 'sgi',
    'ICNS': 'icns',
}


class CloudEmbeddingProvider:
    """百炼多模态向量 provider（HTTP 直调）"""

    def __init__(self, config, client=None):
        self._config = config
        # 可用阿里官方 SDK（默认）；也允许注入假 client 供单测离线运行
        self._client = client or DashScopeClient(
            api_key=config.api_key,
            base_url=config.base_url,
            timeout=config.timeout,
        )

        log_info('[CloudEmbed] 使用阿里官方 dashscope SDK')
        log_info(f'[CloudEmbed] 接口地址: {config.base_url}')
        log_info(
            f'[CloudEmbed] 模型: {config.model}，维度: {config.dimension}，'
            f'融合模式: enable_fusion=true'
        )

    # ============================================================
    # 属性
    # ============================================================

    @property
    def provider_name(self) -> str:
        return self._config.provider

    @property
    def model_name(self) -> str:
        return self._config.model

    @property
    def base_url(self) -> str:
        return self._config.base_url

    @property
    def output_dim(self) -> int:
        return self._config.dimension

    @property
    def device(self) -> str:
        return 'cloud'

    @property
    def is_cloud(self) -> bool:
        return True

    @property
    def max_image_count(self) -> int:
        return self._config.max_images

    @property
    def image_max_px(self) -> int:
        return self._config.image_max_px

    @property
    def max_text_tokens(self) -> int:
        return self._config.max_text_tokens

    # 兼容 handlers 的 model_loaded 判断（云端无本地权重）
    @property
    def model(self):
        return True

    @property
    def processor(self):
        return None

    # ============================================================
    # 请求体构建
    # ============================================================

    def build_input(self, contents: List[Dict[str, str]]) -> List[dict]:
        """
        把 RClaw 的 contents 转成 SDK 的 input 列表

        映射规则：
            {"type": "text",  "value": "..."} → {"text": "..."}
            {"type": "image", "value": "..."} → {"image": "data:image/jpeg;base64,..."}
        """
        if not contents:
            raise ValueError('contents 不能为空')

        sdk_input = []
        for item in contents:
            item_type = item.get('type')
            value = item.get('value', '')

            if item_type == 'text':
                if value:
                    sdk_input.append({'text': value})
            elif item_type == 'image':
                sdk_input.append({'image': self._to_data_url(value)})
            else:
                raise ValueError(f'不支持的内容类型: {item_type}')

        if not sdk_input:
            raise ValueError('contents 中没有有效内容')

        return sdk_input

    def _to_data_url(self, image_value: str) -> str:
        """
        把 base64 / data URL 统一转成合法的 data URL

        为什么先「缩放」再「校验大小」而不是提前拒绝：
            正常链路里 ipc/handlers.py 的 compress_image_to_limit() 已经
            把图片压到限制内（逐档降质量、必要时继续缩尺寸），所以一张
            缩完只有 2MB 的原图不会被误挡。

        为什么这里仍要校验（不信任调用方）：
            db/lancedb.py、lancedb_template/initLanceDB.py 等调用方会直接
            调 qwen.embed() 绕过 handlers。没有这道兜底，一张未压缩的
            超大图会被发给服务端，换回一个语焉不详的报错。
        """
        raw_b64 = image_value
        if raw_b64.startswith('data:'):
            raw_b64 = raw_b64.split(',', 1)[1]

        try:
            image_bytes = base64.b64decode(raw_b64)
        except Exception as e:
            raise ValueError(f'图片 base64 解码失败: {e}')

        fmt, raw_bytes = self._normalize_image(image_bytes)

        if len(raw_bytes) > MAX_IMAGE_BYTES:
            raise ValueError(
                f'图片体积 {len(raw_bytes) / 1024 / 1024:.1f}MB 超过百炼上限 '
                f'{MAX_IMAGE_BYTES / 1024 / 1024:.0f}MB（最长边已按 '
                f'{self._config.image_max_px}px 缩放后仍超限）。'
                f'请先压缩图片，或改用 ipc/handlers.py 的 embed 接口'
                f'（它会自动逐档压缩）。'
            )

        mime = _MIME_BY_FORMAT.get(fmt, 'jpeg')
        return f'data:image/{mime};base64,{base64.b64encode(raw_bytes).decode("ascii")}'

    def _normalize_image(self, image_bytes: bytes):
        """按 RCLAW_CLOUD_IMAGE_MAX_PX 缩放图片；无需缩放时原样返回"""
        max_px = self._config.image_max_px
        try:
            img = Image.open(BytesIO(image_bytes))
            fmt = (img.format or 'JPEG').upper()
            if max_px and max(img.size) > max_px:
                img = img.convert('RGB')
                img.thumbnail((max_px, max_px))
                buffer = BytesIO()
                img.save(buffer, format='JPEG', quality=90)
                log_info(f'[CloudEmbed] 图片已缩放至 {img.size}（原图超过 {max_px}px）')
                return 'JPEG', buffer.getvalue()
            return fmt, image_bytes
        except Exception as e:
            raise ValueError(f'图片解析失败: {e}')

    # ============================================================
    # 调用
    # ============================================================

    def embed(
        self,
        contents: List[Dict[str, str]],
        instruction: Optional[str] = None
    ) -> List[float]:
        """调 SDK 的 MultiModalEmbedding，返回融合向量"""
        sdk_input = self.build_input(contents)

        embeddings = self._client.embed(
            model=self._config.model,
            contents=sdk_input,
            dimension=self._config.dimension,
            enable_fusion=True,
            instruct=instruction,
        )

        vector = self._pick_vector(embeddings)

        if len(vector) != self._config.dimension:
            raise ProviderError(
                f'向量维度不符：期望 {self._config.dimension}，实际 {len(vector)}。'
                f'请检查 RCLAW_EMBEDDING_DIM 与模型 {self._config.model} 支持的维度'
            )

        return vector

    @staticmethod
    def _pick_vector(embeddings: List[dict]) -> List[float]:
        """
        取出融合向量

        enable_fusion=true 时正常只返回 1 条（type=fusion）。
        按 fusion > 唯一一条 > 第一条 的顺序兜底。
        """
        for item in embeddings:
            if item.get('type') == 'fusion':
                return list(item.get('embedding') or [])

        if len(embeddings) == 1:
            return list(embeddings[0].get('embedding') or [])

        log_info('[CloudEmbed] 警告: 融合模式返回了多条向量，已取第一条')
        return list(embeddings[0].get('embedding') or [])

    # ============================================================
    # API Key 可用性验证（启动时调用）
    # ============================================================

    def preflight(self) -> int:
        """
        发一次最小真实请求验证 API Key（约 5 个文本 token）

        Returns:
            返回向量的维度
        """
        return len(self.embed([{'type': 'text', 'value': 'ok'}]))

    # ============================================================
    # 资源清理（云端无本地资源）
    # ============================================================

    @classmethod
    def cleanup(cls):
        pass
