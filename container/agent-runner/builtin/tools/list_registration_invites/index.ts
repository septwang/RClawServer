import { runAccountInviteTool } from '../../utils/accountInviteService.js';

export async function execute(args: any) {
  const status = String(args?.status ?? 'all').trim();
  return await runAccountInviteTool('account_invite_list', { status });
}

export const metadata = {
  name: 'list_registration_invites',
  description: 'Only the main Agent can call. List registration invite metadata and status. Never returns the plaintext invite code. Use it to find an invite id before revoking.',
  parameters: [
    { name: 'status', type: 'string', required: false, description: 'all | pending | used (default all; revoked/expired invites are not returned)' },
  ],
  returns: '{ invites: [{ id, note, status, createdAt, expiresAt, usedAt, revokedAt }] }, or { error, code }',
  tags: ['account', 'invite', 'registration', 'list'],
};
