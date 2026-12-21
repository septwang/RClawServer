/**
 * OpenAI API 适配器
 * 
 * 标准 OpenAI 协议，也兼容大多数第三方 OpenAI 兼容服务
 * 文档: https://platform.openai.com/docs/api-reference/chat
 * 
 * 认证方式: Bearer Token
 * 端点: /v1/chat/completions
 * 
 * Function Calling:
 *   - 原生支持 tools API
 *   - tool_calls 返回在 choices[0].message.tool_calls
 *   - 格式: { id, type: "function", function: { name, arguments } }
 */

import axios from 'axios';

interface Message {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: any[];
  tool_call_id?: string;
}

interface ModelConfig {
  model: string;
  apiKey: string;
  baseUrl?: string;
  temperature?: number;
  maxTokens?: number;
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
  
  const baseUrl = config.baseUrl || 'https://api.openai.com/v1';
  const url = `${baseUrl.replace(/\/$/, '')}/chat/completions`;
  
  const requestBody: any = {
    model: config.model || 'gpt-5.5',
    messages: messages.map(m => {
      const msg: any = { role: m.role };
      // content may be Anthropic-style blocks (text / image) coming from this
      // app's message builder. Convert image blocks into OpenAI image_url parts.
      if (Array.isArray(m.content)) {
        const parts: any[] = [];
        for (const b of m.content) {
          if (!b || typeof b !== 'object') continue;
          if (b.type === 'text') parts.push({ type: 'text', text: String(b.text ?? '') });
          else if (b.type === 'image') {
            const src: any = (b as any).source || {};
            if (src.type === 'base64') {
              parts.push({ type: 'image_url', image_url: { url: `data:${src.media_type || 'image/jpeg'};base64,${src.data || ''}` } });
            } else if (src.type === 'url' && src.url) {
              parts.push({ type: 'image_url', image_url: { url: src.url } });
            }
          }
        }
        msg.content = parts.length > 0 ? parts : '';
      } else if (m.content !== undefined) {
        msg.content = m.content;
      }
      if (m.tool_calls) msg.tool_calls = m.tool_calls;
      if (m.role === 'tool') {
        msg.tool_call_id = m.tool_call_id;
        msg.content = m.content;
      }
      return msg;
    }),
    temperature: config.temperature ?? 1.0,
    max_tokens: config.maxTokens || 4096
  };

  // 传入 tools 时启用 function calling
  if (tools && tools.length > 0) {
    requestBody.tools = tools;
  }

  Object.keys(requestBody).forEach(key => {
    if (requestBody[key] === undefined) delete requestBody[key];
  });

  console.error(`[OpenAI] request: ${url}, model: ${requestBody.model}, tools: ${tools?.length || 0}`);

  try {
    const response = await axios.post(url, requestBody, {
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${config.apiKey}`
      },
      timeout: 120000,  // 2 分钟
      signal
    });

    const duration = Date.now() - startTime;
    const data = response.data;
    
    if (data.choices && data.choices.length > 0) {
      const message = data.choices[0].message || {};
      const content = message.content || '';
      const tool_calls = message.tool_calls || [];
      const usage = data.usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
      
      console.error(`[OpenAI] success (${duration}ms), tokens: ${usage.total_tokens}, tool_calls: ${tool_calls.length}`);
      return { content, usage, tool_calls };
    } else {
      console.error(`[OpenAI] malformed response: ${JSON.stringify(data).slice(0, 200)}`);
      throw new Error('OpenAI API 返回格式异常，未找到 choices');
    }
  } catch (error: any) {
    const duration = Date.now() - startTime;

    // 用户点停止 → AbortController 掐断，请求会以 CanceledError 到这里。
    // 必须原样抛出（保留 code），绝不能包装成"网络错误"：否则上层只能靠文案猜，
    // 而真实网络中断（ECONNRESET 的 message 也是 "aborted"）会被误判成用户取消、不再重试。
    if (error?.code === 'ERR_CANCELED' || error?.name === 'CanceledError' || error?.__CANCEL__ === true) {
      console.error('[OpenAI] request cancelled by user');
      throw error;
    }

    if (error.response) {
      const status = error.response.status;
      const data = error.response.data;
      console.error(`[OpenAI] API error (${duration}ms): ${status}`);
      throw new Error(`OpenAI API 错误 [${status}]: ${data.error?.message || JSON.stringify(data)}`);
    } else if (error.code === 'ECONNABORTED') {
      console.error(`[OpenAI] request timeout (${duration}ms): ${error.message}`);
      throw new Error(`OpenAI 请求超时: ${error.message}`);
    } else if (error.request) {
      console.error(`[OpenAI] network error (${duration}ms): request sent but no response received`);
      throw new Error(`OpenAI 网络错误: ${error.message}`);
    } else {
      console.error(`[OpenAI] unknown error (${duration}ms): ${error.message}`);
      throw error;
    }
  }
}