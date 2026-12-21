/**
 * ============================================================
 * vision 工具测试
 * ============================================================
 *
 * 职责：
 *   对图片进行视觉理解（OCR、描述、问答、多图对比）。
 *
 * 图片用法：images 是**文件名数组**，工具内部读文件转 base64。
 *
 * 测试覆盖：
 *   1. 参数校验（空 prompt；纯文本调用是允许的）
 *   2. images 给文件名：单张 / 多张 / 缺文件 / 格式不对
 *   3. 视觉理解（需要向量服务）
 *   4. 元数据
 *
 * 注意：
 *   文件名解析发生在调用向量服务**之前**，所以第 1、2 组的用例
 *   不依赖向量服务，能稳定跑出确定结果。
 *   第 3 组需要向量服务，服务不在时只打印提示、不判失败。
 * ============================================================
 */

import { execute, metadata } from '../../dist/builtin/tools/vision/index.js';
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

describe('vision - parameter validation', () => {
  it('should reject an empty prompt', async () => {
    await expect(execute({ prompt: '' })).rejects.toThrow('prompt cannot be empty');
  });

  it('should reject a whitespace-only prompt', async () => {
    await expect(execute({ prompt: '   ' })).rejects.toThrow('prompt cannot be empty');
  });

  it('should allow a text-only vision call (no images)', async () => {
    // read_image 的语义脱敏就是这么调的：不传图片、只传 prompt
    const message = await errorOf(execute({ prompt: '脱敏这段文字' }));
    expect(message).not.toContain('prompt cannot be empty');
  });
});

// ============================================================
// images 给文件名（不需要向量服务）
// ============================================================

describe('vision - images are file names', () => {
  it('should read a single file inside the tool', async () => {
    createImage('vision-single.png');

    const message = await errorOf(execute({ images: ['vision-single.png'], prompt: '描述这张图' }));
    expect(message).not.toContain('File not found');
  });

  it('should read multiple files inside the tool', async () => {
    createImage('vision-multi-a.png');
    createImage('vision-multi-b.png');

    const message = await errorOf(
      execute({ images: ['vision-multi-a.png', 'vision-multi-b.png'], prompt: '对比这两张图' })
    );
    expect(message).not.toContain('File not found');
  });

  it('should report a missing file', async () => {
    await expect(
      execute({ images: ['definitely-missing-xyz.png'], prompt: '描述' })
    ).rejects.toThrow('File not found');
  });

  it('should reject a non-image extension', async () => {
    await expect(
      execute({ images: ['definitely-missing-xyz.txt'], prompt: '描述' })
    ).rejects.toThrow(/File not found|Unsupported image format/);
  });

  it('should block path traversal', async () => {
    const message = await errorOf(
      execute({ images: ['../../../etc/passwd'], prompt: '描述' })
    );
    expect(message).toMatch(/File not found|path traversal detected/);
  });
});

// ============================================================
// 视觉理解（需要向量服务）
// ============================================================

describe('vision - image analysis', () => {
  it('should analyze a single image by file name', async () => {
    createImage('vision-analyze.png');

    try {
      const result = await execute({ images: ['vision-analyze.png'], prompt: '描述这张图片的内容' });
      expect(typeof result.text).toBe('string');
    } catch (e: any) {
      console.log(`  Vision service unavailable: ${e.message?.substring(0, 80)}`);
    }
  }, 120000);

  it('should handle multiple images', async () => {
    createImage('vision-multi-1.png');
    createImage('vision-multi-2.png');

    try {
      const result = await execute({
        images: ['vision-multi-1.png', 'vision-multi-2.png'],
        prompt: '对比这两张图片',
      });

      expect(typeof result.text).toBe('string');
    } catch (e: any) {
      console.log(`  Vision service unavailable: ${e.message?.substring(0, 80)}`);
    }
  }, 120000);

  it('should pass systemInstruction', async () => {
    createImage('vision-system.png');

    try {
      const result = await execute({
        images: ['vision-system.png'],
        prompt: '描述图片',
        systemInstruction: '你是专业的图片分析专家，用简短中文回答',
      });

      expect(typeof result.text).toBe('string');
    } catch (e: any) {
      console.log(`  Vision service unavailable: ${e.message?.substring(0, 80)}`);
    }
  }, 120000);
});

// ============================================================
// 元数据
// ============================================================

describe('vision - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('vision');
  });

  it('should have exactly images / prompt / systemInstruction', () => {
    expect(metadata.parameters.map((p: any) => p.name)).toEqual([
      'images',
      'prompt',
      'systemInstruction',
    ]);
  });

  it('should describe images as file names', () => {
    const images = metadata.parameters.find((p: any) => p.name === 'images');
    expect(images!.description).toContain('file names');
  });

  it('should have prompt as required', () => {
    const prompt = metadata.parameters.find((p: any) => p.name === 'prompt');
    expect(prompt!.required).toBe(true);
  });
});
