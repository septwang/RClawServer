# 真实服务 + 浏览器能力实测报告

> 工作副本：`/Users/sept/workspace/Back/CloudModelVersion/RClaw-saas-mac`
> 只改测试侧：`container/agent-runner/tests/**`、`container/**/*.sh`、`container/start-host-services.ts`
> 生产代码（`builtin/**`、`dist/**`、`ModelIPCService/**`、`BrowserIpcMcpService/**`、后端 `src/**`）**一行未改**，发现的问题只记录在本报告最后一节。

---

## 0. 一句话结论

| 项目 | 结果 |
| --- | --- |
| 原 20 条"需要真实服务"的跳过用例 | **全部真跑**（10 条模型 + 10 条浏览器），**20/20 通过** |
| 浏览器服务用的浏览器 | **系统 Google Chrome**（`channel: 'chrome'`，实测 `Chrome 155.0.8059.39`），**不是** Playwright 自带 Chromium（本机缓存里一个都没有） |
| 默认 headless / headed | **macOS/Windows：headed（真的弹窗口）**；Linux 无 `DISPLAY` 时自动 headless。桥接服务只传 `--isolated`，没有任何开关 |
| 无显示器（无 X / DISPLAY）能不能跑 | **不能，默认必崩**（`Looks like you launched a headed browser without having a XServer running`）。落地解法：给服务进程加 `PLAYWRIGHT_MCP_HEADLESS=1`（或 `xvfb-run`） |
| 只有 Chrome、没有"可视化环境" | 系统 Chrome 就够（不需要 `npx playwright install`）；headless 靠环境变量。**注意本机 `~/Library/Caches/ms-playwright` 也必须可写**，否则报 EPERM |
| 新增浏览器操作用例 | 新增 `tests/tools/browser-ops.test.ts`：**19 passed / 1 skipped**（点击、双击计数、输入+提交、滚动 scrollY、键盘 End、scrollIntoView、快照、悬停、截图、run_code、错误路径全覆盖） |
| 生产缺陷 | 3 条（1 条确定性缺口 + 2 条环境相关），见第 5 节，**只报告不修改** |

---

## 1. 怎么把真实服务跑起来（可复现）

### 1.1 一个脚本搞定

```bash
cd /Users/sept/workspace/Back/CloudModelVersion/RClaw-saas-mac

# 一条命令：起夹具页面 + 起宿主服务（模型+浏览器）+ 跑容器测试
./container/run-live-tests.sh
```

它做的事：
1. 起本地夹具页面服务（宿主 `0.0.0.0:18099`，见 `container/agent-runner/tests/helpers/localPageServer.mjs`）
2. 起宿主真实服务：`npx tsx container/start-host-services.ts`（内部调用**生产自己的**初始化函数 `src/channels/internalUtils/initModelService.ts` / `initBrowserService.ts`）
3. 等 `<tmp>/services.env` 出现（两个服务都 ready 才写，里面带 launcher pid）
4. 跑容器测试，并把宿主 IPC 目录挂到容器 `/workspace/ipc`

常用变体：

```bash
# 只测浏览器（dashscope 不通时很有用）
SKIP_MODEL_SERVICE=1 ./container/run-live-tests.sh tests/tools/browser-ops.test.ts

# 指定单个/多个文件
./container/run-live-tests.sh tests/tools/browser.test.ts tests/utils/browserService.test.ts

# 服务起好不杀（连续调试）
KEEP_SERVICES=1 ./container/run-live-tests.sh tests/tools/browser-ops.test.ts
```

### 1.2 分开两步（更接近手工排查）

```bash
# 终端 A：宿主服务（前台，Ctrl-C 退出；日志会打印 IPC_DATA_DIR）
cd /Users/sept/workspace/Back/CloudModelVersion/RClaw-saas-mac
npx tsx container/start-host-services.ts

# 终端 B：夹具页面 + 容器测试
cd container/agent-runner
node tests/helpers/localPageServer.mjs 18099 &
SERVICES_DATA_DIR=/tmp/rclaw-host-services/data \
  ./run-agent-tests-live.sh tests/utils/modelService.test.ts tests/tools/all-tools.test.ts \
    tests/tools/browser.test.ts tests/tools/browser-ops.test.ts tests/utils/browserService.test.ts
```

### 1.3 启动器为什么这么写（几个关键坑）

