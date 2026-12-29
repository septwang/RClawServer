/**
 * ============================================================
 * projects.ts - Project 协作（数据 + ACL）
 * ============================================================
 *
 * 权限按 Agent，不按账号：
 *   - 账号主人只在「跨账号邀请」时做同意，不自动拿到项目的使用权限
 *   - owner 是当前唯一的主人（owner_agent_id）；created_by_agent_id 只记历史
 *   - owner > manager > editor > viewer
 *
 * 所有数据都在主程序的全局 messages.db（host-only）。
 * 容器不直接读写这个库，只通过 host API / IPC。
 */

import { randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';

import { getDatabase, getRegisteredGroup } from './db.js';
import { getAgentOwnerDirectory } from './channels/handlers/agents/shared/utils.js';
import { PROJECTS_DIR } from './config.js';

export type ProjectStatus = 'active' | 'paused' | 'completed' | 'archived';
export type ProjectMemberRole = 'manager' | 'editor' | 'viewer';
export type ProjectRole = ProjectMemberRole | 'owner';
export type ProjectInvitationStatus = 'pending' | 'accepted' | 'declined' | 'expired' | 'cancelled';
export type ProjectTransferStatus = 'pending' | 'accepted' | 'declined' | 'expired' | 'cancelled';
export type ProjectMilestoneStatus = 'pending' | 'in_progress' | 'completed' | 'skipped';
export type ProjectAssignmentStatus = 'pending' | 'in_progress' | 'blocked' | 'completed' | 'cancelled';

export interface Project {
  id: string;
  name: string;
  description: string;
  owner_agent_id: string;
  created_by_agent_id: string;
  status: ProjectStatus;
  folder: string;
  created_at: string;
  updated_at: string;
}

export interface ProjectMember {
  project_id: string;
  agent_id: string;
  role: ProjectMemberRole;
  added_by_type: string;
  added_by_id: string | null;
  added_at: string;
}

export interface ProjectInvitation {
  id: string;
  project_id: string;
  invitee_agent_id: string;
  role: ProjectMemberRole;
  status: ProjectInvitationStatus;
  invited_by_type: string;
  invited_by_id: string | null;
  created_at: string;
  expires_at: string | null;
  decided_at: string | null;
  decided_by_user_id: string | null;
}

export interface ProjectTransferRequest {
  id: string;
  project_id: string;
  from_owner_agent_id: string;
  to_agent_id: string;
  status: ProjectTransferStatus;
  created_at: string;
  expires_at: string | null;
  decided_at: string | null;
  decided_by_user_id: string | null;
}

export interface ProjectMilestone {
  id: string;
  project_id: string;
  title: string;
  description: string;
  status: ProjectMilestoneStatus;
  sort_order: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface ProjectAssignment {
  id: string;
  project_id: string;
  milestone_id: string | null;
  parent_assignment_id: string | null;
  title: string;
  description: string;
  status: ProjectAssignmentStatus;
  assignee_agent_id: string | null;
  created_by_agent_id: string;
  sort_order: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export interface AssignmentProgress {
  total: number;
  pending: number;
  in_progress: number;
  blocked: number;
  completed: number;
  cancelled: number;
  /** completed / (total - cancelled)；全取消时为 0 */
  percent: number;
}

export interface ProjectEvent {
  id: number;
  project_id: string;
  at: string;
  actor_type: string;
  actor_id: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  changes: string | null;
  note: string | null;
}

export interface ProjectProgress {
  total: number;
  pending: number;
  in_progress: number;
  completed: number;
  skipped: number;
  /** completed / (pending + in_progress + completed)；skipped 不计 */
  percent: number;
}

export interface ProjectWithRole extends Project {
  role: ProjectRole;
  progress: ProjectProgress;
}

export interface ProjectDetail {
  project: Project;
  role: ProjectRole;
  members: ProjectMember[];
  milestones: Array<ProjectMilestone & {
    assignments: ProjectAssignment[];
    assignment_progress: AssignmentProgress;
  }>;
  backlog_assignments: ProjectAssignment[];
  progress: ProjectProgress;
}

export class ProjectError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = 'ProjectError';
    this.code = code;
    this.status = status;
  }
}

const ROLE_RANK: Record<ProjectRole, number> = {
  viewer: 1,
  editor: 2,
  manager: 3,
  owner: 4,
};

const PROJECT_STATUSES: ProjectStatus[] = ['active', 'paused', 'completed', 'archived'];
const MEMBER_ROLES: ProjectMemberRole[] = ['manager', 'editor', 'viewer'];
const MILESTONE_STATUSES: ProjectMilestoneStatus[] = ['pending', 'in_progress', 'completed', 'skipped'];
const ASSIGNMENT_STATUSES: ProjectAssignmentStatus[] = ['pending', 'in_progress', 'blocked', 'completed', 'cancelled'];

function nowIso(): string {
  return new Date().toISOString();
}

function isProjectStatus(value: unknown): value is ProjectStatus {
  return typeof value === 'string' && PROJECT_STATUSES.includes(value as ProjectStatus);
}

function isMemberRole(value: unknown): value is ProjectMemberRole {
  return typeof value === 'string' && MEMBER_ROLES.includes(value as ProjectMemberRole);
}

function isMilestoneStatus(value: unknown): value is ProjectMilestoneStatus {
  return typeof value === 'string' && MILESTONE_STATUSES.includes(value as ProjectMilestoneStatus);
}

function isAssignmentStatus(value: unknown): value is ProjectAssignmentStatus {
  return typeof value === 'string' && ASSIGNMENT_STATUSES.includes(value as ProjectAssignmentStatus);
}

export function getProject(projectId: string): Project | null {
  return (
    (getDatabase().prepare('SELECT * FROM projects WHERE id = ?').get(projectId) as
      | Project
      | undefined) ?? null
  );
}

/**
 * 当前 Agent 对项目的角色。null = 没权限（也可能是项目不存在）。
 * owner 永远是 owner，不依赖 project_members 里有没有一行。
 */
export function getProjectRole(projectId: string, agentId: string): ProjectRole | null {
  const project = getProject(projectId);
  if (!project) return null;
  if (project.owner_agent_id === agentId) return 'owner';
  const member = getDatabase()
    .prepare('SELECT role FROM project_members WHERE project_id = ? AND agent_id = ?')
    .get(projectId, agentId) as { role: ProjectMemberRole } | undefined;
  return member?.role ?? null;
}

/** 校验访问权限；失败抛 ProjectError。返回当前角色。 */
export function requireProjectAccess(
  projectId: string,
  agentId: string,
  minimum: ProjectRole = 'viewer',
): ProjectRole {
  const project = getProject(projectId);
  if (!project) {
    throw new ProjectError('PROJECT_NOT_FOUND', '项目不存在', 404);
  }
  const role = getProjectRole(projectId, agentId);
  if (!role) {
    throw new ProjectError('PROJECT_FORBIDDEN', '你没有权限访问这个项目', 403);
  }
  if (ROLE_RANK[role] < ROLE_RANK[minimum]) {
    throw new ProjectError('PROJECT_FORBIDDEN', '当前项目角色无权执行这个操作', 403);
  }
  return role;
}

export function recordProjectEvent(input: {
  projectId: string;
  actorType: string;
  actorId?: string | null;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  changes?: unknown;
  note?: string | null;
}): void {
  getDatabase()
    .prepare(
      `INSERT INTO project_events
         (project_id, at, actor_type, actor_id, action, target_type, target_id, changes, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      input.projectId,
      nowIso(),
      input.actorType,
      input.actorId ?? null,
      input.action,
      input.targetType ?? null,
      input.targetId ?? null,
      input.changes === undefined ? null : JSON.stringify(input.changes),
      input.note ?? null,
    );
}

export function createProject(input: {
  name: string;
  description: string;
  ownerAgentId: string;
  createdByAgentId?: string;
}): Project {
  const name = String(input.name ?? '').trim();
  if (!name) throw new ProjectError('PROJECT_NAME_REQUIRED', '项目名称不能为空');
  if (name.length > 100) throw new ProjectError('PROJECT_NAME_TOO_LONG', '项目名称不能超过 100 个字符');
  const description = String(input.description ?? '').trim();
  if (!description) throw new ProjectError('PROJECT_DESCRIPTION_REQUIRED', '项目描述不能为空');
  if (!getRegisteredGroup(input.ownerAgentId)) {
    throw new ProjectError('PROJECT_AGENT_NOT_FOUND', '项目所属 Agent 不存在', 404);
  }

  const id = randomUUID();
  const createdAt = nowIso();
  const createdBy = input.createdByAgentId || input.ownerAgentId;
  const project: Project = {
    id,
    name,
    description,
    owner_agent_id: input.ownerAgentId,
    created_by_agent_id: createdBy,
    status: 'active',
    folder: id,
    created_at: createdAt,
    updated_at: createdAt,
  };

  // 共享目录放在 GROUPS_DIR 同级（项目根）的 project/<id>，不是任何 Agent 的私有目录。
  // 建项目就建文件夹；不等到第一次写文件时才建。
  fs.mkdirSync(path.join(PROJECTS_DIR, project.folder), { recursive: true });

  const db = getDatabase();
  db.transaction(() => {
    db.prepare(
      `INSERT INTO projects
         (id, name, description, owner_agent_id, created_by_agent_id, status, folder, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      project.id,
      project.name,
      project.description,
      project.owner_agent_id,
      project.created_by_agent_id,
      project.status,
      project.folder,
      project.created_at,
      project.updated_at,
    );
    recordProjectEvent({
      projectId: id,
      actorType: 'agent',
      actorId: input.ownerAgentId,
      action: 'project_created',
      targetType: 'project',
      targetId: id,
      changes: { name },
    });
  })();

  return project;
}

