# -*- coding: utf-8 -*-
"""
模型服务真实联调测试（provider 直调 + 文件 IPC 往返）

============================================================
这个文件测什么
============================================================

  A. 离线契约（不需要网络 / 不需要 API Key，用假 Key 走配置校验）
     - health / health_vision handler 的响应契约
     - embed / vision handler 的参数校验与超限拒绝
     - create_agent handler 的鉴权与参数校验

  B. 真实调用（会花极少量钱：百炼 API，每次几百 token）
     - provider 层直调 embed（文本 / 图片）：维度 2048、float 列表、非全零、稳定可复现
     - provider 层直调 vision：小图 → 非空文本
     - IPC 往返：起 main.py worker（embedding / vision 两个进程类型），
       写请求 JSON 文件 → 轮询响应 JSON 文件
     - create_agent 全链路（复制模板 LanceDB + 4 条配置向量化 + wizard_data）

============================================================
怎么跑
============================================================

  只跑离线部分（默认，安全）：
      ModelIPCService/.venv/bin/python -m pytest ModelIPCService -q

  跑全部（含真实 API 调用，需要仓库根 .env 里有 DASHSCOPE_API_KEY）：
      RCLAW_TEST_LIVE=1 ModelIPCService/.venv/bin/python -m pytest ModelIPCService -q

  IPC 测试会在 pytest 的 tmp_path 里造一个隔离的 SCRIPT_DIR
  （utils/config.py 的路径全部基于 os.getcwd()），因此**不会碰**仓库里的
  store/ data/ groups/ 真实数据。local 版额外需要 vector-models 软链。

============================================================
注意
============================================================

  本文件只读生产代码，不修改 ModelIPCService/** 下任何生产文件。
"""

import base64
import io
import json
import math
import os
import shutil
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

import pytest

SERVICE_ROOT = Path(__file__).resolve().parents[1]
REPO_ROOT = SERVICE_ROOT.parent
if str(SERVICE_ROOT) not in sys.path:
    sys.path.insert(0, str(SERVICE_ROOT))

# ============================================================
# 开关与前置条件
# ============================================================

_TRUTHY = ('1', 'true', 'yes', 'on')
LIVE = os.environ.get('RCLAW_TEST_LIVE', '').strip().lower() in _TRUTHY


def _env_file_value(key: str) -> str:
    """从仓库根 .env 读一个键（不打印值）"""
    env_path = REPO_ROOT / '.env'
    if not env_path.exists():
        return ''
    for line in env_path.read_text(encoding='utf-8').splitlines():
        line = line.strip()
        if not line or line.startswith('#') or '=' not in line:
            continue
        k, v = line.split('=', 1)
        if k.strip() == key:
            return v.strip().strip('"').strip("'")
    return ''


DASHSCOPE_KEY = (os.environ.get('DASHSCOPE_API_KEY') or '').strip() \
    or _env_file_value('DASHSCOPE_API_KEY')

skip_no_live = pytest.mark.skipif(
    not LIVE,
    reason='真实调用需显式开启：RCLAW_TEST_LIVE=1（会调用阿里云百炼，产生少量费用）',
)
skip_no_key = pytest.mark.skipif(
    not DASHSCOPE_KEY,
    reason='未找到 DASHSCOPE_API_KEY（仓库根 .env 或环境变量），无法做真实调用',
)

# ============================================================
# 冻结二进制（宿主真正启动的是它，不是源码）
# ============================================================
# src/channels/internalUtils/initModelService.ts 里 spawn 的是
#   <repo>/dist/model-ipc-service/model-ipc-service
# PyInstaller onedir 包会把应用模块以 .py 形式放在 _internal/ 下，
# 所以可以直接和源码逐字节对比，判断二进制是否落后于源码。

FROZEN_BINARY = REPO_ROOT / 'dist' / 'model-ipc-service' / 'model-ipc-service'
FROZEN_INTERNAL = REPO_ROOT / 'dist' / 'model-ipc-service' / '_internal'
FROZEN_MODULES = (
    'ipc/worker.py',
    'ipc/handlers.py',
    'utils/config.py',
    'utils/provider.py',
    'models/qwen3_vl_embedding.py',
    'models/qwen3_5_instruct.py',
)