1. **临时根目录 + 软链，而不是只改 `DATA_DIR`**
   `initModelService/initBrowserService` 本身认 `DATA_DIR`（`process.env`），但它们 **spawn 的 Python 子进程不认**：
   - `ModelIPCService/utils/config.py:34` → `SCRIPT_DIR = os.getcwd()`，`DATA_DIR = SCRIPT_DIR/data`
   - `BrowserIpcMcpService/utils/config.py:44` → `ROOT_DIR = Path(os.getcwd())`，`DATA_DIR = ROOT_DIR/data`

   所以启动器造一个 `<tmpRoot>`：`data/` 是真目录（IPC 走这里），`dist/ runtime/ store/ browser-mcp-server/ node_modules/ .env` 软链回仓库，然后 **`process.chdir(tmpRoot)`** 再起服务。
   （不 `chdir` 的实测后果：日志打印 `IPC 基础目录: <repo>/data/ipc` —— 服务会往**生产真实 data/** 里写。）

2. **`PLAYWRIGHT_BROWSERS_PATH` + 可写 `HOME`**
   Playwright MCP 会在 `$HOME/Library/Caches/ms-playwright/...` 下写"浏览器注册表/版本标记"文件。受限环境（终端沙箱、MDM、只读 home）里那里不可写，直接报：
   ```
   Error: async initializeServer: EPERM: operation not permitted,
          open '/Users/<user>/Library/Caches/ms-playwright/b/browser@<hash>'
   ```
   启动器把 `HOME` 指到 `<tmpRoot>/home`（并设 `XDG_CACHE_HOME`）就绕开了，**不影响"用系统 Chrome 还是自带 Chromium"的选择**。生产环境 `HOME` 可写时不需要这一步。

3. **单实例保护**
   两个服务实例同时轮询同一个 IPC 目录会互相抢请求文件：两边都写 `responses/<id>.tmp` 再 rename，先 rename 的赢，后一个报
   `FileNotFoundError: ... /responses/<id>.tmp -> /responses/<id>.json`。
   启动器会读 `services.env` 里的 pid，发现旧实例还活着就 **exit(9) 拒绝启动**；`run-live-tests.sh` 也会优先复用在跑的实例。

4. **清理 IPC 垃圾只能"按时间"清**
   `run-agent-tests-live.sh` 在**宿主侧**用 `find -mmin +1` 删 1 分钟以上的残渣。**不要**在容器里 `rm -f requests/*.json responses/*.json` —— 正好删到服务刚写的 `.tmp` 就会重现上面那个 rename 失败，实测一次干掉 12 条用例（全是假失败）。

### 1.4 挂载映射（容器 ↔ 宿主）

```
宿主  <tmpRoot>/data/ipc/<JID>/browser/{requests,responses}
容器  /workspace/ipc/browser/{requests,responses}          （-v .../ipc/<JID>:/workspace/ipc）

JID 来自容器环境变量 JID（dist/builtin/utils/config.js:103），bridge 用它当 session_id。
不设 JID 时 config.jid='' → 服务侧 agent 目录会变成空名字，响应落到 <ipc>/browser/... 而不是 <ipc>/<jid>/browser/...，探针就找不到。
所以 run-live 脚本显式 -e JID=agent-test。
```

实测的请求/响应样例（浏览器 health）：

```json
// requests/health.json
{ "id": "hostprobe_browser_...", "type": "health", "session_id": "agent-test" }
// responses/health.json
{ "id": "...", "type": "health",
  "result": { "status": "ok", "active_sessions": 0, "sessions": [] },
  "elapsed_ms": 0, "error": null }
```

---

## 2. 20 条跳过用例的最终数字

跑法：`./container/run-live-tests.sh`（模型 + 浏览器服务都真在跑）
日志：`/tmp/agent-test-live-final/`

| 文件 | 结果 | 说明 |
| --- | --- | --- |
| `tests/utils/modelService.test.ts` | **15 passed**（0 skipped） | 原 9 条跳过全部真跑：embed 文本/图片/图文混合（真实 dashscope 往返各 ~1.1–1.4s）、vision 3 条（11–27s）、IPC round-trip |
| `tests/tools/all-tools.test.ts` | **93 passed**（0 skipped） | 原 1 条跳过（`maintain_vector_index` 会真的调 embed）真跑 |
| `tests/tools/browser.test.ts` | **13 passed**（0 skipped） | 原 4 条跳过真跑，另新增 2 条 |
| `tests/utils/browserService.test.ts` | **8 passed**（0 skipped） | 原 6 条跳过真跑 |
| `tests/tools/browser-ops.test.ts`（新增） | **19 passed / 1 skipped** | 新增 20 条；唯一 skip 是"skip 原因记录"那条（服务在跑时它本来就该跳过） |
| **合计** | **148 passed / 1 skipped / 0 failed** | 原 20 条跳过 → **0 条因缺服务跳过** |

### 2.1 与"离线全量"对照

| 跑法 | 文件 | passed | skipped | failed |
| --- | --- | --- | --- | --- |
| `./container/run-agent-tests.sh tests`（离线，无服务） | 62/62 通过 | 669 | **40** | 0 |
| `./container/run-live-tests.sh`（5 个"需要服务"的文件，服务真在跑） | 5/5 通过 | 148 | **1** | 0 |

- 离线 40 skip = 原来的 20 + 新增 `browser-ops` 的 20（服务不在时整个 describe 跳过）。
- 带服务时 40 → **1**：唯一剩下的那条是 `browser ops - skipped diagnostics`（按设计只在"服务不在"时跑，用于打印跳过原因）。
- 因为新增了一个测试文件，全量文件数从 61 → **62**。

要点：
- 模型服务是真的在调 dashscope（有 API key，从仓库 `.env` 读到），**有真实网络往返和费用**；日志里能看到 `elapsed_ms` 和 request_id。
- 仍被跳过的那 1 条不是"缺服务"，而是测试自身设计（`browser ops - skipped diagnostics`，用于打印跳过原因）。
- `browser-ops` 里那条 `should record which optional capabilities production does NOT expose` 是**故意断言"不可用"**，用来盯住生产 caps 变化（见第 5 节）。

---

## 3. 浏览器服务到底怎么起浏览器（读代码 + 实测）

### 3.1 启动链路（每一环都能定位）

```
容器 browser 工具
  dist/builtin/tools/browser/index.js:256    action → toolName（补 browser_ 前缀）
  dist/builtin/utils/browserService.js:16    waitForResponse 60s，写 <IPC>/browser/requests
宿主 BrowserIpcMcpService
  ipc/worker.py           轮询 <DATA_DIR>/ipc/*/browser/requests
  ipc/handlers.py:96      subprocess.Popen([node, cli.js, '--isolated'], cwd=mcp_cli.parent)
