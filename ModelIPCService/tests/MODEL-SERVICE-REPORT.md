# 模型服务（ModelIPCService）真测报告 —— RClaw-saas-mac

- 被测：`/Users/sept/workspace/Back/CloudModelVersion/RClaw-saas-mac/ModelIPCService`（纯云端版）
- 方式：**provider 直调 + 真文件 IPC 往返（起真 worker 子进程）+ production 冻结二进制**
- 环境：macOS / Apple M4 / 16 GiB；venv = `ModelIPCService/.venv`（Python 3.14.5）；dashscope 1.27.7、Pillow 12.3.0、lancedb 0.39.0、numpy 2.5.3、pydantic 2.13.5
- 凭据：仓库根 `.env` 的 `DASHSCOPE_API_KEY`（未打印）
- 铁律遵守：**未改任何生产文件**；只新增 `ModelIPCService/tests/test_model_service_live.py` 与本报告；未 commit、未同步副本

---

## 0. 结论（一句话）

**saas 版模型服务可用**：`embed` / `vision` / `health` / `create_agent` 四类请求在真实百炼调用与真实 IPC 往返下全部通过（离线 40 passed / 9 skipped，真跑 49 passed）。
唯一实质缺陷是**云端超时配置 `RCLAW_CLOUD_TIMEOUT` 是死配置**（见缺陷 S1），其余为文档/契约层面的不一致。

---

## 1. 跑了什么 / 结果

### 1.1 health 与启动（IPC 往返）

| # | 检查 | 命令 / 方式 | 结果 |
|---|------|------------|------|
| 1 | 启动参数校验 | `main.py`（不带 `--service-type`，cwd=临时目录） | ✅ exit=1，日志 `缺少 --service-type 参数，必须指定服务类型` |
| 2 | 启动自检（真 Key） | `main.py --service-type embedding`（preflight 开） | ✅ `embedding API Key 校验通过（真实调用 354ms，返回维度 2048）` → `模型服务已就绪`，日志打印 `IPC 基础目录: <cwd>/data/ipc` |
| 3 | 启动自检（假 Key，fail-fast） | `DASHSCOPE_API_KEY=sk-invalid-key-for-test main.py --service-type embedding` | ✅ exit=1，`启动自检失败: ProviderError: Invalid API-key provided. | http_status=401 | code=InvalidApiKey` |
| 4 | IPC health（embedding worker） | `test_ipc_health_offline[embedding]` + `test_ipc_roundtrip_embedding_service` | ✅ `status=ok, model_loaded=true, dimension=2048, provider=dashscope, device=cloud, max_images=10` |
| 5 | IPC health（vision worker） | `test_ipc_health_offline[vision]` / `test_ipc_roundtrip_vision_service` | ✅ `status=ok, model_loaded=true, provider=dashscope, device=cloud, model=qwen3.7-flash`（走 `handle_health_vision`，不触发 embedding） |
| 6 | health handler 契约 | 直调 `handle_health` / `handle_health_vision` | ✅ 字段与 docstring 一致（dimension/device/provider/model/max_images） |
| 7 | 未知请求类型 | 写 `{"type":"no_such_type"}` 到 IPC | ✅ 回 `error: "Unknown request type: no_such_type"`（容器侧死等响应文件，必须回） |
| 8 | 冻结二进制（production 路径） | 起 `dist/model-ipc-service/model-ipc-service --service-type embedding` | ✅ health ok + 一次真实 embed（dim 2048） |

### 1.2 embed（文本 → 向量）

| 检查 | 实测 |
|------|------|
| provider 直调，文本 `你好，世界` | ✅ 维度 **2048**、元素均为 `float`、非全零、首次调用 331ms |
| 同文本两次调用 | ✅ **完全一致**（`cosine = 1.000000`，`identical=True`），第二次 153ms |
| 不同文本（`apple banana orange…`） | ✅ `cosine = 0.393606`（可区分，不是常数向量） |
| provider 直调，图片（64×64 PNG） | ✅ 维度 2048、非全零 |
| IPC 往返（worker），文本 | ✅ `error=null`、`dimension=2048`、`len(vector)=2048`、roundtrip 1229ms（handler 247ms） |
| IPC 往返（worker），图片 | ✅ `len(vector)=2048` |
| 超限/非法输入 | ✅ 空 `contents` → `contents is required…`；11 张图（上限 10）→ `Too many images: got 11, max 10` |

### 1.3 vision（图片 → 文本）

| 检查 | 实测 |
|------|------|
| provider 直调：白底黑方块 64×64 + `用不超过10个字描述图片内容` | ✅ 返回 `'一个黑色的正方形'`（7.2s） |
| IPC 往返（vision worker） | ✅ `error=null`、`text='黑色正方形'`、roundtrip 3456ms |
| prompt 缺失 | ✅ `error='prompt is required'` |
| 11 张图（上限 10） | ✅ `Too many images…`（调用云端之前就拒绝） |