export function getProjectProgress(projectId: string): ProjectProgress {
  const rows = getDatabase()
    .prepare('SELECT status, COUNT(*) AS n FROM project_milestones WHERE project_id = ? GROUP BY status')
    .all(projectId) as Array<{ status: string; n: number }>;
  const counts: Record<string, number> = {};
  for (const row of rows) counts[row.status] = row.n;
  const pending = counts.pending ?? 0;
  const in_progress = counts.in_progress ?? 0;
  const completed = counts.completed ?? 0;
  const skipped = counts.skipped ?? 0;
  const applicable = pending + in_progress + completed;
  return {
    total: pending + in_progress + completed + skipped,
    pending,
    in_progress,
    completed,
    skipped,
    percent: applicable > 0 ? Math.round((completed / applicable) * 100) : 0,
  };
}

export function listProjectsForAgent(agentId: string): ProjectWithRole[] {
  const rows = getDatabase()
    .prepare(
      `SELECT p.* FROM projects p
       WHERE p.owner_agent_id = ?
          OR EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = p.id AND m.agent_id = ?)
       ORDER BY p.updated_at DESC`,
    )
    .all(agentId, agentId) as Project[];
  return rows.map((project) => ({
    ...project,
    role: getProjectRole(project.id, agentId)!,
    progress: getProjectProgress(project.id),
  }));
}

function normalizeSearchText(value: string): string {
  return String(value || '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function bigramDice(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const grams = (s: string): Map<string, number> => {
    const map = new Map<string, number>();
    if (s.length === 1) map.set(s, 1);
    for (let i = 0; i < s.length - 1; i++) {
      const g = s.slice(i, i + 2);
      map.set(g, (map.get(g) ?? 0) + 1);
    }
    return map;
  };
  const ga = grams(a);
  const gb = grams(b);
  let overlap = 0;
  for (const [g, n] of ga) overlap += Math.min(n, gb.get(g) ?? 0);
  return (2 * overlap) / (Math.max(1, a.length - 1) + Math.max(1, b.length - 1));
}

/**
 * Project 搜索：模糊匹配 name/description，按相似度返回最像的前 5 条基本信息。
 * 不返回全部、不分页；搜索对象只有调用 Agent 能访问的 Project。
 */
export function searchProjectsForAgent(
  agentId: string,
  query: string,
): Array<Pick<Project, 'id' | 'name' | 'description' | 'status'>> {
  const q = normalizeSearchText(query);
  if (!q) return [];
  const rows = getDatabase()
    .prepare(
      `SELECT id, name, description, status, updated_at FROM projects p
       WHERE p.owner_agent_id = ?
          OR EXISTS (SELECT 1 FROM project_members m WHERE m.project_id = p.id AND m.agent_id = ?)`,
    )
    .all(agentId, agentId) as Array<
      Pick<Project, 'id' | 'name' | 'description' | 'status' | 'updated_at'>
    >;
  const terms = q.split(' ').filter(Boolean);
  const scored = rows.map((row) => {
    const name = normalizeSearchText(row.name);
    const description = normalizeSearchText(row.description);
    const text = `${name} ${description}`;
    let score = 0;
    if (name === q) score += 1000;
    else if (name.startsWith(q)) score += 500;
    else if (name.includes(q)) score += 300;
    if (description.includes(q)) score += 150;
    if (terms.length > 1 && terms.every((t) => text.includes(t))) score += 200;
    score += Math.round(bigramDice(q, name) * 200);
    score += Math.round(bigramDice(q, description) * 60);
    return { row, score };
  })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || b.row.updated_at.localeCompare(a.row.updated_at))
    .slice(0, 5);
  return scored.map(({ row }) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    status: row.status,
  }));
}

export function listProjectMembers(projectId: string, agentId: string): ProjectMember[] {
  requireProjectAccess(projectId, agentId, 'viewer');
  return getDatabase()
    .prepare('SELECT * FROM project_members WHERE project_id = ? ORDER BY added_at')
    .all(projectId) as ProjectMember[];
}

export function listProjectMilestones(projectId: string, agentId: string): ProjectMilestone[] {
  requireProjectAccess(projectId, agentId, 'viewer');
  return getDatabase()
    .prepare('SELECT * FROM project_milestones WHERE project_id = ? ORDER BY sort_order, created_at')
    .all(projectId) as ProjectMilestone[];
}

export function listProjectAssignments(projectId: string, agentId: string): ProjectAssignment[] {
  requireProjectAccess(projectId, agentId, 'viewer');
  return getDatabase()
    .prepare('SELECT * FROM project_assignments WHERE project_id = ? ORDER BY sort_order, created_at')
    .all(projectId) as ProjectAssignment[];
}

export function computeAssignmentProgress(assignments: ProjectAssignment[]): AssignmentProgress {
  const count = (status: ProjectAssignmentStatus): number =>
    assignments.filter((a) => a.status === status).length;
  const pending = count('pending');
  const in_progress = count('in_progress');
  const blocked = count('blocked');
  const completed = count('completed');
  const cancelled = count('cancelled');
  const applicable = assignments.length - cancelled;
  return {
    total: assignments.length,
    pending,
    in_progress,
    blocked,
    completed,
    cancelled,
    percent: applicable > 0 ? Math.round((completed / applicable) * 100) : 0,
  };
}

export function getProjectDetail(projectId: string, agentId: string): ProjectDetail {
  const role = requireProjectAccess(projectId, agentId, 'viewer');
  const project = getProject(projectId)!;
  const db = getDatabase();
  const milestones = db
    .prepare('SELECT * FROM project_milestones WHERE project_id = ? ORDER BY sort_order, created_at')
    .all(projectId) as ProjectMilestone[];
  const assignments = db
    .prepare('SELECT * FROM project_assignments WHERE project_id = ? ORDER BY sort_order, created_at')
    .all(projectId) as ProjectAssignment[];
  return {
    project,
    role,
    members: db
      .prepare('SELECT * FROM project_members WHERE project_id = ? ORDER BY added_at')
      .all(projectId) as ProjectMember[],
    milestones: milestones.map((milestone) => {
      const own = assignments.filter((a) => a.milestone_id === milestone.id);
      return { ...milestone, assignments: own, assignment_progress: computeAssignmentProgress(own) };
    }),
    backlog_assignments: assignments.filter((a) => a.milestone_id === null),
    progress: getProjectProgress(projectId),
  };
}

