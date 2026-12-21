/**
 * ============================================================
 * 挂载安全模块
 *
 * 本模块负责验证容器额外挂载的安全性。
 *
 * 安全特性：
 * 1. 白名单存储在项目根目录外部（~/.config/rclaw/）
 * 2. 容器内的代理无法修改白名单配置
 * 3. 敏感路径被默认阻止（如 .ssh、.gnupg、凭据文件等）
 * 4. 非主群组可能被强制只读挂载
 *
 * 白名单位置：~/.config/rclaw/mount-allowlist.json
 * ============================================================
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import pino from 'pino';

import { MOUNT_ALLOWLIST_PATH } from './config.js';
import { AdditionalMount, AllowedRoot, MountAllowlist } from './types.js';

/**
 * 独立的日志记录器实例
 * 不依赖主应用的 logger，避免循环依赖
 */
const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  transport: { target: 'pino-pretty', options: { colorize: true } },
});

// ============================================================
// 默认配置
// ============================================================

/**
 * 默认阻止的路径模式列表
 * 这些路径模式永远不允许挂载
 * 即使在白名单中明确允许也会被阻止
 */
const DEFAULT_BLOCKED_PATTERNS = [
  '.ssh',          // SSH 密钥
  '.gnupg',        // GPG 密钥
  '.gpg',          // GPG 密钥（备选名）
  '.aws',          // AWS 凭据
  '.azure',        // Azure 凭据
  '.gcloud',       // Google Cloud 凭据
  '.kube',         // Kubernetes 配置
  '.docker',       // Docker 配置和密钥
  'credentials',   // 凭据文件
  '.env',          // 环境变量文件
  '.netrc',        // Netrc 凭据
  '.npmrc',        // NPM 凭据
  '.pypirc',       // PyPI 凭据
  'id_rsa',        // RSA 私钥
  'id_ed25519',    // Ed25519 私钥
  'private_key',    // 通用私钥名称
  '.secret',       // 密钥文件
];

// ============================================================
// 缓存管理
// ============================================================

/**
 * 内存中缓存的白名单
 * 只在进程重启时重新加载
 */
let cachedAllowlist: MountAllowlist | null = null;

/** 记录白名单加载错误，避免重复日志 */
let allowlistLoadError: string | null = null;

// ============================================================
// 白名单加载
// ============================================================

/**
 * 从外部配置位置加载挂载白名单
 *
 * 缓存结果以提高性能。
 * 如果文件不存在或无效，返回 null。
 *
 * @returns 白名单配置，如果加载失败则返回 null
 */
export function loadMountAllowlist(): MountAllowlist | null {
  // 返回缓存的结果
  if (cachedAllowlist !== null) {
    return cachedAllowlist;
  }

  // 如果之前加载失败，不再重复尝试
  if (allowlistLoadError !== null) {
    return null;
  }

  try {
    // 检查文件是否存在
    if (!fs.existsSync(MOUNT_ALLOWLIST_PATH)) {
      allowlistLoadError = `Mount allowlist not found at ${MOUNT_ALLOWLIST_PATH}`;
      logger.warn(
        { path: MOUNT_ALLOWLIST_PATH },
        'Mount allowlist not found - additional mounts will be BLOCKED. ' +
          'Create the file to enable additional mounts.',
      );
      return null;
    }

    const content = fs.readFileSync(MOUNT_ALLOWLIST_PATH, 'utf-8');
    const allowlist = JSON.parse(content) as MountAllowlist;

    // 验证配置结构
    if (!Array.isArray(allowlist.allowedRoots)) {
      throw new Error('allowedRoots must be an array');
    }

    if (!Array.isArray(allowlist.blockedPatterns)) {
      throw new Error('blockedPatterns must be an array');
    }

    // 与默认阻止模式合并
    const mergedBlockedPatterns = [
      ...new Set([...DEFAULT_BLOCKED_PATTERNS, ...allowlist.blockedPatterns]),
    ];
    allowlist.blockedPatterns = mergedBlockedPatterns;

    cachedAllowlist = allowlist;
    logger.info(
      {
        path: MOUNT_ALLOWLIST_PATH,
        allowedRoots: allowlist.allowedRoots.length,
        blockedPatterns: allowlist.blockedPatterns.length,
      },
      'Mount allowlist loaded successfully',
    );

    return cachedAllowlist;
  } catch (err) {
    allowlistLoadError = err instanceof Error ? err.message : String(err);
    logger.error(
      {
        path: MOUNT_ALLOWLIST_PATH,
        error: allowlistLoadError,
      },
      'Failed to load mount allowlist - additional mounts will be BLOCKED',
    );
    return null;
  }
}

