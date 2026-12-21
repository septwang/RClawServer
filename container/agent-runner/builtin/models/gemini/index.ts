/**
 * Gemini API 适配器
 * 
 * Google 的生成式 AI 模型，协议与 OpenAI 完全不同
 * 文档: https://ai.google.dev/gemini-api/docs/text-generation
 * 
 * 与 OpenAI 协议的主要差异:
 *   - 端点: /v1beta/models/{model}:generateContent
 *   - 认证: API Key 直接拼接在 URL 参数中
 *   - 角色映射: assistant → model
 *   - System 消息: 需通过 system_instruction 字段单独传递
 *   - Token 统计: 使用 usageMetadata 字段
 * 
 * Function Calling:
 *   - tools 数组里放 { functionDeclarations: [...] }
 *   - 返回在 candidates[0].content.parts 里，type: "functionCall"
 *   - 格式: { functionCall: { name, args } }
 *   - 工具结果回传: role: "function"，parts: [{ functionResponse: { name, response } }]
 *   
 *   需要转换为统一格式:
 *     Gemini 返回 → 统一 tool_calls: [{ id, function: { name, arguments } }]
 *     统一 tool_calls → Gemini 请求格式
 * 
 * Thinking Mode（Gemini 2.5 Pro / Flash Thinking）:
 *   - Gemini 2.5 Thinking 系列模型会在 parts 中返回 thought 类型的内容
 *   - parts 示例: [{ thought: "让我分析一下..." }, { text: "最终回复" }]
 *   - 本适配器提取 thought 合并为 thoughts 字符串
 *   - 注意: 与 DeepSeek 不同，Gemini 的 thoughts 不需要在下一轮回传
 * 
 * ============================================================
 * 踩坑记录
 * ============================================================
 * 
 * 【坑1】Gemini 的 parts 混合 text 和 thought（2026-05）
 *   现象: 如果简单拼接所有 parts 的 text 字段，会把推理内容当成回复发给用户
 *   原因: Gemini Thinking 模型的 parts 同时包含 { thought: "..." } 和 { text: "..." }
 *   修复: 分别提取 text（作为 content）和 thought（作为 thoughts 字段），
 *         messageHandler 可选择性展示 thoughts 为 [THINKING]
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

/**
 * 将统一格式的 tools 转换为 Gemini 格式
 */
function convertToolsToGemini(tools: any[]): any[] {
  if (!tools || tools.length === 0) return [];
  if (tools[0]?.functionDeclarations) return tools;
  
  const functionDeclarations = tools.map((tool: any) => {
    const func = tool.function || tool;
    return {
      name: func.name,
      description: func.description || '',
      parameters: func.parameters || { type: 'object', properties: {} }
    };
  });
  
  return [{ functionDeclarations }];
}

/**
 * 将统一格式的 messages 转换为 Gemini contents 格式
 */
function convertMessagesToGemini(messages: Message[]): {
  systemInstruction: any | null;
  contents: any[];
} {
  let systemInstruction: any = null;
  
  const systemMsg = messages.find(m => m.role === 'system');
  if (systemMsg) {
    systemInstruction = {
      parts: [{ text: systemMsg.content as string }]
    };
  }
  
  const contents: any[] = [];
  
  for (const m of messages) {
    if (m.role === 'system') continue;
    
    if (m.role === 'user') {
      // content may be a string OR Anthropic-style blocks (text / image).
      // Translate image blocks into Gemini inline_data, keep text as parts.
      const parts: any[] = [];
      if (Array.isArray(m.content)) {
        for (const b of m.content) {
          if (!b || typeof b !== 'object') continue;
          if (b.type === 'text') parts.push({ text: String(b.text ?? '') });
          else if (b.type === 'image') {
            const src = b.source || {};
            if (src.type === 'base64') {
              parts.push({ inline_data: { mime_type: src.media_type || 'image/jpeg', data: src.data || '' } });
            }
          }
        }
        if (parts.length === 0) parts.push({ text: '' });
      } else {
        parts.push({ text: m.content || '' });
      }
      contents.push({ role: 'user', parts });
    } else if (m.role === 'assistant') {
      const parts: any[] = [];
      
      if (m.content) {
        parts.push({ text: m.content });
      }
      
      if (m.tool_calls && m.tool_calls.length > 0) {
        for (const tc of m.tool_calls) {
          const funcInfo = tc.function || tc;
          let args = funcInfo.arguments || tc.input || {};
          if (typeof args === 'string') {
            try { args = JSON.parse(args); } catch { args = {}; }
          }
          
          parts.push({
            functionCall: {
              name: funcInfo.name || tc.name,
              args: args
            }
          });
        }
      }
      
      contents.push({
        role: 'model',
        parts: parts.length > 0 ? parts : [{ text: m.content || '' }]
      });
    } else if (m.role === 'tool') {
      contents.push({
        role: 'function',
        parts: [{
          functionResponse: {
            name: 'function',
            response: typeof m.content === 'string' ? 
              { result: m.content } : 
              (m.content || {})
          }
        }]
      });
    }
  }
  
  return { systemInstruction, contents };
}

