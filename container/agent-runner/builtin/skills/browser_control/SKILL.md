---
name: browser_control
description: 操作浏览器的技能：打开网页、点击、输入、按键、拖拽、填表单、上传文件、滚动、读页面快照、截图与存 PDF、读写 cookie 与 localStorage/sessionStorage、拦截并 mock 网络请求、调试录屏与 verify_* 页面校验，以及不开浏览器的轻量 HTTP 抓取；web 搜索只是其中一种用法。
overview: 本技能通过 browser 工具操作宿主的真实浏览器（Playwright MCP，可选能力已全开 vision/pdf/devtools/storage/testing/network/config，共 64 个 action）。凡是"打开某个网页、在页面上点点填填、把页面内容/截图/PDF 取回来、读写浏览器里的登录态与存储、查看或 mock 网络请求、模拟断网、给页面写断言"都用它；纯抓取可用 fetch（不开浏览器）。web 搜索只是"导航到搜索引擎再读快照"的一个场景 —— 按用户时区选可访问的搜索引擎（中国大陆访问不了 Google、GitHub、Reddit，优先 Bing/百度）。完整动作清单见文末附录；不确定有哪些 action 时，先 browser(action: "list_tools", payload: {}) 列一次实时清单，不要猜名字。
use_cases:
  - 浏览器操作：打开网页、点击、输入、按键、拖拽、滚动、填表单、上传文件、多标签页
  - 页面内容提取：snapshot 读可访问性树、evaluate 执行 JS、run_code 跑 Playwright 片段、fetch 轻量抓取
  - 页面产物：截图（png/jpeg/整页/局部）、把当前页存成 PDF、导出/恢复 storage state
  - 浏览器状态与网络：cookie 与 localStorage/sessionStorage 读写、网络请求查看、route mock、离线模拟
  - 调试与测试：控制台消息、highlight 与 locator、tracing 与录屏、verify_* 断言
  - web 搜索与信息查询：查找最新资料、验证事实、浏览特定网页内容
---

> **⚠️ 铁律：用完必须关闭浏览器**
>
> 每次浏览器任务结束 —— **成功、失败、报错、被用户中止、或中途换去做别的事** —— 都必须调用
> `browser(action: "close", payload: {})` 释放会话。
>
> 浏览器是宿主上的独立进程，不 close 它会一直占着内存/端口，直到超时被回收；**不要留着"下次复用"**，
> 也不要只在心里记着。收尾动作固定是：`close` → 再向用户汇报/继续别的步骤。

## 执行步骤

> 下面的步骤是"web 搜索"这一种用法的示例流程。浏览器的完整能力（64 个 action）见文末附录，
> 其他用法（填表单、截图存 PDF、看网络请求、mock 接口、写测试……）直接照附录调用即可。

### 步骤零（推荐）：不确定有哪些 action 时，先列一次实时清单

`browser(action: "list_tools", payload: {})` → 返回 `{ count, tools }`，即当前 MCP 会话真实注册的全部工具（本轮为 64 个）。

**不要猜 action 名字**：名字猜错只会拿到 "Tool not found"，直接列一次清单最省事。

### 步骤一：提取搜索关键词

**触发条件：**
- 用户明确要求搜索（如"帮我搜一下XXX"）
- 或者 Agent 为了完成用户任务，需要获取外部信息

**提取关键词：**
- 用户明确搜索：去掉"帮我搜"、"查一下"等前缀，提取核心关键词
- Agent 自主搜索：根据当前任务需要，提炼关键词

### 步骤二：选择搜索引擎并打开

根据步骤一确定的需求，直接 navigate 到目标 URL：

`browser(action: "navigate", payload: { url: "目标网址" })`

目标网址可能是：
- 搜索引擎（Bing/百度）
- 用户指定的具体网站
- Agent 根据任务判断的网站

示例：
- **Bing**：`https://cn.bing.com/search?q=关键词`
- **百度**：`https://www.baidu.com/s?wd=关键词`

**示例**
示例一：百度搜索人工智能

`browser(action: "navigate", payload: { url: "https://www.baidu.com/s?wd=人工智能" })`

### 步骤三：提取并分析内容

调用 browser 工具获取页面快照：

`browser(action: "snapshot", payload: {})`

从快照中提取关键信息：
- 标题：`heading` 或 `link` 元素
- 正文：`paragraph`、`article`、`main` 区域
- 列表项：`listitem` 内的内容

根据得到的信息判断是否点击进去看完整内容。如果得到足够信息，直接跳转到步骤六。

### 步骤四：点击查看详情（按需）

如需查看详情：

`browser(action: "click", payload: { target: "标题文本" })`

等待加载后再次 snapshot 获取详情页内容。

### 步骤五：返回上一页（按需）

继续查看下一条结果前，先返回：

