/**
 * ============================================================
 * list_memories 工具测试
 * ============================================================
 * 
 * 职责：
 *   列出长期记忆库中的所有记忆。
 * 
 * 测试覆盖：
 *   1. 基本查询（无参数调用返回所有记忆）
 *   2. 重要性过滤（按 high/medium/low 筛选）
 *   3. 返回格式验证（字段完整性、时间排序）
 *   4. 统计信息（total、count 字段）
 * ============================================================
 */

import { execute, metadata } from '../../dist/builtin/tools/list_memories/index.js';

// ============================================================
// 基本查询
// ============================================================

describe('list_memories - basic query', () => {
  it('should return success with memories array', async () => {
    const result: any = await execute({});

    expect(result.success).toBe(true);
    expect(Array.isArray(result.memories)).toBe(true);
  });

  it('should return total count', async () => {
    const result: any = await execute({});

    expect(typeof result.total).toBe('number');
    expect(result.total).toBeGreaterThanOrEqual(0);
  });

  it('should return count field matching memories length', async () => {
    const result: any = await execute({});

    expect(result.count).toBe(result.memories.length);
  });

  it('should have required fields in each memory', async () => {
    const result: any = await execute({ limit: 5 });

    if (result.memories.length > 0) {
      const first = result.memories[0];
      expect(first).toHaveProperty('id');
      expect(first).toHaveProperty('text');
      expect(first).toHaveProperty('importance');
      expect(first).toHaveProperty('tags');
      expect(first).toHaveProperty('timestamp');
    }
  });

  it('should sort by timestamp descending (newest first)', async () => {
    const result: any = await execute({ limit: 10 });

    if (result.memories.length >= 2) {
      for (let i = 1; i < result.memories.length; i++) {
        expect(result.memories[i - 1].timestamp).toBeGreaterThanOrEqual(
          result.memories[i].timestamp
        );
      }
    }
  });
});

// ============================================================
// 重要性过滤
// ============================================================

describe('list_memories - importance filter', () => {
  it('should filter by high importance', async () => {
    const result: any = await execute({ importance: 'high', limit: 5 });

    expect(result.success).toBe(true);

    if (result.memories.length > 0) {
      for (const memory of result.memories) {
        expect(memory.importance).toBe('high');
      }
    }
  });

  it('should filter by medium importance', async () => {
    const result: any = await execute({ importance: 'medium', limit: 5 });

    expect(result.success).toBe(true);

    if (result.memories.length > 0) {
      for (const memory of result.memories) {
        expect(memory.importance).toBe('medium');
      }
    }
  });

  it('should filter by low importance', async () => {
    const result: any = await execute({ importance: 'low', limit: 5 });

    expect(result.success).toBe(true);

    if (result.memories.length > 0) {
      for (const memory of result.memories) {
        expect(memory.importance).toBe('low');
      }
    }
  });

  it('should respect limit parameter', async () => {
    const result: any = await execute({ limit: 3 });

    expect(result.memories.length).toBeLessThanOrEqual(3);
  });
});

// ============================================================
// 元数据验证
// ============================================================

describe('list_memories - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('list_memories');
  });

  it('should have optional importance parameter', () => {
    const importanceParam = metadata.parameters.find((p: any) => p.name === 'importance');
    expect(importanceParam).toBeDefined();
    expect(importanceParam!.required).toBe(false);
  });

  it('should have optional limit parameter', () => {
    const limitParam = metadata.parameters.find((p: any) => p.name === 'limit');
    expect(limitParam).toBeDefined();
    expect(limitParam!.required).toBe(false);
  });
});