playwright-mcp
  cli.js → decorateMCPCommand → resolveCLIConfigForMCP
  coreBundle.js:64240     validateBrowserConfig: browserName 缺省 = 'chromium'，channel 缺省 = 'chrome'
  coreBundle.js:64245     headless 缺省 = (platform==='linux' && !DISPLAY)
  coreBundle.js:65147     browser.isolated → createIsolatedBrowser → chromium.launch(...)
Chrome
  /Applications/Google Chrome.app/Contents/MacOS/Google Chrome   （实测 DEBUG=pw:browser 抓到的启动命令）
```

### 3.2 是 Playwright 自带 Chromium 还是系统 Chrome？

**系统 Chrome**。三条证据：

1. 代码：`coreBundle.js:64240` 在 `browserName` 为空时写死 `channel = 'chrome'`；`createIsolatedBrowser` 用 `playwright['chromium'].launch({...launchOptions})`，而 `launchOptions.channel='chrome'` → 走系统 Chrome。
2. 实测（`DEBUG=pw:browser`）：
   ```
   <launching> /Applications/Google Chrome.app/Contents/MacOS/Google Chrome
       --no-sandbox --remote-debugging-port=62148
       --user-data-dir=/var/folders/.../playwright_chromiumdev_profile-JqvvIl
       --remote-debugging-pipe --no-startup-window ... (无 --headless)
   ```
   注意 `--no-sandbox` 是 Playwright 自己加的（`chromiumSandbox=false`，因为 channel 是 `chrome` 不是 `chromium`），不是桥接服务加的。
3. 本机 Playwright 浏览器缓存 `~/Library/Caches/ms-playwright/` **是空的**（只有一个空的 `b/`），根本没有自带 Chromium；能跑起来只可能用系统 Chrome。实测版本：`155.0.8059.39`（browsers.json 里期望的自带版本是 147.0.7727.49）。

```bash
# 复现"到底用的哪个二进制"
cd browser-mcp-server/playwright-mcp-main
DEBUG=pw:browser HOME=/tmp/fakehome PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers \
  ../../runtime/node-darwin-arm64/bin/node packages/playwright-mcp/cli.js --isolated
