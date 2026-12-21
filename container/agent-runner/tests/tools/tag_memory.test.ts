/**
 * ============================================================
 * tag_memory 工具测试
 * ============================================================
 *
 * 职责：
 *   给长期记忆库中的指定记忆添加标签。
 *
 * 测试覆盖：
 *   1. 参数校验（空 memory_id、空 tags）
 *   2. 标签添加（新增标签、合并已有标签）
 *   3. 去重逻辑（重复标签不重复添加）
 *   4. 错误处理（记忆不存在）
 * ============================================================
 */

import * as lancedb from '@lancedb/lancedb';
import { execute, metadata } from '../../dist/builtin/tools/tag_memory/index.js';
import { LANCE_DB_PATH } from '../../dist/builtin/utils/constants.js';

const DB_PATH = LANCE_DB_PATH;

// ============================================================
// 参数校验
// ============================================================

describe('tag_memory - parameter validation', () => {
  it('should reject empty memory_id', async () => {
    const result: any = await execute({ memory_id: '', tags: ['test'] });
    expect(result.error).toContain('memory_id is required');
  });

  it('should reject empty tags', async () => {
    const result: any = await execute({ memory_id: 'test', tags: [] });
    expect(result.error).toContain('tags is required');
  });
});

// ============================================================
// 标签操作
// ============================================================

describe('tag_memory - tag operations', () => {
  const memoryId = 'tag-memory-test-' + Date.now();

  beforeAll(async () => {
    // 创建测试记忆（带初始标签）
    const db = await lancedb.connect(DB_PATH);
    const table = await db.openTable('memories');

    await table.add([{
      id: memoryId,
      text: 'memory for tag testing',
      vector: new Array(2048).fill(0.1),
      importance: 'low',
      tags: ['initial'],
      timestamp: Date.now(),
    }]);
  });

  // ============================================================
  // ⚠️ 记录一个【生产 bug】（只报告，不修）：
  //   dist/builtin/tools/tag_memory/index.js:33
  //     await table.update({ tags: newTags }, `id = '...'`);
  //   【已修】真因不是"list 列写不了"，而是调用签名是旧版的：
  //     update({ tags: [...] }, `id = '...'`)        ← 旧版位置参数 ✗ 被新版解析错
  //       → Failed to convert JavaScript value `Object [...]` into rust type `String`
  //     改成新版形状就正常（容器内用真 lancedb 实测通过）：
  //       update({ where: `id = '...'`, values: { tags: [...] } })  ✓
  // ============================================================
  it('should add new tags to memory', async () => {
    const result: any = await execute({
      memory_id: memoryId,
      tags: ['added', 'test'],
    });

    expect(result.success).toBe(true);
    expect(result.all_tags).toContain('initial');
    expect(result.all_tags).toContain('added');
    expect(result.all_tags).toContain('test');
  });

  it('should not duplicate existing tags', async () => {
    // 尝试添加已存在的标签
    const result: any = await execute({
      memory_id: memoryId,
      tags: ['initial'],
    });

    expect(result.success).toBe(true);
    expect(result.added_tags.length).toBe(0);
    // 总数不变
    expect(result.all_tags.length).toBe(3);
  });

  it('should return error for nonexistent memory', async () => {
    const result: any = await execute({
      memory_id: 'nonexistent-id-99999',
      tags: ['test'],
    });

    // 生产文案（dist/builtin/tools/tag_memory/index.js:23）现在是英文
    expect(result.error).toContain('The memory does not exist');
  });

  afterAll(async () => {
    const db = await lancedb.connect(DB_PATH);
    const table = await db.openTable('memories');
    await table.delete(`id = '${memoryId}'`);
  });
});

// ============================================================
// 元数据验证
// ============================================================

describe('tag_memory - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('tag_memory');
  });

  it('should have memory_id and tags parameters', () => {
    const idParam = metadata.parameters.find((p: any) => p.name === 'memory_id');
    const tagsParam = metadata.parameters.find((p: any) => p.name === 'tags');

    expect(idParam).toBeDefined();
    expect(idParam!.required).toBe(true);
    expect(tagsParam).toBeDefined();
    expect(tagsParam!.required).toBe(true);
  });
});