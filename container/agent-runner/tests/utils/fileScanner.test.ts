/**
 * ============================================================
 * fileScanner 文件扫描模块测试
 * ============================================================
 *
 * ⚠️ 生产行为跟老测试差了两处（dist/builtin/utils/fileScanner.js）：
 *   1. scanDirectory 现在【只收白名单扩展名】：
 *        .pdf .docx .xlsx .pptx .png .jpg .jpeg .gif .webp .bmp
 *      外加 4 个特殊文件名：CLAUDE.md / MEMORY.md / RULES.md / SOUL.md（第 10-11 行）。
 *      老测试用的 file1.txt / file2.json / nested.txt 全部会被过滤掉 → 断言全崩。
 *      另外隐藏文件用没有扩展名的 `.hidden_file` 也测不到隐藏逻辑（会被扩展名先过滤），
 *      必须给它一个白名单扩展名。
 *   2. createSnapshot(files, rootDir) 变成【两个参数】，
 *      而且值是文件内容的 sha256（不是 mtime）—— 见第 59-72 行。
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import {
  scanDirectory,
  createSnapshot,
  compareSnapshots,
} from '../../dist/builtin/utils/fileScanner.js';

// ============================================================
// 测试目录结构
// ============================================================

const TEST_DIR = '/tmp/file-scanner-test';

/** 白名单内的扩展名（生产 fileScanner.js:10） */
const ALLOWED = ['.pdf', '.docx', '.xlsx', '.pptx', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'];

function createTestStructure(): void {
  if (fs.existsSync(TEST_DIR)) {
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  }

  fs.mkdirSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(path.join(TEST_DIR, 'subdir'), { recursive: true });
  fs.mkdirSync(path.join(TEST_DIR, '.hiddendir'), { recursive: true });

  fs.writeFileSync(path.join(TEST_DIR, 'file1.pdf'), 'content1');
  fs.writeFileSync(path.join(TEST_DIR, 'file2.png'), 'content2');
  // 隐藏文件也要用白名单扩展名，否则先被扩展名过滤，测不到 includeHidden
  fs.writeFileSync(path.join(TEST_DIR, '.hidden.pdf'), 'secret');
  fs.writeFileSync(path.join(TEST_DIR, 'subdir', 'nested.pdf'), 'nested');
  // 非白名单：应该被跳过
  fs.writeFileSync(path.join(TEST_DIR, 'ignored.txt'), 'ignored');
  fs.writeFileSync(path.join(TEST_DIR, 'ignored.json'), '{}');
  // 特殊文件名：不受扩展名限制
  fs.writeFileSync(path.join(TEST_DIR, 'MEMORY.md'), 'memory');
}

// ============================================================
// scanDirectory - 递归扫描目录
// ============================================================

describe('scanDirectory', () => {
  beforeEach(() => createTestStructure());
  afterEach(() => {
    if (fs.existsSync(TEST_DIR)) {
      fs.rmSync(TEST_DIR, { recursive: true, force: true });
    }
  });

  it('should scan allowed files recursively', () => {
    const files = scanDirectory(TEST_DIR);

    const names = files.map((f) => f.name);
    expect(names).toContain('file1.pdf');
    expect(names).toContain('file2.png');
    expect(names).toContain('nested.pdf');
    expect(names).toContain('MEMORY.md');
  });

  it('should only return whitelisted extensions and special files', () => {
    const files = scanDirectory(TEST_DIR);
    const names = files.map((f) => f.name);

    // 非白名单的扩展名一律不进结果
    expect(names).not.toContain('ignored.txt');
    expect(names).not.toContain('ignored.json');

    for (const f of files) {
      const ext = path.extname(f.name).toLowerCase();
      const isSpecial = ['CLAUDE.md', 'MEMORY.md', 'RULES.md', 'SOUL.md'].includes(f.name);
      expect(ALLOWED.includes(ext) || isSpecial, `unexpected file: ${f.name}`).toBe(true);
    }
  });

  it('should return empty array for nonexistent directory', () => {
    const files = scanDirectory('/tmp/nonexistent-dir-xyz');
    expect(files).toEqual([]);
  });

  it('should exclude hidden files by default', () => {
    const files = scanDirectory(TEST_DIR);

    const names = files.map((f) => f.name);
    expect(names).not.toContain('.hidden.pdf');
  });

  it('should include hidden files when specified', () => {
    const files = scanDirectory(TEST_DIR, { includeHidden: true });

    const names = files.map((f) => f.name);
    expect(names).toContain('.hidden.pdf');
  });

  it('should exclude specified directories', () => {
    const files = scanDirectory(TEST_DIR, { excludeDirs: ['subdir'] });

    const paths = files.map((f) => f.path);
    const hasSubdir = paths.some((p) => p.includes('subdir'));
    expect(hasSubdir).toBe(false);
  });

  it('should skip recursive when disabled', () => {
    const files = scanDirectory(TEST_DIR, { recursive: false });

    const names = files.map((f) => f.name);
    expect(names).toContain('file1.pdf');
    expect(names).not.toContain('nested.pdf');
  });

  it('should honor excludeExtensions', () => {
    const files = scanDirectory(TEST_DIR, { excludeExtensions: ['.png'] });
    const names = files.map((f) => f.name);

    expect(names).not.toContain('file2.png');
    expect(names).toContain('file1.pdf');
  });

  it('should return FileMetadata with correct properties', () => {
    const files = scanDirectory(TEST_DIR);

    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      expect(file).toHaveProperty('name');
      expect(file).toHaveProperty('path');
      expect(file).toHaveProperty('size');
      expect(file).toHaveProperty('modified');
      expect(file).toHaveProperty('created');
      expect(file.isDirectory).toBe(false);
      expect(file.size).toBeGreaterThan(0);
    }
  });

  it('should use relative path in path field', () => {
    const files = scanDirectory(TEST_DIR);
    const nested = files.find((f) => f.name === 'nested.pdf');

    expect(nested).toBeDefined();
    expect(nested!.path).toBe('subdir/nested.pdf');
  });
});

