import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';

/**
 * ============================================================
 * trace.test.ts - GET /api/agents/session/trace（API 层）
 * ============================================================
 *
 * 这个文件只测【业务】：鉴权、参数、状态码、返回字段。
 *   数据库行为在 internalUtils 那边的 traceDatabase.test.ts 里测。
 *
 * 认证说明：真实链路上本路由在 authMiddleware 之后（没 token 根本进不来），
 * 所以这里只测 handler 自己那次复核：getUserIdFromRequest 返回 null → 401。
 *
 * 注意：handler 与 DB 层都在【加载时】读 GROUPS_DIR，所以先设 env、再动态 import。
 * ============================================================
 */

vi.mock('../../../../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// 只桩掉"从请求里认出用户"这一步，其余用真实现（真 sqlite 文件）
vi.mock('../../../../handlers/agents/shared/init.js', () => ({
  getUserIdFromRequest: vi.fn(),
}));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-api-test-'));
process.env.GROUPS_DIR = TMP;

const { getSessionTrace } = await import('../../../../handlers/agents/session/trace.js');
const { getUserIdFromRequest } = await import('../../../../handlers/agents/shared/init.js');

/** 假 res：记下 status 与 body */
function fakeRes() {
  const res: any = { code: 200, body: null };
  res.status = (c: number) => { res.code = c; return res; };
  res.json = (b: any) => { res.body = b; return res; };
  return res;
}

/** 造一个 agent 的 trace.db */
function makeDb(jid: string, rows: Array<{ id: string; user: any; trace?: any[]; done?: number; updated_at: number }>) {
  const dir = path.join(TMP, jid);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'trace.db');
  if (fs.existsSync(file)) fs.rmSync(file, { force: true });
  const db = new Database(file);
  db.exec(`
    CREATE TABLE trace (
      id         TEXT PRIMARY KEY,
      user       TEXT NOT NULL,
      trace      TEXT NOT NULL DEFAULT '[]',
      done       INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      user_ts    INTEGER GENERATED ALWAYS AS (json_extract(user, '$.ts'))      VIRTUAL,
      user_text  TEXT    GENERATED ALWAYS AS (json_extract(user, '$.content')) VIRTUAL
    );
  `);
  const ins = db.prepare('INSERT INTO trace (id, user, trace, done, updated_at) VALUES (?,?,?,?,?)');
  for (const r of rows) ins.run(r.id, JSON.stringify(r.user), JSON.stringify(r.trace ?? []), r.done ?? 0, r.updated_at);
  db.close();
}

beforeEach(() => {
  (getUserIdFromRequest as any).mockReturnValue('test-user');   // 默认已登录
});

