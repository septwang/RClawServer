/**
 * ============================================================
 * search_by_tag 工具测试
 * ============================================================
 *
 * 职责：
 *   根据标签精确匹配长期记忆库中的记忆。
 *
 * 测试覆盖：
 *   1. 参数校验（空标签、非法 limit、非法 match_type）
 *   2. any 模式（包含任一标签）
 *   3. all 模式（包含所有标签）
 *   4. 返回格式验证（结果排序、字段完整性）
 * ============================================================
 */

import * as lancedb from '@lancedb/lancedb';
import { execute, metadata } from '../../dist/builtin/tools/search_by_tag/index.js';
import { LANCE_DB_PATH } from '../../dist/builtin/utils/constants.js';

const DB_PATH = LANCE_DB_PATH;

// ============================================================
// 参数校验
// ============================================================

describe('search_by_tag - parameter validation', () => {
  it('should reject empty tags array', async () => {
    const result: any = await execute({ tags: [] });
    expect(result.error).toContain('tags is required');
  });

  it('should reject limit below 1', async () => {
    const result: any = await execute({ tags: ['test'], limit: 0 });
    expect(result.error).toContain('limit must be between 1 and 100');
  });

  it('should reject limit above 100', async () => {
    const result: any = await execute({ tags: ['test'], limit: 101 });
    expect(result.error).toContain('limit must be between 1 and 100');
  });

  it('should reject invalid match_type', async () => {
    const result: any = await execute({
      tags: ['test'],
      match_type: 'invalid' as any,
    });
    expect(result.error).toContain('match_type must be "any" or "all"');
  });
});

// ============================================================
// any 模式（OR 逻辑）
// ============================================================

describe('search_by_tag - any mode', () => {
  beforeAll(async () => {
    // 准备测试数据
    const db = await lancedb.connect(DB_PATH);
    const table = await db.openTable('memories');

    await table.add([
      {
        id: 'tag-any-1',
        text: 'tag test memory 1',
        vector: new Array(2048).fill(0.1),
        importance: 'low',
        tags: ['fruit', 'apple'],
        timestamp: Date.now(),
      },
      {
        id: 'tag-any-2',
        text: 'tag test memory 2',
        vector: new Array(2048).fill(0.1),
        importance: 'low',
        tags: ['fruit', 'banana'],
        timestamp: Date.now(),
      },
      {
        id: 'tag-any-3',
        text: 'tag test memory 3',
        vector: new Array(2048).fill(0.1),
        importance: 'low',
        tags: ['vehicle', 'car'],
        timestamp: Date.now(),
      },
    ]);
  });

  it('should find memories with matching tag', async () => {
    const result: any = await execute({ tags: ['fruit'] });

    expect(result.success).toBe(true);
    expect(result.results.length).toBeGreaterThanOrEqual(2);
    expect(result.match_type).toBe('any');
  });

  it('should return empty when no tag matches', async () => {
    const result: any = await execute({ tags: ['nonexistent-tag-xyz'] });

    expect(result.success).toBe(true);
    expect(result.count).toBe(0);
  });

  it('should sort by timestamp descending', async () => {
    const result: any = await execute({ tags: ['fruit'] });

    if (result.results.length >= 2) {
      for (let i = 1; i < result.results.length; i++) {
        expect(result.results[i - 1].timestamp).toBeGreaterThanOrEqual(
          result.results[i].timestamp
        );
      }
    }
  });

  afterAll(async () => {
    const db = await lancedb.connect(DB_PATH);
    const table = await db.openTable('memories');
    await table.delete(`id = 'tag-any-1'`);
    await table.delete(`id = 'tag-any-2'`);
    await table.delete(`id = 'tag-any-3'`);
  });
});

// ============================================================
// all 模式（AND 逻辑）
// ============================================================

describe('search_by_tag - all mode', () => {
  beforeAll(async () => {
    const db = await lancedb.connect(DB_PATH);
    const table = await db.openTable('memories');

    await table.add([
      {
        id: 'tag-all-1',
        text: 'multi tag memory',
        vector: new Array(2048).fill(0.1),
        importance: 'low',
        tags: ['fruit', 'apple', 'red'],
        timestamp: Date.now(),
      },
    ]);
  });

  it('should find memories with all specified tags', async () => {
    const result: any = await execute({
      tags: ['fruit', 'apple'],
      match_type: 'all',
    });

    expect(result.success).toBe(true);
    expect(result.match_type).toBe('all');
  });

  afterAll(async () => {
    const db = await lancedb.connect(DB_PATH);
    const table = await db.openTable('memories');
    await table.delete(`id = 'tag-all-1'`);
  });
});

// ============================================================
// 元数据验证
// ============================================================

describe('search_by_tag - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('search_by_tag');
  });

  it('should have tags as required parameter', () => {
    const tagsParam = metadata.parameters.find((p: any) => p.name === 'tags');
    expect(tagsParam).toBeDefined();
    expect(tagsParam!.required).toBe(true);
    expect(tagsParam!.type).toBe('array');
  });
});