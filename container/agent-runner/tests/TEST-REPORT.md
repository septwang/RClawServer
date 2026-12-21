# agent-runner 容器内测试 —— 最终结论表

---

## 0. 收尾状态（最新，覆盖下面的"当时"数字）

```
Test Files  61 passed (61)
Tests       666 passed | 20 skipped (686)          ← expected-fail 已归零 ✓
```

### 报告里的 4 个"疑似生产 bug"—— 现已全部修复 ✓（不再是 it.fails 钉住）

| # | 位置 | 修复 |
|---|------|------|
| ① | `consolidate_memories/index.ts` | 向量读取加 `.toArray()`（两处）→ 点积不再 NaN，**记忆去重真的生效了** ✓（用例断言 merged/deleted ≥ 1 且复查表里确实少一条 ✓） |
| ② | `save_image/index.ts` | `existing[0].image_vector.toArray().slice(0,10).join(',')` → 同名图片二次保存成功 ✓ |
| ③ | `tag_memory/index.ts` | 旧版位置参数 → 新版 `update({ where, values: { tags } })` → 标签能写进去了 ✓ |
| ④ | 5 个工具 + `src/ipc-mcp-stdio.ts` | `metadata.parameters` 字符串 → `[]`（5 处）+ 读取端加两道校验（非数组/无有效 name）→ **MCP schema 里的 "undefined" 假参数消失** ✓（实测：签名变成 `{"type":"object","properties":{}}` ✓） |

### 另外 3 条"较轻"的

```
⑤ update-task once 分支 → 已与 schedule_task 对齐（new Date() + isNaN 校验）✓
⑥ forget 返回 Utf8Vector 包装对象 → 已转普通数组 ✓
⑦ modelService waitForResponse 的 while(true) 无超时 → 【按作者说明保持不动 ✓】
   （作者注释写明这是刻意设计：服务有健康检查与断点恢复，所以不需要超时 ✓）
```

### 关键实验结论（容器内真 lancedb 实测，推翻了原先的判断 ✗）

```
· 向量列读回来是 FloatVector 包装对象：v.length=2048 但 v[0] === undefined ✗ → 必须 .toArray()/get() ✓
· tags 列读回来是 Utf8Vector 包装对象 → .toArray() 得到普通数组 ✓
· list 列【能】写：update({ where, values: { tags: [...] } }) 实测通过 ✓
  → ③ 的真因是【调用签名是旧版位置参数】✗ 不是"list 列写不了" ✗
· 其它可行写法：mergeInsert(...).whenMatchedUpdateAll() ✓ / add + delete ✓
```

### 本轮顺带修掉的测试侧问题

```
· jest.* → vi.*（7 文件）；models 测试非 TTY 不再 readline 等人输入（7 文件）
· 删 tests/models/ollama.test.ts（四份副本都无 ollama 适配器 ✓）
· register_group.test.ts（工具已改名）→ 重写为 create_agent.test.ts（12 条 ✓ 对着未改动的工具 ✓）
· vitest.config.ts（新增）：globals + tests/** + 仓库原有 globalSetup/globalTeardown
  + alias 把 IPC 客户端 modelService 换成测试替身（真实实现会一直等模型服务写响应 ✓ 这是设计 ✓）
· 顺序依赖的两处测试 bug：
    a) 用"目录里第一个新文件"认自己写的 IPC ✗ → 共享目录里会捡到别人的文件
       （单独跑 update_task+schedule_task 实测 1~2 条失败 ✗ 全量只是碰巧躲开 = 假绿 ✗）
       → 改为按 taskId 精确匹配 ✓ 且找不到即失败 ✓
    b) 复查删除结果时用了删除前的表句柄 ✗（停在旧版本）→ 改为重新 openTable ✓
```

> ⚠️ 下面第 1~6 节是【修复前】写的记录（含当时的 4 条 expected-fail 口径）；最终状态以本节为准 ✓。

---

> 只改测试侧（`tests/**`、`vitest.config.ts`、`package.json`）。
> **生产代码/产物一行未动**：`builtin/**`、`dist/**`、`ModelIPCService/**`、后端 `src/**`。
> 工作副本：`CloudModelVersion/RClaw-saas-mac`（未 commit、未同步其它三个副本）。

## 1. 最终数字

| 指标 | 数值 |
|------|------|
| 测试文件总数 | **61** |
| ✓ 通过（rc=0 的文件） | **61** |
| ✗ 失败（rc≠0 的文件） | **0** |
| ⏭ 整文件跳过 | **0** |
| 用例总数 | **687** |
| 用例通过 | **663** |
| 用例跳过（需要真实服务） | **20** |
| 用例 expected-fail（钉住生产 bug） | **4** |
| 用例失败 | **0** |