def _stale_frozen_modules():
    """返回与源码不一致的冻结模块（缺失的跳过：不同版本项目布局本就不同）"""
    stale = []
    for rel in FROZEN_MODULES:
        src = SERVICE_ROOT / rel
        frozen = FROZEN_INTERNAL / rel
        if not src.exists() or not frozen.exists():
            continue
        if src.read_bytes() != frozen.read_bytes():
            stale.append(rel)
    return stale


# ============================================================
# 公共工具
# ============================================================

def tiny_png_bytes(size: int = 64) -> bytes:
    """造一张小 PNG：白底 + 中间黑色方块（对视觉模型足够可辨）"""
    from PIL import Image, ImageDraw

    img = Image.new('RGB', (size, size), 'white')
    draw = ImageDraw.Draw(img)
    m = size // 4
    draw.rectangle([m, m, size - m, size - m], fill='black')
    buf = io.BytesIO()
    img.save(buf, format='PNG')
    return buf.getvalue()


def tiny_png_b64(size: int = 64) -> str:
    return base64.b64encode(tiny_png_bytes(size)).decode('ascii')


def cosine(a, b) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    return dot / (na * nb)


@pytest.fixture()
def provider_env(monkeypatch):
    """
    给 provider/handler 层测试准备环境：
      - 有真 Key 时用真 Key；没有时用假 Key（只跑离线契约，不联网）
      - 每个用例前后都清掉单例，避免假 Key 的 provider 泄漏到后面的真实调用用例
    """
    if DASHSCOPE_KEY:
        monkeypatch.setenv('DASHSCOPE_API_KEY', DASHSCOPE_KEY)
    else:
        monkeypatch.setenv('DASHSCOPE_API_KEY', 'sk-offline-dummy-contract-test')
    monkeypatch.delenv('RCLAW_EMBEDDING_API_KEY', raising=False)
    monkeypatch.delenv('RCLAW_VISION_API_KEY', raising=False)

    import models.qwen3_vl_embedding as emb_mod
    import models.qwen3_5_instruct as vis_mod

    emb_mod.Qwen3VLEmbedding.cleanup()
    vis_mod.Qwen35InstructModel.cleanup()
    yield
    emb_mod.Qwen3VLEmbedding.cleanup()
    vis_mod.Qwen35InstructModel.cleanup()


# ============================================================
# A. 离线契约：handler 层
# ============================================================

def test_health_handler_contract(provider_env):
    """health 响应必须带上：status/model_loaded/dimension=2048/device/provider/model"""
    from ipc.handlers import handle_health

    resp = handle_health({'id': 'h1', 'type': 'health'})

    assert resp['id'] == 'h1'
    assert resp['status'] == 'ok', resp
    assert resp['model_loaded'] is True
    assert resp['dimension'] == 2048
    assert resp['device'] == 'cloud'
    assert resp['provider'] == 'dashscope'
    assert resp['model']
    assert resp['max_images'] >= 1


def test_health_vision_handler_contract(provider_env):
    """vision 进程的 health 走 handle_health_vision（不加载 embedding）"""
    from ipc.handlers import handle_health_vision

    resp = handle_health_vision({'id': 'hv1', 'type': 'health'})

    assert resp['status'] == 'ok', resp
    assert resp['model_loaded'] is True
    assert resp['device'] == 'cloud'
    assert resp['provider'] == 'dashscope'
    assert resp['model']


def test_embed_handler_rejects_empty_contents(provider_env):
    from ipc.handlers import handle_embed

    resp = handle_embed({'id': 'e0', 'type': 'embed', 'contents': []})

    assert resp['vector'] is None
    assert resp['dimension'] == 0
    assert 'contents is required' in resp['error']


def test_embed_handler_rejects_too_many_images(provider_env):
    """图片数量超限必须在调用云端之前被拒绝"""
    from ipc.handlers import handle_embed

    contents = [{'type': 'image', 'value': tiny_png_b64()} for _ in range(11)]
    resp = handle_embed({'id': 'e11', 'type': 'embed', 'contents': contents})

    assert resp['vector'] is None
    assert 'Too many images' in resp['error']


