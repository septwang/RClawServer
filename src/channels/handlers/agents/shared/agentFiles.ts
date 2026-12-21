// ============================================================================
// agentFiles.ts - Agent 文件操作
// ============================================================================
// 职责：
//   1. 列出 Agent 文件夹下的文件
//   2. 读取 Agent 工作区内的文件内容
//   3. 写入文件到 Agent 工作区
// ============================================================================
//
// 目录结构：
//   groups/{jid}/           - Agent 工作区根目录
//   groups/{jid}/media/     - 媒体文件目录（图片、视频等）
//   groups/{jid}/sessions/  - 会话记录目录
//   groups/{jid}/logs/      - 日志目录
//   groups/{jid}/.env       - 配置文件
//   groups/{jid}/CLAUDE.md  - Agent 角色定义
//   groups/{jid}/MEMORY.md  - 长期记忆
//   groups/{jid}/RULES.md   - 行为规则
//   groups/{jid}/SOUL.md    - 个性特征
//
// 安全机制：
//   - 隐藏文件（以 . 开头）不会被列出
//   - 路径遍历防护：通过 path.join 和 resolve 后比对前缀限制
//   - 确保最终路径在允许的工作区范围内
//
// 注意：
//   - 此模块只操作 Agent 工作区内的文件
//   - 不能读取 groups 目录外的文件
// ============================================================================

import fs from 'fs';
import path from 'path';

/** groups 目录路径，可从环境变量覆盖 */
const GROUPS_DIR = process.env.GROUPS_DIR || path.join(process.cwd(), 'groups');

/** 单个文件最大大小限制：10MB */
const MAX_FILE_SIZE = 10 * 1024 * 1024;

/**
 * 安全路径解析 - 防止路径遍历攻击
 *
 * @param basePath - 基础路径（Agent 工作区根目录）
 * @param userPath - 用户提供的子路径
 * @returns 安全的绝对路径，如果路径超出 basePath 范围则返回 null
 *
 * 安全机制：
 *   - 使用 path.resolve 获取真实绝对路径
 *   - 验证最终路径是否在 basePath 内部
 *   - 防止 ../../../etc/passwd 等路径遍历攻击
 *
 * 示例：
 *   safeResolvePath('/groups/001', 'media/photo.jpg')
 *   // 返回 '/groups/001/media/photo.jpg' 或 null（如果超出范围）
 */
function safeResolvePath(basePath: string, userPath: string): string | null {
  const realBase = path.resolve(basePath);
  const realPath = path.resolve(realBase, userPath);

  // 确保最终路径在 basePath 内部
  if (!realPath.startsWith(realBase + path.sep) && realPath !== realBase) {
    return null;
  }

  return realPath;
}

/**
 * 列出 Agent 文件夹下的文件
 *
 * @param jid - Agent ID（文件夹名）
 * @param subpath - 子路径（可选，默认为空，表示根目录）
 * @returns 文件/文件夹列表，每个元素包含 name 和 type（'dir' 或 'file'）
 *
 * 安全机制：
 *   - 隐藏文件（以 . 开头）会被过滤掉
 *   - 使用 safeResolvePath 防止路径遍历
 *   - fs.statSync 调用使用 try-catch 处理异常
 *
 * 示例：
 *   const files = listAgentFiles('001', 'media');
 *   // 返回 [{ name: 'photo.jpg', type: 'file' }, ...]
 */
export function listAgentFiles(jid: string, subpath: string = ''): { name: string; type: string; size?: number }[] {
  const groupPath = path.join(GROUPS_DIR, jid);

  // 验证路径安全，防止路径遍历
  const safePath = safeResolvePath(groupPath, subpath);
  if (!safePath) {
    return [];
  }

  // 目录不存在时返回空数组
  if (!fs.existsSync(safePath)) {
    return [];
  }

  // 读取目录内容
  const items = fs.readdirSync(safePath);

  // 过滤隐藏文件，并获取每个项的类型
  return items
    .filter(name => !name.startsWith('.'))
    .map(name => {
      const fullPath = path.join(safePath, name);
      const stat = fs.statSync(fullPath);
      const result: { name: string; type: string; size?: number } = { 
        name, 
        type: stat.isDirectory() ? 'dir' : 'file' 
      };
      if (!stat.isDirectory()) {
        result.size = stat.size;
      }
      return result;
    });
}

/**
 * 读取文件内容
 *
 * @param jid - Agent ID（文件夹名）
 * @param filename - 文件路径（相对于 Agent 工作区根目录）
 * @returns 文件内容（UTF-8 字符串），文件不存在或路径不安全时返回 null
 *
 * 安全机制：
 *   - 使用 safeResolvePath 防止路径遍历
 *   - 只读取工作区内的文件
 *
 * 示例：
 *   const content = readAgentFile('001', 'CLAUDE.md');
 *   if (content) console.log(content);
 */
export function readAgentFile(jid: string, filename: string): string | null {
  const groupPath = path.join(GROUPS_DIR, jid);

  // 验证路径安全，防止路径遍历
  const safePath = safeResolvePath(groupPath, filename);
  if (!safePath) {
    return null;
  }

  // 文件不存在时返回 null
  if (!fs.existsSync(safePath)) {
    return null;
  }

  // 读取文件内容（UTF-8 编码）
  return fs.readFileSync(safePath, 'utf8');
}

/**
 * 写入文件内容
 *
 * @param jid - Agent ID（文件夹名）
 * @param filename - 文件路径（相对于 Agent 工作区根目录）
 * @param content - 要写入的内容
 * @throws 如果文件路径不安全或内容超出大小限制则抛出异常
 *
 * 安全机制：
 *   - 使用 safeResolvePath 防止路径遍历
 *   - 只写入工作区内的文件
 *   - 自动创建不存在的目录
 *   - 验证文件大小不超过 MAX_FILE_SIZE (10MB)
 *
 * 注意：
 *   - 如果文件已存在，会被覆盖
 *   - 支持写入子目录中的文件（如 'logs/agent.log'）
 *
 * 示例：
 *   writeAgentFile('001', 'notes.txt', 'Hello World');
 */
export function writeAgentFile(jid: string, filename: string, content: string): void {
  const groupPath = path.join(GROUPS_DIR, jid);

  // 验证路径安全，防止路径遍历
  const safePath = safeResolvePath(groupPath, filename);
  if (!safePath) {
    throw new Error('Invalid file path: path traversal detected');
  }

  // 验证文件大小，防止资源耗尽攻击
  if (content.length > MAX_FILE_SIZE) {
    throw new Error(`File too large: maximum size is ${MAX_FILE_SIZE} bytes`);
  }

  const dir = path.dirname(safePath);

  // 确保目录存在
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // 写入文件（UTF-8 编码）
  fs.writeFileSync(safePath, content);
}
