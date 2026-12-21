# -*- coding: utf-8 -*-
"""
视觉理解服务（纯云端版）

============================================================
本文件角色
============================================================

  直接持有阿里云百炼视觉理解 provider 实例，不再有本地/云端分支，
  也不再有 provider 门面层。

  vision 服务 = 百炼 qwen3-vl-plus（原生多模态接口
                /services/aigc/multimodal-generation/generation）

============================================================
为什么要保留这个类
============================================================

  上游调用方（ipc/handlers.py、main.py）统一通过 get_instance() 拿实例，
  类名与属性名保持与本地版一致：

      model = Qwen35InstructModel.get_instance()
      text  = model.vision(images=pil_images, prompt=..., system_instruction=...)
      model.device / model.model / Qwen35InstructModel.cleanup()

  这样从 RClaw-linux / RClaw-mac 迁移代码时，业务逻辑不用改。

============================================================
属性语义
============================================================

  device            恒为 "cloud"
  model             恒为 True（表示 provider 已就绪；云端没有本地权重对象）
  processor         恒为 None
  provider_name     "dashscope"
  model_name        模型名
  max_image_count   单请求图片上限
  image_max_px      图片最长边
"""

from typing import List, Optional

from PIL import Image

from utils.logger import log_info, log_error
from utils import provider as provider_factory


class Qwen35InstructModel:
    """
    视觉理解服务（单例）

    类变量：
        _instance : 单例实例
        _provider : 百炼云端 provider
    """

    _instance = None
    _provider = None

    # ============================================================
    # 单例模式
    # ============================================================

    @classmethod
    def get_instance(cls):
        """
        获取单例实例

        首次调用时创建云端 provider（只建立 HTTP 配置，毫秒级，不加载任何本地资源）
        """
        if cls._instance is None:
            log_info(f'[Qwen3.5] 配置: {provider_factory.describe("vision")}')
            try:
                cls._provider = provider_factory.create_vision_provider()
            except Exception as e:
                # 失败时清掉半成品 provider，避免下次调用误判为已初始化
                cls._provider = None
                log_error(f'[Qwen3.5] provider 初始化失败: {type(e).__name__}: {e}')
                raise
            cls._instance = cls()
        return cls._instance

    # ============================================================
    # 统一 vision 接口
    # ============================================================

    def vision(
        self,
        prompt: str,
        system_instruction: Optional[str] = None,
        images: Optional[List[Image.Image]] = None
    ) -> str:
        """
        统一的多模态视觉理解接口

        支持单张或多张图片。LLM 自由传入 prompt，服务端预设 System Instruction。

        注意：
            - 文本输入不限制长度（脱敏场景需要处理长文档）
            - 输出不主动截断（不传 max_tokens，由服务端模型默认上限决定）

        Args:
            images: PIL Image 列表，支持单张或多张
            prompt: LLM 传入的具体任务，如 "对比这两张图片的差异"、"提取这张发票的金额"
            system_instruction: 系统指令，可选。不传则使用预设的 DEFAULT_VISION_SYSTEM_INSTRUCTION

        Returns:
            模型生成的文本结果
        """
        return self._provider.vision(
            prompt=prompt,
            system_instruction=system_instruction,
            images=images,
        )

    # ============================================================
    # 资源清理
    # ============================================================

    @classmethod
    def cleanup(cls):
        """云端无本地资源，保留空实现以对齐接口"""
        cls._provider = None
        cls._instance = None

    # ============================================================
    # 属性访问器
    # ============================================================

    @property
    def model(self):
        """云端没有本地权重对象；返回 True 表示 provider 已就绪"""
        return True

    @property
    def processor(self):
        return None

    @property
    def device(self) -> str:
        return 'cloud'

    @property
    def provider_name(self) -> str:
        return self._provider.provider_name

    @property
    def model_name(self) -> str:
        return self._provider.model_name

    @property
    def is_cloud(self) -> bool:
        return True

    @property
    def max_image_count(self) -> int:
        return self._provider.max_image_count

    @property
    def image_max_px(self) -> int:
        return self._provider.image_max_px