# 然后在 stdin 发 MCP initialize / initialized / tools/call(browser_navigate)
```

### 3.3 默认 headless 还是 headed？

| 平台 | `resolveCLIConfigForMCP` 的判定 | 结果 |
| --- | --- | --- |
| **macOS** | `headless === undefined` → `platform()==='linux'` 为 false → 保持 undefined → Playwright 默认 `headless:false` | **headed，会弹出一个真的 Chrome 窗口** |
| **Windows** | 同上 | **headed** |
| Linux + 有 `DISPLAY` | 同上（有 DISPLAY → false） | **headed** |
| Linux 无 `DISPLAY` | `false && !DISPLAY` → **true** | headless |

切换方式（MCP 自己认的环境变量，`coreBundle.js:64381`）：

```bash
PLAYWRIGHT_MCP_HEADLESS=1        # 强制 headless（权威开关）
PLAYWRIGHT_MCP_HEADLESS=0        # 强制 headed
PLAYWRIGHT_MCP_CAPS=vision       # 打开 vision 能力（多出 mouse_wheel 等 6 个工具）
PLAYWRIGHT_MCP_BROWSER=chrome    # 或 chromium / msedge / firefox / webkit
PLAYWRIGHT_MCP_EXECUTABLE_PATH=/path/to/chrome
PLAYWRIGHT_MCP_CHANNEL=...       # 注意：这个键在 configFromEnv 里其实【没有】实现，实测无效，只能用 PLAYWRIGHT_MCP_BROWSER
```

⚠️ **桥接服务一个都没设**，`BrowserIpcMcpService/ipc/handlers.py:91-102` 只做了 `env = {**os.environ}` 然后把 `--isolated` 传进去。也就是说：**生产当前没有任何办法切成 headless，除非改服务进程的环境变量**（`initBrowserService` 用 `spawn(browserPath, [], {stdio:'pipe'})` 没传 `env`，所以子进程继承**主程序**（宿主 RClaw 后端）的环境变量 —— 这就是可落地的注入点）。

### 3.4 没有图形界面（无显示器）时会怎样？

Playwright 源码里写死了这个错误（`coreBundle.js:36329`）：

```
Looks like you launched a headed browser without having a XServer running.
Set either 'headless: true' or use 'xvfb-run <your-playwright-app>' before running Playwright.
```

因为 3.3 的默认值：Linux **无 `DISPLAY`** → 自动 headless → **能跑**（不需要 xvfb）；
但如果环境里**设了 `DISPLAY` 却没有真的 X server**（很常见的容器镜像会带一个假的 `DISPLAY=:99`），判定会变成 headed → **进程起不来**，容器侧 60s 超时。
反之 macOS/Windows 无法"无显示器"地跑 headed —— 通过 SSH/CI 会话启动时，浏览器窗口要么弹在登录用户的桌面上，要么直接失败。

**需要在无 GUI 环境强制 headless 时，落地做法：**

```bash
# 方案 1（推荐，最干净）：给宿主 RClaw 后端进程加环境变量，浏览器服务会继承
PLAYWRIGHT_MCP_HEADLESS=1
# 用 systemd 时：
#   systemctl edit rclaw   →  [Service] Environment=PLAYWRIGHT_MCP_HEADLESS=1

# 方案 2：xvfb 包一层（Linux，且确实需要 headed 行为/字体渲染时）
xvfb-run -a --server-args="-screen 0 1280x720x24" <启动 RClaw 的命令>
```

### 3.5 本机装了哪些浏览器 / 实际的是哪一个

```
/Applications/Google Chrome.app/Contents/MacOS/Google Chrome   ← 实测在用（155.0.8059.39）
/Applications                       仅 Chrome（没有 Chromium / Edge / Brave）
~/Library/Caches/ms-playwright      空（没有 Playwright 自带 Chromium / headless-shell）
```

### 3.6 "系统只有 Chrome、没有可视化环境" → 装什么 / 设什么 / 跑什么

| 场景 | 结论 |
| --- | --- |
| macOS 桌面正常 | **什么都不用装**。桥接默认 `channel:'chrome'`，有 `/Applications/Google Chrome.app` 就行（Playwright 自带浏览器**不需要**）。 |
| macOS/Windows 但跑在 SSH / 无桌面会话 | Chrome 装好也没用：headed 启动需要图形会话。必须 `PLAYWRIGHT_MCP_HEADLESS=1`（Windows/macOS 同样认这个变量）。 |
| Linux 无 GUI、只有 Chrome | **不要**装 `npx playwright install`（自带 Chromium 用不上）。只做两件事：① 装好 Google Chrome（`google-chrome` 在 PATH 或 `/opt/google/chrome/chrome`，Playwright 的 `chrome` channel 会自动找到）；② 设 `PLAYWRIGHT_MCP_HEADLESS=1`。 |
| 想要更小的依赖 | 也可以改用 Playwright 自带 Chromium：`npx playwright install chromium` 然后设 `PLAYWRIGHT_MCP_BROWSER=chromium`（注意 `chromium` 这个值会被 MCP 映射成 `channel:'chrome-for-testing'`，见 `coreBundle.js:64260`），或直接 `PLAYWRIGHT_MCP_EXECUTABLE_PATH=...`。 |
| 权限/沙箱受限（容器、CI、企业 MDM、本报告的终端沙箱） | 额外需要 **`$HOME` 可写**（Playwright 要写 `<HOME>/Library/Caches/ms-playwright`）或者设好 `PLAYWRIGHT_BROWSERS_PATH` 指向可写目录；否则报 `EPERM ... ms-playwright/b/browser@<hash>`。可用 `PLAYWRIGHT_MCP_USER_DATA_DIR` 之外的方式规避，但**不要**和 `--isolated` 同时用（见第 5 节缺陷 2）。 |

---

## 4. 浏览器操作实测清单（新增 `tests/tools/browser-ops.test.ts`）

页面：`tests/fixtures/browser-page.html`（本地 http 服务，`<h1>`、`#btn` 点击计数、`#name` 输入 + 表单提交、2500px 占位撑高页面、hover 目标）。
链路：**生产同一套** `browser 工具 → browserService → 文件 IPC → BrowserIpcMcpService → playwright-mcp → Chrome`，没有旁路。

