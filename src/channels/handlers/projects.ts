// ============================================================================
// Project 账号主人授权路由
// ============================================================================
// Project 成员邀请和所有权转移是跨账号操作：发起后都是 pending，必须由
// 目标 Agent 所属账号的主人在这里同意或拒绝。
//
// 认证：全局 authMiddleware 已挂好 req.user（JWT: { id, email, role }）。
// ============================================================================

import { Router } from 'express';
import fs from 'fs';
import path from 'path';
import { logger } from '../../logger.js';
import { getAgentOwnerDirectory } from './agents/shared/utils.js';
import { resolveAgentName } from '../../agent-name.js';
import {
  ProjectError,
  getProject,
  getProjectDetail,
  getProjectRole,
  listProjectInvitations,
  listProjectsForAgent,
  listPendingInvitationsForAccount,
  listPendingProjectTransferRequestsForAccount,
  respondProjectInvitation,
  respondProjectTransferRequest,
} from '../../projects.js';
import { sendProjectAuthorizationAgentMessage } from '../../project-agent-notify.js';
import { PROJECTS_DIR } from '../../config.js';

const router = Router();

function currentUserId(req: any): string {
  return typeof req?.user?.id === 'string' ? req.user.id : '';
}

function sendProjectError(res: any, err: unknown): any {
  if (err instanceof ProjectError) {
    return res.status(err.status).json({ error: err.message, code: err.code });
  }
  logger.error({ err }, 'Project authorization request failed');
  return res.status(500).json({ error: 'Project authorization request failed', code: 'PROJECT_INTERNAL_ERROR' });
}

function notifyAccountOwner(accountId: string | undefined): void {
  if (!accountId) return;
  void import('./websocketHandler.js')
    .then((m) => m.notifyProjectAuthorizationsChanged(accountId))
    .catch((err) => logger.warn({ err, accountId }, 'Failed to notify Project authorization response'));
}

function projectNameOf(projectId: string): string {
  return getProject(projectId)?.name || '未命名项目';
}


function bestProjectRoleForAccount(userId: string, projectId: string, owners = getAgentOwnerDirectory()): string | null {
  let best = '';
  let bestRank = 0;
  for (const agentId of ownedAgentIds(owners, userId)) {
    const role = getProjectRole(projectId, agentId);
    if (role && (PROJECT_ROLE_RANK[role] || 0) > bestRank) {
      best = role;
      bestRank = PROJECT_ROLE_RANK[role] || 0;
    }
  }
  return best || null;
}

function safeProjectFilePath(projectId: string, relativePath: string): string | null {
  const project = getProject(projectId);
  if (!project) return null;
  const base = path.resolve(PROJECTS_DIR, project.folder);
  const candidate = path.resolve(base, relativePath || '');
  if (candidate !== base && !candidate.startsWith(base + path.sep)) return null;
  try {
    const realBase = fs.realpathSync(base);
    const realCandidate = fs.realpathSync(candidate);
    if (realCandidate !== realBase && !realCandidate.startsWith(realBase + path.sep)) return null;
    return realCandidate;
  } catch {
    return candidate;
  }
}

function contentTypeForFile(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp',
    '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.pdf': 'application/pdf',
    '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json', '.xml': 'application/xml',
    '.html': 'text/html', '.css': 'text/css', '.js': 'text/plain', '.ts': 'text/plain', '.py': 'text/plain',
    '.svg': 'image/svg+xml',
  };
  return map[ext] || 'application/octet-stream';
}

const PROJECT_ROLE_RANK: Record<string, number> = { viewer: 1, editor: 2, manager: 3, owner: 4 };

function ownedAgentIds(owners: Record<string, { accountId: string }>, userId: string): string[] {
  return Object.entries(owners)
    .filter(([, info]) => info.accountId === userId)
    .map(([agentId]) => agentId);
}

/** 工作区按 Agent 隔离：可选的 ?agent_id=... 表示“以这个 Agent 的视角”。 */
function queryAgentId(req: any): string {
  const raw = req?.query?.agent_id;
  return typeof raw === 'string' ? raw.trim() : '';
}

function readableProjectRole(userId: string, projectId: string, req: any): string | null {
  const agentId = queryAgentId(req);
  if (!agentId) return bestProjectRoleForAccount(userId, projectId);
  const owners = getAgentOwnerDirectory();
  if (!ownedAgentIds(owners, userId).includes(agentId)) return null;
  return getProjectRole(projectId, agentId);
}

/**
 * GET /api/projects/list
 * 当前账号下任一 Agent 可以访问的 Project，按账号内最高角色合并，按 updated_at 倒序。
 * 只读，给 SDK Project 工作区列表用。
 */