对比起点（我实测的干净起点，用用户原始 `vitest.config.ts` + 原始夹具跑全量）：
**✓23 / ✗36 / 挂 2（rc=124，browser + browserService）** —— 与用户给的口径（✓29/✗30/✗2）有差异，
差异来自"按文件单独跑 + 未清表导致文件间脏数据"这两点；以我实测的 61 文件逐一结果为准。

**复现命令**：
```bash
cd /Users/sept/workspace/Back/CloudModelVersion/RClaw-saas-mac
./container/run-agent-tests-locked.sh                 # 全量 61 个文件
./container/run-agent-tests-locked.sh tests/tools/forget.test.ts   # 单文件（可传多个）
# 结果：/tmp/agent-test-out2/summary.tsv（TSV：文件 / rc / 统计）+ perfile.log（原始日志）
```
（`run-agent-tests.sh` = 真正的运行器；`run-agent-tests-locked.sh` = 先抢 mkdir 锁再调用它，
用于多 agent 并发时串行化，避免两个容器同时写同一份日志。）

## 2. 单文件结论表

| # | 测试文件 | 通过 | 跳过 | xfail | 失败 | rc | 备注 |
|---|----------|------|------|-------|------|----|------|
| 1 | `tests/models/claude.test.ts` | 2 | 0 | 0 | 0 | 0 |  |
| 2 | `tests/models/deepseek.test.ts` | 2 | 0 | 0 | 0 | 0 |  |
| 3 | `tests/models/doubao.test.ts` | 2 | 0 | 0 | 0 | 0 |  |
| 4 | `tests/models/gemini.test.ts` | 4 | 0 | 0 | 0 | 0 |  |
| 5 | `tests/models/openai.test.ts` | 2 | 0 | 0 | 0 | 0 |  |
| 6 | `tests/models/zhipu.test.ts` | 4 | 0 | 0 | 0 | 0 |  |
| 7 | `tests/src/index.test.ts` | 10 | 0 | 0 | 0 | 0 |  |
| 8 | `tests/src/ipc-mcp-stdio.test.ts` | 4 | 0 | 0 | 0 | 0 |  |
| 9 | `tests/src/messageHandler.test.ts` | 6 | 0 | 0 | 0 | 0 |  |
| 10 | `tests/src/modelManager.test.ts` | 17 | 0 | 0 | 0 | 0 |  |
| 11 | `tests/src/sessionManager.test.ts` | 11 | 0 | 0 | 0 | 0 |  |
| 12 | `tests/src/skillManager.test.ts` | 6 | 0 | 0 | 0 | 0 |  |
| 13 | `tests/tools/all-tools.test.ts` | 92 | 1 | 0 | 0 | 0 | skip 1：maintain_vector_index 的空参数调用需要真实模型服务（独立 MCP 子进程，不走测试替身） |
| 14 | `tests/tools/browser.test.ts` | 6 | 4 | 0 | 0 | 0 | skip 4：close / list_tools / action 前缀 需要真实 BrowserIpcMcpService |
| 15 | `tests/tools/cancel_task.test.ts` | 4 | 0 | 0 | 0 | 0 |  |
| 16 | `tests/tools/consolidate_memories.test.ts` | 14 | 0 | 1 | 0 | 0 | xfail 1：钉住生产 bug（向量列不支持下标访问 → 点积 NaN → 永不合并） |
| 17 | `tests/tools/create_agent.test.ts` | 12 | 0 | 0 | 0 | 0 |  |
| 18 | `tests/tools/create_skill.test.ts` | 14 | 0 | 0 | 0 | 0 |  |
| 19 | `tests/tools/embed.test.ts` | 11 | 0 | 0 | 0 | 0 |  |
| 20 | `tests/tools/execute_command.test.ts` | 22 | 0 | 0 | 0 | 0 |  |
| 21 | `tests/tools/forget.test.ts` | 9 | 0 | 0 | 0 | 0 |  |
| 22 | `tests/tools/get_conversation_context.test.ts` | 11 | 0 | 0 | 0 | 0 |  |
| 23 | `tests/tools/get_summary.test.ts` | 5 | 0 | 0 | 0 | 0 |  |
| 24 | `tests/tools/index_documents.test.ts` | 17 | 0 | 0 | 0 | 0 |  |
| 25 | `tests/tools/list_memories.test.ts` | 12 | 0 | 0 | 0 | 0 |  |
| 26 | `tests/tools/list_tasks.test.ts` | 6 | 0 | 0 | 0 | 0 |  |
| 27 | `tests/tools/load_skill.test.ts` | 8 | 0 | 0 | 0 | 0 |  |
| 28 | `tests/tools/maintain_vector_index.test.ts` | 8 | 0 | 0 | 0 | 0 |  |
| 29 | `tests/tools/memory_stats.test.ts` | 6 | 0 | 0 | 0 | 0 |  |
| 30 | `tests/tools/pause_task.test.ts` | 7 | 0 | 0 | 0 | 0 |  |
| 31 | `tests/tools/read_file.test.ts` | 20 | 0 | 0 | 0 | 0 |  |
| 32 | `tests/tools/read_image.test.ts` | 15 | 0 | 0 | 0 | 0 |  |
| 33 | `tests/tools/read_pdf.test.ts` | 9 | 0 | 0 | 0 | 0 |  |
| 34 | `tests/tools/recall.test.ts` | 13 | 0 | 0 | 0 | 0 |  |
| 35 | `tests/tools/remember.test.ts` | 13 | 0 | 0 | 0 | 0 |  |
| 36 | `tests/tools/resume_task.test.ts` | 4 | 0 | 0 | 0 | 0 |  |
| 37 | `tests/tools/review_daily_audit.test.ts` | 12 | 0 | 0 | 0 | 0 |  |
| 38 | `tests/tools/save_image.test.ts` | 10 | 0 | 1 | 0 | 0 | xfail 1：钉住生产 bug（existing[0].image_vector.slice().join 不是函数） |
| 39 | `tests/tools/schedule_task.test.ts` | 19 | 0 | 0 | 0 | 0 |  |
| 40 | `tests/tools/search_by_tag.test.ts` | 10 | 0 | 0 | 0 | 0 |  |
| 41 | `tests/tools/search_documents.test.ts` | 7 | 0 | 0 | 0 | 0 |  |
| 42 | `tests/tools/search_images.test.ts` | 15 | 0 | 0 | 0 | 0 |  |
| 43 | `tests/tools/search_skills.test.ts` | 8 | 0 | 0 | 0 | 0 |  |
| 44 | `tests/tools/search_tools.test.ts` | 8 | 0 | 0 | 0 | 0 |  |
| 45 | `tests/tools/send_message.test.ts` | 15 | 0 | 0 | 0 | 0 |  |
| 46 | `tests/tools/summarize_document.test.ts` | 9 | 0 | 0 | 0 | 0 |  |
| 47 | `tests/tools/tag_memory.test.ts` | 6 | 0 | 2 | 0 | 0 | xfail 2：钉住生产 bug（table.update 写 list 列必失败） |
| 48 | `tests/tools/update_task.test.ts` | 13 | 0 | 0 | 0 | 0 |  |
| 49 | `tests/tools/vision.test.ts` | 15 | 0 | 0 | 0 | 0 |  |
| 50 | `tests/tools/write_file.test.ts` | 15 | 0 | 0 | 0 | 0 |  |
| 51 | `tests/utils/browserService.test.ts` | 2 | 6 | 0 | 0 | 0 | skip 6：healthCheck×2 / listTools / callBrowserMCPTool×2 / close 需要真实 BrowserIpcMcpService |
| 52 | `tests/utils/config.test.ts` | 9 | 0 | 0 | 0 | 0 |  |
| 53 | `tests/utils/constants.test.ts` | 19 | 0 | 0 | 0 | 0 |  |
| 54 | `tests/utils/conversation.test.ts` | 4 | 0 | 0 | 0 | 0 |  |
| 55 | `tests/utils/fileScanner.test.ts` | 19 | 0 | 0 | 0 | 0 |  |
| 56 | `tests/utils/ipctool.test.ts` | 7 | 0 | 0 | 0 | 0 |  |
| 57 | `tests/utils/logger.test.ts` | 9 | 0 | 0 | 0 | 0 |  |
| 58 | `tests/utils/modelService.test.ts` | 6 | 9 | 0 | 0 | 0 | skip 9：healthCheck×2 / embed 向量化×3 / vision×2 / IPC 往返 / 空 images 文本请求 需要真实 Embedding·Vision 服务 |
| 59 | `tests/utils/timezone.test.ts` | 10 | 0 | 0 | 0 | 0 |  |
| 60 | `tests/utils/validator.test.ts` | 5 | 0 | 0 | 0 | 0 |  |
| 61 | `tests/vector_metric.test.ts` | 3 | 0 | 0 | 0 | 0 |  |