def test_vision_handler_requires_prompt(provider_env):
    from ipc.handlers import handle_vision

    resp = handle_vision({'id': 'v0', 'type': 'vision', 'images': [tiny_png_b64()]})

    assert resp['text'] == ''
    assert resp['error'] == 'prompt is required'


def test_vision_handler_rejects_too_many_images(provider_env):
    from ipc.handlers import handle_vision

    resp = handle_vision({
        'id': 'v11',
        'type': 'vision',
        'prompt': '描述',
        'images': [tiny_png_b64() for _ in range(11)],
    })

    assert resp['text'] == ''
    assert 'Too many images' in resp['error']


def test_create_agent_requires_caller_jid(provider_env):
    from ipc.handlers import handle_create_agent

    resp = handle_create_agent({'id': 'c0', 'type': 'create_agent', 'jid': 'x'})

    assert resp['success'] is False
    assert 'caller_jid is required' in resp['error']


def test_create_agent_rejects_non_main_agent(provider_env, tmp_path, monkeypatch):
    """非主 Agent 的请求必须被拒绝（且不产生任何目录）"""
    import db.sqlite as sqlite_mod
    from ipc.handlers import handle_create_agent

    messages = tmp_path / 'messages.db'
    conn = sqlite3.connect(messages)
    conn.execute('CREATE TABLE registered_groups (jid TEXT PRIMARY KEY, is_main INTEGER)')
    conn.execute("INSERT INTO registered_groups VALUES ('sub-agent', 0)")
    conn.commit()
    conn.close()
    monkeypatch.setattr(sqlite_mod, 'DB_PATH', str(messages))

    groups_dir = tmp_path / 'groups'
    monkeypatch.setattr('agent.creator.GROUPS_DIR', str(groups_dir))

    resp = handle_create_agent({
        'id': 'c1',
        'type': 'create_agent',
        'caller_jid': 'sub-agent',
        'jid': 'finance',
        'name': '财务助手',
        'claude': '你是财务助手',
        'model': {'provider': 'deepseek', 'apiKey': 'sk-x', 'model': 'deepseek-chat'},
    })

    assert resp['success'] is False
    assert '不是主 Agent' in resp['error']
    assert not groups_dir.exists()


def test_create_agent_requires_complete_model_config(provider_env, tmp_path, monkeypatch):
    """主 Agent 发起但模型配置不全 → 拒绝，且不落任何目录"""
    import db.sqlite as sqlite_mod
    from ipc.handlers import handle_create_agent

    messages = tmp_path / 'messages.db'
    conn = sqlite3.connect(messages)
    conn.execute('CREATE TABLE registered_groups (jid TEXT PRIMARY KEY, is_main INTEGER)')
    conn.execute("INSERT INTO registered_groups VALUES ('main-agent', 1)")
    conn.commit()
    conn.close()
    monkeypatch.setattr(sqlite_mod, 'DB_PATH', str(messages))

    groups_dir = tmp_path / 'groups'
    monkeypatch.setattr('agent.creator.GROUPS_DIR', str(groups_dir))

    resp = handle_create_agent({
        'id': 'c2',
        'type': 'create_agent',
        'caller_jid': 'main-agent',
        'jid': 'finance',
        'name': '财务助手',
        'model': {'provider': '', 'apiKey': '', 'model': ''},
    })

    assert resp['success'] is False
    assert 'Incomplete agent configuration' in resp['error']
    assert not groups_dir.exists()


def test_create_agent_rejects_invalid_jid(provider_env, tmp_path, monkeypatch):
    """非法目录名必须被拒绝（防目录穿越）"""
    import db.sqlite as sqlite_mod
    from ipc.handlers import handle_create_agent

    messages = tmp_path / 'messages.db'
    conn = sqlite3.connect(messages)
    conn.execute('CREATE TABLE registered_groups (jid TEXT PRIMARY KEY, is_main INTEGER)')
    conn.execute("INSERT INTO registered_groups VALUES ('main-agent', 1)")
    conn.commit()
    conn.close()
    monkeypatch.setattr(sqlite_mod, 'DB_PATH', str(messages))
    monkeypatch.setattr('agent.creator.GROUPS_DIR', str(tmp_path / 'groups'))

    resp = handle_create_agent({
        'id': 'c3',
        'type': 'create_agent',
        'caller_jid': 'main-agent',
        'jid': '../evil',
        'name': 'x',
        'model': {'provider': 'deepseek', 'apiKey': 'sk-x', 'model': 'deepseek-chat'},
    })

    assert resp['success'] is False
    assert 'Invalid agent folder name' in resp['error']