router.get('/list', (req, res) => {
  const userId = currentUserId(req);
  if (!userId) return res.status(401).json({ error: 'Not authenticated', code: 'AUTH_UNAUTHENTICATED' });
  try {
    const owners = getAgentOwnerDirectory();
    const ownedIds = ownedAgentIds(owners, userId);
    const requestedAgentId = queryAgentId(req);
    if (requestedAgentId && !ownedIds.includes(requestedAgentId)) {
      throw new ProjectError('PROJECT_FORBIDDEN', '该 Agent 不属于当前账号', 403);
    }
    const byId = new Map<string, any>();
    for (const agentId of (requestedAgentId ? [requestedAgentId] : ownedIds)) {
      for (const project of listProjectsForAgent(agentId)) {
        const existing = byId.get(project.id);
        if (!existing
          || (PROJECT_ROLE_RANK[project.role] || 0) > (PROJECT_ROLE_RANK[existing.role] || 0)) {
          byId.set(project.id, project);
        }
      }
    }
    const projects = [...byId.values()]
      .sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')))
      .map((p) => ({ ...p, owner_name: resolveAgentName(p.owner_agent_id) }));
    return res.json({
      projects,
      ...(requestedAgentId ? { agent_scoped: true, agent_id: requestedAgentId } : {}),
    });
  } catch (err) {
    return sendProjectError(res, err);
  }
});


/**
 * GET /api/projects/files?project_id=...&subpath=...
 * Project 共享目录只读文件列表（隐藏文件不列出）。
 */
router.get('/files', (req, res) => {
  const userId = currentUserId(req);
  if (!userId) return res.status(401).json({ error: 'Not authenticated', code: 'AUTH_UNAUTHENTICATED' });
  const projectId = String(req.query.project_id || '').trim();
  if (!projectId) return res.status(400).json({ error: 'project_id is required', code: 'PROJECT_BAD_ARGUMENT' });
  try {
    if (!getProject(projectId)) throw new ProjectError('PROJECT_NOT_FOUND', '项目不存在', 404);
    if (!readableProjectRole(userId, projectId, req)) {
      throw new ProjectError('PROJECT_FORBIDDEN', '你没有权限查看这个项目', 403);
    }
    const subpath = typeof req.query.subpath === 'string' ? req.query.subpath : '';
    const target = safeProjectFilePath(projectId, subpath);
    if (!target) throw new ProjectError('PROJECT_FILE_INVALID_PATH', '无效文件路径', 400);
    if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
      return res.status(404).json({ error: 'Directory not found', code: 'PROJECT_FILE_NOT_FOUND' });
    }
    const files = fs.readdirSync(target)
      .filter((name) => !name.startsWith('.'))
      .map((name) => {
        const full = path.join(target, name);
        try {
          const stat = fs.statSync(full);
          return { name, type: stat.isDirectory() ? 'dir' : 'file', size: stat.isDirectory() ? undefined : stat.size };
        } catch { return null; }
      })
      .filter(Boolean)
      .sort((a: any, b: any) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
    return res.json({ files });
  } catch (err) {
    return sendProjectError(res, err);
  }
});

/**
 * GET /api/projects/files/content?project_id=...&filename=...
 * Project 文件内容预览（base64 + content type）。只读。
 */
router.get('/files/content', (req, res) => {
  const userId = currentUserId(req);
  if (!userId) return res.status(401).json({ error: 'Not authenticated', code: 'AUTH_UNAUTHENTICATED' });
  const projectId = String(req.query.project_id || '').trim();
  const filename = String(req.query.filename || '').trim();
  if (!projectId || !filename) {
    return res.status(400).json({ error: 'project_id and filename are required', code: 'PROJECT_BAD_ARGUMENT' });
  }
  try {
    if (!getProject(projectId)) throw new ProjectError('PROJECT_NOT_FOUND', '项目不存在', 404);
    if (!readableProjectRole(userId, projectId, req)) {
      throw new ProjectError('PROJECT_FORBIDDEN', '你没有权限查看这个项目', 403);
    }
    const target = safeProjectFilePath(projectId, filename);
    if (!target) throw new ProjectError('PROJECT_FILE_INVALID_PATH', '无效文件路径', 400);
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      return res.status(404).json({ error: 'File not found', code: 'PROJECT_FILE_NOT_FOUND' });
    }
    const stat = fs.statSync(target);
    if (stat.size > 20 * 1024 * 1024) {
      return res.status(413).json({ error: 'File too large to preview', code: 'PROJECT_FILE_TOO_LARGE' });
    }
    const buffer = fs.readFileSync(target);
    return res.json({
      filename,
      contentType: contentTypeForFile(target),
      size: buffer.length,
      base64: buffer.toString('base64'),
    });
  } catch (err) {
    return sendProjectError(res, err);
  }
});

/**
 * GET /api/projects/detail?project_id=...
 * 当前账号下最高权限 Agent 视角的 Project 详情；只读。
 */
