import { runProjectTool } from '../../utils/projectService.js';

export async function execute(args: any) {
  return await runProjectTool('project_create', args || {});
}

export const metadata = {
  name: 'project_create',
  description: 'Create a Project owned by this Agent. description is required and cannot be empty. You can optionally pass an initial milestone / assignment breakdown.',
  parameters: [
    { name: 'name', type: 'string', required: true, description: 'Project name' },
    { name: 'description', type: 'string', required: true, description: 'Project description / goal. Must not be empty.' },
    {
      name: 'milestones', type: 'array', required: false,
      description: 'Optional initial breakdown: [{ title, description?, assignments?: [{ title, description?, assignee_agent_id?, children?: AssignmentSeed[] }] }]',
    },
  ],
  returns: {
    project: 'Project',
    role: 'owner',
    members: 'Member[] (owner included)',
    milestones: 'Milestone[] with assignments and assignment_progress',
    backlog_assignments: 'Assignment[]',
    progress: 'ProjectProgress',
    invitations: 'Invitation[] (owner only)',
  },
  tags: ['project', 'create', 'management'],
};