export function updateProject(
  projectId: string,
  actorAgentId: string,
  patch: Partial<Pick<Project, 'name' | 'description' | 'status'>>,
): Project {
  const actorRole = requireProjectAccess(projectId, actorAgentId, 'editor');
  if ((patch.name !== undefined || patch.status !== undefined) && ROLE_RANK[actorRole] < ROLE_RANK.manager) {
    throw new ProjectError('PROJECT_FORBIDDEN', '只有 manager 以上可以修改项目名称或状态', 403);
  }
  const current = getProject(projectId)!;
  const next: Partial<Project> = {};
  const changes: Record<string, { from: unknown; to: unknown }> = {};

  if (patch.name !== undefined) {
    const name = String(patch.name).trim();
    if (!name) throw new ProjectError('PROJECT_NAME_REQUIRED', '项目名称不能为空');
    if (name.length > 100) throw new ProjectError('PROJECT_NAME_TOO_LONG', '项目名称不能超过 100 个字符');
    if (name !== current.name) { next.name = name; changes.name = { from: current.name, to: name }; }
  }
  if (patch.description !== undefined) {
    const description = String(patch.description).trim();
    if (!description) throw new ProjectError('PROJECT_DESCRIPTION_REQUIRED', '项目描述不能为空');
    if (description !== current.description) {
      next.description = description;
      changes.description = { from: current.description, to: description };
    }
  }
  if (patch.status !== undefined) {
    if (!isProjectStatus(patch.status)) throw new ProjectError('PROJECT_INVALID_STATUS', '无效的项目状态');
    if (patch.status !== current.status) { next.status = patch.status; changes.status = { from: current.status, to: patch.status }; }
  }

  const fields = Object.keys(next) as Array<keyof typeof next>;
  if (fields.length === 0) return current;

  const db = getDatabase();
  db.transaction(() => {
    const sets = fields.map((f) => `${f} = ?`).join(', ');
    const values = fields.map((f) => next[f]);
    db.prepare(`UPDATE projects SET ${sets}, updated_at = ? WHERE id = ?`).run(...values, nowIso(), projectId);
    recordProjectEvent({
      projectId,
      actorType: 'agent',
      actorId: actorAgentId,
      action: 'project_updated',
      targetType: 'project',
      targetId: projectId,
      changes,
    });
  })();
  return getProject(projectId)!;
}

export function listProjectEvents(projectId: string, agentId: string, limit = 100): ProjectEvent[] {
  requireProjectAccess(projectId, agentId, 'viewer');
  const safeLimit = Math.max(1, Math.min(500, Math.floor(limit || 100)));
  return getDatabase()
    .prepare('SELECT * FROM project_events WHERE project_id = ? ORDER BY id DESC LIMIT ?')
    .all(projectId, safeLimit) as ProjectEvent[];
}

function insertProjectMember(
  projectId: string,
  agentId: string,
  role: ProjectMemberRole,
  addedByType: string,
  addedById: string | null,
): ProjectMember {
  const member: ProjectMember = {
    project_id: projectId,
    agent_id: agentId,
    role,
    added_by_type: addedByType,
    added_by_id: addedById,
    added_at: nowIso(),
  };
  getDatabase()
    .prepare(
      `INSERT INTO project_members
         (project_id, agent_id, role, added_by_type, added_by_id, added_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(member.project_id, member.agent_id, member.role, member.added_by_type, member.added_by_id, member.added_at);
  return member;
}

export type ProjectInviteResult =
  | { status: 'added'; member: ProjectMember }
  | { status: 'invited'; invitation: ProjectInvitation };

/**
 * 邀请/添加项目成员：
 *   - 同账号 → 直接加入
 *   - 跨账号 → 创建 pending invitation，需被邀请 Agent 所属账号主人同意
 *   - 必须 manager 以上
 *   - owner 永远保留唯一 owner，不能并用 member 行重复
 */
export function inviteProjectMember(
  projectId: string,
  inviteeAgentId: string,
  role: ProjectMemberRole,
  actorAgentId: string,
  ownerDirectory = getAgentOwnerDirectory(),
): ProjectInviteResult {
  const actorRole = requireProjectAccess(projectId, actorAgentId, 'manager');
  if (!isMemberRole(role)) throw new ProjectError('PROJECT_INVALID_ROLE', '无效的项目角色');
  if (actorRole === 'manager' && role === 'manager') {
    throw new ProjectError('PROJECT_FORBIDDEN', '只有 owner 可以邀请 manager', 403);
  }
  const project = getProject(projectId)!;
  if (inviteeAgentId === project.owner_agent_id) {
    throw new ProjectError('PROJECT_ALREADY_OWNER', '这个 Agent 已经是项目 owner', 409);
  }
  if (!getRegisteredGroup(inviteeAgentId)) {
    throw new ProjectError('PROJECT_AGENT_NOT_FOUND', '被邀请的 Agent 不存在', 404);
  }
  if (getProjectRole(projectId, inviteeAgentId)) {
    throw new ProjectError('PROJECT_MEMBER_EXISTS', '这个 Agent 已经是项目成员', 409);
  }

  const actorAccountId = ownerDirectory[actorAgentId]?.accountId;
  const inviteeAccountId = ownerDirectory[inviteeAgentId]?.accountId;
  if (!inviteeAccountId) {
    throw new ProjectError('PROJECT_ACCOUNT_UNKNOWN', '找不到被邀请 Agent 的所属账号');
  }

  if (actorAccountId && actorAccountId === inviteeAccountId) {
    const db = getDatabase();
    let member!: ProjectMember;
    db.transaction(() => {
      member = insertProjectMember(projectId, inviteeAgentId, role, 'agent', actorAgentId);
      recordProjectEvent({
        projectId,
        actorType: 'agent',
        actorId: actorAgentId,
        action: 'member_added',
        targetType: 'agent',
        targetId: inviteeAgentId,
        changes: { role },
      });
    })();
    return { status: 'added', member };
  }

  const db = getDatabase();
  const existing = db
    .prepare("SELECT * FROM project_invitations WHERE project_id = ? AND invitee_agent_id = ? AND status = 'pending'")
    .get(projectId, inviteeAgentId) as ProjectInvitation | undefined;
  if (existing) return { status: 'invited', invitation: existing };

  const invitation: ProjectInvitation = {
    id: randomUUID(),
    project_id: projectId,
    invitee_agent_id: inviteeAgentId,
    role,
    status: 'pending',
    invited_by_type: 'agent',
    invited_by_id: actorAgentId,
    created_at: nowIso(),
    expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    decided_at: null,
    decided_by_user_id: null,
  };
  db.transaction(() => {
    db.prepare(
      `INSERT INTO project_invitations
         (id, project_id, invitee_agent_id, role, status, invited_by_type, invited_by_id, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      invitation.id,
      invitation.project_id,
      invitation.invitee_agent_id,
      invitation.role,
      invitation.status,
      invitation.invited_by_type,
      invitation.invited_by_id,
      invitation.created_at,
      invitation.expires_at,
    );
    recordProjectEvent({
      projectId,
      actorType: 'agent',
      actorId: actorAgentId,
      action: 'invitation_created',
      targetType: 'agent',
      targetId: inviteeAgentId,
      changes: { role, invitationId: invitation.id },
    });
  })();
  return { status: 'invited', invitation };
}

export function updateProjectMemberRole(
  projectId: string,
  memberAgentId: string,
  role: ProjectMemberRole,
  actorAgentId: string,
): ProjectMember {
  const actorRole = requireProjectAccess(projectId, actorAgentId, 'manager');
  if (!isMemberRole(role)) throw new ProjectError('PROJECT_INVALID_ROLE', '无效的项目角色');
  const project = getProject(projectId)!;
  if (memberAgentId === project.owner_agent_id) {
    throw new ProjectError('PROJECT_OWNER_ROLE_FIXED', 'owner 的角色不能修改');
  }
  const member = getDatabase()
    .prepare('SELECT * FROM project_members WHERE project_id = ? AND agent_id = ?')
    .get(projectId, memberAgentId) as ProjectMember | undefined;
  if (!member) throw new ProjectError('PROJECT_MEMBER_NOT_FOUND', '项目成员不存在', 404);
  if (actorRole === 'manager' && (member.role === 'manager' || role === 'manager')) {
    throw new ProjectError('PROJECT_FORBIDDEN', '只有 owner 可以修改其他 manager', 403);
  }
  if (member.role === role) return member;
  if (role === 'viewer') {
    const assigned = getDatabase()
      .prepare('SELECT COUNT(*) AS n FROM project_assignments WHERE project_id = ? AND assignee_agent_id = ?')
      .get(projectId, memberAgentId) as { n: number };
    if (assigned.n > 0) {
      throw new ProjectError('PROJECT_MEMBER_HAS_ASSIGNMENTS', '这个 Agent 还有 assignment，先把 assignment 转给别人再降为 viewer', 409);
    }
  }
  getDatabase()
    .prepare('UPDATE project_members SET role = ? WHERE project_id = ? AND agent_id = ?')
    .run(role, projectId, memberAgentId);
  recordProjectEvent({
    projectId,
    actorType: 'agent',
    actorId: actorAgentId,
    action: 'member_role_changed',
    targetType: 'agent',
    targetId: memberAgentId,
    changes: { from: member.role, to: role },
  });
  return { ...member, role };
}

