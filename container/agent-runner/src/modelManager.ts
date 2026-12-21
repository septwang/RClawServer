/**
 * ============================================================
 * modelManager.ts - 模型管理模块
 * ============================================================
 * 
 * 本模块负责加载和管理 LLM 模型适配器。
 * 
 * 功能：
 *   - 加载模型适配器（优先用户插件，其次内置）
 *   - 专业版验证用户插件的许可证签名
 *   - 调用模型生成回复
 *   - 透传 tools 参数给 adapter（function calling）
 *   - 透传 reasoning_content / thoughts 字段
 *   - 记录 Token 使用情况
 * 
 * 注意：
 *   - builtin 目录在启动时已整体验证签名，内置模型无需再单独验证
 *   - 用户插件需要单独验证 .license
 * 
 * ============================================================
 * Function Calling 支持
 * ============================================================
 * 
 * generate() 接受可选的 tools 参数（OpenAI 格式的工具定义数组），
 * 透传给底层 adapter。adapter 负责：
 *   - OpenAI 兼容协议（DeepSeek/OpenAI/智谱/千问）：直接传入请求体
 *   - Claude/Gemini：转换为各自的原生格式
 * 
 * 所有 adapter 返回的 tool_calls 统一为：
 *   [{ id: string, type: "function", function: { name: string, arguments: string } }]
 * 
 * ============================================================
 * Thinking/Reasoning 字段透传
 * ============================================================
 * 
 * - DeepSeek V4: reasoning_content（模型推理过程，需在下一轮请求中原样传回）
 * - Gemini 2.5 Thinking: thoughts（模型思考内容，不需回传，仅用于展示）
 * - 其他模型: 无此类字段
 * 
 * ============================================================
 * 踩坑记录
 * ============================================================
 * 
 * 【坑1】reasoning_content 必须透传（2026-05）
 *   现象: DeepSeek V4 多轮对话报 400
 *   原因: modelManager.generate() 只返回了 content, usage, tool_calls，
 *         丢弃了 adapter 返回的 reasoning_content
 *   修复: generate() 返回中加入 reasoning_content 和 thoughts 字段
 *   教训: adapter 返回的任何字段都可能被上层需要，应该全部透传
 */

import fs from 'fs';
import path from 'path';
import { info, error } from '../builtin/utils/logger.js';
import { config, getConfig } from '../builtin/utils/config.js';
import { 
  AGENT_MODELS_DIR, 
  BUILTIN_MODELS_DIR, 
  TOKEN_LOG_FILE,
  IPC_MESSAGES_DIR 
} from '../builtin/utils/constants.js';
import { validatePluginLicense } from '../builtin/utils/validator.js';
import { writeIpcFile } from '../builtin/utils/ipctool.js';

// ============================================================
// 运行时状态
// ============================================================

/** 当前加载的模型实例 */
let model: any = null;

// ============================================================
// 工具函数
// ============================================================

function getModelConfig() {
  const cfg = getConfig();
  return {
    provider: cfg.modelProvider,
    apiKey: cfg.modelApiKey,
    model: cfg.modelName,
    baseUrl: cfg.modelBaseUrl,
    temperature: cfg.modelTemperature,
    maxTokens: cfg.modelMaxTokens,
  };
}

function recordTokenUsage(
  promptTokens: number,
  completionTokens: number,
  totalTokens: number,
  modelName: string
): void {
  try {
    const logDir = path.dirname(TOKEN_LOG_FILE);
    if (!fs.existsSync(logDir)) {
      fs.mkdirSync(logDir, { recursive: true });
    }
    
    const logLine = `${Date.now()}|${modelName}|${promptTokens}|${completionTokens}|${totalTokens}\n`;
    fs.appendFileSync(TOKEN_LOG_FILE, logLine);
    
    info(`[Token] prompt=${promptTokens}, completion=${completionTokens}, total=${totalTokens}`);
  } catch (err) {
    error('[Token] Failed to record token usage:', err);
  }
}

function notifyModelLoadError(provider: string, reason: string): void {
  try {
    writeIpcFile(IPC_MESSAGES_DIR, {
      type: 'message',
      chatJid: config.jid,
      text: `❌ Model adapter "${provider}" failed to load: ${reason}`,
      timestamp: new Date().toISOString(),
    });
  } catch {
    // 忽略 IPC 写入错误
  }
}

