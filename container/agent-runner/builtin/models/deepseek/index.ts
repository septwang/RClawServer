/**
 * DeepSeek API 适配器 —— Anthropic Messages 协议版
 *
 * ============================================================
 * 为什么从 OpenAI 兼容改成 Anthropic 协议（2026-10-24）
 * ============================================================
 * DeepSeek 官方文档明确写着：
 *   「请使用 anthropic 作为 provider type。使用 openai 类型会触发 400 错误：
 *     The reasoning_content in the thinking mode must be passed back to the API.
 *     DeepSeek 要求将模型输出的 reasoning_content 在下一次请求中原样回传，
 *     OpenAI 集成不支持此机制。改用 Anthropic Messages API 端点可以完全避免此问题。」
 *   来源：https://api-docs.deepseek.com/zh-cn/quick_start/agent_integrations/copilot_cli/
 *
 * 以前那种「手工把 reasoning_content 塞回 messages」的做法有两个死穴：
 *   ① 空 reasoning / 某一轮被上层丢掉 ⇒ 下一轮缺字段 ⇒ 400
 *   ② 上层给 reasoning 加了前缀（防幻觉）⇒ 不是"原样" ⇒ 400
 * 换成 Messages 协议后，思考过程由协议的 thinking block 管 ✓ 不再手工回传 ✓
 *
 * 端点：https://api.deepseek.com/anthropic/v1/messages
 * 认证：x-api-key + anthropic-version: 2023-06-01
 *
 * 对外结构保持不变：{ content, usage, tool_calls, reasoning_content }
 *   ⇒ 上层（modelManager / messageHandler）一行都不用改
 */

import axios from 'axios';

interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool';
  /**
   * string | block[] — image turns arrive as an array of Anthropic blocks:
   *   [ {type:'text', text}, {type:'image', source:{type:'base64',…}} ]
   * History messages are always plain strings (file names only).
   */
  content: string | null | any[];
  tool_calls?: any[];        // 统一格式 { id, function: { name, arguments } }
  tool_call_id?: string;
  name?: string;
  reasoning_content?: string;
}

interface ModelConfig {
  model: string;
  apiKey: string;
  baseUrl?: string;
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  stop?: string[];
  stream?: boolean;
}

/**
 * 统一 messages → Anthropic messages
 *   · system 提到顶层 ✓
 *   · assistant.tool_calls → tool_use block ✓
 *   · role:'tool' → user 里的 tool_result block ✓（Anthropic 强制要求）
 *   · 相邻的 user + tool 合并成一条 user（Anthropic 要求 tool_result 紧跟 tool_use）
 */
