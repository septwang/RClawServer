import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';

/**
 * ============================================================
 * traceDatabase.test.ts - DB 层（读 agent 的 trace.db）
 * ============================================================
 *
 * 这个文件只测【数据库行为】，不测 HTTP：
 *   ① 首次（不传 since）→ 最近 limit 轮，时间正序，hasMore 正确
 *   ② 增量（since）      → 只给 updated_at > since 的，升序
 *   ③ turnId             → 只给那一轮
 *   ④ limit 夹取（1..100）
 *   ⑤ 没库 / 没表（老 agent）→ 空结果，不抛
 *   ⑥ JSON 解析成对象；坏 JSON 降级不抛
 *   ⑦ lastUpdated = 本批最大 updated_at（空批原样返回 since）
 *
 * 注意：模块在【加载时】读 GROUPS_DIR，所以必须先设 env、再动态 import。
 * ============================================================
 */

vi.mock('../../../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-db-test-'));
process.env.GROUPS_DIR = TMP;

const { listTurns } = await import('../../internalUtils/traceDatabase.js');

/** 造一个 agent 的 trace.db；withTable=false 就是"库在但没表"的老库 */
function makeDb(
  jid: string,
  rows: Array<{ id: string; user: any; trace?: any[]; done?: number; updated_at: number }>,
  withTable = true,
) {
  const dir = path.join(TMP, jid);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'trace.db');
  if (fs.existsSync(file)) fs.rmSync(file, { force: true });

  const db = new Database(file);
  if (withTable) {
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
  }
  db.close();
}

