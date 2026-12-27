/**
 * 注册邀请码授权路由（主账号主人）。
 *
 * GET  /pending          待确认的跨账号邀请码工具授权
 * POST /:id/respond      同意/拒绝；同意才真正创建或撤销邀请码
 *
 * 认证：全局 authMiddleware 已挂好 req.user。
 */
import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../../logger.js';
import { DATA_DIR } from '../../config.js';
import {
  AccountInviteAuthorizationError,
  getInviteAuthorization,
  isInstanceAdminAccount,
  listPendingInviteAuthorizations,
  respondInviteAuthorization,
} from '../../accountInviteAuthorizations.js';
import { notifyAccountInviteAuthorizationsChanged } from './websocketHandler.js';

const router = Router();

function currentUserId(req: any): string {
  return typeof req?.user?.id === 'string' ? req.user.id : '';
}

function sendError(res: any, err: unknown): any {
  if (err instanceof AccountInviteAuthorizationError) {
    return res.status(err.status).json({ error: err.message, code: err.code });
  }
  logger.error({ err }, 'Account invite authorization request failed');
  return res.status(500).json({ error: 'Account invite authorization request failed', code: 'ACCOUNT_INVITE_AUTHORIZATION_INTERNAL_ERROR' });
}

function writeAgentResponse(authorization: any, response: any): boolean {
  try {
    const dir = path.join(DATA_DIR, 'ipc', authorization.source_group, 'account_invite', 'responses');
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, `${authorization.id}.json`);
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ id: authorization.id, ...response }, null, 2), 'utf-8');
    fs.renameSync(tmp, target);
    return true;
  } catch (err) {
    logger.error({ err, authorizationId: authorization.id }, 'Failed to write account invite authorization response to agent IPC');
    return false;
  }
}

function publicAuthorization(row: any): any {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    note: row.note,
    target_invite_id: row.target_invite_id,
    target_invite_note: row.target_invite_note,
    requester_agent_name: row.requester_agent_name,
    requester_account_name: row.requester_account_name,
    requester_account_email: row.requester_account_email,
    chatJid: row.actor_agent_id,
    created_at: row.created_at,
    decided_at: row.decided_at,
  };
}

function notifyOwner(userId: string): void {
  try { notifyAccountInviteAuthorizationsChanged(userId); }
  catch (err) { logger.warn({ err, userId }, 'Failed to notify account invite authorization change'); }
}

router.get('/pending', (req: any, res: any) => {
  const userId = currentUserId(req);
  if (!userId) return res.status(401).json({ error: 'Not authenticated', code: 'AUTH_UNAUTHENTICATED' });
  try {
    if (!isInstanceAdminAccount(userId)) return res.status(403).json({ error: 'Only the main account owner can view invite authorizations', code: 'ACCOUNT_INVITE_AUTHORIZATION_FORBIDDEN' });
    // 只返回授权卡片需要的数据，不回传内部 source group / message id。
    const authorizations = listPendingInviteAuthorizations(userId).map(publicAuthorization);
    return res.json({ authorizations });
  } catch (err) {
    return sendError(res, err);
  }
});

router.post('/:id/respond', (req: any, res: any) => {
  const userId = currentUserId(req);
  if (!userId) return res.status(401).json({ error: 'Not authenticated', code: 'AUTH_UNAUTHENTICATED' });
  const id = String(req.params.id || '');
  const decision = req.body?.decision;
  if (decision !== 'accept' && decision !== 'decline') {
    return res.status(400).json({ error: 'decision must be accept or decline', code: 'ACCOUNT_INVITE_AUTHORIZATION_INVALID_DECISION' });
  }
  try {
    if (!isInstanceAdminAccount(userId)) return res.status(403).json({ error: 'Only the main account owner can respond to invite authorizations', code: 'ACCOUNT_INVITE_AUTHORIZATION_FORBIDDEN' });

    // 先取原始行；respond 会在事务中创建/撤销邀请码并推进状态。
    const before = getInviteAuthorization(id);
    if (!before) return res.status(404).json({ error: '授权请求不存在', code: 'ACCOUNT_INVITE_AUTHORIZATION_NOT_FOUND' });
    const decided = respondInviteAuthorization(id, userId, decision);
    const authorization = decided.authorization;

    let response: any;
    if (decision === 'accept') {
      response = authorization.kind === 'create'
        ? { ok: true, result: { invite: { id: decided.result!.id, code: decided.result!.code, expiresAt: decided.result!.expiresAt } } }
        : { ok: true, result: { revoked: true, inviteId: decided.result!.id } };
    } else {
      response = { ok: false, error: { code: 'USER_DENIED', message: '用户拒绝了该操作' } };
    }
    const ipcWritten = writeAgentResponse(authorization, response);
    notifyOwner(userId);
    logger.info(
      { authorizationId: id, actorAgentId: authorization.actor_agent_id, ownerUserId: userId, decision, kind: authorization.kind, ipcWritten },
      'Account invite authorization decided'
    );
    // 不把 code / 响应细节返回给浏览器，工具调用会收到结果。
    return res.json({ authorization: publicAuthorization(authorization), ipcNotified: ipcWritten });
  } catch (err) {
    return sendError(res, err);
  }
});

export default router;
