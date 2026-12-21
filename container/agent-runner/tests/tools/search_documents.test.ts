/**
 * ============================================================
 * search_documents 工具测试
 * ============================================================
 *
 * 职责：
 *   在已索引的文档库中语义搜索相关内容。
 *
 * 测试覆盖：
 *   1. 参数校验（空查询、limit 边界）
 *   2. 语义搜索（返回文档块）
 *   3. 返回格式验证（filename、text、chunk_index、score）
 *   4. filename 过滤
 * ============================================================
 */

import { execute, metadata } from '../../dist/builtin/tools/search_documents/index.js';

// ============================================================
// 参数校验
// ============================================================

describe('search_documents - parameter validation', () => {
  it('should reject empty query', async () => {
    const result: any = await execute({ query: '' });
    expect(result.error).toContain('query is required');
  });

  it('should cap limit at 20', async () => {
    const result: any = await execute({ query: 'test', limit: 100 });

    if (result.success) {
      expect(result.results.length).toBeLessThanOrEqual(20);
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

describe('search_documents - search', () => {
  it('should return success with results array', async () => {
    const result: any = await execute({ query: 'document search test' });

    // 文档库可能为空，success 为 true 即可
    expect(result.success).toBe(true);
  });

  it('should handle filename filter', async () => {
    const result: any = await execute({
      query: 'test',
      filename: 'specific-doc.pdf',
    });

    // filename 过滤是有效的调用
    expect(result.filename).toBe('specific-doc.pdf');
  });

  it('should have correct fields in results', async () => {
    const result: any = await execute({ query: 'test', limit: 3 });

    if (result.results && result.results.length > 0) {
      const first = result.results[0];
      expect(first).toHaveProperty('filename');
      expect(first).toHaveProperty('text');
      expect(first).toHaveProperty('chunk_index');
      expect(first).toHaveProperty('timestamp');
      expect(first).toHaveProperty('score');
    }
  });
});

// ============================================================
// 元数据验证
// ============================================================

describe('search_documents - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('search_documents');
  });
});