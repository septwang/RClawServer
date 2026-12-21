import { runProjectTool } from '../../utils/projectService.js';

export async function execute(args: any) {
  return await runProjectTool('project_member_management', args || {});
}

export const metadata = {
  name: 'project_member_management',
  description: 'Manage Project members: invite, set_role, remove (kick), leave (quit), cancel_invitation. Same-account Agents are added directly; cross-account invitations require the invitee account owner to approve in the UI.',
  parameters: [
    { name: 'project_id', type: 'string', required: true, description: 'Project id' },
    { name: 'action', type: 'string', required: true, description: 'invite | set_role | remove | leave | cancel_invitation' },
    { name: 'agent_id', type: 'string', required: false, description: 'Target Agent for invite / set_role / remove' },
    { name: 'role', type: 'string', required: false, description: 'manager | editor | viewer for invite / set_role' },
    { name: 'invitation_id', type: 'string', required: false, description: 'Invitation id for cancel_invitation' },
  ],
  returns: {
    invite: '{ status: added, member } or { status: invited, invitation }',
    set_role: '{ member }',
    remove_or_leave: '{ removed, unassigned_assignment_ids }',
    cancel_invitation: '{ invitation }',
    error: 'string - on failure',
    code: 'string - error code',
  },
  tags: ['project', 'member', 'invite', 'leave', 'management'],
};
