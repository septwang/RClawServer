/** 个人版中台：App 账号邀请码（存 local-users.db.account_invites）。 */
import crypto from 'node:crypto';
import type { Database } from 'better-sqlite3';

export const ACCOUNT_INVITE_TTL_MS = 24 * 60 * 60 * 1000;

function codeHash(code: string): string {
  return crypto.createHash('sha256').update(String(code).trim()).digest('hex');
}

export function createAppAccountInvite(db: Database, createdBy: string, note?: string): { id: string; code: string; expiresAt: number } {
  const id = crypto.randomUUID();
  const code = 'rclaw_inv_' + crypto.randomBytes(24).toString('base64url');
  const now = Date.now();
  const expiresAt = now + ACCOUNT_INVITE_TTL_MS;
  db.prepare(`INSERT INTO account_invites(id, code_hash, created_by, created_at, expires_at, note)
    VALUES(?, ?, ?, ?, ?, ?)`).run(id, codeHash(code), createdBy, now, expiresAt, note ?? null);
  return { id, code, expiresAt };
}

export interface AppAccountInviteRow {
  id: string;
  created_by: string;
  created_at: number;
  expires_at: number;
  used_at: number | null;
  used_by: string | null;
  revoked_at: number | null;
  note: string | null;
  status: 'pending' | 'used' | 'revoked' | 'expired';
}

export function listAppAccountInvites(db: Database, limit = 100): AppAccountInviteRow[] {
  // 列表只展示还有意义的邀请码：待使用 + 已使用。
  // 已撤销 / 已过期不再占列表；数据库行保留，注册校验仍据此区分 USED / REVOKED / EXPIRED。
  const now = Date.now();
  const rows = db.prepare(`SELECT id, created_by, created_at, expires_at, used_at, used_by, revoked_at, note
    FROM account_invites
    WHERE revoked_at IS NULL AND (used_at IS NOT NULL OR expires_at > ?)
    ORDER BY created_at DESC LIMIT ?`).all(now, limit) as Array<Omit<AppAccountInviteRow, 'status'>>;
  return rows.map((r) => ({ ...r, status: r.used_at ? 'used' : r.revoked_at ? 'revoked' : r.expires_at <= now ? 'expired' : 'pending' }));
}

export function revokeAppAccountInvite(db: Database, id: string, revokedBy: string): boolean {
  const now = Date.now();
  const r = db.prepare(`UPDATE account_invites SET revoked_at = ?, revoked_by = ?
    WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?`).run(now, revokedBy, id, now);
  return r.changes === 1;
}
