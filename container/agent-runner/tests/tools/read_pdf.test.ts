/**
 * ============================================================
 * read_pdf 工具测试
 * ============================================================
 *
 * ⚠️ 老测试跟现在的生产代码（dist/builtin/tools/read_pdf/index.js）不一致的地方：
 *   1. 参数名从 `path` 变成了 `filename`（第 74 行），
 *      而且按【相对 MEDIA_DIR】解释（第 81 行 path.join(MEDIA_DIR, filename)）。
 *   2. 错误不再 throw，而是 `return { error: '...' }`（第 76-89 行）：
 *        'filename is required and cannot be empty'
 *        'Invalid filename: path traversal not allowed'
 *        `File not found: ${filename}`
 *        `Unsupported file format: ${ext}, only .pdf files are supported`
 *   3. metadata 变成 3 个参数：filename(必填) / semantic_deep / mask
 *      —— 生产【已经删掉了 pages 参数】。
 *   4. 老测试里那一大段 `parsePages()` 是从源码【复制】出来的本地函数，
 *      而生产已经没有这个函数了 —— 那些用例其实在测一个不存在的实现
 *      （而且复制体和实现都会漂移），所以这里删掉，换成对真实工具行为的用例。
 *
 * 覆盖不到的：真正解析 PDF 正文 / mask 脱敏需要【真实 PDF 文件 + opendataloader 抽取】，
 * 容器里没有 PDF 夹具，这里只覆盖参数与文件校验（见最终报告的"需要额外夹具"一节）。
 * ============================================================
 */

import fs from 'fs-extra';
import path from 'path';
import { execute, metadata } from '../../dist/builtin/tools/read_pdf/index.js';
import { WORKSPACE } from '../helpers/setup';

const MEDIA_DIR = path.join(WORKSPACE, 'media');

// ============================================================
// 参数校验
// ============================================================

describe('read_pdf - parameter validation', () => {
  it('should return error for empty filename', async () => {
    const result: any = await execute({ filename: '' });
    expect(result.error).toContain('filename is required');
  });

  it('should return error for whitespace filename', async () => {
    const result: any = await execute({ filename: '   ' });
    expect(result.error).toContain('filename is required');
  });
});

// ============================================================
// 文件校验
// ============================================================

describe('read_pdf - file validation', () => {
  it('should reject filenames containing ..', async () => {
    const result: any = await execute({ filename: '../etc/passwd' });
    expect(result.error).toContain('path traversal not allowed');
  });

  it('should reject filenames containing slashes', async () => {
    const result: any = await execute({ filename: 'subdir/doc.pdf' });
    expect(result.error).toContain('path traversal not allowed');
  });

  it('should return error for nonexistent file', async () => {
    const result: any = await execute({ filename: 'nonexistent-pdf-xyz.pdf' });
    expect(result.error).toContain('File not found');
  });

  it('should return error for non-PDF file', async () => {
    // 文件要放在 MEDIA_DIR 下（filename 是相对 media 目录解释的）
    const txtName = 'test-not-pdf.txt';
    fs.ensureDirSync(MEDIA_DIR);
    fs.writeFileSync(path.join(MEDIA_DIR, txtName), 'this is not a pdf');
    try {
      const result: any = await execute({ filename: txtName });
      expect(result.error).toContain('Unsupported file format');
    } finally {
      fs.removeSync(path.join(MEDIA_DIR, txtName));
    }
  });
});

// ============================================================
// 元数据验证
// ============================================================

describe('read_pdf - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('read_pdf');
  });

  it('should have filename, semantic_deep, mask parameters', () => {
    const requiredNames = metadata.parameters.map((p: any) => p.name);
    expect(requiredNames).toEqual(['filename', 'semantic_deep', 'mask']);

    const filename = metadata.parameters.find((p: any) => p.name === 'filename');
    expect(filename!.required).toBe(true);

    for (const n of ['semantic_deep', 'mask']) {
      const p = metadata.parameters.find((x: any) => x.name === n);
      expect(p).toBeDefined();
      expect(p!.required).toBe(false);
    }
  });

  it('should no longer declare a pages parameter', () => {
    // 生产已移除 pages（页码选择）功能
    expect(metadata.parameters.find((p: any) => p.name === 'pages')).toBeUndefined();
  });
});
