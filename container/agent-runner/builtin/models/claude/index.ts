/**
 * Anthropic Claude API 适配器
 * 
 * 协议与 OpenAI 完全不同，有独立的 Messages API
 * 文档: https://docs.anthropic.com/en/api/messages
 * 
 * 与 OpenAI 协议的主要差异:
 *   - 端点: /v1/messages（而非 /v1/chat/completions）
 *   - 认证 Header: x-api-key（而非 Authorization: Bearer）
 *   - 需要 anthropic-version 头部
 *   - System 消息是顶层字段，不放在 messages 数组中
 *   - 响应格式: { content: [{ type: "text" | "tool_use", ... }] }
 *   - Token 统计字段名: input_tokens / output_tokens
 * 
 * Function Calling（Claude 叫 Tool Use）:
 *   - tools 是请求的顶层字段
 *   - 返回的 tool_use 在 content 数组里，type: "tool_use"
 *   - 格式: { type: "tool_use", id, name, input }
 *   - 工具结果回传要用 type: "tool_result" 的 content block
 *   
 *   需要转换为统一格式:
 *     Claude 返回 → 统一 tool_calls: [{ id, function: { name, arguments } }]
 *     统一 tool_calls → Claude 请求格式
 */

import axios from 'axios';

interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: any[];        // 统一格式
  tool_call_id?: string;     // tool 角色的调用 ID
}

interface ModelConfig {
  model: string;
  apiKey: string;
  baseUrl?: string;
  temperature?: number;
  maxTokens?: number;
}

/**
 * 将统一格式的 messages 转换为 Claude Messages API 格式
 * 
 * Claude 的 messages 格式:
 *   - role: user / assistant
 *   - content: 字符串 或 数组（[{ type: "text", text }, { type: "tool_use", ... }]）
 * 
 * 工具结果回传:
 *   - role: user（注意！Claude 要求 tool_result 放在 user 消息里）
 *   - content: [{ type: "tool_result", tool_use_id, content }]
 */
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

/** merge adjacent user messages (tool_result must stay right after tool_use) */
function mergeAdjacentUsersClaude(msgs: any[]): any[] {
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

function convertMessagesToClaude(messages: Message[]): { system: string | null; claudeMessages: any[] } {
  let system: string | null = null;

  // Claude 只允许一个顶层 system；其余 system 消息折成 user 文本，
  // 否则会被协议丢弃（各种 [SYSTEM REMINDER] / [SYSTEM WARNING] 就再也看不到）。
  const claudeMessages: any[] = [];
  
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    
    if (m.role === 'system') {
      const txt = typeof m.content === 'string' ? m.content : '';
      if (system === null) system = txt;
      else if (txt) claudeMessages.push({ role: 'user', content: [{ type: 'text', text: txt }] });
      continue;
    }
    
    if (m.role === 'user') {
      // 检查下一条是不是 tool 角色（工具结果回传）
      // Claude 要求: tool_result 必须放在 user 消息里
      if (i + 1 < messages.length && messages[i + 1].role === 'tool') {
        const toolMsg = messages[i + 1];
        claudeMessages.push({
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: toolMsg.tool_call_id,
            content: typeof toolMsg.content === 'string' ? toolMsg.content : ''
          }]
        });
        i++; // 跳过 tool 消息，已经合并了
      } else {
        claudeMessages.push({
          role: 'user',
          content: typeof m.content === 'string' ? m.content : ''
        });
      }
    } else if (m.role === 'assistant') {
      // assistant 消息可能包含 tool_calls
      const contentBlocks: any[] = [];
      
      // 文本内容
      if (m.content) {
        contentBlocks.push({ type: 'text', text: m.content });
      }
      
      // 工具调用：统一格式 → Claude tool_use 格式
      if (m.tool_calls && m.tool_calls.length > 0) {
        for (const tc of m.tool_calls) {
          // 兼容两种格式：
          //   OpenAI: { function: { name, arguments } }
          //   Claude: { id, name, input }
          const funcInfo = tc.function || tc;
          const toolName = funcInfo.name || tc.name;
          let toolInput = funcInfo.arguments || tc.input || {};
          
          // arguments 可能是 JSON 字符串（OpenAI 格式），需要 parse
          if (typeof toolInput === 'string') {
            try { toolInput = JSON.parse(toolInput); } catch { toolInput = {}; }
          }
          
          contentBlocks.push({
            type: 'tool_use',
            id: tc.id,
            name: toolName,
            input: toolInput
          });
        }
      }
      
      // thinking 模式：把 reasoning 作为 thinking block 回传，否则 400
      if ((m as any).reasoning_content) {
        contentBlocks.unshift({ type: 'thinking', thinking: String((m as any).reasoning_content) });
      }

      // Claude 要求 content 必须是数组（如果有 tool_use）
      claudeMessages.push({
        role: 'assistant',
        content: contentBlocks.length > 0 ? contentBlocks : (m.content || '')
      });
    } else if (m.role === 'tool') {
      // 已经被合并到上一条 user 消息了，这里不应该单独出现
      // 如果出现了（比如上一条不是 user），作为独立 user 消息处理
      claudeMessages.push({
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: m.tool_call_id,
          content: typeof m.content === 'string' ? m.content : ''
        }]
      });
    }
  }
  
  return { system, claudeMessages: normalizeToolBlocks(mergeAdjacentUsersClaude(claudeMessages)) };
}

