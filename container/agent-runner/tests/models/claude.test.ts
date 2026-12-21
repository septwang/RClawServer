/**
 * ============================================================
 * Claude 模型适配器测试
 * ============================================================
 * 
 * 测试流程：
 *   1. 询问是否有真实的 Claude API key
 *   2. 有 → 用真实 key 调用，验证返回格式
 *   3. 没有 → 用假 key 调用，验证错误信息明确
 * 
 * Claude 格式特点：
 *   - 请求头: x-api-key + anthropic-version: 2023-06-01
 *   - 请求体: messages 数组 + 单独的 system 字段
 *   - 返回格式: content[0].text
 *   - 用量统计: usage.input_tokens / output_tokens
 * ============================================================
 */

import * as readline from 'readline';
import { callModel } from '../../dist/builtin/models/claude/index.js';

/**
 * 交互式询问函数
 * 在命令行向测试者提问，获取输入
 */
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

describe('Claude adapter', () => {
  // API key，在 beforeAll 中通过交互式询问获取
  let apiKey: string;

  // ============================================================
  // 测试准备：询问 API key
  // ============================================================
  beforeAll(async () => {
    const answer = await ask('\nClaude: 有真实 API key 吗？(y/n): ');
    
    if (answer.toLowerCase() === 'y') {
      // 测试者有真实 key，用它来测真实调用
      apiKey = await ask('请输入 Claude API key: ');
    } else {
      // 测试者没有真实 key，用假 key 测认证错误
      apiKey = 'sk-ant-fake-test-key-123456789';
      console.log('  testing with a fake key');
    }
  });

  // ============================================================
  // 基本结构验证：适配器必须导出 callModel 函数
  // ============================================================
  it('should export callModel function', () => {
    expect(typeof callModel).toBe('function');
  });

  // ============================================================
  // 核心测试：调用 API 并验证结果
  // 有真实 key → 验证返回格式正确
  // 没有真实 key → 验证认证错误被正确抛出
  // ============================================================
  it('should return valid response or auth error', async () => {
    // 构造最小化请求配置
    const config = {
      model: 'claude-3-sonnet-20240229',
      apiKey,
      maxTokens: 50,          // 最小 token 数，节省成本
      temperature: 0,         // 温度设为 0，确保确定性输出
    };

    // 最简单的用户消息
    const messages = [
      { role: 'user' as const, content: 'Say exactly "OK"' },
    ];

    try {
      // 调用适配器
      const result = await callModel(config, messages);

      // ----------------------------------------------------------
      // 真实 key 成功返回：验证返回数据格式
      // ----------------------------------------------------------
      // Claude 返回 content 必须是字符串
      expect(typeof result.content).toBe('string');
      expect(result.content.length).toBeGreaterThan(0);

      // Claude 返回 usage 统计
      expect(result.usage).toBeDefined();
      expect(typeof result.usage.prompt_tokens).toBe('number');
      expect(typeof result.usage.completion_tokens).toBe('number');
      expect(typeof result.usage.total_tokens).toBe('number');

      console.log(`    ✅ Claude response: ${result.content.substring(0, 60)}`);
    } catch (e: any) {
      // ----------------------------------------------------------
      // 假 key 认证失败：验证错误信息格式
      // ----------------------------------------------------------
      // 错误信息必须包含 Claude 标识
      expect(e.message).toContain('Claude');

      // 错误不能是"API 返回格式异常"（那说明解析代码有 bug）
      expect(e.message).not.toContain('API 返回格式异常');

      console.log(`    ✅ Claude auth error (expected): ${e.message.substring(0, 80)}`);
    }
  });
});