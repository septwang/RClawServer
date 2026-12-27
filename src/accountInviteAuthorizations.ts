/**
 * 注册邀请码授权（跨账号 Agent 请求）。
 *
 * 主 Agent 调邀请码工具时，如果请求来源不是主人本人 / 同账号 Agent，
 * 宿主在这里创建一条 pending 授权；SDK 通过 HTTP 把它展示成授权卡片，
 * 主人点同意后事务内真正创建或撤销邀请码，并把响应写回等待中的工具。
 *
 * 明文邀请码只在 createAccountInvite 的返回值中出现，不写这个表、不写日志。
 */
import crypto from 'node:crypto';
import path from 'node:path';
import Database from 'better-sqlite3';
import { STORE_DIR } from './config.js';
import { getDatabase } from './db.js';
import { logger } from './logger.js';
import {
  ACCOUNT_INVITE_TTL_MS,
  createAccountInvite,
  revokeAccountInvite,
  ensureAccountPolicySchema,
} from './channels/internalUtils/accountPolicy.js';
import { getAgentOwnerDirectory } from './channels/handlers/agents/shared/utils.js';
import { resolveAgentName } from './agent-name.js';

const USER_DB_PATH = path.join(STORE_DIR, 'local-users.db');

export type InviteAuthorizationKind = 'create' | 'revoke';
export type InviteAuthorizationStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';
export type InviteSourceType = 'owner' | 'same_account_agent' | 'other_account_agent' | 'unknown';

export class AccountInviteAuthorizationError extends Error {
  status: number;
  code: string;
  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'AccountInviteAuthorizationError';
    this.code = code;
    this.status = status;
  }
}

export interface AccountInviteAuthorizationRow {
  id: string;
  kind: InviteAuthorizationKind;
  status: InviteAuthorizationStatus;
  note: string;
  target_invite_id: string | null;
  actor_agent_id: string;
  requester_agent_id: string;
  requester_account_id: string | null;
  owner_account_id: string;
  source_group: string;
  source_type: string;
  source_message_id: string | null;
  created_at: number;
  decided_at: number | null;
  decided_by_user_id: string | null;
  result_invite_id: string | null;
}

export interface MainAccount {
  id: string;
  status: string;
}

export interface InviteSourceInfo {
  type: InviteSourceType;
  agentId: string;
  accountId: string | null;
  messageId: string | null;
}

function openUserDb(): Database.Database {
  const db = new Database(USER_DB_PATH);
  ensureAccountPolicySchema(db);
  return db;
}

export function getMainAccount(db?: Database.Database): MainAccount | null {
  const own = !db;
  const conn = db || openUserDb();
  try {
    const row = conn.prepare(
      "SELECT id, COALESCE(status, 'active') AS status FROM users WHERE is_instance_admin = 1 ORDER BY created_at ASC LIMIT 1"
    ).get() as MainAccount | undefined;
    return row || null;
  } finally {
    if (own) conn.close();
  }
}

export function isInstanceAdminAccount(userId: string): boolean {
  const db = openUserDb();
  try {
    const row = db.prepare('SELECT is_instance_admin FROM users WHERE id = ?').get(userId) as { is_instance_admin?: number } | undefined;
    return Number(row?.is_instance_admin || 0) === 1;
  } finally {
    db.close();
  }
}

export function getSourceMessage(mainAgentId: string): { id: string; sender: string } | null {
  try {
    const db = getDatabase();
    const row = db.prepare(
      `SELECT id, sender FROM messages
       WHERE chat_jid = ? AND COALESCE(is_bot_message, 0) = 0
         AND COALESCE(agent_status, '') <> 'cancelled'
       ORDER BY CAST(COALESCE(seq, 0) AS INTEGER) DESC LIMIT 1`
    ).get(mainAgentId) as { id: string; sender: string } | undefined;
    return row || null;
  } catch (err) {
    logger.warn({ err, mainAgentId }, 'Failed to read latest source message for invite authorization');
    return null;
  }
}

/**
 * 判定本轮请求来源。只信宿主消息表，不信工具参数里自报的身份。
 * 普通用户消息的 sender 是 chat_jid；其他 Agent 消息的 sender 是发送方 group folder。
 */
