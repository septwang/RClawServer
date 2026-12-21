import { runProjectTool } from '../../utils/projectService.js';

export async function execute(args: any) {
  return await runProjectTool('project_assignment_management', args || {});
}

export const metadata = {
  name: 'project_assignment_management',
  description: 'Manage assignments inside a Project milestone: add, update, delete, reassign. An assignment belongs to one milestone (or backlog) and may have one assignee Agent who is a non-viewer participant. Supports sub-assignments via parent_assignment_id.',
  parameters: [
    { name: 'project_id', type: 'string', required: true, description: 'Project id' },
    { name: 'action', type: 'string', required: true, description: 'add | update | delete' },
    { name: 'assignment_id', type: 'string', required: false, description: 'Assignment id for update / delete' },
    { name: 'milestone_id', type: 'string', required: false, description: 'Milestone id; null for backlog (not under a milestone)' },
    { name: 'parent_assignment_id', type: 'string', required: false, description: 'Parent assignment id for subtask breakdown' },
    { name: 'title', type: 'string', required: false, description: 'Assignment title (required for add)' },
    { name: 'description', type: 'string', required: false, description: 'Optional assignment description' },
    { name: 'status', type: 'string', required: false, description: 'pending | in_progress | blocked | completed | cancelled' },
    { name: 'assignee_agent_id', type: 'string', required: false, description: 'Agent to assign; null = unassigned. Must be owner/manager/editor (not viewer)' },
    { name: 'sort_order', type: 'number', required: false, description: 'Sort order' },
  ],
  returns: {
    add_or_update: '{ assignment }',
    delete: '{ deleted: boolean }',
    error: 'string - on failure',
    code: 'string - error code',
  },
  tags: ['project', 'assignment', 'task', 'assignee', 'management'],
};