function convertMessages(messages: Message[], allowVision: boolean): { system: string | null; out: any[] } {
  let system: string | null = null;
  const out: any[] = [];

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];

    // Anthropic allows ONE top-level system. Keep the first as `system` and fold
    // every later system message into user text, otherwise the protocol drops
    // them and reminders/warnings never reach the model.
    if (m.role === 'system') {
      const txt = typeof m.content === 'string' ? m.content : '';
      if (system === null) {
        system = txt;
      } else if (txt) {
        out.push({ role: 'user', content: [{ type: 'text', text: txt }] });
      }
      continue;
    }

    if (m.role === 'user') {
      // 下一条是 tool 结果 ⇒ 合并成 tool_result（Anthropic 要求放在 user 里）
      if (i + 1 < messages.length && messages[i + 1].role === 'tool') {
        const t = messages[i + 1];
        const blocks: any[] = toContentBlocks(m.content, 'user', allowVision);
        blocks.push({
          type: 'tool_result',
          tool_use_id: t.tool_call_id,
          content: typeof t.content === 'string' ? t.content : ''
        });
        out.push({ role: 'user', content: blocks });
        i++;
      } else {
        // ★本轮带图就是从这里进去的★（content 是数组 ⇒ 保留 image block ✓）
        const blocks = toContentBlocks(m.content, 'user', allowVision);
        out.push({ role: 'user', content: blocks.length > 0 ? blocks : '' });
      }
      continue;
    }

    if (m.role === 'assistant') {
      const blocks: any[] = toContentBlocks(m.content, 'assistant', allowVision);
      // DeepSeek/Anthropic thinking mode: reasoning must be echoed back as a
      // thinking block, otherwise the API returns 400.
      if ((m as any).reasoning_content) {
        blocks.unshift({ type: 'thinking', thinking: String((m as any).reasoning_content) });
      }
      if (m.tool_calls && m.tool_calls.length > 0) {
        for (const tc of m.tool_calls) {
          const func = tc.function || tc;
          const name = func.name || tc.name;
          let input = func.arguments !== undefined ? func.arguments : (tc.input || {});
          if (typeof input === 'string') {
            try { input = JSON.parse(input); } catch { input = {}; }
          }
          blocks.push({ type: 'tool_use', id: tc.id, name, input });
        }
      }
      out.push({ role: 'assistant', content: blocks.length > 0 ? blocks : (m.content || '') });
      continue;
    }

    if (m.role === 'tool') {
      // 孤立 tool 消息（上一条不是 user）⇒ 自己包成一条 user ✓
      out.push({
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: m.tool_call_id,
          content: typeof m.content === 'string' ? m.content : ''
        }]
      });
    }
  }

  // Anthropic 要求首条必须是 user ✓ 且不能以 assistant 结尾用 tool_use 期待结果 ✓
  // 这里只做最基本的首条修正（避免 400）
  if (out.length === 0 || out[0].role !== 'user') {
    out.unshift({ role: 'user', content: '（继续）' });
  }
  // ★必须补配对★（不然 Anthropic 直接 400 ✓）
  return { system, out: fixToolPairing(normalizeToolBlocks(mergeAdjacentUsers(out))) };
}

/**
 * Vision support: DeepSeek only ships image input on deepseek-flash.
 * Unsupported models get text only (image blocks dropped) — never a 400.
 */
function supportsVision(model: string): boolean {
  return /deepseek-flash/i.test(model);
}

/**
 * Normalize a message content into Anthropic blocks.
 *   string / text block -> text block
 *   image block         -> kept (Anthropic shape)
 *   image_url block     -> converted to image block (data URL or remote URL)
 * Images are dropped when role !== 'user' or the model has no vision support.
 */
function toContentBlocks(content: any, role: string, allowVision: boolean): any[] {
  const out: any[] = [];
  const keepImage = allowVision && role === 'user';

  const pushText = (t: string) => { if (t) out.push({ type: 'text', text: t }); };

  if (typeof content === 'string') {
    pushText(content);
    return out;
  }
  if (!Array.isArray(content)) return out;

  for (const b of content) {
    if (!b || typeof b !== 'object') continue;

    if (b.type === 'text') { pushText(String(b.text || '')); continue; }

    if (b.type === 'image') {
      if (keepImage) out.push({ type: 'image', source: b.source });
      continue;
    }

    // OpenAI 形态：{ type:'image_url', image_url:{ url } }
    if (b.type === 'image_url') {
      if (!keepImage) continue;
      const url = b.image_url?.url || b.image_url;
      if (typeof url !== 'string') continue;
      const m = url.match(/^data:([^;]+);base64,([\s\S]*)$/);
      if (m) {
        out.push({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } });
      } else {
        out.push({ type: 'image', source: { type: 'url', url } });
      }
      continue;
    }
  }
  return out;
}

/**
 * Final normalization for Anthropic tool blocks:
 *   1) drop tool_result whose tool_use is not in the immediately preceding assistant
 *   2) keep tool_result blocks FIRST inside a user message (protocol requirement)
 */
function normalizeToolBlocks(msgs: any[]): any[] {
  const idsOf = (m: any): Set<string> => {
    const s = new Set<string>();
    if (m && Array.isArray(m.content)) {
      for (const b of m.content) if (b && b.type === 'tool_use' && b.id) s.add(String(b.id));
    }
    return s;
  };
  const out: any[] = [];
  let prev: any = null;
  for (const m of msgs) {
    if (m && m.role === 'user' && Array.isArray(m.content)) {
      const allowed = idsOf(prev);
      const results: any[] = [];
      const others: any[] = [];
      for (const b of m.content) {
        if (b && b.type === 'tool_result') {
          if (allowed.has(String(b.tool_use_id))) results.push(b);
        } else {
          others.push(b);
        }
      }
      const merged = results.concat(others);
      if (merged.length === 0) continue;
      m.content = merged;
    }
    out.push(m);
    prev = m;
  }
  return out;
}

