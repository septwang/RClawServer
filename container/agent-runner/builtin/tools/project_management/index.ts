import { runProjectTool } from '../../utils/projectService.js';

export async function execute(args: any) {
  return await runProjectTool('project_management', args || {});
}

export const metadata = {
  name: 'project_management',
  description: 'Manage the Project itself: change name, description or status. description cannot be empty. Status includes active / paused / completed / archived.',
  parameters: [
    { name: 'project_id', type: 'string', required: true, description: 'Project id' },
    { name: 'name', type: 'string', required: false, description: 'New project name (manager+ only)' },
    { name: 'description', type: 'string', required: false, description: 'New non-empty description (editor+ only)' },
    { name: 'status', type: 'string', required: false, description: 'active | paused | completed | archived (manager+ only)' },
  ],
  returns: { project: 'Updated Project', error: 'string - on failure', code: 'string - error code' },
  tags: ['project', 'update', 'management'],
};