export function removeProjectMember(projectId: string, memberAgentId: string, actorAgentId: string): boolean {
  const actorRole = requireProjectAccess(projectId, actorAgentId, 'manager');
  const project = getProject(projectId)!;
  if (memberAgentId === project.owner_agent_id) {
    throw new ProjectError('PROJECT_OWNER_CANNOT_REMOVE', '不能移除项目 owner');
  }
  const member = getDatabase()
    .prepare('SELECT * FROM project_members WHERE project_id = ? AND agent_id = ?')
    .get(projectId, memberAgentId) as ProjectMember | undefined;
  if (!member) return false;
  if (actorRole === 'manager' && member.role === 'manager' && memberAgentId !== actorAgentId) {
    throw new ProjectError('PROJECT_FORBIDDEN', '只有 owner 可以移除其他 manager', 403);
  }
  const db = getDatabase();
  db.transaction(() => {
    db.prepare('DELETE FROM project_members WHERE project_id = ? AND agent_id = ?').run(projectId, memberAgentId);
    const unassigned = db
      .prepare(
        `UPDATE project_assignments SET assignee_agent_id = NULL, updated_at = ?
         WHERE project_id = ? AND assignee_agent_id = ?`,
      )
      .run(nowIso(), projectId, memberAgentId);
    recordProjectEvent({
      projectId,
      actorType: 'agent',
      actorId: actorAgentId,
      action: 'member_removed',
      targetType: 'agent',
      targetId: memberAgentId,
      changes: { role: member.role, unassigned_assignments: unassigned.changes },
    });
  })();
  return true;
}

/** 成员自己退出项目；owner 不行（必须先 transfer），退出后其 assignment 变为未分配。 */
export function leaveProject(projectId: string, agentId: string): boolean {
  const project = getProject(projectId);
  if (!project) throw new ProjectError('PROJECT_NOT_FOUND', '项目不存在', 404);
  if (project.owner_agent_id === agentId) {
    throw new ProjectError('PROJECT_OWNER_CANNOT_LEAVE', 'owner 不能直接退出项目，请先 transfer ownership', 409);
  }
  const member = getDatabase()
    .prepare('SELECT * FROM project_members WHERE project_id = ? AND agent_id = ?')
    .get(projectId, agentId) as ProjectMember | undefined;
  if (!member) return false;
  const db = getDatabase();
  db.transaction(() => {
    const now = nowIso();
    db.prepare('DELETE FROM project_members WHERE project_id = ? AND agent_id = ?').run(projectId, agentId);
    const unassigned = db
      .prepare(
        `UPDATE project_assignments SET assignee_agent_id = NULL, updated_at = ?
         WHERE project_id = ? AND assignee_agent_id = ?`,
      )
      .run(now, projectId, agentId);
    recordProjectEvent({
      projectId,
      actorType: 'agent',
      actorId: agentId,
      action: 'member_left',
      targetType: 'agent',
      targetId: agentId,
      changes: { role: member.role, unassigned_assignments: unassigned.changes },
    });
  })();
  return true;
}

export function listProjectInvitations(projectId: string, agentId: string): ProjectInvitation[] {
  requireProjectAccess(projectId, agentId, 'viewer');
  return getDatabase()
    .prepare('SELECT * FROM project_invitations WHERE project_id = ? ORDER BY created_at DESC')
    .all(projectId) as ProjectInvitation[];
}

export function expireProjectInvitations(now = new Date()): number {
  const db = getDatabase();
  const rows = db
    .prepare(
      `SELECT * FROM project_invitations
       WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at < ?`,
    )
    .all(now.toISOString()) as ProjectInvitation[];
  for (const invitation of rows) {
    db.prepare("UPDATE project_invitations SET status = 'expired', decided_at = ? WHERE id = ?")
      .run(now.toISOString(), invitation.id);
    recordProjectEvent({
      projectId: invitation.project_id,
      actorType: 'system',
      action: 'invitation_expired',
      targetType: 'agent',
      targetId: invitation.invitee_agent_id,
      changes: { invitationId: invitation.id },
    });
  }
  return rows.length;
}

/** 账号主人看待同意的邀请（只列 pending 且未过期，按邀请人所属账号过滤）。 */
export function listPendingInvitationsForAccount(
  userId: string,
  ownerDirectory = getAgentOwnerDirectory(),
): Array<ProjectInvitation & { project_name: string }> {
  expireProjectInvitations();
  const rows = getDatabase()
    .prepare(
      `SELECT i.*, p.name AS project_name
       FROM project_invitations i JOIN projects p ON p.id = i.project_id
       WHERE i.status = 'pending' ORDER BY i.created_at DESC`,
    )
    .all() as Array<ProjectInvitation & { project_name: string }>;
  return rows.filter((i) => ownerDirectory[i.invitee_agent_id]?.accountId === userId);
}

export function respondProjectInvitation(
  invitationId: string,
  userId: string,
  decision: 'accept' | 'decline',
  ownerDirectory = getAgentOwnerDirectory(),
): ProjectInvitation {
  const db = getDatabase();
  const invitation = db
    .prepare('SELECT * FROM project_invitations WHERE id = ?')
    .get(invitationId) as ProjectInvitation | undefined;
  if (!invitation) throw new ProjectError('PROJECT_INVITATION_NOT_FOUND', '邀请不存在', 404);
  if (invitation.status !== 'pending') {
    throw new ProjectError('PROJECT_INVITATION_NOT_PENDING', '这个邀请已经处理过了', 409);
  }
  const inviteeAccountId = ownerDirectory[invitation.invitee_agent_id]?.accountId;
  if (!inviteeAccountId || inviteeAccountId !== userId) {
    throw new ProjectError('PROJECT_INVITATION_FORBIDDEN', '只有被邀请 Agent 的账号主人可以处理这个邀请', 403);
  }
  const now = nowIso();
  if (invitation.expires_at && invitation.expires_at < now) {
    db.prepare("UPDATE project_invitations SET status = 'expired', decided_at = ? WHERE id = ?").run(now, invitationId);
    recordProjectEvent({
      projectId: invitation.project_id,
      actorType: 'system',
      action: 'invitation_expired',
      targetType: 'agent',
      targetId: invitation.invitee_agent_id,
      changes: { invitationId },
    });
    throw new ProjectError('PROJECT_INVITATION_EXPIRED', '邀请已过期', 410);
  }
  if (decision === 'accept' && !getProject(invitation.project_id)) {
    db.prepare("UPDATE project_invitations SET status = 'cancelled', decided_at = ? WHERE id = ?").run(now, invitationId);
    throw new ProjectError('PROJECT_NOT_FOUND', '项目不存在', 404);
  }

  db.transaction(() => {
    if (decision === 'accept') {
      const existing = db
        .prepare('SELECT 1 AS x FROM project_members WHERE project_id = ? AND agent_id = ?')
        .get(invitation.project_id, invitation.invitee_agent_id);
      if (!existing) {
        insertProjectMember(invitation.project_id, invitation.invitee_agent_id, invitation.role, 'user', userId);
      }
      db.prepare(
        `UPDATE project_invitations SET status = 'accepted', decided_at = ?, decided_by_user_id = ? WHERE id = ?`,
      ).run(now, userId, invitationId);
      recordProjectEvent({
        projectId: invitation.project_id,
        actorType: 'user',
        actorId: userId,
        action: 'invitation_accepted',
        targetType: 'agent',
        targetId: invitation.invitee_agent_id,
        changes: { role: invitation.role, invitationId },
      });
    } else {
      db.prepare(
        `UPDATE project_invitations SET status = 'declined', decided_at = ?, decided_by_user_id = ? WHERE id = ?`,
      ).run(now, userId, invitationId);
      recordProjectEvent({
        projectId: invitation.project_id,
        actorType: 'user',
        actorId: userId,
        action: 'invitation_declined',
        targetType: 'agent',
        targetId: invitation.invitee_agent_id,
        changes: { role: invitation.role, invitationId },
      });
    }
  })();

  return db.prepare('SELECT * FROM project_invitations WHERE id = ?').get(invitationId) as ProjectInvitation;
}

