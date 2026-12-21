// ============================================================================
// model.ts - 模型测试路由
// ============================================================================
// 职责：
//   1. 提供模型连接测试接口
//   2. 支持多种模型提供商（DeepSeek、OpenAI、Claude、Gemini、Ollama、智谱、豆包）
//   3. 验证 API Key 和模型配置是否正确
//   4. 发送测试消息验证模型响应
// ============================================================================
//
// 使用场景：
//   - 用户在配置 Agent 时测试模型是否可用
//   - 前端调用此接口验证 API Key 和模型配置
//   - 返回测试结果，帮助用户排查配置问题
//
// 支持的模型提供商：
//   - deepseek: DeepSeek API
//   - openai: OpenAI API（含兼容接口）
//   - claude: Anthropic Claude API
//   - gemini: Google Gemini API
//   - ollama: 本地 Ollama 服务
//   - zhipu: 智谱 AI（GLM 系列）
//   - doubao: 火山引擎豆包
// ============================================================================

import { Router } from 'express';
import { logger } from '../../logger.js';

const router = Router();

// ============================================================================
// POST /api/models/test - 测试模型连接
// ============================================================================

/**
 * 模型测试接口
 * 
 * 路由：POST /api/models/test
 * 
 * 请求体格式：
 *   {
 *     "provider": "deepseek",           // 模型提供商（必填）
 *     "apiKey": "sk-xxx",               // API Key（必填，Ollama 除外）
 *     "model": "deepseek-chat",         // 模型名称（必填）
 *     "baseUrl": "https://...",         // 自定义 API 地址（可选）
 *     "temperature": 0.7,               // 温度参数（可选）
 *     "maxTokens": 2000                 // 最大输出 Token（可选）
 *   }
 * 
 * 响应格式：
 *   成功：{ "success": true, "error": null }
 *   失败：{ "success": false, "error": "错误信息" }
 * 
 * 测试流程：
 *   1. 根据 provider 选择对应的 API 调用方式
 *   2. 发送测试消息 "test" 到模型
 *   3. 等待响应（超时 5 秒）
 *   4. 返回测试结果
 * 
 * 注意：
 *   - 此接口不会保存任何配置，仅用于测试
 *   - Ollama 不需要 API Key
 *   - 智谱 AI 需要特殊处理（生成 JWT token）
 */
