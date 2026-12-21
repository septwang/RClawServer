#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
云端 provider 自检脚本（纯云端版）

============================================================
用途
============================================================

离线检查（默认，不需要 API Key、不联网）：
    python3 tests/provider_check.py

    覆盖：
      1. 模块导入不依赖 torch / transformers（云服务器无需这些）
      2. 项目中不存在任何本地模型加载路径（防止改造遗漏）
      3. 环境变量解析：模型 / 维度 / 地址 / 超时 / 各项上限
      4. .env 读取与「进程环境变量优先于 .env」
      5. 非法值容错（未知维度、超时等）
      6. 多模态向量请求体构建（文本 / 图片 / 图文融合）
      7. 视觉理解请求体构建（system 指令、图片 data URL）
      8. 响应解析：融合向量取值、OpenAI choices 取值
      9. 错误映射：HTTP 401 错误体 → 带 code / request_id 的异常
     10. 缺 API Key 时快速失败

真实调用检查（需要 API Key，会产生极少量费用）：
    python3 tests/provider_check.py --live

    额外验证：
      - 云端 embedding 真实返回的向量维度是否为 2048
      - 云端 vision 是否能正常返回文本

============================================================
设计说明
============================================================

本脚本直接在项目内搜索本地模型加载相关的符号（torch、transformers、
hardware_detect、RuntimeLimits、vector-models 等），
确保「纯云端」这个约束在后续改动中不会被无意破坏。
"""

import base64
import io
import json
import os
import re
import sys
import tempfile
import urllib.error

# 允许从任意目录运行：把 ModelIPCService 根目录加入 sys.path
_HERE = os.path.dirname(os.path.abspath(__file__))
_ROOT = os.path.dirname(_HERE)
if _ROOT not in sys.path:
    sys.path.insert(0, _ROOT)

_PASSED = []
_FAILED = []


def check(name: str, condition: bool, detail: str = ''):
    """断言并记录结果"""
    if condition:
        _PASSED.append(name)
        print(f'  ✅ {name}')
    else:
        _FAILED.append(f'{name} — {detail}')
        print(f'  ❌ {name} — {detail}')


def section(title: str):
    print(f'\n{"=" * 60}\n{title}\n{"=" * 60}')


class EnvSandbox:
    """临时替换 .env 路径 + 清理相关环境变量，保证测试互不干扰"""

    KEYS = [
        'RCLAW_EMBEDDING_MODEL', 'EMBEDDING_MODEL',
        'RCLAW_EMBEDDING_DIM', 'EMBEDDING_DIM',
        'RCLAW_EMBEDDING_BASE_URL', 'EMBEDDING_BASE_URL',
        'RCLAW_EMBEDDING_API_KEY', 'EMBEDDING_API_KEY',
        'RCLAW_VISION_MODEL', 'VISION_MODEL',
        'RCLAW_VISION_BASE_URL', 'VISION_BASE_URL',
        'RCLAW_VISION_API_KEY', 'VISION_API_KEY',
        'DASHSCOPE_API_KEY', 'RCLAW_DASHSCOPE_API_KEY', 'DASHSCOPE_BASE_URL',
        'RCLAW_CLOUD_TIMEOUT', 'RCLAW_CLOUD_IMAGE_MAX_PX',
        'RCLAW_CLOUD_MAX_IMAGES', 'RCLAW_CLOUD_MAX_TEXT_TOKENS',
    ]

    def __init__(self, env_text: str = ''):
        self._env_text = env_text
        self._saved = {}

    def __enter__(self):
        import utils.config as config
        self._saved_env = {k: os.environ.get(k) for k in self.KEYS}
        for k in self.KEYS:
            os.environ.pop(k, None)

        self._tmp = tempfile.NamedTemporaryFile(
            'w', suffix='.env', delete=False, encoding='utf-8'
        )
        self._tmp.write(self._env_text)
        self._tmp.close()

        self._saved['ROOT_ENV'] = config.ROOT_ENV
        config.ROOT_ENV = self._tmp.name

        # provider 模块在函数内 import，这样每次都能拿到最新的 ROOT_ENV
        import utils.provider as provider
        import importlib
        self.provider = importlib.reload(provider)
        return self

    def __exit__(self, *exc):
        import utils.config as config
        config.ROOT_ENV = self._saved['ROOT_ENV']
        if self._tmp:
            os.unlink(self._tmp.name)
        for k, v in self._saved_env.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
        return False


def make_png_b64(width: int = 32, height: int = 24) -> str:
    """生成一张真实的小 PNG，用于图片链路测试"""
    from PIL import Image
    img = Image.new('RGB', (width, height), (200, 30, 60))
    buffer = io.BytesIO()
    img.save(buffer, format='PNG')
    return base64.b64encode(buffer.getvalue()).decode('ascii')


# ============================================================
# 1. 纯云端约束：不依赖本地推理栈
# ============================================================

def _docstring_lines(content: str) -> set:
    """
    用 AST 找出所有字符串字面量（含模块/类/函数文档字符串）覆盖的行号

    目的：源码扫描时允许文档里出现「torch / hardware_detect / RuntimeLimits」
    这类词（用于说明改造历史与对应关系），只禁止真正的代码引用。
    """
    import ast
    lines = set()
    try:
        tree = ast.parse(content)
    except SyntaxError:
        return lines
    for node in ast.walk(tree):
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            start = getattr(node, 'lineno', None)
            end = getattr(node, 'end_lineno', None)
            if start and end:
                lines.update(range(start, end + 1))
    return lines


def test_cloud_only():
    section('1. 纯云端约束检查')

    import subprocess

    # 1.1 导入全部业务模块后不得拉起 torch / transformers
    code = (
        'import sys, types;'
        f'sys.path.insert(0, {_ROOT!r});'
        # 子进程里也要先把假 dashscope 塞进去，否则业务模块导入会失败
        'sdk = types.ModuleType("dashscope");'
        'sdk.base_http_api_url = "";'
        'sdk.MultiModalEmbedding = type("M", (), {"call": staticmethod(lambda **k: None)});'
        'sdk.MultiModalConversation = type("C", (), {"call": staticmethod(lambda **k: None)});'
        'sys.modules["dashscope"] = sdk;'
        'from utils.provider import EmbeddingConfig, VisionConfig;'
        'from providers.embedding import CloudEmbeddingProvider;'
        'from providers.vision import CloudVisionProvider;'
        'import models.qwen3_vl_embedding, models.qwen3_5_instruct;'
        "assert 'torch' not in sys.modules, 'torch 被意外 import';"
        "assert 'transformers' not in sys.modules, 'transformers 被意外 import';"
        "print('OK')"
    )
    result = subprocess.run([sys.executable, '-c', code], capture_output=True, text=True)
    check(
        '导入业务模块不会拉起 torch / transformers',
        result.returncode == 0 and 'OK' in result.stdout,
        (result.stderr or result.stdout).strip()[:300]
    )

    # 1.2 本地模型相关的文件应已删除
    removed_files = [
        'utils/hardware_detect.py',
        'providers/local_embedding.py',
        'providers/local_vision.py',
    ]
    for rel in removed_files:
        path = os.path.join(_ROOT, rel)
        check(f'已删除 {rel}', not os.path.exists(path), '文件仍存在')

    # 1.3 源码（排除注释与文档字符串）不应再出现本地模型耦合符号
    forbidden = [
        (r'\bimport torch\b', 'import torch'),
        (r'\bfrom torch[\s.]', 'from torch 导入'),
        (r'\bimport transformers\b', 'import transformers'),
        (r'\bfrom transformers[\s.]', 'from transformers 导入'),
        (r'\bimport (accelerate|timm|einops|sentencepiece)\b', '本地推理栈导入'),
        (r'\bhardware_detect\b', 'hardware_detect 引用'),
        (r'\bRuntimeLimits\b', 'RuntimeLimits 引用'),
        (r'vector-models', 'vector-models 本地权重路径'),
        (r'\bdetect_and_set_limits\b', 'detect_and_set_limits 调用'),
        # 注意用词边界：agent/creator.py 里的 BUILTIN_MODELS_DIR / GLOBAL_MODELS_DIR
        # 指的是 Agent 的模型配置文件目录，与 embedding 权重无关，不能误伤
        (r'\bMODELS_DIR\b', 'MODELS_DIR 引用'),
    ]

    source_files = []
    for dirpath, dirnames, filenames in os.walk(_ROOT):
        dirnames[:] = [d for d in dirnames
                       if d not in ('__pycache__', '.venv', 'build', 'dist', 'tests')]
        for fn in filenames:
            if fn.endswith('.py'):
                source_files.append(os.path.join(dirpath, fn))

    for pattern, label in forbidden:
        hits = []
        for path in source_files:
            try:
                with open(path, 'r', encoding='utf-8') as f:
                    content = f.read()
            except Exception:
                continue

            doc_lines = _docstring_lines(content)
            for line_no, line in enumerate(content.splitlines(), start=1):
                stripped = line.strip()
                if stripped.startswith('#'):
                    continue          # 注释允许提及
                if line_no in doc_lines:
                    continue          # 文档字符串允许提及
                if re.search(pattern, line):
                    hits.append(f'{os.path.relpath(path, _ROOT)}:{line_no}')
        check(f'源码中无本地模型耦合: {label}', not hits, ', '.join(hits[:4]))

    # 1.4 依赖清单不应包含本地推理栈
    req_path = os.path.join(_ROOT, 'requirements.txt')
    with open(req_path, 'r', encoding='utf-8') as f:
        req_active = [
            line.strip() for line in f
            if line.strip() and not line.strip().startswith('#')
        ]
    heavy = ['torch', 'transformers', 'torchvision', 'torchaudio',
             'accelerate', 'sentencepiece', 'einops', 'timm', 'opencv']
    found = [p for p in req_active if any(h in p.lower() for h in heavy)]
    check('requirements.txt 不含本地推理依赖', not found, ', '.join(found))

    # 1.5 项目根目录下的其他 Python 脚本（扫描范围之外）也要检查
    project_root = os.path.dirname(_ROOT)
    extra_scripts = ['lancedb_template/initLanceDB.py']
    for rel in extra_scripts:
        path = os.path.join(project_root, rel)
        if not os.path.exists(path):
            check(f'{rel} 存在', False, '文件缺失')
            continue
        with open(path, 'r', encoding='utf-8') as f:
            content = f.read()
        doc_lines = _docstring_lines(content)
        hits = []
        for line_no, line in enumerate(content.splitlines(), start=1):
            stripped = line.strip()
            if stripped.startswith('#') or line_no in doc_lines:
                continue
            if re.search(r'hardware_detect|RuntimeLimits|\bdetect_and_set_limits\b|VectorIPCService', line):
                hits.append(f'{rel}:{line_no}')
        check(f'{rel} 已去除本地耦合', not hits, ', '.join(hits[:4]))

    # 1.6 main.py 必须真的触发 API Key 校验（防止以后有人把 preflight 摘掉）
    main_path = os.path.join(_ROOT, 'main.py')
    with open(main_path, 'r', encoding='utf-8') as f:
        main_src = f.read()
    check(
        'main.py 启动时开启 preflight_api=True',
        'preflight_api=True' in main_src,
        'main.py 未调用 check_startup(..., preflight_api=True)'
    )


# ============================================================
# 2. 环境变量解析
# ============================================================

def test_env_defaults():
    section('2. 环境变量解析 —— 默认值')

    with EnvSandbox('') as sandbox:
        emb = sandbox.provider.load_embedding_config()
        vis = sandbox.provider.load_vision_config()

        check('embedding 默认模型', emb.model == 'qwen3-vl-embedding', emb.model)
        check('vision 默认模型', vis.model == 'qwen3.7-flash', vis.model)
        check('embedding 默认维度 = 2048', emb.dimension == 2048, str(emb.dimension))
        check(
            'embedding 默认地址为原生接口根',
            emb.base_url == 'https://dashscope.aliyuncs.com/api/v1',
            emb.base_url
        )
        check(
            'vision 默认地址为原生接口根（与 embedding 同根）',
            vis.base_url == 'https://dashscope.aliyuncs.com/api/v1',
            vis.base_url
        )
        check(
            'vision 默认地址不是 OpenAI 兼容根（会 404）',
            'compatible-mode' not in vis.base_url,
            vis.base_url
        )
        check('默认超时 = 120s', emb.timeout == 120.0, str(emb.timeout))
        check('默认图片上限 = 10', emb.max_images == 10, str(emb.max_images))
        check('默认图片最长边 = 2048', emb.image_max_px == 2048, str(emb.image_max_px))
        check('默认文本 token 上限 = 8000', emb.max_text_tokens == 8000, str(emb.max_text_tokens))
        check('provider 恒为 dashscope', emb.provider == 'dashscope' and vis.provider == 'dashscope')


def test_env_cloud():
    section('3. 环境变量解析 —— 自定义值与 .env')

    env_text = '\n'.join([
        '# 注释行应被忽略',
        'RCLAW_EMBEDDING_MODEL=qwen3-vl-embedding',
        'RCLAW_EMBEDDING_DIM=2048',
        'RCLAW_VISION_MODEL=qwen3-vl-flash',
        'DASHSCOPE_API_KEY=sk-from-dotenv',
        'RCLAW_CLOUD_TIMEOUT=45',
        'RCLAW_CLOUD_MAX_IMAGES=6',
        'RCLAW_CLOUD_IMAGE_MAX_PX=1600',
        'RCLAW_CLOUD_MAX_TEXT_TOKENS=4000',
    ])

    with EnvSandbox(env_text) as sandbox:
        emb = sandbox.provider.load_embedding_config()
        vis = sandbox.provider.load_vision_config()

        check('.env 中 Key 被读取', emb.api_key == 'sk-from-dotenv', emb.api_key)
        check('vision 复用同一个 Key', vis.api_key == 'sk-from-dotenv', vis.api_key)
        check('vision 模型名可覆盖', vis.model == 'qwen3-vl-flash', vis.model)
        check('超时可覆盖', emb.timeout == 45.0 and vis.timeout == 45.0, str(emb.timeout))
        check('图片上限可覆盖', emb.max_images == 6, str(emb.max_images))
        check('图片最长边可覆盖', emb.image_max_px == 1600, str(emb.image_max_px))
        check('文本 token 上限可覆盖', emb.max_text_tokens == 4000, str(emb.max_text_tokens))

    # 进程环境变量优先于 .env
    env_text = 'DASHSCOPE_API_KEY=sk-from-dotenv\nRCLAW_VISION_MODEL=from-dotenv\n'
    with EnvSandbox(env_text) as sandbox:
        os.environ['RCLAW_VISION_MODEL'] = 'from-process'
        os.environ['RCLAW_EMBEDDING_API_KEY'] = 'sk-embed-only'
        emb = sandbox.provider.load_embedding_config()
        vis = sandbox.provider.load_vision_config()
        check('进程环境变量优先于 .env', vis.model == 'from-process', vis.model)
        check('服务专属 Key 优先于通用 Key', emb.api_key == 'sk-embed-only', emb.api_key)
        check('未指定专属 Key 时回退通用 Key', vis.api_key == 'sk-from-dotenv', vis.api_key)


def test_env_invalid():
    section('4. 环境变量解析 —— 非法值容错')

    with EnvSandbox('RCLAW_EMBEDDING_DIM=abc\nRCLAW_CLOUD_TIMEOUT=not-a-number\n') as sandbox:
        emb = sandbox.provider.load_embedding_config()
        check('非法维度回退 2048', emb.dimension == 2048, str(emb.dimension))
        check('非法超时回退 120', emb.timeout == 120.0, str(emb.timeout))

    with EnvSandbox('RCLAW_EMBEDDING_DIM=1024\nRCLAW_EMBEDDING_BASE_URL=dashscope-intl.aliyuncs.com/api/v1\n') as sandbox:
        emb = sandbox.provider.load_embedding_config()
        check('自定义维度被接受', emb.dimension == 1024, str(emb.dimension))
        check('缺协议头的 base_url 自动补 https://',
              emb.base_url == 'https://dashscope-intl.aliyuncs.com/api/v1', emb.base_url)

    # vision 误填 OpenAI 兼容根必须被拦截：该根不提供
    # /services/aigc/multimodal-generation/generation，请求会 404
    with EnvSandbox(
        'RCLAW_VISION_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1\n'
    ) as sandbox:
        raised = False
        detail = ''
        try:
            sandbox.provider.load_vision_config()
        except RuntimeError as e:
            raised = 'OpenAI 兼容根' in str(e)
            detail = str(e)
        check('vision 填 compatible-mode 时启动即报错', raised, detail)

    with EnvSandbox(
        'RCLAW_VISION_BASE_URL=https://dashscope-intl.aliyuncs.com/api/v1\n'
    ) as sandbox:
        vis = sandbox.provider.load_vision_config()
        check('vision 自定义原生根被接受',
              vis.base_url == 'https://dashscope-intl.aliyuncs.com/api/v1', vis.base_url)

    # 缺 Key 必须快速失败
    with EnvSandbox('') as sandbox:
        emb = sandbox.provider.load_embedding_config()
        raised = False
        try:
            sandbox.provider.validate_config(emb)
        except RuntimeError as e:
            raised = 'API Key' in str(e)
        check('缺 API Key 时抛错', raised)


# ============================================================
# 5. 请求体构建
# ============================================================

class FakeResponse:
    """模拟 dashscope 的 DashScopeAPIResponse"""

    def __init__(self, status_code=200, output=None, code='', message='', request_id=''):
        self.status_code = status_code
        self.output = output
        self.code = code
        self.message = message
        self.request_id = request_id


class FakeSDK:
    """
    假 dashscope SDK：记录调用参数并返回预设响应

    这样单测能完整验证「传给 SDK 的参数」与「响应解析」，
    且不需要安装 SDK、不需要联网。
    """

    def __init__(self):
        self.reset()

    def reset(self):
        # 默认：返回一个 2048 维融合向量
        self.embed_response = FakeResponse(
            output={'embeddings': [{'index': 0, 'type': 'fusion', 'embedding': [0.01] * 2048}]}
        )
        self.vision_response = FakeResponse(
            output={'choices': [{'message': {'role': 'assistant', 'content': 'ok'}}]}
        )
        self.embed_calls = []
        self.vision_calls = []
        self.base_http_api_url = None

    def install(self):
        import sys
        import types

        sdk = types.ModuleType('dashscope')
        sdk.base_http_api_url = ''

        class MultiModalEmbedding:
            @staticmethod
            def call(**kwargs):
                fake.embed_calls.append(kwargs)
                sdk.base_http_api_url = sdk.base_http_api_url  # noqa
                return fake.embed_response

        class MultiModalConversation:
            @staticmethod
            def call(**kwargs):
                fake.vision_calls.append(kwargs)
                return fake.vision_response

        sdk.MultiModalEmbedding = MultiModalEmbedding
        sdk.MultiModalConversation = MultiModalConversation
        sdk._is_fake_sdk = True
        sys.modules['dashscope'] = sdk
        return sdk

    def reload_client(self):
        """注入假 SDK 后重新加载 providers.client"""
        import importlib
        import sys
        sys.modules.pop('providers.client', None)
        import providers.client as client_module
        return importlib.reload(client_module)

    def is_installed(self) -> bool:
        """当前 sys.modules 里的是不是本假 SDK"""
        import sys
        return sys.modules.get('dashscope') is not None and hasattr(
            sys.modules['dashscope'], '_is_fake_sdk')


fake = FakeSDK()


def test_sdk_usage():
    section('5. 走阿里官方 SDK')

    import sys
    import providers.client as client_module
    import providers.embedding as embedding_module
    import providers.vision as vision_module

    check('client 导入官方 SDK 的 MultiModalEmbedding',
          hasattr(client_module, 'MultiModalEmbedding'), '未找到')
    check('client 导入官方 SDK 的 MultiModalConversation',
          hasattr(client_module, 'MultiModalConversation'), '未找到')

    # 基址应写到 SDK 的全局变量
    with EnvSandbox('DASHSCOPE_API_KEY=sk-t\nRCLAW_EMBEDDING_BASE_URL=https://example.com/api/v1\n') as sandbox:
        client = client_module.DashScopeClient(
            api_key='sk-t', base_url='https://example.com/api/v1', timeout=10)
        check('base_url 设置到 SDK 的 base_http_api_url',
              sys.modules['dashscope'].base_http_api_url == 'https://example.com/api/v1',
              str(sys.modules['dashscope'].base_http_api_url))


def test_embedding_calls_sdk():
    section('6. embedding 调 SDK 的参数')

    from providers.embedding import CloudEmbeddingProvider

    with EnvSandbox('DASHSCOPE_API_KEY=sk-test\n') as sandbox:
        fake.reset()
        fake.install()
        client_module = fake.reload_client()
        provider = CloudEmbeddingProvider(
            sandbox.provider.load_embedding_config(),
            client=client_module.DashScopeClient('sk-test', 'https://x/api/v1', 10),
        )

        vector = provider.embed(
            [{'type': 'text', 'value': '你好世界'}],
            instruction='For retrieval',
        )

        check('返回 2048 维向量', len(vector) == 2048, str(len(vector)))
        check('只调用一次 SDK', len(fake.embed_calls) == 1, str(len(fake.embed_calls)))

        call = fake.embed_calls[0]
        check('model 传给 SDK', call.get('model') == 'qwen3-vl-embedding', str(call.get('model')))
        check('文本映射为 {"text": ...}',
              call.get('input') == [{'text': '你好世界'}],
              json.dumps(call.get('input'), ensure_ascii=False))
        check('开启融合模式', call.get('enable_fusion') is True)
        check('维度传 2048', call.get('dimension') == 2048, str(call.get('dimension')))
        check('instruction 映射为 instruct', call.get('instruct') == 'For retrieval')
        check('api_key 显式传入', call.get('api_key') == 'sk-test', str(call.get('api_key')))

        # 图片
        fake.reset()
        fake.install()
        client_module = fake.reload_client()
        provider = CloudEmbeddingProvider(
            sandbox.provider.load_embedding_config(),
            client=client_module.DashScopeClient('sk-test', 'https://x/api/v1', 10),
        )
        img_b64 = make_png_b64()
        provider.embed([{'type': 'image', 'value': img_b64}])
        image_value = fake.embed_calls[0]['input'][0]['image']
        check('图片映射为 data URL', image_value.startswith('data:image/png;base64,'), image_value[:40])

        fake.reset()
        fake.install()
        client_module = fake.reload_client()
        provider = CloudEmbeddingProvider(
            sandbox.provider.load_embedding_config(),
            client=client_module.DashScopeClient('sk-test', 'https://x/api/v1', 10),
        )
        provider.embed([{'type': 'image', 'value': f'data:image/png;base64,{img_b64}'}])
        image_value = fake.embed_calls[0]['input'][0]['image']
        check('已有 data URL 不会双重前缀', image_value.count('data:') == 1, image_value[:60])

        # 图文融合顺序
        fake.reset()
        fake.install()
        client_module = fake.reload_client()
        provider = CloudEmbeddingProvider(
            sandbox.provider.load_embedding_config(),
            client=client_module.DashScopeClient('sk-test', 'https://x/api/v1', 10),
        )
        provider.embed([{'type': 'text', 'value': '一只猫'}, {'type': 'image', 'value': img_b64}])
        contents = fake.embed_calls[0]['input']
        check('图文混合按顺序传入',
              len(contents) == 2 and 'text' in contents[0] and 'image' in contents[1],
              json.dumps(contents, ensure_ascii=False)[:120])

        check('output_dim 属性 = 2048', provider.output_dim == 2048)
        check('device 属性 = cloud', provider.device == 'cloud')
        check('max_image_count 属性', provider.max_image_count == 10, str(provider.max_image_count))


def test_embedding_response_errors():
    section('7. embedding 响应与错误映射')

    from providers.embedding import CloudEmbeddingProvider

    with EnvSandbox('DASHSCOPE_API_KEY=sk-test\n') as sandbox:
        cfg = sandbox.provider.load_embedding_config()

        # 维度不符
        fake.reset()
        fake.install()
        client_module = fake.reload_client()
        fake.embed_response = FakeResponse(
            output={'embeddings': [{'type': 'fusion', 'embedding': [0.1] * 1024}]})
        provider = CloudEmbeddingProvider(cfg, client=client_module.DashScopeClient('k', 'https://x', 10))
        raised = False
        try:
            provider.embed([{'type': 'text', 'value': 'x'}])
        except Exception as e:
            raised = '维度不符' in str(e)
        check('返回维度不符时抛错', raised)

        # SDK 鉴权失败
        fake.reset()
        fake.install()
        client_module = fake.reload_client()
        fake.embed_response = FakeResponse(
            status_code=401, code='InvalidApiKey',
            message='Invalid API-key provided.', request_id='req-401')
        provider = CloudEmbeddingProvider(cfg, client=client_module.DashScopeClient('k', 'https://x', 10))
        raised = False
        try:
            provider.embed([{'type': 'text', 'value': 'x'}])
        except Exception as e:
            msg = str(e)
            raised = 'Invalid API-key' in msg and 'code=InvalidApiKey' in msg and 'req-401' in msg
        check('SDK 401 被映射成带 code / request_id 的错误', raised)

        # 响应缺 embeddings
        fake.reset()
        fake.install()
        client_module = fake.reload_client()
        fake.embed_response = FakeResponse(output={})
        provider = CloudEmbeddingProvider(cfg, client=client_module.DashScopeClient('k', 'https://x', 10))
        raised = False
        try:
            provider.embed([{'type': 'text', 'value': 'x'}])
        except Exception as e:
            raised = 'embeddings' in str(e)
        check('响应缺 embeddings 时抛错', raised)


def test_vision_calls_sdk():
    section('8. vision 调 SDK 的参数与响应')

    from providers.vision import CloudVisionProvider
    from PIL import Image

    with EnvSandbox('DASHSCOPE_API_KEY=sk-test\n') as sandbox:
        cfg = sandbox.provider.load_vision_config()

        fake.reset()
        fake.install()
        client_module = fake.reload_client()
        provider = CloudVisionProvider(cfg, client=client_module.DashScopeClient('sk-test', 'https://x', 10))

        img = Image.new('RGB', (40, 30), (10, 120, 200))
        text = provider.vision('描述这张图', images=[img])

        check('返回 SDK 给的文本', text == 'ok', repr(text))
        check('只调用一次 SDK', len(fake.vision_calls) == 1, str(len(fake.vision_calls)))
        call = fake.vision_calls[0]
        check('model 传给 SDK', call.get('model') == 'qwen3.7-flash', str(call.get('model')))
        check('api_key 显式传入', call.get('api_key') == 'sk-test')
        check('不传 max_tokens（保持不截断）', 'max_tokens' not in call)

        messages = call.get('messages') or []
        check('messages 有 system + user', len(messages) == 2, str(len(messages)))
        check('未传 system 时使用默认视觉指令',
              'text extraction' in json.dumps(messages[0], ensure_ascii=False),
              json.dumps(messages[0], ensure_ascii=False)[:100])
        user_content = messages[1]['content']
        check('图片以 image 字段传入', 'image' in user_content[0],
              json.dumps(user_content[0], ensure_ascii=False)[:60])
        check('图片为 data URL',
              str(user_content[0].get('image', '')).startswith('data:image/jpeg;base64,'))
        check('文本在图片之后', user_content[1] == {'text': '描述这张图'})

        # 自定义 system 指令
        fake.reset()
        fake.install()
        client_module = fake.reload_client()
        provider = CloudVisionProvider(cfg, client=client_module.DashScopeClient('k', 'https://x', 10))
        provider.vision('脱敏', system_instruction='你是脱敏助手')
        sys_msg = fake.vision_calls[0]['messages'][0]
        check('自定义 system 指令生效',
              sys_msg['content'] == [{'text': '你是脱敏助手'}], json.dumps(sys_msg, ensure_ascii=False))

        # content 为分段数组
        fake.reset()
        fake.install()
        client_module = fake.reload_client()
        fake.vision_response = FakeResponse(
            output={'choices': [{'message': {'content': [{'text': '第一段'}, {'text': '第二段'}]}}]})
        provider = CloudVisionProvider(cfg, client=client_module.DashScopeClient('k', 'https://x', 10))
        check('分段 content 被拼接', provider.vision('描述') == '第一段第二段')

        # vision 鉴权失败
        fake.reset()
        fake.install()
        client_module = fake.reload_client()
        fake.vision_response = FakeResponse(
            status_code=401, code='InvalidApiKey', message='Invalid API-key provided.', request_id='req-v')
        provider = CloudVisionProvider(cfg, client=client_module.DashScopeClient('k', 'https://x', 10))
        raised = False
        try:
            provider.vision('描述')
        except Exception as e:
            raised = 'req-v' in str(e) and 'InvalidApiKey' in str(e)
        check('vision 401 被映射成带 request_id 的错误', raised)


def test_image_compression():
    section('11. 图片超限自动压缩')

    import random as _random
    from io import BytesIO as _BytesIO
    from PIL import Image as _Image

    # handlers 依赖 lancedb/pyarrow（云端建库用），这里桩掉后再导入
    import types as _types
    for _name, _attrs in (
        ('lancedb', {'connect': lambda *a, **k: None}),
        ('pyarrow', {'schema': lambda *a, **k: None, 'field': lambda *a, **k: None,
                     'list_': lambda *a, **k: None, 'float32': lambda *a, **k: None,
                     'string': lambda *a, **k: None, 'int64': lambda *a, **k: None,
                     'int32': lambda *a, **k: None, 'bool_': lambda *a, **k: None,
                     'struct': lambda *a, **k: None}),
        ('lancedb.db', {}),
    ):
        if _name not in sys.modules:
            _m = _types.ModuleType(_name)
            for _k, _v in _attrs.items():
                setattr(_m, _k, _v)
            sys.modules[_name] = _m

    from ipc.handlers import compress_image_to_limit, MAX_IMAGE_SIZE_MB

    limit = MAX_IMAGE_SIZE_MB * 1024 * 1024
    check('默认单图上限为 10MB', MAX_IMAGE_SIZE_MB == 10, str(MAX_IMAGE_SIZE_MB))

    # 1) 小图不应被重新编码（保持原样）
    small = _Image.new('RGB', (200, 150), (10, 120, 200))
    data, quality, size, reason = compress_image_to_limit(small, 2048, limit)
    check('小图不重新编码', size == (200, 150) and reason == '', f'{size} / {reason!r}')

    # 2) 分辨率超限 → 等比缩到 2048 以内
    big = _Image.new('RGB', (4000, 3000), (10, 120, 200))
    data, quality, size, reason = compress_image_to_limit(big, 2048, limit)
    check('分辨率超限被等比缩小', max(size) == 2048 and size == (2048, 1536), str(size))
    check('缩放后体积在限制内', len(data) <= limit, str(len(data)))

    # 3) 体积超限（压缩前 >10MB）→ 自动压到限制内，而不是报错
    _random.seed(42)
    noisy = _Image.new('RGB', (3000, 3000))
    noisy.putdata([(_random.randrange(256), _random.randrange(256), _random.randrange(256))
                   for _ in range(3000 * 3000)])
    buf = _BytesIO()
    noisy.save(buf, format='PNG')
    raw_size = len(buf.getvalue())
    check('测试图确实超过上限', raw_size > limit, f'{raw_size / 1024 / 1024:.1f}MB')

    data, quality, size, reason = compress_image_to_limit(noisy, 2048, limit)
    check('超限图片被压缩到限制内（不再直接拒绝）', len(data) <= limit,
          f'{len(data) / 1024 / 1024:.2f}MB')
    check('压缩留下了可读日志', bool(reason), reason)

    # 4) 仍然压不下去时给出明确报错（不静默产出垃圾图）
    raised = False
    try:
        compress_image_to_limit(noisy, 2048, 5 * 1024)
    except ValueError:
        raised = True
    check('压到极限仍超限时明确报错', raised)

    # 5) 端到端：超限图片走完整 embed 请求（handlers 压缩 → SDK 调用）
    fake.reset()
    fake.install()
    fake.reload_client()
    with EnvSandbox('DASHSCOPE_API_KEY=sk-test\n') as sandbox:
        import base64 as _b64
        from ipc.handlers import HANDLERS
        b64 = _b64.b64encode(buf.getvalue()).decode()
        result = HANDLERS['embed']({'id': 'e-img', 'type': 'embed',
                                    'contents': [{'type': 'image', 'value': b64}]})
        check('超限图片端到端不再报 too large',
              result.get('error') is None, str(result.get('error')))
        check('超限图片端到端返回 2048 维',
              result.get('dimension') == 2048, str(result.get('dimension')))
        sent = fake.embed_calls[0]['input'][0]['image']
        check('发给云端的图片已被压缩', len(sent) < raw_size,
              f'原始 {raw_size / 1024 / 1024:.1f}MB → 发送 {len(sent) / 1024 / 1024:.2f}MB')


def test_preflight():
    section('9. API Key 真实校验 preflight')

    from providers.embedding import CloudEmbeddingProvider
    from providers.vision import CloudVisionProvider

    # Key 有效
    with EnvSandbox('DASHSCOPE_API_KEY=sk-good\n') as sandbox:
        fake.reset()
        fake.install()
        client_module = fake.reload_client()
        try:
            dimension = CloudEmbeddingProvider(
                sandbox.provider.load_embedding_config(),
                client=client_module.DashScopeClient('sk-good', 'https://x', 10),
            ).preflight()
            check('preflight 通过并返回维度', dimension == 2048, str(dimension))
            check('preflight 只发一次请求', len(fake.embed_calls) == 1, str(len(fake.embed_calls)))
            check('preflight 使用最小输入（省 token）',
                  fake.embed_calls[0]['input'] == [{'text': 'ok'}],
                  json.dumps(fake.embed_calls[0]['input'], ensure_ascii=False))
        except Exception as e:
            check('preflight 通过并返回维度', False, f'{type(e).__name__}: {e}')

    # Key 无效
    with EnvSandbox('DASHSCOPE_API_KEY=sk-bad\n') as sandbox:
        fake.reset()
        fake.install()
        client_module = fake.reload_client()
        fake.embed_response = FakeResponse(
            status_code=401, code='InvalidApiKey',
            message='Invalid API-key provided.', request_id='req-bad')
        raised = False
        try:
            CloudEmbeddingProvider(
                sandbox.provider.load_embedding_config(),
                client=client_module.DashScopeClient('sk-bad', 'https://x', 10),
            ).preflight()
        except Exception as e:
            msg = str(e)
            raised = 'Invalid API-key' in msg and 'req-bad' in msg
        check('Key 无效时 preflight 抛错（含 request_id）', raised)

        raised = False
        try:
            sandbox.provider.check_startup('embedding', preflight_api=True)
        except Exception as e:
            raised = 'Invalid API-key' in str(e) or 'API Key' in str(e)
        check('check_startup 会把 Key 无效的错误冒出去', raised)

    # vision preflight
    with EnvSandbox('DASHSCOPE_API_KEY=sk-good\n') as sandbox:
        fake.reset()
        fake.install()
        client_module = fake.reload_client()
        try:
            text = CloudVisionProvider(
                sandbox.provider.load_vision_config(),
                client=client_module.DashScopeClient('sk-good', 'https://x', 10),
            ).preflight()
            check('vision preflight 返回文本', text == 'ok', repr(text))
        except Exception as e:
            check('vision preflight 返回文本', False, f'{type(e).__name__}: {e}')

    # 跳过开关
    with EnvSandbox('DASHSCOPE_API_KEY=sk-bad\nRCLAW_SKIP_PREFLIGHT=1\n') as sandbox:
        result = sandbox.provider.preflight('embedding')
        check('RCLAW_SKIP_PREFLIGHT=1 时跳过真实调用', result.get('skipped') is True, str(result))
        desc = sandbox.provider.check_startup('embedding', preflight_api=True)
        check('跳过校验时启动自检仍成功', 'qwen3-vl-embedding' in desc, desc)


def test_startup_check():
    section('10. 启动自检 check_startup')

    with EnvSandbox('') as sandbox:
        raised = False
        try:
            sandbox.provider.check_startup('embedding', preflight_api=False)
        except Exception as e:
            raised = 'API Key' in str(e)
        check('check_startup 在缺 Key 时抛错', raised)

    with EnvSandbox('DASHSCOPE_API_KEY=sk-test\n') as sandbox:
        try:
            desc = sandbox.provider.check_startup('embedding', preflight_api=False)
            check('check_startup 正常返回配置摘要', 'qwen3-vl-embedding' in desc, desc)
        except Exception as e:
            check('check_startup 正常返回配置摘要', False, str(e))

        try:
            desc = sandbox.provider.check_startup('vision', preflight_api=False)
            check('vision 自检正常', 'qwen3.7-flash' in desc, desc)
        except Exception as e:
            check('vision 自检正常', False, str(e))


# ============================================================
# 10. 真实调用（--live）
# ============================================================

def test_live():
    section('11. 真实调用检查（--live）')

    # 真实调用必须用真的 SDK
    import importlib
    import sys
    if fake.is_installed():
        sys.modules.pop('dashscope', None)
        sys.modules.pop('providers.client', None)
        importlib.import_module('providers.client')
        if fake.is_installed():
            print('  ⏭️  未安装 dashscope SDK，跳过真实调用：pip install dashscope')
            return

    import utils.provider as provider

    print(f'  embedding: {provider.describe("embedding")}')
    print(f'  vision:    {provider.describe("vision")}')

    try:
        from providers.embedding import CloudEmbeddingProvider
        p = CloudEmbeddingProvider(provider.load_embedding_config())
        vector = p.embed([{'type': 'text', 'value': 'RClaw SaaS provider 自检'}])
        check('真实 embedding 返回 2048 维向量', len(vector) == 2048, str(len(vector)))
    except Exception as e:
        check('真实 embedding 调用', False, f'{type(e).__name__}: {e}')

    try:
        from providers.vision import CloudVisionProvider
        p = CloudVisionProvider(provider.load_vision_config())
        text = p.vision('只回复两个字：你好')
        check('真实 vision 调用返回文本', bool(text), repr(text)[:120])
    except Exception as e:
        check('真实 vision 调用', False, f'{type(e).__name__}: {e}')


# ============================================================
# 入口
# ============================================================

def main():
    live = '--live' in sys.argv

    # 真实 dashscope 未安装时，先注入假 SDK，保证业务模块能导入
    import importlib.util
    if importlib.util.find_spec('dashscope') is None:
        fake.install()
        print('[提示] 未安装 dashscope SDK，已用假 SDK 做离线检查')
    else:
        fake.install()  # 统一用假 SDK 跑离线用例；--live 时会换成真实调用
        print('[提示] 已安装 dashscope SDK（离线用例仍使用假 SDK）')

    print('RClaw-SaaS 云端 provider 自检')
    print(f'Python: {sys.version.split()[0]}')
    print(f'项目根目录: {_ROOT}')
    print(f'模式: {"真实调用（--live）" if live else "离线检查"}')

    test_cloud_only()
    test_env_defaults()
    test_env_cloud()
    test_env_invalid()
    test_sdk_usage()
    test_embedding_calls_sdk()
    test_embedding_response_errors()
    test_vision_calls_sdk()
    test_image_compression()
    test_preflight()
    test_startup_check()

    if live:
        test_live()

    section('结果')
    print(f'  通过: {len(_PASSED)}')
    print(f'  失败: {len(_FAILED)}')
    if _FAILED:
        for item in _FAILED:
            print(f'    ❌ {item}')
        return 1

    print('  🎉 全部通过')
    return 0


if __name__ == '__main__':
    sys.exit(main())