## 3. 改了哪些测试文件、每个文件改了什么（按 A~G 分类）

### A. LanceDB 路径/表不存在（根因：测试用的库路径 ≠ 生产用的库路径）

生产里所有工具都用 `dist/builtin/utils/constants.js` 的常量
`LANCE_DB_PATH = /workspace/group/memory.lance`，而老测试自己写
`const DB_PATH = './test-data/lancedb'`（容器内 = `/app/test-data/lancedb`，**而且该目录根本不存在**）
→ 测试往 A 库写、工具读 B 库，必然全挂。修法：测试改成引用生产常量。

涉及 9 个文件（用户列了 4 个，实测同根因共 9 个）：
`consolidate_memories` · `remember` · `save_image` · `summarize_document` ·
`forget` · `get_summary` · `search_by_tag` · `tag_memory` · `utils/conversation`

```ts
import { LANCE_DB_PATH } from '../../dist/builtin/utils/constants.js';
const DB_PATH = LANCE_DB_PATH;
```
另外 `tests/helpers/globalSetup.ts`：夹具表 schema 补上了 `conversations.id`
（生产 `conversation.js:18` 会写 `id: crypto.randomUUID()`，夹具少一列直接报
`Found field not in schema: id`），并且**每个测试文件开始时无条件清空 7 张表**
（LanceDB 是磁盘上的同一个库，逐个文件跑会互相留脏数据 —— memory_stats 曾因此 13 vs 0）。