`browser(action: "navigate", payload: { url: "原来的页面 URL" })`

（也可以直接用 `browser(action: "navigate_back", payload: {})` 回退到上一页。）

### 步骤六：滚动加载更多（按需）

如果页面需要滚动加载更多内容：

`browser(action: "wait_for", payload: { "time": 3 })`

`browser(action: "snapshot", payload: {})`

根据得到的信息判断是否继续。如果信息不够更换搜索词，跳到步骤二。如果得到足够信息，继续执行步骤七。

### 步骤七：关闭浏览器（必做，不能跳过）

**任务结束必须关闭浏览器**（成功、失败、报错、被中止都要关）。调用 browser 工具释放资源：

`browser(action: "close", payload: {})`

不 close 会一直占着宿主上的浏览器进程和资源 —— 这是本技能的收尾铁律，不要以"下次还要用"为由留着。

### 步骤八：配合用户任务或用户问题进行回复

**情况一：用户让你帮忙查的**

调用 send_media 回复，每条结果用 link 卡片：

`send_media(msgType: "link", items: [{ content: "详情页URL", caption: "标题", text: "从详情页提取的关键信息摘要" }])`

并在最后加上你的简短总结。

**情况二：你自己为了完成用户任务搜索的**

配合你的任务完成情况判断是否需要回复用户，把搜索到的信息用在任务中即可。

**示例**
示例一：用户要求搜索人工智能新闻

`browser(action: "navigate", payload: { url: "https://www.baidu.com/s?wd=人工智能" })`

`browser(action: "snapshot", payload: {})`

`browser(action: "close", payload: {})`

`send_media(msgType: "link", items: [{ content: "https://...", caption: "人工智能最新进展", text: "这篇报道介绍了AI在医疗领域的应用..." }])`

## 注意事项

1. **用完必须关闭浏览器（最重要）**：任务一结束就调 `browser(action: "close", payload: {})`，**成功、失败、报错、被中止都要关**。浏览器是宿主上的独立进程，不关会一直占着资源；不要以"下次还要用"为由留着，也不要忘记收尾

2. **不确定有哪些 action 时，先 `browser(action: "list_tools", payload: {})` 列一次实时清单（返回 `{ count, tools }`），不要猜名字**；完整动作清单见文末附录

3. 浏览器的可选能力已全开（vision/pdf/devtools/storage/testing/network/config），实际注册 **64** 个 action；另有 `check`、`uncheck`、`reload`、`navigate_forward`、`press_sequentially`、`keydown`、`keyup`、`console_clear`、`network_clear` 这 9 个名字**没有注册**，调用只会得到 "Tool not found"，不要用

4. 搜索失败时告知用户"搜索暂时不可用，请稍后重试或换个关键词"

5. 如果搜索结果质量差，可以自主切换搜索引擎

6. 注意用户所在时区如果是中国大陆，Google、GitHub、Reddit 等部分外国网站无法访问

7. 不要编造搜索结果，所有信息必须从工具返回中获取

########## 附录：浏览器工具 Action 完整列表（真实 64 个 + 2 个宿主通道）##########

> **不确定有哪些 action 时，先 `browser(action: "list_tools", payload: {})` 列一次实时清单（返回 `{ count, tools }`），不要猜名字。**
>
> 下面是同一份清单的静态整理，按分类给出每个 action 的 payload 要点；标 **必填** 的字段缺了会直接报错。
> 数字出处：Playwright MCP `tools/list`（启动参数 `--isolated --caps=vision,pdf,devtools,storage,testing,network,config`）= **core 21 + caps 43 = 64**，另加宿主通道 `fetch`、`list_tools`，合计 **66** 个可调用 action。
> 写法说明：`action` 带不带 `browser_` 前缀都等价（`"navigate"` ≡ `"browser_navigate"`）；无必填项的 action 可以只写 `payload: {}` 或干脆省略 payload。

### 一、基础导航与页面（7 个，core）
- `browser(action: "navigate", payload: { url: "https://..." })` —— 打开网址，**url 必填**
- `browser(action: "navigate_back", payload: {})` —— 后退到上一页
- `browser(action: "resize", payload: { width: 1280, height: 800 })` —— 调整窗口大小，**width、height 必填**
- `browser(action: "tabs", payload: { action: "list" })` —— 标签页管理，**action 必填**，取值 `list` / `new` / `close` / `select`；`index`（close/select 用）、`url`（new 用）可选
- `browser(action: "wait_for", payload: { time: 3 })` —— 等待，`time`（**单位是秒**，服务端上限 30 秒）/ `text`（等文本出现）/ `textGone`（等文本消失）三者至少给一个
- `browser(action: "handle_dialog", payload: { accept: true })` —— 处理 alert/confirm/prompt，**accept 必填**（true 确认 / false 取消）；`promptText` 可选（prompt 弹窗要输入的文本）
- `browser(action: "close", payload: {})` —— 关闭浏览器会话，释放资源（用完必调）

