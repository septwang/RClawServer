/**
 * ============================================================
 * OpenAI 模型适配器测试
 * ============================================================
 * 
 * 测试流程：
 *   1. 询问是否有真实的 OpenAI API key
 *   2. 有 → 用真实 key 调用，验证返回格式
 *   3. 没有 → 用假 key 调用，验证错误信息明确
 * 
 * OpenAI 格式特点：
 *   - 请求头: Authorization: Bearer {key}
 *   - 端点: /v1/chat/completions
 *   - 返回格式: choices[0].message.content
 *   - 用量统计: usage.prompt_tokens / completion_tokens / total_tokens
 *   - 默认模型: gpt-4o-mini
 * ============================================================
 */

import * as readline from 'readline';
import { callModel } from '../../dist/builtin/models/openai/index.js';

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

describe('OpenAI adapter', () => {
  let apiKey: string;

  // ============================================================
  // 测试准备
  // ============================================================
  beforeAll(async () => {
    const answer = await ask('\nOpenAI: 有真实 API key 吗？(y/n): ');
    
    if (answer.toLowerCase() === 'y') {
      apiKey = await ask('请输入 OpenAI API key: ');
    } else {
      apiKey = 'sk-fake-openai-key-123456789';
      console.log('  testing with a fake key');
    }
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
      model: 'gpt-4o-mini',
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

      console.log(`    ✅ OpenAI response: ${result.content.substring(0, 60)}`);
    } catch (e: any) {
      // 假 key：验证认证错误
      expect(e.message).toContain('OpenAI');
      expect(e.message).not.toContain('API 返回格式异常');

      console.log(`    ✅ OpenAI auth error (expected): ${e.message.substring(0, 80)}`);
    }
  });
});