// ============================================================
// 路径处理工具
// ============================================================

/**
 * 展开路径中的 ~ 为用户主目录
 *
 * @param p - 可能包含 ~ 的路径
 * @returns 展开后的绝对路径
 *
 * @example
 * expandPath('~/projects'); // 返回: '/home/user/projects'
 */
function expandPath(p: string): string {
  const homeDir = process.env.HOME || os.homedir();
  if (p.startsWith('~/')) {
    return path.join(homeDir, p.slice(2));
  }
  if (p === '~') {
    return homeDir;
  }
  return path.resolve(p);
}

/**
 * 获取真实路径（解析符号链接）
 *
 * @param p - 原始路径
 * @returns 解析后的真实路径，如果不存在则返回 null
 */
function getRealPath(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/**
 * 检查路径是否匹配任何阻止模式
 *
 * 检查路径的任何组成部分或完整路径是否包含阻止模式。
 *
 * @param realPath - 真实（已解析）的主机路径
 * @param blockedPatterns - 阻止模式列表
 * @returns 匹配的模式，如果没有匹配则返回 null
 */
function matchesBlockedPattern(
  realPath: string,
  blockedPatterns: string[],
): string | null {
  const pathParts = realPath.split(path.sep);

  for (const pattern of blockedPatterns) {
    // 检查路径的每个组成部分
    for (const part of pathParts) {
      if (part === pattern || part.includes(pattern)) {
        return pattern;
      }
    }

    // 也检查完整路径
    if (realPath.includes(pattern)) {
      return pattern;
    }
  }

  return null;
}

/**
 * 查找路径所属的允许根目录
 *
 * @param realPath - 真实路径
 * @param allowedRoots - 允许的根目录列表
 * @returns 匹配的允许根目录，如果没有则返回 null
 */
function findAllowedRoot(
  realPath: string,
  allowedRoots: AllowedRoot[],
): AllowedRoot | null {
  for (const root of allowedRoots) {
    const expandedRoot = expandPath(root.path);
    const realRoot = getRealPath(expandedRoot);

    if (realRoot === null) {
      // 允许的根目录不存在，跳过
      continue;
    }

    // 检查真实路径是否在真实根目录下
    const relative = path.relative(realRoot, realPath);
    if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
      return root;
    }
  }

  return null;
}

/**
 * 验证容器路径的有效性
 *
 * 防止路径遍历和绝对路径注入
 *
 * @param containerPath - 容器内路径
 * @returns 是否有效
 */
function isValidContainerPath(containerPath: string): boolean {
  // 不能包含 .. 防止路径遍历
  if (containerPath.includes('..')) {
    return false;
  }

  // 不能是绝对路径（会被前缀覆盖）
  if (containerPath.startsWith('/')) {
    return false;
  }

  // 不能为空
  if (!containerPath || containerPath.trim() === '') {
    return false;
  }

  return true;
}

// ============================================================
// 挂载验证
// ============================================================

/**
 * 挂载验证结果
 */
export interface MountValidationResult {
  /** 是否允许挂载 */
  allowed: boolean;

  /** 原因说明 */
  reason: string;

  /** 真实的主机路径（仅允许时） */
  realHostPath?: string;

  /** 解析后的容器路径（仅允许时） */
  resolvedContainerPath?: string;

  /** 有效的只读状态（仅允许时） */
  effectiveReadonly?: boolean;
}

/**
 * 验证单个额外挂载
 *
 * 检查挂载请求是否符合安全策略：
 * 1. 容器路径格式正确
 * 2. 主机路径存在
 * 3. 不匹配任何阻止模式
 * 4. 位于允许的根目录下
 * 5. 满足只读权限要求
 *
 * @param mount - 挂载配置
 * @returns 验证结果
 */
