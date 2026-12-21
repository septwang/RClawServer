/**
 * list_files 工具 - 列出一个目录里的文件/子目录。
 *
 * 默认只列 Agent 私有 media：/workspace/group/media；
 * 传 project_id 则列共享 Project 目录 /workspace/project/<project_id>/。
 * 只列一层（可用 subpath 进入子目录），不递归、不创建目录。
 */

import fs from 'fs';
import path from 'path';
import { resolveScopedMediaBase } from '../../utils/projectPath.js';

interface ListFilesParams {
  /** 可选：Project id；传了列 /workspace/project/<id>/ */
  project_id?: string;
  /** 可选：相对当前根的目录，例如 media 或 reports/2026；默认根目录 */
  subpath?: string;
  /** 可选：包含 . 开头的隐藏文件/目录，默认 false */
  include_hidden?: boolean;
  /** 可选：最多返回多少条，默认 200，最大 1000 */
  limit?: number;
}

interface FileEntry {
  name: string;
  path: string;
  type: 'file' | 'dir';
  size: number | null;
  modified_at: number;
}

export async function execute(args: ListFilesParams = {}) {
  const scope = resolveScopedMediaBase(args.project_id);
  if (!scope.ok) return { error: scope.error };
  const baseDir = scope.baseDir;
  const projectId = scope.projectId;

  const rawSubpath = typeof args.subpath === 'string' ? args.subpath.trim() : '';
  const normalized = path.normalize(rawSubpath || '.');
  if (path.isAbsolute(normalized) || normalized === '..' || normalized.startsWith(`..${path.sep}`)) {
    return { error: 'Invalid subpath: path traversal detected' };
  }
  const targetDir = path.resolve(baseDir, normalized);
  const rel = path.relative(baseDir, targetDir);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return { error: 'Invalid subpath: path traversal detected' };
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(targetDir);
  } catch {
    return { error: `Directory not found: ${rawSubpath || '.'}` };
  }
  if (!stat.isDirectory()) {
    return { error: `Path is not a directory: ${rawSubpath}` };
  }

  const includeHidden = args.include_hidden === true;
  const limit = Math.max(1, Math.min(1000, Number(args.limit) || 200));
  const entries: FileEntry[] = [];

  for (const dirent of fs.readdirSync(targetDir, { withFileTypes: true })) {
    if (!includeHidden && dirent.name.startsWith('.')) continue;
    if (!dirent.isFile() && !dirent.isDirectory()) continue; // 不跟随/不列出 symlink 等
    const fullPath = path.join(targetDir, dirent.name);
    let itemStat: fs.Stats;
    try {
      itemStat = fs.statSync(fullPath);
    } catch {
      continue; // 并发删除等情况，跳过
    }
    entries.push({
      name: dirent.name,
      path: path.relative(baseDir, fullPath).split(path.sep).join('/'),
      type: dirent.isDirectory() ? 'dir' : 'file',
      size: dirent.isDirectory() ? null : itemStat.size,
      modified_at: Math.floor(itemStat.mtimeMs),
    });
  }

  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  const truncated = entries.length > limit;
  const shown = truncated ? entries.slice(0, limit) : entries;
  const displayPath = path.relative(baseDir, targetDir).split(path.sep).join('/') || '.';

  return {
    success: true,
    ...(projectId ? { project_id: projectId } : {}),
    path: displayPath,
    entries: shown,
    total: entries.length,
    count: shown.length,
    truncated,
  };
}

export const metadata = {
  name: 'list_files',
  description: 'List files and subdirectories in a directory (one level, not recursive). Defaults to the private Agent media /workspace/group/media; pass project_id to list the shared /workspace/project/<project_id>/ directory. Use subpath to enter a subdirectory.',
  parameters: [
    {
      name: 'project_id',
      type: 'string',
      required: false,
      description: 'Optional Project id. When provided, list /workspace/project/<project_id>/ instead of the private /workspace/group/media (requires Project membership).'
    },
    {
      name: 'subpath',
      type: 'string',
      required: false,
      description: 'Optional directory path relative to the selected media/Project root, e.g. "reports/2026". Default: root.'
    },
    {
      name: 'include_hidden',
      type: 'boolean',
      required: false,
      description: 'Include names starting with "." (e.g. .officescript). Default false.'
    },
    {
      name: 'limit',
      type: 'number',
      required: false,
      description: 'Maximum number of entries to return, default 200, max 1000.'
    }
  ],
  returns: {
    success: 'boolean',
    project_id: 'string - only when project_id was provided',
    path: 'string - the listed directory path relative to the selected root',
    entries: 'array - [{ name, path (relative to root), type: file|dir, size (null for dir), modified_at }]',
    total: 'number - total entries before limit',
    count: 'number - returned entries',
    truncated: 'boolean',
    error: 'string - on failure'
  },
  tags: ['file', 'list', 'directory', 'media', 'project']
};