### B. 测试期望中文文案，生产已改英文（以生产为准）

逐条改成 `dist/**` 里的真实字符串：

| 文件 | 老断言 → 生产实际 |
|------|-------------------|
| `forget` | `'不存在'` → `'Memory does not exist'` |
| `list_tasks` | `'没有定时任务'` → `'No scheduled tasks.'` |
| `load_skill` | `'无法加载技能'` → `'Failed to load skill'` |
| `read_image` | `'path 不能为空' / '文件不存在' / '不支持的图片格式'` → `'path parameter cannot be empty' / 'File not found' / 'Unsupported image format'`（而且生产是 **throw** 不是返回 error） |
| `review_daily_audit` | `'暂无审计记录'` → `'No audit records.'` |
| `schedule_task` | `'无效的计划类型' / '无效的 Cron 表达式' / '无效的间隔时间' / '无效的时间戳'` → `'Invalid schedule_type' / 'Invalid cron' / 'Invalid interval' / 'Invalid timestamp'` |
| `search_images` | `'图片文件不存在'` → `'image file does not exist'`（并把 `if (result.error)` 这种"没报错就算过"改成硬断言） |
| `update_task` | `'至少需要提供一个要更新的字段' / '无效的 Cron 表达式' / '无效的间隔时间' / '无效的时间戳'` → `'At least one field must be provided' / 'Invalid cron' / 'Invalid interval' / 'Timestamp must be local time without timezone suffix'` |
| `get_summary` | `'未找到'` → `'No summary found for'` |
| `tag_memory` | `'不存在'` → `'The memory does not exist'` |
| `read_pdf` | 参数名 `path` → `filename`；错误不再 throw 而是 `return { error }`；文案全英文 |
| `send_message` | 参数从 `text/sender` 换成 **`msgType/items`**（整篇重写） |

### C. import / 模块解析路径不对

| 文件 | 问题 | 修法 |
|------|------|------|
| `tests/src/messageHandler.test.ts` | `MCP_SERVER_PATH = path.join(__dirname, '../../../dist/src/ipc-mcp-stdio.js')` → 解析成 `/dist/...`（tests/src 往上三级到根）→ `Cannot find module '/dist/src/ipc-mcp-stdio.js'`；另外生产导出的名字是 `setToolClient`（不是 `setMcpClient`） | 改用生产常量 `MCP_SERVER_PATH`（= `process.cwd()/dist/src/ipc-mcp-stdio.js`），并把 `setMcpClient` → `setToolClient` |
| `tests/vector_metric.test.ts` | `new URL('../../dist/builtin/tools/', import.meta.url)` → `/dist/...`（相对于 tests/ 只需上一级） | 改成 `../dist/builtin/tools/` |
| `tests/utils/modelService.test.ts` | 我把 vitest alias 写成 `/utils\/modelService\.js$/`，把这个文件**自己的被测对象**也换成了替身 → 参数校验断言全错 | alias 收窄为只匹配生产内部的两种写法 `^(\.\./\.\./utils|\.)/modelService\.js$`（`../../utils/modelService.js` ×17、`./modelService.js` ×1），测试引用 `../../dist/...` 不再命中 → 拿到真模块 |
| `tests/tools/all-tools.test.ts` | 同样的 `../../../dist` 相对路径错误 | 改用生产常量 |