# ============================================================
# B1. 真实调用：provider 直调
# ============================================================

@skip_no_live
@skip_no_key
def test_live_embed_provider_text(provider_env):
    """文本向量：2048 维 float 列表、非全零、同文本稳定、不同文本可分"""
    from utils import provider as provider_factory

    p = provider_factory.create_embedding_provider()

    t0 = time.time()
    v1 = p.embed([{'type': 'text', 'value': '你好，世界'}])
    ms1 = int((time.time() - t0) * 1000)

    assert len(v1) == 2048
    assert all(isinstance(x, float) for x in v1)
    assert any(x != 0.0 for x in v1)

    v2 = p.embed([{'type': 'text', 'value': '你好，世界'}])
    assert len(v2) == 2048
    assert cosine(v1, v2) > 0.999     # 云端同输入应完全一致（或近似一致）

    v3 = p.embed([{'type': 'text', 'value': 'apple banana orange 完全不同的主题'}])
    assert cosine(v1, v3) < 0.99      # 语义不同 → 不该几乎相同

    print(f'[live] embed text: dim={len(v1)} first_call={ms1}ms cosine(same)={cosine(v1, v2):.6f} '
          f'cosine(diff)={cosine(v1, v3):.6f}')


@skip_no_live
@skip_no_key
def test_live_embed_provider_image(provider_env):
    """图片向量：小图也能拿到 2048 维向量"""
    from PIL import Image

    from utils import provider as provider_factory

    p = provider_factory.create_embedding_provider()
    img = Image.open(io.BytesIO(tiny_png_bytes()))
    vec = p.embed([{'type': 'image', 'value': tiny_png_b64()}])

    assert len(vec) == 2048
    assert any(x != 0.0 for x in vec)
    print(f'[live] embed image: size={img.size} dim={len(vec)}')


@skip_no_live
@skip_no_key
def test_live_vision_provider(provider_env):
    """视觉理解：小图 + 短 prompt → 非空文本"""
    from PIL import Image

    from utils import provider as provider_factory

    p = provider_factory.create_vision_provider()

    t0 = time.time()
    text = p.vision(
        prompt='用不超过10个字描述图片内容',
        images=[Image.open(io.BytesIO(tiny_png_bytes()))],
    )
    ms = int((time.time() - t0) * 1000)

    assert isinstance(text, str)
    assert text.strip() != ''
    print(f'[live] vision: {ms}ms text={text!r}')


# ============================================================
# B2. 真实调用：文件 IPC 往返（起真 worker 子进程）
# ============================================================

def _start_worker(tmp_path: Path, service_type: str) -> subprocess.Popen:
    """
    在隔离的 SCRIPT_DIR（tmp_path）里起 main.py worker

    utils/config.py 的所有路径 = os.getcwd()，所以 cwd=tmp_path 即完全隔离：
        <tmp>/data/ipc/...   ← IPC 根
        <tmp>/.env           ← 不存在，因此 Key 只能走环境变量
    """
    (tmp_path / 'data').mkdir(parents=True, exist_ok=True)

    env = dict(os.environ)
    env['PYTHONPATH'] = str(SERVICE_ROOT)
    env['PYTHONUNBUFFERED'] = '1'
    # 没有真 Key 时给一个假 Key：provider 只做「非空校验」，不联网就能起来，
    # 这样 IPC 协议本身（health / 未知类型）无需付费也能测。
    env['DASHSCOPE_API_KEY'] = DASHSCOPE_KEY or 'sk-offline-dummy-contract-test'
    env['RCLAW_SKIP_PREFLIGHT'] = '1'      # 真实调用由用例自己发起，不在启动时重复花钱
    for k in ('RCLAW_EMBEDDING_API_KEY', 'RCLAW_VISION_API_KEY'):
        env.pop(k, None)

    log_file = open(tmp_path / f'worker-{service_type}.log', 'w', encoding='utf-8')
    proc = subprocess.Popen(
        [sys.executable, str(SERVICE_ROOT / 'main.py'), '--service-type', service_type],
        cwd=str(tmp_path),
        env=env,
        stdout=log_file,
        stderr=subprocess.STDOUT,
    )
    proc._rclaw_log = log_file
    proc._rclaw_log_path = tmp_path / f'worker-{service_type}.log'
    return proc