/**
 * Merge adjacent user messages.
 * Anthropic requires tool_result to be in the message immediately after the
 * assistant(tool_use). Folded system reminders become user messages and can sit
 * in between, which breaks that adjacency -> 400. Merging fixes it.
 */
function mergeAdjacentUsers(msgs: any[]): any[] {
  const out: any[] = [];
  const toBlocks = (c: any): any[] => {
    if (Array.isArray(c)) return c.slice();
    if (typeof c === 'string' && c) return [{ type: 'text', text: c }];
    return [];
  };
  for (const m of msgs) {
    const prev = out[out.length - 1];
    if (prev && prev.role === 'user' && m && m.role === 'user') {
      const merged = toBlocks(prev.content).concat(toBlocks(m.content));
      prev.content = merged.length ? merged : '';
      continue;
    }
    out.push(m);
  }
  return out;
}

/**
 * Enforce tool_use <-> tool_result pairing (Anthropic requirement).
 *   missing result   -> synthesize { is_error: true } entry
 *   orphan result    -> dropped
 *   trailing tool_use-> user message appended
 * Otherwise the API returns 400.
 */
function fixToolPairing(msgs: any[]): any[] {
  const out: any[] = [];

  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    out.push(m);

    if (m?.role !== 'assistant' || !Array.isArray(m.content)) continue;

    const ids = m.content.filter((b: any) => b?.type === 'tool_use').map((b: any) => b.id);
    if (ids.length === 0) continue;

    const next = msgs[i + 1];
    const have = new Set<string>();
    if (next?.role === 'user' && Array.isArray(next.content)) {
      for (const b of next.content) {
        if (b?.type === 'tool_result' && b.tool_use_id) have.add(b.tool_use_id);
      }
    }

    // Drop orphan tool_result entries (no matching tool_use in the previous assistant).
    if (next?.role === 'user' && Array.isArray(next.content)) {
      const cleaned = next.content.filter((b: any) => {
        if (b?.type !== 'tool_result') return true;
        return ids.includes(b.tool_use_id);
      });
      if (cleaned.length === 0) {
        next.content = '（上一步的工具结果已被忽略）';
      } else if (cleaned.length !== next.content.length) {
        next.content = cleaned;
      }
    }

    const missing = ids.filter((id: string) => !have.has(id));
    if (missing.length === 0) continue;

    const synth = missing.map((id: string) => ({
      type: 'tool_result',
      tool_use_id: id,
      content: '(tool did not return a result)',
      is_error: true,
    }));

    if (next?.role === 'user' && Array.isArray(next.content)) {
      // 下一条就是 user ⇒ 直接把缺的补进去 ✓
      next.content = [...synth, ...next.content];
    } else {
      // 下一条不是 user（或没有）⇒ 插一条 user ✓
      out.push({ role: 'user', content: synth });
    }
  }

  // 最后一条如果是 assistant(tool_use) ⇒ 补一条 user ✓
  const last = out[out.length - 1];
  if (last?.role === 'assistant' && Array.isArray(last.content)) {
    const ids = last.content.filter((b: any) => b?.type === 'tool_use').map((b: any) => b.id);
    if (ids.length > 0) {
      out.push({
        role: 'user',
        content: ids.map((id: string) => ({
          type: 'tool_result',
          tool_use_id: id,
          content: '(tool did not return a result)',
          is_error: true,
        })),
      });
    }
  }

  return out;
}

/** tools：OpenAI function schema → Anthropic { name, description, input_schema } */
function convertTools(tools?: any[]): any[] {
  if (!tools || tools.length === 0) return [];
  return tools.map((t: any) => {
    if (t.input_schema) return t;
    const f = t.function || t;
    return {
      name: f.name,
      description: f.description || '',
      input_schema: f.parameters || { type: 'object', properties: {} }
    };
  });
}

