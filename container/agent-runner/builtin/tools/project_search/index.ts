import { runProjectTool } from '../../utils/projectService.js';

export async function execute(args: any) {
  return await runProjectTool('project_search', args || {});
}

export const metadata = {
  name: 'project_search',
  description: 'Fuzzy search Projects by name/description. Returns at most the 5 most similar results with basic info only (id, name, description, status). Use the id with project_get_detail to read full state.',
  parameters: [
    { name: 'query', type: 'string', required: true, description: 'Fuzzy search query for Project name / description' },
  ],
  returns: {
    results: 'Array of at most 5 { id, name, description, status }',
    error: 'string - on failure',
    code: 'string - machine readable error code',
  },
  tags: ['project', 'search', 'find', 'management'],
};