export function resolveInviteRequestSource(
  mainAgentId: string,
  registeredGroups: Record<string, { folder?: string; isMain?: boolean }>,
  mainAccountId: string,
): InviteSourceInfo {
  const msg = getSourceMessage(mainAgentId);
  if (!msg) return { type: 'unknown', agentId: '', accountId: null, messageId: null };
  if (msg.sender === mainAgentId) {
    return { type: 'owner', agentId: mainAgentId, accountId: mainAccountId, messageId: msg.id };
  }
  let sourceAgentId = registeredGroups[msg.sender] ? msg.sender : '';
  if (!sourceAgentId) {
    const found = Object.entries(registeredGroups).find(([, g]) => g.folder === msg.sender);
    if (found) sourceAgentId = found[0];
  }
  if (!sourceAgentId) {
    return { type: 'unknown', agentId: msg.sender, accountId: null, messageId: msg.id };
  }
  try {
    const owner = getAgentOwnerDirectory()[sourceAgentId];
    if (!owner) return { type: 'unknown', agentId: sourceAgentId, accountId: null, messageId: msg.id };
    return {
      type: owner.accountId === mainAccountId ? 'same_account_agent' : 'other_account_agent',
      agentId: sourceAgentId,
      accountId: owner.accountId,
      messageId: msg.id,
    };
  } catch (err) {
    logger.warn({ err, sourceAgentId }, 'Failed to resolve source account for invite authorization');
    return { type: 'unknown', agentId: sourceAgentId, accountId: null, messageId: msg.id };
  }
}

