/**
 * ============================================================
 * write_file 工具 - 写入文件
 * ============================================================
 * 
 * 职责：
 *   安全地将内容写入 Agent 工作区内的文件。
 * 
 * 安全机制：
 *   - 路径规范化，防止路径遍历攻击
 *   - 限制在 /workspace/group/media 目录内
 *   - 自动创建不存在的父目录
 * 
 * 使用场景：
 *   - 保存生成的数据或报告
 *   - 写入配置文件
 *   - 创建脚本文件
 *   - 持久化中间结果
 * 
 * 注意事项：
 *   - 只能写入工作区内的文件
 *   - 会覆盖已存在的同名文件
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { MEDIA_DIR } from '../../utils/constants.js';
import { resolveMountedProjectDir } from '../../utils/projectPath.js';

/**
 * write_file 工具的输入参数
 */
interface WriteFileParams {
  /** 文件名（相对于 /workspace/group/media 目录） */
  filename: string;
  /** 要写入的内容 */
  content: string;
  /** 可选：Project 成员才挂载的 /workspace/project/<id>（不传就是私有 media） */
  project_id?: string;
}

/**
 * write_file 工具的执行函数
 * 
 * @param args - 包含 filename 和 content 的参数对象
 * @returns 执行结果
 */
export async function execute(args: WriteFileParams) {
  const { filename, content } = args;
  
  // ============================================================
  // 1. 参数校验
  // ============================================================
  if (!filename || filename.trim() === '') {
    return { error: 'filename is required and cannot be empty' };
  }
  
  if (content === undefined || content === null) {
    return { error: 'content is required' };
  }
  
  // ============================================================
  // 2. 路径安全检查
  // ============================================================
  // 防止路径遍历攻击（如 ../../../etc/passwd）
  const projectId = typeof args.project_id === 'string' ? args.project_id.trim() : '';
  let projectDir: string | null = null;
  if (projectId) {
    const resolved = resolveMountedProjectDir(projectId);
    if (!resolved.ok) return { error: resolved.error };
    projectDir = resolved.dir;
  }

  const safePath = path.normalize(filename.trim()).replace(/^(\.\.(\/|\\|$))+/, '');
  const baseDir = projectDir ?? MEDIA_DIR;
  const filePath = path.join(baseDir, safePath);

  // 确保解析后的路径仍在工作区内
  if (!filePath.startsWith(`${baseDir}${path.sep}`)) {
    return { error: 'Invalid file path: path traversal detected' };
  }
  
  try {
    // ============================================================
    // 3. 确保目录存在
    // ============================================================
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    
    // ============================================================
    // 4. 写入文件
    // ============================================================
    fs.writeFileSync(filePath, content, 'utf-8');
    
    // 获取文件大小（字节）
    const stats = fs.statSync(filePath);
    
    // ============================================================
    // 5. 返回结果
    // ============================================================
    return {
      success: true,
      filename: safePath,
      ...(projectId ? { project_id: projectId, filepath: `project/${projectId}/${safePath}` } : {}),
      path: filePath,
      size_bytes: stats.size,
      size_chars: content.length,
      message: `The file "${safePath}" has been written successfully`
    };
    
  } catch (err) {
    console.error('write_file error:', err);
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 工具的元数据（用于动态加载和文档生成）
 */
export const metadata = {
  name: 'write_file',
  description: 'Safely write content to the Agent\'s private media directory, or to a shared Project directory when project_id is provided',
  parameters: [
    { name: 'filename', type: 'string', required: true, description: 'File name (relative to /workspace/group/media)' },
    { name: 'content', type: 'string', required: true, description: 'The content to write' },
    {
      name: 'project_id',
      type: 'string',
      required: false,
      description: 'Optional Project id. When provided, write to the shared Project directory /workspace/project/<project_id>/<filename> instead of private /workspace/group/media. Must be a Project this Agent is a member of (viewer is read-only).',
    }
  ],
  returns: {
    success: 'boolean',
    filename: 'string',
    project_id: 'string - Project id (only when project_id was provided)',
    filepath: 'string - project/<id>/<filename> (only when project_id was provided)',
    path: 'string - The absolute path of the file',
    size_bytes: 'number - The size of the file (bytes)',
    size_chars: 'number - The number of characters',
    message: 'string'
  },
  tags: ['file', 'write', 'io', 'storage']
};
