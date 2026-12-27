/**
 * 注册邀请码 Agent 工具 → 主程序 IPC handler。
 *
 * 身份来自调用方 IPC 目录（sourceGroup / actorAgentId / isMain），
 * 不接受容器在 args 里自报的主 Agent、账号或来源。
 */
import { logger } from './logger.js';
import {
  AccountInviteAuthorizationError,
  getInviteForAgent,
  getMainAccount,
  createAgentInvite,
  createInviteAuthorization,
  listInvitesForAgent,
  resolveInviteRequestSource,
  revokeAgentInvite,
} from './accountInviteAuthorizations.js';

export interface AccountInviteIpcContext {
  actorAgentId: string;
  sourceGroup: string;
  isMain: boolean;
  registeredGroups: Record<string, { folder?: string; isMain?: boolean }>;
}

export type AccountInviteIpcResponse =
  | { ok: true; result: any }
  | { ok: false; error: { code: string; message: string } };

export type AccountInviteIpcOutcome =
  | { pending: true; authorizationId: string; ownerAccountId: string }
  | { pending: false; response: AccountInviteIpcResponse };

function fail(code: string, message: string): AccountInviteIpcOutcome {
  return { pending: false, response: { ok: false, error: { code, message } } };
}

function ok(result: any): AccountInviteIpcOutcome {
  return { pending: false, response: { ok: true, result } };
}

function notifyOwner(ownerAccountId: string): void {
  void import('./channels/handlers/websocketHandler.js')
    .then((m) => m.notifyAccountInviteAuthorizationsChanged(ownerAccountId))
    .catch((err) => logger.warn({ err, ownerAccountId }, 'Failed to notify account invite authorization change'));
}

function sourceNeedsApproval(type: string): boolean {
  return type === 'other_account_agent' || type === 'unknown';
}

export function handleAccountInviteIpcRequest(
  req: any,
  context: AccountInviteIpcContext
): AccountInviteIpcOutcome {
  try {
    if (!req || typeof req !== 'object' || typeof req.type !== 'string') {
      return fail('ACCOUNT_INVITE_BAD_REQUEST', '无效的邀请码工具请求');
    }
    if (!context.isMain) {
      return fail('NOT_MAIN_AGENT', '你不是主 Agent，不能使用注册邀请码工具');
    }
    const mainAccount = getMainAccount();
    if (!mainAccount) return fail('NO_MAIN_ACCOUNT', '没有找到主账号');
    if (mainAccount.status !== 'active') return fail('MAIN_ACCOUNT_DISABLED', '主账号已停用，不能使用注册邀请码工具');

    const args = req.args && typeof req.args === 'object' ? req.args : {};

    if (req.type === 'account_invite_create') {
      const note = String(args.note ?? '').trim();
      if (!note) return fail('NOTE_REQUIRED', 'note 必填：请先确认这个邀请码给谁或用来做什么');
      if ([...note].length > 100) return fail('NOTE_TOO_LONG', 'note 不能超过 100 个字符');
      const source = resolveInviteRequestSource(context.actorAgentId, context.registeredGroups, mainAccount.id);
      if (sourceNeedsApproval(source.type)) {
        const authorization = createInviteAuthorization({
          id: req.id ? String(req.id) : undefined,
          kind: 'create',
          note,
          actorAgentId: context.actorAgentId,
          requesterAgentId: source.agentId,
          requesterAccountId: source.accountId,
          ownerAccountId: mainAccount.id,
          sourceGroup: context.sourceGroup,
          sourceType: source.type,
          sourceMessageId: source.messageId,
        });
        notifyOwner(mainAccount.id);
        logger.info(
          { inviteAuthorizationId: authorization.id, actorAgentId: context.actorAgentId, sourceType: source.type, action: 'account_invite.create.pending' },
          'Account invite creation awaits owner approval'
        );
        return { pending: true, authorizationId: authorization.id, ownerAccountId: mainAccount.id };
      }
      const created = createAgentInvite(mainAccount.id, note);
      logger.info(
        { inviteId: created.id, actorAgentId: context.actorAgentId, sourceType: source.type, action: 'account_invite.create' },
        'Registration invite created by main agent'
      );
      return ok({ invite: { id: created.id, code: created.code, expiresAt: created.expiresAt } });
    }

    if (req.type === 'account_invite_list') {
      const rawStatus = String(args.status ?? 'all').trim();
      const allowed = new Set(['all', 'pending', 'used']);
      if (!allowed.has(rawStatus)) return fail('ACCOUNT_INVITE_BAD_ARGUMENT', 'status 只能是 all / pending / used');
      return ok({ invites: listInvitesForAgent(mainAccount.id, rawStatus) });
    }

    if (req.type === 'account_invite_revoke') {
      const inviteId = String(args.inviteId ?? '').trim();
      if (!inviteId) return fail('INVITE_ID_REQUIRED', 'inviteId 必填');
      const invite = getInviteForAgent(inviteId, mainAccount.id);
      if (!invite) return fail('INVITE_NOT_FOUND', '邀请码不存在');
      if (invite.status === 'used') return fail('INVITE_ALREADY_USED', '邀请码已经被使用，不能撤销');
      if (invite.status === 'revoked') return fail('INVITE_ALREADY_REVOKED', '邀请码已经撤销过了');
      if (invite.status === 'expired') return fail('INVITE_EXPIRED', '邀请码已经过期');
      const source = resolveInviteRequestSource(context.actorAgentId, context.registeredGroups, mainAccount.id);
      if (sourceNeedsApproval(source.type)) {
        const authorization = createInviteAuthorization({
          id: req.id ? String(req.id) : undefined,
          kind: 'revoke',
          note: invite.note,
          targetInviteId: inviteId,
          actorAgentId: context.actorAgentId,
          requesterAgentId: source.agentId,
          requesterAccountId: source.accountId,
          ownerAccountId: mainAccount.id,
          sourceGroup: context.sourceGroup,
          sourceType: source.type,
          sourceMessageId: source.messageId,
        });
        notifyOwner(mainAccount.id);
        logger.info(
          { inviteAuthorizationId: authorization.id, actorAgentId: context.actorAgentId, sourceType: source.type, action: 'account_invite.revoke.pending' },
          'Account invite revocation awaits owner approval'
        );
        return { pending: true, authorizationId: authorization.id, ownerAccountId: mainAccount.id };
      }
      const revoked = revokeAgentInvite(mainAccount.id, inviteId, context.actorAgentId);
      logger.info(
        { inviteId, actorAgentId: context.actorAgentId, sourceType: source.type, action: 'account_invite.revoke' },
        'Registration invite revoked by main agent'
      );
      return ok({ revoked: true, inviteId: revoked.id });
    }

    return fail('ACCOUNT_INVITE_BAD_REQUEST', `未知的邀请码工具类型: ${String(req.type)}`);
  } catch (err) {
    if (err instanceof AccountInviteAuthorizationError) {
      return fail(err.code, err.message);
    }
    logger.error({ err }, 'Account invite IPC request failed');
    return fail('ACCOUNT_INVITE_INTERNAL_ERROR', '邀请码工具执行失败');
  }
}
