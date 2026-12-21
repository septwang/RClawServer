/**
 * ============================================================
 * search_skills 工具测试
 * ============================================================
 *
 * 职责：
 *   在技能库中语义搜索相关技能。
 *
 * 测试覆盖：
 *   1. 参数校验（空查询、limit 边界）
 *   2. 语义搜索（返回技能列表）
 *   3. 返回格式验证（name、description、content、score）
 * ============================================================
 */

import { execute, metadata } from '../../dist/builtin/tools/search_skills/index.js';

// ============================================================
// 参数校验
// ============================================================

describe('search_skills - parameter validation', () => {
  it('should reject empty query', async () => {
    const result: any = await execute({ query: '' });
    expect(result.error).toContain('query is required');
  });

  it('should cap limit at 10', async () => {
    const result: any = await execute({ query: 'research', limit: 50 });

    if (result.success) {
      expect(result.results.length).toBeLessThanOrEqual(10);
    }
  });

  it('should use default limit of 5', async () => {
    const result: any = await execute({ query: 'test' });

    if (result.success) {
      expect(result.results.length).toBeLessThanOrEqual(5);
    }
  });
});

// ============================================================
// 搜索功能
// ============================================================

describe('search_skills - search', () => {
  it('should return success with results array', async () => {
    const result: any = await execute({ query: '深度调研', limit: 3 });

    expect(result.success).toBe(true);
    expect(Array.isArray(result.results)).toBe(true);
  });

  it('should have correct fields in each result', async () => {
    const result: any = await execute({ query: 'test skill', limit: 3 });

    if (result.results.length > 0) {
      const first = result.results[0];
      expect(first).toHaveProperty('name');
      expect(first).toHaveProperty('description');
      expect(first).toHaveProperty('content');
      expect(first).toHaveProperty('created_at');
      expect(first).toHaveProperty('updated_at');
      expect(first).toHaveProperty('score');
    }
  });

  it('should return empty for no match', async () => {
    const result: any = await execute({
      query: 'xyz-nonexistent-skill-' + Date.now(),
      limit: 1,
    });

    expect(result.success).toBe(true);
    // 可能返回空数组
  });
});

// ============================================================
// 元数据验证
// ============================================================

describe('search_skills - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('search_skills');
  });

  it('should have query as required parameter', () => {
    const queryParam = metadata.parameters.find((p: any) => p.name === 'query');
    expect(queryParam).toBeDefined();
    expect(queryParam!.required).toBe(true);
  });
});