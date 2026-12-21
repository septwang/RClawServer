# -*- coding: utf-8 -*-
"""
阿里云百炼 SDK 客户端（官方 dashscope SDK）

============================================================
为什么用官方 SDK
============================================================

  阿里提供官方 Python SDK，鉴权、接口地址、图片编码、重试都由 SDK 负责，
  因此**不需要自己写适配层**：给 api_key + base_url + model 就能直接调用。

      pip install dashscope

  多模态向量：dashscope.MultiModalEmbedding.call(
                  model=..., input=[{"text": ...}, {"image": "data:..."}],
                  dimension=2048, enable_fusion=True, instruct=...)
  视觉理解：  dashscope.MultiModalConversation.call(model=..., messages=[...])

============================================================
base_url 的正确填法（很容易填错，务必看）
============================================================

  两个接口都是**原生**接口，共用 dashscope.base_http_api_url 这一个
  模块级全局变量，SDK 会在其后拼接各自的路径：

      {base}/services/embeddings/multimodal-embedding/multimodal-embedding   ← embedding
      {base}/services/aigc/multimodal-generation/generation                  ← vision

  因此 base_url 必须是「原生接口根」：

      北京区     https://dashscope.aliyuncs.com/api/v1
      新加坡/国际 https://dashscope-intl.aliyuncs.com/api/v1

  **不要**填 OpenAI 兼容根 https://dashscope.aliyuncs.com/compatible-mode/v1，
  它只服务 /chat/completions，拼上上面的路径会得到不存在的地址（404）。

============================================================
本文件职责（很薄）
============================================================

  1. 把 config 里的 api_key / base_url 交给 SDK
  2. 把 SDK 的返回码映射成统一的 ProviderError（带上 code / request_id）
  3. 让单测可以注入假 SDK（sys.modules['dashscope']），离线跑通
"""

from typing import List, Optional

# SDK 是硬依赖（requirements.txt 里已声明）
try:
    import dashscope
    from dashscope import MultiModalConversation, MultiModalEmbedding
except ImportError as e:  # pragma: no cover
    raise RuntimeError(
        f'缺少阿里官方 SDK（{e}）。请执行：pip install dashscope'
    )


class ProviderError(RuntimeError):
    """provider 调用失败（鉴权、参数、网络、模型侧错误统一用它）"""

    def __init__(self, message: str, status_code: int = 0, request_id: str = '', code: str = ''):
        super().__init__(message)
        self.message = message
        self.status_code = status_code
        self.request_id = request_id
        self.code = code

    def to_error_string(self) -> str:
        parts = [self.message]
        if self.status_code:
            parts.append(f'http_status={self.status_code}')
        if self.code:
            parts.append(f'code={self.code}')
        if self.request_id:
            parts.append(f'request_id={self.request_id}')
        return ' | '.join(parts)

    def __str__(self) -> str:
        """str(e) 带上 code / request_id，便于写进 IPC 的 error 字段"""
        return self.to_error_string()