| # | 操作 | 测试名 | 断言（证明真的生效） | 实测 |
| --- | --- | --- | --- | --- |
| 1 | 打开页面 + 读标题 | `navigate opens the page and the title is readable via evaluate` | `document.title === 'RClaw Browser Test Page'`，`h1.textContent` 相同 | ✅ |
| 2 | 快照（无障碍树） | `snapshot returns accessibility tree with usable element refs` | 快照含 `Click me`、含 `[ref=eN]`，且解析出的 ref 能直接当 target | ✅ |
| 3 | **点击** | `click on a button changes the DOM (and the change is observable)` | 点击前 `#click-result='not-clicked'`、`__clicks=0`；点击后 `'clicked:1'`、`__clicks=1` | ✅ |
| 4 | **点击计数** | `clicking twice is counted twice (real event, not a cached state)` | 点两次 → `__clicks=2`、文本 `clicked:2` | ✅ |
| 5 | 用 CSS 选择器点击 | `click works with a css selector as target (not only snapshot refs)` | `target:'#btn'` 也能点出 `clicked:1` | ✅ |
| 6 | **输入 + 提交** | `type fills the input and submit reflects the typed value` | 输入后 `#name.value === 'RClaw-Test-42'`；点 Submit 后 `#submit-result === 'submitted:RClaw-Test-42'` | ✅ |
| 7 | 表单填充 | `fill_form sets fields through the form action` | 接受则 DOM 真被填；不接受则必须**明确报错**（不允许静默） | ✅ |
| 8 | **滚动（JS）** | `scroll via evaluate moves window.scrollY` | 先断言页面真可滚（`scrollHeight > innerHeight+1000`）且 `scrollY===0`；`scrollTo(0,1200)` 后 `scrollY>0` 且读回一致 | ✅ |
| 9 | **滚动（键盘）** | `keyboard End scrolls the page to the bottom` | `press_key End` 后 `window.scrollY > 1000` | ✅ |
| 10 | **滚动（元素进入视口）** | `element.scrollIntoView reaches the page bottom element` | `#bottom` 的 `getBoundingClientRect().top` 落在视口内 | ✅ |
| 11 | 截图 | `screenshot returns a file link (image really captured)` | 响应含 `Screenshot` 与 `rclaw-browser-ops.png`；宿主磁盘真的出现 12KB PNG | ✅ |
| 12 | 悬停 | `hover triggers the onmouseover handler` | `#hover-result` 变成 `hovered` | ✅ |
| 13 | 执行多步代码 | `run_code executes multi-step browser code` | 接受则返回 `clicked:1`；不接受则明确报错 | ✅ |
| 14 | 错误路径：选择器不存在 | `click on a nonexistent selector reports an error instead of silently passing` | `### Error` + `does not match any elements` | ✅ |
| 15 | 错误路径：非法 action | `unknown action type reports an error` | `Tool "browser_this_action_does_not_exist" not found` | ✅ |
| 16 | 错误后会话自愈 | `session survives an error (the next real action still works)` | 先点不存在的元素报错，再点 `#btn` → `clicked:1` | ✅ |
| 17 | 可选能力探测（故意断言"不可用"） | `records which optional capabilities production does NOT expose` | `mouse_wheel` / `mouse_click_xy` / `pdf_save` 全部 `not found` | ✅（3/3 报错） |
| 18 | 快照 ref 解析器单测 | `parses refs from a snapshot yaml block` | 解析 yaml 里 `[ref=eN]` → `{ 'Click me': 'e4', Name: 'e7' }` | ✅ |
| 19 | 跳过原因自记录 | `documents the skip reason` | 服务在跑时按设计跳过 | ⏭️ (1 skipped) |