// ============================================================
// 模型加载
// ============================================================

export async function loadModel(
  groupFolder: string,
  secrets?: Record<string, string>
): Promise<any> {
  const modelConfig = getModelConfig();
  const provider = modelConfig.provider;

  if (!provider) {
    throw new Error('Model provider not configured in .env');
  }

  const agentModelPath = path.join(AGENT_MODELS_DIR, provider, 'index.js');
  const builtinModelPath = path.join(BUILTIN_MODELS_DIR, provider, 'index.js');

  let adapterPath: string | null = null;
  
  if (fs.existsSync(agentModelPath)) {
    if (config.isPro) {
      const modelDir = path.dirname(agentModelPath);
      const valid = await validatePluginLicense(modelDir, provider);
      if (!valid) {
        notifyModelLoadError(provider, 'Signature validation failed');
        throw new Error(`Model adapter ${provider} signature invalid`);
      }
    }
    adapterPath = agentModelPath;
    info(`Loading agent model adapter: ${provider}`);
  } else if (fs.existsSync(builtinModelPath)) {
    adapterPath = builtinModelPath;
    info(`Loading builtin model adapter: ${provider}`);
  } else {
    notifyModelLoadError(provider, 'Adapter not found');
    throw new Error(`Model adapter for provider ${provider} not found`);
  }

  const adapter = await import(adapterPath);
  const callModel = adapter.callModel;
  
  if (!callModel || typeof callModel !== 'function') {
    throw new Error(`Adapter ${provider} does not export callModel function`);
  }

  return {
    /**
     * 调用模型生成回复
     * 
     * @param messages - 对话消息数组
     * @param tools - 可选，工具定义数组（OpenAI 格式）
     * @param signal - 可选，AbortSignal：用户取消时立刻掐断在飞的 HTTP 请求
     * @returns { content, usage, tool_calls, reasoning_content, thoughts }
     *   - reasoning_content: DeepSeek V4 推理内容（需回传）
     *   - thoughts: Gemini 2.5 Thinking 思考内容（不回传，仅展示）
     */
    generate: async (messages: any[], tools?: any[], signal?: AbortSignal) => {
      const currentConfig = getModelConfig();
      
      info(`[Model] Calling ${currentConfig.provider}, messages: ${messages.length}, tools: ${tools?.length || 0}`);
      
      const result = await callModel(currentConfig, messages, secrets, tools, signal);
      
      const content = result.content || '';
      const tool_calls = result.tool_calls || [];
      
      info(`[Model] Response received, content: ${content.length} chars, tool_calls: ${tool_calls.length}`);
      
      const promptTokens = result.usage?.prompt_tokens || 0;
      const completionTokens = result.usage?.completion_tokens || 0;
      const totalTokens = result.usage?.total_tokens || 0;
      recordTokenUsage(promptTokens, completionTokens, totalTokens, currentConfig.model);
      
      // 【坑1修复】透传 thinking/reasoning 字段
      // DeepSeek: reasoning_content（需回传）
      // Gemini: thoughts（不需回传，仅展示）
      return { 
        content, 
        usage: result.usage, 
        tool_calls,
        reasoning_content: result.reasoning_content || '',
        thoughts: result.thoughts || ''
      };
    }
  };
}

export async function loadModelOnce(
  groupFolder: string,
  secrets?: Record<string, string>
): Promise<void> {
  model = await loadModel(groupFolder, secrets);
  info('Model loaded successfully');
}

/**
 * 调用模型生成回复
 * 
 * @param messages - 对话消息数组
 * @param tools - 可选，工具定义数组（OpenAI 格式）
 * @param signal - 可选，AbortSignal：用户取消时立刻掐断在飞的 HTTP 请求
 * @returns { content, usage, tool_calls, reasoning_content, thoughts }
 */
export async function generate(messages: any[], tools?: any[], signal?: AbortSignal): Promise<{
  content: string;
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  tool_calls: any[];
  reasoning_content: string;
  thoughts: string;
}> {
  if (!model) {
    throw new Error('Model not loaded');
  }
  return model.generate(messages, tools, signal);
}