### D. 运行方式问题（vector_metric 需要可写目录）

`tests/vector_metric.test.ts` 要写 `tests/.metric-db/`。原来的跑法把 `tests` 挂成只读，
且路径层级也写错。现在：**`tests` 目录挂成可写（rw）**，路径层级修正为 `../dist/...`，
该文件 3/3 通过。

### E. 目录不存在

| 文件 | 问题 | 修法 |
|------|------|------|
| `tests/src/sessionManager.test.ts` | `appendMessage()` 现在**要求 `message.id`**（`sessionManager.js:100-103`，没有 id 直接 log error 并 return，什么都不写）→ 连 `/workspace/group/sessions` 都没被创建 → `readdirSync` ENOENT；另两条也是因此 message_count 不涨 | 三个用例的 `appendMessage` 都补上 `id`；`globalSetup.ts` 也统一建好 `/workspace/group/{sessions,audit,logs,media,plugins/*}` 与 `/workspace/ipc/**`（含 embedding/vision/ask_user/browser） |

### F. 挂住 / 无输出 → 改成"有服务才真跑，没服务明确跳过"

用户判定：**browser 服务没启动，就是没有**。这类代码是纯 IPC 客户端，
设计上就是"发请求→死等响应"：

| 文件 | 生产等待行为 | 处理 |
|------|--------------|------|
| `tests/tools/browser.test.ts` | `browserService.js:16` `waitForResponse` 60s 超时 | 参数校验/元数据 6 条照跑；close/list_tools/action 前缀共 **4 条** `describe.skipIf(!BROWSER_UP)` |
| `tests/utils/browserService.test.ts` | 同上 | 目录结构 2 条照跑；healthCheck/listTools/callBrowserMCPTool/close 共 **6 条** skipIf |
| `tests/utils/modelService.test.ts` | `modelService.js:18` `while(true)` **完全没有超时** | 目录结构 + 参数校验 6 条照跑；healthCheck/向量化/vision/IPC 往返共 **9 条** `it.skipIf(!MODEL_UP)` |
| `tests/tools/all-tools.test.ts` | MCP 服务器是独立 node 子进程，不走测试替身 | `maintain_vector_index` 空参数调用 1 条 skipIf（其余 92 条全跑） |

新增 `tests/helpers/serviceProbe.ts`：按**生产同一格式**发一个 health 请求、短超时（2s）等响应，
探到就真跑、探不到就跳过 —— 不是 try/catch 吞异常假装通过。
探测请求格式与生产一致（embedding `{id,type:'health'}`；browser `{id,type:'health',session_id}`）。

### G. 其它断言/行为不一致（逐个读生产代码后按真实行为改）

