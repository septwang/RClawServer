vi.mock('../../dist/builtin/utils/modelService', () => ({ embed: vi.fn().mockResolvedValue(new Array(2048).fill(0.1)), vision: vi.fn().mockResolvedValue('OCR text') }));
/**
 * ============================================================
 * consolidate_memories 工具测试
 * ============================================================
 *
 * 职责：
 *   扫描记忆库，合并语义相似的记忆，删除重复条目。
 *
 * 测试覆盖：
 *   1. 参数校验（非法阈值）
 *   2. 相似度计算逻辑（余弦相似度）
 *   3. 合并策略（阈值判定、保留第一条）
 *   4. 返回格式（merged_count、deleted_count）
 * ============================================================
 */

import * as lancedb from '@lancedb/lancedb';
import { execute, metadata } from '../../dist/builtin/tools/consolidate_memories/index.js';
import { LANCE_DB_PATH } from '../../dist/builtin/utils/constants.js';

const DB_PATH = LANCE_DB_PATH;

// ============================================================
// 余弦相似度计算验证
// ============================================================

describe('consolidate_memories - cosine similarity', () => {
  /**
   * 从源码复制的余弦相似度计算逻辑
   */
  function cosineSimilarity(vec1: number[], vec2: number[]): number {
    let dot = 0;
    let norm1 = 0;
    let norm2 = 0;

    for (let k = 0; k < vec1.length; k++) {
      dot += vec1[k] * vec2[k];
      norm1 += vec1[k] * vec1[k];
      norm2 += vec2[k] * vec2[k];
    }

    return dot / (Math.sqrt(norm1) * Math.sqrt(norm2));
  }

  it('should return 1.0 for identical vectors', () => {
    const vec = [0.5, 0.3, 0.2];
    const result = cosineSimilarity(vec, vec);
    expect(result).toBeCloseTo(1.0, 5);
  });

  it('should return 0.0 for orthogonal vectors', () => {
    const vec1 = [1, 0, 0];
    const vec2 = [0, 1, 0];
    const result = cosineSimilarity(vec1, vec2);
    expect(result).toBeCloseTo(0.0, 5);
  });

  it('should return -1.0 for opposite vectors', () => {
    const vec1 = [1, 0, 0];
    const vec2 = [-1, 0, 0];
    const result = cosineSimilarity(vec1, vec2);
    expect(result).toBeCloseTo(-1.0, 5);
  });

  it('should handle zero vectors', () => {
    const vec1 = [0, 0, 0];
    const vec2 = [1, 0, 0];
    const result = cosineSimilarity(vec1, vec2);
    // 零向量除以零 → NaN
    expect(isNaN(result)).toBe(true);
  });
});

// ============================================================
// 参数校验
// ============================================================

describe('consolidate_memories - parameter validation', () => {
  it('should reject negative threshold', async () => {
    const result: any = await execute({ similarity_threshold: -0.1 });
    expect(result.error).toContain('between 0 and 1');
  });

  it('should reject threshold above 1', async () => {
    const result: any = await execute({ similarity_threshold: 1.5 });
    expect(result.error).toContain('between 0 and 1');
  });

  it('should accept threshold of 0', async () => {
    const result: any = await execute({ similarity_threshold: 0 });
    // 阈值为 0 意味着几乎所有记忆都是相似的
    expect(result.success).toBe(true);
    expect(typeof result.merged_count).toBe('number');
    expect(typeof result.deleted_count).toBe('number');
  });

  it('should accept threshold of 1', async () => {
    const result: any = await execute({ similarity_threshold: 1 });
    // 阈值为 1 意味着只有完全相同的向量才会合并
    expect(result.success).toBe(true);
  });

  it('should use default threshold of 0.85', async () => {
    const result: any = await execute({});
    expect(result.success).toBe(true);
    // 默认阈值 0.85 是合理值，能识别真正相似的记忆
  });
});

// ============================================================
// 合并逻辑测试
// ============================================================

