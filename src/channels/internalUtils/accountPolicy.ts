/**
 * 个人版 App 账号策略：邀请码表、账号状态、实例管理员/初始化标记。
 *
 * 只改 local-users.db（App 账号库）。中台有自己的 console.db，二者不混。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Database } from 'better-sqlite3';

export const ACCOUNT_INVITE_TTL_MS = 24 * 60 * 60 * 1000;
const INVITE_PREFIX = 'rclaw_inv_';

export function normalizeAccountInviteCode(input: unknown): string {
  return String(input ?? '').trim();
}

export function hashAccountInviteCode(code: string): string {
  return crypto.createHash('sha256').update(normalizeAccountInviteCode(code)).digest('hex');
}

/** 幂等：给 users 补个人版需要的列，并建邀请码/实例元数据表。 */
export function ensureAccountPolicySchema(db: Database): void {
  const columns = (db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>).map((c) => c.name);
  if (!columns.includes('status')) {
    db.exec("ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
  }
  if (!columns.includes('is_instance_admin')) {
    db.exec('ALTER TABLE users ADD COLUMN is_instance_admin INTEGER NOT NULL DEFAULT 0');
  }
  if (!columns.includes('last_login_at')) {
    db.exec('ALTER TABLE users ADD COLUMN last_login_at INTEGER');
  }
  if (!columns.includes('password_changed_at')) {
    db.exec('ALTER TABLE users ADD COLUMN password_changed_at INTEGER');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS account_invites (
      id TEXT PRIMARY KEY,
      code_hash TEXT NOT NULL UNIQUE,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER,
      used_by TEXT,
      revoked_at INTEGER,
      revoked_by TEXT,
      note TEXT
    )
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_account_invites_created_by ON account_invites(created_by, created_at DESC)');

  db.exec(`
    CREATE TABLE IF NOT EXISTS account_invite_authorizations (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      note TEXT NOT NULL DEFAULT '',
      target_invite_id TEXT,
      actor_agent_id TEXT NOT NULL,
      requester_agent_id TEXT NOT NULL DEFAULT '',
      requester_account_id TEXT,
      owner_account_id TEXT NOT NULL,
      source_group TEXT NOT NULL,
      source_type TEXT NOT NULL DEFAULT '',
      source_message_id TEXT,
      created_at INTEGER NOT NULL,
      decided_at INTEGER,
      decided_by_user_id TEXT,
      result_invite_id TEXT
    )
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_account_invite_auth_owner ON account_invite_authorizations(owner_account_id, status, created_at DESC)');

  db.exec(`
    CREATE TABLE IF NOT EXISTS instance_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);

  // 老库只要已有用户就视为已经初始化过：以后绝不再发初始化凭证。
  // 只有从未初始化且 users 为空的新库，才允许走首次初始化。
  const countRow = db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n?: number } | undefined;
  const userCount = Number(countRow?.n ?? 0);
  if (userCount > 0) {
    db.prepare("INSERT OR IGNORE INTO instance_meta(key, value, updated_at) VALUES('instance_initialized_at', ?, ?)")
      .run(String(Date.now()), Date.now());
  }
}

export function isInstanceInitialized(db: Database): boolean {
  const row = db.prepare("SELECT value FROM instance_meta WHERE key = 'instance_initialized_at'").get() as { value: string } | undefined;
  return !!row;
}

export function markInstanceInitialized(db: Database): void {
  db.prepare("INSERT INTO instance_meta(key, value, updated_at) VALUES('instance_initialized_at', ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at")
    .run(String(Date.now()), Date.now());
}

export interface AccountInviteResult {
  ok: boolean;
  code?: 'INVITE_INVALID' | 'INVITE_USED' | 'INVITE_EXPIRED' | 'INVITE_REVOKED';
  invite?: { id: string; created_by: string; expires_at: number };
}

/** 只校验，不消费；真实创建账号时必须在同一事务里再执行 claim 并建账号。 */
export function checkAccountInvite(db: Database, rawCode: unknown): AccountInviteResult {
  const codeHash = hashAccountInviteCode(normalizeAccountInviteCode(rawCode));
  const row = db.prepare('SELECT id, created_by, expires_at, used_at, revoked_at FROM account_invites WHERE code_hash = ?')
    .get(codeHash) as { id: string; created_by: string; expires_at: number; used_at: number | null; revoked_at: number | null } | undefined;
  if (!row) return { ok: false, code: 'INVITE_INVALID' };
  if (row.used_at) return { ok: false, code: 'INVITE_USED' };
  if (row.revoked_at) return { ok: false, code: 'INVITE_REVOKED' };
  if (row.expires_at <= Date.now()) return { ok: false, code: 'INVITE_EXPIRED' };
  return { ok: true, invite: { id: row.id, created_by: row.created_by, expires_at: row.expires_at } };
}

/** 在事务里调用：原子标记已用；返回 true 才可创建用户。 */
export function claimAccountInvite(db: Database, inviteId: string, userId: string): boolean {
  const now = Date.now();
  const result = db.prepare(`UPDATE account_invites
    SET used_at = ?, used_by = ?
    WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?`)
    .run(now, userId, inviteId, now);
  return result.changes === 1;
}

export function revokeAccountInvite(db: Database, inviteId: string, who = 'system'): boolean {
  const result = db.prepare(`UPDATE account_invites SET revoked_at = ?, revoked_by = ?
    WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL`).run(Date.now(), who, inviteId);
  return result.changes === 1;
}

export function createAccountInvite(db: Database, createdBy: string, ttlMs = ACCOUNT_INVITE_TTL_MS, note?: string): { id: string; code: string; expiresAt: number } {
  const id = crypto.randomUUID();
  const code = INVITE_PREFIX + crypto.randomBytes(24).toString('base64url');
  const now = Date.now();
  const expiresAt = now + ttlMs;
  db.prepare(`INSERT INTO account_invites(id, code_hash, created_by, created_at, expires_at, note)
    VALUES(?, ?, ?, ?, ?, ?)`)
    .run(id, hashAccountInviteCode(code), createdBy, now, expiresAt, note ?? null);
  return { id, code, expiresAt };
}

export const INITIAL_ADMIN_INVITE_FILE = 'initial-admin-invite.txt';

/**
 * 空库首次启动：生成一次性初始化账号邀请码，写到本机文件（0600）。
 * 不把原始邀请码打进日志；已有任何用户时直接跳过。
 */
export function ensureInitialAdminInvite(db: Database, storeDir: string): boolean {
  if (isInstanceInitialized(db)) return false;
  const countRow = db.prepare('SELECT COUNT(*) AS n FROM users').get() as { n?: number } | undefined;
  const userCount = Number(countRow?.n ?? 0);
  if (userCount > 0) return false;

  const file = path.join(storeDir, INITIAL_ADMIN_INVITE_FILE);
  if (fs.existsSync(file)) return true;

  db.prepare("UPDATE account_invites SET revoked_at = ?, revoked_by = 'system' WHERE used_at IS NULL AND revoked_at IS NULL AND note = 'initial admin'")
    .run(Date.now());
  const created = createAccountInvite(db, 'system', 72 * 60 * 60 * 1000, 'initial admin');
  fs.writeFileSync(file, created.code + '\n', { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* ignore */ }
  return true;
}

export function clearInitialAdminInviteFile(storeDir: string): void {
  try { fs.rmSync(path.join(storeDir, INITIAL_ADMIN_INVITE_FILE), { force: true }); } catch { /* ignore */ }
}

/** 老库升级：按主 Agent 的归属账号回填实例管理员（只在还没有管理员时执行）。 */
export function backfillInstanceAdmin(userDb: Database, mainAgentJid: string | null): boolean {
  if (!mainAgentJid) return false;
  const existing = userDb.prepare('SELECT 1 AS x FROM users WHERE is_instance_admin = 1 LIMIT 1').get();
  if (existing) return true;
  const rows = userDb.prepare('SELECT id, wizard_data FROM users').all() as Array<{ id: string; wizard_data: string | null }>;
  for (const row of rows) {
    try {
      const wizard = row.wizard_data ? JSON.parse(row.wizard_data) : null;
      if (wizard && wizard.agents && Object.prototype.hasOwnProperty.call(wizard.agents, mainAgentJid)) {
        userDb.prepare('UPDATE users SET is_instance_admin = 1 WHERE id = ?').run(row.id);
        return true;
      }
    } catch { /* skip broken wizard_data */ }
  }
  return false;
}