def _stop_worker(proc: subprocess.Popen) -> None:
    try:
        proc.terminate()
        proc.wait(timeout=15)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass
    finally:
        try:
            proc._rclaw_log.close()
        except Exception:
            pass


def _worker_log(proc: subprocess.Popen) -> str:
    try:
        return proc._rclaw_log_path.read_text(encoding='utf-8', errors='replace')[-4000:]
    except Exception:
        return '<无法读取 worker 日志>'


def _wait_for_log(proc: subprocess.Popen, needle: str, timeout: float) -> str:
    """等日志里出现某句话（或进程退出），返回当前日志全文"""
    deadline = time.time() + timeout
    text = ''
    while time.time() < deadline:
        try:
            text = proc._rclaw_log_path.read_text(encoding='utf-8', errors='replace')
        except Exception:
            text = ''
        if needle in text or proc.poll() is not None:
            return text
        time.sleep(0.3)
    return text


def _spawn_main(tmp_path: Path, args, env_overrides: dict):
    """直接跑 main.py（用于启动/自检路径测试），日志写到 tmp"""
    env = dict(os.environ)
    env['PYTHONPATH'] = str(SERVICE_ROOT)
    env['PYTHONUNBUFFERED'] = '1'
    env.update(env_overrides)

    log_file = open(tmp_path / 'main.log', 'w', encoding='utf-8')
    proc = subprocess.Popen(
        [sys.executable, str(SERVICE_ROOT / 'main.py')] + list(args),
        cwd=str(tmp_path), env=env,
        stdout=log_file, stderr=subprocess.STDOUT,
    )
    proc._rclaw_log = log_file
    proc._rclaw_log_path = tmp_path / 'main.log'
    return proc


def test_startup_requires_service_type(tmp_path):
    """不带 --service-type 必须立刻退出 1（宁可起不来，也不要起一半）"""
    proc = _spawn_main(tmp_path, [], {})
    try:
        out = _wait_for_log(proc, '缺少 --service-type', timeout=30)
        proc.wait(timeout=30)
        assert proc.returncode == 1
        assert '缺少 --service-type' in out
    finally:
        _stop_worker(proc)


@skip_no_live
@skip_no_key
def test_startup_preflight_ok_live(tmp_path):
    """真 Key：启动自检应真实调用一次并打印「API Key 校验通过」"""
    proc = _spawn_main(tmp_path, ['--service-type', 'embedding'],
                       {'DASHSCOPE_API_KEY': DASHSCOPE_KEY})
    try:
        out = _wait_for_log(proc, '模型服务已就绪', timeout=90)
        assert 'API Key 校验通过' in out, out[-2000:]
        assert '模型服务已就绪' in out, out[-2000:]
        assert 'IPC 基础目录' in out
    finally:
        _stop_worker(proc)


@skip_no_live
def test_startup_fails_fast_with_invalid_key(tmp_path):
    """假 Key：启动自检必须失败并 exit 1（不能「起来了但每次都失败」）"""
    proc = _spawn_main(tmp_path, ['--service-type', 'embedding'],
                       {'DASHSCOPE_API_KEY': 'sk-invalid-key-for-test'})
    try:
        out = _wait_for_log(proc, '启动自检失败', timeout=90)
        proc.wait(timeout=90)
        assert proc.returncode == 1, out[-2000:]
        assert '启动自检失败' in out, out[-2000:]
        assert 'InvalidApiKey' in out or 'Invalid API-key' in out or '401' in out
    finally:
        _stop_worker(proc)


