import { beforeEach, describe, expect, it } from 'vitest';

import { _initTestDatabase, setRegisteredGroup } from './db.js';
import {
  ProjectError,
  addProjectAssignment,
  addProjectMilestone,
  createProject,
  deleteProject,
  getProjectsBlockingAgentDeletion,
  getProject,
  getProjectDetail,
  getProjectProgress,
  getProjectRole,
  inviteProjectMember,
  listPendingInvitationsForAccount,
  listPendingProjectTransferRequestsForAccount,
  listProjectsForAgent,
  listProjectAssignments,
  leaveProject,
  removeAgentFromProjects,
  removeProjectMember,
  requestProjectTransfer,
  respondProjectTransferRequest,
  respondProjectInvitation,
  searchProjectsForAgent,
  transferProjectOwnership,
  updateProject,
  updateProjectAssignment,
  updateProjectMemberRole,
  updateProjectMilestone,
} from './projects.js';

const AGENTS = ['a1', 'a2', 'a3', 'b1'];

function addAgent(jid: string): void {
  setRegisteredGroup(jid, {
    name: jid,
    folder: jid,
    trigger: '',
    added_at: '2026-12-01T00:00:00.000Z',
  });
}

// accountA owns a1/a2/a3；accountB owns b1
const owners = {
  a1: { accountId: 'accountA', accountName: 'A', accountEmail: 'a@example.com' },
  a2: { accountId: 'accountA', accountName: 'A', accountEmail: 'a@example.com' },
  a3: { accountId: 'accountA', accountName: 'A', accountEmail: 'a@example.com' },
  b1: { accountId: 'accountB', accountName: 'B', accountEmail: 'b@example.com' },
};

beforeEach(() => {
  _initTestDatabase();
  AGENTS.forEach(addAgent);
});

