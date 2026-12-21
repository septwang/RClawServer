import fs from 'fs';
import path from 'path';
import * as lancedb from '@lancedb/lancedb';

const DB_PATH = '/workspace/group/memory.lance';
const WORKSPACE = '/workspace/group';
const IPC_DIR = '/workspace/ipc';
const MEDIA_DIR = path.join(WORKSPACE, 'media');

const TABLE_SCHEMAS: Record<string, any[]> = {
  // ⚠️ conversations 必须带 id 列：生产 dist/builtin/utils/conversation.js:18 会写
  //    id: crypto.randomUUID()。夹具少一列 → 写入报 "Found field not in schema: id"。
  conversations: [{ id: '', sessionId: '', role: '', content: '', vector: new Array(2048).fill(0), timestamp: 0 }],
  memories: [{ id: '', text: '', vector: new Array(2048).fill(0), importance: 'low', tags: ['init'], timestamp: 0 }],
  tools: [{ name: '', description: '', usage: '', parameters: '', scenarios: '', notes: '', example: '', tags: ['init'], vector: new Array(2048).fill(0) }],
  documents: [{ filename: '', text: '', vector: new Array(2048).fill(0), chunkIndex: 0, timestamp: 0 }],
  // images 表在生产 schema 里有 image_vector + multimodal_vector 两个向量列。
  // 夹具必须一致，否则这里只有一列，search() 会自动选中，
  // 于是「多向量列必须显式 .column()」这类 bug 在测试里永远暴露不出来。
  images: [{ filename: '', image_vector: new Array(2048).fill(0), multimodal_vector: new Array(2048).fill(0), caption: '', tags: ['init'], timestamp: 0 }],
  summaries: [{ filename: '', text: '', vector: new Array(2048).fill(0), timestamp: 0 }],
  skills: [{ name: '', description: '', content: '', vector: new Array(2048).fill(0), created_at: 0, updated_at: 0 }],
};

// ============================================================
// 夹具必须建【生产代码真实使用的】目录，不能只建大概齐的。
// 之前这里建的是 /workspace/ipc/vector/**（旧路径），
// 而 dist/builtin/utils/constants.js 现在用的是 embedding/** 与 vision/**，
// 于是 modelService.test.ts 的目录断言失败、IPC 相关测试全部超时。
// 这里一律按 constants.js 的常量名对齐（legacy vector/** 保留，兼容老测试）。
// ============================================================
const DIRS = [
  WORKSPACE,
  MEDIA_DIR,
  path.join(WORKSPACE, 'sessions'),
  path.join(WORKSPACE, 'audit'),
  path.join(WORKSPACE, 'logs'),
  path.join(WORKSPACE, 'plugins', 'tools'),
  path.join(WORKSPACE, 'plugins', 'models'),
  path.join(WORKSPACE, 'plugins', 'skills'),
  IPC_DIR,
  path.join(IPC_DIR, 'input'),
  path.join(IPC_DIR, 'messages'),
  path.join(IPC_DIR, 'tasks'),
  path.join(IPC_DIR, 'embedding', 'requests'),
  path.join(IPC_DIR, 'embedding', 'responses'),
  path.join(IPC_DIR, 'vision', 'requests'),
  path.join(IPC_DIR, 'vision', 'responses'),
  path.join(IPC_DIR, 'ask_user', 'requests'),
  path.join(IPC_DIR, 'ask_user', 'responses'),
  path.join(IPC_DIR, 'browser', 'requests'),
  path.join(IPC_DIR, 'browser', 'responses'),
  path.join(IPC_DIR, 'vector', 'requests'),
  path.join(IPC_DIR, 'vector', 'responses'),
];

export default async function globalSetup(): Promise<void> {
  DIRS.forEach(d => { if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }); });

  const db = await lancedb.connect(DB_PATH);
  const existing = await db.tableNames();
  for (const [name, data] of Object.entries(TABLE_SCHEMAS)) {
    if (!existing.includes(name)) {
      await db.createTable(name, data);
    }
    // ================================================================
    // 每个测试文件都是独立的 `vitest run <file>` 进程，但 LanceDB 是磁盘上的
    // 同一个库 → 文件之间会互相留脏数据（memory_stats 曾因此 13 vs 0）。
    // globalSetup 每个文件都会跑一次，所以在这里【无条件清空】所有表，
    // 等价于给每个测试文件一个干净库。这是测试侧夹具，不动生产代码。
    // ================================================================
    const table = await db.openTable(name);
    await table.delete('true');
  }
  process.env.TZ = 'Asia/Shanghai';
  process.env.LOG_LEVEL = 'ERROR';
  console.log('\n  test environment initialized\n');
}