def _ipc_request(proc, tmp_path: Path, agent: str, service: str, req: dict, timeout: float):
    """写请求文件 → 轮询响应文件（生产协议：JSON 文件 + 原子 rename）"""
    req_dir = tmp_path / 'data' / 'ipc' / agent / service / 'requests'
    resp_dir = tmp_path / 'data' / 'ipc' / agent / service / 'responses'
    req_dir.mkdir(parents=True, exist_ok=True)

    req_id = req['id']
    (req_dir / f'{req_id}.json').write_text(json.dumps(req, ensure_ascii=False), encoding='utf-8')

    resp_file = resp_dir / f'{req_id}.json'
    deadline = time.time() + timeout
    while time.time() < deadline:
        if resp_file.exists():
            data = json.loads(resp_file.read_text(encoding='utf-8'))
            assert data.get('id') == req_id
            return data
        if proc.poll() is not None:
            raise AssertionError(
                f'worker 提前退出（exit={proc.returncode}），日志尾部：\n{_worker_log(proc)}'
            )
        time.sleep(0.2)

    raise AssertionError(
        f'等待响应超时 {timeout}s：{resp_file}\nworker 日志尾部：\n{_worker_log(proc)}'
    )


@skip_no_live
@skip_no_key
def test_ipc_roundtrip_embedding_service(tmp_path):
    """embedding worker：health → embed（文本）→ embed（图片）"""
    proc = _start_worker(tmp_path, 'embedding')
    try:
        health = _ipc_request(proc, tmp_path, 'agent-a', 'embedding',
                              {'id': 'health-1', 'type': 'health'}, timeout=60)
        assert health['status'] == 'ok', health
        assert health['dimension'] == 2048
        assert health['provider'] == 'dashscope'
        assert health['device'] == 'cloud'

        t0 = time.time()
        emb = _ipc_request(proc, tmp_path, 'agent-a', 'embedding',
                           {'id': 'embed-1', 'type': 'embed',
                            'contents': [{'type': 'text', 'value': '你好，世界'}]},
                           timeout=120)
        ms = int((time.time() - t0) * 1000)

        assert emb['error'] is None, emb
        assert emb['dimension'] == 2048
        assert len(emb['vector']) == 2048
        assert any(x != 0.0 for x in emb['vector'])
        assert emb['elapsed_ms'] > 0
        print(f'[live] IPC embed text: dim={len(emb["vector"])} roundtrip={ms}ms '
              f'handler={emb["elapsed_ms"]}ms')

        emb_img = _ipc_request(proc, tmp_path, 'agent-a', 'embedding',
                               {'id': 'embed-2', 'type': 'embed',
                                'contents': [{'type': 'image', 'value': tiny_png_b64()}]},
                               timeout=120)
        assert emb_img['error'] is None, emb_img
        assert emb_img['dimension'] == 2048
        assert len(emb_img['vector']) == 2048
    finally:
        _stop_worker(proc)


@skip_no_live
@skip_no_key
def test_ipc_roundtrip_vision_service(tmp_path):
    """vision worker：health（vision 版）→ vision（小图）"""
    proc = _start_worker(tmp_path, 'vision')
    try:
        health = _ipc_request(proc, tmp_path, 'agent-b', 'vision',
                              {'id': 'health-1', 'type': 'health'}, timeout=60)
        assert health['status'] == 'ok', health
        assert health['provider'] == 'dashscope'
        assert health['device'] == 'cloud'

        t0 = time.time()
        vis = _ipc_request(proc, tmp_path, 'agent-b', 'vision',
                           {'id': 'vision-1', 'type': 'vision',
                            'prompt': '用不超过10个字描述图片内容',
                            'images': [tiny_png_b64()]},
                           timeout=180)
        ms = int((time.time() - t0) * 1000)

        assert vis['error'] is None, vis
        assert isinstance(vis['text'], str)
        assert vis['text'].strip() != ''
        print(f'[live] IPC vision: roundtrip={ms}ms text={vis["text"]!r}')
    finally:
        _stop_worker(proc)


