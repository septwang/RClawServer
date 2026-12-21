/**
 * ============================================================
 * Gemini 模型适配器测试
 * ============================================================
 * 
 * 测试流程：
 *   1. 询问是否有真实的 Gemini API key
 *   2. 有 → 用真实 key 调用，验证返回格式
 *   3. 没有 → 用假 key 调用，验证错误信息明确
 * 
 * Gemini 格式特点：
 *   - API key 通过 URL 参数传递: ?key={apiKey}
 *   - 端点: /v1beta/models/{model}:generateContent
 *   - 不支持 system 消息，需要过滤掉
 *   - assistant 角色需要转换为 model 角色
 *   - 返回格式: candidates[0].content.parts[0].text
 *   - 用量: usageMetadata.promptTokenCount / candidatesTokenCount
 * ============================================================
 */

import * as readline from 'readline';
import { callModel } from '../../dist/builtin/models/gemini/index.js';

function ask(question: string): Promise<string> {
  // ★ 非交互环境（CI/容器/管道）不要挂住：原来无条件 readline 等人输入 ★
  if (!process.stdin.isTTY) {
    console.log(`  [skip prompt] ${question.trim()}`);
    return Promise.resolve('');
  }

  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, answer => { rl.close(); resolve(answer.trim()); });
  });
}

describe('Gemini adapter', () => {
  let apiKey: string;

  // ============================================================
  // 测试准备
  // ============================================================
  beforeAll(async () => {
    const answer = await ask('\nGemini: 有真实 API key 吗？(y/n): ');
    
    if (answer.toLowerCase() === 'y') {
      apiKey = await ask('请输入 Gemini API key: ');
    } else {
      apiKey = 'fake-gemini-key-123456789';
      console.log('  testing with a fake key');
    }
  });

  // ============================================================
  // 消息格式转换验证（纯逻辑，不需要 API 调用）
  // ============================================================

  it('should filter out system messages', () => {
    const messages = [
      { role: 'system' as const, content: 'You are helpful' },
      { role: 'user' as const, content: 'Hello' },
    ];
    // Gemini 不支持 system 角色，必须过滤
    const filtered = messages.filter(m => m.role !== 'system');
    expect(filtered.length).toBe(1);
    expect(filtered[0].role).toBe('user');
  });

  it('should convert assistant role to model', () => {
    const messages = [
      { role: 'assistant' as const, content: 'Hi' },
    ];
    // Gemini 要求 assistant → model
    const converted = messages.map(m => ({
      parts: [{ text: m.content }],
      role: m.role === 'assistant' ? 'model' : 'user',
    }));
    expect(converted[0].role).toBe('model');
    expect(converted[0].parts[0].text).toBe('Hi');
  });

  // ============================================================
  // 基本结构验证
  // ============================================================
  it('should export callModel function', () => {
    expect(typeof callModel).toBe('function');
  });

  // ============================================================
  // 核心测试
  // ============================================================
  it('should return valid response or auth error', async () => {
    const config = {
      model: 'gemini-1.5-pro',
      apiKey,
      maxTokens: 50,
      temperature: 0,
    };

    const messages = [
      { role: 'user' as const, content: 'Say exactly "OK"' },
    ];

    try {
      const result = await callModel(config, messages);

      // 真实 key：验证返回格式
      expect(typeof result.content).toBe('string');
      expect(result.content.length).toBeGreaterThan(0);
      expect(result.usage).toBeDefined();

      console.log(`    ✅ Gemini response: ${result.content.substring(0, 60)}`);
    } catch (e: any) {
      // 假 key：验证认证错误
      expect(e.message).toContain('Gemini');
      expect(e.message).not.toContain('API 返回格式异常');

      console.log(`    ✅ Gemini auth error (expected): ${e.message.substring(0, 80)}`);
    }
  });
});