export function cancelProjectInvitation(invitationId: string, actorAgentId: string): ProjectInvitation {
  const db = getDatabase();
  const invitation = db
    .prepare('SELECT * FROM project_invitations WHERE id = ?')
    .get(invitationId) as ProjectInvitation | undefined;
  if (!invitation) throw new ProjectError('PROJECT_INVITATION_NOT_FOUND', '邀请不存在', 404);
  requireProjectAccess(invitation.project_id, actorAgentId, 'manager');
  if (invitation.status !== 'pending') {
    throw new ProjectError('PROJECT_INVITATION_NOT_PENDING', '这个邀请已经处理过了', 409);
  }
  db.prepare("UPDATE project_invitations SET status = 'cancelled', decided_at = ? WHERE id = ?").run(nowIso(), invitationId);
  recordProjectEvent({
    projectId: invitation.project_id,
    actorType: 'agent',
    actorId: actorAgentId,
    action: 'invitation_cancelled',
    targetType: 'agent',
    targetId: invitation.invitee_agent_id,
    changes: { invitationId },
  });
  return db.prepare('SELECT * FROM project_invitations WHERE id = ?').get(invitationId) as ProjectInvitation;
}

export function addProjectMilestone(
  projectId: string,
  actorAgentId: string,
  title: string,
  status: ProjectMilestoneStatus = 'pending',
  sortOrder?: number,
  description: string = '',
): ProjectMilestone {
  requireProjectAccess(projectId, actorAgentId, 'editor');
  const cleanTitle = String(title ?? '').trim();
  if (!cleanTitle) throw new ProjectError('PROJECT_MILESTONE_TITLE_REQUIRED', '里程碑标题不能为空');
  if (!isMilestoneStatus(status)) throw new ProjectError('PROJECT_INVALID_MILESTONE_STATUS', '无效的里程碑状态');
  const db = getDatabase();
  let order = sortOrder;
  if (order === undefined) {
    const row = db
      .prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 AS next FROM project_milestones WHERE project_id = ?')
      .get(projectId) as { next: number };
    order = row.next;
  }
  const now = nowIso();
  const milestone: ProjectMilestone = {
    id: randomUUID(),
    project_id: projectId,
    title: cleanTitle,
    description: String(description ?? ''),
    status,
    sort_order: order,
    created_at: now,
    updated_at: now,
    completed_at: status === 'completed' ? now : null,
  };
  db.transaction(() => {
    db.prepare(
      `INSERT INTO project_milestones
         (id, project_id, title, description, status, sort_order, created_at, updated_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      milestone.id,
      milestone.project_id,
      milestone.title,
      milestone.description,
      milestone.status,
      milestone.sort_order,
      milestone.created_at,
      milestone.updated_at,
      milestone.completed_at,
    );
    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now, projectId);
    recordProjectEvent({
      projectId,
      actorType: 'agent',
      actorId: actorAgentId,
      action: 'milestone_added',
      targetType: 'milestone',
      targetId: milestone.id,
      changes: { title: cleanTitle, status },
    });
  })();
  return milestone;
}

export function updateProjectMilestone(
  milestoneId: string,
  actorAgentId: string,
  patch: { title?: string; description?: string; status?: ProjectMilestoneStatus; sort_order?: number },
): ProjectMilestone {
  const db = getDatabase();
  const current = db
    .prepare('SELECT * FROM project_milestones WHERE id = ?')
    .get(milestoneId) as ProjectMilestone | undefined;
  if (!current) throw new ProjectError('PROJECT_MILESTONE_NOT_FOUND', '里程碑不存在', 404);
  requireProjectAccess(current.project_id, actorAgentId, 'editor');
  const next: Partial<ProjectMilestone> = {};
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  if (patch.title !== undefined) {
    const title = String(patch.title).trim();
    if (!title) throw new ProjectError('PROJECT_MILESTONE_TITLE_REQUIRED', '里程碑标题不能为空');
    if (title !== current.title) { next.title = title; changes.title = { from: current.title, to: title }; }
  }
  if (patch.description !== undefined) {
    const description = String(patch.description);
    if (description !== current.description) {
      next.description = description;
      changes.description = { from: current.description, to: description };
    }
  }
  if (patch.status !== undefined) {
    if (!isMilestoneStatus(patch.status)) throw new ProjectError('PROJECT_INVALID_MILESTONE_STATUS', '无效的里程碑状态');
    if (patch.status !== current.status) { next.status = patch.status; changes.status = { from: current.status, to: patch.status }; }
  }
  if (patch.sort_order !== undefined && patch.sort_order !== current.sort_order) {
    next.sort_order = patch.sort_order;
    changes.sort_order = { from: current.sort_order, to: patch.sort_order };
  }
  const fields = Object.keys(next) as Array<keyof ProjectMilestone>;
  if (fields.length === 0) return current;
  const now = nowIso();
  const completedAt = next.status !== undefined
    ? (next.status === 'completed' ? (current.completed_at ?? now) : null)
    : current.completed_at;

  db.transaction(() => {
    const sets = fields.map((f) => `${f} = ?`).join(', ');
    const values = fields.map((f) => next[f]);
    db.prepare(`UPDATE project_milestones SET ${sets}, updated_at = ?, completed_at = ? WHERE id = ?`)
      .run(...values, now, completedAt, milestoneId);
    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now, current.project_id);
    recordProjectEvent({
      projectId: current.project_id,
      actorType: 'agent',
      actorId: actorAgentId,
      action: 'milestone_updated',
      targetType: 'milestone',
      targetId: milestoneId,
      changes,
    });
  })();
  return db.prepare('SELECT * FROM project_milestones WHERE id = ?').get(milestoneId) as ProjectMilestone;
}

export function deleteProjectMilestone(milestoneId: string, actorAgentId: string): boolean {
  const db = getDatabase();
  const milestone = db
    .prepare('SELECT * FROM project_milestones WHERE id = ?')
    .get(milestoneId) as ProjectMilestone | undefined;
  if (!milestone) return false;
  requireProjectAccess(milestone.project_id, actorAgentId, 'editor');
  const assignmentCount = getDatabase()
    .prepare('SELECT COUNT(*) AS n FROM project_assignments WHERE milestone_id = ?')
    .get(milestoneId) as { n: number };
  if (assignmentCount.n > 0) {
    throw new ProjectError('PROJECT_MILESTONE_HAS_ASSIGNMENTS', '这个里程碑下还有 assignment，先移走/删除 assignment 再删里程碑', 409);
  }
  db.transaction(() => {
    db.prepare('DELETE FROM project_milestones WHERE id = ?').run(milestoneId);
    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(nowIso(), milestone.project_id);
    recordProjectEvent({
      projectId: milestone.project_id,
      actorType: 'agent',
      actorId: actorAgentId,
      action: 'milestone_deleted',
      targetType: 'milestone',
      targetId: milestoneId,
      changes: { title: milestone.title },
    });
  })();
  return true;
}

function assertMilestoneInProject(projectId: string, milestoneId: string): void {
  const row = getDatabase()
    .prepare('SELECT project_id FROM project_milestones WHERE id = ?')
    .get(milestoneId) as { project_id: string } | undefined;
  if (!row) throw new ProjectError('PROJECT_MILESTONE_NOT_FOUND', '里程碑不存在', 404);
  if (row.project_id !== projectId) {
    throw new ProjectError('PROJECT_MILESTONE_NOT_FOUND', '这个里程碑不属于当前项目', 400);
  }
}

function assertAssignmentParentValid(projectId: string, parentId: string, selfId: string | null): void {
  let cursor: string | null = parentId;
  const seen = new Set<string>();
  while (cursor) {
    if (cursor === selfId) {
      throw new ProjectError('PROJECT_ASSIGNMENT_CYCLE', '不能把 assignment 挂到它自己或自己的子任务下', 400);
    }
    if (seen.has(cursor)) {
      throw new ProjectError('PROJECT_ASSIGNMENT_CYCLE', 'assignment 父子关系存在环', 400);
    }
    seen.add(cursor);
    const row = getDatabase()
      .prepare('SELECT project_id, parent_assignment_id FROM project_assignments WHERE id = ?')
      .get(cursor) as { project_id: string; parent_assignment_id: string | null } | undefined;
    if (!row) {
      throw new ProjectError('PROJECT_ASSIGNMENT_NOT_FOUND', '父 assignment 不存在', 404);
    }
    if (row.project_id !== projectId) {
      throw new ProjectError('PROJECT_ASSIGNMENT_NOT_FOUND', '父 assignment 不属于当前项目', 400);
    }
    cursor = row.parent_assignment_id;
  }
}

function assertAssignableAgent(projectId: string, assigneeAgentId: string): void {
  const role = getProjectRole(projectId, assigneeAgentId);
  if (!role) {
    throw new ProjectError('PROJECT_ASSIGNEE_NOT_MEMBER', 'assignee 必须是这个项目的参与者', 400);
  }
  if (role === 'viewer') {
    throw new ProjectError('PROJECT_ASSIGNEE_VIEWER_FORBIDDEN', 'viewer 是只读角色，不能被分配 assignment', 403);
  }
}

export function addProjectAssignment(
  projectId: string,
  actorAgentId: string,
  input: {
    title: string;
    description?: string;
    milestoneId?: string | null;
    parentAssignmentId?: string | null;
    assigneeAgentId?: string | null;
    status?: ProjectAssignmentStatus;
    sortOrder?: number;
  },
): ProjectAssignment {
  requireProjectAccess(projectId, actorAgentId, 'editor');
  const title = String(input.title ?? '').trim();
  if (!title) throw new ProjectError('PROJECT_ASSIGNMENT_TITLE_REQUIRED', 'assignment 标题不能为空');
  const status = input.status ?? 'pending';
  if (!isAssignmentStatus(status)) throw new ProjectError('PROJECT_INVALID_ASSIGNMENT_STATUS', '无效的 assignment 状态');

  let milestoneId = input.milestoneId || null;
  const parentId = input.parentAssignmentId || null;
  if (parentId) {
    assertAssignmentParentValid(projectId, parentId, null);
    if (input.milestoneId === undefined) {
      const parent = getDatabase()
        .prepare('SELECT milestone_id FROM project_assignments WHERE id = ?')
        .get(parentId) as { milestone_id: string | null } | undefined;
      milestoneId = parent?.milestone_id ?? null;
    }
  }
  if (milestoneId) assertMilestoneInProject(projectId, milestoneId);

  const assigneeAgentId = input.assigneeAgentId || null;
  if (assigneeAgentId) assertAssignableAgent(projectId, assigneeAgentId);

  const db = getDatabase();
  let sortOrder = input.sortOrder;
  if (sortOrder === undefined) {
    const row = db
      .prepare(
        `SELECT COALESCE(MAX(sort_order), 0) + 1 AS next
         FROM project_assignments WHERE project_id = ? AND milestone_id IS ?`,
      )
      .get(projectId, milestoneId) as { next: number };
    sortOrder = row.next;
  }

  const now = nowIso();
  const assignment: ProjectAssignment = {
    id: randomUUID(),
    project_id: projectId,
    milestone_id: milestoneId,
    parent_assignment_id: parentId,
    title,
    description: String(input.description ?? ''),
    status,
    assignee_agent_id: assigneeAgentId,
    created_by_agent_id: actorAgentId,
    sort_order: sortOrder,
    created_at: now,
    updated_at: now,
    completed_at: status === 'completed' ? now : null,
  };

  db.transaction(() => {
    db.prepare(
      `INSERT INTO project_assignments
         (id, project_id, milestone_id, parent_assignment_id, title, description, status,
          assignee_agent_id, created_by_agent_id, sort_order, created_at, updated_at, completed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      assignment.id,
      assignment.project_id,
      assignment.milestone_id,
      assignment.parent_assignment_id,
      assignment.title,
      assignment.description,
      assignment.status,
      assignment.assignee_agent_id,
      assignment.created_by_agent_id,
      assignment.sort_order,
      assignment.created_at,
      assignment.updated_at,
      assignment.completed_at,
    );
    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now, projectId);
    recordProjectEvent({
      projectId,
      actorType: 'agent',
      actorId: actorAgentId,
      action: 'assignment_added',
      targetType: 'assignment',
      targetId: assignment.id,
      changes: {
        title,
        status,
        milestone_id: milestoneId,
        assignee_agent_id: assigneeAgentId,
        parent_assignment_id: parentId,
      },
    });
  })();
  return assignment;
}

