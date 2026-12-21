/**
 * ============================================================
 * forget 工具测试
 * ============================================================
 * 
 * 职责：
 *   从长期记忆库中删除指定的记忆。
 * 
 * 测试覆盖：
 *   1. 参数校验（空 memory_id）
 *   2. 安全确认（必须 confirm=true）
 *   3. 删除操作（先存储再删除，验证数据已删除）
 *   4. 错误处理（记忆不存在的情况）
 * ============================================================
 */

import * as lancedb from '@lancedb/lancedb';
import { execute, metadata } from '../../dist/builtin/tools/forget/index.js';
import { LANCE_DB_PATH } from '../../dist/builtin/utils/constants.js';
import { toPlainArray } from '../helpers/setup';

const DB_PATH = LANCE_DB_PATH;

// ============================================================
// 参数校验
// ============================================================

describe('forget - parameter validation', () => {
  it('should reject empty memory_id', async () => {
    const result: any = await execute({ memory_id: '', confirm: true });
    expect(result.error).toContain('memory_id is required');
  });

  it('should reject whitespace-only memory_id', async () => {
    const result: any = await execute({ memory_id: '   ', confirm: true });
    expect(result.error).toContain('memory_id is required');
  });
});

// ============================================================
// 安全确认
// ============================================================

describe('forget - confirmation', () => {
  it('should require confirm=true', async () => {
    const result: any = await execute({ memory_id: 'test-id' });

    expect(result.message).toContain('confirm=true');
    expect(result.success).toBe(false);
  });

  it('should prevent deletion when confirm is false', async () => {
    const result: any = await execute({
      memory_id: 'test-id',
      confirm: false,
    });

    expect(result.message).toContain('confirm=true');
    expect(result.success).toBe(false);
  });
});

// ============================================================
// 删除操作
// ============================================================

describe('forget - deletion', () => {
  it('should return error for nonexistent memory', async () => {
    const result: any = await execute({
      memory_id: 'nonexistent-id-99999',
      confirm: true,
    });

    // 生产文案（dist/builtin/tools/forget/index.js:29）现在是英文
    expect(result.error).toContain('Memory does not exist');
  });

  it('should delete memory and verify removal', async () => {
    // 1. 先创建一条记忆
    const uniqueContent = 'forget-test-' + Date.now();
    const db = await lancedb.connect(DB_PATH);
    const table = await db.openTable('memories');

    await table.add([{
      id: 'forget-test-id',
      text: uniqueContent,
      vector: new Array(2048).fill(0.1),
      importance: 'low',
      tags: ['forget-test'],
      timestamp: Date.now(),
    }]);

    // 2. 确认数据存在
    let rows = await table.query()
      .where(`id = 'forget-test-id'`)
      .limit(1)
      .toArray();
    expect(rows.length).toBe(1);

    // 3. 删除
    const result: any = await execute({
      memory_id: 'forget-test-id',
      confirm: true,
    });

    expect(result.success).toBe(true);
    expect(result.deleted_content).toContain(uniqueContent);

    // 4. 验证数据已删除
    // ⚠️ 必须【重新连接 + 重新 openTable】：LanceDB 的表句柄会看到旧版本快照，
    //    用删除前打开的 handle 去查会仍看到那一行（实测 stale=1 / fresh=0）。
    const verifyTable = await (await lancedb.connect(DB_PATH)).openTable('memories');
    rows = await verifyTable.query()
      .where(`id = 'forget-test-id'`)
      .limit(1)
      .toArray();
    expect(rows.length).toBe(0);
  });

  it('should return importance and tags of deleted memory', async () => {
    const db = await lancedb.connect(DB_PATH);
    const table = await db.openTable('memories');

    // 先存一条带标签的记忆
    const memoryId = 'forget-with-tags-' + Date.now();
    await table.add([{
      id: memoryId,
      text: 'tagged memory for deletion',
      vector: new Array(2048).fill(0.1),
      importance: 'high',
      tags: ['important', 'temporary'],
      timestamp: Date.now(),
    }]);

    // 删除并验证返回信息
    const result: any = await execute({
      memory_id: memoryId,
      confirm: true,
    });

    expect(result.success).toBe(true);
    expect(result.importance).toBe('high');
    // 工具返回的 tags 是 LanceDB 的 Vector 包装对象（[object Utf8Vector<Utf8>]），
    // 不是普通数组 → 用 toPlainArray 转换后再比较。
    // （"工具返回值里带包装对象"本身是个 API 瑕疵，记录在报告里，不在测试里改。）
    expect(toPlainArray(result.tags)).toEqual(['important', 'temporary']);
  });
});

// ============================================================
// 元数据验证
// ============================================================

describe('forget - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('forget');
  });

  it('should have memory_id and confirm parameters', () => {
    const memoryIdParam = metadata.parameters.find((p: any) => p.name === 'memory_id');
    const confirmParam = metadata.parameters.find((p: any) => p.name === 'confirm');

    expect(memoryIdParam).toBeDefined();
    expect(memoryIdParam!.required).toBe(true);
    expect(confirmParam).toBeDefined();
    expect(confirmParam!.required).toBe(true);
  });
});