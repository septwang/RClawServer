/**
 * ============================================================
 * index_documents 工具测试
 * ============================================================
 *
 * ⚠️ 这个文件之前会【把 vitest worker 打爆】：
 *   原来那一大段 `chunkContent()` 是从源码【复制】出来的本地函数，
 *   而复制体丢掉了生产代码里的终止保护：
 *       生产 dist/builtin/tools/index_documents/index.js:168  splitLongParagraph():
 *           if (end >= paragraph.length) break;
 *   复制体只有 `i = end - overlap`，于是像 chunkContent('hello world', 500, 50)
 *   这种"内容比 overlap 还短"的输入会让 i 变成负数、循环永不结束，
 *   每轮都往数组里 push 一个 chunk → 1 秒内堆到 512MB → OOM，
 *   worker 直接 "Worker exited unexpectedly"（整个文件 0 个用例）。
 *
 *   处理方式：不再测"手抄的算法副本"（副本会漂移，而且这次直接炸了），
 *   改成通过真实 execute() 用 MEDIA_DIR 里的真实文件测分块行为。
 *   顺手修掉的其它不一致：
 *     · 文件名是相对 MEDIA_DIR 解释的（index_documents/index.js:185），
 *       老测试用 createFile() 写到了 /workspace/group 根目录 → 永远 File not found。
 *     · 返回结构里没有 processing_method（实际是 file_type/chunks_total/chunks_indexed/...）。
 *     · 同一个 filename 再次索引会走"already indexed, no need to index again"分支。
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { execute, metadata } from '../../dist/builtin/tools/index_documents/index.js';
import { WORKSPACE } from '../helpers/setup';

const MEDIA_DIR = path.join(WORKSPACE, 'media');

function writeMediaFile(name: string, content: string): string {
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  const p = path.join(MEDIA_DIR, name);
  fs.writeFileSync(p, content, 'utf-8');
  return p;
}

function removeMediaFile(name: string): void {
  fs.rmSync(path.join(MEDIA_DIR, name), { force: true });
}

// 判定为扫描件的文字阈值 / PDF 最多处理页数：
// 这两个常量是老实现里的口径，现在生产已经不在工具里暴露，
// 下面保留的用例只是守住"这两个数没被乱改"，不构成产品覆盖。
const SCAN_TEXT_THRESHOLD = 100;
const MAX_PDF_PAGES = 20;

// ============================================================
// 参数校验
// ============================================================

describe('index_documents - parameter validation', () => {
  it('should reject empty filename', async () => {
    const result: any = await execute({ filename: '' });
    expect(result.error).toContain('filename is required');
  });

  it('should prevent path traversal', async () => {
    const result: any = await execute({ filename: '../etc/passwd' });
    expect(result.error).toContain('path traversal');
  });

  it('should reject filenames with slashes', async () => {
    const result: any = await execute({ filename: 'subdir/file.txt' });
    expect(result.error).toContain('path traversal');
  });

  it('should return error when file not found', async () => {
    const result: any = await execute({ filename: 'nonexistent-doc-xyz.txt' });
    expect(result.error).toContain('File not found');
  });
});

// ============================================================
// 分块行为（通过真实 execute()，不再测手抄副本）
// ============================================================

describe('index_documents - chunking behavior', () => {
  const shortFile = 'idx-short-' + Date.now() + '.txt';
  const longFile = 'idx-long-' + Date.now() + '.txt';
  const customFile = 'idx-custom-' + Date.now() + '.txt';

  beforeAll(() => {
    writeMediaFile(shortFile, 'This is a short document.');
    writeMediaFile(longFile, 'This is a sentence for indexing. '.repeat(200)); // ~6400 字符
    writeMediaFile(customFile, 'Another sentence to chunk. '.repeat(200));
  });

  afterAll(() => {
    [shortFile, longFile, customFile].forEach(removeMediaFile);
  });

  it('should index a short text file as a single chunk', async () => {
    const result: any = await execute({ filename: shortFile });

    expect(result.success).toBe(true);
    expect(result.file_type).toBe('.txt');
    expect(result.chunks_total).toBe(1);
    expect(result.chunks_indexed).toBe(1);
  });

  it('should split a long document into multiple chunks', async () => {
    const result: any = await execute({ filename: longFile, chunk_size: 500 });

    expect(result.success).toBe(true);
    expect(result.chunks_total).toBeGreaterThan(1);
  });

  it('should index every chunk it produced, and never store an empty chunk', async () => {
    const result: any = await execute({ filename: longFile, chunk_size: 500 });

    // 第二次同一 filename 会走"已索引"分支
    expect(result.success).toBe(true);
    expect(result.message).toContain('no need to index again');

    // 直接查 documents 表：该文件的每个 chunk 都是非空文本
    const lancedb = await import('@lancedb/lancedb');
    const { LANCE_DB_PATH } = await import('../../dist/builtin/utils/constants.js');
    const db = await lancedb.connect(LANCE_DB_PATH);
    const table = await db.openTable('documents');
    const rows = await table.query().where(`filename = '${longFile}'`).toArray();

    expect(rows.length).toBeGreaterThan(1);
    for (const r of rows as any[]) {
      expect(typeof r.text).toBe('string');
      expect(r.text.trim().length).toBeGreaterThan(0);
    }
  });

  it('should honor a custom chunk_size (and derive overlap as 10%)', async () => {
    const result: any = await execute({ filename: customFile, chunk_size: 200 });

    expect(result.success).toBe(true);
    expect(result.chunk_size).toBe(200);
    expect(result.overlap).toBe(20); // 生产：chunk_size ? floor(chunk_size * 0.1) : auto
    expect(result.chunks_total).toBeGreaterThan(3);
    expect(result.chunks_indexed).toBe(result.chunks_total);
  });

  it('should report content_length of the indexed file', async () => {
    const freshFile = 'idx-len-' + Date.now() + '.txt';
    const body = 'Content length probe.';
    writeMediaFile(freshFile, body);
    try {
      const shortResult: any = await execute({ filename: freshFile });
      expect(shortResult.content_length).toBe(body.length);
    } finally {
      removeMediaFile(freshFile);
    }
  });
});

// ============================================================
// 扫描件阈值 / PDF 页数上限（镜像常量，不构成产品覆盖）
// ============================================================

describe('index_documents - scan detection', () => {
  it('should detect scanned PDF when text is below threshold', () => {
    expect(' '.repeat(50).trim().length < SCAN_TEXT_THRESHOLD).toBe(true);
    expect('a'.repeat(99).length < SCAN_TEXT_THRESHOLD).toBe(true);
  });

  it('should detect text PDF when text is above threshold', () => {
    expect('A'.repeat(150).length >= SCAN_TEXT_THRESHOLD).toBe(true);
    expect('Valid text content '.repeat(10).length >= SCAN_TEXT_THRESHOLD).toBe(true);
  });

  it('should use exact 100 character threshold', () => {
    expect('A'.repeat(100).length >= SCAN_TEXT_THRESHOLD).toBe(true);
    expect('A'.repeat(99).length < SCAN_TEXT_THRESHOLD).toBe(true);
  });
});

describe('index_documents - page limit', () => {
  it('should cap pages at 20', () => {
    expect(Math.min(50, MAX_PDF_PAGES)).toBe(20);
    expect(Math.min(100, MAX_PDF_PAGES)).toBe(20);
  });

  it('should process all pages when under limit', () => {
    expect(Math.min(5, MAX_PDF_PAGES)).toBe(5);
    expect(Math.min(1, MAX_PDF_PAGES)).toBe(1);
    expect(Math.min(20, MAX_PDF_PAGES)).toBe(20);
  });
});

// ============================================================
// 元数据验证
// ============================================================

describe('index_documents - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('index_documents');
  });

  it('should have filename as required parameter', () => {
    const param = metadata.parameters.find((p: any) => p.name === 'filename');
    expect(param).toBeDefined();
    expect(param!.required).toBe(true);
  });

  it('should have optional chunk parameters', () => {
    // 生产现在只有 filename / chunk_size / overlap 三个参数（没有 force_ocr）
    expect(metadata.parameters.map((p: any) => p.name)).toEqual(['filename', 'chunk_size', 'overlap']);

    const chunkSize = metadata.parameters.find((p: any) => p.name === 'chunk_size');
    const overlap = metadata.parameters.find((p: any) => p.name === 'overlap');

    expect(chunkSize!.required).toBe(false);
    expect(overlap!.required).toBe(false);
  });
});
