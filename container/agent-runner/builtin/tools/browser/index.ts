/**
 * ============================================================
 * browser 工具 - 浏览器操作统一入口
 * ============================================================
 *
 * 调用浏览器服务的接口，执行网页自动化操作。
 * 这是一个统一入口，通过 action 参数指定具体操作。
 *
 * 使用场景：
 *   - 网页导航：访问指定 URL
 *   - 页面交互：点击、输入、悬停、按键、拖拽、表单填写、文件上传
 *   - 信息获取：截图、获取页面快照、获取控制台消息、网络请求
 *   - 标签页管理：新建、关闭、切换标签页
 *   - 会话管理：列出工具、关闭会话、HTTP 抓取
 *   - 代码执行：JavaScript 脚本、Playwright 代码片段
 *
 * 注意事项：
 *   - 页面快照（snapshot）返回可访问性树，比截图更适合 LLM 理解页面结构
 *   - 操作完成后建议调用 action='close' 释放浏览器资源
 *
 * ============================================================
 * LLM 调用格式（XML）：
 *
 *   <tool_call>
 *   <tool_name>browser</tool_name>
 *   <parameter name="action">navigate</parameter>
 *   <parameter name="payload">{"url":"https://example.com"}</parameter>
 *   </tool_call>
 *
 *   注意：
 *   - action 和 payload 是平级的两个 parameter 标签
 *   - payload 的值必须是合法的 JSON 字符串
 *   - 根据 action 不同，payload 里需要的字段也不同，详见下方 action 说明
 *
 * action 类型及 payload 示例：
 *   navigate        → payload: { "url": "https://..." }
 *   resize          → payload: { "width": 1280, "height": 800 }
 *   console_messages → payload: {} 或省略
 *   handle_dialog   → payload: { "action": "accept|dismiss", "promptText": "..." }
 *   evaluate        → payload: { "expression": "document.title" }
 *   file_upload     → payload: { "target": "...", "files": [...] }
 *   fill_form       → payload: { "target": "...", "data": {...} }
 *   press_key       → payload: { "target": "...", "key": "Enter" }
 *   type            → payload: { "target": "...", "text": "..." }
 *   snapshot        → payload: {} 或省略
 *   take_screenshot → payload: {} 或省略
 *   click           → payload: { "target": "..." }
 *   drag            → payload: { "source": "...", "target": "..." }
 *   hover           → payload: { "target": "..." }
 *   select_option   → payload: { "target": "...", "value": "..." }
 *   tabs            → payload: { "action": "list|new|close|select", "tabId": "..." }
 *   wait_for        → payload: { "time": 3000 } 或 { "text": "..." }
 *   network_requests → payload: {} 或省略
 *   run_code        → payload: { "code": "..." }
 *   navigate_back   → payload: {} 或省略
 *   close           → payload: {} 或省略
 *   list_tools      → payload: {} 或省略（列出当前 MCP 会话真实注册的全部工具，
 *                       补前缀后即宿主 handler browser_list_tools）
 *   fetch           → payload: { "url": "https://..." }（HTTP 抓取，无需浏览器）
 * ============================================================
 */

