/**
 * 容器内 Project 共享目录的路径解析。
 *
 * Project 目录是独立外挂在 /workspace/project 下的（与 /workspace/global 同级），
 * 不是 /workspace/group/media 里的一份私有目录。只有当前 Agent 是成员的项目
 * 才会挂载到这里；viewer 是只读挂载，写会由文件系统拒绝。
 */

import fs from 'fs';
import path from 'path';
import { MEDIA_DIR } from './constants.js';

export const PROJECTS_ROOT = '/workspace/project';

const PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export type ResolveMountedProjectResult =
  | { ok: true; id: string; dir: string }
  | { ok: false; error: string };

/**
 * 确认 project_id 对应的目录确实已经挂载（不是当前 Agent 临时 mkdir 的）。
 * 只做容器内可见性/路径安全检查；真正的权限由宿主机按成员角色挂载决定。
 */
export function resolveMountedProjectDir(projectId: string): ResolveMountedProjectResult {
  const id = String(projectId || '').trim();
  if (!PROJECT_ID_RE.test(id)) {
    return { ok: false, error: 'Invalid project_id' };
  }
  const root = path.resolve(PROJECTS_ROOT);
  const dir = path.resolve(root, id);
  const rel = path.relative(root, dir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, error: 'Invalid project_id' };
  }
  try {
    if (!fs.statSync(dir).isDirectory()) {
      return { ok: false, error: `Project "${id}" is not mounted or is not a directory` };
    }
  } catch {
    return {
      ok: false,
      error: `Project "${id}" is not mounted for this Agent (not a member or wrong project_id)`,
    };
  }
  return { ok: true, id, dir };
}

export type ScopedMediaBaseResult =
  | { ok: true; projectId: string; baseDir: string }
  | { ok: false; error: string };

/**
 * 可选 project_id 的统一分支：
 *   - 不传 → 旧的私有 /workspace/group/media
 *   - 传了 → 宿主机挂载的 /workspace/project/<project_id>
 * 这只是路径定位；写权限仍由宿主机挂载的读写/只读位决定。
 */
export function resolveScopedMediaBase(projectId?: unknown): ScopedMediaBaseResult {
  const id = typeof projectId === 'string' ? projectId.trim() : '';
  if (!id) return { ok: true, projectId: '', baseDir: MEDIA_DIR };
  const resolved = resolveMountedProjectDir(id);
  if (!resolved.ok) return resolved;
  return { ok: true, projectId: id, baseDir: resolved.dir };
}
