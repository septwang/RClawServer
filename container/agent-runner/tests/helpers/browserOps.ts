/**
 * ============================================================
 * 浏览器操作测试夹具（测试侧）
 * ============================================================
 *
 * 目的：让"各种浏览器操作"的断言写起来短、且断言的是【真的操作成功了】，
 * 而不是"没抛异常"。
 *
 * 两条铁律（本文件就是为它们服务的）：
 *   1. 必须走【生产同一套】能力：browser 工具 → browserService → 文件 IPC
 *      → BrowserIpcMcpService → playwright-mcp → Chrome。
 *      所以这里调用的是 dist/builtin/tools/browser/index.js 的 execute()。
 *   2. 断言必须落到"页面真的变了"：例如点击后 #click-result 文本变成
 *      clicked:1、滚动后 window.scrollY > 0。
 *      → 读取页面真实状态一律用 browser_evaluate（生产 tool 列表里有它）。
 *
 * MCP 返回的是 markdown 文本（不是结构化 JSON），所以这里做轻量解析：
 *   · "### Error\n..."                     → 失败
 *   · "### Result\n<json>"                 → evaluate 的结果
 *   · "### Snapshot\n```yaml\n...```"      → 无障碍快照（含 ref=eN）
 *
 * ============================================================
 */

import { execute as browserTool } from '../../dist/builtin/tools/browser/index.js';

/** 一次浏览器 action 的结果（保留原文，便于失败时打印） */
export interface BrowserResult {
  /** execute() 原样返回值（通常是 markdown 字符串） */
  raw: unknown;
  /** 字符串化后的内容 */
  text: string;
  /** 是否命中 MCP 的 "### Error" 分支 */
  isError: boolean;
  /** 错误摘要（isError 时） */
  errorText: string;
}

/** 执行一个浏览器 action（走生产 browser 工具） */
export async function act(
  action: string,
  payload: Record<string, unknown> = {}
): Promise<BrowserResult> {
  const raw: unknown = await browserTool({ action, payload } as any);
  const text: string =
    typeof raw === 'string' ? raw : JSON.stringify(raw ?? null);
  const isError: boolean = /^###\s*Error/m.test(text) || /"isError"\s*:\s*true/.test(text);
  let errorText = '';
  if (isError) {
    const m = /^###\s*Error\s*\n([\s\S]*?)(?:\n###|$)/m.exec(text);
    errorText = (m ? m[1] : text).trim();
  }
  return { raw, text, isError, errorText };
}

/**
 * 从 MCP 输出里取 "### Result" 后面那段。
 *
 * ⚠️ 不能用 /^###\s*Result\n([\s\S]*?)(?:\n###|$)/ 这种"见到 ### 就停"的写法：
 *   evaluate 的返回里，代码块 ```js ... ``` 内部经常出现 `###`（比如
 *   page.evaluate 生成的注释/字符串），非贪婪匹配会在【第一个】### 就截断，
 *   于是 JSON.parse 拿到半个对象 → 报 "Unexpected end of JSON input"，
 *   被 catch 吞掉后返回半个字符串，断言就变成
 *   "expected undefined to be 'not-clicked'"（实测踩过）。
 *
 * 正确做法：只认【行首】的 "### " 作为结束标记；如果是 JSON 就直接按
 * 括号配对扫描出完整的 JSON（字符串内的括号不算）。
 */
function extractResultSection(text: string): string {
  const m = /^###\s*Result\s*\n/m.exec(text);
  if (!m) return text.trim();
  const body = text.slice(m.index + m[0].length);
  // 行首 ### 才是下一个 section
  const end = /^###\s/m.exec(body);
  const section = (end ? body.slice(0, end.index) : body).trim();

  // 如果 section 以 JSON 起始，按括号配对截出完整 JSON（code block 里可能有 ###）
  if (section.startsWith('{') || section.startsWith('[')) {
    const balanced = scanBalancedJson(section);
    if (balanced) return balanced;
  }
  return section;
}

/** 从字符串开头扫描一个配平的 JSON 对象/数组（考虑字符串与转义） */
function scanBalancedJson(src: string): string | null {
  const open = src[0];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return src.slice(0, i + 1);
    }
  }
  return null;
}

/**
 * 在页面里跑一段 JS 并取回它的返回值。
 * 这是"页面真的变了吗"的唯一可信来源（点击/输入/滚动的断言都靠它）。
 *
 * ⚠️ 解析失败时一定把原文抛出来（不要静默返回 undefined）：
 *   否则断言会报 "expected undefined to be ..."，看不出是页面没打开、
 *   还是 MCP 换了输出格式、还是脚本本身报错。
 */
export async function evalPage<T = unknown>(fn: string): Promise<T> {
  const res = await act('evaluate', { function: fn });
  if (res.isError) {
    throw new Error(
      `browser_evaluate failed: ${res.errorText}\n--- full response ---\n${res.text}`
    );
  }
  const jsonish = extractResultSection(res.text);
  try {
    return JSON.parse(jsonish) as T;
  } catch {
    // 非 JSON 的返回值（例如字符串结果）原样返回；但空结果要报错
    if (!jsonish) {
      throw new Error(
        `browser_evaluate returned nothing parseable.\n--- full response ---\n${res.text}`
      );
    }
    return jsonish as unknown as T;
  }
}

/**
 * 打开夹具页面并返回无障碍快照 + ref 映射。
 *
 * ⚠️ 为什么 ref 从 navigate 的返回里取，而不是再调一次 snapshot：
 *   browser_snapshot 的响应对应的是【同一批 ref】，实际返回里不带内联树，
 *   而 browser_navigate 会自带 "### Snapshot\n```yaml ... [ref=eN] ...```"。
 *   （实测：每次动作后 MCP 都会把当时的页面快照附在响应里。）
 *   为了兼容两种行为，这里优先用 navigate 的返回；不够再补一次 snapshot。
 */
export async function navigateAndSnapshot(url: string): Promise<{
  nav: BrowserResult;
  snapshot: string;
  refs: Record<string, string>;
}> {
  const nav = await act('navigate', { url });
  let snapshot = nav.text;
  let refs = parseRefs(snapshot);
  if (Object.keys(refs).length === 0) {
    const snap = await act('snapshot');
    snapshot = snap.text;
    refs = parseRefs(snapshot);
  }
  return { nav, snapshot, refs };
}

/** 显式取一次快照（需要单独断言快照内容时用） */
export async function snapshot(): Promise<string> {
  const res = await act('snapshot');
  return res.text;
}

/**
 * 从快照里解析 ref 映射。
 * 形如：- button "Click me" [ref=e4]      → { 'Click me': 'e4' }
 *       - textbox "Name" [ref=e7]:        → { 'Name': 'e7' }
 * 同名的取第一个（夹具页面里每个控件名字唯一，够用且稳定）。
 */
export function parseRefs(snapshot: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /^\s*-\s*([a-z]+)\s+"([^"]*)"[^\n]*?\[ref=(e\d+)\]/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(snapshot)) !== null) {
    const [, , name, ref] = m;
    if (!(name in out)) out[name] = ref;
  }
  return out;
}

/** 等页面导航/脚本稳定（生产 wait_for 的最小用法） */
export async function waitFor(time: string): Promise<void> {
  await act('wait_for', { time });
}

/** 关闭浏览器会话（每个文件跑完都该做，避免会话残留） */
export async function closeSession(): Promise<void> {
  await act('close');
}
