import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import {
  ensureAccountPolicySchema,
  isInstanceInitialized,
  backfillInstanceAdmin,
  createAccountInvite,
  checkAccountInvite,
  claimAccountInvite,
  revokeAccountInvite,
} from './accountPolicy.js';

function oldDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE, name TEXT, password_hash TEXT, role TEXT DEFAULT 'user', created_at INTEGER, init_step INTEGER DEFAULT 0, wizard_data TEXT)`);
  db.prepare('INSERT INTO users(id,email,name,password_hash,role,created_at,wizard_data) VALUES(?,?,?,?,?,?,?)')
    .run('u-owner', 'owner@example.com', 'Owner', 'hash', 'user', Date.now(), JSON.stringify({ agents: { main_agent: {} } }));
  db.prepare('INSERT INTO users(id,email,name,password_hash,role,created_at,wizard_data) VALUES(?,?,?,?,?,?,?)')
    .run('u-other', 'other@example.com', 'Other', 'hash', 'user', Date.now(), JSON.stringify({ agents: { helper_agent: {} } }));
  return db;
}

describe('accountPolicy migration & invites', () => {
  it('migrates an old users table and marks it initialized', () => {
    const db = oldDb();
    ensureAccountPolicySchema(db);
    const cols = (db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('status');
    expect(cols).toContain('is_instance_admin');
    expect(cols).toContain('last_login_at');
    expect(isInstanceInitialized(db)).toBe(true);
  });

  it('backfills the main-agent owner as the single instance administrator', () => {
    const db = oldDb();
    ensureAccountPolicySchema(db);
    expect(backfillInstanceAdmin(db, 'main_agent')).toBe(true);
    const admins = db.prepare('SELECT id FROM users WHERE is_instance_admin = 1').all() as Array<{ id: string }>;
    expect(admins.map((r) => r.id)).toEqual(['u-owner']);
  });

  it('consumes an invite exactly once and rejects revoked/expired ones', () => {
    const db = oldDb();
    ensureAccountPolicySchema(db);
    const invite = createAccountInvite(db, 'u-owner');
    expect(checkAccountInvite(db, invite.code).ok).toBe(true);
    expect(claimAccountInvite(db, invite.id, 'u-new')).toBe(true);
    expect(claimAccountInvite(db, invite.id, 'u-new2')).toBe(false);
    expect(checkAccountInvite(db, invite.code).code).toBe('INVITE_USED');

    const revoked = createAccountInvite(db, 'u-owner');
    expect(revokeAccountInvite(db, revoked.id, 'u-owner')).toBe(true);
    expect(checkAccountInvite(db, revoked.code).code).toBe('INVITE_REVOKED');

    const expired = createAccountInvite(db, 'u-owner', 1);
    db.prepare('UPDATE account_invites SET expires_at = ? WHERE id = ?').run(Date.now() - 1, expired.id);
    expect(checkAccountInvite(db, expired.code).code).toBe('INVITE_EXPIRED');
  });
});