router.get('/detail', (req, res) => {
  const userId = currentUserId(req);
  if (!userId) return res.status(401).json({ error: 'Not authenticated', code: 'AUTH_UNAUTHENTICATED' });
  const projectId = String(req.query.project_id || '').trim();
  if (!projectId) return res.status(400).json({ error: 'project_id is required', code: 'PROJECT_BAD_ARGUMENT' });
  try {
    const owners = getAgentOwnerDirectory();
    const ownedIds = ownedAgentIds(owners, userId);
    const requestedAgentId = queryAgentId(req);
    let actingAgentId = '';
    if (requestedAgentId) {
      if (!ownedIds.includes(requestedAgentId) || !getProjectRole(projectId, requestedAgentId)) {
        throw new ProjectError('PROJECT_FORBIDDEN', '该 Agent 无权查看这个项目', 403);
      }
      actingAgentId = requestedAgentId;
    } else {
      let bestRank = 0;
      for (const agentId of ownedIds) {
        const role = getProjectRole(projectId, agentId);
        if (role && PROJECT_ROLE_RANK[role] > bestRank) {
          bestRank = PROJECT_ROLE_RANK[role];
          actingAgentId = agentId;
        }
      }
    }
    if (!actingAgentId) {
      throw new ProjectError('PROJECT_FORBIDDEN', '你没有权限查看这个项目', 403);
    }
    const detail = getProjectDetail(projectId, actingAgentId);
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
    return res.json({
      ...detail,
      project: { ...detail.project, owner_name: resolveAgentName(detail.project.owner_agent_id) },
      members: members.map((m) => ({ ...m, name: resolveAgentName(m.agent_id) })),
      ...(detail.role === 'owner' || detail.role === 'manager'
        ? { invitations: listProjectInvitations(projectId, actingAgentId) }
        : {}),
    });
  } catch (err) {
    return sendProjectError(res, err);
  }
});

/**
 * GET /api/projects/authorizations/pending
 * 当前账号主人待处理的邀请 + 所有权转移请求（授权卡片的数据源）。
 */
router.get('/authorizations/pending', (req, res) => {
  const userId = currentUserId(req);
  if (!userId) return res.status(401).json({ error: 'Not authenticated', code: 'AUTH_UNAUTHENTICATED' });
  try {
    const owners = getAgentOwnerDirectory();
    const invitations = listPendingInvitationsForAccount(userId, owners).map((i) => ({
      ...i,
      invitee_name: resolveAgentName(i.invitee_agent_id),
      invited_by_name: i.invited_by_id ? resolveAgentName(i.invited_by_id) : '',
    }));
    const transfers = listPendingProjectTransferRequestsForAccount(userId, owners).map((t) => ({
      ...t,
      from_owner_name: resolveAgentName(t.from_owner_agent_id),
      to_agent_name: resolveAgentName(t.to_agent_id),
    }));
    return res.json({ invitations, transfers });
  } catch (err) {
    return sendProjectError(res, err);
  }
});

/**
 * POST /api/projects/authorizations/:kind/:id/respond
 * body: { decision: 'accept' | 'decline' }
 * kind: invitation | transfer
 */
router.post('/authorizations/:kind/:id/respond', (req, res) => {
  const userId = currentUserId(req);
  if (!userId) return res.status(401).json({ error: 'Not authenticated', code: 'AUTH_UNAUTHENTICATED' });
  const kind = String(req.params.kind || '');
  const id = String(req.params.id || '');
  const decision = req.body?.decision;
  if (decision !== 'accept' && decision !== 'decline') {
    return res.status(400).json({ error: 'decision must be accept or decline', code: 'PROJECT_INVALID_DECISION' });
  }
  try {
    const owners = getAgentOwnerDirectory();
    if (kind === 'invitation') {
      const invitation = respondProjectInvitation(id, userId, decision, owners);
      if (invitation.invited_by_type === 'agent' && invitation.invited_by_id) {
        const projectName = projectNameOf(invitation.project_id);
        sendProjectAuthorizationAgentMessage(
          invitation.invitee_agent_id,
          invitation.invited_by_id,
          decision === 'accept'
            ? `我已接受加入《${projectName}》项目，后续将按项目安排参与协作。`
            : `我不接受加入《${projectName}》项目，相关事宜请双方账号主人线下沟通。`,
        );
      }
      // 发起邀请的 Agent 账号主人刷新其 UI（若在线）。
      notifyAccountOwner(
        invitation.invited_by_id ? owners[invitation.invited_by_id]?.accountId : undefined,
      );
      return res.json({ invitation });
    }
    if (kind === 'transfer') {
      const transfer = respondProjectTransferRequest(id, userId, decision, owners);
      const projectName = projectNameOf(transfer.project_id);
      sendProjectAuthorizationAgentMessage(
        transfer.to_agent_id,
        transfer.from_owner_agent_id,
        decision === 'accept'
          ? `我已正式接受成为《${projectName}》项目的负责人，后续将履行项目负责人职责。`
          : `我不接受成为《${projectName}》项目的负责人，相关事宜请双方账号主人线下沟通。`,
      );
      notifyAccountOwner(owners[transfer.from_owner_agent_id]?.accountId);
      return res.json({ transfer });
    }
    return res.status(400).json({ error: 'kind must be invitation or transfer', code: 'PROJECT_INVALID_AUTHORIZATION_KIND' });
  } catch (err) {
    return sendProjectError(res, err);
  }
});

export default router;
