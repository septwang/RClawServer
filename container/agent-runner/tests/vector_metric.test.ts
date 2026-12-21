/**
 * ============================================================
 * 向量检索的距离度量
 * ============================================================
 *
 * 背景：
 *   LanceDB 默认度量是「平方欧氏距离」(L2²)，它把向量模长算进距离里：
 *       L2² = ‖a‖² + ‖b‖² − 2‖a‖‖b‖·cos
 *   RClaw 的 embedding 没有做归一化（实测模长约 100~115），
 *   于是距离变成两个大数相减，模长几个百分点的波动就足以
 *   把语义近似的内容排反。
 *
 *   （更直观的例子：同方向、模长 1 和 10 的两个向量，
 *     余弦距离都是 0，但 L2² 分别是 0 和 81。）
 *
 * 因此有两条约定，本文件负责守住：
 *   1. 所有检索查询显式 .distanceType('cosine')
 *   2. maintain_vector_index 建索引时用 metricType: 'cosine'（保持一致）
 * ============================================================
 */

import fs from 'fs';
import { fileURLToPath } from 'url';
import * as lancedb from '@lancedb/lancedb';

/** 带向量检索的工具（dist 产物，测试跑在编译结果上） */
const RETRIEVAL_TOOLS = [
  'search_images',
  'search_documents',
  'recall',
  'search_tools',
  'search_skills',
  'get_conversation_context',
];

// ⚠️ 路径层级：本文件在 /app/tests/vector_metric.test.ts，
//    new URL 是相对【文件所在目录】解析的 → '../dist/...' = /app/dist/...。
//    老测试写的是 '../../dist/...'，解析成 /dist/...（容器根目录）→ ENOENT。
const DIST_TOOLS = fileURLToPath(new URL('../dist/builtin/tools/', import.meta.url));
const DB_DIR = fileURLToPath(new URL('./.metric-db/', import.meta.url));

describe('vector search - distance metric', () => {
  afterAll(() => {
    fs.rmSync(DB_DIR, { recursive: true, force: true });
  });

  it('cosine 忽略模长，L2 不忽略（这就是必须指定 cosine 的原因）', async () => {
    fs.rmSync(DB_DIR, { recursive: true, force: true });
    const db = await lancedb.connect(DB_DIR);

    const D = 8;
    const mk = (head: number[]): number[] => {
      const a: number[] = new Array(D).fill(0);
      head.forEach((v, i) => (a[i] = v));
      return a;
    };

    await db.createTable('t', [
      { name: 'same_dir_mag10', v_vector: mk([10, 0]) },
      { name: 'same_dir_mag1', v_vector: mk([1, 0]) },
      { name: 'perpendicular', v_vector: mk([0, 1]) },
    ]);
    const table = await db.openTable('t');
    const q = mk([1, 0]);

    const rows = await table.search(q).distanceType('cosine').limit(10).toArray();
    const byName: Record<string, number> = Object.fromEntries(
      rows.map((r: any) => [r.name, r._distance])
    );

    // 同方向 → 余弦距离都是 0，与模长无关
    expect(byName.same_dir_mag10).toBeCloseTo(0, 5);
    expect(byName.same_dir_mag1).toBeCloseTo(0, 5);
    expect(byName.perpendicular).toBeCloseTo(1, 5);

    // 对照：默认 L2² 会被模长带偏，同方向的两个向量排位被拉开
    const l2rows = await table.search(q).limit(10).toArray();
    const l2: Record<string, number> = Object.fromEntries(
      l2rows.map((r: any) => [r.name, r._distance])
    );
    expect(l2.same_dir_mag10).toBeGreaterThan(l2.same_dir_mag1);
  });

  it('每个检索工具都显式指定了 cosine 度量', () => {
    const missing = RETRIEVAL_TOOLS.filter((tool) => {
      const src = fs.readFileSync(`${DIST_TOOLS}${tool}/index.js`, 'utf8');
      return !src.includes(".distanceType('cosine')");
    });

    expect(missing).toEqual([]);
  });

  it('建索引时使用 cosine 度量（与查询侧一致）', () => {
    const src = fs.readFileSync(`${DIST_TOOLS}maintain_vector_index/index.js`, 'utf8');

    expect(src).toContain("metricType: 'cosine'");
  });
});