router.post('/test', async (req, res) => {
  // 从请求体中提取参数
  const { provider, apiKey, model, baseUrl, temperature, maxTokens } = req.body;

  // ============================================================
  // 参数验证
  // ============================================================
  if (!provider || !model) {
    return res.status(400).json({ error: 'provider and model are required' });
  }

  try {
    let testSuccess = false;
    let testMessage = '';

    // ============================================================
    // 根据提供商类型执行不同的测试逻辑
    // ============================================================
    switch (provider) {
      // ==========================================================
      // DeepSeek 和 OpenAI（使用相同的 OpenAI 兼容接口）
      // ==========================================================
      case 'deepseek': {
        // ★DeepSeek 走 Anthropic Messages 协议★（2026-10-24）
        // 官方文档：OpenAI 兼容方式会触发 400
        //   "The reasoning_content in the thinking mode must be passed back to the API."
        // 改用 Anthropic 端点可以完全避免该问题。
        // 来源：https://api-docs.deepseek.com/zh-cn/quick_start/agent_integrations/copilot_cli/
        const url = (baseUrl || 'https://api.deepseek.com/anthropic') + '/v1/messages';

        try {
          const response = await fetch(url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-api-key': apiKey,
              'anthropic-version': '2023-06-01'
            },
            body: JSON.stringify({
              model: model,
              max_tokens: maxTokens || 16,
              messages: [{ role: 'user', content: 'test' }]
            }),
            signal: AbortSignal.timeout(8000)
          });

          testSuccess = response.status === 200;
          if (!testSuccess) {
            let msg = `HTTP ${response.status}`;
            try {
              const data: any = await response.json();
              msg = data?.error?.message || msg;
            } catch { /* 空响应/非 JSON ⇒ 保留 HTTP 码 ✓ */ }
            testMessage = msg;
          }
        } catch (err: any) {
          testMessage = err.message;
        }
        break;
      }

      case 'openai': {
        const url = (baseUrl || 'https://api.openai.com/v1') + '/chat/completions';

        try {
          const response = await fetch(url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': `Bearer ${apiKey}`
            },
            body: JSON.stringify({
              model: model,
              messages: [{ role: 'user', content: 'test' }],
              max_tokens: maxTokens || 5
            }),
            signal: AbortSignal.timeout(5000)
          });

          testSuccess = response.status === 200;
          if (!testSuccess) {
            const data = await response.json() as any;
            testMessage = data.error?.message || `HTTP ${response.status}`;
          }
        } catch (err: any) {
          testMessage = err.message;
        }
        break;
      }

      // ==========================================================
      // Claude (Anthropic)
      // ==========================================================
      case 'claude': {
        // Claude API 默认地址: https://api.anthropic.com/v1
        const url = (baseUrl || 'https://api.anthropic.com/v1') + '/messages';
        
        try {
          const response = await fetch(url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-api-key': apiKey,
              'anthropic-version': '2023-06-01'  // Claude API 版本要求
            },
            body: JSON.stringify({
              model: model,
              messages: [{ role: 'user', content: 'test' }],
              max_tokens: maxTokens || 5
            }),
            signal: AbortSignal.timeout(5000)
          });
          
          testSuccess = response.status === 200;
          if (!testSuccess) {
            const data = await response.json() as any;
            testMessage = data.error?.message || `HTTP ${response.status}`;
          }
        } catch (err: any) {
          testMessage = err.message;
        }
        break;
      }

      // ==========================================================
      // Gemini (Google)
      // ==========================================================
      case 'gemini': {
        // Gemini API 格式: https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key={apiKey}
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
        
        try {
          const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              contents: [{ parts: [{ text: 'test' }] }]
            }),
            signal: AbortSignal.timeout(5000)
          });
          
          testSuccess = response.status === 200;
          if (!testSuccess) {
            const data = await response.json() as any;
            testMessage = data.error?.message || `HTTP ${response.status}`;
          }
        } catch (err: any) {
          testMessage = err.message;
        }
        break;
      }

      // ==========================================================
      // Ollama (本地服务)
      // ==========================================================
      case 'ollama': {
        // Ollama 默认地址: http://localhost:11434
        const url = (baseUrl || 'http://localhost:11434') + '/api/generate';
        
        try {
          const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: model,
              prompt: 'test',
              stream: false
            }),
            signal: AbortSignal.timeout(5000)
          });
          
          testSuccess = response.status === 200;
          if (!testSuccess) {
            const data = await response.json() as any;
            testMessage = data.error || `HTTP ${response.status}`;
          }
        } catch (err: any) {
          testMessage = err.message;
        }
        break;
      }

      // ==========================================================
      // 智谱 AI (GLM 系列)
      // ==========================================================
      case 'zhipu': {
        // ★GLM 走 Anthropic Messages 协议★（2026-10-24）
        // 官方文档：OpenAI 兼容方式会触发 400
        //   "The reasoning_content in the thinking mode must be passed back to the API."
        // 改用 Anthropic 端点可以完全避免该问题。
        // 来源：https://api-docs.deepseek.com/zh-cn/quick_start/agent_integrations/copilot_cli/
        const url = (baseUrl || 'https://open.bigmodel.cn/api/anthropic') + '/v1/messages';

        try {
          const response = await fetch(url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-api-key': apiKey,
              'anthropic-version': '2023-06-01'
            },
            body: JSON.stringify({
              model: model,
              max_tokens: maxTokens || 16,
              messages: [{ role: 'user', content: 'test' }]
            }),
            signal: AbortSignal.timeout(8000)
          });

          testSuccess = response.status === 200;
          if (!testSuccess) {
            let msg = `HTTP ${response.status}`;
            try {
              const data: any = await response.json();
              msg = data?.error?.message || msg;
            } catch { /* 空响应/非 JSON ⇒ 保留 HTTP 码 ✓ */ }
            testMessage = msg;
          }
        } catch (err: any) {
          testMessage = err.message;
        }
        break;
      }

      case 'qwen': {
        // ★Qwen 走 Anthropic Messages 协议★（2026-10-24）
        // 官方文档：OpenAI 兼容方式会触发 400
        //   "The reasoning_content in the thinking mode must be passed back to the API."
        // 改用 Anthropic 端点可以完全避免该问题。
        // 来源：https://api-docs.deepseek.com/zh-cn/quick_start/agent_integrations/copilot_cli/
        const url = (baseUrl || 'https://dashscope.aliyuncs.com/apps/anthropic') + '/v1/messages';

        try {
          const response = await fetch(url, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'x-api-key': apiKey,
              'anthropic-version': '2023-06-01'
            },
            body: JSON.stringify({
              model: model,
              max_tokens: maxTokens || 16,
              messages: [{ role: 'user', content: 'test' }]
            }),
            signal: AbortSignal.timeout(8000)
          });

          testSuccess = response.status === 200;
          if (!testSuccess) {
            let msg = `HTTP ${response.status}`;
            try {
              const data: any = await response.json();
              msg = data?.error?.message || msg;
            } catch { /* 空响应/非 JSON ⇒ 保留 HTTP 码 ✓ */ }
            testMessage = msg;
          }
        } catch (err: any) {
          testMessage = err.message;
        }
        break;
      }


      default:
        testSuccess = false;
        testMessage = `Unknown provider: ${provider}`;
    }

    // ============================================================
    // 返回测试结果
    // ============================================================
    res.json({ success: testSuccess, error: testMessage || null });
    
  } catch (err: any) {
    // 捕获未预期的错误
    logger.error({ err }, 'Model test failed');
    res.status(500).json({ success: false, error: err.message });
  }
});

export default router;