import { 
    callBrowserMCPTool, 
    close as browserClose
  } from '../../utils/browserService.js';
  
  /**
   * browser 工具的输入参数接口
   *
   * LLM 通过 XML 传入两个 parameter：
   *   - action: 操作类型（必填）
   *   - payload: 操作参数（选填，JSON 字符串或对象）
   *
   * 设计说明：
   *   字段名使用 "payload" 而非 "params"，是为了避免与 Agent 框架内部的
   *   "params/parameters" 保留字段冲突。很多框架用 params 表示"工具调用的
   *   整体参数集合"，如果业务字段也叫 params，会导致框架解析时丢弃该字段。
   */
  interface BrowserParams {
    /**
     * 操作类型（必填）
     *
     * 支持的值：
     *   "navigate"         - 导航到指定 URL
     *   "resize"           - 调整浏览器窗口大小
     *   "console_messages" - 获取控制台消息
     *   "handle_dialog"    - 处理浏览器对话框
     *   "evaluate"         - 执行 JavaScript 表达式
     *   "file_upload"      - 文件上传
     *   "fill_form"        - 填写表单
     *   "press_key"        - 按键
     *   "type"             - 输入文本
     *   "snapshot"         - 获取页面可访问性树快照（推荐 LLM 使用）
     *   "take_screenshot"  - 截图，返回 base64
     *   "click"            - 点击页面元素
     *   "drag"             - 拖拽元素
     *   "hover"            - 悬停在元素上
     *   "select_option"    - 选择下拉选项
     *   "tabs"             - 标签页管理
     *   "wait_for"         - 等待时间或元素出现
     *   "network_requests" - 获取网络请求记录
     *   "run_code"         - 执行 Playwright 代码片段
     *   "navigate_back"    - 后退
     *   "close"            - 关闭浏览器会话
     *   "list_tools"       - 列出当前 MCP 会话真实注册的全部工具（返回 { count, tools }）
     *   "fetch"            - HTTP 抓取（轻量级，不走浏览器）
     *
     * 兼容性说明：
     *   类型标注为 string 而非联合类型，是因为 LLM 可能传入任何字符串。
     *   如果传入的值不以 "browser_" 开头，会自动加上 "browser_" 前缀去匹配
     *   MCP 工具名 / 宿主 handler 名，例如 action="get_text" → browser_get_text，
     *   action="list_tools" → browser_list_tools（宿主 HANDLERS 里的同名通道）。
     *
     *   ⚠️ 唯一例外：fetch 需要 url 必填校验，所以在 execute() 里显式特判
     *      （见下面第 5 节），不参与统一补前缀。
     */
    action: string;
    
    /** 
     * 操作参数（选填）
     * 
     * 根据 action 不同，需要的字段也不同。
     * LLM 可以传入两种形式：
     *   1. JSON 字符串："{\"url\":\"https://...\"}"
     *   2. 对象：{ url: "https://..." }
     * 
     * 代码内部已做兼容处理，两种形式都能正确解析。
     * 
     * 兼容性说明：
     *   如果 LLM 把 payload 里的字段直接打平传到顶层（例如传了
     *   { action: "navigate", url: "..." } 而不是
     *   { action: "navigate", payload: { url: "..." } }），
     *   代码会自动把顶层的额外字段合并进 payload，保证调用不失败。
     */
    payload?: Record<string, any>;
  }
  
  /**
   * browser 工具的执行函数
   * 
   * 执行流程：
   *   1. 参数解析与兜底：处理 LLM 可能传入的各种格式
   *   2. 字段合并：把打平在顶层的参数合并进 payload
   *   3. 参数校验：确保 action 不为空
   *   4. 特殊操作处理：close 走独立逻辑；fetch 走宿主 handler（含 url 必填校验）
   *   5. 统一补前缀：action 不以 browser_ 开头就补上，再走浏览器服务
   * 
   * @param params - 浏览器操作参数，来自 Agent 框架的工具调用
   * @returns 操作结果，格式取决于具体 action
   */
  export async function execute(params: BrowserParams): Promise<any> {

    // ============================================================
    // 1. 参数解析（兜底所有 LLM 可能传的格式）
    // ============================================================
    // 
    // LLM 传参的不确定性：
    //   a) payload 可能是 JSON 字符串，需要 parse
    //   b) payload 可能是 undefined / null / 空字符串
    //   c) payload 可能已经是对象，直接使用
    //   d) action 可能不是 string 类型
    //
    // 这里做最全面的兜底，确保后续逻辑拿到干净的数据结构。
    // ============================================================
    
    // 打印原始输入，方便调试 Agent 传参问题
    console.error('[DEBUG] browser original params:', JSON.stringify(params));
    
    // 解构出 action 和 payload
    let { action, payload: actionPayload } = params;
    
    // ---- action 兜底 ----
    // 如果 action 不是字符串（比如 LLM 传了数字、null 等），强制转字符串
    if (typeof action !== 'string') {
      action = String(action || '');
    }
    
    // ---- payload 兜底 ----
    // 场景 A：payload 是 JSON 字符串 → 尝试 parse 成对象
    if (typeof actionPayload === 'string') {
      try {
        actionPayload = JSON.parse(actionPayload);
      } catch {
        // parse 失败（比如传了 "abc" 这种非法 JSON），降级为空对象
        actionPayload = {};
      }
    }
    
    // 场景 B：payload 是 null / undefined / 非对象类型 → 置为空对象
    if (!actionPayload || typeof actionPayload !== 'object') {
      actionPayload = {};
    }
    
    // ============================================================
    // 2. 把 LLM 可能直接传在顶层 params 里的参数合并进 payload
    // ============================================================
    // 
    // 背景：某些 Agent 框架或 LLM 可能会把 payload 里的字段直接打平
    // 传到顶层，例如：
    //   { action: "navigate", url: "https://example.com" }
    // 而不是标准的：
    //   { action: "navigate", payload: { url: "https://example.com" } }
    //
    // 这里遍历顶层所有 key，把 action 和 payload 之外的字段全部
    // 合并进 actionPayload，保证兼容性。
    // ============================================================
    
    // knownKeys：顶层保留字段列表，不在这个列表里的都认为是打平的 payload 字段
    const knownKeys = ['action', 'payload'];
    
    for (const key of Object.keys(params)) {
      // 跳过保留字段
      if (knownKeys.includes(key)) {
        continue;
      }
      // 把打平的字段合并进 payload
      (actionPayload as any)[key] = (params as any)[key];
    }
    
    // ============================================================
    // 3. 参数校验
    // ============================================================
    
    if (!action || action.trim() === '') {
      throw new Error(
        'browser tool call failed: action parameter cannot be empty.' +
        'Please specify a valid action type, e.g. navigate, click, snapshot, etc.'
      );
    }
    
    // ============================================================
    // 4. 特殊操作处理
    // ============================================================
    // close 不需要走 MCP 工具调用，直接处理并返回。
    // ============================================================
    
    /**
     * 关闭浏览器会话
     * 调用独立的 browserClose 函数，释放所有浏览器资源。
     * 建议每次浏览器操作完成后都调用一次，避免资源泄漏。
     */
    if (action === 'close') {
      await browserClose();
      return { 
        success: true, 
        message: 'Browser session closed, all resources released' 
      };
    }
    
    // ============================================================
    // 5. 宿主 handler 通道：fetch（唯一特判）
    // ============================================================
    //
    // fetch 的目标【不是】 Playwright MCP 工具，而是 BrowserIpcMcpService
    // 在 HANDLERS 里自己注册的宿主 handler：
    //   · fetch → HANDLERS["browser_fetch"]（宿主就是这么起名的：带前缀，
    //              但它不是 MCP 工具，转发给 MCP 一定 not found）
    //
    // 这里特判【只是】为了做 url 必填校验：payload 少了 url 时如果照样转发，
    // 会变成一次无参调用并静默失败（拿不到任何有用信息）。
    // 约定：payload = { url: "https://..." }，返回 { content, url, status }。
    //
    // ⚠️ list_tools 【不在这里】特判：宿主 handler 已统一命名为
    //    browser_list_tools（与 browser_close / browser_fetch 同一命名规则），
    //    所以 action="list_tools" 走下面第 6 节"统一补 browser_ 前缀"
    //    就能命中，返回 { tools: [{name, description}], count }。
    //    原来那条"裸名 list_tools 显式映射"已删除 —— 容器侧只剩补前缀一条规则。
    // ============================================================

    if (action === 'fetch' || action === 'browser_fetch') {
      const fetchUrl = (actionPayload as any)?.url;
      if (typeof fetchUrl !== 'string' || fetchUrl.trim() === '') {
        throw new Error(
          'browser tool call failed: action="fetch" requires a url, e.g. ' +
            '{ action: "fetch", payload: { url: "https://wttr.in/Shanghai?format=3" } }'
        );
      }
      console.error('[DEBUG] browser fetch ->', fetchUrl);
      return await callBrowserMCPTool('browser_fetch', { url: fetchUrl });
    }

    // ============================================================
    // 6. 统一补前缀（唯一命名规则）
    // ============================================================
    // 
    // 拼接完整的目标名（MCP 工具名 与 宿主 handler 名 共用同一命名规则）：
    //   - 如果 action 已经以 "browser_" 开头，直接使用
    //   - 否则加上 "browser_" 前缀
    // 
    // 例如：action="navigate" → "browser_navigate"
    //       action="browser_navigate" → "browser_navigate"
    //       action="list_tools" → "browser_list_tools"（宿主 HANDLERS 同名通道）
    //       action="browser_list_tools" → "browser_list_tools"
    // ============================================================
    
    const toolName = action.startsWith('browser_') ? action : `browser_${action}`;
    
    // 打印最终调用信息，方便调试
    console.error('[DEBUG] browser final call:', toolName, JSON.stringify(actionPayload));
    
    // 调用浏览器服务
    const result = await callBrowserMCPTool(toolName, actionPayload);
    
    return result;
  }
  
  /**
   * 工具的元数据（用于动态加载、文档生成、Agent 工具列表展示）
   * 
   * 注意：参数名使用 "payload" 而非 "params"，避免与框架保留字段冲突。
   */
  export const metadata = {
    name: 'browser',
    description: 'Browser automation operations - navigate, resize, console_messages, handle_dialog, evaluate, file_upload, fill_form, press_key, type, snapshot, take_screenshot, click, drag, hover, select_option, tabs, wait_for, network_requests, run_code, navigate_back, close, list_tools, fetch',
    parameters: [
      {
        name: 'action',
        type: 'string',
        required: true,
        description: 'Action type: navigate, resize, console_messages, handle_dialog, evaluate, file_upload, fill_form, press_key, type, snapshot, take_screenshot, click, drag, hover, select_option, tabs, wait_for, network_requests, run_code, navigate_back, close, list_tools, fetch'
      },
      {
        name: 'payload',
        type: 'object',
        required: false,
        description: 'Operation parameters, JSON object. Different fields are required for different actions, e.g. navigate/fetch requires { url }; list_tools/close need no payload'
      },
    ],
    returns: {
        result: 'object - Operation result, varies by action type (list_tools returns { count, tools: [{name, description}] }; fetch returns { content, url, status })',
        elapsed_ms: 'number - Execution time in milliseconds'
    }
  };