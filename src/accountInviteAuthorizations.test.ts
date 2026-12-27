import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureAccountPolicySchema } from './channels/internalUtils/accountPolicy.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rclaw-invite-auth-'));
process.env.STORE_DIR = dir;

let auth: typeof import('./accountInviteAuthorizations.js');
let dbmod: typeof import('./db.js');
let ipcmod: typeof import('./accountInviteIpc.js');

function makeOwner() {
  const db = new Database(path.join(dir, 'local-users.db'));
  db.prepare(`INSERT INTO users (id, email, name, wizard_data, created_at) VALUES ('owner', 'owner@example.com', 'Owner', '{}', ?)`)
    .run(Date.now());
  db.prepare('UPDATE users SET is_instance_admin = 1, status = ? WHERE id = ?').run('active', 'owner');
  db.close();
}

beforeAll(async () => {
  const db = new Database(path.join(dir, 'local-users.db'));
  db.exec(`CREATE TABLE users (
    id TEXT PRIMARY KEY, email TEXT, name TEXT, password_hash TEXT, role TEXT,
    created_at INTEGER, init_step INTEGER, wizard_data TEXT
  )`);
  ensureAccountPolicySchema(db);
  db.close();
  makeOwner();
  auth = await import('./accountInviteAuthorizations.js');
  dbmod = await import('./db.js');
  dbmod._initTestDatabase();
  ipcmod = await import('./accountInviteIpc.js');
});

