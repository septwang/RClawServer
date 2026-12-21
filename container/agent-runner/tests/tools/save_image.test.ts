vi.mock('../../dist/builtin/utils/modelService', () => ({ embed: vi.fn().mockResolvedValue(new Array(2048).fill(0.1)), vision: vi.fn().mockResolvedValue('OCR text') }));
/**
 * ============================================================
 * save_image 工具测试
 * ============================================================
 *
 * 职责：
 *   将图片存入图片库并生成向量。
 *
 * 双向量设计：
 *   - image_vector: 纯图片向量，用于以图搜图
 *   - multimodal_vector: 图文融合向量，用于以文搜图
 *
 * 测试覆盖：
 *   1. 参数校验（空 filename、路径遍历）
 *   2. 图片存储（存入 images 表）
 *   3. 纯图片向量生成
 *   4. 图文融合向量生成（有 caption 时）
 *   5. 标签存储
 * ============================================================
 */

import * as lancedb from '@lancedb/lancedb';
import { execute, metadata } from '../../dist/builtin/tools/save_image/index.js';
import { createImage, toPlainArray } from '../helpers/setup';
import { LANCE_DB_PATH } from '../../dist/builtin/utils/constants.js';

const DB_PATH = LANCE_DB_PATH;

// ============================================================
// 参数校验
// ============================================================

describe('save_image - parameter validation', () => {
  it('should reject empty filename', async () => {
    const result: any = await execute({ filename: '' });
    expect(result.error).toContain('filename is required');
  });

  it('should prevent path traversal', async () => {
    const result: any = await execute({ filename: '../etc/passwd' });
    expect(result.error).toContain('path traversal');
  });

  it('should reject filenames with slashes', async () => {
    const result: any = await execute({ filename: 'subdir/file.png' });
    expect(result.error).toContain('path traversal');
  });
});

// ============================================================
// 图片存储
// ============================================================

describe('save_image - storage', () => {
  const imageFilename = 'save-test-' + Date.now() + '.png';

  beforeAll(() => {
    createImage(imageFilename);
  });

  it('should save image successfully', async () => {
    const result: any = await execute({ filename: imageFilename });

    expect(result.success).toBe(true);
    expect(result.filename).toBe(imageFilename);
  });

  it('should generate image_vector', async () => {
    // 保存后查询数据库验证向量存在
    const db = await lancedb.connect(DB_PATH);
    const table = await db.openTable('images');
    const rows = await table.query()
      .where(`filename = '${imageFilename}'`)
      .limit(1)
      .toArray();

    if (rows.length > 0) {
      const record = rows[0] as any;
      expect(record.image_vector).toBeDefined();
      // ⚠️ LanceDB 读回来的向量列是它自己的 Vector 包装对象（不是 JS 数组，
      //    也不支持下标访问），必须用 toArray()/get() 读。
      //    老测试断言 Array.isArray(...) 必然 false；`v[0]` 也永远是 undefined。
      const vec = toPlainArray(record.image_vector);
      expect(vec.length).toBeGreaterThan(0);
      expect(typeof vec[0]).toBe('number');
    }
  });

  afterAll(async () => {
    const db = await lancedb.connect(DB_PATH);
    const table = await db.openTable('images');
    try {
      await table.delete(`filename = '${imageFilename}'`);
    } catch {}
  });
});

// ============================================================
// 图文融合向量
// ============================================================

describe('save_image - multimodal', () => {
  const imageFilename = 'multimodal-test-' + Date.now() + '.png';
  const noCaptionFilename = 'multimodal-nocaption-' + Date.now() + '.png';

  beforeAll(() => {
    createImage(imageFilename);
    createImage(noCaptionFilename);
  });

  it('should generate multimodal_vector when caption provided', async () => {
    const result: any = await execute({
      filename: imageFilename,
      caption: 'A beautiful sunset over the ocean',
      tags: ['nature', 'sunset'],
    });

    expect(result.success).toBe(true);
    expect(result.has_caption).toBe(true);
    expect(result.has_multimodal_vector).toBe(true);
  });

  it('should not generate multimodal_vector without caption', async () => {
    // 用一个新的文件名：见下面 it.fails 里记录的"同一个 filename 二次写入"生产 bug
    const result: any = await execute({ filename: noCaptionFilename });

    expect(result.success).toBe(true);
    expect(result.has_multimodal_vector).toBe(false);
  });

  // ============================================================
  // 【已修】同一 filename 的第二次保存
  //   原来：existing[0].image_vector.slice(0, 10).join(',')
  //     → 从库读回的是 FloatVector 包装对象，.slice() 之后依然没有 .join() ✗
  //     → TypeError → 同名图片二次保存必失败
  //   现在：existing[0].image_vector.toArray().slice(0, 10).join(',')  ✓
  // ============================================================
  it('should allow re-saving the same filename（同名二次保存）', async () => {
    await execute({ filename: imageFilename, caption: 'first save' });
    const second: any = await execute({ filename: imageFilename, caption: 'second save' });
    expect(second.success).toBe(true);
  });

  afterAll(async () => {
    const db = await lancedb.connect(DB_PATH);
    const table = await db.openTable('images');
    for (const fn of [imageFilename, noCaptionFilename]) {
      try {
        await table.delete(`filename = '${fn}'`);
      } catch {}
    }
  });
});

// ============================================================
// 元数据验证
// ============================================================

describe('save_image - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('save_image');
  });

  it('should have filename as required', () => {
    const param = metadata.parameters.find((p: any) => p.name === 'filename');
    expect(param).toBeDefined();
    expect(param!.required).toBe(true);
  });

  it('should have caption as optional', () => {
    const param = metadata.parameters.find((p: any) => p.name === 'caption');
    expect(param).toBeDefined();
    expect(param!.required).toBe(false);
  });
});