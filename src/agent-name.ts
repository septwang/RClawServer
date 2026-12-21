/**
 * ============================================================
 * agent-name.ts - 取 agent 显示名的【唯一入口】
 * ============================================================
 *
 * ★ 名字的两个来源（用户定稿，只有这两个）★
 *   ① 用户侧的 agent 属性：local-users.db → users.wizard_data → agents[<jid>].name
 *      ← 【源头】，用户在向导第一步起的名
 *   ② messages.db 里建立 agent 时保存的那份：
 *      registered_groups.name → chats.name   ← 【二手】
 *
 * ★ 优先级：① → ② → ''（占位）★
 *   ✗ 绝对不允许用 jid / group folder 名兜底 ✗
 *     （jid 是全局唯一码，folder 只用于文件夹相关场合；都不是名字）
 *
 * 说明：
 *   - ① 走内存缓存（默认 30s），因为消息热路径（sender_name 等）会频繁调用
 *   - 两个库都不存在（全新安装）时不报错，直接返回 ''
 * ============================================================
 */

import path from 'path';
import Database from 'better-sqlite3';

const STORE_DIR = process.env.STORE_DIR || path.join(process.cwd(), 'store');
const USER_DB_PATH = path.join(STORE_DIR, 'local-users.db');
const DB_PATH = path.join(STORE_DIR, 'messages.db');

let cache = new Map<string, string>();
let cacheAt = 0;
const TTL_MS = 30_000;

/** 扫 users 表，建 jid → name 映射（只认非空且不等于 jid 的名字） */
function loadUserSideNames(): Map<string, string> {
  const m = new Map<string, string>();
  try {
    const db = new Database(USER_DB_PATH, { readonly: true });
    try {
      const rows = db.prepare('SELECT wizard_data FROM users').all() as Array<{ wizard_data?: string }>;
      for (const r of rows) {
        if (!r || !r.wizard_data) continue;
        let w: any;
        try { w = JSON.parse(r.wizard_data); } catch { continue; }
        const agents = (w && w.agents) || {};
        for (const jid of Object.keys(agents)) {
          const raw = agents[jid] && typeof agents[jid].name === 'string' ? agents[jid].name.trim() : '';
          if (raw && raw !== jid) m.set(jid, raw);
        }
      }
    } finally { db.close(); }
  } catch { /* 库不存在或读不了：按没有处理 */ }
  return m;
}

/**
 * 取 agent 的显示名
 * @param jidOrFolder agent 的 jid（或文件夹名，二者目前相等）
 * @returns 显示名；都取不到返回 ''（调用方自己决定占位文案，不要回落 jid ✗）
 */
export function resolveAgentName(jidOrFolder?: string): string {
  const key = String(jidOrFolder || '').trim();
  if (!key) return '';

  const now = Date.now();
  if (now - cacheAt > TTL_MS) { cache = loadUserSideNames(); cacheAt = now; }

  // ① 用户侧（源头）
  const fromUser = cache.get(key);
  if (fromUser) return fromUser;

  // ② messages.db（建立 agent 时保存的二手）
  try {
    const db = new Database(DB_PATH, { readonly: true });
    try {
      const r1 = db.prepare('SELECT name FROM registered_groups WHERE jid = ? OR folder = ? LIMIT 1').get(key, key) as any;
      const n1 = r1 && typeof r1.name === 'string' ? r1.name.trim() : '';
      if (n1 && n1 !== key) return n1;
      const r2 = db.prepare('SELECT name FROM chats WHERE jid = ? LIMIT 1').get(key) as any;
      const n2 = r2 && typeof r2.name === 'string' ? r2.name.trim() : '';
      if (n2 && n2 !== key) return n2;
    } finally { db.close(); }
  } catch { /* 读不到：按没有处理 */ }

  // ③ 占位 —— 绝不用 jid / folder 兜底 ✗
  return '';
}

/**
 * 只针对【单个 jid】重新解析 ① 用户侧的名字，并更新缓存里那一项
 *   - 不是整份重扫（用户多时不划算）
 *   - 解析不到 → 删除该键（让调用方走 ② message 表兜底；不写 jid ✗）
 *   - 用途：知道"是谁改了名字"的场景（改名接口、向导、注册）
 */
export function refreshAgentName(jidOrFolder?: string): void {
  const key = String(jidOrFolder || '').trim();
  if (!key) return;
  try {
    const db = new Database(USER_DB_PATH, { readonly: true });
    try {
      // 只捞可能含该 jid 的行（wizard_data 是 JSON 字符串），再精确解析
      const rows = db.prepare('SELECT wizard_data FROM users WHERE wizard_data LIKE ?').all(`%"${key}"%`) as Array<{ wizard_data?: string }>;
      for (const r of rows) {
        if (!r || !r.wizard_data) continue;
        let w: any;
        try { w = JSON.parse(r.wizard_data); } catch { continue; }
        const a = w && w.agents && w.agents[key];
        const nm = a && typeof a.name === 'string' ? a.name.trim() : '';
        if (nm && nm !== key) { cache.set(key, nm); return; }
      }
    } finally { db.close(); }
  } catch { /* 读不到就当没有 */ }
  cache.delete(key);
}

/**
 * 关键路径直接"喂"新名字（最可靠 ✓ 零查库 ✓）
 *   用于 rename 成功返回前：调用方已经知道新名字，直接写进缓存，
 *   保证【本进程立刻正确】，不用等 TTL、也不用等下次查询
 */
export function warmAgentName(jidOrFolder?: string, name?: string): void {
  const key = String(jidOrFolder || '').trim();
  const nm = String(name || '').trim();
  if (!key || !nm || nm === key) return;   // 名字等于 jid → 视为无效，不入缓存 ✗
  cache.set(key, nm);
}

/** 整份失效（兜底用；一般用不上，优先 refreshAgentName / warmAgentName） */
export function invalidateAgentNameCache(): void { cacheAt = 0; }