### 4.1 生产里"根本没有"的浏览器能力（只报告，不改）

`browser` 工具 → bridge 只在 `tools/list` 里拿到 **21 个工具**，因为桥接固定用 `--isolated`、**没有 `--caps`**，而 `filteredTools`（`coreBundle.js:60389`）只放行 `core*`：

```
browser_close  browser_resize  browser_console_messages  browser_handle_dialog
browser_evaluate  browser_file_upload  browser_fill_form  browser_press_key
browser_type  browser_navigate  browser_navigate_back  browser_network_requests
browser_run_code  browser_take_screenshot  browser_snapshot  browser_click
browser_drag  browser_hover  browser_select_option  browser_tabs  browser_wait_for
```

**没有**的能力（实测调用都返回 `Tool "..." not found`）：

| 能力 | 工具名 | 为什么没有 | 想要的话 |
| --- | --- | --- | --- |
| **原生滚轮滚动**（`page.mouse.wheel`） | `browser_mouse_wheel` | 属于 `capability: "vision"` | 需要 `--caps=vision`（实测加上后工具数 21→27，`deltaY:900` 让 `scrollY` 0→900） |
| 坐标点击 / 移动 / 拖拽 | `browser_mouse_click_xy`、`browser_mouse_move_xy`、`browser_mouse_drag_xy`、`browser_mouse_down`、`browser_mouse_up` | 同上（vision） | 同上 |
| 导出 PDF | `browser_pdf_save` | `capability: "pdf"` | `--caps=pdf` |
| 本地存储 / Cookie / 网络路由 / 追踪 / 视频等 | `browser_localstorage_*`、`browser_cookie_*`、`browser_route*`、`browser_start_tracing`… | 也是按 caps 过滤 | 按需开对应 caps |

**滚动怎么办？** 生产现有 3 条可用路径（本报告都已实测）：
1. `browser_evaluate` 里 `window.scrollTo(...)` / `element.scrollIntoView()` —— 最通用
2. `browser_press_key`（`End` / `PageDown` / `ArrowDown`）—— 键盘滚动
3. `browser_run_code` 里写 `await page.mouse.wheel(0, 900)` —— **注意这是"绕过 MCP 工具层"直接跑 Playwright 代码**，即使没开 vision cap 也能用（`browser_run_code` 本身是 core）

---

## 5. 生产缺陷清单（只报告，未修改）

### 缺陷 1【确定性，建议修】`browser` 工具的文档承诺了 `list_tools` / `fetch`，但 `execute()` 不支持（会转发成不存在的 MCP 工具）

- 现象：`execute({action:'list_tools'})` → 补前缀后发给 MCP 的工具名是 `browser_list_tools` → 返回
  `### Error Tool "browser_list_tools" not found`。
- 位置：
  - `container/agent-runner/builtin/tools/browser/index.ts:256`
    `const toolName = action.startsWith('browser_') ? action : \`browser_${action}\`;`
    上面只特判了 `action === 'close'`（`:236`），没有 `list_tools` / `fetch` 分支。
  - 同文件头部注释（`:20` 附近）写着使用场景含"会话管理：**列出工具**、关闭会话、HTTP 抓取"。
  - 宿主侧其实**有**对应的 handler：`BrowserIpcMcpService/ipc/handlers.py` 的 HANDLERS 表里有 `"list_tools": handle_list_tools` 和 `"browser_fetch": handle_fetch`；容器侧也有正确入口 `dist/builtin/utils/browserService.js:63`（`sendIpcRequest('list_tools')`，type 正确）。
  - 但 playwright-mcp 里**没有** `browser_list_tools` / `browser_fetch` 这两个工具名（`grep 'name: "browser_list_tools"'` / `'name: "browser_fetch"'` 在 `coreBundle.js` 里都是 0 命中），所以补前缀转发必然失败。
- 复现（服务在跑时，容器内）：
  ```ts
  // tests/tools/browser.test.ts 的 "records the execute({action:'list_tools'}) gap"
  const r = await execute({ action: 'list_tools' });   // → '### Error ... not found'（已实测）
  const ok = await listTools();                        // → 21 个工具的数组（正确入口）
  // fetch 未单独实测，但按同一路径推定为同样的 not found
  ```
