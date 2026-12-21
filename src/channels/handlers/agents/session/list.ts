/**
 * ============================================================
 * list.ts - 获取会话历史列表
 * ============================================================
 * 
 * 路由：GET /api/agents/sessions?jid=001
 * 
 * 查询参数：
 *   - jid: Agent ID（必填）
 * 
 * 响应格式：
 *   {
 *     "sessions": [
 *       {
 *         "id": "20250115_1",
 *         "filename": "20250115_1.json",
 *         "created_at": 1705305600000,
 *         "preview": "用户消息预览..."
 *       }
 *     ]
 *   }
 * 
 * 说明：
 *   - 扫描 Agent 的 sessions/ 目录，返回所有会话文件
 *   - 按创建时间倒序排列
 *   - preview 取第一条用户消息的前 50 字符
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { logger } from '../../../../logger.js';
import { getUserIdFromRequest } from '../shared/init.js';

const GROUPS_DIR = process.env.GROUPS_DIR || path.join(process.cwd(), 'groups');

export function listSessions(req: any, res: any) {
  const userId = getUserIdFromRequest(req);
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { jid } = req.query;
  if (!jid || typeof jid !== 'string') {
    return res.status(400).json({ error: 'jid is required' });
  }

  const groupPath = path.join(GROUPS_DIR, jid);
  if (!fs.existsSync(groupPath)) {
    return res.status(404).json({ error: 'Agent not found' });
  }

  const sessionsDir = path.join(groupPath, 'sessions');
  const sessions: Array<{
    id: string;
    filename: string;
    created_at: number;
    preview: string;
  }> = [];

  // 如果目录不存在，返回空数组
  if (!fs.existsSync(sessionsDir)) {
    return res.json({ sessions });
  }

  try {
    // 读取所有 .json 文件，按文件名倒序（最新的在前）
    const files = fs.readdirSync(sessionsDir)
      .filter(f => f.endsWith('.json'))
      .sort()
      .reverse();

    for (const file of files) {
      try {
        const filePath = path.join(sessionsDir, file);
        const content = fs.readFileSync(filePath, 'utf-8');
        const data = JSON.parse(content);

        const messages = data.messages || [];
        
        // 提取第一条用户消息作为预览
        let preview = '';
        for (let i = messages.length - 1; i >= 0; i--) {
          if (messages[i].role === 'user' && messages[i].content) {
            preview = messages[i].content.substring(0, 50);
            if (messages[i].content.length > 50) {
              preview += '...';
            }
            break;
          }
        }

        sessions.push({
          id: data.session_id || file.replace('.json', ''),
          filename: file,
          created_at: data.created_at || 0,
          preview: preview || '空会话'
        });
      } catch (err) {
        // 单个文件解析失败不影响其他文件
        logger.warn({ file, err }, 'Failed to parse session file');
      }
    }

    res.json({ sessions });
  } catch (err: any) {
    logger.error({ err, jid }, 'Failed to list sessions');
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
}
