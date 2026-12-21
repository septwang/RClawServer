/**
 * ============================================================
 * write.ts - 写入文件到 Agent 工作区
 * ============================================================
 * 
 * 路由：POST /api/agents/files/write
 * 
 * 请求体格式：
 *   {
 *     "jid": "001",            // Agent ID（必填）
 *     "filename": "notes.txt", // 文件路径（必填）
 *     "content": "Hello World" // 文件内容（必填）
 *   }
 * 
 * 响应格式：
 *   成功：{ "success": true }
 *   失败：{ "error": "错误信息" }
 * 
 * 说明：
 *   - 如果文件已存在，会被覆盖
 *   - 支持写入子目录中的文件（如 'logs/agent.log'）
 *   - 自动创建不存在的父目录
 *   - 仅支持文本内容，UTF-8 编码
 * ============================================================
 */

import { logger } from '../../../../logger.js';
import { getUserIdFromRequest } from '../shared/init.js';
import { findJidOwner } from '../shared/utils.js';
import { writeAgentFile } from '../shared/agentFiles.js';

export function writeFile(req: any, res: any) {
  const userId = getUserIdFromRequest(req);
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { jid, filename, content } = req.body;
  if (!jid || typeof jid !== 'string') {
    return res.status(400).json({ error: 'jid is required' });
  }

  if (findJidOwner(jid) !== userId) {
    return res.status(403).json({ error: 'Forbidden' });
  }
  if (!filename || typeof filename !== 'string') {
    return res.status(400).json({ error: 'filename is required' });
  }
  if (typeof content !== 'string') {
    return res.status(400).json({ error: 'content is required' });
  }

  try {
    writeAgentFile(jid, filename, content);
    res.json({ success: true });
    logger.debug({ jid, filename }, 'File written');
  } catch (err: any) {
    logger.error({ err, jid, filename }, 'Failed to write file');
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
}