- 影响：LLM 按注释尝试 `action:'list_tools'` 或 `action:'fetch'` 会稳定失败；
  工具名和宿主 HANDLERS 的 `type` 常量在这两处**对不上**（一个补 `browser_` 前缀、一个用裸名）。
- 建议修法（供参考，未实施）：在 `execute()` 里对 `list_tools` / `fetch` 走
  `browserService.listTools()` / `callBrowserMCPTool('browser_fetch', ...)`（或用裸 type），并把 metadata 与真实能力对齐。

### 缺陷 2【环境相关，高影响】桥接服务把 `PLAYWRIGHT_MCP_USER_DATA_DIR` 和 `--isolated` 一起传会直接崩

- 现象：只要环境里存在 `PLAYWRIGHT_MCP_USER_DATA_DIR`（或 `--user-data-dir`），MCP 在 config 阶段就抛异常退出（Node 栈停在 `coreBundle.js:65371`），浏览器会话永远建不起来。
- 位置：`BrowserIpcMcpService/ipc/handlers.py:96` 固定传 `--isolated`；而 `PLAYWRIGHT_MCP_USER_DATA_DIR` 由 `coreBundle.js:64381` 注入 → `validateBrowserConfig`（`coreBundle.js:64231`）：
  `if (browser.isolated && browser.userDataDir) throw new Error('Browser userDataDir is not supported in isolated mode.')`
- 实测：`PLAYWRIGHT_MCP_USER_DATA_DIR=/tmp/pwprofile1 cli.js --isolated` → 进程崩溃（不是返回错误响应，是 MCP 直接退出）。
- 影响：运维想用"固定 profile 目录"来规避 home 不可写 / 保留登录态时，会踩到；且报错位置在 MCP 内部，排查成本高。
- 规避（本轮采用）：不改服务，改 `HOME` / `PLAYWRIGHT_BROWSERS_PATH` 到可写目录。

### 缺陷 3【环境相关，中影响】macOS/Windows 默认 headed，无图形会话时静默失败（要等 60s IPC 超时）

- 现象：`~/Library/Caches/ms-playwright` 不可写时（终端沙箱 / MDM / 只读 home）：
  `Error: async initializeServer: EPERM: operation not permitted, open '<HOME>/Library/Caches/ms-playwright/b/browser@<hash>'`
  容器侧表现为 60s `Browser request timed out`，**错误信息只出现在宿主服务日志里**，容器侧完全看不到原因。
- 位置：
  - `BrowserIpcMcpService/ipc/handlers.py:96`（只传 `--isolated`，没有 headless / browsers-path 相关参数）
  - `src/channels/internalUtils/initBrowserService.ts:117`（`spawn(browserPath, [], { stdio: 'pipe' })` —— 没传 `env`，所以只能靠父进程环境变量注入）
  - MCP 侧：`coreBundle.js:64245`（headless 默认值）、`coreBundle.js:65147`（isolated 启动）
- 影响：CI / 无头服务器 / 受限沙箱里浏览器能力"看起来起了服务但全部超时"。
- 规避：宿主进程环境变量加 `PLAYWRIGHT_MCP_HEADLESS=1` 与可写的 `HOME`（或 `PLAYWRIGHT_BROWSERS_PATH`）。本轮脚本已按此实现。

### 非缺陷但在报告里说明的两点

1. **`browser_take_screenshot` 的 `type` 参数被服务吃掉**：`handlers.py` 把请求体的 `type` 当成"工具名"，所以容器侧**不能**传 `type:'png'|'jpeg'`；只能靠默认 `png`（本报告用例就是这么跑的，正常）。想指定格式目前无解 —— 这是桥接把"协议字段"和"工具参数"混在一个扁平的 JSON 里的结构性限制。
2. **`tests/helpers/setup.ts` 的夹具图原是 1×1 PNG**：saas 版 vision 走 dashscope 服务端限制 `height/width must be larger than 10`，1×1 必被 400 拒绝。已把夹具换成 **64×64**（135 bytes），这是**测试夹具修正**，不是生产问题；顺带说明：`modelService.test.ts` 的两条 vision 用例此前即使服务在跑也必然失败。

---

## 6. 复现命令总表