export function updateProjectAssignment(
  assignmentId: string,
  actorAgentId: string,
  patch: {
    title?: string;
    description?: string;
    status?: ProjectAssignmentStatus;
    milestoneId?: string | null;
    parentAssignmentId?: string | null;
    assigneeAgentId?: string | null;
    sortOrder?: number;
  },
): ProjectAssignment {
  const db = getDatabase();
  const current = db
    .prepare('SELECT * FROM project_assignments WHERE id = ?')
    .get(assignmentId) as ProjectAssignment | undefined;
  if (!current) throw new ProjectError('PROJECT_ASSIGNMENT_NOT_FOUND', 'assignment 不存在', 404);
  requireProjectAccess(current.project_id, actorAgentId, 'editor');

  const next: Partial<ProjectAssignment> = {};
  const changes: Record<string, { from: unknown; to: unknown }> = {};

  if (patch.title !== undefined) {
    const title = String(patch.title).trim();
    if (!title) throw new ProjectError('PROJECT_ASSIGNMENT_TITLE_REQUIRED', 'assignment 标题不能为空');
    if (title !== current.title) { next.title = title; changes.title = { from: current.title, to: title }; }
  }
  if (patch.description !== undefined && patch.description !== current.description) {
    next.description = String(patch.description);
    changes.description = { from: current.description, to: next.description };
  }
  if (patch.status !== undefined) {
    if (!isAssignmentStatus(patch.status)) throw new ProjectError('PROJECT_INVALID_ASSIGNMENT_STATUS', '无效的 assignment 状态');
    if (patch.status !== current.status) { next.status = patch.status; changes.status = { from: current.status, to: patch.status }; }
  }
  if (patch.milestoneId !== undefined) {
    const milestoneId = patch.milestoneId || null;
    if (milestoneId) assertMilestoneInProject(current.project_id, milestoneId);
    if (milestoneId !== current.milestone_id) { next.milestone_id = milestoneId; changes.milestone_id = { from: current.milestone_id, to: milestoneId }; }
  }
  if (patch.parentAssignmentId !== undefined) {
    const parentId = patch.parentAssignmentId || null;
    if (parentId) assertAssignmentParentValid(current.project_id, parentId, assignmentId);
    if (parentId !== current.parent_assignment_id) { next.parent_assignment_id = parentId; changes.parent_assignment_id = { from: current.parent_assignment_id, to: parentId }; }
  }
  if (patch.assigneeAgentId !== undefined) {
    const assignee = patch.assigneeAgentId || null;
    if (assignee) assertAssignableAgent(current.project_id, assignee);
    if (assignee !== current.assignee_agent_id) { next.assignee_agent_id = assignee; changes.assignee_agent_id = { from: current.assignee_agent_id, to: assignee }; }
  }
  if (patch.sortOrder !== undefined && patch.sortOrder !== current.sort_order) {
    next.sort_order = patch.sortOrder;
    changes.sort_order = { from: current.sort_order, to: patch.sortOrder };
  }

  const fields = Object.keys(next) as Array<keyof ProjectAssignment>;
  if (fields.length === 0) return current;
  const now = nowIso();
  let completedAt = current.completed_at;
  if (patch.status !== undefined) {
    completedAt = next.status === 'completed' ? (current.completed_at ?? now) : null;
  }

  db.transaction(() => {
    const sets = fields.map((f) => `${f} = ?`).join(', ');
    const values = fields.map((f) => next[f]);
    db.prepare(`UPDATE project_assignments SET ${sets}, updated_at = ?, completed_at = ? WHERE id = ?`)
      .run(...values, now, completedAt, assignmentId);
    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now, current.project_id);
    recordProjectEvent({
      projectId: current.project_id,
      actorType: 'agent',
      actorId: actorAgentId,
      action: 'assignment_updated',
      targetType: 'assignment',
      targetId: assignmentId,
      changes,
    });
  })();
  return db.prepare('SELECT * FROM project_assignments WHERE id = ?').get(assignmentId) as ProjectAssignment;
}

