/**
 * ============================================================
 * read_file 工具 - 读取文件内容
 * ============================================================
 * 
 * 职责：
 *   安全地读取 Agent 工作区内的文件内容。
 * 
 * 安全机制：
 *   - 路径规范化，防止路径遍历攻击
 *   - 限制在 /workspace/group 目录内
 *   - 自动截断超大文件（默认 10000 字符）
 *   - 拒绝读取目录
 * 
 * 使用场景：
 *   - 读取配置文件
 *   - 读取之前写入的数据
 *   - 读取 SKILL.md 等技能文件
 *   - 查看日志或输出文件
 * 
 * 注意事项：
 *   - 只能读取工作区内的文件
 *   - 大文件会被截断，建议配合 offset/limit 参数
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { AGENT_WORKSPACE } from '../../utils/constants.js';
import { resolveScopedMediaBase } from '../../utils/projectPath.js';

const MAX_SIZE = 10000; // 最大读取字符数

/**
 * read_file 工具的输入参数
 */
interface ReadFileParams {
  /** 文件名（相对于工作区根目录） */
  filename: string;
  /** 可选：Project id；传了则相对 /workspace/project/<id> 读取 */
  project_id?: string;
  /** 可选：从第几个字符开始读取 */
  offset?: number;
  /** 可选：最多读取多少字符 */
  limit?: number;
}

/**
 * read_file 工具的执行函数
 * 
 * @param args - 包含 filename、offset、limit 的参数对象
 * @returns 文件内容和元数据
 */
export async function execute(args: ReadFileParams) {
  const { filename, offset = 0, limit = MAX_SIZE } = args;
  const scope = resolveScopedMediaBase(args.project_id);
  if (!scope.ok) return { error: scope.error };
  const workspaceRoot = scope.projectId ? scope.baseDir : AGENT_WORKSPACE;
  
  // ============================================================
  // 1. 参数校验
  // ============================================================
  if (!filename || filename.trim() === '') {
    return { error: 'filename is required and cannot be empty' };
  }
  
  if (offset < 0) {
    return { error: 'offset must be non-negative' };
  }
  
  if (limit <= 0) {
    return { error: 'limit must be positive' };
  }
  
  // ============================================================
  // 2. 路径安全检查
  // ============================================================
  // 防止路径遍历攻击（如 ../../../etc/passwd）
  const safePath = path.normalize(filename.trim()).replace(/^(\.\.(\/|\\|$))+/, '');
  const filePath = path.join(workspaceRoot, safePath);
  
  // 确保解析后的路径仍在工作区内
  if (!filePath.startsWith(`${workspaceRoot}${path.sep}`)) {
    return { error: 'Invalid file path: path traversal detected' };
  }
  
  try {
    // ============================================================
    // 3. 文件存在性检查
    // ============================================================
    if (!fs.existsSync(filePath)) {
      return { error: `File not found: ${safePath}` };
    }
    
    const stats = fs.statSync(filePath);
    if (stats.isDirectory()) {
      return { error: `Path is a directory, not a file: ${safePath}` };
    }
    
    // ============================================================
    // 4. 读取文件内容
    // ============================================================
    let content = fs.readFileSync(filePath, 'utf-8');
    const totalLength = content.length;
    
    // 应用 offset
    if (offset > 0) {
      if (offset >= totalLength) {
        return {
          success: true,
          filename: safePath,
          ...(scope.projectId ? { project_id: scope.projectId } : {}),
          size: stats.size,
          total_length: totalLength,
          content: '',
          offset,
          limit,
          message: `Offset ${offset} exceeds file length ${totalLength}`
        };
      }
      content = content.substring(offset);
    }
    
    // 应用 limit
    let truncated = false;
    if (content.length > limit) {
      content = content.substring(0, limit);
      truncated = true;
    }
    
    // ============================================================
    // 5. 返回结果
    // ============================================================
    return {
      success: true,
      filename: safePath,
      ...(scope.projectId ? { project_id: scope.projectId } : {}),
      size: stats.size,
      total_length: totalLength,
      content: content,
      offset,
      limit,
      truncated: truncated,
      message: truncated 
        ? `File truncated to ${limit} characters (offset: ${offset})` 
        : 'File read successfully'
    };
    
  } catch (err) {
    console.error('read_file error:', err);
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 工具的元数据（用于动态加载和文档生成）
 */
export const metadata = {
  name: 'read_file',
  description: 'Safely read the file content in the Agent workspace',
  parameters: [
    { 
      name: 'filename', 
      type: 'string', 
      required: true, 
      description: 'File name (relative to the workspace root directory /workspace/group)' 
    },
    { 
      name: 'offset', 
      type: 'number', 
      required: false, 
      description: 'Start reading from the nth character, default 0' 
    },
    { 
      name: 'limit', 
      type: 'number', 
      required: false, 
      description: 'Maximum number of characters to read, default 10000' 
    },
    {
      name: 'project_id',
      type: 'string',
      required: false,
      description: 'Optional Project id. When provided, the filename is relative to the shared /workspace/project/<project_id>/ instead of /workspace/group.'
    }
  ],
  returns: {
    success: 'boolean - Whether successful',
    filename: 'string - File name',
    size: 'number - File size (bytes)',
    total_length: 'number - Total number of characters in the file',
    content: 'string - File content',
    offset: 'number - Actual used offset',
    limit: 'number - Actual used limit',
    truncated: 'boolean - Whether truncated',
    message: 'string - Result message'
  },
  tags: ['file', 'read', 'io']
};
