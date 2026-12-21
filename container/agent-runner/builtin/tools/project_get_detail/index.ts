import { runProjectTool } from '../../utils/projectService.js';

export async function execute(args: any) {
  return await runProjectTool('project_get_detail', args || {});
}

export const metadata = {
  name: 'project_get_detail',
  description: 'Get the current state of one Project by id: project fields, members, milestones with assignments, assignment_progress and overall progress. Returns current state only, no event history.',
  parameters: [
    { name: 'project_id', type: 'string', required: true, description: 'Project id from project_search' },
  ],
  returns: {
    project: 'Project',
    role: 'owner|manager|editor|viewer',
    members: 'Member[] including owner with role caller',
    milestones: 'Milestone[] each with assignments and assignment_progress',
    backlog_assignments: 'Assignment[] without a milestone',
    progress: 'ProjectProgress (based on milestone status)',
    invitations: 'Invitation[] for manager/owner only',
  },
  tags: ['project', 'detail', 'read', 'management'],
};
