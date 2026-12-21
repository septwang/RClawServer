/**
 * ============================================================
 * read_image 工具测试
 * ============================================================
 *
 * ⚠️ 这个工具的行为跟老测试完全不一样了，必须按现在生产代码改
 *    （dist/builtin/tools/read_image/index.js）：
 *   1. 错误文案是英文，而且是【throw】不是返回 { error }：
 *        'path parameter cannot be empty'
 *        'Invalid file path: path traversal detected'
 *        `File not found: ${path}`
 *        `Unsupported image format: ${ext}, supported: ...`
 *   2. path 现在按【相对 MEDIA_DIR】解释（第 27-28 行：path.join(MEDIA_DIR, safePath)），
 *      所以必须传文件名，不能传绝对路径。
 *   3. 返回结构从 { base64, mimeType, size } 变成了 { text, size }
 *      —— 它现在内部调用 vision 做 OCR/描述，不再回吐 base64。
 *   4. metadata.parameters 现在有 3 个：path(必填) / semantic_deep / mask。
 *
 * vision 走的是测试替身（vitest alias → tests/helpers/mockModelService.mjs），
 * 所以这里不需要真实模型服务；需要断言具体文案时用 globalThis 覆盖返回值。
 * ============================================================
 */

import fs from 'fs-extra';
import path from 'path';
import { execute, metadata } from '../../dist/builtin/tools/read_image/index.js';
import { createImage, WORKSPACE } from '../helpers/setup';

const MEDIA_DIR = path.join(WORKSPACE, 'media');

afterEach(() => {
  delete (globalThis as any).__MOCK_VISION_RESULT__;
});

// ============================================================
// 参数校验
// ============================================================

describe('read_image - parameter validation', () => {
  it('should throw for empty path', async () => {
    await expect(execute({ path: '' })).rejects.toThrow('path parameter cannot be empty');
  });

  it('should throw for whitespace path', async () => {
    await expect(execute({ path: '   ' })).rejects.toThrow('path parameter cannot be empty');
  });
});

// ============================================================
// 文件校验
// ============================================================

describe('read_image - file validation', () => {
  it('should throw for nonexistent file', async () => {
    await expect(
      execute({ path: 'nonexistent-image-xyz.png' })
    ).rejects.toThrow('File not found');
  });

  it('should throw for unsupported format', async () => {
    // 文件必须放在 MEDIA_DIR 下（path 是相对 media 目录解释的）
    const txtPath = path.join(MEDIA_DIR, 'test-image-invalid.txt');
    fs.ensureDirSync(MEDIA_DIR);
    fs.writeFileSync(txtPath, 'not an image');
    try {
      await expect(execute({ path: 'test-image-invalid.txt' })).rejects.toThrow(
        'Unsupported image format'
      );
    } finally {
      fs.removeSync(txtPath);
    }
  });

  it('should not escape the media directory', async () => {
    // ../ 会被剥掉后 join 到 MEDIA_DIR，最终仍然落在媒体目录里 → File not found
    await expect(
      execute({ path: '../../../../etc/passwd' })
    ).rejects.toThrow('File not found');
  });
});

// ============================================================
// 图片读取（走 vision 替身）
// ============================================================

describe('read_image - image reading', () => {
  const supportedFormats = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'];

  for (const ext of supportedFormats) {
    it(`should read ${ext} file and return text`, async () => {
      const filename = `test-read${ext}`;
      createImage(filename);

      // 注意：传文件名（相对 media 目录），不是绝对路径
      const result: any = await execute({ path: filename });

      expect(typeof result.text).toBe('string');
      expect(result.text.length).toBeGreaterThan(0);
      expect(result.size).toBeGreaterThan(0);
    });
  }
});

// ============================================================
// mask 脱敏路径
// ============================================================

describe('read_image - masking', () => {
  it('should return the raw vision text when mask is not set', async () => {
    (globalThis as any).__MOCK_VISION_RESULT__ = '联系人张三 电话13812345678';
    const filename = 'test-mask-off.png';
    createImage(filename);

    const result: any = await execute({ path: filename });

    expect(result.text).toBe('联系人张三 电话13812345678');
  });

  it('should regex-redact PII when mask is true', async () => {
    (globalThis as any).__MOCK_VISION_RESULT__ = '联系人张三 电话13812345678';
    const filename = 'test-mask-on.png';
    createImage(filename);

    const result: any = await execute({ path: filename, mask: true });

    // regexRedact（constants.js）会把手机号替换成 [电话]
    expect(result.text).toBe('联系人张三 电话[电话]');
  });
});

// ============================================================
// 元数据验证
// ============================================================

describe('read_image - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('read_image');
  });

  it('should have path, semantic_deep, mask parameters', () => {
    // 生产现在有 3 个参数（index.js:81-100）
    expect(metadata.parameters.length).toBe(3);

    const p = metadata.parameters.find((x: any) => x.name === 'path');
    expect(p).toBeDefined();
    expect(p!.required).toBe(true);

    const semanticDeep = metadata.parameters.find((x: any) => x.name === 'semantic_deep');
    expect(semanticDeep).toBeDefined();
    expect(semanticDeep!.required).toBe(false);

    const mask = metadata.parameters.find((x: any) => x.name === 'mask');
    expect(mask).toBeDefined();
    expect(mask!.required).toBe(false);
  });
});
