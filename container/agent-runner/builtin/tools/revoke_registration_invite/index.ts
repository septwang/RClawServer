import { runAccountInviteTool } from '../../utils/accountInviteService.js';

export async function execute(args: any) {
  const inviteId = String(args?.inviteId ?? '').trim();
  if (!inviteId) return { error: 'inviteId is required', code: 'INVITE_ID_REQUIRED' };
  return await runAccountInviteTool('account_invite_revoke', { inviteId });
}

export const metadata = {
  name: 'revoke_registration_invite',
  description: 'Only the main Agent can call. Revoke an unused registration invite by inviteId. Cross-account requests block on the owner authorization card; used/revoked/expired invites cannot be revoked.',
  parameters: [
    { name: 'inviteId', type: 'string', required: true, description: 'Invite id from list_registration_invites or invite creation result' },
  ],
  returns: '{ revoked: true, inviteId }, or { error, code }',
  tags: ['account', 'invite', 'registration', 'revoke'],
};
