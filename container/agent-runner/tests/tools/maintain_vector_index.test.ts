/**
 * ============================================================
 * maintain_vector_index 工具测试
 * ============================================================
 *
 * 职责：
 *   维护 LanceDB 各表的向量索引，确保语义搜索性能。
 *
 * 测试覆盖：
 *   1. 基本执行（返回成功）
 *   2. 索引状态统计（created/optimized/skipped/failed）
 *   3. 各表处理结果验证
 *   4. 向量维度获取
 * ============================================================
 */

import { execute, metadata } from '../../dist/builtin/tools/maintain_vector_index/index.js';

describe('maintain_vector_index', () => {
  it('should execute successfully', async () => {
    const result: any = await execute();

    expect(result.success).toBe(true);
    expect(result.tables).toBeDefined();
  });

  it('should return summary statistics', async () => {
    const result: any = await execute();

    expect(result.summary).toBeDefined();
    expect(typeof result.summary.created).toBe('number');
    expect(typeof result.summary.optimized).toBe('number');
    expect(typeof result.summary.skipped).toBe('number');
    expect(typeof result.summary.failed).toBe('number');
    expect(result.summary.total).toBe(7); // 7 个表
  });

  it('should process all 7 tables', async () => {
    const result: any = await execute();

    const tableNames = [
      'conversations',
      'memories',
      'tools',
      'documents',
      'images',
      'summaries',
      'skills',
    ];

    for (const name of tableNames) {
      expect(result.tables).toHaveProperty(name);
      const tableResult = result.tables[name];
      expect(tableResult).toHaveProperty('status');
    }
  });

  it('should return vector dimension', async () => {
    const result: any = await execute();

    // 生产把维度和 num_sub_vectors 放在 config 里（dist/builtin/tools/maintain_vector_index/index.js:143-146）
    expect(result.config).toBeDefined();
    expect(result.config.vector_dim).toBeDefined();
    expect(typeof result.config.vector_dim).toBe('number');
    expect(result.config.vector_dim).toBeGreaterThan(0);
  });

  it('should calculate num_sub_vectors', async () => {
    const result: any = await execute();

    expect(result.config.num_sub_vectors).toBeDefined();
    expect(typeof result.config.num_sub_vectors).toBe('number');
    // numSubVectors = max(1, floor(vectorDim / 16))  —— 见生产代码第 30-32 行
    expect(result.config.num_sub_vectors).toBe(Math.max(1, Math.floor(result.config.vector_dim / 16)));
  });

  it('should have timestamp', async () => {
    const result: any = await execute();

    expect(result.timestamp).toBeDefined();
    expect(typeof result.timestamp).toBe('number');
  });
});

describe('maintain_vector_index - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('maintain_vector_index');
  });

  it('parameters 必须是数组（本工具由定时任务调用 → 空数组）', () => {
    // 曾经这里是字符串 "No parameters required. ..." ✗ → 会被按字符迭代，
    // 在 MCP schema 里生成名为 "undefined" 的假参数。生产已修成 []。
    expect(Array.isArray(metadata.parameters)).toBe(true);
    expect(metadata.parameters).toHaveLength(0);
  });
});