/**
 * ============================================================
 * read.ts - 读取 Agent 工作区文件
 * ============================================================
 * 
 * 路由：GET /api/agents/files/read?jid=001&filename=CLAUDE.md
 * 
 * 查询参数：
 *   - jid: Agent ID（必填）
 *   - filename: 文件路径（必填，相对于 Agent 工作区根目录）
 * 
 * 响应格式：
 *   成功：{ "content": "文件内容..." }
 *   失败：{ "error": "错误信息" }
 * 
 * 说明：
 *   - 支持读取子目录中的文件（如 'logs/agent.log'）
 *   - 仅支持文本文件，UTF-8 编码
 * ============================================================
 */

import { logger } from '../../../../logger.js';
import { getUserIdFromRequest } from '../shared/init.js';
import { findJidOwner } from '../shared/utils.js';
import { readAgentFile } from '../shared/agentFiles.js';

export function readFile(req: any, res: any) {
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

  try {
    const content = readAgentFile(jid, filename);
    if (content === null) {
      return res.status(404).json({ error: 'File not found' });
    }
    res.json({ content });
  } catch (err: any) {
    logger.error({ err, jid, filename }, 'Failed to read file');
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
}
