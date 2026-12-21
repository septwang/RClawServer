# -*- coding: utf-8 -*-
"""
多模态向量服务（纯云端版）

============================================================
本文件角色
============================================================

  直接持有阿里云百炼多模态向量 provider 实例，不再有本地/云端分支，
  也不再有 provider 门面层。

  embedding 服务 = 百炼 qwen3-vl-embedding（原生多模态向量接口）
                   + parameters.enable_fusion=true（图文融合为 1 个向量）
                   + parameters.dimension=2048（与 LanceDB 模板一致）

============================================================
为什么要保留这个类
============================================================

  上游调用方（ipc/handlers.py、db/lancedb.py、lancedb_template/initLanceDB.py）
  统一通过 get_instance() 拿实例，类名与属性名保持与本地版一致：

      qwen = Qwen3VLEmbedding.get_instance()
      vec  = qwen.embed(contents=[{"type": "text", "value": "你好世界"}])
      qwen.output_dim / qwen.device / qwen.model / Qwen3VLEmbedding.cleanup()

  这样从 RClaw-linux / RClaw-mac 迁移代码时，业务逻辑不用改。

============================================================
属性语义
============================================================

  output_dim        向量维度（配置值，默认 2048）
  device            恒为 "cloud"
  model             恒为 True（表示 provider 已就绪；云端没有本地权重对象）
  processor         恒为 None
  provider_name     "dashscope"
  model_name        模型名
  max_image_count   单请求图片上限
  image_max_px      图片最长边
  max_text_tokens   embed 文本 token 上限
"""

from typing import Dict, List, Optional

from utils.logger import log_info, log_error
from utils import provider as provider_factory


class Qwen3VLEmbedding:
    """
    多模态向量服务（单例）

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
            log_info(f'[Qwen3-VL] 配置: {provider_factory.describe("embedding")}')
            try:
                cls._provider = provider_factory.create_embedding_provider()
            except Exception as e:
                # 失败时清掉半成品 provider，避免下次调用误判为已初始化
                cls._provider = None
                log_error(f'[Qwen3-VL] provider 初始化失败: {type(e).__name__}: {e}')
                raise
            cls._instance = cls()
        return cls._instance

    # ============================================================
    # 统一 embed 接口
    # ============================================================

    def embed(
        self,
        contents: List[Dict[str, str]],
        instruction: Optional[str] = None
    ) -> List[float]:
        """
        统一的多模态向量化接口

        自动识别 contents 中的内容类型，支持：
            - 纯文本
            - 纯图片
            - 图文混合（云端 enable_fusion 自动融合为 1 个向量）

        Args:
            contents: 内容列表，每项格式：
                - {"type": "text", "value": "文本内容"}
                - {"type": "image", "value": "base64编码的图片 或 data URL"}
            instruction: 任务指令，可选。会映射为百炼 parameters.instruct

        Returns:
            向量列表，维度为 self.output_dim
        """
        return self._provider.embed(contents=contents, instruction=instruction)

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
    def output_dim(self) -> int:
        return self._provider.output_dim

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

    @property
    def max_text_tokens(self) -> int:
        return self._provider.max_text_tokens

    @property
    def base_url(self) -> str:
        return self._provider.base_url
