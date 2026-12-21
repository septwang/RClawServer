/**
 * ============================================================
 * memory_stats 工具测试
 * ============================================================
 * 
 * 职责：
 *   统计长期记忆库的数量和分布。
 * 
 * 测试覆盖：
 *   1. 基本统计（total、by_importance）
 *   2. 时间范围（oldest/newest timestamp）
 *   3. 空库处理
 * ============================================================
 */

import { execute, metadata } from '../../dist/builtin/tools/memory_stats/index.js';

// ============================================================
// 基本统计
// ============================================================

describe('memory_stats', () => {
  it('should return success with stats object', async () => {
    const result: any = await execute();

    expect(result.success).toBe(true);
    expect(result.stats).toBeDefined();
  });

  it('should have total count', async () => {
    const result: any = await execute();

    expect(typeof result.stats.total).toBe('number');
    expect(result.stats.total).toBeGreaterThanOrEqual(0);
  });

  it('should have by_importance breakdown', async () => {
    const result: any = await execute();

    expect(result.stats.by_importance).toBeDefined();
    expect(typeof result.stats.by_importance.high).toBe('number');
    expect(typeof result.stats.by_importance.medium).toBe('number');
    expect(typeof result.stats.by_importance.low).toBe('number');

    // 三个级别的总和等于总数
    const sum =
      result.stats.by_importance.high +
      result.stats.by_importance.medium +
      result.stats.by_importance.low;
    expect(sum).toBe(result.stats.total);
  });

  it('should have time range when memories exist', async () => {
    const result: any = await execute();

    if (result.stats.total > 0) {
      expect(result.stats.oldest_timestamp).not.toBeNull();
      expect(result.stats.newest_timestamp).not.toBeNull();
      expect(result.stats.newest_timestamp).toBeGreaterThanOrEqual(
        result.stats.oldest_timestamp
      );
    } else {
      expect(result.stats.oldest_timestamp).toBeNull();
      expect(result.stats.newest_timestamp).toBeNull();
    }
  });
});

// ============================================================
// 元数据验证
// ============================================================

describe('memory_stats - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('memory_stats');
  });

  it('parameters 必须是数组（本工具没有参数 → 空数组）', () => {
    // 曾经这里是字符串 "No parameters" ✗ → 按字符迭代 → schema 里出现 "undefined" 假参数。
    // 生产已修成 []。
    expect(Array.isArray(metadata.parameters)).toBe(true);
    expect(metadata.parameters).toHaveLength(0);
  });
});