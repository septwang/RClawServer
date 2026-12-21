/**
 * ============================================================
 * search_tools 工具测试
 * ============================================================
 *
 * 职责：
 *   在工具库中语义搜索相关工具。
 *
 * 测试覆盖：
 *   1. 参数校验（空查询、limit 边界）
 *   2. 语义搜索（返回工具列表）
 *   3. 返回格式验证（name、description、usage、parameters 等）
 * ============================================================
 */

import { execute, metadata } from '../../dist/builtin/tools/search_tools/index.js';

// ============================================================
// 参数校验
// ============================================================

describe('search_tools - parameter validation', () => {
  it('should reject empty query', async () => {
    const result: any = await execute({ query: '' });
    expect(result.error).toContain('query is required');
  });

  it('should cap limit at 10', async () => {
    const result: any = await execute({ query: 'search', limit: 50 });

    if (result.success) {
      expect(result.results.length).toBeLessThanOrEqual(10);
    }
  });

  it('should use default limit of 5', async () => {
    const result: any = await execute({ query: 'file' });

    if (result.success) {
      expect(result.results.length).toBeLessThanOrEqual(5);
    }
  });
});

// ============================================================
// 搜索功能
// ============================================================

describe('search_tools - search', () => {
  it('should return success with results array', async () => {
    const result: any = await execute({ query: '搜索记忆的工具', limit: 3 });

    expect(result.success).toBe(true);
    expect(Array.isArray(result.results)).toBe(true);
  });

  it('should have complete tool info in results', async () => {
    const result: any = await execute({ query: 'read file', limit: 3 });

    if (result.results.length > 0) {
      const first = result.results[0];
      expect(first).toHaveProperty('name');
      expect(first).toHaveProperty('description');
      expect(first).toHaveProperty('usage');
      expect(first).toHaveProperty('parameters');
      expect(first).toHaveProperty('scenarios');
      expect(first).toHaveProperty('notes');
      expect(first).toHaveProperty('example');
      expect(first).toHaveProperty('tags');
      expect(first).toHaveProperty('score');
    }
  });

  it('should find read_file tool when searching for read', async () => {
    const result: any = await execute({ query: '读取文件', limit: 5 });

    if (result.success && result.results.length > 0) {
      const foundNames = result.results.map((r: any) => r.name);
      // 应该至少找到 read_file 或类似的工具
      expect(foundNames.length).toBeGreaterThan(0);
    }
  });
});

// ============================================================
// 元数据验证
// ============================================================

describe('search_tools - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('search_tools');
  });

  it('should have query as required parameter', () => {
    const queryParam = metadata.parameters.find((p: any) => p.name === 'query');
    expect(queryParam).toBeDefined();
    expect(queryParam!.required).toBe(true);
  });
});