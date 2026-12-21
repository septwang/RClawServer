/**
 * ============================================================
 * ipctool IPC 工具模块测试
 * ============================================================
 * 
 * 测试 IPC 文件的原子写入功能。
 * 
 * 核心行为：
 *   1. 自动创建目标目录
 *   2. 生成唯一文件名（时间戳 + 随机数）
 *   3. 先写 .tmp 文件再 rename（原子写入）
 *   4. 最终文件不残留 .tmp 后缀
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { writeIpcFile } from '../../dist/builtin/utils/ipctool.js';

// ============================================================
// 使用临时目录进行测试
// ============================================================

const TEST_DIR = '/tmp/ipctool-test';

// ============================================================
// writeIpcFile - 原子写入 IPC 文件
// ============================================================

describe('writeIpcFile', () => {
  beforeEach(() => {
    // 确保测试目录干净
    if (fs.existsSync(TEST_DIR)) {
      fs.rmSync(TEST_DIR, { recursive: true, force: true });
    }
  });

  afterEach(() => {
    // 清理测试目录
    if (fs.existsSync(TEST_DIR)) {
      fs.rmSync(TEST_DIR, { recursive: true, force: true });
    }
  });

  // ============================================================
  // 基本功能
  // ============================================================

  it('should write JSON file to target directory', () => {
    const data = { type: 'message', text: 'Hello World' };

    const filename = writeIpcFile(TEST_DIR, data);

    // 文件名格式：timestamp-random.json
    expect(filename).toMatch(/^\d+-\w+\.json$/);

    // 文件存在且内容正确
    const filepath = path.join(TEST_DIR, filename);
    expect(fs.existsSync(filepath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(filepath, 'utf-8'))).toEqual(data);
  });

  it('should create directory if it does not exist', () => {
    const nestedDir = path.join(TEST_DIR, 'nested', 'deep');

    writeIpcFile(nestedDir, { test: true });

    expect(fs.existsSync(nestedDir)).toBe(true);
    expect(fs.readdirSync(nestedDir).length).toBeGreaterThan(0);
  });

  it('should generate unique filenames for each call', () => {
    const data = { count: 0 };

    const file1 = writeIpcFile(TEST_DIR, data);
    const file2 = writeIpcFile(TEST_DIR, data);
    const file3 = writeIpcFile(TEST_DIR, data);

    // 三个文件名互不相同
    expect(file1).not.toBe(file2);
    expect(file2).not.toBe(file3);
    expect(file1).not.toBe(file3);
  });

  // ============================================================
  // 原子写入验证
  // ============================================================

  it('should not leave .tmp files after write', () => {
    writeIpcFile(TEST_DIR, { atomic: true });

    const files = fs.readdirSync(TEST_DIR);
    const tmpFiles = files.filter((f) => f.endsWith('.tmp'));

    expect(tmpFiles.length).toBe(0);
  });

  // ============================================================
  // 内容处理
  // ============================================================

  it('should handle Unicode content', () => {
    const data = {
      type: 'message',
      text: '你好世界 🎉 émojis',
      unicode: '日本語 한국어',
    };

    const filename = writeIpcFile(TEST_DIR, data);
    const filepath = path.join(TEST_DIR, filename);

    const written = JSON.parse(fs.readFileSync(filepath, 'utf-8'));
    expect(written.text).toBe('你好世界 🎉 émojis');
    expect(written.unicode).toBe('日本語 한국어');
  });

  it('should handle empty data object', () => {
    const filename = writeIpcFile(TEST_DIR, {});
    const filepath = path.join(TEST_DIR, filename);

    expect(JSON.parse(fs.readFileSync(filepath, 'utf-8'))).toEqual({});
  });

  it('should handle complex nested data', () => {
    const data = {
      type: 'schedule_task',
      config: {
        time: '2026-01-15T09:00:00',
        repeat: true,
        params: { max: 10, tags: ['a', 'b'] },
      },
    };

    const filename = writeIpcFile(TEST_DIR, data);
    const filepath = path.join(TEST_DIR, filename);

    const written = JSON.parse(fs.readFileSync(filepath, 'utf-8'));
    expect(written.config.params.tags).toEqual(['a', 'b']);
  });
});