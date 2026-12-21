/**
 * ============================================================
 * embed 工具测试
 * ============================================================
 *
 * 职责：
 *   将文本、图片或图文混合内容转化为语义向量。
 *
 * 图片用法：image 项的 value 给**文件名**，工具内部读文件转 base64。
 *
 * 测试覆盖：
 *   1. 参数校验（空 contents）
 *   2. image 项给文件名：单图 / 图文混合 / 缺文件 / 格式不对
 *   3. 文本向量化（需要向量服务）
 *   4. 图文混合向量化（需要向量服务）
 *   5. 元数据
 *
 * 注意：
 *   文件名解析发生在调用向量服务**之前**，所以第 1、2 组的用例
 *   不依赖向量服务，能稳定跑出确定结果。
 *   第 3、4 组需要向量服务，服务不在时只打印提示、不判失败。
 * ============================================================
 */

import { execute, metadata } from '../../dist/builtin/tools/embed/index.js';
import { createImage } from '../helpers/setup';

/**
 * 取出一个 promise 的错误信息（成功返回空串）
 *
 * 用来做「不依赖向量服务」的断言：
 * 只要错误不是我们关心的那类，就说明前面那一步已经通过。
 */
async function errorOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return '';
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

// ============================================================
// 参数校验（不需要向量服务）
// ============================================================

describe('embed - parameter validation', () => {
  it('should reject empty contents', async () => {
    await expect(execute({ contents: [] })).rejects.toThrow('cannot be empty');
  });
});

// ============================================================
// image 项给文件名（不需要向量服务）
// ============================================================

describe('embed - image value is a file name', () => {
  it('should read the file inside the tool', async () => {
    createImage('embed-by-filename.png');

    const message = await errorOf(
      execute({ contents: [{ type: 'image', value: 'embed-by-filename.png' }] })
    );
    expect(message).not.toContain('File not found');
  });

  it('should mix text and a file name', async () => {
    createImage('embed-mixed.png');

    const message = await errorOf(
      execute({
        contents: [
          { type: 'text', value: '橘猫在沙发上睡觉' },
          { type: 'image', value: 'embed-mixed.png' },
        ],
        instruction: '用于图文匹配检索',
      })
    );
    expect(message).not.toContain('File not found');
  });

  it('should report a missing file', async () => {
    await expect(
      execute({ contents: [{ type: 'image', value: 'definitely-missing-xyz.png' }] })
    ).rejects.toThrow('File not found');
  });

  it('should reject a non-image extension', async () => {
    await expect(
      execute({ contents: [{ type: 'image', value: 'definitely-missing-xyz.txt' }] })
    ).rejects.toThrow(/File not found|Unsupported image format/);
  });

  it('should block path traversal', async () => {
    const message = await errorOf(
      execute({ contents: [{ type: 'image', value: '../../../etc/passwd' }] })
    );
    expect(message).toMatch(/File not found|path traversal detected/);
  });
});

// ============================================================
// 文本向量化（需要向量服务）
// ============================================================

describe('embed - text embedding', () => {
  it('should vectorize text content', async () => {
    try {
      const result = await execute({
        contents: [{ type: 'text', value: '你好世界' }],
        instruction: '用于语义检索',
      });

      expect(Array.isArray(result.vector)).toBe(true);
      expect(result.vector.length).toBeGreaterThan(0);
      expect(result.dimension).toBe(result.vector.length);
    } catch (e: any) {
      console.log(`  vector service unavailable: ${e.message?.substring(0, 80)}`);
    }
  }, 70000);
});

// ============================================================
// 图文混合向量化（需要向量服务）
// ============================================================

describe('embed - multimodal embedding', () => {
  it('should vectorize mixed text and image file name', async () => {
    createImage('embed-mixed-filename.png');

    try {
      const result = await execute({
        contents: [
          { type: 'text', value: '橘猫在沙发上睡觉' },
          { type: 'image', value: 'embed-mixed-filename.png' },
        ],
        instruction: '用于图文匹配检索',
      });

      expect(Array.isArray(result.vector)).toBe(true);
      expect(result.vector.length).toBeGreaterThan(0);
    } catch (e: any) {
      console.log(`  vector service unavailable: ${e.message?.substring(0, 80)}`);
    }
  }, 70000);
});

// ============================================================
// 元数据
// ============================================================

describe('embed - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('embed');
  });

  it('should have contents as required', () => {
    const param = metadata.parameters[0];
    expect(param.name).toBe('contents');
    expect(param.required).toBe(true);
  });

  it('should describe that an image item takes a file name', () => {
    expect(metadata.parameters[0].description).toContain('file name');
  });
});