afterAll(() => {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('account invite authorizations', () => {
  it('creates an invite only after the owner accepts', () => {
    const pending = auth.createInviteAuthorization({
      kind: 'create', note: '给小明', actorAgentId: 'main', requesterAgentId: 'other-agent', requesterAccountId: 'other',
      ownerAccountId: 'owner', sourceGroup: 'main', sourceType: 'other_account_agent', sourceMessageId: 'm1',
    });
    expect(auth.listPendingInviteAuthorizations('owner').map((r) => r.id)).toContain(pending.id);
    expect(auth.listInvitesForAgent('owner')).toHaveLength(0);

    const result = auth.respondInviteAuthorization(pending.id, 'owner', 'accept');
    expect(result.result?.code).toMatch(/^rclaw_inv_/);
    expect(auth.listInvitesForAgent('owner')).toHaveLength(1);
    const stored = auth.getInviteAuthorization(pending.id)!;
    expect(stored.status).toBe('approved');
    expect(JSON.stringify(stored)).not.toContain(result.result!.code);
    expect(auth.listPendingInviteAuthorizations('owner')).toHaveLength(0);
  });

  it('decline does not create an invite', () => {
    const pending = auth.createInviteAuthorization({
      kind: 'create', note: '拒绝我', actorAgentId: 'main', requesterAgentId: 'other-agent', requesterAccountId: 'other',
      ownerAccountId: 'owner', sourceGroup: 'main', sourceType: 'other_account_agent',
    });
    const before = auth.listInvitesForAgent('owner').length;
    const result = auth.respondInviteAuthorization(pending.id, 'owner', 'decline');
    expect(result.authorization.status).toBe('rejected');
    expect(auth.listInvitesForAgent('owner').length).toBe(before);
    expect(() => auth.respondInviteAuthorization(pending.id, 'owner', 'accept')).toThrow(/已经处理/);
  });

  it('only the owner account can respond', () => {
    const pending = auth.createInviteAuthorization({
      kind: 'create', note: '权限', actorAgentId: 'main', requesterAgentId: 'other-agent', requesterAccountId: 'other',
      ownerAccountId: 'owner', sourceGroup: 'main', sourceType: 'other_account_agent',
    });
    expect(() => auth.respondInviteAuthorization(pending.id, 'not-owner', 'accept')).toThrow(/只有主账号主人/);
  });

  it("stops only the current chat's pending invite authorizations", () => {
    const a = auth.createInviteAuthorization({
      kind: 'create', note: 'chat a', actorAgentId: 'chat-a', requesterAgentId: 'other-agent', requesterAccountId: 'other',
      ownerAccountId: 'owner', sourceGroup: 'main', sourceType: 'other_account_agent',
    });
    const b = auth.createInviteAuthorization({
      kind: 'create', note: 'chat b', actorAgentId: 'chat-b', requesterAgentId: 'other-agent', requesterAccountId: 'other',
      ownerAccountId: 'owner', sourceGroup: 'main', sourceType: 'other_account_agent',
    });
    const withdrawn = auth.cancelPendingInviteAuthorizationsForChat('chat-a');
    expect(withdrawn.count).toBe(1);
    expect(withdrawn.ownerAccountIds).toEqual(['owner']);
    expect(auth.getInviteAuthorization(a.id)?.status).toBe('cancelled');
    expect(auth.getInviteAuthorization(b.id)?.status).toBe('pending');
    expect(() => auth.respondInviteAuthorization(a.id, 'owner', 'accept')).toThrow(/已经处理/);
    expect(auth.listInvitesForAgent('owner').filter((i) => i.note === 'chat a')).toHaveLength(0);
  });

  it('does not return revoked or expired invites to the agent list', () => {
    const revoked = auth.createAgentInvite('owner', '作废不返回');
    auth.revokeAgentInvite('owner', revoked.id, 'main');
    expect(auth.listInvitesForAgent('owner').some((i) => i.id === revoked.id)).toBe(false);
    expect(auth.listInvitesForAgent('owner', 'revoked')).toHaveLength(0);
    expect(auth.getInviteForAgent(revoked.id, 'owner')?.status).toBe('revoked');
  });

  it('revoke authorization revokes only after acceptance', () => {
    const invite = auth.createAgentInvite('owner', '待撤销');
    const pending = auth.createInviteAuthorization({
      kind: 'revoke', note: invite.id, targetInviteId: invite.id, actorAgentId: 'main', requesterAgentId: 'other-agent',
      requesterAccountId: 'other', ownerAccountId: 'owner', sourceGroup: 'main', sourceType: 'other_account_agent',
    });
    expect(auth.getInviteForAgent(invite.id, 'owner')?.status).toBe('pending');
    const result = auth.respondInviteAuthorization(pending.id, 'owner', 'accept');
    expect(result.result?.id).toBe(invite.id);
    expect(auth.getInviteForAgent(invite.id, 'owner')?.status).toBe('revoked');
    expect(() => auth.revokeAgentInvite('owner', invite.id, 'main')).toThrow(/已经撤销/);
  });
});

describe('invite request source classification', () => {
  const groups = {
    main: { folder: 'main-folder', isMain: true },
    'same-agent': { folder: 'same-folder' },
    'other-agent': { folder: 'other-folder' },
  };

  function setLatestMessage(sender: string) {
    const db = dbmod.getDatabase();
    dbmod.storeChatMetadata('main', String(Date.now()), 'main', 'test', false);
    db.prepare('DELETE FROM messages').run();
    db.prepare(`INSERT INTO messages (id, chat_jid, sender, sender_name, content, type, timestamp, is_from_me, is_bot_message, seq, agent_status)
      VALUES ('msg-source', 'main', ?, 'sender', 'hello', 'text', ?, 0, 0, 999999, 'pending')`)
      .run(sender, Date.now());
  }

  it('recognizes the owner account direct message as owner', () => {
    setLatestMessage('main');
    expect(auth.resolveInviteRequestSource('main', groups, 'owner').type).toBe('owner');
  });

  it('recognizes a same-account Agent as same_account_agent', () => {
    const user = new Database(path.join(dir, 'local-users.db'));
    const row = user.prepare('SELECT wizard_data FROM users WHERE id = ?').get('owner') as { wizard_data: string };
    const wizard = JSON.parse(row.wizard_data || '{}');
    wizard.agents = { ...(wizard.agents || {}), 'same-agent': {} };
    user.prepare('UPDATE users SET wizard_data = ? WHERE id = ?').run(JSON.stringify(wizard), 'owner');
    user.close();
    setLatestMessage('same-folder');
    expect(auth.resolveInviteRequestSource('main', groups, 'owner').type).toBe('same_account_agent');
  });

  it('recognizes another account Agent as other_account_agent', () => {
    const user = new Database(path.join(dir, 'local-users.db'));
    user.prepare('INSERT OR IGNORE INTO users (id, email, name, wizard_data, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('other', 'other@example.com', 'Other', JSON.stringify({ agents: { 'other-agent': {} } }), Date.now());
    user.close();
    setLatestMessage('other-folder');
    const source = auth.resolveInviteRequestSource('main', groups, 'owner');
    expect(source.type).toBe('other_account_agent');
    expect(source.accountId).toBe('other');
  });

  it('reuses the IPC request id so the owner-response filename matches what the tool waits for', () => {
    const user = new Database(path.join(dir, 'local-users.db'));
    user.prepare('INSERT OR IGNORE INTO users (id, email, name, wizard_data, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('other', 'other@example.com', 'Other', JSON.stringify({ agents: { 'other-agent': {} } }), Date.now());
    user.close();
    setLatestMessage('other-folder');
    const requestId = 'account_invite_create_regression_001';
    const outcome = ipcmod.handleAccountInviteIpcRequest(
      { id: requestId, type: 'account_invite_create', args: { note: '给跨账号 Agent 的邀请码' } },
      { actorAgentId: 'main', sourceGroup: 'main-folder', isMain: true, registeredGroups: groups },
    );
    expect(outcome.pending).toBe(true);
    if (outcome.pending) expect(outcome.authorizationId).toBe(requestId);
    expect(auth.getInviteAuthorization(requestId)).not.toBeNull();
    auth.respondInviteAuthorization(requestId, 'owner', 'decline');
  });

  it('returns unknown when there is no source message', () => {
    dbmod.getDatabase().prepare('DELETE FROM messages').run();
    expect(auth.resolveInviteRequestSource('main', groups, 'owner').type).toBe('unknown');
  });
});

describe('invite tools main-agent gate', () => {
  const context = {
    actorAgentId: 'not-main', sourceGroup: 'not-main-folder', isMain: false,
    registeredGroups: { main: { folder: 'main-folder', isMain: true }, 'not-main': { folder: 'not-main-folder' } },
  };
  it('rejects list/create/revoke for non-main Agents', () => {
    for (const type of ['account_invite_list', 'account_invite_create', 'account_invite_revoke']) {
      const outcome = ipcmod.handleAccountInviteIpcRequest({ type, args: { note: 'x', inviteId: 'x' } }, context);
      expect(outcome.pending).toBe(false);
      if (!outcome.pending) {
        expect(outcome.response.ok).toBe(false);
        if (!outcome.response.ok) expect(outcome.response.error.code).toBe('NOT_MAIN_AGENT');
      }
    }
  });
  it('requires a non-empty note for the main Agent', () => {
    const outcome = ipcmod.handleAccountInviteIpcRequest(
      { type: 'account_invite_create', args: { note: '   ' } },
      { ...context, actorAgentId: 'main', sourceGroup: 'main-folder', isMain: true },
    );
    expect(outcome.pending).toBe(false);
    if (!outcome.pending) {
      expect(outcome.response.ok).toBe(false);
      if (!outcome.response.ok) expect(outcome.response.error.code).toBe('NOTE_REQUIRED');
    }
  });
});
