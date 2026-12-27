import { runAccountInviteTool } from '../../utils/accountInviteService.js';

export async function execute(args: any) {
  const note = String(args?.note ?? '').trim();
  if (!note) return { error: 'note is required: ask the user who/what this invite code is for', code: 'NOTE_REQUIRED' };
  return await runAccountInviteTool('account_invite_create', { note });
}

export const metadata = {
  name: 'create_registration_invite',
  description: 'Only the main Agent can call. Create a one-time 24-hour RClaw account registration invite code. The note parameter is required (who / what it is for); ask the user if unknown. Same-account Agent requests are created directly; other-account requests open a blocking authorization card for the owner.',
  parameters: [
    { name: 'note', type: 'string', required: true, description: 'Required note: who or what this registration invite code is for (1-100 chars)' },
  ],
  returns: '{ invite: { id, code, expiresAt } }, or { error, code }',
  tags: ['account', 'invite', 'registration', 'invite_code'],
};
