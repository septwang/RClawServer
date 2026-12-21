/**
 * ============================================================
 * traceDatabase.ts - 读 agent 的【过程/思考记录库】(trace.db)
 * 位置：internalUtils（不暴露给前端）
 * ============================================================
 *
 * ★ 这个文件【只做数据库】★
 *   打开、查询、把 JSON 解析成对象，然后就完了。
 *   不管 HTTP、不管鉴权、不管状态码、不管返回字段怎么起名 —— 那些在业务层：
 *   src/channels/handlers/agents/session/trace.ts
 *
 * 库在哪：
 *   <GROUPS_DIR>/<jid>/trace.db
 *   容器里同一个文件是 /workspace/group/trace.db（agent 自己在写）
 *
 * ★ 本文件【只读】★ 只跑 SELECT；写入是 agent 容器的事。
 *
 * 表结构（容器侧 builtin/utils/trace.ts 建，一行 = 一轮）：
 *   id         TEXT PRIMARY KEY   轮的锚点（= 会话文件里那条用户消息的 id）
 *   user       TEXT               { content, ts }       用户当时说的话
 *   trace      TEXT               [ { content, ts, msgType } ]   过程与思考
 *                                  content 带 [TOOL]/[PARAM]/[RESULT] 标签；msgType = process | thinking
 *   done       INTEGER            0 / 1                 这一轮有没有走完
 *   updated_at INTEGER            每次改动刷新
 *   user_ts / user_text           生成列（这里用不到）
 *
 * ★ 增量为什么要用 updated_at ★
 *   trace 是往【同一行】里追加的：前端已经同步过的旧行，后来又被塞了新内容。
 *   只看 rowid 只能发现"新行"，发现不了"旧行变了"。
 *   而写入方保证 updated_at【严格递增】（同毫秒也算得过去），
 *   所以 `updated_at > 游标` 一定不会漏。
 *
 * ★ 容错 ★
 *   没这个库 / 没这张表（老 agent、还没跑过）→ 返回空结果，不抛错。
 *   业务层据此返回"没有记录"，而不是 500。
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { logger } from '../../logger.js';

const GROUPS_DIR = process.env.GROUPS_DIR || path.join(process.cwd(), 'groups');

/** trace 数组里的一条 */
interface TraceItem {
  content: string;
  ts: number;
  /** 'process'（调用工具 / 返回 / 失败）或 'thinking'（思考原文）—— 写入方一定会给 */
  msgType: 'process' | 'thinking';
}

/** 一轮（读出时 JSON 已解析成对象） */
interface TraceTurn {
  id: string;
  user: { content: string; ts: number };
  trace: TraceItem[];
  done: 0 | 1;
  updated_at: number;
}

interface ListTurnsOptions {
  /** 增量游标：只要 updated_at 比它大的轮（给了它就走增量模式，忽略 offset） */
  since?: number;
  /** 最多几轮（默认 50，上限 100；与 session/messages 的默认一致） */
  limit?: number;
  /** 往回翻的偏移（从【最新一轮】往回数）：0=最新 limit 轮，50=再往前 limit 轮…
   *  与 since 互斥；照 session/messages 的分页路子 */
  offset?: number;
  /** 只看某一轮 */
  turnId?: string;
}

interface ListTurnsResult {
  turns: TraceTurn[];
  /** 这个 agent 一共有多少轮（前端据此判断还有没有更老的 / 显示进度） */
  total: number;
  /** 增量同步的游标：
   *    增量模式   = 本批最大的 updated_at（本批为空则原样返回 since）
   *    往回翻模式 = 全表最大的 updated_at（作为"从这里开始增量"的起跑线） */
  lastUpdated: number;
  /** 还有没有更多：增量 = 后面还有；往回翻 = 还有【更老】的 */
  hasMore: boolean;
}

/** 默认 / 上限 */
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

/**
 * 这个 agent 的库文件路径（模块内部用）
 * 不导出：外面（业务层）只该通过 listTurns 读，不该自己拼路径去碰库
 */
function traceDbPath(jid: string): string {
  return path.join(GROUPS_DIR, jid, 'trace.db');
}

/**
 * 打开库（不存在 / 打不开 → null）
 * 只读语义：本文件只跑 SELECT，不写任何东西。
 * busy_timeout：容器正在写的时候，等一会儿再读，别立刻失败。
 */
