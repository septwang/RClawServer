/**
 * ============================================================
 * get.ts - 获取媒体文件
 * ============================================================
 * 
 * 路由：GET /api/agents/media?jid=001&filename=photo.jpg
 * 
 * 查询参数：
 *   - jid: Agent ID（必填）
 *   - filename: 文件名（必填）
 * 
 * 响应：文件内容（根据扩展名设置正确的 Content-Type）
 * 
 * 支持的文件类型：
 *   - 图片：jpg, jpeg, png, gif, webp
 *   - 视频：mp4, webm
 *   - 音频：mp3, wav
 *   - 文档：pdf, txt, md
 * 
 * 安全机制：
 *   - 使用 path.basename 防止路径遍历攻击
 *   - 文件路径限制在 Agent 的 media/ 目录内
 * 
 * ============================================================
 * 改动记录
 * ============================================================
 * 
 * v2.0 (2026-05-14):
 *   - 新增 ?format=base64 参数支持
 *   - 当 format=base64 时，读取文件内容转 base64，返回 JSON 格式 { base64, contentType }
 *   - 前端拿到 base64 后可直接用 data:xxx;base64,... 渲染，绕过 iframe sandbox 和认证问题
 *   - 图片/视频/音频/PDF 等所有文件类型都支持 base64 返回
 *   - 不传 format 时保持原有行为（res.sendFile 返回二进制流）
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { logger } from '../../../../logger.js';
import { getUserIdFromRequest } from '../shared/init.js';
import { findJidOwner } from '../shared/utils.js';
import { PROJECTS_DIR } from '../../../../config.js';
import { getProject, getProjectRole } from '../../../../projects.js';

const GROUPS_DIR = process.env.GROUPS_DIR || path.join(process.cwd(), 'groups');

export function getMedia(req: any, res: any): any {
  const userId = getUserIdFromRequest(req);
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { jid, filename } = req.query;
  if (!jid || typeof jid !== 'string') {
    return res.status(400).json({ error: 'jid is required' });
  }

  if (findJidOwner(jid) !== userId) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  if (!filename || typeof filename !== 'string') {
    return res.status(400).json({ error: 'filename is required' });
  }
  
  const projectId = typeof req.query.project_id === 'string' ? req.query.project_id.trim() : '';
  let filePath: string;
  let safeFilename: string;

  if (projectId) {
    // Project 文件只能由该 Project 的成员 Agent 读取；不能用别的 jid 绕过去。
    const project = getProject(projectId);
    if (!project) return res.status(404).json({ error: 'Project not found' });
    const role = getProjectRole(projectId, jid);
    if (!role) return res.status(403).json({ error: 'Forbidden' });
    const projectDir = path.resolve(PROJECTS_DIR, project.folder);
    const candidate = path.resolve(projectDir, filename.trim());
    const rel = path.relative(projectDir, candidate);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return res.status(400).json({ error: 'Invalid filename' });
    }
    filePath = candidate;
    safeFilename = rel;
  } else {
    const groupPath = path.join(GROUPS_DIR, jid);
    if (!fs.existsSync(groupPath)) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    // 安全处理：只取文件名，防止路径遍历
    safeFilename = path.basename(filename);
    filePath = path.join(groupPath, 'media', safeFilename);
  }

  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'File not found' });
  }
  
  // 根据扩展名设置 MIME 类型
  const ext = path.extname(filePath).toLowerCase();
  const mimeTypes: Record<string, string> = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.pdf': 'application/pdf',
    '.txt': 'text/plain',
    '.md': 'text/markdown',
  };
  
  const contentType = mimeTypes[ext] || 'application/octet-stream';

  // ============================================================
  // v2.0 新增：支持 ?format=base64 返回 base64 编码
  // 前端拿到后直接用 data:xxx;base64,... 渲染
  // 绕过 iframe sandbox 限制和认证问题
  // ============================================================
  if (req.query.format === 'base64') {
    try {
      const buffer = fs.readFileSync(filePath);
      const base64 = buffer.toString('base64');
      
      logger.debug({ jid, filename: safeFilename, size: buffer.length }, 'Media file served as base64');
      
      return res.json({
        base64: base64,
        contentType: contentType,
        size: buffer.length
      });
    } catch (err) {
      logger.error({ err, jid, filename: safeFilename }, 'Failed to read file for base64');
      return res.status(500).json({ error: 'Failed to read file' });
    }
  }

  // 原有行为：直接返回二进制流
  res.setHeader('Content-Type', contentType);
  res.sendFile(filePath);
  
  logger.debug({ jid, filename: safeFilename }, 'Media file served');
}
