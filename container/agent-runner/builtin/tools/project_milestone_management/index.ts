import { runProjectTool } from '../../utils/projectService.js';

export async function execute(args: any) {
  return await runProjectTool('project_milestone_management', args || {});
}

export const metadata = {
  name: 'project_milestone_management',
  description: 'Manage Project milestones (display-level phases): add, update, delete. A milestone can contain multiple assignments for multiple Agents. A milestone with assignments cannot be deleted.',
  parameters: [
    { name: 'project_id', type: 'string', required: true, description: 'Project id' },
    { name: 'action', type: 'string', required: true, description: 'add | update | delete' },
    { name: 'milestone_id', type: 'string', required: false, description: 'Milestone id for update / delete' },
    { name: 'title', type: 'string', required: false, description: 'Milestone title (required for add)' },
    { name: 'description', type: 'string', required: false, description: 'Optional milestone description' },
    { name: 'status', type: 'string', required: false, description: 'pending | in_progress | completed | skipped' },
    { name: 'sort_order', type: 'number', required: false, description: 'Display sort order' },
  ],
  returns: {
    add_or_update: '{ milestone }',
    delete: '{ deleted: boolean }',
    error: 'string - on failure',
    code: 'string - error code',
  },
  tags: ['project', 'milestone', 'progress', 'management'],
};
