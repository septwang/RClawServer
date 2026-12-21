/**
 * ============================================================
 * 群组文件夹验证与路径解析模块
 *
 * 本模块负责：
 * 1. 验证群组文件夹名称的安全性（防止路径遍历攻击）
 * 2. 解析群组文件夹的绝对路径
 * 3. 解析群组 IPC 文件的路径
 *
 * 安全性：
 * - 文件夹名称必须符合严格的白名单规则
 * - 所有路径都经过安全检查，确保不会逃逸到指定目录外
 * ============================================================
 */

import path from 'path';

import { DATA_DIR, GROUPS_DIR } from './config.js';

/**
 * 群组文件夹名称的正则表达式
 * 规则：
 * - 必须以字母或数字开头
 * - 总长度为 1-64 个字符
 * - 只能包含字母、数字、下划线和连字符
 */
/**
 * 保留的文件夹名称集合
 * 这些名称不能用作群组文件夹名称
 */
const RESERVED_FOLDERS = new Set(['global']);

const GROUP_FOLDER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * 验证群组文件夹名称是否合法
 *
 * 检查项目：
 * 1. 名称不能为空
 * 2. 名称不能有前导/尾随空白
 * 3. 必须符合正则表达式规则
 * 4. 不能包含路径分隔符（/ 或 \）
 * 5. 不能包含路径遍历序列（..）
 * 6. 不能是保留名称
 *
 * @param folder - 要验证的文件夹名称
 * @returns 是否合法
 *
 * @example
 * isValidGroupFolder('my-group'); // true
 * isValidGroupFolder('../etc');   // false（包含路径遍历）
 * isValidGroupFolder('global');    // false（保留名称）
 */
export function isValidGroupFolder(folder: string): boolean {
  if (!folder) return false;
  if (folder !== folder.trim()) return false;
  if (!GROUP_FOLDER_PATTERN.test(folder)) return false;
  if (folder.includes('/') || folder.includes('\\')) return false;
  if (folder.includes('..')) return false;
  if (RESERVED_FOLDERS.has(folder.toLowerCase())) return false;
  return true;
}

/**
 * 断言群组文件夹名称合法
 * 如果不合法则抛出错误
 *
 * @param folder - 要验证的文件夹名称
 * @throws Error 如果文件夹名称不合法
 */
export function assertValidGroupFolder(folder: string): void {
  if (!isValidGroupFolder(folder)) {
    throw new Error(`Invalid group folder "${folder}"`);
  }
}

/**
 * 确保解析后的路径仍在基础目录内
 * 这是防止路径遍历攻击的关键检查
 *
 * @param baseDir - 基础目录
 * @param resolvedPath - 解析后的目标路径
 * @throws Error 如果路径逃逸到基础目录外
 */
function ensureWithinBase(baseDir: string, resolvedPath: string): void {
  const rel = path.relative(baseDir, resolvedPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path escapes base directory: ${resolvedPath}`);
  }
}

/**
 * 解析群组文件夹的绝对路径
 *
 * 将群组文件夹名称解析为 GROUPS_DIR 下的完整路径
 * 并进行安全检查确保路径不会逃逸
 *
 * @param folder - 群组文件夹名称
 * @returns 群组文件夹的绝对路径
 * @throws Error 如果文件夹名称不合法或路径不安全
 *
 * @example
 * resolveGroupFolderPath('my-group');
 * // 返回: '/path/to/project/groups/my-group'
 */
export function resolveGroupFolderPath(folder: string): string {
  assertValidGroupFolder(folder);
  const groupPath = path.resolve(GROUPS_DIR, folder);
  ensureWithinBase(GROUPS_DIR, groupPath);
  return groupPath;
}

/**
 * 解析群组 IPC 文件的绝对路径
 *
 * IPC（进程间通信）文件存储在 DATA_DIR/ipc/{folder} 目录下
 * 每个群组有独立的 IPC 命名空间，防止跨群组特权升级
 *
 * @param folder - 群组文件夹名称
 * @returns 群组 IPC 目录的绝对路径
 * @throws Error 如果文件夹名称不合法或路径不安全
 *
 * @example
 * resolveGroupIpcPath('my-group');
 * // 返回: '/path/to/project/data/ipc/my-group'
 */
export function resolveGroupIpcPath(folder: string): string {
  assertValidGroupFolder(folder);
  const ipcBaseDir = path.resolve(DATA_DIR, 'ipc');
  const ipcPath = path.resolve(ipcBaseDir, folder);
  ensureWithinBase(ipcBaseDir, ipcPath);
  return ipcPath;
}