export async function callModel(
  config: ModelConfig,
  messages: Message[],
  _secrets?: Record<string, string>,
  tools?: any[],
  signal?: AbortSignal
): Promise<{
  content: string;
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  tool_calls: any[];
  reasoning_content: string;
}> {
  const startTime = Date.now();

  // ★Anthropic 兼容端点★
  const baseUrl = config.baseUrl || 'https://api.deepseek.com/anthropic';
  const url = `${baseUrl.replace(/\/$/, '')}/v1/messages`;

  const allowVision = supportsVision(config.model || 'deepseek-flash');
  const { system, out } = convertMessages(messages, allowVision);

  const requestBody: any = {
    model: config.model || 'deepseek-flash',
    messages: out,
    max_tokens: config.maxTokens || 4096
  };
  if (system) requestBody.system = system;
  if (config.temperature !== undefined) requestBody.temperature = config.temperature;
  if (config.stop && config.stop.length) requestBody.stop_sequences = config.stop;

  const anthTools = convertTools(tools);
  if (anthTools.length > 0) requestBody.tools = anthTools;

  const imageCount = out.reduce((n, m: any) => n + (Array.isArray(m.content) ? m.content.filter((b: any) => b.type === 'image').length : 0), 0);
  console.error(`[DeepSeek] request: ${url}, model: ${requestBody.model}, tools: ${anthTools.length}, images: ${imageCount}${allowVision ? '' : ' (vision off)'}`);

  try {
    const response = await axios.post(url, requestBody, {
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': config.apiKey,
        'anthropic-version': '2023-06-01'
      },
      timeout: 120000,
      signal
    });

    const duration = Date.now() - startTime;
    const data: any = response.data;

    const blocks: any[] = data.content || [];
    const content = blocks.filter(b => b.type === 'text').map(b => b.text).join('');
    // ★思考过程★：Anthropic 协议的 thinking block ⇒ 映射回 reasoning_content ✓
    const reasoning_content = blocks
      .filter(b => b.type === 'thinking' || b.type === 'reasoning')
      .map(b => b.thinking || b.text || '')
      .join('');
    const tool_calls = blocks
      .filter(b => b.type === 'tool_use')
      .map(b => ({
        id: b.id,
        type: 'function',
        function: { name: b.name, arguments: JSON.stringify(b.input || {}) }
      }));

    const usage = {
      prompt_tokens: data.usage?.input_tokens || 0,
      completion_tokens: data.usage?.output_tokens || 0,
      total_tokens: (data.usage?.input_tokens || 0) + (data.usage?.output_tokens || 0)
    };

    if (!blocks.length) {
      console.error(`[DeepSeek] malformed response: ${JSON.stringify(data).slice(0, 200)}`);
      throw new Error('DeepSeek API 返回格式异常，未找到 content');
    }

    console.error(`[DeepSeek] success (${duration}ms), tokens: ${usage.total_tokens}, tool_calls: ${tool_calls.length}, reasoning: ${reasoning_content.length}`);
    return { content, usage, tool_calls, reasoning_content };
  } catch (error: any) {
    const duration = Date.now() - startTime;

    // 用户点停止 ⇒ 原样抛出（保留 code，上层据此判断"取消"而不是"网络错误"）
    if (error?.code === 'ERR_CANCELED' || error?.name === 'CanceledError' || error?.__CANCEL__ === true) {
      console.error('[DeepSeek] request cancelled by user');
      throw error;
    }

    if (error.response) {
      const status = error.response.status;
      const data = error.response.data;
      console.error(`[DeepSeek] API error (${duration}ms): ${status}`);
      throw new Error(`DeepSeek API 错误 [${status}]: ${data?.error?.message || JSON.stringify(data)}`);
    } else if (error.code === 'ECONNABORTED') {
      console.error(`[DeepSeek] request timeout (${duration}ms): ${error.message}`);
      throw new Error(`DeepSeek 请求超时: ${error.message}`);
    } else if (error.request) {
      console.error(`[DeepSeek] network error (${duration}ms): request sent but no response received`);
      throw new Error(`DeepSeek 网络错误: ${error.message}`);
    } else {
      console.error(`[DeepSeek] unknown error (${duration}ms): ${error.message}`);
      throw error;
    }
  }
}