| 文件 | 根因与修法 |
|------|------------|
| `all-tools` (`tools is not iterable`) | `for (const tool of tools)` 写在 describe 回调里，而 `tools` 是在 `beforeAll` 赋值的 → **收集阶段 tools 还是 undefined**，整个文件 0 用例。改成模块顶层 `await client.connect/listTools`，收集阶段就有真实列表；并去掉"没报错也没成功"的模糊分支 |
| `create_skill` (8 条) | 生产新增了两个**必填**参数 `overview` / `use_cases`（`create_skill/index.js:18-33`），校验顺序也在 `steps` 之前 → 11 处调用补齐参数；元数据断言补上 overview/use_cases/scripts |
| `index_documents` (worker 崩溃) | 测试里**手抄了一份 `chunkContent()`**，但漏了生产 `splitLongParagraph` 的终止保护 `if (end >= paragraph.length) break;`（`index_documents/index.js:168`）→ `chunkContent('hello world', 500, 50)` 死循环、每轮 push 一个 chunk → 1 秒堆到 512MB → worker OOM 退出（`Worker forks emitted error`，看不到任何断言）。**改成用真实 `execute()` + MEDIA_DIR 真实文件测分块行为**（不再测手抄副本）；同时修掉"文件写到了 `/workspace/group` 根目录而生产读 `media/`""返回结构里没有 `processing_method`""再索引同一文件会走 already-indexed 分支"三处不一致 |
| `maintain_vector_index` (3 条) | 生产把结果放在 `config.{vector_dim,num_sub_vectors}` 里（不是顶层）；`metadata.parameters` 现在是**字符串**（见生产问题清单）→ 断言按现状改 |
| `memory_stats` (13 vs 0) | `metadata.parameters` 是字符串 `"No parameters"`（`.length` = 13）；真正的问题是**文件间脏数据** → 夹具改成每文件清表后自然消失 |
| `read_file` (path traversal) | 生产**不是**报 `path traversal`，而是先把开头的 `../` 全部剥掉再 join 到 `AGENT_WORKSPACE`，然后按"文件不存在"返回（`read_file/index.js:16-23`）。按真实行为断言，并**额外加了一条**"工作区外面真实存在的 `/tmp/...secret` 读不到"的用例来证明穿越确实被挡住 |
| `read_pdf` (该 reject 却 resolve) | 参数名/返回/文案全变（见 B）；另外老测试里那段手抄的 `parsePages()` 对应的功能**生产已整个删除**，改为对真实工具行为的用例 + 一条"pages 参数已不存在"的守卫 |
| `send_message` (参数已改成 msgType) | 整篇重写到新契约（`msgType`+`items`），覆盖非法 msgType / items 缺失·空·非数组 / image 缺 content / 文件不在 media / JID 未配置 / 落盘 JSON 结构 / 多 item 的 caption·text 保留 |
| `write_file` | 生产写的是 `MEDIA_DIR`（`write-file/index.js:13`），老测试按 `/workspace/group` 找文件；穿越测试期望的 `path traversal` 错误不存在（同样是被剥掉 `../` 后落到 media 内）。改成断言真实落盘位置 + **断言工作区外面没有被写出来** |
| `utils/config` (100 vs 10) | 默认值已变：`maxTurns` 100、`sessionMaxSize` 150*1024；而且**没有 `vectorDbType` 键**，只有 `vectorDbPath` → 断言改真实值 |
| `utils/constants` | ① 生产不再导出常量 `AUDIT_FILE`，改成函数 `getAuditFile()`（文件名带 UTC 日期 `tool_calls_YYYY-MM-DD.jsonl`）；② `DEFAULT_SESSION_MAX_SIZE` 是 150*1024 不是 1MB |
| `utils/fileScanner` | ① `scanDirectory` 现在只收白名单扩展名（`.pdf/.docx/.xlsx/.pptx/图片`）+ 4 个特殊文件名，老测试的 `.txt/.json` 全被过滤；② `createSnapshot(files, rootDir)` 变两个参数且值是**内容 sha256**（不是 mtime）。夹具换成白名单扩展名，快照断言改成 sha256 |
| `utils/logger` | `logger.js:29` 在**模块加载时**就把级别定死，而 globalSetup 设的是 `LOG_LEVEL=ERROR`；老测试把 `process.env.LOG_LEVEL='DEBUG'` 写在 import 前一行 —— ESM 会提升 import，赋值其实在模块求值之后 → info/warn/debug 全被过滤。改用 `vi.hoisted()` |
| `utils/conversation` | 路径问题（A）+ `vi.mock` 与 alias 的配合：生产 `conversation.js` 用的是 `./modelService.js`，现已纳入 alias |
| `schedule_task` / `list_tasks` | 这两个工具在**模块顶层**取配置（`const isMain = config.isMain`），必须在 import 前设 env，否则任务全被过滤 / 拿不到 targetJid → 用 `vi.hoisted(() => { process.env.JID=... })`；`schedule_task` 还把"interval 最小值"断言改成真实规则（只要求 >0，`1000` 是合法的）；`update_task` 的"必须同时给 schedule_type"规则生产已不存在（只给 schedule_value 会按 cron 校验） |

## 4. 疑似生产代码问题清单（**只报告，一个字都没改**）