afterAll(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('listTurns - 首次（不传 since）', () => {
  it('给最近 limit 轮、时间正序、lastUpdated = 最大 updated_at、hasMore 正确', () => {
    makeDb('agent-a', [
      { id: 't1', user: { content: '第一件事', ts: 1 }, trace: [{ content: '想了下', ts: 11, msgType: 'thinking' }], done: 1, updated_at: 100 },
      { id: 't2', user: { content: '第二件事', ts: 2 }, trace: [
          { content: '[TOOL] read_file，[PARAM]：{}', ts: 21, msgType: 'process' },
          { content: '[TOOL] read_file [RESULT] : 全文', ts: 22, msgType: 'process' },
        ], done: 0, updated_at: 200 },
      { id: 't3', user: { content: '第三件事', ts: 3 }, trace: [], done: 1, updated_at: 300 },
    ]);

    const r = listTurns('agent-a', { limit: 2, offset: 0 });
    expect(r.turns.map((t) => t.id)).toEqual(['t2', 't3']);     // 最新 2 轮，页内升序
    expect(r.hasMore).toBe(true);                              // 还有更老的 t1
    expect(r.total).toBe(3);                                   // 一共 3 轮
    expect(r.lastUpdated).toBe(300);                           // 往回翻模式 = 全表最大 updated_at

    const all = listTurns('agent-a');
    expect(all.turns.map((t) => t.id)).toEqual(['t1', 't2', 't3']);  // 默认 20 → 全给
    expect(all.hasMore).toBe(false);

    // ★ 元素原样带回：content + ts + msgType（历史里不用靠猜标签）★
    expect(all.turns[0].trace[0]).toEqual({ content: '想了下', ts: 11, msgType: 'thinking' });
    expect(all.turns[1].trace.map((i) => i.msgType)).toEqual(['process', 'process']);
  });

  it('JSON 已解析成对象；非法 JSON 根本写不进去（生成列会拦）', () => {
    makeDb('agent-bad', [
      { id: 'ok', user: { content: '正常', ts: 9 }, trace: [{ content: 'A', ts: 91, msgType: 'process' }], done: 1, updated_at: 10 },
    ]);

    // ★ 表上有生成列 json_extract(user/trace …) ⇒ SQLite 在写入时就校验 JSON ★
    //   所以"库里存着坏 JSON"是不可能的状态，这里把它钉住（顺带说明 DB 层那个 try/catch 只是兜底）
    const db = new Database(path.join(TMP, 'agent-bad', 'trace.db'));
    expect(() =>
      db.prepare('INSERT INTO trace (id,user,trace,done,updated_at) VALUES (?,?,?,?,?)').run('bad', '不是JSON', '[]', 0, 11)
    ).toThrow(/malformed JSON/i);
    db.close();

    const r = listTurns('agent-bad');
    expect(r.turns.map((t) => t.id)).toEqual(['ok']);
    const ok = r.turns[0];
    expect(ok.user).toEqual({ content: '正常', ts: 9 });      // 解析成对象
    expect(ok.trace).toEqual([{ content: 'A', ts: 91, msgType: 'process' }]);
    expect(ok.done).toBe(1);
  });
});

describe('listTurns - 增量（since）', () => {
  it('只给 updated_at > since 的轮，升序，lastUpdated = 本批最大', () => {
    makeDb('agent-inc', [
      { id: 't1', user: { content: '1', ts: 1 }, done: 1, updated_at: 100 },
      { id: 't2', user: { content: '2', ts: 2 }, done: 1, updated_at: 200 },
      { id: 't3', user: { content: '3', ts: 3 }, done: 0, updated_at: 300 },
    ]);
    const r = listTurns('agent-inc', { since: 150 });
    expect(r.turns.map((t) => t.id)).toEqual(['t2', 't3']);
    expect(r.lastUpdated).toBe(300);
    expect(r.hasMore).toBe(false);

    expect(listTurns('agent-inc', { since: 300 }).turns).toEqual([]);     // 游标到顶
    expect(listTurns('agent-inc', { since: 300 }).lastUpdated).toBe(300); // 空批原样返回 since

    // since = 0（或不传）= 首次 → 最近 limit 轮（不是"从头开始"）
    const paged = listTurns('agent-inc', { since: 0, limit: 2 });
    expect(paged.turns.map((t) => t.id)).toEqual(['t2', 't3']);
    expect(paged.hasMore).toBe(true);
    expect(paged.lastUpdated).toBe(300);

    // 增量并且超过 limit（游标从 0 之后开始）：给最早的 limit 条 + hasMore，前端拿 lastUpdated 继续追
    const inc2 = listTurns('agent-inc', { since: 99, limit: 2 });
    expect(inc2.turns.map((t) => t.id)).toEqual(['t1', 't2']);
    expect(inc2.hasMore).toBe(true);
    expect(inc2.lastUpdated).toBe(200);
  });
});

describe('listTurns - turnId / limit / 边界', () => {
  it('turnId → 只给那一轮', () => {
    makeDb('agent-one', [
      { id: 'want', user: { content: '就这轮', ts: 1 }, trace: [{ content: 'X', ts: 2 }], done: 0, updated_at: 5 },
      { id: 'other', user: { content: '别的', ts: 2 }, done: 1, updated_at: 6 },
    ]);
    const r = listTurns('agent-one', { turnId: 'want' });
    expect(r.turns).toHaveLength(1);
    expect(r.turns[0].id).toBe('want');
    expect(r.hasMore).toBe(false);
    expect(r.lastUpdated).toBe(5);

    expect(listTurns('agent-one', { turnId: '不存在' }).turns).toEqual([]);
  });

  it('limit 夹在 1..100', () => {
    const rows = Array.from({ length: 5 }, (_, i) => ({
      id: `t${i}`, user: { content: `第${i}件`, ts: i }, done: 1, updated_at: 10 + i,
    }));
    makeDb('agent-limit', rows);

    expect(listTurns('agent-limit', { limit: 1 }).turns).toHaveLength(1);
    expect(listTurns('agent-limit', { limit: 999 }).turns).toHaveLength(5);   // 夹到 100，但只有 5 条
    expect(listTurns('agent-limit', { limit: -3 }).turns).toHaveLength(1);    // 夹到 1
  });

  it('往回翻（offset）：从最新往回数，hasMore 表示"还有更老的"', () => {
    makeDb('agent-page', [1, 2, 3, 4, 5].map((i) => ({
      id: `t${i}`, user: { content: `第${i}件事`, ts: i }, done: 1, updated_at: 100 + i,
    })));

    // offset=0 → 最新 2 轮（页内升序）
    const p0 = listTurns('agent-page', { limit: 2, offset: 0 });
    expect(p0.turns.map((t) => t.id)).toEqual(['t4', 't5']);
    expect([p0.total, p0.hasMore]).toEqual([5, true]);

    // offset=2 → 再往前 2 轮
    const p1 = listTurns('agent-page', { limit: 2, offset: 2 });
    expect(p1.turns.map((t) => t.id)).toEqual(['t2', 't3']);
    expect(p1.hasMore).toBe(true);

    // offset=4 → 最老那 1 轮，到底了
    const p2 = listTurns('agent-page', { limit: 2, offset: 4 });
    expect(p2.turns.map((t) => t.id)).toEqual(['t1']);
    expect(p2.hasMore).toBe(false);

    // 翻过头 → 空，不报错
    const p3 = listTurns('agent-page', { limit: 2, offset: 99 });
    expect(p3.turns).toEqual([]);
    expect(p3.total).toBe(5);
    expect(p3.hasMore).toBe(false);

    // 默认每页 50（和 session/messages 一致）
    expect(listTurns('agent-page').turns).toHaveLength(5);
  });

  it('没这个库 → 空结果，不抛（老 agent / 还没跑过）', () => {
    const r = listTurns('agent-不存在', { since: 123 });
    expect(r.turns).toEqual([]);
    expect(r.total).toBe(0);
    expect(r.lastUpdated).toBe(123);
    expect(r.hasMore).toBe(false);
  });

  it('库在但没表（老库）→ 空结果，不抛', () => {
    makeDb('agent-notable', [], false);
    const r = listTurns('agent-notable');
    expect(r.turns).toEqual([]);
    expect(r.hasMore).toBe(false);
  });
});
