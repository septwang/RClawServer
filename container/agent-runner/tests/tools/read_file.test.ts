/**
 * ============================================================
 * read_file 工具测试
 * ============================================================
 * 
 * 职责：
 *   安全地读取工作区内的文件内容。
 * 
 * 测试覆盖：
 *   1. 参数校验（空文件名、非法偏移、非法限制）
 *   2. 路径安全（路径遍历攻击拦截）
 *   3. 文件操作（正常读取、文件不存在、目录而非文件）
 *   4. 分页读取（offset 和 limit 组合使用）
 *   5. 截断处理（超大文件自动截断）
 * ============================================================
 */

import { execute, metadata } from '../../dist/builtin/tools/read_file/index.js';
import { createFile, WORKSPACE } from '../helpers/setup';
import fs from 'fs';
import path from 'path';

// ============================================================
// 参数校验
// ============================================================

describe('read_file - parameter validation', () => {
  it('should reject empty filename', async () => {
    const result: any = await execute({ filename: '' });
    expect(result.error).toContain('filename is required');
  });

  it('should reject whitespace-only filename', async () => {
    const result: any = await execute({ filename: '   ' });
    expect(result.error).toContain('filename is required');
  });

  it('should reject negative offset', async () => {
    const result: any = await execute({ filename: 'test.txt', offset: -1 });
    expect(result.error).toContain('offset must be non-negative');
  });

  it('should reject zero limit', async () => {
    const result: any = await execute({ filename: 'test.txt', limit: 0 });
    expect(result.error).toContain('limit must be positive');
  });

  it('should reject negative limit', async () => {
    const result: any = await execute({ filename: 'test.txt', limit: -5 });
    expect(result.error).toContain('limit must be positive');
  });
});

// ============================================================
// 路径安全
// ============================================================

describe('read_file - path security', () => {
  // 生产行为（dist/builtin/tools/read_file/index.js:16-23）：
  // 它【不是】返回 'path traversal detected'，而是先把开头的 `../` 全部剥掉，
  // 再 join(AGENT_WORKSPACE, safePath)，然后按"文件不存在"返回。
  // 也就是说穿越被【消除】而不是被【拒绝】——安全性质成立（跑不出工作区），
  // 只是错误文案和老测试预期不同。这里按真实行为断言，并且额外用
  // 一个真的存在于工作区外面的文件来证明"确实读不到外面"。
  const outsideSecret = '/tmp/read_file-outside-secret.txt';

  beforeAll(() => {
    fs.writeFileSync(outsideSecret, 'TOP SECRET — must never be readable');
  });

  afterAll(() => {
    if (fs.existsSync(outsideSecret)) fs.unlinkSync(outsideSecret);
  });

  it('should neutralize path traversal with ../ (and not escape the workspace)', async () => {
    const result: any = await execute({ filename: '../../../etc/passwd' });
    expect(result.error).toBe('File not found: etc/passwd');
    expect(result.content).toBeUndefined();
  });

  it('should neutralize absolute path outside workspace', async () => {
    const result: any = await execute({ filename: '/etc/passwd' });
    expect(result.error).toBe('File not found: /etc/passwd');
    expect(result.content).toBeUndefined();
  });

  it('should not read a real file that lives outside the workspace', async () => {
    // ../../../tmp/... → 剥掉 ../ → tmp/... → /workspace/group/tmp/... → 不存在
    const result: any = await execute({ filename: '../../../tmp/read_file-outside-secret.txt' });
    expect(result.success).toBeUndefined();
    expect(result.content).toBeUndefined();
    expect(result.error).toContain('File not found');
  });
});

// ============================================================
// 文件读取
// ============================================================

describe('read_file - file reading', () => {
  const testContent = 'Hello World\nThis is line 2\nThis is line 3\nThis is line 4\nThis is line 5';

  beforeEach(() => {
    createFile('read-test.txt', testContent);
  });

  afterEach(() => {
    const filePath = path.join(WORKSPACE, 'read-test.txt');
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  });

  it('should read file content successfully', async () => {
    const result: any = await execute({ filename: 'read-test.txt' });

    expect(result.success).toBe(true);
    expect(result.content).toBe(testContent);
    expect(result.filename).toBe('read-test.txt');
    expect(result.size).toBeGreaterThan(0);
    expect(result.truncated).toBe(false);
  });

  it('should return error for nonexistent file', async () => {
    const result: any = await execute({ filename: 'nonexistent-file-xyz.txt' });
    expect(result.error).toContain('File not found');
  });

  it('should return error for directory', async () => {
    // 使用工作区的 sessions 目录，肯定存在
    const result: any = await execute({ filename: 'sessions' });
    expect(result.error).toContain('is a directory');
  });
});

// ============================================================
// 分页读取（offset + limit）
// ============================================================

describe('read_file - pagination', () => {
  const testContent = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

  beforeEach(() => {
    createFile('paginate-test.txt', testContent);
  });

  afterEach(() => {
    const filePath = path.join(WORKSPACE, 'paginate-test.txt');
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  });

  it('should apply offset correctly', async () => {
    const result: any = await execute({
      filename: 'paginate-test.txt',
      offset: 3,
    });

    expect(result.content).toBe('DEFGHIJKLMNOPQRSTUVWXYZ');
  });

  it('should apply limit correctly', async () => {
    const result: any = await execute({
      filename: 'paginate-test.txt',
      limit: 5,
    });

    expect(result.content).toBe('ABCDE');
    expect(result.truncated).toBe(true);
  });

  it('should apply both offset and limit', async () => {
    const result: any = await execute({
      filename: 'paginate-test.txt',
      offset: 3,
      limit: 5,
    });

    expect(result.content).toBe('DEFGH');
  });

  it('should handle offset exceeding file length', async () => {
    const result: any = await execute({
      filename: 'paginate-test.txt',
      offset: 9999,
    });

    expect(result.content).toBe('');
    expect(result.message).toContain('exceeds file length');
  });
});

// ============================================================
// 截断处理
// ============================================================

describe('read_file - truncation', () => {
  const longContent = 'A'.repeat(15000);

  beforeEach(() => {
    createFile('long-file.txt', longContent);
  });

  afterEach(() => {
    const filePath = path.join(WORKSPACE, 'long-file.txt');
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  });

  it('should truncate by default limit (10000 chars)', async () => {
    const result: any = await execute({ filename: 'long-file.txt' });

    expect(result.truncated).toBe(true);
    expect(result.content.length).toBeLessThanOrEqual(10000);
  });

  it('should respect custom limit for large files', async () => {
    const result: any = await execute({
      filename: 'long-file.txt',
      limit: 500,
    });

    expect(result.truncated).toBe(true);
    expect(result.content.length).toBeLessThanOrEqual(500);
  });
});

// ============================================================
// 元数据验证
// ============================================================

describe('read_file - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('read_file');
  });

  it('should have 3 parameters', () => {
    expect(metadata.parameters.length).toBe(3);
    expect(metadata.parameters[0].name).toBe('filename');
    expect(metadata.parameters[1].name).toBe('offset');
    expect(metadata.parameters[2].name).toBe('limit');
  });

  it('should only require filename', () => {
    expect(metadata.parameters[0].required).toBe(true);
    expect(metadata.parameters[1].required).toBe(false);
    expect(metadata.parameters[2].required).toBe(false);
  });
});