| # | 位置 | 现象 | 为什么像 bug |
|---|------|------|--------------|
| 1 | `dist/builtin/tools/consolidate_memories/index.js:30,39-44` | 读取 `current.vector` 后用 `currentVec[k]` 下标访问算点积 | LanceDB 读回来的向量列是 `Vector` 包装对象（`[object FloatVector<Float>]`），**不支持下标访问**（`v[0] === undefined`，正确读法是 `v.get(k)`/`v.toArray()`）→ 点积全 NaN → `similarity = NaN` → `NaN > threshold` 永远 false → **记忆去重永远不生效**（实测 identical 向量 `merged_count` 恒为 0）。用例已用 `it.fails` 钉住 |
| 2 | `dist/builtin/tools/save_image/index.js:53` | `existing[0].image_vector.slice(0, 10).join(',')` | 同一个包装对象：`slice()` 返回的还是包装对象，它**没有 `join()`** → 只要同名图片已存在（更新路径）就必抛 `TypeError: ...join is not a function`，返回 `{error}` → **同名图片第二次保存必失败**。实测日志两次复现；用例 `it.fails` 钉住 |
| 3 | `dist/builtin/tools/tag_memory/index.js:33` | `table.update({ tags: newTags }, ...)` | `tags` 是 list 列，而当前 `@lancedb/lancedb` 的 `update()` 不接受 JS 数组作为 list 列的值（实测三种写法：裸数组/嵌套数组都报 `Failed to convert JavaScript value Object [...] into rust type String`；只有 `JSON.stringify(...)` 能过但语义错） → **tag_memory 每次都返回 error，标签根本加不上**。两条用例 `it.fails` 钉住 |
| 4 | `dist/src/ipc-mcp-stdio.js:11-13,77` | `for (const param of parameters)` 迭代 `metadata.parameters` | 有 5 个工具把 `parameters` 写成**字符串**而不是数组：`list_tasks:57`(`"No parameters"`) · `memory_stats:36` · `maintain_vector_index:161` · `list_available_agents:55` · `scan_files:32`(`"no parameters"`)。对字符串做 `for...of` 是**按字符迭代** → `param.name` 是 `undefined` → 生成 `{undefined: z.any().optional()}` 这种**假参数**写进 MCP inputSchema（客户端/模型会看到一个名字叫 "undefined" 的参数）。测试已按现状断言并把 bug 记录在此 |
| 5 | `dist/builtin/tools/update-task/index.js:31-37` | once 分支只检查时区后缀（`/[Zz]$/`、`/[+-]\d{2}:\d{2}$/`），**不校验日期是否可解析** | `schedule_value: 'not-a-date'` + `schedule_type: 'once'` 会被判为合法并下发任务（对比 `schedule_task/index.js:41-50` 是有 `new Date()` 校验的）→ 定时任务在真正执行时才会炸。测试改成断言真实行为（拒绝带 Z 后缀、放行非法日期） |
| 6 | `dist/builtin/tools/forget/index.js:37` | `tags: memory.tags` 直接进返回值 | 工具把 LanceDB 的 `Utf8Vector<Utf8>` 包装对象原样返回给 MCP/模型（`JSON.stringify` 后不是数组）。工具返回结构里出现存储层对象，属于契约瑕疵；测试用 `toPlainArray()` 兼容，未改生产 |
| 7 | `dist/builtin/utils/modelService.js:15-27` | `waitForResponse()` 是 `while(true)`，**没有任何超时** | 代码注释说这是有意设计（依赖服务健康检查），但后果是"服务没起/服务挂了"时调用方**永久挂死**，且没有任何日志或错误可观测（实测把整个测试文件挂到 rc=124 被 kill）。建议加超时或可配置上限（同类 `browserService.js:16` 是有 60s 超时的，两处不一致） |

> 另外：`container/agent-runner/builtin/skills/create_sub_agent/SKILL.md` 在我开始工作前就是
> **已修改未提交**状态（内容是"提醒用户设置头像"），**不是我改的，我一行都没碰**。

## 5. 必须"有真实服务 / 真实 API key"才能真跑的测试

### 5.1 需要真实 Embedding/Vision 模型服务（文件系统 IPC）
诚实跳过的用例（探针 2s 内拿不到响应就 `skipIf`）：

- `tests/utils/modelService.test.ts`：**9 条** —— `healthCheck`×2、`embed` 向量化×3、
  `vision`×2、IPC 往返 1、空 images 按纯文本请求 1
- `tests/tools/all-tools.test.ts`：**1 条** —— `maintain_vector_index` 空参数调用
  （MCP 服务器是独立 node 子进程，不经过 vitest alias，用的是**真** modelService）

**怎么开启**：让服务能读写容器的 `/workspace/ipc/embedding/{requests,responses}` 与
`/workspace/ipc/vision/{requests,responses}`，然后正常跑测试即可 —— 探针会自动发现并打开这些用例，不需要改开关。
仓库现在的运行器**没有**把 `/workspace/ipc` 挂到宿主机，所以服务必须（二选一）：
1. 在**同一个容器里**先起服务再跑测试；或
2. 给运行器加一个挂载：`-v "$PWD/../ipc:/workspace/ipc"`，让宿主机上的服务与容器共享 IPC 目录。

### 5.2 需要真实 BrowserIpcMcpService
诚实跳过的用例：`tests/tools/browser.test.ts` **4 条** + `tests/utils/browserService.test.ts` **6 条**。
**怎么开启**：让服务能读写 `/workspace/ipc/browser/{requests,responses}`（同上，需共享该目录），探针自动发现。