/**
 * 将 Claude 的工具定义转换为统一格式的 tools 数组,
 * 同时保留原始 Claude 格式用于请求
 */
function convertToolsToClaude(tools: any[]): any[] {
  if (!tools || tools.length === 0) return [];
  
  return tools.map((tool: any) => {
    // 已经是 Claude 格式就直接返回
    // Claude 格式: { name, description, input_schema }
    if (tool.input_schema) return tool;
    
    // OpenAI 格式: { type: "function", function: { name, description, parameters } }
    const func = tool.function || tool;
    return {
      name: func.name,
      description: func.description || '',
      input_schema: func.parameters || { type: 'object', properties: {} }
    };
  });
}

/**
 * 将 Claude 返回的 tool_use 转换为统一 tool_calls 格式
 * Claude 返回: { type: "tool_use", id, name, input }
 * 统一格式: { id, function: { name, arguments } }
 */
function convertClaudeToolCalls(contentBlocks: any[]): any[] {
  return contentBlocks
    .filter((block: any) => block.type === 'tool_use')
    .map((block: any) => ({
      id: block.id,
      type: 'function',
      function: {
        name: block.name,
        arguments: JSON.stringify(block.input)
      }
    }));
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
}> {
  const startTime = Date.now();
  
  const baseUrl = config.baseUrl || 'https://api.anthropic.com/v1';
  const url = `${baseUrl.replace(/\/$/, '')}/messages`;
  
  // 转换消息格式
  const { system, claudeMessages } = convertMessagesToClaude(messages);
  
  // 构建请求体
  const requestBody: any = {
    model: config.model || 'claude-opus-4-7',
    messages: claudeMessages,
    max_tokens: config.maxTokens || 4096,
    //temperature: config.temperature ?? 1.0
  };
  
  // System 消息是顶层字段
  if (system) {
    requestBody.system = system;
  }
  
  // Claude 的 tools 格式不同
  if (tools && tools.length > 0) {
    requestBody.tools = convertToolsToClaude(tools);
  }

  console.error(`[Claude] request: ${url}, model: ${requestBody.model}, tools: ${tools?.length || 0}`);

  try {
    const response = await axios.post(url, requestBody, {
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': config.apiKey,
        'anthropic-version': '2023-06-01'
      },
      timeout: 120000,  // 2 分钟
      signal
    });

    const duration = Date.now() - startTime;
    const data = response.data;
    
    if (data.content && data.content.length > 0) {
      // 提取纯文本内容（所有 type: "text" 的 block）
      const content = data.content
        .filter((block: any) => block.type === 'text')
        .map((block: any) => block.text)
        .join('');
      
      // 提取 tool_use，转为统一 tool_calls 格式
      const tool_calls = convertClaudeToolCalls(data.content);
      
      // Token 统计
      const usage = {
        prompt_tokens: data.usage?.input_tokens || 0,
        completion_tokens: data.usage?.output_tokens || 0,
        total_tokens: (data.usage?.input_tokens || 0) + (data.usage?.output_tokens || 0)
      };
      
      console.error(`[Claude] success (${duration}ms), tokens: ${usage.total_tokens}, tool_calls: ${tool_calls.length}`);
      return { content, usage, tool_calls };
    } else {
      console.error(`[Claude] malformed response: ${JSON.stringify(data).slice(0, 200)}`);
      throw new Error('Claude API 返回格式异常，未找到 content');
    }
  } catch (error: any) {
    const duration = Date.now() - startTime;

    // 用户点停止 → AbortController 掐断，请求会以 CanceledError 到这里。
    // 必须原样抛出（保留 code），绝不能包装成"网络错误"：否则上层只能靠文案猜，
    // 而真实网络中断（ECONNRESET 的 message 也是 "aborted"）会被误判成用户取消、不再重试。
    if (error?.code === 'ERR_CANCELED' || error?.name === 'CanceledError' || error?.__CANCEL__ === true) {
      console.error('[Claude] request cancelled by user');
      throw error;
    }

    if (error.response) {
      const status = error.response.status;
      const data = error.response.data;
      console.error(`[Claude] API error (${duration}ms): ${status}`);
      throw new Error(`Claude API 错误 [${status}]: ${data.error?.message || JSON.stringify(data)}`);
    } else if (error.code === 'ECONNABORTED') {
      console.error(`[Claude] request timeout (${duration}ms): ${error.message}`);
      throw new Error(`Claude 请求超时: ${error.message}`);
    } else if (error.request) {
      console.error(`[Claude] network error (${duration}ms): request sent but no response received`);
      throw new Error(`Claude 网络错误: ${error.message}`);
    } else {
      console.error(`[Claude] unknown error (${duration}ms): ${error.message}`);
      throw error;
    }
  }
}