### 二、快照与产物（3 个）
- `browser(action: "snapshot", payload: {})` —— 取页面可访问性树（**推荐，比截图省 token 且能拿到可点的 ref**）；可选 `target`、`depth`、`filename`
- `browser(action: "take_screenshot", payload: { type: "png" })` —— 截图（core）；`type` 可选 `png` / `jpeg`（默认 png），`target` 截局部元素、`fullPage: true` 截整页、`filename` 可选
- `browser(action: "pdf_save", payload: { filename: "page.pdf" })` —— 把当前页存成 PDF（caps: pdf）；`filename` 可选，默认 `page-{时间戳}.pdf`

### 三、交互：点击 / 输入 / 拖拽 / 表单（8 个，core）
- `browser(action: "click", payload: { target: "..." })` —— 点击，**target 必填**（snapshot 里的元素 ref，或唯一选择器）；`doubleClick`、`button`(left/right/middle)、`modifiers` 可选
- `browser(action: "type", payload: { target: "...", text: "..." })` —— 输入文本，**target、text 必填**；`submit: true` 输入后回车、`slowly: true` 逐字符敲（触发页面按键事件）
- `browser(action: "press_key", payload: { key: "Enter" })` —— 按键，**key 必填**（如 `ArrowLeft`、`a`）
- `browser(action: "hover", payload: { target: "..." })` —— 悬停，**target 必填**
- `browser(action: "drag", payload: { startTarget: "...", endTarget: "..." })` —— 元素间拖拽，**startTarget、endTarget 必填**
- `browser(action: "select_option", payload: { target: "...", values: ["选项文本"] })` —— 选下拉项，**target、values 必填**
- `browser(action: "fill_form", payload: { fields: [{ name: "用户名", type: "textbox", value: "abc", target: "..." }] })` —— 批量填表，**fields 必填**；每项 `type` ∈ `textbox|checkbox|radio|combobox|slider`，checkbox 的 `value` 用 `"true"`/`"false"`，combobox 填选项文本
- `browser(action: "file_upload", payload: { paths: ["/绝对/路径/文件.png"] })` —— 文件上传（**绝对路径**，可多个）；不传 `paths` = 取消文件选择框

### 四、滚动与鼠标（6 个，caps: vision，用坐标操作）
- `browser(action: "mouse_wheel", payload: { deltaX: 0, deltaY: 900 })` —— 原生滚轮，**deltaX、deltaY 必填**
- `browser(action: "mouse_move_xy", payload: { x: 100, y: 200 })` —— 移动鼠标，**x、y 必填**
- `browser(action: "mouse_click_xy", payload: { x: 100, y: 200 })` —— 坐标点击，**x、y 必填**；`button`、`clickCount`、`delay` 可选
- `browser(action: "mouse_drag_xy", payload: { startX: 10, startY: 10, endX: 300, endY: 200 })` —— 坐标拖拽，**startX、startY、endX、endY 必填**
- `browser(action: "mouse_down", payload: { button: "left" })` —— 按下鼠标，`button` 可选（默认 left）
- `browser(action: "mouse_up", payload: { button: "left" })` —— 松开鼠标，`button` 可选（默认 left）

### 五、存储：cookie / localStorage / sessionStorage（17 个，caps: storage）
- `browser(action: "cookie_list", payload: {})` —— 列出 cookie；`domain`、`path` 可选过滤
- `browser(action: "cookie_get", payload: { name: "sid" })` —— 取某个 cookie，**name 必填**
- `browser(action: "cookie_set", payload: { name: "sid", value: "123" })` —— 写 cookie，**name、value 必填**；`domain`、`path`、`expires`、`httpOnly`、`secure`、`sameSite`(Strict/Lax/None) 可选
- `browser(action: "cookie_delete", payload: { name: "sid" })` —— 删某个 cookie，**name 必填**
- `browser(action: "cookie_clear", payload: {})` —— 清空全部 cookie
- `browser(action: "localstorage_list", payload: {})` —— 列出全部 localStorage
- `browser(action: "localstorage_get", payload: { key: "token" })` —— 读，**key 必填**
- `browser(action: "localstorage_set", payload: { key: "token", value: "abc" })` —— 写，**key、value 必填**
- `browser(action: "localstorage_delete", payload: { key: "token" })` —— 删，**key 必填**
- `browser(action: "localstorage_clear", payload: {})` —— 清空
- `browser(action: "sessionstorage_list", payload: {})` —— 列出全部 sessionStorage
- `browser(action: "sessionstorage_get", payload: { key: "token" })` —— 读，**key 必填**
- `browser(action: "sessionstorage_set", payload: { key: "token", value: "abc" })` —— 写，**key、value 必填**
- `browser(action: "sessionstorage_delete", payload: { key: "token" })` —— 删，**key 必填**
- `browser(action: "sessionstorage_clear", payload: {})` —— 清空
- `browser(action: "storage_state", payload: { filename: "state.json" })` —— 导出登录态（cookie + localStorage）到文件；`filename` 可选
- `browser(action: "set_storage_state", payload: { filename: "state.json" })` —— 从文件恢复登录态，**filename 必填**（会先清空现有 cookie/localStorage）

