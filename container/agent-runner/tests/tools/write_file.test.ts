/**
 * ============================================================
 * write_file 工具测试
 * ============================================================
 *
 * 职责：
 *   把内容写进 Agent 工作区的 media 目录。
 *
 * ⚠️ 老测试有三处已经跟不上生产代码（dist/builtin/tools/write-file/index.js）：
 *   1. 落盘目录是 MEDIA_DIR = /workspace/group/media（第 13 行），
 *      老测试却按 /workspace/group 去找文件 → 文件明明写成功了但断言找不到。
 *   2. 路径穿越【不是】返回 "path traversal" 错误：第 12 行会先把开头的
 *      `../` 全部剥掉再 join(MEDIA_DIR, ...)，所以最终仍然落在工作区里，
 *      返回的是 success:true。安全性质成立，但报错行为不同 → 按真实行为断言，
 *      并且额外断言"确实没写到工作区外面"。
 *   3. 参数名/元数据没变（filename/content），保持原断言。
 * ============================================================
 */

import { execute, metadata } from '../../dist/builtin/tools/write-file/index.js';
import { MEDIA_DIR } from '../../dist/builtin/utils/constants.js';
import fs from 'fs';
import path from 'path';

// ============================================================
// 参数校验
// ============================================================

describe('write_file - parameter validation', () => {
  it('should reject empty filename', async () => {
    const result: any = await execute({ filename: '', content: 'test' });
    expect(result.error).toContain('filename is required');
  });

  it('should reject undefined content', async () => {
    const result: any = await execute({ filename: 'test.txt', content: undefined as any });
    expect(result.error).toContain('content is required');
  });

  it('should reject null content', async () => {
    const result: any = await execute({ filename: 'test.txt', content: null as any });
    expect(result.error).toContain('content is required');
  });
});

// ============================================================
// 路径安全
// ============================================================

describe('write_file - path security', () => {
  const escaped1 = '/tmp/write_file-escape-traversal.txt';
  const escaped2 = '/tmp/write_file-escape-absolute.txt';

  afterEach(() => {
    [escaped1, escaped2].forEach((p) => {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    });
    // 剥掉 ../ 之后会落到 MEDIA_DIR/tmp/ 下，一并清理
    const inside = path.join(MEDIA_DIR, 'tmp');
    if (fs.existsSync(inside)) fs.rmSync(inside, { recursive: true, force: true });
  });

  it('should neutralize ../ traversal and never write outside the workspace', async () => {
    const result: any = await execute({ filename: '../../../tmp/write_file-escape-traversal.txt', content: 'x' });

    // 生产行为：剥掉开头的 ../ → 落在 MEDIA_DIR/tmp/ 里，写入成功
    expect(result.success).toBe(true);
    expect(result.path.startsWith(MEDIA_DIR)).toBe(true);
    // 关键安全断言：工作区外面【没有】被写出来
    expect(fs.existsSync(escaped1)).toBe(false);
    expect(fs.existsSync(path.join(MEDIA_DIR, 'tmp', 'write_file-escape-traversal.txt'))).toBe(true);
  });

  it('should neutralize an absolute path and keep it inside the workspace', async () => {
    const result: any = await execute({ filename: '/tmp/write_file-escape-absolute.txt', content: 'x' });

    // path.join(MEDIA_DIR, '/tmp/...') 仍然在 MEDIA_DIR 内
    expect(result.success).toBe(true);
    expect(result.path.startsWith(MEDIA_DIR)).toBe(true);
    expect(fs.existsSync(escaped2)).toBe(false);
    expect(fs.existsSync(path.join(MEDIA_DIR, 'tmp', 'write_file-escape-absolute.txt'))).toBe(true);
  });
});

// ============================================================
// 文件写入
// ============================================================

describe('write_file - file writing', () => {
  const testFile = 'write-test.txt';
  // 生产写的是 MEDIA_DIR，不是 WORKSPACE 根目录
  const testPath = path.join(MEDIA_DIR, testFile);

  afterEach(() => {
    if (fs.existsSync(testPath)) fs.unlinkSync(testPath);
  });

  it('should write file successfully', async () => {
    const content = 'Hello from write_file test';
    const result: any = await execute({ filename: testFile, content });

    expect(result.success).toBe(true);
    expect(result.path).toBe(testPath);
    expect(fs.existsSync(testPath)).toBe(true);
    expect(fs.readFileSync(testPath, 'utf-8')).toBe(content);
  });

  it('should overwrite existing file', async () => {
    // 先写一个文件
    fs.writeFileSync(testPath, 'old content');

    const result: any = await execute({ filename: testFile, content: 'new content' });

    expect(result.success).toBe(true);
    expect(fs.readFileSync(testPath, 'utf-8')).toBe('new content');
  });

  it('should create parent directories if needed', async () => {
    const nestedFile = 'subdir/nested/write-test.txt';
    const nestedPath = path.join(MEDIA_DIR, nestedFile);

    const result: any = await execute({ filename: nestedFile, content: 'nested content' });

    expect(result.success).toBe(true);
    expect(fs.existsSync(nestedPath)).toBe(true);

    // 清理
    fs.unlinkSync(nestedPath);
    fs.rmdirSync(path.dirname(nestedPath));
    fs.rmdirSync(path.dirname(path.dirname(nestedPath)));
  });

  it('should handle empty content string', async () => {
    const result: any = await execute({ filename: testFile, content: '' });

    expect(result.success).toBe(true);
    expect(result.size_chars).toBe(0);
    expect(fs.readFileSync(testPath, 'utf-8')).toBe('');
  });
});

// ============================================================
// 内容处理
// ============================================================

describe('write_file - content handling', () => {
  const testPath = path.join(MEDIA_DIR, 'unicode-test.txt');

  afterEach(() => {
    if (fs.existsSync(testPath)) fs.unlinkSync(testPath);
  });

  it('should handle Unicode content', async () => {
    const content = '你好世界 🎉 日本語 한국어 émojis';
    const result: any = await execute({ filename: 'unicode-test.txt', content });

    expect(result.success).toBe(true);
    expect(result.size_chars).toBe(content.length);
    expect(fs.readFileSync(testPath, 'utf-8')).toBe(content);
  });

  it('should handle multi-line content', async () => {
    const content = 'line 1\nline 2\nline 3\n';
    const result: any = await execute({ filename: 'unicode-test.txt', content });

    expect(result.success).toBe(true);
    expect(fs.readFileSync(testPath, 'utf-8')).toBe(content);
  });

  it('should return correct file size in result', async () => {
    const content = 'Hello World';
    const result: any = await execute({ filename: 'unicode-test.txt', content });

    expect(result.size_bytes).toBeGreaterThan(0);
    expect(result.size_chars).toBe(content.length);
  });
});

// ============================================================
// 元数据验证
// ============================================================

describe('write_file - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('write_file');
  });

  it('should have 2 parameters', () => {
    expect(metadata.parameters.length).toBe(2);
    expect(metadata.parameters[0].name).toBe('filename');
    expect(metadata.parameters[1].name).toBe('content');
  });

  it('should require both parameters', () => {
    expect(metadata.parameters[0].required).toBe(true);
    expect(metadata.parameters[1].required).toBe(true);
  });
});