// ============================================================
// createSnapshot - 从文件列表生成快照
// ============================================================

describe('createSnapshot', () => {
  const SNAP_DIR = '/tmp/file-scanner-snapshot';

  beforeEach(() => {
    if (fs.existsSync(SNAP_DIR)) {
      fs.rmSync(SNAP_DIR, { recursive: true, force: true });
    }
    fs.mkdirSync(SNAP_DIR, { recursive: true });
  });

  afterEach(() => {
    if (fs.existsSync(SNAP_DIR)) {
      fs.rmSync(SNAP_DIR, { recursive: true, force: true });
    }
  });

  it('should map relative path to sha256 of file content', () => {
    fs.writeFileSync(path.join(SNAP_DIR, 'a.pdf'), 'aaa');
    fs.writeFileSync(path.join(SNAP_DIR, 'b.pdf'), 'bbb');

    const files = [
      { name: 'a.pdf', path: 'a.pdf', size: 3, modified: 1000, created: 500, isDirectory: false },
      { name: 'b.pdf', path: 'b.pdf', size: 3, modified: 2000, created: 1000, isDirectory: false },
    ];

    const snapshot = createSnapshot(files, SNAP_DIR);

    const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
    expect(snapshot).toEqual({
      'a.pdf': sha('aaa'),
      'b.pdf': sha('bbb'),
    });
  });

  it('should produce different hashes for different content', () => {
    fs.writeFileSync(path.join(SNAP_DIR, 'a.pdf'), 'aaa');
    const before = createSnapshot(
      [{ name: 'a.pdf', path: 'a.pdf', size: 3, modified: 1, created: 1, isDirectory: false }],
      SNAP_DIR
    );

    fs.writeFileSync(path.join(SNAP_DIR, 'a.pdf'), 'changed');
    const after = createSnapshot(
      [{ name: 'a.pdf', path: 'a.pdf', size: 7, modified: 2, created: 1, isDirectory: false }],
      SNAP_DIR
    );

    expect(before['a.pdf']).not.toBe(after['a.pdf']);
  });

  it('should skip files that cannot be read', () => {
    const snapshot = createSnapshot(
      [{ name: 'missing.pdf', path: 'missing.pdf', size: 1, modified: 1, created: 1, isDirectory: false }],
      SNAP_DIR
    );

    expect(snapshot).toEqual({});
  });

  it('should return empty object for empty array', () => {
    expect(createSnapshot([], SNAP_DIR)).toEqual({});
  });
});

// ============================================================
// compareSnapshots - 比较两个快照找出变化
// ============================================================

describe('compareSnapshots', () => {
  it('should detect added files', () => {
    const old = { 'a.txt': 1000 };
    const now = { 'a.txt': 1000, 'b.txt': 2000 };

    const changes = compareSnapshots(old, now);

    expect(changes.added).toEqual(['b.txt']);
    expect(changes.modified).toEqual([]);
    expect(changes.deleted).toEqual([]);
  });

  it('should detect modified files', () => {
    const old = { 'a.txt': 1000 };
    const now = { 'a.txt': 2000 };

    const changes = compareSnapshots(old, now);

    expect(changes.modified).toEqual(['a.txt']);
    expect(changes.added).toEqual([]);
    expect(changes.deleted).toEqual([]);
  });

  it('should detect deleted files', () => {
    const old = { 'a.txt': 1000, 'b.txt': 2000 };
    const now = { 'a.txt': 1000 };

    const changes = compareSnapshots(old, now);

    expect(changes.deleted).toEqual(['b.txt']);
    expect(changes.added).toEqual([]);
    expect(changes.modified).toEqual([]);
  });

  it('should detect all three types of changes', () => {
    const old = { 'a.txt': 1000, 'b.txt': 2000, 'c.txt': 3000 };
    const now = { 'b.txt': 2500, 'c.txt': 3000, 'd.txt': 4000 };

    const changes = compareSnapshots(old, now);

    expect(changes.added).toEqual(['d.txt']);
    expect(changes.modified).toEqual(['b.txt']);
    expect(changes.deleted).toEqual(['a.txt']);
  });

  it('should return empty when snapshots are identical', () => {
    const snapshot = { 'a.txt': 1000 };

    const changes = compareSnapshots(snapshot, snapshot);

    expect(changes.added).toEqual([]);
    expect(changes.modified).toEqual([]);
    expect(changes.deleted).toEqual([]);
  });
});