describe('projects data + ACL', () => {
  it('creates a project owned by the creating Agent and hides it from unrelated Agents', () => {
    const project = createProject({
      name: '  项目 Apollo  ',
      description: '第一个项目',
      ownerAgentId: 'a1',
    });
    expect(project.name).toBe('项目 Apollo');
    expect(project.owner_agent_id).toBe('a1');
    expect(project.created_by_agent_id).toBe('a1');
    expect(project.status).toBe('active');
    expect(getProjectRole(project.id, 'a1')).toBe('owner');
    expect(listProjectsForAgent('a1')).toHaveLength(1);
    expect(listProjectsForAgent('a2')).toHaveLength(0);
    expect(() => getProjectDetail(project.id, 'a2')).toThrowError(ProjectError);
  });

  it('same-account Agent is added directly; viewer cannot edit, editor can', () => {
    const project = createProject({ name: 'ACL', description: 'ACL 项目', ownerAgentId: 'a1' });
    const invited = inviteProjectMember(project.id, 'a2', 'viewer', 'a1', owners);
    expect(invited.status).toBe('added');
    expect(getProjectRole(project.id, 'a2')).toBe('viewer');
    expect(() => updateProject(project.id, 'a2', { name: 'hack' })).toThrowError(ProjectError);
    expect(() => addProjectMilestone(project.id, 'a2', 'cannot')).toThrowError(ProjectError);

    updateProjectMemberRole(project.id, 'a2', 'editor', 'a1');
    expect(updateProject(project.id, 'a2', { description: '里程碑一' }).description).toBe('里程碑一');
    expect(() => updateProject(project.id, 'a2', { name: '改名' })).toThrowError(ProjectError);
    expect(addProjectMilestone(project.id, 'a2', '里程碑一').title).toBe('里程碑一');
  });

  it('cross-account invite stays pending until the invitee account owner approves', () => {
    const project = createProject({ name: '跨账号', description: '跨账号项目', ownerAgentId: 'a1' });
    const invited = inviteProjectMember(project.id, 'b1', 'editor', 'a1', owners);
    expect(invited.status).toBe('invited');
    if (invited.status !== 'invited') throw new Error('expected pending invitation');
    const invitation = invited.invitation;
    expect(getProjectRole(project.id, 'b1')).toBeNull();
    expect(listPendingInvitationsForAccount('accountA', owners)).toHaveLength(0);
    expect(listPendingInvitationsForAccount('accountB', owners).map((i) => i.id)).toContain(invitation.id);

    expect(() => respondProjectInvitation(invitation.id, 'accountA', 'accept', owners))
      .toThrowError(ProjectError);
    expect(getProjectRole(project.id, 'b1')).toBeNull();

    respondProjectInvitation(invitation.id, 'accountB', 'accept', owners);
    expect(getProjectRole(project.id, 'b1')).toBe('editor');
    expect(listPendingInvitationsForAccount('accountB', owners)).toHaveLength(0);
  });

  it('declining an invitation does not grant membership; expiry is recorded', () => {
    const project = createProject({ name: '邀请', description: '邀请项目', ownerAgentId: 'a1' });
    const invited = inviteProjectMember(project.id, 'b1', 'viewer', 'a1', owners);
    if (invited.status !== 'invited') throw new Error('expected pending invitation');
    respondProjectInvitation(invited.invitation.id, 'accountB', 'decline', owners);
    expect(getProjectRole(project.id, 'b1')).toBeNull();
    expect(getProjectDetail(project.id, 'a1').members).toHaveLength(0);
  });

  it('milestone progress counts completed / applicable and excludes skipped', () => {
    const project = createProject({ name: '进度', description: '进度项目', ownerAgentId: 'a1' });
    const pending = addProjectMilestone(project.id, 'a1', 'pending');
    addProjectMilestone(project.id, 'a1', 'in progress', 'in_progress');
    addProjectMilestone(project.id, 'a1', 'done', 'completed');
    addProjectMilestone(project.id, 'a1', 'skipped', 'skipped');
    expect(getProjectProgress(project.id)).toMatchObject({
      total: 4, pending: 1, in_progress: 1, completed: 1, skipped: 1, percent: 33,
    });
    updateProjectMilestone(pending.id, 'a1', { status: 'completed' });
    expect(getProjectProgress(project.id).percent).toBe(67);
    expect(getProjectDetail(project.id, 'a1').progress.completed).toBe(2);
  });

  it('requires a non-empty Project description on create and update', () => {
    expect(() =>
      createProject({ name: '空描述', description: '   ', ownerAgentId: 'a1' }),
    ).toThrowError(ProjectError);
    const project = createProject({
      name: '有描述',
      description: '目标说明',
      ownerAgentId: 'a1',
    });
    expect(() => updateProject(project.id, 'a1', { description: '  ' }))
      .toThrowError(ProjectError);
  });

  it('assignments live under milestones, assign only eligible Agents, and aggregate progress', () => {
    const project = createProject({
      name: '任务拆解',
      description: '把大目标拆成多个 assignment',
      ownerAgentId: 'a1',
    });
    inviteProjectMember(project.id, 'a2', 'editor', 'a1', owners);
    inviteProjectMember(project.id, 'a3', 'viewer', 'a1', owners);
    const milestone = addProjectMilestone(
      project.id, 'a1', '第一阶段', 'pending', undefined, '里程碑说明',
    );
    expect(milestone.description).toBe('里程碑说明');

    const first = addProjectAssignment(project.id, 'a1', {
      title: '资料收集',
      milestoneId: milestone.id,
      assigneeAgentId: 'a2',
    });
    addProjectAssignment(project.id, 'a1', {
      title: '待分配的整理',
      milestoneId: milestone.id,
    });
    expect(() =>
      addProjectAssignment(project.id, 'a1', {
        title: '不能分给 viewer',
        milestoneId: milestone.id,
        assigneeAgentId: 'a3',
      }),
    ).toThrowError(ProjectError);
    expect(listProjectAssignments(project.id, 'a1')).toHaveLength(2);

    updateProjectAssignment(first.id, 'a1', { status: 'completed' });
    const detail = getProjectDetail(project.id, 'a1');
    expect(detail.milestones[0].assignments).toHaveLength(2);
    expect(detail.milestones[0].assignment_progress).toMatchObject({
      total: 2, pending: 1, completed: 1, percent: 50,
    });

    removeProjectMember(project.id, 'a2', 'a1');
    expect(listProjectAssignments(project.id, 'a1').find((a) => a.id === first.id)?.assignee_agent_id)
      .toBeNull();
  });

  it('transfers owner without changing created_by; old owner becomes manager', () => {
    const project = createProject({ name: '转移', description: '转移项目', ownerAgentId: 'a1' });
    inviteProjectMember(project.id, 'a2', 'editor', 'a1', owners);
    const transferred = transferProjectOwnership(project.id, 'a1', 'a2');
    expect(transferred.owner_agent_id).toBe('a2');
    expect(transferred.created_by_agent_id).toBe('a1');
    expect(getProjectRole(project.id, 'a2')).toBe('owner');
    expect(getProjectRole(project.id, 'a1')).toBe('manager');
    expect(() => transferProjectOwnership(project.id, 'a1', 'a3')).toThrowError(ProjectError);
    expect(transferProjectOwnership(project.id, 'a2', 'a3').owner_agent_id).toBe('a3');
  });

  it('transfer request stays pending until the target account owner accepts', () => {
    const project = createProject({
      name: '待确认转移', description: '接受方账号主人同意后才转', ownerAgentId: 'a1',
    });
    const request = requestProjectTransfer(project.id, 'a1', 'b1');
    expect(request.status).toBe('pending');
    expect(getProject(project.id)?.owner_agent_id).toBe('a1');
    expect(() => respondProjectTransferRequest(request.id, 'accountA', 'accept', owners))
      .toThrowError(ProjectError);
    respondProjectTransferRequest(request.id, 'accountB', 'accept', owners);
    expect(getProject(project.id)?.owner_agent_id).toBe('b1');
    expect(getProjectRole(project.id, 'a1')).toBe('manager');
  });

  it('even same-account Agent transfer stays pending until acceptance', () => {
    const project = createProject({
      name: '同账号转移', description: '同一个账号也要走接受流程', ownerAgentId: 'a1',
    });
    const request = requestProjectTransfer(project.id, 'a1', 'a2');
    expect(request.status).toBe('pending');
    expect(getProject(project.id)?.owner_agent_id).toBe('a1');
    respondProjectTransferRequest(request.id, 'accountA', 'accept', owners);
    expect(getProject(project.id)?.owner_agent_id).toBe('a2');
  });

  it('declining a transfer request leaves the original owner unchanged', () => {
    const project = createProject({
      name: '拒绝转移', description: '拒绝后不换 owner', ownerAgentId: 'a1',
    });
    const request = requestProjectTransfer(project.id, 'a1', 'b1');
    const result = respondProjectTransferRequest(request.id, 'accountB', 'decline', owners);
    expect(result.status).toBe('declined');
    expect(getProject(project.id)?.owner_agent_id).toBe('a1');
  });

  it('lists pending transfer requests only for the target Agent account owner', () => {
    const project = createProject({
      name: '待确认列表', description: '目标账号主人看到卡片数据', ownerAgentId: 'a1',
    });
    const request = requestProjectTransfer(project.id, 'a1', 'b1');
    expect(listPendingProjectTransferRequestsForAccount('accountA', owners)).toHaveLength(0);
    const pending = listPendingProjectTransferRequestsForAccount('accountB', owners);
    expect(pending).toHaveLength(1);
    expect(pending[0].id).toBe(request.id);
    expect(pending[0].project_name).toBe('待确认列表');
  });

  it('only the owner can delete a project, and deletion removes project data and pending transfers', () => {
    const project = createProject({
      name: '删除项目', description: '仅 owner 可删除，文件保留归档', ownerAgentId: 'a1',
    });
    inviteProjectMember(project.id, 'a2', 'manager', 'a1', owners);
    requestProjectTransfer(project.id, 'a1', 'b1');

    expect(() => deleteProject(project.id, 'a2')).toThrowError(ProjectError);
    expect(deleteProject(project.id, 'a1')).toBe(true);
    expect(getProject(project.id)).toBeNull();
    expect(getProjectRole(project.id, 'a1')).toBeNull();
    expect(listProjectsForAgent('a1')).toHaveLength(0);
    expect(listProjectsForAgent('a2')).toHaveLength(0);
    expect(searchProjectsForAgent('a1', '删除项目')).toHaveLength(0);
    expect(listPendingProjectTransferRequestsForAccount('accountB', owners)).toHaveLength(0);
    expect(deleteProject(project.id, 'a1')).toBe(false);
  });

  it('deleting a viewer Agent clears memberships but keeps the project', () => {
    const project = createProject({ name: '删除成员', description: '删除成员测试', ownerAgentId: 'a1' });
    inviteProjectMember(project.id, 'a2', 'viewer', 'a1', owners);
    const result = removeAgentFromProjects('a2');
    expect(result.blocked).toBe(false);
    expect(result.removedMemberOf).toContain(project.id);
    expect(getProject(project.id)).not.toBeNull();
    expect(getProjectRole(project.id, 'a2')).toBeNull();
  });

  it('blocks deleting an Agent that still owns a project, without changing data', () => {
    const project = createProject({ name: '有主人', description: '有主人项目', ownerAgentId: 'a1' });
    const result = removeAgentFromProjects('a1');
    expect(result.blocked).toBe(true);
    expect(result.blockingProjects.map((p) => p.id)).toContain(project.id);
    expect(result.blockingProjects[0].role).toBe('owner');
    expect(getProject(project.id)?.owner_agent_id).toBe('a1');
  });

  it('blocks deleting manager/editor but allows viewer cleanup', () => {
    const project = createProject({
      name: '删除规则', description: '非 viewer 成员不允许直接删除', ownerAgentId: 'a1',
    });
    inviteProjectMember(project.id, 'a2', 'manager', 'a1', owners);
    inviteProjectMember(project.id, 'a3', 'viewer', 'a1', owners);

    expect(getProjectsBlockingAgentDeletion('a2')[0]?.role).toBe('manager');
    expect(removeAgentFromProjects('a2').blocked).toBe(true);
    expect(getProjectRole(project.id, 'a2')).toBe('manager');
    expect(removeAgentFromProjects('a3').blocked).toBe(false);
    expect(getProjectRole(project.id, 'a3')).toBeNull();
  });

  it('non-owner can leave; owner cannot leave without transfer', () => {
    const project = createProject({
      name: '退出项目', description: '离开后项目保留', ownerAgentId: 'a1',
    });
    inviteProjectMember(project.id, 'a2', 'editor', 'a1', owners);
    expect(() => leaveProject(project.id, 'a1')).toThrowError(ProjectError);
    expect(leaveProject(project.id, 'a2')).toBe(true);
    expect(getProjectRole(project.id, 'a2')).toBeNull();
    expect(getProject(project.id)).not.toBeNull();
  });

  it('project_search returns top 5 similar accessible Projects with basic fields only', () => {
    for (let i = 0; i < 6; i++) {
      createProject({
        name: `Apollo 平台 ${i}`,
        description: `Apollo dashboard project ${i}`,
        ownerAgentId: 'a1',
      });
    }
    createProject({ name: '无关项目', description: '完全无关', ownerAgentId: 'a1' });
    createProject({ name: 'Apollo 别人的', description: 'Apollo secret', ownerAgentId: 'a2' });

    const results = searchProjectsForAgent('a1', 'apollo dashboard');
    expect(results).toHaveLength(5);
    expect(results.every((r) => r.name.startsWith('Apollo 平台'))).toBe(true);
    expect(Object.keys(results[0]).sort()).toEqual(['description', 'id', 'name', 'status']);
  });

  it('manager cannot invite another manager; owner can', () => {
    const project = createProject({ name: '管理员权限', description: 'manager 不能任命 manager', ownerAgentId: 'a1' });
    inviteProjectMember(project.id, 'a2', 'manager', 'a1', owners);
    expect(() => inviteProjectMember(project.id, 'a3', 'manager', 'a2', owners))
      .toThrowError(ProjectError);
    expect(inviteProjectMember(project.id, 'a3', 'editor', 'a2', owners).status).toBe('added');
  });
});