/**
 * 将 Gemini 返回的 functionCall 转换为统一 tool_calls 格式
 */
function convertGeminiToolCalls(parts: any[]): any[] {
  return parts
    .filter((part: any) => part.functionCall)
    .map((part: any, index: number) => ({
      id: `gemini_call_${Date.now()}_${index}`,
      type: 'function',
      function: {
        name: part.functionCall.name,
        arguments: JSON.stringify(part.functionCall.args || {})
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
  thoughts: string;
}> {
  const startTime = Date.now();
  
  const apiKey = config.apiKey;
  const model = config.model || 'gemini-4-argon';
  const baseUrl = config.baseUrl || 'https://generativelanguage.googleapis.com/v1beta';
  const url = `${baseUrl.replace(/\/$/, '')}/models/${model}:generateContent?key=${apiKey}`;
  
  const { systemInstruction, contents } = convertMessagesToGemini(messages);
  
  const requestBody: any = { contents };
  
  if (systemInstruction) {
    requestBody.system_instruction = systemInstruction;
  }
  
  if (tools && tools.length > 0) {
    requestBody.tools = convertToolsToGemini(tools);
  }
  
  requestBody.generationConfig = {
    temperature: config.temperature ?? 0.7,
    maxOutputTokens: config.maxTokens || 4096
  };

  console.error(`[Gemini] request: ${url.split('?')[0]}?key=***, model: ${model}, tools: ${tools?.length || 0}`);

  try {
    const response = await axios.post(url, requestBody, {
      headers: { 'Content-Type': 'application/json' },
      timeout: 120000,  // 2 分钟
      signal
    });

    const duration = Date.now() - startTime;
    const data = response.data;
    
    if (data.candidates && data.candidates.length > 0) {
      const candidate = data.candidates[0];
      const parts = candidate.content?.parts || [];
      
      // 【坑1修复】分别提取 text 和 thought
      // - text → content（给用户看的回复）
      // - thought → thoughts（模型的推理过程，可选展示为 [THINKING]）
      const content = parts
        .filter((part: any) => part.text)
        .map((part: any) => part.text)
        .join('');
      
      const thoughts = parts
        .filter((part: any) => part.thought)
        .map((part: any) => typeof part.thought === 'string' ? part.thought : part.thought?.text || '')
        .join('\n');
      
      const tool_calls = convertGeminiToolCalls(parts);
      
      const usageMeta = data.usageMetadata || {};
      const usage = {
        prompt_tokens: usageMeta.promptTokenCount || 0,
        completion_tokens: usageMeta.candidatesTokenCount || 0,
        total_tokens: usageMeta.totalTokenCount || 0
      };
      
      console.error(`[Gemini] success (${duration}ms), tokens: ${usage.total_tokens}, tool_calls: ${tool_calls.length}, thoughts: ${thoughts.length}`);
      return { content, usage, tool_calls, thoughts };
    } else {
      const blockReason = data.promptFeedback?.blockReason;
      console.error(`[Gemini] malformed response: ${blockReason || JSON.stringify(data).slice(0, 200)}`);
      throw new Error(`Gemini API 返回异常: ${blockReason || '未找到 candidates'}`);
    }
  } catch (error: any) {
    const duration = Date.now() - startTime;

    // 用户点停止 → AbortController 掐断，请求会以 CanceledError 到这里。
    // 必须原样抛出（保留 code），绝不能包装成"网络错误"：否则上层只能靠文案猜，
    // 而真实网络中断（ECONNRESET 的 message 也是 "aborted"）会被误判成用户取消、不再重试。
    if (error?.code === 'ERR_CANCELED' || error?.name === 'CanceledError' || error?.__CANCEL__ === true) {
      console.error('[Gemini] request cancelled by user');
      throw error;
    }

    if (error.response) {
      const status = error.response.status;
      const data = error.response.data;
      console.error(`[Gemini] API error (${duration}ms): ${status}`);
      throw new Error(`Gemini API 错误 [${status}]: ${data.error?.message || JSON.stringify(data)}`);
    } else if (error.code === 'ECONNABORTED') {
      console.error(`[Gemini] request timeout (${duration}ms): ${error.message}`);
      throw new Error(`Gemini 请求超时: ${error.message}`);
    } else if (error.request) {
      console.error(`[Gemini] network error (${duration}ms): request sent but no response received`);
      throw new Error(`Gemini 网络错误: ${error.message}`);
    } else {
      console.error(`[Gemini] unknown error (${duration}ms): ${error.message}`);
      throw error;
    }
  }
}