export function validateMount(
  mount: AdditionalMount,
): MountValidationResult {
  const allowlist = loadMountAllowlist();

  // 如果没有白名单，阻止所有额外挂载
  if (allowlist === null) {
    return {
      allowed: false,
      reason: `No mount allowlist configured at ${MOUNT_ALLOWLIST_PATH}`,
    };
  }

  // 如果未指定容器路径，使用主机路径的基础名称
  const containerPath = mount.containerPath || path.basename(mount.hostPath);

  // 验证容器路径（廉价检查）
  if (!isValidContainerPath(containerPath)) {
    return {
      allowed: false,
      reason: `Invalid container path: "${containerPath}" - must be relative, non-empty, and not contain ".."`,
    };
  }

  // 展开并解析主机路径
  const expandedPath = expandPath(mount.hostPath);
  const realPath = getRealPath(expandedPath);

  if (realPath === null) {
    return {
      allowed: false,
      reason: `Host path does not exist: "${mount.hostPath}" (expanded: "${expandedPath}")`,
    };
  }

  // 检查是否匹配阻止模式
  const blockedMatch = matchesBlockedPattern(
    realPath,
    allowlist.blockedPatterns,
  );
  if (blockedMatch !== null) {
    return {
      allowed: false,
      reason: `Path matches blocked pattern "${blockedMatch}": "${realPath}"`,
    };
  }

  // 检查是否在允许的根目录下
  const allowedRoot = findAllowedRoot(realPath, allowlist.allowedRoots);
  if (allowedRoot === null) {
    return {
      allowed: false,
      reason: `Path "${realPath}" is not under any allowed root. Allowed roots: ${allowlist.allowedRoots
        .map((r) => expandPath(r.path))
        .join(', ')}`,
    };
  }

  // 确定有效的只读状态
  const requestedReadWrite = mount.readonly === false;
  let effectiveReadonly = true; // 默认只读

  if (requestedReadWrite) {
    if (!allowedRoot.allowReadWrite) {
      // 根目录不允许读写
      effectiveReadonly = true;
      logger.info(
        {
          mount: mount.hostPath,
          root: allowedRoot.path,
        },
        'Mount forced to read-only - root does not allow read-write',
      );
    } else {
      // 允许读写
      effectiveReadonly = false;
    }
  }

  return {
    allowed: true,
    reason: `Allowed under root "${allowedRoot.path}"${allowedRoot.description ? ` (${allowedRoot.description})` : ''}`,
    realHostPath: realPath,
    resolvedContainerPath: containerPath,
    effectiveReadonly,
  };
}

/**
 * 验证群组的所有额外挂载
 *
 * 返回通过验证的挂载列表，并记录被拒绝的挂载。
 *
 * @param mounts - 挂载配置数组
 * @param groupName - 群组名称（用于日志）
 * @returns 通过验证的挂载数组
 */
export function validateAdditionalMounts(
  mounts: AdditionalMount[],
  groupName: string,
): Array<{
  hostPath: string;
  containerPath: string;
  readonly: boolean;
}> {
  const validatedMounts: Array<{
    hostPath: string;
    containerPath: string;
    readonly: boolean;
  }> = [];

  for (const mount of mounts) {
    const result = validateMount(mount);

    if (result.allowed) {
      validatedMounts.push({
        hostPath: result.realHostPath!,
        containerPath: `/workspace/extra/${result.resolvedContainerPath}`,
        readonly: result.effectiveReadonly!,
      });

      logger.debug(
        {
          group: groupName,
          hostPath: result.realHostPath,
          containerPath: result.resolvedContainerPath,
          readonly: result.effectiveReadonly,
          reason: result.reason,
        },
        'Mount validated successfully',
      );
    } else {
      logger.warn(
        {
          group: groupName,
          requestedPath: mount.hostPath,
          containerPath: mount.containerPath,
          reason: result.reason,
        },
        'Additional mount REJECTED',
      );
    }
  }

  return validatedMounts;
}

// ============================================================
// 工具函数
// ============================================================

/**
 * 生成白名单模板文件
 *
 * 用户可以基于此模板创建自己的白名单配置。
 *
 * @returns JSON 格式的白名单模板字符串
 */
export function generateAllowlistTemplate(): string {
  const template: MountAllowlist = {
    allowedRoots: [
      {
        path: '~/projects',
        allowReadWrite: true,
        description: 'Development projects',
      },
      {
        path: '~/repos',
        allowReadWrite: true,
        description: 'Git repositories',
      },
      {
        path: '~/Documents/work',
        allowReadWrite: false,
        description: 'Work documents (read-only)',
      },
    ],
    blockedPatterns: [
      // 在默认模式之外添加额外模式
      'password',
      'secret',
      'token',
    ],
  };

  return JSON.stringify(template, null, 2);
}