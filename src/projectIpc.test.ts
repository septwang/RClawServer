import { beforeEach, describe, expect, it } from 'vitest';

import { _initTestDatabase, setRegisteredGroup } from './db.js';
import { getProject, inviteProjectMember, respondProjectTransferRequest } from './projects.js';
import { handleProjectIpcRequest } from './projectIpc.js';

const owners = {
  a1: { accountId: 'accountA', accountName: 'A', accountEmail: 'a@example.com' },
  a2: { accountId: 'accountA', accountName: 'A', accountEmail: 'a@example.com' },
};

function ok(r: Awaited<ReturnType<typeof handleProjectIpcRequest>>): any {
  expect(r.ok).toBe(true);
  if (!r.ok) throw new Error(r.error.message);
  return r.result;
}

beforeEach(() => {
  _initTestDatabase();
  for (const jid of ['a1', 'a2']) {
    setRegisteredGroup(jid, {
      name: jid, folder: jid, trigger: '', added_at: '2026-12-01T00:00:00.000Z',
    });
  }
});

describe('Project IPC handler', () => {
  it('routes create/search/detail/management/milestone/assignment/remove/transfer', async () => {
    const created = ok(await handleProjectIpcRequest({
      type: 'project_create',
      args: {
        name: 'Apollo 平台',
        description: 'Apollo dashboard',
        milestones: [{ title: 'Phase 1', assignments: [{ title: '需求收集' }] }],
      },
    }, 'a1'));
    const projectId = created.project.id;
    expect(created.members.find((m: any) => m.role === 'owner')?.agent_id).toBe('a1');
    expect(created.milestones).toHaveLength(1);
    expect(created.milestones[0].assignments).toHaveLength(1);

    const search = ok(await handleProjectIpcRequest(
      { type: 'project_search', args: { query: 'apollo dashboard' } }, 'a1'));
    expect(search.results[0].id).toBe(projectId);
    expect(Object.keys(search.results[0]).sort()).toEqual(
      ['description', 'id', 'name', 'status'],
    );

    inviteProjectMember(projectId, 'a2', 'editor', 'a1', owners);

    const updated = ok(await handleProjectIpcRequest({
      type: 'project_management', args: { project_id: projectId, description: '新目标' },
    }, 'a1'));
    expect(updated.project.description).toBe('新目标');

    const milestone = ok(await handleProjectIpcRequest({
      type: 'project_milestone_management',
      args: { project_id: projectId, action: 'add', title: 'Phase 2' },
    }, 'a1')).milestone;

    const assignment = ok(await handleProjectIpcRequest({
      type: 'project_assignment_management',
      args: {
        project_id: projectId, action: 'add', milestone_id: milestone.id,
        title: '实现 API', assignee_agent_id: 'a2',
      },
    }, 'a1')).assignment;
    expect(assignment.assignee_agent_id).toBe('a2');

    const detail = ok(await handleProjectIpcRequest(
      { type: 'project_get_detail', args: { project_id: projectId } }, 'a2'));
    expect(detail.role).toBe('editor');
    expect(detail.milestones.find((m: any) => m.id === milestone.id).assignments)
      .toHaveLength(1);
    expect(detail.members.filter((m: any) => m.role === 'owner')).toHaveLength(1);

    const removed = ok(await handleProjectIpcRequest({
      type: 'project_member_management',
      args: { project_id: projectId, action: 'remove', agent_id: 'a2' },
    }, 'a1'));
    expect(removed.removed).toBe(true);
    expect(removed.unassigned_assignment_ids).toContain(assignment.id);

    const transferRequest = ok(await handleProjectIpcRequest({
      type: 'project_transfer',
      args: { project_id: projectId, new_owner_agent_id: 'a2' },
    }, 'a1'));
    expect(transferRequest.status).toBe('pending');
    expect(getProject(projectId)?.owner_agent_id).toBe('a1'); // 接受前还没转
    respondProjectTransferRequest(transferRequest.request.id, 'accountA', 'accept', owners);
    expect(getProject(projectId)?.owner_agent_id).toBe('a2');
  });

  it('returns structured error for invalid requests', async () => {
    const bad = await handleProjectIpcRequest({ type: 'project_no_such_tool', args: {} }, 'a1');
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.error.code).toBe('PROJECT_UNKNOWN_TOOL');
  });
});