def test_frozen_binary_matches_source():
    """
    宿主启动的是 dist 下的冻结二进制，它必须和源码一致

    不一致 → xfail（不是源码缺陷，而是「忘了重新打包」的部署缺陷），
    并在报告里明确列出落后的模块。
    """
    if not FROZEN_BINARY.exists():
        pytest.skip(f'未找到冻结二进制：{FROZEN_BINARY}')
    stale = _stale_frozen_modules()
    if stale:
        pytest.xfail(
            'dist 二进制落后于源码（宿主机实际运行的是它，需重跑 '
            'ModelIPCService/model-build.sh）：' + ', '.join(stale)
        )


@pytest.mark.parametrize('service_type,agent,service', [
    ('embedding', 'agent-off-emb', 'embedding'),
    ('vision', 'agent-off-vis', 'vision'),
])
def test_ipc_health_offline(tmp_path, service_type, agent, service):
    """
    纯离线 IPC 往返：起真 worker → 写 health 请求文件 → 读响应文件

    不需要 API Key、不联网：provider 初始化只校验「Key 非空」，
    health handler 不做任何推理。
    """
    proc = _start_worker(tmp_path, service_type)
    try:
        health = _ipc_request(proc, tmp_path, agent, service,
                              {'id': 'health-x', 'type': 'health'}, timeout=60)
        assert health['status'] == 'ok', health
        assert health['model_loaded'] is True
        assert health['provider'] == 'dashscope'
        assert health['device'] == 'cloud'
        if service_type == 'embedding':
            assert health['dimension'] == 2048
    finally:
        _stop_worker(proc)


def test_ipc_unknown_request_type_returns_error(tmp_path):
    """未知请求类型必须回一个 error 响应（容器侧是死等响应文件的）"""
    proc = _start_worker(tmp_path, 'embedding')
    try:
        resp = _ipc_request(proc, tmp_path, 'agent-c', 'embedding',
                            {'id': 'bogus-1', 'type': 'no_such_type'}, timeout=60)
        assert 'error' in resp
        assert 'Unknown request type' in resp['error']
    finally:
        _stop_worker(proc)


def _start_frozen_binary(tmp_path: Path, service_type: str) -> subprocess.Popen:
    """起 dist 下的冻结二进制（production 路径），流程与 _start_worker 一致"""
    (tmp_path / 'data').mkdir(parents=True, exist_ok=True)

    env = dict(os.environ)
    env['PYTHONUNBUFFERED'] = '1'
    env['DASHSCOPE_API_KEY'] = DASHSCOPE_KEY
    env['RCLAW_SKIP_PREFLIGHT'] = '1'
    for k in ('RCLAW_EMBEDDING_API_KEY', 'RCLAW_VISION_API_KEY'):
        env.pop(k, None)

    log_file = open(tmp_path / f'frozen-{service_type}.log', 'w', encoding='utf-8')
    proc = subprocess.Popen(
        [str(FROZEN_BINARY), '--service-type', service_type],
        cwd=str(tmp_path), env=env,
        stdout=log_file, stderr=subprocess.STDOUT,
    )
    proc._rclaw_log = log_file
    proc._rclaw_log_path = tmp_path / f'frozen-{service_type}.log'
    return proc


@skip_no_live
@skip_no_key
def test_ipc_frozen_binary_embedding(tmp_path):
    """production 路径：宿主 spawn 的冻结二进制能回应 health 并完成一次真实 embed"""
    if not FROZEN_BINARY.exists():
        pytest.skip(f'未找到冻结二进制：{FROZEN_BINARY}')

    proc = _start_frozen_binary(tmp_path, 'embedding')
    try:
        health = _ipc_request(proc, tmp_path, 'agent-bin', 'embedding',
                              {'id': 'health-bin', 'type': 'health'}, timeout=120)
        assert health['status'] == 'ok', health
        assert health['dimension'] == 2048

        emb = _ipc_request(proc, tmp_path, 'agent-bin', 'embedding',
                           {'id': 'embed-bin', 'type': 'embed',
                            'contents': [{'type': 'text', 'value': '你好，世界'}]},
                           timeout=180)
        assert emb['error'] is None, emb
        assert len(emb['vector']) == 2048
        print(f'[live] 冻结二进制 embed: dim={len(emb["vector"])} handler={emb["elapsed_ms"]}ms')
    finally:
        _stop_worker(proc)