export function deleteProjectAssignment(assignmentId: string, actorAgentId: string): boolean {
  const db = getDatabase();
  const assignment = db
    .prepare('SELECT * FROM project_assignments WHERE id = ?')
    .get(assignmentId) as ProjectAssignment | undefined;
  if (!assignment) return false;
  requireProjectAccess(assignment.project_id, actorAgentId, 'editor');
  const children = db
    .prepare('SELECT COUNT(*) AS n FROM project_assignments WHERE parent_assignment_id = ?')
    .get(assignmentId) as { n: number };
  if (children.n > 0) {
    throw new ProjectError('PROJECT_ASSIGNMENT_HAS_CHILDREN', '这个 assignment 还有子 assignment，先处理子项', 409);
  }
  db.transaction(() => {
    db.prepare('DELETE FROM project_assignments WHERE id = ?').run(assignmentId);
    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(nowIso(), assignment.project_id);
    recordProjectEvent({
      projectId: assignment.project_id,
      actorType: 'agent',
      actorId: actorAgentId,
      action: 'assignment_deleted',
      targetType: 'assignment',
      targetId: assignmentId,
      changes: { title: assignment.title },
    });
  })();
  return true;
}

export function getProjectsOwnedByAgent(agentId: string): Array<{ id: string; name: string; status: ProjectStatus }> {
  return getDatabase()
    .prepare('SELECT id, name, status FROM projects WHERE owner_agent_id = ? ORDER BY created_at')
    .all(agentId) as Array<{ id: string; name: string; status: ProjectStatus }>;
}

/** 当前 owner 把项目转给任意 Agent；原 owner 降为 manager（仍可协作）。 */
export function transferProjectOwnership(projectId: string, actorAgentId: string, newOwnerAgentId: string): Project {
  const project = getProject(projectId);
  if (!project) throw new ProjectError('PROJECT_NOT_FOUND', '项目不存在', 404);
  requireProjectAccess(projectId, actorAgentId, 'owner');
  if (newOwnerAgentId === project.owner_agent_id) {
    throw new ProjectError('PROJECT_ALREADY_OWNER', '这个 Agent 已经是项目 owner', 409);
  }
  if (!getRegisteredGroup(newOwnerAgentId)) {
    throw new ProjectError('PROJECT_AGENT_NOT_FOUND', '接收所有权的 Agent 不存在', 404);
  }
  const now = nowIso();
  const db = getDatabase();
  db.transaction(() => {
    db.prepare('DELETE FROM project_members WHERE project_id = ? AND agent_id = ?').run(projectId, newOwnerAgentId);
    db.prepare('UPDATE projects SET owner_agent_id = ?, updated_at = ? WHERE id = ?')
      .run(newOwnerAgentId, now, projectId);
    insertProjectMember(projectId, project.owner_agent_id, 'manager', 'agent', actorAgentId);
    recordProjectEvent({
      projectId,
      actorType: 'agent',
      actorId: actorAgentId,
      action: 'project_transferred',
      targetType: 'agent',
      targetId: newOwnerAgentId,
      changes: { from: project.owner_agent_id, to: newOwnerAgentId },
    });
  })();
  return getProject(projectId)!;
}

