# -*- coding: utf-8 -*-
"""
阿里云百炼 —— 视觉理解 provider（vision，官方 SDK）

============================================================
实现方式
============================================================

  用阿里官方 SDK：dashscope.MultiModalConversation.call(model=..., messages=[...])

  图片以 Data URI 放进 user message 的 content，SDK 负责后续处理。

============================================================
行为约定
============================================================

  - 不传 system_instruction 时使用 DEFAULT_VISION_SYSTEM_INSTRUCTION
  - **不传 max_tokens**：脱敏场景可能输出很长文本，不主动截断
  - 文本输入不做 token 截断（脱敏场景需要处理长文档）
"""

import base64
from io import BytesIO
from typing import List, Optional

from PIL import Image

from providers.client import DashScopeClient, ProviderError
from utils.config import DEFAULT_VISION_SYSTEM_INSTRUCTION
from utils.logger import log_info


class CloudVisionProvider:
    """百炼视觉理解 provider（官方 SDK）"""

    def __init__(self, config, client=None):
        self._config = config
        # 可用阿里官方 SDK（默认）；也允许注入假 client 供单测离线运行
        self._client = client or DashScopeClient(
            api_key=config.api_key,
            base_url=config.base_url,
            timeout=config.timeout,
        )

        log_info('[CloudVision] 使用阿里官方 dashscope SDK')
        log_info(f'[CloudVision] 接口地址: {config.base_url}')
        log_info(
            f'[CloudVision] 模型: {config.model}，图片最长边: {config.image_max_px}px，'
            f'单请求图片上限: {config.max_images}'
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
    def model(self):
        return True

    @property
    def processor(self):
        return None

    # ============================================================
    # 图片编码
    # ============================================================

    def _encode_image(self, img: Image.Image) -> str:
        """PIL Image → data URL（超过最长边时等比缩小，统一转 JPEG q90）"""
        max_px = self._config.image_max_px
        if max_px and max(img.size) > max_px:
            img = img.copy()
            img.thumbnail((max_px, max_px))
            log_info(f'[CloudVision] 图片已缩放至 {img.size}（原图超过 {max_px}px）')

        buffer = BytesIO()
        img.convert('RGB').save(buffer, format='JPEG', quality=90)
        encoded = base64.b64encode(buffer.getvalue()).decode('ascii')
        return f'data:image/jpeg;base64,{encoded}'

    # ============================================================
    # 消息构建
    # ============================================================

    def build_messages(
        self,
        prompt: str,
        system_instruction: Optional[str] = None,
        images: Optional[List[Image.Image]] = None
    ) -> List[dict]:
        """构建 SDK 的 messages 结构"""
        if not prompt or not prompt.strip():
            raise ValueError('prompt is required')

        sys_instruction = system_instruction or DEFAULT_VISION_SYSTEM_INSTRUCTION

        user_content = []
        if images:
            for img in images:
                user_content.append({'image': self._encode_image(img)})
        user_content.append({'text': prompt})

        return [
            {'role': 'system', 'content': [{'text': sys_instruction}]},
            {'role': 'user', 'content': user_content},
        ]

    # ============================================================
    # 调用
    # ============================================================

    def vision(
        self,
        prompt: str,
        system_instruction: Optional[str] = None,
        images: Optional[List[Image.Image]] = None
    ) -> str:
        """调 SDK 的 MultiModalConversation，返回生成的文本"""
        messages = self.build_messages(prompt, system_instruction, images)
        return self._client.vision(model=self._config.model, messages=messages)

    # ============================================================
    # API Key 可用性验证（启动时调用）
    # ============================================================

    def preflight(self) -> str:
        """发一次最小真实请求验证 API Key"""
        return self.vision('只回复两个字：ok')

    # ============================================================
    # 资源清理（云端无本地资源）
    # ============================================================

    @classmethod
    def cleanup(cls):
        pass
