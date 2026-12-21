/**
 * ============================================================
 * 千问（Qwen）模型适配器测试
 * ============================================================
 * 
 * 测试流程：
 *   1. 询问是否有真实的千问 API key
 *   2. 有 → 用真实 key 调用，验证返回格式
 *   3. 没有 → 用假 key 调用，验证错误信息明确
 * 
 * 千问格式特点：
 *   - 火山引擎 Ark API
 *   - 默认端点: https://ark.cn-beijing.volces.com/api/v3/chat/completions
 *   - 请求头: Authorization: Bearer {key}
 *   - 返回格式: choices[0].message.content（兼容 OpenAI）
 *   - 默认模型: qwen-flash
 * ============================================================
 */

import * as readline from 'readline';
import { callModel } from '../../dist/builtin/models/qwen/index.js';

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

describe('Doubao adapter', () => {
  let apiKey: string;

  // ============================================================
  // 测试准备
  // ============================================================
  beforeAll(async () => {
    const answer = await ask('\n千问: 有真实 API key 吗？(y/n): ');
    
    if (answer.toLowerCase() === 'y') {
      apiKey = await ask('请输入千问 API key: ');
    } else {
      apiKey = 'fake-qwen-key-123456789';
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
      model: 'qwen-flash',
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

      console.log(`    ✅ Doubao response: ${result.content.substring(0, 60)}`);
    } catch (e: any) {
      // 假 key：验证认证错误
      expect(e.message).toContain('千问');
      expect(e.message).not.toContain('API 返回格式异常');

      console.log(`    ✅ Doubao auth error (expected): ${e.message.substring(0, 80)}`);
    }
  });
});