### 六、网络（5 个）
- `browser(action: "network_requests", payload: {})` —— 列出本次加载以来的请求（core）；`static`、`requestBody`、`requestHeaders`（默认 false）、`filter`（URL 正则，如 `"/api/.*user"`）、`filename` 可选
- `browser(action: "route", payload: { pattern: "**/api/users" })` —— mock 接口，**pattern 必填**；`status`（默认 200）、`body`、`contentType`、`headers`、`removeHeaders` 可选
- `browser(action: "unroute", payload: { pattern: "**/api/users" })` —— 取消路由；`pattern` 可选，省略 = 清掉全部路由
- `browser(action: "route_list", payload: {})` —— 列出当前所有路由
- `browser(action: "network_state_set", payload: { state: "offline" })` —— 模拟断网/恢复，**state 必填**，取值 `online` / `offline`

### 七、调试、测试与脚本执行（17 个）
- `browser(action: "evaluate", payload: { function: "() => document.title" })` —— 页面里执行 JS（core），**function 必填**；`target` 可选（在元素上执行时回调收到 element）、`filename` 可选
- `browser(action: "run_code", payload: { code: "async (page) => { return await page.title(); }" })` —— 跑 Playwright 片段（core）；`code` 或 `filename` 二选一
- `browser(action: "console_messages", payload: {})` —— 取控制台消息（core）；`level` ∈ `error|warning|info|debug`（默认 info，含更高级别）、`all`、`filename` 可选
- `browser(action: "highlight", payload: { target: "..." })` —— 高亮元素（caps: devtools），**target 必填**；`element`、`style`（内联 CSS）可选
- `browser(action: "hide_highlight", payload: { target: "..." })` —— 取消高亮；`target` 可选（要与 highlight 时一致）
- `browser(action: "pick_locator", payload: {})` —— 等用户在浏览器里点选一个元素，返回它的 ref 与 locator
- `browser(action: "resume", payload: { step: true })` —— 脚本暂停后继续；`step: true` 表示下个动作前再暂停，`location: "x.spec.ts:42"` 可选
- `browser(action: "start_tracing", payload: {})` —— 开始录 trace
- `browser(action: "stop_tracing", payload: {})` —— 结束录 trace
- `browser(action: "start_video", payload: { filename: "run.webm" })` —— 开始录屏；`filename`、`size` 可选
- `browser(action: "stop_video", payload: {})` —— 结束录屏
- `browser(action: "video_chapter", payload: { title: "登录" })` —— 在录屏里插章节卡片，**title 必填**；`description`、`duration`(毫秒) 可选
- `browser(action: "generate_locator", payload: { target: "..." })` —— 为元素生成测试用 locator（caps: testing），**target 必填**
- `browser(action: "verify_text_visible", payload: { text: "登录成功" })` —— 断言文本可见，**text 必填**
- `browser(action: "verify_element_visible", payload: { role: "button", accessibleName: "提交" })` —— 断言元素可见，**role、accessibleName 都必填**（从 snapshot 里读）
- `browser(action: "verify_list_visible", payload: { element: "结果列表", target: "...", items: ["A", "B"] })` —— 断言列表可见，**element、target、items 都必填**
- `browser(action: "verify_value", payload: { type: "textbox", element: "用户名", target: "...", value: "abc" })` —— 断言元素的值，**type、element、target、value 都必填**；`type` ∈ `textbox|checkbox|radio|combobox|slider`，checkbox 用 `"true"`/`"false"`

### 八、配置与清单（3 个，其中 2 个是宿主通道，不计入 64）
- `browser(action: "list_tools", payload: {})` —— **宿主通道**，列实时清单 → `{ count, tools }`；不确定名字就先调它
- `browser(action: "get_config", payload: {})` —— 查看 CLI 参数/环境变量/配置文件合并后的最终配置（caps: config）
- `browser(action: "fetch", payload: { url: "https://..." })` —— **宿主通道**，轻量 HTTP 抓取，**url 必填**，不开浏览器；返回 `{ content, url, status }`

**没注册、不要用**（名字在 Playwright MCP 里存在，但当前 caps 下没有注册，调用只会得到 "Tool not found"）：
`check`、`uncheck`、`reload`、`navigate_forward`、`press_sequentially`、`keydown`、`keyup`、`console_clear`、`network_clear`。