class DashScopeClient:
    """官方 SDK 的薄封装：设置 api_key / base_url，统一错误映射"""

    def __init__(self, api_key: str, base_url: str, timeout: float = 120.0):
        self.api_key = api_key
        self.base_url = base_url
        self.timeout = timeout

        # SDK 的接口地址是模块级全局变量（dashscope.base_http_api_url），
        # 不是每个请求的参数。这里先设一次，之后每次调用前再设一次
        # （见 _apply_base_url），避免同进程内多个 provider 互相覆盖。
        self._apply_base_url()

    def _apply_base_url(self) -> None:
        """
        把本实例的 base_url 重新写回 SDK 的全局变量

        为什么每次调用都要写：
            dashscope 的 base_http_api_url 是模块级全局状态。
            如果同一个进程里先后创建了 embedding 与 vision 两个 provider
            （或直接调 SDK 的第三方代码），后创建的会覆盖前者的地址，
            导致前者的请求被发到错误的路由。
            调用前重设一次即可保证「谁调用、用谁的地址」。
        """
        if self.base_url:
            dashscope.base_http_api_url = self.base_url.rstrip('/')

    # ============================================================
    # 多模态向量
    # ============================================================

    def embed(
        self,
        model: str,
        contents: List[dict],
        dimension: Optional[int] = None,
        enable_fusion: Optional[bool] = None,
        instruct: Optional[str] = None,
    ) -> List[dict]:
        """
        调 MultiModalEmbedding.call，返回 embeddings 列表

        Returns:
            [{"index": 0, "type": "fusion", "embedding": [...]}, ...]
        """
        self._apply_base_url()

        response = MultiModalEmbedding.call(
            model=model,
            input=contents,
            api_key=self.api_key,
            dimension=dimension,
            enable_fusion=enable_fusion,
            instruct=instruct,
            # ★ 超时真的传下去 ★
            #   dashscope SDK 认的关键字是 request_timeout（见其 constants.REQUEST_TIMEOUT_KEYWORD），
            #   不是 timeout —— 原先只把 timeout 存进 self.timeout 就再没用过 ✗
            #   → 云端卡住时单线程 worker 会无限阻塞、health 也跟着无响应。
            request_timeout=self.timeout,
        )
        self._raise_if_failed(response)

        output = self._field(response, 'output') or {}
        embeddings = output.get('embeddings') if isinstance(output, dict) else None
        if not embeddings:
            raise ProviderError(f'响应缺少 output.embeddings: {self._summary(response)}')
        return embeddings

    # ============================================================
    # 视觉理解
    # ============================================================

    def vision(self, model: str, messages: List[dict]) -> str:
        """
        调 MultiModalConversation.call，返回生成的文本

        messages: [{"role": "system"|"user", "content": [...]}, ...]

        注意：这是百炼的**原生**多模态接口，SDK 会请求
              {base_http_api_url}/services/aigc/multimodal-generation/generation
              与 OpenAI 兼容的 /chat/completions 不是同一条路由。
        """
        self._apply_base_url()

        response = MultiModalConversation.call(
            model=model,
            messages=messages,
            api_key=self.api_key,
            # ★ 同上：dashscope 认 request_timeout ★
            request_timeout=self.timeout,
        )
        self._raise_if_failed(response)

        output = self._field(response, 'output') or {}
        choices = output.get('choices') if isinstance(output, dict) else None
        if not choices:
            raise ProviderError(f'响应缺少 output.choices: {self._summary(response)}')

        message = choices[0].get('message') or {}
        content = message.get('content')

        # 多模态对话的 content 是分段数组：[{"text": "..."}]
        if isinstance(content, list):
            parts = []
            for part in content:
                if isinstance(part, dict):
                    parts.append(str(part.get('text', '')))
                else:
                    parts.append(str(part))
            content = ''.join(parts)

        if content is None:
            raise ProviderError(f'响应缺少 message.content: {self._summary(response)}')

        return str(content).strip()

    # ============================================================
    # 内部工具
    # ============================================================

    @staticmethod
    def _field(response, name: str):
        """兼容 SDK 对象与 dict 两种返回形态"""
        if isinstance(response, dict):
            return response.get(name)
        return getattr(response, name, None)

    @staticmethod
    def _summary(response) -> str:
        return str(response)[:300]

    def _raise_if_failed(self, response) -> None:
        """
        检查 SDK 返回状态

        dashscope 约定 status_code == 200 为成功；
        失败时 code / message / request_id 描述原因
        （如 InvalidApiKey、Throttling、ModelNotExist）
        """
        status_code = self._field(response, 'status_code')
        if status_code == 200:
            return

        code = str(self._field(response, 'code') or '')
        message = str(self._field(response, 'message') or '')
        request_id = str(self._field(response, 'request_id') or '')

        raise ProviderError(
            message or f'SDK 返回 status_code={status_code}',
            status_code=int(status_code or 0),
            request_id=request_id,
            code=code,
        )
