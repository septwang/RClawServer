/**
 * ============================================================
 * 智谱 AI 模型适配器测试
 * ============================================================
 * 
 * 测试流程：
 *   1. 询问是否有真实的智谱 API key
 *   2. 有 → 用真实 key 调用，验证返回格式
 *   3. 没有 → 用假 key 调用，验证错误信息明确
 * 
 * 智谱格式特点：
 *   - API key 格式: {id}.{secret}（点号分隔的两部分）
 *   - 需要先拆分 key，用 secret 生成 JWT token
 *   - JWT 算法: HS256
 *   - JWT payload: { api_key: id, exp: timestamp+3600, timestamp }
 *   - 请求头: Authorization: Bearer {jwt_token}
 *   - 返回格式: choices[0].message.content（兼容 OpenAI）
 *   - 默认端点: https://open.bigmodel.cn/api/paas/v4/chat/completions
 * ============================================================
 */

import * as readline from 'readline';
import jwt from 'jsonwebtoken';
import { callModel } from '../../dist/builtin/models/zhipu/index.js';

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

describe('Zhipu adapter', () => {
  let apiKey: string;

  // ============================================================
  // 测试准备
  // ============================================================
  beforeAll(async () => {
    const answer = await ask('\n智谱: 有真实 API key 吗？(y/n): ');
    
    if (answer.toLowerCase() === 'y') {
      apiKey = await ask('请输入智谱 API key (格式: {id}.{secret}): ');
    } else {
      // 假 key 也要保持 id.secret 格式
      apiKey = 'fake-id-123.fake-secret-456';
      console.log('  testing with a fake key: fake-id-123.fake-secret-456');
    }
  });

  // ============================================================
  // API key 格式验证（纯逻辑，不需要 API 调用）
  // ============================================================

  it('should parse apiKey as id.secret format', () => {
    // 智谱的 apiKey 由点号分隔的两部分组成
    const [id, secret] = apiKey.split('.');

    // id 和 secret 都必须存在且非空
    expect(id).toBeDefined();
    expect(id.length).toBeGreaterThan(0);
    expect(secret).toBeDefined();
    expect(secret.length).toBeGreaterThan(0);

    console.log(`    id: ${id.substring(0, 10)}...`);
    console.log(`    secret: ${secret.substring(0, 10)}...`);
  });

  it('should generate valid JWT token from apiKey', () => {
    const [id, secret] = apiKey.split('.');

    // 生成 JWT payload
    const timestamp = Math.floor(Date.now() / 1000);
    const payload = {
      api_key: id,
      exp: timestamp + 3600,    // 1 小时后过期
      timestamp,
    };

    // 用 HS256 算法签名
    const token = jwt.sign(payload, secret, { algorithm: 'HS256' });

    // JWT 格式必须是三段式: header.payload.signature
    const parts = token.split('.');
    expect(parts.length).toBe(3);

    // 解码回来验证 payload 正确
    const decoded: any = jwt.verify(token, secret);
    expect(decoded.api_key).toBe(id);

    console.log(`    JWT generated: ${token.substring(0, 30)}...`);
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
      model: 'glm-4-plus',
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

      console.log(`    ✅ Zhipu response: ${result.content.substring(0, 60)}`);
    } catch (e: any) {
      // 假 key：验证认证错误
      expect(e.message).toContain('智谱');
      expect(e.message).not.toContain('API 返回格式异常');

      console.log(`    ✅ Zhipu auth error (expected): ${e.message.substring(0, 80)}`);
    }
  });
});