afterAll(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('GET /api/agents/session/trace', () => {
  it('未认证 → 401（handler 这次复核）', () => {
    (getUserIdFromRequest as any).mockReturnValue(null);
    const res = fakeRes();
    getSessionTrace({ query: { jid: 'agent-1' } }, res);
    expect(res.code).toBe(401);
    expect(res.body.error).toBe('Unauthorized');
  });

  it('没给 jid → 400', () => {
    const res = fakeRes();
    getSessionTrace({ query: {} }, res);
    expect(res.code).toBe(400);
    expect(res.body.error).toBe('jid is required');
  });

  it('agent 目录不存在 → 404', () => {
    const res = fakeRes();
    getSessionTrace({ query: { jid: '没有这个agent' } }, res);
    expect(res.code).toBe(404);
    expect(res.body.error).toBe('Agent not found');
  });

  it('首次（不传 since）→ 最近 limit 轮 + lastUpdated + hasMore', () => {
    makeDb('agent-a', [
      { id: 't1', user: { content: '第一件事', ts: 1 }, trace: [{ content: '想了下', ts: 11 }], done: 1, updated_at: 100 },
      { id: 't2', user: { content: '第二件事', ts: 2 }, trace: [
          { content: '[TOOL] read_file，[PARAM]：{"path":"a.md"}', ts: 21, msgType: 'process' },
          { content: '[TOOL] read_file [RESULT] : 全文…', ts: 22, msgType: 'process' },
        ], done: 0, updated_at: 200 },
      { id: 't3', user: { content: '第三件事', ts: 3 }, trace: [], done: 1, updated_at: 300 },
    ]);

    const res = fakeRes();
    getSessionTrace({ query: { jid: 'agent-a', limit: '2' } }, res);

    expect(res.code).toBe(200);
    expect(res.body.turns.map((t: any) => t.id)).toEqual(['t2', 't3']);   // 最近 2 轮，时间正序
    expect(res.body.total).toBe(3);                    // 一共 3 轮（不再只是本批条数）
    expect(res.body.lastUpdated).toBe(300);
    expect(res.body.hasMore).toBe(true);

    // 形状：库里那行原样（不带派生字段）
    const t2 = res.body.turns[0];
    expect(Object.keys(t2).sort()).toEqual(['done', 'id', 'trace', 'updated_at', 'user']);
    expect(t2.user).toEqual({ content: '第二件事', ts: 2 });
    expect(t2.trace).toHaveLength(2);                 // 过程与思考原样带回来
    expect(t2.trace[0].msgType).toBe('process');      // ★msgType 也带回来（前端不用猜标签）★
    expect(t2.done).toBe(0);
  });

  it('往回翻（offset）→ 最新 50 / 再往前 50 …，hasMore=false 就是到底', () => {
    makeDb('agent-page', [1, 2, 3, 4, 5].map((i) => ({
      id: `t${i}`, user: { content: `第${i}件事`, ts: i }, done: 1, updated_at: 100 + i,
    })));

    const p0 = fakeRes();
    getSessionTrace({ query: { jid: 'agent-page', limit: '2', offset: '0' } }, p0);
    expect(p0.body.turns.map((t: any) => t.id)).toEqual(['t4', 't5']);
    expect([p0.body.total, p0.body.hasMore]).toEqual([5, true]);

    const p2 = fakeRes();
    getSessionTrace({ query: { jid: 'agent-page', limit: '2', offset: '4' } }, p2);
    expect(p2.body.turns.map((t: any) => t.id)).toEqual(['t1']);
    expect(p2.body.hasMore).toBe(false);               // 到底了

    // 增量模式忽略 offset（since 优先）
    const inc = fakeRes();
    getSessionTrace({ query: { jid: 'agent-page', since: '103', offset: '99' } }, inc);
    expect(inc.body.turns.map((t: any) => t.id)).toEqual(['t4', 't5']);
  });

  it('增量（since）→ 只要比游标新的；游标到顶返回空但 lastUpdated 不回退', () => {
    makeDb('agent-b', [
      { id: 't1', user: { content: '1', ts: 1 }, done: 1, updated_at: 100 },
      { id: 't2', user: { content: '2', ts: 2 }, done: 1, updated_at: 200 },
    ]);
    const inc = fakeRes();
    getSessionTrace({ query: { jid: 'agent-b', since: '150' } }, inc);
    expect(inc.body.turns.map((t: any) => t.id)).toEqual(['t2']);
    expect(inc.body.lastUpdated).toBe(200);

    const top = fakeRes();
    getSessionTrace({ query: { jid: 'agent-b', since: '200' } }, top);
    expect(top.body.turns).toEqual([]);
    expect(top.body.total).toBe(2);                   // total = 这个 agent 一共几轮（不是本批条数）
    expect(top.body.lastUpdated).toBe(200);           // 游标原样返回，前端不会往回跳
    expect(top.body.hasMore).toBe(false);
  });

  it('turnId → 只给那一轮', () => {
    makeDb('agent-c', [
      { id: 'want', user: { content: '就这轮', ts: 1 }, trace: [{ content: 'X', ts: 2 }], done: 0, updated_at: 5 },
      { id: 'other', user: { content: '别的', ts: 2 }, done: 1, updated_at: 6 },
    ]);
    const res = fakeRes();
    getSessionTrace({ query: { jid: 'agent-c', turnId: 'want' } }, res);
    expect(res.body.turns).toHaveLength(1);
    expect(res.body.turns[0].id).toBe('want');
  });

  it('没有 trace.db（老 agent / 还没跑过）→ 200 + 空数组，不是错误', () => {
    fs.mkdirSync(path.join(TMP, 'agent-old'), { recursive: true });   // 目录在，库不在
    const res = fakeRes();
    getSessionTrace({ query: { jid: 'agent-old', since: '77' } }, res);
    expect(res.code).toBe(200);
    expect(res.body.turns).toEqual([]);
    expect(res.body.total).toBe(0);
    expect(res.body.lastUpdated).toBe(77);            // 原样返回 since
    expect(res.body.hasMore).toBe(false);
  });

  it('limit 越界被夹住；非法 limit 用默认值', () => {
    makeDb('agent-d', Array.from({ length: 3 }, (_, i) => ({
      id: `t${i}`, user: { content: `第${i}件`, ts: i }, done: 1, updated_at: 10 + i,
    })));

    const one = fakeRes();
    getSessionTrace({ query: { jid: 'agent-d', limit: '-5' } }, one);
    expect(one.body.turns).toHaveLength(1);           // 夹到 1

    const bad = fakeRes();
    getSessionTrace({ query: { jid: 'agent-d', limit: 'abc' } }, bad);
    expect(bad.body.turns).toHaveLength(3);           // 默认 20 → 全给（只有 3 条）
  });
});
