/**
 * Project Agent 工具的主程序侧 IPC handler。
 *
 * 容器工具只写 project/requests/<id>.json；调用方身份由所在 IPC 目录
 * 决定（sourceGroup → folder → Agent JID），不接受容器自报身份。
 */

import {
  ProjectError,
  addProjectAssignment,
  addProjectMilestone,
  cancelProjectInvitation,
  createProject,
  deleteProjectAssignment,
  deleteProjectMilestone,
  getProjectDetail,
  inviteProjectMember,
  leaveProject,
  listProjectAssignments,
  listProjectInvitations,
  listProjectMilestones,
  removeProjectMember,
  requestProjectTransfer,
  searchProjectsForAgent,
  updateProject,
  updateProjectAssignment,
  updateProjectMemberRole,
  updateProjectMilestone,
} from './projects.js';
import { logger } from './logger.js';
import { getAgentOwnerDirectory } from './channels/handlers/agents/shared/utils.js';

export type ProjectIpcResponse =
  | { ok: true; result: any }
  | { ok: false; error: { code: string; message: string } };

function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ProjectError('PROJECT_BAD_ARGUMENT', `${name} is required`);
  }
  return value.trim();
}

function hasOwn(obj: any, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function projectDetailForTool(projectId: string, agentId: string) {
  const detail = getProjectDetail(projectId, agentId);
  // project_members 不存 owner；对外返回时把 owner 作为一条 role=owner 的成员。
  const members = [
    {
      project_id: projectId,
      agent_id: detail.project.owner_agent_id,
      role: 'owner' as const,
      added_by_type: 'owner',
      added_by_id: null,
      added_at: detail.project.created_at,
    },
    ...detail.members,
  ];
  const inviterVisible = detail.role === 'owner' || detail.role === 'manager';
  return {
    ...detail,
    members,
    ...(inviterVisible ? { invitations: listProjectInvitations(projectId, agentId) } : {}),
  };
}

/** 账号主人有待确认的 Project 邀请 / 转移请求时，推一个刷新事件到其在线客户端。 */
function notifyAccountOwner(accountId: string | undefined): void {
  if (!accountId) return;
  void import('./channels/handlers/websocketHandler.js')
    .then((m) => m.notifyProjectAuthorizationsChanged(accountId))
    .catch((err) => logger.warn({ err, accountId }, 'Failed to notify Project authorization change'));
}

function notifyAgentAccountOwner(agentId: string): void {
  try {
    notifyAccountOwner(getAgentOwnerDirectory()[agentId]?.accountId);
  } catch (err) {
    // 通知是尽力而为，不能因为用户库/目录暂时不可读而让 Project 操作失败。
    logger.warn({ err, agentId }, 'Failed to resolve account owner for Project notification');
  }
}

function addCreateSeeds(projectId: string, agentId: string, milestones: unknown): void {
  if (milestones === undefined || milestones === null) return;
  if (!Array.isArray(milestones)) {
    throw new ProjectError('PROJECT_BAD_ARGUMENT', 'milestones must be an array');
  }

  const addAssignmentSeeds = (
    milestoneId: string,
    seeds: unknown,
    parentAssignmentId: string | null,
  ): void => {
    if (seeds === undefined) return;
    if (!Array.isArray(seeds)) {
      throw new ProjectError('PROJECT_BAD_ARGUMENT', 'assignments must be an array');
    }
    for (const raw of seeds) {
      if (!raw || typeof raw !== 'object') {
        throw new ProjectError('PROJECT_BAD_ARGUMENT', 'assignment seed must be an object');
      }
      const seed = raw as any;
      const title = requireString(seed.title, 'assignment.title');
      const assignment = addProjectAssignment(projectId, agentId, {
        title,
        description: seed.description === undefined ? '' : String(seed.description),
        milestoneId,
        parentAssignmentId,
        assigneeAgentId: seed.assignee_agent_id ?? null,
      });
      if (seed.children !== undefined) {
        addAssignmentSeeds(milestoneId, seed.children, assignment.id);
      }
    }
  };

  for (const raw of milestones) {
    if (!raw || typeof raw !== 'object') {
      throw new ProjectError('PROJECT_BAD_ARGUMENT', 'milestone seed must be an object');
    }
    const seed = raw as any;
    const milestone = addProjectMilestone(
      projectId,
      agentId,
      requireString(seed.title, 'milestone.title'),
      'pending',
      undefined,
      seed.description === undefined ? '' : String(seed.description),
    );
    addAssignmentSeeds(milestone.id, seed.assignments, null);
  }
}

export async function handleProjectIpcRequest(
  req: any,
  agentId: string,
): Promise<ProjectIpcResponse> {
  try {
    if (!req || typeof req !== 'object' || typeof req.type !== 'string') {
      throw new ProjectError('PROJECT_BAD_REQUEST', 'invalid Project IPC request');
    }
    const args = req.args && typeof req.args === 'object' ? req.args : {};

    switch (req.type) {
      case 'project_create': {
        const project = createProject({
          name: requireString(args.name, 'name'),
          description: requireString(args.description, 'description'),
          ownerAgentId: agentId,
        });
        addCreateSeeds(project.id, agentId, args.milestones);
        return { ok: true, result: projectDetailForTool(project.id, agentId) };
      }

      case 'project_search': {
        const query = requireString(args.query, 'query');
        return { ok: true, result: { results: searchProjectsForAgent(agentId, query) } };
      }

      case 'project_get_detail': {
        const projectId = requireString(args.project_id, 'project_id');
        return { ok: true, result: projectDetailForTool(projectId, agentId) };
      }

      case 'project_management': {
        const projectId = requireString(args.project_id, 'project_id');
        const patch: any = {};
        if (hasOwn(args, 'name')) patch.name = args.name;
        if (hasOwn(args, 'description')) patch.description = args.description;
        if (hasOwn(args, 'status')) patch.status = args.status;
        return { ok: true, result: { project: updateProject(projectId, agentId, patch) } };
      }

      case 'project_member_management': {
        const projectId = requireString(args.project_id, 'project_id');
        const action = requireString(args.action, 'action');
        if (action === 'invite') {
          const inviteeId = requireString(args.agent_id, 'agent_id');
          const result = inviteProjectMember(
            projectId,
            inviteeId,
            requireString(args.role, 'role') as any,
            agentId,
          );
          if (result.status === 'invited') {
            notifyAgentAccountOwner(inviteeId);
          }
          return { ok: true, result };
        }
        if (action === 'set_role') {
          const member = updateProjectMemberRole(
            projectId,
            requireString(args.agent_id, 'agent_id'),
            requireString(args.role, 'role') as any,
            agentId,
          );
          return { ok: true, result: { member } };
        }
        if (action === 'remove') {
          const memberId = requireString(args.agent_id, 'agent_id');
          const unassigned = listProjectAssignments(projectId, agentId)
            .filter((a) => a.assignee_agent_id === memberId)
            .map((a) => a.id);
          const removed = removeProjectMember(projectId, memberId, agentId);
          return { ok: true, result: { removed, unassigned_assignment_ids: unassigned } };
        }
        if (action === 'leave') {
          const unassigned = listProjectAssignments(projectId, agentId)
            .filter((a) => a.assignee_agent_id === agentId)
            .map((a) => a.id);
          const left = leaveProject(projectId, agentId);
          return { ok: true, result: { removed: left, unassigned_assignment_ids: unassigned } };
        }
        if (action === 'cancel_invitation') {
          const invitation = cancelProjectInvitation(
            requireString(args.invitation_id, 'invitation_id'),
            agentId,
          );
          notifyAgentAccountOwner(invitation.invitee_agent_id);
          return { ok: true, result: { invitation } };
        }
        throw new ProjectError('PROJECT_BAD_ARGUMENT', `unknown member action: ${action}`);
      }

      case 'project_milestone_management': {
        const projectId = requireString(args.project_id, 'project_id');
        const action = requireString(args.action, 'action');
        if (action === 'add') {
          const milestone = addProjectMilestone(
            projectId, agentId, requireString(args.title, 'title'),
            args.status ?? 'pending', args.sort_order, args.description,
          );
          return { ok: true, result: { milestone } };
        }
        if (action === 'update' || action === 'delete') {
          const milestoneId = requireString(args.milestone_id, 'milestone_id');
          if (!listProjectMilestones(projectId, agentId).some((m) => m.id === milestoneId)) {
            throw new ProjectError('PROJECT_MILESTONE_NOT_FOUND', '里程碑不存在', 404);
          }
          if (action === 'delete') {
            const deleted = deleteProjectMilestone(milestoneId, agentId);
            return { ok: true, result: { deleted } };
          }
          const patch: any = {};
          if (hasOwn(args, 'title')) patch.title = args.title;
          if (hasOwn(args, 'description')) patch.description = args.description;
          if (hasOwn(args, 'status')) patch.status = args.status;
          if (hasOwn(args, 'sort_order')) patch.sort_order = args.sort_order;
          return { ok: true, result: { milestone: updateProjectMilestone(milestoneId, agentId, patch) } };
        }
        throw new ProjectError('PROJECT_BAD_ARGUMENT', `unknown milestone action: ${action}`);
      }

      case 'project_assignment_management': {
        const projectId = requireString(args.project_id, 'project_id');
        const action = requireString(args.action, 'action');
        if (action === 'add') {
          const assignment = addProjectAssignment(projectId, agentId, {
            title: requireString(args.title, 'title'),
            description: args.description === undefined ? '' : String(args.description),
            milestoneId: args.milestone_id ?? null,
            parentAssignmentId: args.parent_assignment_id ?? null,
            assigneeAgentId: args.assignee_agent_id ?? null,
            status: args.status,
            sortOrder: args.sort_order,
          });
          return { ok: true, result: { assignment } };
        }
        if (action === 'update' || action === 'delete') {
          const assignmentId = requireString(args.assignment_id, 'assignment_id');
          if (!listProjectAssignments(projectId, agentId).some((a) => a.id === assignmentId)) {
            throw new ProjectError('PROJECT_ASSIGNMENT_NOT_FOUND', 'assignment 不存在', 404);
          }
          if (action === 'delete') {
            const deleted = deleteProjectAssignment(assignmentId, agentId);
            return { ok: true, result: { deleted } };
          }
          const patch: any = {};
          if (hasOwn(args, 'title')) patch.title = args.title;
          if (hasOwn(args, 'description')) patch.description = args.description;
          if (hasOwn(args, 'status')) patch.status = args.status;
          if (hasOwn(args, 'milestone_id')) patch.milestoneId = args.milestone_id;
          if (hasOwn(args, 'parent_assignment_id')) patch.parentAssignmentId = args.parent_assignment_id;
          if (hasOwn(args, 'assignee_agent_id')) patch.assigneeAgentId = args.assignee_agent_id;
          if (hasOwn(args, 'sort_order')) patch.sortOrder = args.sort_order;
          return { ok: true, result: { assignment: updateProjectAssignment(assignmentId, agentId, patch) } };
        }
        throw new ProjectError('PROJECT_BAD_ARGUMENT', `unknown assignment action: ${action}`);
      }

      case 'project_transfer': {
        const projectId = requireString(args.project_id, 'project_id');
        const newOwner = requireString(args.new_owner_agent_id, 'new_owner_agent_id');
        const request = requestProjectTransfer(projectId, agentId, newOwner);
        notifyAgentAccountOwner(newOwner);
        return { ok: true, result: { status: 'pending', request } };
      }

      default:
        throw new ProjectError('PROJECT_UNKNOWN_TOOL', `unknown Project tool: ${req.type}`);
    }
  } catch (err) {
    if (err instanceof ProjectError) {
      return { ok: false, error: { code: err.code, message: err.message } };
    }
    logger.error({ err, req }, 'Project IPC request failed');
    return {
      ok: false,
      error: { code: 'PROJECT_INTERNAL_ERROR', message: err instanceof Error ? err.message : String(err) },
    };
  }
}
