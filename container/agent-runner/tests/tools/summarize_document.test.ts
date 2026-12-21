vi.mock('../../dist/builtin/utils/modelService', () => ({ embed: vi.fn().mockResolvedValue(new Array(2048).fill(0.1)), vision: vi.fn().mockResolvedValue('OCR text') }));
/**
 * ============================================================
 * summarize_document 工具测试
 * ============================================================
 *
 * 职责：
 *   将 Agent 生成的文档摘要向量化并存入 summaries 表。
 *   只负责存储，不生成摘要（摘要由 Agent/LLM 自行生成）。
 *
 * 测试覆盖：
 *   1. 参数校验（空 filename、空 summary、路径遍历）
 *   2. 摘要存储（存入 summaries 表并能查询到）
 *   3. 覆盖旧摘要（同文件名覆盖）
 *   4. 向量化验证
 * ============================================================
 */

import * as lancedb from '@lancedb/lancedb';
import { execute, metadata } from '../../dist/builtin/tools/summarize_document/index.js';
import { LANCE_DB_PATH } from '../../dist/builtin/utils/constants.js';
import { toPlainArray } from '../helpers/setup';

const DB_PATH = LANCE_DB_PATH;

// ============================================================
// 参数校验
// ============================================================

describe('summarize_document - parameter validation', () => {
  it('should reject empty filename', async () => {
    const result: any = await execute({ filename: '', summary: 'test' });
    expect(result.error).toContain('filename is required');
  });

  it('should reject empty summary', async () => {
    const result: any = await execute({ filename: 'test.pdf', summary: '' });
    expect(result.error).toContain('summary is required');
  });

  it('should prevent path traversal in filename', async () => {
    const result: any = await execute({ filename: '../etc/passwd', summary: 'test' });
    expect(result.error).toContain('path traversal');
  });
});

// ============================================================
// 摘要存储
// ============================================================

describe('summarize_document - storage', () => {
  const testFilename = 'summarize-test-' + Date.now() + '.pdf';
  const testSummary = 'This document discusses quarterly sales growth of 15%.';

  it('should save summary successfully', async () => {
    const result: any = await execute({
      filename: testFilename,
      summary: testSummary,
    });

    expect(result.success).toBe(true);
    expect(result.filename).toBe(testFilename);
    expect(result.summary_length).toBe(testSummary.length);
    expect(result.timestamp).toBeDefined();
  });

  it('should verify summary in database', async () => {
    const db = await lancedb.connect(DB_PATH);
    const table = await db.openTable('summaries');

    const rows = await table.query()
      .where(`filename = '${testFilename}'`)
      .limit(1)
      .toArray();

    expect(rows.length).toBe(1);
    const record = rows[0] as any;
    expect(record.text).toBe(testSummary);
    expect(record.filename).toBe(testFilename);
  });

  it('should generate vector for summary', async () => {
    const db = await lancedb.connect(DB_PATH);
    const table = await db.openTable('summaries');

    const rows = await table.query()
      .where(`filename = '${testFilename}'`)
      .limit(1)
      .toArray();

    const record = rows[0] as any;
    expect(record.vector).toBeDefined();
    // ⚠️ LanceDB 读回来的向量列是它自己的 Vector 包装对象（不是 JS 数组，
    //    也不支持下标访问），老测试的 Array.isArray(...) 必然 false。
    const vec = toPlainArray(record.vector);
    expect(vec.length).toBeGreaterThan(0);
    expect(typeof vec[0]).toBe('number');
  });

  it('should overwrite existing summary for same filename', async () => {
    const newSummary = 'Updated summary with new information.';

    const result: any = await execute({
      filename: testFilename,
      summary: newSummary,
    });

    expect(result.success).toBe(true);

    // 验证数据库中内容已更新
    const db = await lancedb.connect(DB_PATH);
    const table = await db.openTable('summaries');
    const rows = await table.query()
      .where(`filename = '${testFilename}'`)
      .limit(1)
      .toArray();

    expect(rows.length).toBe(1);
    expect((rows[0] as any).text).toBe(newSummary);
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

describe('summarize_document - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('summarize_document');
  });

  it('should have filename and summary as required', () => {
    const fileParam = metadata.parameters.find((p: any) => p.name === 'filename');
    const summaryParam = metadata.parameters.find((p: any) => p.name === 'summary');

    expect(fileParam!.required).toBe(true);
    expect(summaryParam!.required).toBe(true);
  });
});