vi.mock('../../dist/builtin/utils/modelService', () => ({ embed: vi.fn().mockResolvedValue(new Array(2048).fill(0.1)) }));
/**
 * ============================================================
 * conversation 对话存储模块测试
 * ============================================================
 * 
 * 测试对话消息存入 LanceDB 的完整流程。
 * 
 * 存储机制：
 *   - 每次 appendMessage 后调用 saveConversation
 *   - 内容自动向量化后存入 conversations 表
 * ============================================================
 */

import * as lancedb from '@lancedb/lancedb';
import { saveConversation } from '../../dist/builtin/utils/conversation.js';
import { LANCE_DB_PATH } from '../../dist/builtin/utils/constants.js';

describe('saveConversation', () => {
  // 生产代码（dist/builtin/utils/conversation.js）用的是 constants.js 里的
  // LANCE_DB_PATH = /workspace/group/memory.lance。
  // 老测试写 './test-data/lancedb'（cwd=/app）→ 跟生产不是同一个库，
  // 于是工具往 A 写、断言去 B 读，必然失败。这里直接引用生产常量。
  const DB_PATH = LANCE_DB_PATH;

  // ============================================================
  // 基本存储
  // ============================================================

  it('should save a user message to conversations table', async () => {
    const sessionId = 'test-session-' + Date.now();
    const result = await saveConversation(
      sessionId,
      'user',
      'Hello, this is a test message',
      undefined
    );

    expect(result).toBe(true);

    // 验证数据库中有这条记录
    const db = await lancedb.connect(DB_PATH);
    const table = await db.openTable('conversations');
    const rows = await table.query()
      .where(`sessionId = '${sessionId}'`)
      .limit(1)
      .toArray();

    expect(rows.length).toBe(1);
    expect((rows[0] as any).role).toBe('user');
    expect((rows[0] as any).content).toBe('Hello, this is a test message');
  });

  it('should save an assistant message', async () => {
    const sessionId = 'test-session-' + Date.now();
    const result = await saveConversation(
      sessionId,
      'assistant',
      'Hello! How can I help you?',
      undefined
    );

    expect(result).toBe(true);

    const db = await lancedb.connect(DB_PATH);
    const table = await db.openTable('conversations');
    const rows = await table.query()
      .where(`sessionId = '${sessionId}'`)
      .limit(1)
      .toArray();

    expect((rows[0] as any).role).toBe('assistant');
  });

  // ============================================================
  // 向量化验证
  // ============================================================

  // 错误处理
  // ============================================================

  it('should handle empty content', async () => {
    const sessionId = 'test-empty-' + Date.now();
    const result = await saveConversation(sessionId, 'user', '', undefined);

    // 空内容也能存（向量化可能返回零向量）
    expect(result).toBe(true);
  });

  it('should store timestamp', async () => {
    const sessionId = 'test-timestamp-' + Date.now();
    const before = Date.now();

    await saveConversation(sessionId, 'user', 'Timestamp test', undefined);

    const after = Date.now();

    const db = await lancedb.connect(DB_PATH);
    const table = await db.openTable('conversations');
    const rows = await table.query()
      .where(`sessionId = '${sessionId}'`)
      .limit(1)
      .toArray();

    const timestamp = (rows[0] as any).timestamp;
    expect(timestamp).toBeGreaterThanOrEqual(before);
    expect(timestamp).toBeLessThanOrEqual(after);
  });
});