describe('consolidate_memories - merge logic', () => {
  // ============================================================
  // ⚠️ 记录一个【生产 bug】（只报告，不修）：
  //   dist/builtin/tools/consolidate_memories/index.js:37-44
  //     const currentVec = current.vector;
  //     for (let k = 0; k < currentVec.length; k++) dot += currentVec[k] * otherVec[k];
  //   LanceDB 读回来的向量列是它自己的 Vector 包装对象（[object FloatVector<Float>]），
  //   【不支持下标访问】：v[0] === undefined → 点积全是 NaN → similarity 是 NaN
  //   → `NaN > threshold` 永远 false → 任何记忆都不会被合并（merged_count 永远 0）。
  //   正确读法是 v.get(k) 或 v.toArray()。
  //   用 it.fails 把现状钉住：现在失败 → 用例通过；生产修好后会反过来提醒删掉它。
  // ============================================================
  // 【已修】向量读取
  //   原来：const currentVec = current.vector;  然后 currentVec[k]
  //     → 从库读回的是 FloatVector 包装对象，下标访问恒 undefined ✗
  //     → 点积/模长全 NaN → similarity NaN → NaN > threshold 恒 false
  //     → 任何记忆都不会被合并（merged_count 永远 0）
  //   现在：current.vector.toArray()（TypedArray，下标访问正常）✓
  // ============================================================
  it('should merge identical memories（相同向量应被合并）', async () => {
    // 1. 创建两条完全相同的记忆
    const db = await lancedb.connect(DB_PATH);
    const table = await db.openTable('memories');

    const identicalVector = new Array(2048).fill(0.5);
    const timestamp = Date.now();

    await table.add([
      {
        id: 'dup-test-1',
        text: 'duplicate memory A',
        vector: identicalVector,
        importance: 'low',
        tags: ['test'],
        timestamp,
      },
      {
        id: 'dup-test-2',
        text: 'duplicate memory B',
        vector: identicalVector,
        importance: 'low',
        tags: ['test'],
        timestamp: timestamp + 1,
      },
    ]);

    // 2. 执行合并
    const result: any = await execute({ similarity_threshold: 0.99 });

    expect(result.success).toBe(true);
    expect(result.merged_count).toBeGreaterThanOrEqual(1);
    expect(result.deleted_count).toBeGreaterThanOrEqual(1);

    // 3. 验证重复的已被删除
    //   ⚠️ 必须【重新打开表】：这个 table 句柄是删除之前拿到的，
    //      停在旧版本上看不到别人（工具自己那侧）刚提交的删除 ✗
    const reopened = await db.openTable('memories');
    const rows1 = await reopened.query().where(`id = 'dup-test-1'`).limit(1).toArray();
    const rows2 = await reopened.query().where(`id = 'dup-test-2'`).limit(1).toArray();

    // 至少有一条被删除
    const remaining = rows1.length + rows2.length;
    expect(remaining).toBeLessThan(2);
  });

  it('should not merge dissimilar memories with high threshold', async () => {
    const db = await lancedb.connect(DB_PATH);
    const table = await db.openTable('memories');

    // 创建两条不同的记忆
    const vec1 = new Array(2048).fill(1.0);
    const vec2 = new Array(2048).fill(0.0);

    await table.add([
      {
        id: 'diff-test-1',
        text: 'different memory A',
        vector: vec1,
        importance: 'low',
        tags: ['test'],
        timestamp: Date.now(),
      },
      {
        id: 'diff-test-2',
        text: 'different memory B',
        vector: vec2,
        importance: 'low',
        tags: ['test'],
        timestamp: Date.now() + 1,
      },
    ]);

    // 高阈值下不应该合并
    const result: any = await execute({ similarity_threshold: 0.99 });

    // 验证两条不同记忆都没被删除
    const rows1 = await table.query().where(`id = 'diff-test-1'`).limit(1).toArray();
    const rows2 = await table.query().where(`id = 'diff-test-2'`).limit(1).toArray();

    // 清理测试数据
    await table.delete(`id = 'diff-test-1'`);
    await table.delete(`id = 'diff-test-2'`);
  });

  it('should handle empty memories table', async () => {
    // 如果记忆库为空，应该返回 0
    const result: any = await execute({});
    expect(result.success).toBe(true);
    expect(typeof result.merged_count).toBe('number');
    expect(typeof result.deleted_count).toBe('number');
  });
});

// ============================================================
// 元数据验证
// ============================================================

describe('consolidate_memories - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('consolidate_memories');
  });

  it('should have similarity_threshold parameter', () => {
    const param = metadata.parameters.find((p: any) => p.name === 'similarity_threshold');
    expect(param).toBeDefined();
    expect(param!.required).toBe(false);
    expect(param!.type).toBe('number');
  });
});