### 5.3 需要真实模型 API key
**当前 61 个文件里没有任何用例真的打外部模型 API**（`tests/models/*` 只断言请求构造/响应解析，
`messageHandler.test.ts` 只断言"消息在调用模型前已落盘"）。所以：
- 想覆盖"真实 LLM 往返"（含 `handleUserMessage` 的完整链路、工具调用循环），需要
  `/workspace/group/.env` 里配 `MODEL_PROVIDER/MODEL_API_KEY/MODEL_NAME/MODEL_BASE_URL`
  并在容器有外网的前提下**新增**端到端用例 —— 现在**没有**这层覆盖，这是已知空白。

### 5.4 需要额外夹具（不是服务，但同样跑不到真实路径）
- `read_pdf` 的**正文抽取 + mask 脱敏**：需要一个真实 PDF 文件放进 `/workspace/group/media`
  （当前只覆盖参数与文件校验，共 9 条）。
- `read_image` 的真实 OCR：测试替身已覆盖 mask 脱敏逻辑，但真实视觉识别同样只在有 5.1 的服务时才有意义。

## 6. 测试侧新增/改动的基础设施

| 文件 | 作用 |
|------|------|
| `vitest.config.ts` | include/globals/node/timeout 30s/globalSetup·Teardown；**alias 收窄**到只替换生产内部的 `../../utils/modelService.js` 与 `./modelService.js`（不再误伤 `tests/utils/modelService.test.ts` 的被测对象） |
| `tests/helpers/globalSetup.ts` | 建全生产真正用到的目录（`/workspace/ipc/{input,messages,tasks,embedding,vision,ask_user,browser}`、`/workspace/group/{sessions,audit,logs,media,plugins/*}`）；建 7 张 LanceDB 表（`conversations` 补 `id` 列、`images` 两个向量列）；**每个测试文件开始时无条件清空全部表**（解决文件间脏数据） |
| `tests/helpers/serviceProbe.ts`（新增） | `probeModelService()` / `probeBrowserService()`：按生产格式发 health 请求、2s 超时探测，供 `skipIf` 使用 |
| `tests/helpers/mockModelService.mjs` | embed 2048 维 0 向量 / vision 可覆盖（`globalThis.__MOCK_VISION_RESULT__`，给 mask 脱敏断言用）/ healthCheck true |
| `tests/helpers/setup.ts` | 新增 `toPlainArray()`：把 LanceDB 的 `Vector` 包装对象转成普通数组（`Array.isArray` false、`v[0]` undefined、要 `toArray()/get()`） |
| `container/run-agent-tests.sh`（新增，测试侧脚本） | 见下方"运行器要点" |
| `container/run-agent-tests-locked.sh`（新增） | mkdir 锁串行化，避免多 agent 同时开容器 |

### 运行器要点（都是踩过的坑）
1. vitest 输出**绝不接管道**：worker 被 `timeout` 强杀后仍持有管道写端，`| grep` 会让整个循环永久挂住 → 先重定向到文件再 grep。
2. **同一时刻只跑一个容器**：宿主 kill 的是宿主进程，容器内进程不会死 → 用 `run-agent-tests-locked.sh`。
3. **不要用单文件挂载**（`-v 主机文件:/app/文件`）挂 `vitest.config.ts`/`package.json`：单文件挂载钉 inode，宿主机保存文件是"写临时文件再 rename"，会让**正在跑的容器**里该文件变成 `No such file or directory`，之后所有文件全报 `Build failed with 1 error`。改成整个仓库挂 `/repo-src:ro` 再 `cp` 出来。
4. `npm i vitest@4.1.6` **之前必须先 `cp package.json`**：镜像的 `/app` 没有 package-lock.json，若 package.json 不是那份列全 dependencies 的，npm 会把镜像预装的依赖当 extraneous 删掉（实测 `added 44 packages, and removed 287 packages`）→ lancedb 等全部找不到；脚本里加了依赖完整性检查 + 重试。
5. 容器只有 **1GB 内存**（cgroup `memory.max=1073741824`），Node 默认堆上限约 560MB。遇到"没有任何断言输出、整文件 worker OOM 退出"（`Worker forks emitted error`），用二分法（`head -n` 截断副本）定位到具体 describe —— 本次就是这么抓到 `index_documents` 里手抄函数的死循环的。
6. `tests` 目录必须挂**可写**（rw），`vector_metric.test.ts` 要写 `tests/.metric-db/`。
