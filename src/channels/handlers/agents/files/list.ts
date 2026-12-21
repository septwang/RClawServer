/**
 * ============================================================
 * list.ts - 列出 Agent 工作区文件
 * ============================================================
 * 
 * 路由：GET /api/agents/files?jid=001&subpath=media
 * 
 * 查询参数：
 *   - jid: Agent ID（必填）
 *   - subpath: 子路径（可选，默认为空，表示根目录）
 * 
 * 响应格式：
 *   {
 *     "files": [
 *       { "name": "photo.jpg", "type": "file" },
 *       { "name": "logs", "type": "dir" }
 *     ]
 *   }
 * 
 * 安全机制：
 *   - 隐藏文件（以 . 开头）不会被列出
 *   - 防止路径遍历攻击
 * ============================================================
 */

import { logger } from '../../../../logger.js';
import { getUserIdFromRequest } from '../shared/init.js';
import { findJidOwner } from '../shared/utils.js';
import { listAgentFiles } from '../shared/agentFiles.js';

export function listFiles(req: any, res: any) {
  const userId = getUserIdFromRequest(req);
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { jid, subpath } = req.query;
  if (!jid || typeof jid !== 'string') {
    return res.status(400).json({ error: 'jid is required' });
  }

  if (findJidOwner(jid) !== userId) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  const safeSubpath = typeof subpath === 'string' ? subpath : '';
  
  try {
    const files = listAgentFiles(jid, safeSubpath);
    res.json({ files });
  } catch (err: any) {
    logger.error({ err, jid, subpath }, 'Failed to list files');
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
}
