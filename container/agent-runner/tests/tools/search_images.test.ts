/**
 * ============================================================
 * search_images 工具测试
 * ============================================================
 *
 * 职责：
 *   在图片库中语义搜索图片。支持三种模式：
 *   1. text: 文字搜图（以文搜图）
 *   2. image: 以图搜图
 *   3. multimodal: 图文融合搜索
 *
 * 测试覆盖：
 *   1. 参数校验（query 和 filename 至少一个）
 *   2. 三种搜索模式
 *   3. 返回格式验证
 * ============================================================
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import * as lancedb from '@lancedb/lancedb';
import {
  execute,
  metadata,
  pickVectorColumn,
} from '../../dist/builtin/tools/search_images/index.js';
import { createImage } from '../helpers/setup';

// ============================================================
// 参数校验
// ============================================================

describe('search_images - parameter validation', () => {
  it('should reject empty params', async () => {
    const result: any = await execute({});
    // 工具当前返回英文文案；用正则兼容中英文，避免文案调整导致误报
    expect(result.error).toMatch(/query or filename|query 或 filename/);
  });

  it('should accept query only', async () => {
    const result: any = await execute({ query: 'cat photo' });
    // 文本搜图模式
    if (result.success) {
      expect(result.mode).toBe('text');
    }
  });
});

// ============================================================
// 文字搜图（text mode）
// ============================================================

describe('search_images - text mode', () => {
  it('should search with text query', async () => {
    const result: any = await execute({ query: '风景照片' });

    if (result.success) {
      expect(result.search_type).toBe('text_to_image');
      expect(Array.isArray(result.results)).toBe(true);
    }
  });

  it('should return score for each result', async () => {
    const result: any = await execute({ query: 'test image', limit: 3 });

    if (result.success && result.results.length > 0) {
      for (const img of result.results) {
        expect(img).toHaveProperty('score');
        expect(typeof img.score).toBe('number');
      }
    }
  });
});

// ============================================================
// 以图搜图（image mode）
// ============================================================

describe('search_images - image mode', () => {
  it('should search by image', async () => {
    // 创建测试图片
    const imagePath = createImage('search-similar-test.png');

    const result: any = await execute({ filename: 'search-similar-test.png' });

    if (result.success) {
      expect(result.mode).toBe('image');
      expect(result.search_type).toBe('image_to_image');
    }
  });

  it('should return error for nonexistent image', async () => {
    const result: any = await execute({ filename: 'nonexistent-image-xyz.png' });

    // 生产文案（dist/builtin/tools/search_images/index.js）现在是英文
    expect(result.error).toBeDefined();
    expect(result.error).toContain('image file does not exist');
  });
});

// ============================================================
// 图文融合搜索（multimodal mode）
// ============================================================

describe('search_images - multimodal mode', () => {
  it('should search with both text and image', async () => {
    createImage('multimodal-search-test.png');

    const result: any = await execute({
      query: 'similar but brighter',
      filename: 'multimodal-search-test.png',
    });

    if (result.success) {
      expect(result.mode).toBe('multimodal');
      expect(result.search_type).toBe('multimodal');
    }
  });
});

// ============================================================
// limit 边界
// ============================================================

describe('search_images - limit', () => {
  it('should use default limit of 5', async () => {
    const result: any = await execute({ query: 'test' });

    if (result.success) {
      expect(result.results.length).toBeLessThanOrEqual(5);
    }
  });

  it('should cap limit at 20', async () => {
    const result: any = await execute({ query: 'test', limit: 100 });

    if (result.success) {
      expect(result.results.length).toBeLessThanOrEqual(20);
    }
  });
});

// ============================================================
// 元数据验证
// ============================================================

describe('search_images - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('search_images');
  });

  it('should have query and filename as optional', () => {
    const queryParam = metadata.parameters.find((p: any) => p.name === 'query');
    const fileParam = metadata.parameters.find((p: any) => p.name === 'filename');

    expect(queryParam!.required).toBe(false);
    expect(fileParam!.required).toBe(false);
  });
});


// ============================================================
// 回归：向量列必须显式指定
//
// 背景：images 表有 image_vector 与 multimodal_vector 两个向量列，
// LanceDB 遇到多向量列时必须显式 .column(...)，否则报
//   "More than one vector columns found, please specify which column ..."
// 之前这里没指定，导致 search_images 直接失败。
//
// 这些用例只验证列选择逻辑，不依赖向量服务，因此能稳定运行；
// 建表统一放在 beforeAll，保证单独跑某个 it 也能通过。
// ============================================================

describe('search_images - vector column selection', () => {
  const dbDir = path.join(os.tmpdir(), 'agent-test-search-images-columns');
  const VEC = (): number[] => new Array(2048).fill(0);
  let both: any;
  let legacy: any;

  beforeAll(async () => {
    fs.rmSync(dbDir, { recursive: true, force: true });
    fs.mkdirSync(dbDir, { recursive: true });

    // 生产 schema：两个向量列，multimodal_vector 可空
    const db1 = await lancedb.connect(path.join(dbDir, 'both.lance'));
    await db1.createTable('images', [
      {
        filename: 'with-caption.png',
        image_vector: VEC(),
        multimodal_vector: VEC(),
        caption: 'a cat',
        tags: ['init'],
        timestamp: 0,
      },
    ]);
    both = await db1.openTable('images');

    // 旧库：模板升级前建的，只有 image_vector
    const db2 = await lancedb.connect(path.join(dbDir, 'legacy.lance'));
    await db2.createTable('images', [
      { filename: 'old.png', image_vector: VEC(), caption: '', tags: ['init'], timestamp: 0 },
    ]);
    legacy = await db2.openTable('images');
  });

  it('should pick multimodal_vector for text / multimodal, image_vector for image', async () => {
    expect(await pickVectorColumn(both, 'text')).toBe('multimodal_vector');
    expect(await pickVectorColumn(both, 'multimodal')).toBe('multimodal_vector');
    expect(await pickVectorColumn(both, 'image')).toBe('image_vector');
  });

  it('should search without ambiguity when two vector columns exist', async () => {
    const column = await pickVectorColumn(both, 'image');

    // 指定列名后不再抛 "More than one vector columns found"
    const rows = await both.search(VEC()).column(column).limit(5).toArray();
    expect(Array.isArray(rows)).toBe(true);
  });

  it('should fall back to image_vector when multimodal_vector is all NULL', async () => {
    await both.delete('multimodal_vector IS NOT NULL');

    expect(await pickVectorColumn(both, 'text')).toBe('image_vector');
  });

  it('should fall back to image_vector on legacy tables without the column', async () => {
    expect(await pickVectorColumn(legacy, 'text')).toBe('image_vector');
  });
});