### 1.4 create_agent（隔离临时库）

| 检查 | 实测 |
|------|------|
| `caller_jid` 缺失 | ✅ `error='caller_jid is required'` |
| 非主 Agent | ✅ `不是主 Agent，拒绝注册请求`；**不创建任何目录** |
| 模型配置不全 | ✅ `Incomplete agent configuration: missing model settings` |
| 非法目录名 `../evil` | ✅ `Invalid agent folder name` |
| **全链路**（隔离 `SCRIPT_DIR` + 复制模板 LanceDB + 真向量化 + 写 wizard_data） | ✅ `success=True, jid=finance-agent`，**802ms**；`groups/finance-agent/memory.lance` 落盘；`memories` 表 4 条 `config-claude/memory/rules/soul`，文本与向量维度 **2048** 全部正确；`local-users.db` 的 `wizard_data` 写入 |

### 1.5 冻结二进制与源码一致性

`dist/model-ipc-service/_internal/` 下 6 个模块（`ipc/worker.py`、`ipc/handlers.py`、`utils/config.py`、`utils/provider.py`、两个 model）**与源码逐字节一致** → 宿主实际启动的二进制没有落后于源码。✅

### 1.6 汇总

| 套件 | 命令 | 结果 | 耗时 |
|------|------|------|------|
| 离线（原有 25 条 + 新增 15 条） | `ModelIPCService/.venv/bin/python -m pytest ModelIPCService` | **40 passed, 9 skipped** | 6.9s |
| 真跑（含 9 条联网用例） | `RCLAW_TEST_LIVE=1 ModelIPCService/.venv/bin/python -m pytest ModelIPCService` | **49 passed** | ~70s |

真跑成本：一轮约 **9 次 embed + 2 次 vision + 1 次鉴权失败**（输入都是几十字符 / 64×64 小图），单次 150ms ~ 8s。无压测。

---

## 2. 生产缺陷 / 风险清单（**只报告，未修改任何文件**）

> 分级：S1 需要修；S2~S5 建议修（文档/契约层面）。

**S1（中）云端超时配置 `RCLAW_CLOUD_TIMEOUT` 完全不生效**
`providers/client.py:86-89` 的 `DashScopeClient.__init__` 收下并保存了 `self.timeout`，但 `embed()`（`client.py:130-137`）与 `vision()`（`client.py:162-166`）调用 `MultiModalEmbedding.call` / `MultiModalConversation.call` 时**没有把 timeout 传给 SDK**，代码里再没别的地方用它。
现象：百炼侧卡住 / 网络黑洞时，worker 会无限期阻塞在这条请求上（worker 是单线程串行，后续所有请求都排队），`RCLAW_CLOUD_TIMEOUT=120` 形同虚设。
复现：`grep -n "timeout" ModelIPCService/providers/*.py`（只有赋值，没有传参）。

**S2（低）默认 vision 模型：代码与文档不一致**
`utils/config.py:67` 是 `DEFAULT_VISION_MODEL = 'qwen3.7-flash'`（实测就是它），但 `utils/config.py:47`、`utils/provider.py:40`、`main.py:46-47` 的文档都写「默认 qwen3-vl-plus」。排障时按文档找模型会找错。
复现：`grep -rn "qwen3-vl-plus\|qwen3.7-flash" ModelIPCService`。

**S3（低）embed 文本截断按「单条」而非「总量」**
`ipc/handlers.py:313-319`：先按**所有文本之和**判断 `estimate_tokens(total_text) > max_text_tokens`，然后对**每个** text 项各自截断到 `max_text_tokens`。当 `contents` 里有多个 text 项时，截断后总量仍可能超限（云端上限 8000 token），极端情况下被服务端拒。
复现：`sed -n 305,320p ModelIPCService/ipc/handlers.py`。

**S4（中，部署脆弱点）所有路径 = `os.getcwd()`，且无 env 覆盖**
`utils/config.py:34` `SCRIPT_DIR = os.getcwd()`；`STORE_DIR` / `DATA_DIR` / `DB_PATH` / `GROUPS_DIR` / `ROOT_ENV`（`.env`）全由它派生，`IPC_BASE_DIR = DATA_DIR/ipc`。没有任何 `RCLAW_*` 变量能覆盖这些路径。
现象（实测）：从 `/tmp/xxx` 启动时日志变成 `IPC 基础目录: /private/tmp/xxx/data/ipc`，`.env` 也去 `/tmp/xxx/.env` 找 —— 宿主要是换了 cwd，服务会「正常启动但读写空目录」，症状类似「请求没有响应」。
复现：`cd $(mktemp -d) && PYTHONPATH=<repo>/ModelIPCService RCLAW_SKIP_PREFLIGHT=1 DASHSCOPE_API_KEY=<key> <repo>/ModelIPCService/.venv/bin/python <repo>/ModelIPCService/main.py --service-type embedding`（看 IPC 基础目录那一行）。