export function createInviteAuthorization(input: {
  /** 调用方 IPC requestId。必须等于工具正在等待响应文件的名字。 */
  id?: string;
  kind: InviteAuthorizationKind;
  note: string;
  targetInviteId?: string | null;
  actorAgentId: string;
  requesterAgentId: string;
  requesterAccountId?: string | null;
  ownerAccountId: string;
  sourceGroup: string;
  sourceType: string;
  sourceMessageId?: string | null;
}): AccountInviteAuthorizationRow {
  const db = openUserDb();
  const id = input.id || `aia_${crypto.randomUUID()}`;
  try {
    db.prepare(
      `INSERT INTO account_invite_authorizations
       (id, kind, status, note, target_invite_id, actor_agent_id, requester_agent_id,
        requester_account_id, owner_account_id, source_group, source_type, source_message_id, created_at)
       VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      input.kind,
      input.note,
      input.targetInviteId || null,
      input.actorAgentId,
      input.requesterAgentId || '',
      input.requesterAccountId || null,
      input.ownerAccountId,
      input.sourceGroup,
      input.sourceType,
      input.sourceMessageId || null,
      Date.now()
    );
    return db.prepare('SELECT * FROM account_invite_authorizations WHERE id = ?').get(id) as AccountInviteAuthorizationRow;
  } finally {
    db.close();
  }
}

export function getInviteAuthorization(id: string): AccountInviteAuthorizationRow | null {
  const db = openUserDb();
  try {
    return (db.prepare('SELECT * FROM account_invite_authorizations WHERE id = ?').get(id) as AccountInviteAuthorizationRow | undefined) || null;
  } finally {
    db.close();
  }
}

export function listPendingInviteAuthorizations(ownerAccountId: string): Array<AccountInviteAuthorizationRow & {
  requester_agent_name?: string;
  requester_account_name?: string;
  requester_account_email?: string;
  target_invite_note?: string;
}> {
  const db = openUserDb();
  try {
    const rows = db.prepare(
      "SELECT * FROM account_invite_authorizations WHERE owner_account_id = ? AND status = 'pending' ORDER BY created_at DESC"
    ).all(ownerAccountId) as AccountInviteAuthorizationRow[];
    const dir = getAgentOwnerDirectory();
    return rows.map((row) => {
      const owner = row.requester_agent_id ? dir[row.requester_agent_id] : undefined;
      let targetInviteNote = '';
      if (row.target_invite_id) {
        const target = db.prepare('SELECT note FROM account_invites WHERE id = ?').get(row.target_invite_id) as { note?: string } | undefined;
        targetInviteNote = target?.note || '';
      }
      return {
        ...row,
        requester_agent_name: resolveAgentName(row.requester_agent_id || ''),
        requester_account_name: owner?.accountName || '',
        requester_account_email: owner?.accountEmail || '',
        target_invite_note: targetInviteNote,
      };
    });
  } finally {
    db.close();
  }
}

export type AccountInviteStatus = 'pending' | 'used' | 'revoked' | 'expired';

function inviteStatus(row: { used_at: number | null; revoked_at: number | null; expires_at: number }): AccountInviteStatus {
  if (row.revoked_at) return 'revoked';
  if (row.used_at) return 'used';
  if (row.expires_at <= Date.now()) return 'expired';
  return 'pending';
}

export interface AgentVisibleInvite {
  id: string;
  note: string;
  status: AccountInviteStatus;
  createdAt: number;
  expiresAt: number;
  usedAt: number | null;
  revokedAt: number | null;
}

export function listInvitesForAgent(ownerAccountId: string, status?: string): AgentVisibleInvite[] {
  const db = openUserDb();
  try {
    const rows = db.prepare(
      'SELECT id, note, created_at, expires_at, used_at, revoked_at FROM account_invites WHERE created_by = ? ORDER BY created_at DESC'
    ).all(ownerAccountId) as Array<{
      id: string; note: string | null; created_at: number; expires_at: number; used_at: number | null; revoked_at: number | null;
    }>;
    const wanted = status && status !== 'all' ? status : '';
    return rows
      .map((row) => ({
        id: row.id,
        note: row.note || '',
        status: inviteStatus(row),
        createdAt: row.created_at,
        expiresAt: row.expires_at,
        usedAt: row.used_at,
        revokedAt: row.revoked_at,
      }))
      // 作废（revoked / expired）不再返回给 Agent —— 与 Console 列表一致；DB 行仍保留做注册校验。
      .filter((row) => row.status === 'pending' || row.status === 'used')
      .filter((row) => !wanted || row.status === wanted);
  } finally {
    db.close();
  }
}

export function getInviteForAgent(inviteId: string, ownerAccountId: string): {
  id: string; note: string; status: AccountInviteStatus; created_by: string;
} | null {
  const db = openUserDb();
  try {
    const row = db.prepare(
      'SELECT id, note, used_at, revoked_at, expires_at, created_by FROM account_invites WHERE id = ?'
    ).get(inviteId) as { id: string; note: string | null; used_at: number | null; revoked_at: number | null; expires_at: number; created_by: string } | undefined;
    if (!row || row.created_by !== ownerAccountId) return null;
    return { id: row.id, note: row.note || '', status: inviteStatus(row), created_by: row.created_by };
  } finally {
    db.close();
  }
}

export function createAgentInvite(ownerAccountId: string, note: string): { id: string; code: string; expiresAt: number } {
  const db = openUserDb();
  try {
    return createAccountInvite(db, ownerAccountId, ACCOUNT_INVITE_TTL_MS, note);
  } finally {
    db.close();
  }
}

export function revokeAgentInvite(ownerAccountId: string, inviteId: string, actorAgentId: string): { id: string } {
  const db = openUserDb();
  try {
    const row = db.prepare('SELECT id, used_at, revoked_at, expires_at, created_by FROM account_invites WHERE id = ?').get(inviteId) as {
      id: string; used_at: number | null; revoked_at: number | null; expires_at: number; created_by: string;
    } | undefined;
    if (!row || row.created_by !== ownerAccountId) throw new AccountInviteAuthorizationError('INVITE_NOT_FOUND', '邀请码不存在', 404);
    if (row.used_at) throw new AccountInviteAuthorizationError('INVITE_ALREADY_USED', '邀请码已经被使用，不能撤销', 409);
    if (row.revoked_at) throw new AccountInviteAuthorizationError('INVITE_ALREADY_REVOKED', '邀请码已经撤销过了', 409);
    if (row.expires_at <= Date.now()) throw new AccountInviteAuthorizationError('INVITE_EXPIRED', '邀请码已经过期', 410);
    if (!revokeAccountInvite(db, inviteId, `agent:${actorAgentId}`)) {
      throw new AccountInviteAuthorizationError('INVITE_REVOKE_FAILED', '撤销邀请码失败', 409);
    }
    return { id: inviteId };
  } finally {
    db.close();
  }
}

/**
 * 主账号主人接受 / 拒绝一条待授权邀请码请求。
 * 这里只做数据库事务；IPC 响应与 WS 刷新由 HTTP 路由负责。
 */
/** 用户点“停止”时：该聊天的待确认邀请码授权直接撤掉（不写工具结果）。 */
export function cancelPendingInviteAuthorizationsForChat(chatJid: string): { count: number; ownerAccountIds: string[] } {
  const db = openUserDb();
  try {
    const rows = db.prepare(
      "SELECT id, owner_account_id FROM account_invite_authorizations WHERE actor_agent_id = ? AND status = 'pending'"
    ).all(chatJid) as Array<{ id: string; owner_account_id: string }>;
    if (rows.length === 0) return { count: 0, ownerAccountIds: [] };
    const stmt = db.prepare(
      "UPDATE account_invite_authorizations SET status = 'cancelled', decided_at = ? WHERE id = ? AND status = 'pending'"
    );
    let count = 0;
    const now = Date.now();
    for (const row of rows) {
      const r = stmt.run(now, row.id);
      if (r.changes === 1) count++;
    }
    return { count, ownerAccountIds: [...new Set(rows.map((r) => r.owner_account_id))] };
  } finally {
    db.close();
  }
}

export function respondInviteAuthorization(
  id: string,
  userId: string,
  decision: 'accept' | 'decline'
): { authorization: AccountInviteAuthorizationRow; result?: { id: string; code?: string; expiresAt?: number } } {
  const db = openUserDb();
  try {
    const row = db.prepare('SELECT * FROM account_invite_authorizations WHERE id = ?').get(id) as AccountInviteAuthorizationRow | undefined;
    if (!row) throw new AccountInviteAuthorizationError('INVITE_AUTHORIZATION_NOT_FOUND', '授权请求不存在', 404);
    if (row.owner_account_id !== userId) throw new AccountInviteAuthorizationError('INVITE_AUTHORIZATION_FORBIDDEN', '只有主账号主人可以处理该授权', 403);
    if (row.status !== 'pending') throw new AccountInviteAuthorizationError('INVITE_AUTHORIZATION_NOT_PENDING', '该授权请求已经处理过了', 409);

    const resolveInviteResult = (): { id: string; code?: string; expiresAt?: number } | undefined => {
      if (decision === 'decline') return undefined;
      if (row.kind === 'create') {
        return createAccountInvite(db, userId, ACCOUNT_INVITE_TTL_MS, row.note);
      }
      if (row.kind !== 'revoke' || !row.target_invite_id) {
        throw new AccountInviteAuthorizationError('INVITE_NOT_FOUND', '原邀请码不存在', 404);
      }
      const target = db.prepare('SELECT id, used_at, revoked_at, expires_at, created_by FROM account_invites WHERE id = ?').get(row.target_invite_id) as {
        id: string; used_at: number | null; revoked_at: number | null; expires_at: number; created_by: string;
      } | undefined;
      if (!target || target.created_by !== userId) throw new AccountInviteAuthorizationError('INVITE_NOT_FOUND', '邀请码不存在', 404);
      if (target.used_at) throw new AccountInviteAuthorizationError('INVITE_ALREADY_USED', '邀请码已经被使用，不能撤销', 409);
      if (target.revoked_at) throw new AccountInviteAuthorizationError('INVITE_ALREADY_REVOKED', '邀请码已经撤销过了', 409);
      if (target.expires_at <= Date.now()) throw new AccountInviteAuthorizationError('INVITE_EXPIRED', '邀请码已经过期', 410);
      if (!revokeAccountInvite(db, target.id, `agent:${row.actor_agent_id}`)) {
        throw new AccountInviteAuthorizationError('INVITE_REVOKE_FAILED', '撤销邀请码失败', 409);
      }
      return { id: target.id };
    };

    const result = db.transaction(() => {
      // 事务内再检查一次 pending，避免重复点击/并发请求建出两个邀请码。
      const current = db.prepare('SELECT status FROM account_invite_authorizations WHERE id = ?').get(id) as { status: string } | undefined;
      if (!current || current.status !== 'pending') {
        throw new AccountInviteAuthorizationError('INVITE_AUTHORIZATION_NOT_PENDING', '该授权请求已经处理过了', 409);
      }
      const applyResult = resolveInviteResult();
      const now = Date.now();
      if (decision === 'accept') {
        const updated = db.prepare(
          "UPDATE account_invite_authorizations SET status = 'approved', decided_at = ?, decided_by_user_id = ?, result_invite_id = ? WHERE id = ? AND status = 'pending'"
        ).run(now, userId, applyResult?.id || null, id);
        if (updated.changes !== 1) throw new AccountInviteAuthorizationError('INVITE_AUTHORIZATION_NOT_PENDING', '该授权请求已经处理过了', 409);
      } else {
        const updated = db.prepare(
          "UPDATE account_invite_authorizations SET status = 'rejected', decided_at = ?, decided_by_user_id = ? WHERE id = ? AND status = 'pending'"
        ).run(now, userId, id);
        if (updated.changes !== 1) throw new AccountInviteAuthorizationError('INVITE_AUTHORIZATION_NOT_PENDING', '该授权请求已经处理过了', 409);
      }
      return applyResult;
    })();

    return {
      authorization: db.prepare('SELECT * FROM account_invite_authorizations WHERE id = ?').get(id) as AccountInviteAuthorizationRow,
      result,
    };
  } finally {
    db.close();
  }
}
