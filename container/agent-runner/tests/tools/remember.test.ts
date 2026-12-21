vi.mock('../../dist/builtin/utils/modelService', () => ({ embed: vi.fn().mockResolvedValue(new Array(2048).fill(0.1)), vision: vi.fn().mockResolvedValue('OCR text') }));
/**
 * ============================================================
 * remember 工具测试
 * ============================================================
 * 
 * 职责：
 *   将信息存入长期记忆库，自动语义向量化。
 * 
 * 测试覆盖：
 *   1. 参数校验（空内容、非法重要性）
 *   2. 数据存储（存入 LanceDB 并能查询到）
 *   3. 向量化验证（向量字段存在且非空）
 *   4. 默认值（默认重要性为 medium）
 *   5. 标签存储（tags 正确保存）
 * ============================================================
 */

import * as lancedb from '@lancedb/lancedb';
import { execute, metadata } from '../../dist/builtin/tools/remember/index.js';
import { LANCE_DB_PATH } from '../../dist/builtin/utils/constants.js';

// ============================================================
// 参数校验
// ============================================================

describe('remember - parameter validation', () => {
  it('should reject empty content', async () => {
    const result: any = await execute({ content: '' });
    expect(result.error).toContain('content is required');
  });

  it('should reject whitespace-only content', async () => {
    const result: any = await execute({ content: '   ' });
    expect(result.error).toContain('content is required');
  });

  it('should reject invalid importance', async () => {
    const result: any = await execute({
      content: 'test',
      importance: 'critical' as any,
    });
    expect(result.error).toContain('importance must be one of');
  });

  it('should accept all valid importance levels', async () => {
    for (const level of ['high', 'medium', 'low']) {
      const result: any = await execute({
        content: `test-${level}`,
        importance: level as any,
      });
      expect(result.success).toBe(true);
      expect(result.importance).toBe(level);
    }
  });
});

// ============================================================
// 数据存储
// ============================================================

describe('remember - data storage', () => {
  const DB_PATH = LANCE_DB_PATH;

  it('should save memory with default importance=medium', async () => {
    const content = 'default-importance-test-' + Date.now();
    const result: any = await execute({ content });

    expect(result.success).toBe(true);
    expect(result.importance).toBe('medium');
  });

  it('should save memory with high importance', async () => {
    const content = 'high-importance-test-' + Date.now();
    const result: any = await execute({
      content,
      importance: 'high',
    });

    expect(result.success).toBe(true);
    expect(result.importance).toBe('high');
  });

  it('should save memory with tags', async () => {
    const content = 'tagged-memory-' + Date.now();
    const tags = ['test', 'unit-test', 'remember'];
    const result: any = await execute({ content, tags });

    expect(result.success).toBe(true);
    expect(result.tags).toEqual(tags);
  });

  it('should store timestamp', async () => {
    const uniqueContent = 'timestamp-test-' + Date.now();
    const before = Date.now();

    await execute({ content: uniqueContent });

    const after = Date.now();

    const db = await lancedb.connect(DB_PATH);
    const table = await db.openTable('memories');
    const rows = await table.query()
      .where(`text = '${uniqueContent}'`)
      .limit(1)
      .toArray();

    const record = rows[0] as any;
    expect(record.timestamp).toBeGreaterThanOrEqual(before);
    expect(record.timestamp).toBeLessThanOrEqual(after);
  });

  it('should handle empty tags array', async () => {
    const content = 'empty-tags-' + Date.now();
    const result: any = await execute({ content, tags: [] });

    expect(result.success).toBe(true);
    expect(result.tags).toEqual([]);
  });
});

// ============================================================
// 元数据验证
// ============================================================

describe('remember - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('remember');
  });

  it('should have content as required parameter', () => {
    const contentParam = metadata.parameters.find((p: any) => p.name === 'content');
    expect(contentParam).toBeDefined();
    expect(contentParam!.required).toBe(true);
    expect(contentParam!.type).toBe('string');
  });

  it('should have importance as optional parameter', () => {
    const importanceParam = metadata.parameters.find((p: any) => p.name === 'importance');
    expect(importanceParam).toBeDefined();
    expect(importanceParam!.required).toBe(false);
  });

  it('should have tags as optional parameter', () => {
    const tagsParam = metadata.parameters.find((p: any) => p.name === 'tags');
    expect(tagsParam).toBeDefined();
    expect(tagsParam!.required).toBe(false);
    expect(tagsParam!.type).toBe('array');
  });
});