function openTraceDb(jid: string): Database.Database | null {
  const file = traceDbPath(jid);
  if (!fs.existsSync(file)) return null;
  try {
    const db = new Database(file, { fileMustExist: true });
    db.pragma('busy_timeout = 5000');
    return db;
  } catch (err) {
    logger.warn({ err, jid }, '[traceDatabase] open failed');
    return null;
  }
}

/** 原始行 → 对象（JSON 坏了也不抛，降级成空） */
function toTurn(row: any): TraceTurn {
  let user: { content: string; ts: number } = { content: '', ts: 0 };
  let trace: TraceItem[] = [];
  try {
    const u = JSON.parse(row?.user ?? '{}');
    user = { content: String(u?.content ?? ''), ts: Number(u?.ts) || 0 };
  } catch {
    /* 坏数据降级 */
  }
  try {
    const t = JSON.parse(row?.trace ?? '[]');
    if (Array.isArray(t)) {
      trace = t.map((x: any) => ({
        content: String(x?.content ?? ''),
        ts: Number(x?.ts) || 0,
        msgType: x?.msgType === 'thinking' ? 'thinking' : 'process',
      }));
    }
  } catch {
    /* 坏数据降级 */
  }
  return {
    id: String(row?.id ?? ''),
    user,
    trace,
    done: Number(row?.done) === 1 ? 1 : 0,
    updated_at: Number(row?.updated_at) || 0,
  };
}

/**
 * 读若干轮（唯一对外入口）
 *
 * 三种取法：
 *   turnId 给了   → 只取那一轮
 *   since  > 0    → 增量：updated_at > since（升序，取最早的 limit 条，方便前端继续往前追）
 *   都不给        → 往回翻（照 session/messages）：从最新往回数，
 *                   offset=0 拿最新 limit 轮，offset=50 再往前 limit 轮…（页内升序）
 *
 * @returns { turns, total, lastUpdated, hasMore }；没库/没表 → turns 为空
 */
export function listTurns(jid: string, opts: ListTurnsOptions = {}): ListTurnsResult {
  const since = Number(opts.since) || 0;
  const limit = Math.min(Math.max(Number(opts.limit) || DEFAULT_LIMIT, 1), MAX_LIMIT);
  const offset = Math.max(Number(opts.offset) || 0, 0);

  const db = openTraceDb(jid);
  if (!db) return { turns: [], total: 0, lastUpdated: since, hasMore: false };

  try {
    let rows: any[];
    let total = 0;
    let hasMore = false;
    let lastUpdated = since;

    const countAll = () =>
      Number((db.prepare('SELECT COUNT(*) AS n FROM trace').get() as any)?.n || 0);

    if (opts.turnId) {
      // ① 只看某一轮
      rows = db.prepare('SELECT * FROM trace WHERE id = ?').all(String(opts.turnId));
      total = rows.length;
      lastUpdated = rows.length ? Number(rows[0].updated_at) || 0 : since;
    } else if (since > 0) {
      // ② 增量：比游标新的（升序）。多取一条用来判断还有没有更多。
      rows = db
        .prepare('SELECT * FROM trace WHERE updated_at > ? ORDER BY updated_at ASC LIMIT ?')
        .all(since, limit + 1);
      hasMore = rows.length > limit;
      if (hasMore) rows = rows.slice(0, limit); // 保留最早的 limit 条（前端拿最后一条的 updated_at 继续追）
      total = countAll();
      lastUpdated = rows.length ? Math.max(...rows.map((r) => Number(r.updated_at) || 0)) : since;
    } else {
      // ③ 往回翻（照 session/messages）：从最新往回数
      total = countAll();
      rows = db
        .prepare('SELECT * FROM trace ORDER BY rowid DESC LIMIT ? OFFSET ?')
        .all(limit, offset);
      rows.reverse();                        // 页内升序
      hasMore = total - offset - limit > 0;  // 还有【更老】的没拿
      // 起跑游标 = 全表最大 updated_at（前端从这里开始做增量：不漏也不重）
      lastUpdated = Number((db.prepare('SELECT MAX(updated_at) AS m FROM trace').get() as any)?.m) || 0;
    }

    return { turns: rows.map(toTurn), total, lastUpdated, hasMore };
  } catch (err) {
    // 没这张表（老 agent）/ 库损坏 → 当"没有记录"，不往上抛
    logger.warn({ err, jid }, '[traceDatabase] read failed');
    return { turns: [], total: 0, lastUpdated: since, hasMore: false };
  } finally {
    try {
      db.close();
    } catch {
      /* 关不掉就算了，进程退出也会收 */
    }
  }
}
