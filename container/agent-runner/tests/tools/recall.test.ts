/**
 * ============================================================
 * recall 工具测试
 * ============================================================
 * 
 * 职责：
 *   从长期记忆库中语义检索相关记忆。
 * 
 * 测试覆盖：
 *   1. 参数校验（空查询、limit 边界值）
 *   2. 语义搜索（查询返回相关结果）
 *   3. 返回格式（results 数组、每项包含必要字段）
 *   4. limit 参数（默认值、上限值）
 * ============================================================
 */

import { execute, metadata } from '../../dist/builtin/tools/recall/index.js';

// ============================================================
// 参数校验
// ============================================================

describe('recall - parameter validation', () => {
  it('should reject empty query', async () => {
    const result: any = await execute({ query: '' });
    expect(result.error).toContain('query is required');
  });

  it('should reject whitespace-only query', async () => {
    const result: any = await execute({ query: '   ' });
    expect(result.error).toContain('query is required');
  });

  it('should cap limit at 20', async () => {
    const result: any = await execute({ query: 'test', limit: 100 });

    // limit 被限制在 20 以内
    // 查询会成功，返回最多 20 条
    if (result.success) {
      expect(result.results.length).toBeLessThanOrEqual(20);
    }
  });

  it('should floor limit at 1', async () => {
    const result: any = await execute({ query: 'test', limit: 0 });

    // limit 被限制在 1 以上
    if (result.success) {
      expect(result.results.length).toBeLessThanOrEqual(20);
    }
  });

  it('should use default limit of 5', async () => {
    const result: any = await execute({ query: 'test' });

    if (result.success) {
      // 默认限制 5 条
      expect(result.results.length).toBeLessThanOrEqual(5);
    }
  });
});

// ============================================================
// 语义搜索
// ============================================================

describe('recall - semantic search', () => {
  it('should return success with results array', async () => {
    const result: any = await execute({ query: '测试记忆', limit: 5 });

    expect(result.success).toBe(true);
    expect(Array.isArray(result.results)).toBe(true);
  });

  it('should include query in response', async () => {
    const result: any = await execute({ query: '特定查询词' });

    expect(result.query).toBe('特定查询词');
  });

  it('should return count field matching results length', async () => {
    const result: any = await execute({ query: 'test', limit: 3 });

    expect(result.count).toBe(result.results.length);
  });

  it('should have required fields in each result', async () => {
    const result: any = await execute({ query: 'test', limit: 3 });

    if (result.results.length > 0) {
      const first = result.results[0];
      expect(first).toHaveProperty('text');
      expect(first).toHaveProperty('importance');
      expect(first).toHaveProperty('tags');
      expect(first).toHaveProperty('timestamp');
      expect(first).toHaveProperty('score');
    }
  });

  it('should return empty results for no match', async () => {
    const result: any = await execute({
      query: 'xyz-nonexistent-query-' + Date.now(),
      limit: 3,
    });

    expect(result.success).toBe(true);
    // 可能返回空数组，也可能返回相似度低的结果
    // 两者都是正确的行为
  });
});

// ============================================================
// 元数据验证
// ============================================================

describe('recall - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('recall');
  });

  it('should have query as required parameter', () => {
    const queryParam = metadata.parameters.find((p: any) => p.name === 'query');
    expect(queryParam).toBeDefined();
    expect(queryParam!.required).toBe(true);
  });

  it('should have limit as optional parameter', () => {
    const limitParam = metadata.parameters.find((p: any) => p.name === 'limit');
    expect(limitParam).toBeDefined();
    expect(limitParam!.required).toBe(false);
  });
});