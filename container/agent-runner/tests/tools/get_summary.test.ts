/**
 * ============================================================
 * get_summary 工具测试
 * ============================================================
 *
 * 职责：
 *   从 summaries 表中查询指定文档的摘要。
 *
 * 测试覆盖：
 *   1. 参数校验（空 filename）
 *   2. 摘要查询（返回存储的摘要内容）
 *   3. 未找到处理
 *   4. 返回格式验证
 * ============================================================
 */

import * as lancedb from '@lancedb/lancedb';
import { execute, metadata } from '../../dist/builtin/tools/get_summary/index.js';
import { LANCE_DB_PATH } from '../../dist/builtin/utils/constants.js';

const DB_PATH = LANCE_DB_PATH;

// ============================================================
// 参数校验
// ============================================================

describe('get_summary - parameter validation', () => {
  it('should reject empty filename', async () => {
    const result: any = await execute({ filename: '' });
    expect(result.error).toContain('filename is required');
  });
});

// ============================================================
// 摘要查询
// ============================================================

describe('get_summary - query', () => {
  const testFilename = 'summary-test-doc-' + Date.now() + '.pdf';

  beforeAll(async () => {
    // 先存储一个摘要
    const db = await lancedb.connect(DB_PATH);
    const table = await db.openTable('summaries');

    await table.add([{
      filename: testFilename,
      text: 'This is a test summary of the document.',
      vector: new Array(2048).fill(0.1),
      timestamp: Date.now(),
    }]);
  });

  it('should retrieve existing summary', async () => {
    const result: any = await execute({ filename: testFilename });

    expect(result.success).toBe(true);
    expect(result.filename).toBe(testFilename);
    expect(result.summary).toContain('test summary');
    expect(result.timestamp).toBeDefined();
  });

  it('should return not-found for nonexistent document', async () => {
    const result: any = await execute({ filename: 'nonexistent-doc-xyz.pdf' });

    expect(result.success).toBe(false);
    // 生产文案（dist/builtin/tools/get_summary/index.js:26）现在是英文
    expect(result.message).toContain('No summary found for');
  });

  afterAll(async () => {
    const db = await lancedb.connect(DB_PATH);
    const table = await db.openTable('summaries');
    try {
      await table.delete(`filename = '${testFilename}'`);
    } catch {}
  });
});

// ============================================================
// 元数据验证
// ============================================================

describe('get_summary - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('get_summary');
  });

  it('should have filename as required parameter', () => {
    const param = metadata.parameters[0];
    expect(param.name).toBe('filename');
    expect(param.required).toBe(true);
  });
});