```bash
# 0) 前置：夹具页面（宿主，只需一次）
cd /Users/sept/workspace/Back/CloudModelVersion/RClaw-saas-mac
node container/agent-runner/tests/helpers/localPageServer.mjs 18099 &

# 1) 全量"需要服务"的 5 个文件（自动起服务、自动清理）
./container/run-live-tests.sh

# 2) 只测浏览器（不需要 dashscope）
SKIP_MODEL_SERVICE=1 KEEP_SERVICES=1 ./container/run-live-tests.sh \
  tests/tools/browser.test.ts tests/tools/browser-ops.test.ts tests/utils/browserService.test.ts

# 3) 离线全量（回归用，不需要任何服务）
./container/run-agent-tests.sh tests

# 4) 单独看"浏览器到底用哪个二进制"
cd browser-mcp-server/playwright-mcp-main
DEBUG=pw:browser HOME=/tmp/fakehome PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers \
  ../../runtime/node-darwin-arm64/bin/node packages/playwright-mcp/cli.js --isolated
#   然后 stdin 依次输入：
#   {"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"0.1.0","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}
#   {"jsonrpc":"2.0","method":"initialized","params":{}}
#   {"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"browser_navigate","arguments":{"url":"https://example.com"}}}

# 5) 验证 vision caps 打开后会多出 mouse_wheel（滚动）
HOME=/tmp/fakehome PLAYWRIGHT_BROWSERS_PATH=/tmp/pw-browsers \
  ../../runtime/node-darwin-arm64/bin/node packages/playwright-mcp/cli.js --isolated --caps=vision
#   tools/list → 27 个工具；browser_mouse_wheel{deltaY:900} → window.scrollY 0→900
```

---

## 7. 本轮改动的文件（全在测试侧）

| 文件 | 说明 |
| --- | --- |
| `container/start-host-services.ts`（新） | 宿主服务启动器：临时根目录 + 软链 + `chdir` + `HOME`/`PLAYWRIGHT_BROWSERS_PATH` + 单实例保护 + health 自检 + 写 `services.env` |
| `container/run-live-tests.sh`（新） | 一条命令：夹具页面 + 宿主服务 + 容器测试；服务复用；只清理自己启动的进程 |
| `container/agent-runner/run-agent-tests-live.sh`（新） | 同 `run-agent-tests.sh`，额外挂载 IPC、注入 `JID`/`BROWSER_TEST_BASE_URL`、单文件超时 240s |
| `container/agent-runner/tests/helpers/localPageServer.mjs`（新） | 夹具静态页面服务器（绑 `0.0.0.0`，自动解析宿主 IP） |
| `container/agent-runner/tests/helpers/browserFixture.ts`（新） | 夹具地址解析（`BROWSER_TEST_BASE_URL` → 容器 `/etc/resolv.conf` 网关 → 127.0.0.1） |
| `container/agent-runner/tests/helpers/browserOps.ts`（新） | 浏览器操作夹具：`act` / `evalPage` / `navigateAndSnapshot` / `parseRefs`（含 MCP 输出解析的两个坑） |
| `container/agent-runner/tests/fixtures/browser-page.html`（新） | 确定性夹具页（点击计数、表单、滚动区、hover） |
| `container/agent-runner/tests/tools/browser-ops.test.ts`（新） | 19 条浏览器操作真测 |
| `container/agent-runner/tests/tools/browser.test.ts` | `example.com` → 本地夹具；补 `list_tools` 真实入口 + 缺陷记录用例；`close` 挪到最后一个 describe（原来先 close 会打死后面对用例）；共 13 条 |
| `container/agent-runner/tests/utils/browserService.test.ts` | `example.com` → 本地夹具，并断言"真的导航到该页" |
| `container/agent-runner/tests/helpers/setup.ts` | 夹具图 1×1 → 64×64（dashscope 服务端尺寸限制） |

**未改动**：`container/agent-runner/builtin/**`、`dist/**`、`ModelIPCService/**`、`BrowserIpcMcpService/**`、后端 `src/**`、镜像，也没有 `git commit`、没有同步其它副本。

> 说明：`git status` 里出现的 `ModelIPCService/ipc/handlers.py`、`ModelIPCService/providers/client.py`、
> `ModelIPCService/tests/provider_check.py` 以及 `ModelIPCService/tests/{MODEL-SERVICE-REPORT.md,test_model_service_live.py}`、
> `ModelIPCService/requirements-dev.txt` **不是本轮改动**，是同一个工作副本上另有一条并行工作（模型服务方向）留下的。
> 本报告的模型服务部分只覆盖"通过 IPC 真跑起来 + 用例结果"，不评价那批改动。
> 另：本轮截图产物（`packages/playwright-mcp/rclaw-*.png`）已删除；`.playwright-mcp/` 输出目录本来就在 `.gitignore` 里。
