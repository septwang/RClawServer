/**
 * ============================================================
 * messages.ts - 获取会话消息（分页 + 按日期筛选 + 跨文件）
 * ============================================================
 * 
 * 路由：GET /api/agents/session/messages
 * 
 * 查询参数：
 *   - jid:       Agent ID（必填）
 *   - sessionId: 会话 ID（可选，不传则扫描所有会话文件）
 *   - date:      日期筛选，格式 YYYY-MM-DD（可选）
 *   - limit:     每页条数（默认 50，最大 200）
 *   - offset:    偏移量（默认 0）
 * 
 * 响应格式：
 *   { "messages": [...], "total": 100, "hasMore": true }
 * 
 * offset 语义：
 *   offset=0 → 最新 limit 条
 *   offset=50 → 跳过最新 50 条，取再往前 50 条
 * 
 * 跨文件说明：
 *   - 不传 sessionId 时扫描所有 session 文件，合并后按时间戳排序
 *   - 指定 sessionId 时只读那一个文件
 * 
 * 日期筛选：
 *   - date 格式 YYYY-MM-DD，取当天 00:00:00 ~ 23:59:59 的消息
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { logger } from '../../../../logger.js';
import { getUserIdFromRequest } from '../shared/init.js';

const GROUPS_DIR = process.env.GROUPS_DIR || path.join(process.cwd(), 'groups');

// ============================================================================
// 辅助函数
// ============================================================================

function readMessagesFromFile(sessionDir: string, fileName: string): any[] {
  const filePath = path.join(sessionDir, fileName);
  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    const data = JSON.parse(content);
    return data.messages || [];
  } catch (err) {
    logger.warn({ file: fileName, err }, 'Failed to read session file, skipping');
    return [];
  }
}

function getDateRange(dateStr: string): { dayStart: number; dayEnd: number } | null {
  const match = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;

  const year = parseInt(match[1], 10);
  const month = parseInt(match[2], 10) - 1;
  const day = parseInt(match[3], 10);

  const dayStartDate = new Date(year, month, day, 0, 0, 0, 0);
  if (
    dayStartDate.getFullYear() !== year ||
    dayStartDate.getMonth() !== month ||
    dayStartDate.getDate() !== day
  ) {
    return null;
  }

  const dayStart = dayStartDate.getTime();
  const dayEnd = dayStart + 24 * 60 * 60 * 1000;
  return { dayStart, dayEnd };
}

function filterByDate(messages: any[], dayStart: number, dayEnd: number): any[] {
  return messages.filter((m: any) => {
    if (!m.timestamp) return false;
    return m.timestamp >= dayStart && m.timestamp < dayEnd;
  });
}

// ============================================================================
// 主处理函数
// ============================================================================

export function getSessionMessages(req: any, res: any) {
  // 1. 身份验证
  const userId = getUserIdFromRequest(req);
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  // 2. 参数解析
  const { jid, sessionId, date } = req.query;

  if (!jid || typeof jid !== 'string') {
    return res.status(400).json({ error: 'jid is required' });
  }

  const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 200);
  const offset = Math.max(parseInt(req.query.offset) || 0, 0);

  let dateRange: { dayStart: number; dayEnd: number } | null = null;
  if (date && typeof date === 'string') {
    dateRange = getDateRange(date);
    if (!dateRange) {
      return res.status(400).json({ error: 'Invalid date format, expected YYYY-MM-DD' });
    }
  }

  // 3. 检查 Agent 目录
  const groupPath = path.join(GROUPS_DIR, jid);
  if (!fs.existsSync(groupPath)) {
    return res.status(404).json({ error: 'Agent not found' });
  }

  const sessionsDir = path.join(groupPath, 'sessions');
  if (!fs.existsSync(sessionsDir)) {
    return res.json({ messages: [], total: 0, hasMore: false });
  }

  try {
    // 4. 确定文件列表
    const allFiles = fs.readdirSync(sessionsDir)
      .filter(f => f.endsWith('.json'))
      .sort();

    if (allFiles.length === 0) {
      return res.json({ messages: [], total: 0, hasMore: false });
    }

    let targetFiles: string[] = [];

    if (sessionId && typeof sessionId === 'string') {
      let found = false;
      for (const file of allFiles) {
        try {
          const filePath = path.join(sessionsDir, file);
          const content = fs.readFileSync(filePath, 'utf-8');
          const data = JSON.parse(content);
          if (data.session_id === sessionId) {
            targetFiles = [file];
            found = true;
            break;
          }
        } catch (err) {
          continue;
        }
      }
      if (!found) {
        return res.status(404).json({ error: 'Session not found' });
      }
    } else {
      targetFiles = allFiles;
    }

    // 5. 合并所有消息
    let allMessages: any[] = [];
    for (const file of targetFiles) {
      allMessages = allMessages.concat(readMessagesFromFile(sessionsDir, file));
    }

    allMessages.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0));

    // 6. 日期筛选
    if (dateRange) {
      allMessages = filterByDate(allMessages, dateRange.dayStart, dateRange.dayEnd);
    }

    // 7. 分页
    const total = allMessages.length;
    const start = Math.max(0, total - offset - limit);
    const end = total - offset;
    const page = allMessages.slice(start, end);

    res.json({
      messages: page,
      total: total,
      hasMore: start > 0
    });
  } catch (err: any) {
    logger.error({ err, jid, sessionId, date }, 'Failed to get session messages');
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
}