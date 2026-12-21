import { runProjectTool } from '../../utils/projectService.js';

export async function execute(args: any) {
  return await runProjectTool('project_transfer', args || {});
}

export const metadata = {
  name: 'project_transfer',
  description: 'Request to transfer Project ownership to another registered Agent. Only the current owner can call. The target must accept through their account owner before ownership changes; previous owner becomes manager after acceptance.',
  parameters: [
    { name: 'project_id', type: 'string', required: true, description: 'Project id' },
    { name: 'new_owner_agent_id', type: 'string', required: true, description: 'Any registered Agent to become the new owner' },
  ],
  returns: {
    status: 'pending',
    request: 'ProjectTransferRequest { id, project_id, from_owner_agent_id, to_agent_id, status, created_at, expires_at, ... }',
    error: 'string - on failure',
    code: 'string - error code',
  },
  tags: ['project', 'transfer', 'owner', 'management'],
};