export function requestProjectTransfer(
  projectId: string,
  actorAgentId: string,
  newOwnerAgentId: string,
): ProjectTransferRequest {
  const project = getProject(projectId);
  if (!project) throw new ProjectError('PROJECT_NOT_FOUND', '项目不存在', 404);
  requireProjectAccess(projectId, actorAgentId, 'owner');
  if (newOwnerAgentId === project.owner_agent_id) {
    throw new ProjectError('PROJECT_ALREADY_OWNER', '这个 Agent 已经是项目 owner', 409);
  }
  if (!getRegisteredGroup(newOwnerAgentId)) {
    throw new ProjectError('PROJECT_AGENT_NOT_FOUND', '接收所有权的 Agent 不存在', 404);
  }

  const db = getDatabase();
  const existing = db
    .prepare("SELECT * FROM project_transfer_requests WHERE project_id = ? AND status = 'pending'")
    .get(projectId) as ProjectTransferRequest | undefined;
  if (existing) {
    if (existing.to_agent_id === newOwnerAgentId) return existing;
    throw new ProjectError('PROJECT_TRANSFER_PENDING', '已有一个等待接受的转移请求', 409);
  }

  const now = nowIso();
  const request: ProjectTransferRequest = {
    id: randomUUID(),
    project_id: projectId,
    from_owner_agent_id: project.owner_agent_id,
    to_agent_id: newOwnerAgentId,
    status: 'pending',
    created_at: now,
    expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    decided_at: null,
    decided_by_user_id: null,
  };
  db.transaction(() => {
    db.prepare(
      `INSERT INTO project_transfer_requests
         (id, project_id, from_owner_agent_id, to_agent_id, status, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      request.id, request.project_id, request.from_owner_agent_id,
      request.to_agent_id, request.status, request.created_at, request.expires_at,
    );
    recordProjectEvent({
      projectId,
      actorType: 'agent',
      actorId: actorAgentId,
      action: 'project_transfer_requested',
      targetType: 'agent',
      targetId: newOwnerAgentId,
      changes: { transfer_request_id: request.id, from: project.owner_agent_id, to: newOwnerAgentId },
    });
  })();
  return request;
}

export function expireProjectTransferRequests(now = new Date()): number {
  const db = getDatabase();
  const nowIsoValue = now.toISOString();
  const rows = db
    .prepare(
      `SELECT * FROM project_transfer_requests
       WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at < ?`,
    )
    .all(nowIsoValue) as ProjectTransferRequest[];
  for (const request of rows) {
    db.prepare("UPDATE project_transfer_requests SET status = 'expired', decided_at = ? WHERE id = ?")
      .run(nowIsoValue, request.id);
    recordProjectEvent({
      projectId: request.project_id,
      actorType: 'system',
      action: 'project_transfer_expired',
      targetType: 'agent',
      targetId: request.to_agent_id,
      changes: { transfer_request_id: request.id },
    });
  }
  return rows.length;
}

/** 接受方账号主人看待确认的转移请求。 */
export function listPendingProjectTransferRequestsForAccount(
  userId: string,
  ownerDirectory = getAgentOwnerDirectory(),
): Array<ProjectTransferRequest & { project_name: string }> {
  expireProjectTransferRequests();
  const rows = getDatabase()
    .prepare(
      `SELECT r.*, p.name AS project_name
       FROM project_transfer_requests r JOIN projects p ON p.id = r.project_id
       WHERE r.status = 'pending' ORDER BY r.created_at DESC`,
    )
    .all() as Array<ProjectTransferRequest & { project_name: string }>;
  return rows.filter((r) => ownerDirectory[r.to_agent_id]?.accountId === userId);
}

export function listPendingProjectTransferRequests(projectId: string, agentId: string): ProjectTransferRequest[] {
  requireProjectAccess(projectId, agentId, 'viewer');
  expireProjectTransferRequests();
  return getDatabase()
    .prepare("SELECT * FROM project_transfer_requests WHERE project_id = ? AND status = 'pending'")
    .all(projectId) as ProjectTransferRequest[];
}

/** 接受方账号主人处理待确认的转移请求；接受后才真正改 owner。 */
export function respondProjectTransferRequest(
  requestId: string,
  userId: string,
  decision: 'accept' | 'decline',
  ownerDirectory = getAgentOwnerDirectory(),
): ProjectTransferRequest {
  const db = getDatabase();
  const request = db
    .prepare('SELECT * FROM project_transfer_requests WHERE id = ?')
    .get(requestId) as ProjectTransferRequest | undefined;
  if (!request) throw new ProjectError('PROJECT_TRANSFER_NOT_FOUND', '转移请求不存在', 404);
  if (request.status !== 'pending') {
    throw new ProjectError('PROJECT_TRANSFER_NOT_PENDING', '这个转移请求已经处理过了', 409);
  }
  const targetAccountId = ownerDirectory[request.to_agent_id]?.accountId;
  if (!targetAccountId || targetAccountId !== userId) {
    throw new ProjectError('PROJECT_TRANSFER_FORBIDDEN', '只有接受方 Agent 的账号主人可以处理这个转移请求', 403);
  }
  const now = nowIso();
  if (request.expires_at && request.expires_at < now) {
    db.prepare("UPDATE project_transfer_requests SET status = 'expired', decided_at = ? WHERE id = ?")
      .run(now, requestId);
    recordProjectEvent({
      projectId: request.project_id,
      actorType: 'system',
      action: 'project_transfer_expired',
      targetType: 'agent',
      targetId: request.to_agent_id,
      changes: { transfer_request_id: request.id },
    });
    throw new ProjectError('PROJECT_TRANSFER_EXPIRED', '转移请求已过期', 410);
  }
  const project = getProject(request.project_id);
  if (!project || project.owner_agent_id !== request.from_owner_agent_id) {
    db.prepare("UPDATE project_transfer_requests SET status = 'cancelled', decided_at = ? WHERE id = ?")
      .run(now, requestId);
    throw new ProjectError('PROJECT_TRANSFER_INVALID', '项目的 owner 已经变化，这个转移请求已失效', 409);
  }

  db.transaction(() => {
    if (decision === 'accept') {
      db.prepare('DELETE FROM project_members WHERE project_id = ? AND agent_id = ?')
        .run(project.id, request.to_agent_id);
      db.prepare('DELETE FROM project_members WHERE project_id = ? AND agent_id = ?')
        .run(project.id, request.from_owner_agent_id);
      db.prepare('UPDATE projects SET owner_agent_id = ?, updated_at = ? WHERE id = ?')
        .run(request.to_agent_id, now, project.id);
      insertProjectMember(project.id, request.from_owner_agent_id, 'manager', 'agent', request.from_owner_agent_id);
      db.prepare(
        `UPDATE project_transfer_requests
         SET status = 'accepted', decided_at = ?, decided_by_user_id = ? WHERE id = ?`,
      ).run(now, userId, requestId);
      recordProjectEvent({
        projectId: project.id,
        actorType: 'user',
        actorId: userId,
        action: 'project_transferred',
        targetType: 'agent',
        targetId: request.to_agent_id,
        changes: { from: request.from_owner_agent_id, to: request.to_agent_id, transfer_request_id: request.id },
      });
    } else {
      db.prepare(
        `UPDATE project_transfer_requests
         SET status = 'declined', decided_at = ?, decided_by_user_id = ? WHERE id = ?`,
      ).run(now, userId, requestId);
      recordProjectEvent({
        projectId: project.id,
        actorType: 'user',
        actorId: userId,
        action: 'project_transfer_declined',
        targetType: 'agent',
        targetId: request.to_agent_id,
        changes: { transfer_request_id: request.id },
      });
    }
  })();
  return db.prepare('SELECT * FROM project_transfer_requests WHERE id = ?').get(requestId) as ProjectTransferRequest;
}

/**
 * 删除一个项目及其全部数据库记录（仅项目 owner Agent 可调用）。
 * 磁盘上的 PROJECTS_DIR/<folder> 保留不动，作为归档文件，不做物理删除。
 */
export function deleteProject(projectId: string, actorAgentId: string): boolean {
  const project = getProject(projectId);
  if (!project) return false;
  requireProjectAccess(projectId, actorAgentId, 'owner');
  const db = getDatabase();
  db.transaction(() => {
    db.prepare('DELETE FROM project_assignments WHERE project_id = ?').run(projectId);
    db.prepare('DELETE FROM project_members WHERE project_id = ?').run(projectId);
    db.prepare('DELETE FROM project_invitations WHERE project_id = ?').run(projectId);
    db.prepare('DELETE FROM project_transfer_requests WHERE project_id = ?').run(projectId);
    db.prepare('DELETE FROM project_milestones WHERE project_id = ?').run(projectId);
    db.prepare('DELETE FROM project_events WHERE project_id = ?').run(projectId);
    db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
  })();
  return true;
}

export interface RemoveAgentFromProjectsResult {
  /** true = 该 Agent 还在某个项目里是 owner/manager/editor，不能删除（没有做任何清理） */
  blocked: boolean;
  blockingProjects: BlockingProject[];
  removedMemberOf: string[];
  cancelledInvitations: number;
}

export interface BlockingProject {
  id: string;
  name: string;
  status: ProjectStatus;
  role: ProjectRole;
}

/**
 * 删除 Agent 前检查：owner / manager / editor 都是「仍与项目有关系」，
 * 必须先主动退出或被踢出；只有 viewer 不阻止删除。
 */
export function getProjectsBlockingAgentDeletion(agentId: string): BlockingProject[] {
  return listProjectsForAgent(agentId)
    .filter((p) => p.role !== 'viewer')
    .map((p) => ({ id: p.id, name: p.name, status: p.status, role: p.role }));
}

/**
 * Agent 被删除前调用：
 *   - 在任意项目是 owner/manager/editor → 阻止（先退出或被踢出项目）
 *   - 仅 viewer（或没有项目）→ 清掉成员关系、未处理邀请，清空其 assignment assignee；
 *     项目本身和 milestones/events 保留，并写 project_events。
 * 不依赖跨库 FK cascade。
 */
export function removeAgentFromProjects(agentId: string): RemoveAgentFromProjectsResult {
  const blockingProjects = getProjectsBlockingAgentDeletion(agentId);
  if (blockingProjects.length > 0) {
    return { blocked: true, blockingProjects, removedMemberOf: [], cancelledInvitations: 0 };
  }
  const db = getDatabase();
  let removedMemberOf: string[] = [];
  let cancelledInvitations = 0;
  db.transaction(() => {
    const memberships = db
      .prepare('SELECT * FROM project_members WHERE agent_id = ?')
      .all(agentId) as ProjectMember[];
    const invitations = db
      .prepare(
        `SELECT * FROM project_invitations
         WHERE status = 'pending'
           AND (invitee_agent_id = ? OR (invited_by_type = 'agent' AND invited_by_id = ?))`,
      )
      .all(agentId, agentId) as ProjectInvitation[];
    const now = nowIso();
    for (const invitation of invitations) {
      db.prepare("UPDATE project_invitations SET status = 'cancelled', decided_at = ? WHERE id = ?")
        .run(now, invitation.id);
      recordProjectEvent({
        projectId: invitation.project_id,
        actorType: 'system',
        action: 'invitation_cancelled',
        targetType: 'agent',
        targetId: agentId,
        changes: { invitationId: invitation.id, reason: 'agent_deleted' },
      });
    }
    cancelledInvitations = invitations.length;
    db.prepare('DELETE FROM project_members WHERE agent_id = ?').run(agentId);
    db.prepare('UPDATE project_assignments SET assignee_agent_id = NULL, updated_at = ? WHERE assignee_agent_id = ?')
      .run(now, agentId);
    for (const member of memberships) {
      recordProjectEvent({
        projectId: member.project_id,
        actorType: 'system',
        action: 'member_removed',
        targetType: 'agent',
        targetId: agentId,
        changes: { role: member.role, reason: 'agent_deleted' },
      });
    }
    removedMemberOf = memberships.map((m) => m.project_id);
  })();
  return { blocked: false, blockingProjects, removedMemberOf, cancelledInvitations };
}