**S5（低）成功响应缺 `error` 键**
`handle_health` 成功时不返回 `error` 键（docstring 写 `"error": null`）；`handle_embed`/`handle_vision` 成功时是 `None`。三种响应风格不统一，弱类型消费方容易踩到 `KeyError`。宿主目前的 health 探针只读 `status`（`src/channels/internalUtils/initModelService.ts:94`），所以现在没炸。
复现：`grep -n "'status': 'ok'" -A 8 ModelIPCService/ipc/handlers.py`。

---

## 3. 怎么复现（一条命令）

```bash
# 1) 离线（不需要 Key、不联网、不花钱）：原有 25 条 + 新增契约/校验/IPC-health 用例
cd /Users/sept/workspace/Back/CloudModelVersion/RClaw-saas-mac
ModelIPCService/.venv/bin/python -m pytest ModelIPCService -q

# 2) 真跑（真实百炼调用，约 12 次小请求）：provider 直调 + 真 IPC worker + 冻结二进制 + create_agent 全链路
RCLAW_TEST_LIVE=1 ModelIPCService/.venv/bin/python -m pytest ModelIPCService -q

# 3) 只看真跑用例（带耗时打印）
RCLAW_TEST_LIVE=1 ModelIPCService/.venv/bin/python -m pytest \
    ModelIPCService/tests/test_model_service_live.py -v -s
```

---

## 4. 新增测试清单

新增文件：`ModelIPCService/tests/test_model_service_live.py`（**唯一**新增/改动的文件，另有本报告）。

离线（默认就跑）：
- `test_startup_requires_service_type` —— 无 `--service-type` 必须 exit 1
- `test_health_handler_contract` / `test_health_vision_handler_contract` —— health 响应契约
- `test_embed_handler_rejects_empty_contents` / `..._too_many_images`
- `test_vision_handler_requires_prompt` / `..._rejects_too_many_images`
- `test_create_agent_requires_caller_jid` / `..._rejects_non_main_agent` / `..._requires_complete_model_config` / `..._rejects_invalid_jid`
- `test_frozen_binary_matches_source` —— dist 二进制必须与源码逐字节一致（不一致则 xfail + 列出落后模块）
- `test_ipc_health_offline[embedding|vision]` —— **真起 worker 子进程**跑 IPC health 往返（假 Key，不联网）
- `test_ipc_unknown_request_type_returns_error` —— 未知类型必须回 error 响应

真跑（`RCLAW_TEST_LIVE=1`）：
- `test_startup_preflight_ok_live` —— 真 Key 启动自检通过
- `test_startup_fails_fast_with_invalid_key` —— 假 Key 必须 exit 1
- `test_live_embed_provider_text` / `test_live_embed_provider_image` —— 2048 维 / float / 非全零 / 稳定性 / 可分性
- `test_live_vision_provider` —— 小图 → 非空文本
- `test_ipc_roundtrip_embedding_service`（health + 文本 embed + 图片 embed）
- `test_ipc_roundtrip_vision_service`（health_vision + vision）
- `test_ipc_frozen_binary_embedding` —— production 冻结二进制路径
- `test_live_create_agent_happy_path` —— 全链路（隔离临时库）

隔离手段：所有 IPC/子进程用例的 `cwd` 都是 pytest `tmp_path`（因为路径全由 `os.getcwd()` 派生），因此**不会读写仓库里的 `store/` `data/` `groups/`**；`create_agent` 用例还把 `db.sqlite.DB_PATH/LOCAL_DB_PATH`、`db.lancedb.TEMPLATE_DB_PATH`、`agent.creator.GROUPS_DIR` 全部 monkeypatch 到 `tmp_path`，模板库是**复制**出来的副本。

---

## 5. 未测 / 跳过项

| 项 | 原因 |
|----|------|
| `create_agent` 的「多 Agent 并发创建」 | 会写真实 `groups/` 目录树，且非本次验收目标 |
| vision 长文档脱敏（几万字 prompt） | 会产生较大 token 消耗，超出「1~2 次小输入」预算，未压测 |
| 云端 429/欠费/地域错误路径 | 只测了 401（假 Key）。其余错误码未构造 |
| EPIPE / 宿主 200ms 兜底断开的取消控制口 | 需要与宿主进程联动（`data/run/model-*.sock`），未在本次范围 |