# ============================================================
# B3. 真实调用：create_agent 全链路（隔离目录 + 复制模板库）
# ============================================================

@skip_no_live
@skip_no_key
def test_live_create_agent_happy_path(provider_env, tmp_path, monkeypatch):
    """
    create_agent 全链路：
      校验主 Agent → 建目录 → 复制模板 LanceDB → 4 条配置向量化 → 写 wizard_data

    全程 monkeypatch 到 tmp_path，绝不碰仓库里的 store/ groups/ lancedb_template/。
    """
    import db.lancedb as lancedb_mod
    import db.sqlite as sqlite_mod
    from ipc.handlers import handle_create_agent

    messages = tmp_path / 'messages.db'
    conn = sqlite3.connect(messages)
    conn.execute('CREATE TABLE registered_groups (jid TEXT PRIMARY KEY, is_main INTEGER)')
    conn.execute("INSERT INTO registered_groups VALUES ('main-agent', 1)")
    conn.commit()
    conn.close()

    users = tmp_path / 'local-users.db'
    conn = sqlite3.connect(users)
    conn.execute('CREATE TABLE users (id TEXT PRIMARY KEY, wizard_data TEXT)')
    conn.execute("INSERT INTO users VALUES ('u1', ?)",
                 (json.dumps({'agents': {'main-agent': {'isMain': True}}}),))
    conn.commit()
    conn.close()

    template_src = REPO_ROOT / 'lancedb_template' / 'memory.lance'
    assert template_src.exists(), f'模板库不存在: {template_src}'
    template_dst = tmp_path / 'lancedb_template' / 'memory.lance'
    template_dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(template_src, template_dst)

    groups_dir = tmp_path / 'groups'
    monkeypatch.setattr(sqlite_mod, 'DB_PATH', str(messages))
    monkeypatch.setattr(sqlite_mod, 'LOCAL_DB_PATH', str(users))
    monkeypatch.setattr(lancedb_mod, 'TEMPLATE_DB_PATH', str(template_dst))
    monkeypatch.setattr('agent.creator.GROUPS_DIR', str(groups_dir))

    t0 = time.time()
    resp = handle_create_agent({
        'id': 'ca-1',
        'type': 'create_agent',
        'caller_jid': 'main-agent',
        'jid': 'finance-agent',
        'name': '财务助手',
        'claude': '你是财务助手',
        'memory': '用户偏好用表格',
        'rules': '不要臆造数据',
        'soul': '严谨、简洁',
        'model': {'provider': 'deepseek', 'apiKey': 'sk-test', 'model': 'deepseek-chat',
                  'baseUrl': '', 'temperature': 0.7, 'maxTokens': 4096},
    })
    ms = int((time.time() - t0) * 1000)

    assert resp['success'] is True, resp
    assert resp['jid'] == 'finance-agent'

    agent_dir = groups_dir / 'finance-agent'
    assert (agent_dir / 'CLAUDE.md').read_text(encoding='utf-8') == '你是财务助手'
    assert (agent_dir / 'memory.lance').is_dir()

    # wizard_data 被写上
    conn = sqlite3.connect(users)
    wizard = json.loads(conn.execute("SELECT wizard_data FROM users WHERE id='u1'").fetchone()[0])
    conn.close()
    assert 'finance-agent' in wizard['agents']

    # memories 表的 4 条配置记录被替换成真实内容（且向量维度 = 2048）
    import lancedb
    db = lancedb.connect(str(agent_dir / 'memory.lance'))
    rows = db.open_table('memories').to_arrow().to_pylist()
    by_id = {r['id']: r for r in rows}
    for name, content in (('claude', '你是财务助手'), ('memory', '用户偏好用表格'),
                          ('rules', '不要臆造数据'), ('soul', '严谨、简洁')):
        rid = f'config-{name}'
        assert rid in by_id, f'缺少 {rid}，实际 id={sorted(by_id)}'
        assert by_id[rid]['text'] == f'# 文件: {name.upper()}.md\n\n{content}'
        assert len(by_id[rid]['vector']) == 2048

    print(f'[live] create_agent: {ms}ms，memories 行数={len(rows)}')
