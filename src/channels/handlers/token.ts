// ============================================================================
// token.ts - Token 用量统计路由
// ============================================================================
// 职责：
//   1. 获取 Agent 的 Token 使用情况（当前会话、今日、本月）
//   2. 获取 Token 使用历史（按天统计）
//   3. 获取所有 Agent 的 Token 用量汇总
// ============================================================================
//
// Token 统计说明：
//   - 每次调用 LLM API 都会消耗 Token
//   - Token 用量记录在 groups/{jid}/logs/token.log 文件中
//   - 日志格式：timestamp|model|prompt_tokens|completion_tokens|total_tokens
//
// 日志文件格式示例：
//   1705305600000|gpt-4|150|50|200
//   1705305660000|deepseek-chat|300|100|400
//
// 注意：
//   - 所有接口都需要 JWT 认证
//   - Token 统计基于日志文件解析，不是实时数据库
// ============================================================================

import { Router } from 'express';
import fs from 'fs';
import path from 'path';
import { logger } from '../../logger.js';

const router = Router();

/** groups 目录路径，可从环境变量覆盖 */
const GROUPS_DIR = process.env.GROUPS_DIR || path.join(process.cwd(), 'groups');

// ============================================================================
// 辅助函数：解析 Token 日志文件
// ============================================================================

/**
 * 解析 Token 日志文件，统计指定时间范围内的 Token 总量
 * 
 * @param logPath - token.log 文件路径
 * @param startTime - 起始时间戳（毫秒），只统计 >= 此时间的记录
 * @returns 统计的 Token 总量
 * 
 * 日志格式：timestamp|model|prompt_tokens|completion_tokens|total_tokens
 * 
 * @example
 * const todayTokens = parseTokenLog('/path/to/token.log', todayStart.getTime());
 */
function parseTokenLog(logPath: string, startTime: number): number {
  // 日志文件不存在时返回 0
  if (!fs.existsSync(logPath)) return 0;
  
  let total = 0;
  const content = fs.readFileSync(logPath, 'utf8');
  const lines = content.split('\n');
  
  for (const line of lines) {
    if (!line.trim()) continue;
    const parts = line.split('|');
    // 格式验证：timestamp|model|prompt_tokens|completion_tokens|total_tokens
    if (parts.length >= 5) {
      const timestamp = parseInt(parts[0], 10);
      const totalTokens = parseInt(parts[4], 10);
      if (!isNaN(timestamp) && !isNaN(totalTokens) && timestamp >= startTime) {
        total += totalTokens;
      }
    }
  }
  return total;
}

// ============================================================================
// GET /api/token/usage - 获取 Token 使用情况
// ============================================================================

/**
 * 获取指定 Agent 的 Token 使用情况
 * 
 * 路由：GET /api/token/usage?jid=001
 * 
 * 查询参数：
 *   - jid: Agent ID（必填）
 * 
 * 响应格式：
 *   {
 *     "currentSession": { "totalTokens": 1234 },
 *     "today": { "totalTokens": 5678 },
 *     "thisMonth": { "totalTokens": 12345 }
 *   }
 * 
 * 统计周期：
 *   - currentSession: 最近24小时
 *   - today: 今日零点至今
 *   - thisMonth: 本月1日至今
 * 
 * 用途：
 *   - 用户查看 Agent 的 Token 消耗情况
 *   - 监控 LLM API 使用成本
 */
router.get('/usage', (req, res) => {
  const { jid } = req.query;
  
  // 参数验证
  if (!jid || typeof jid !== 'string') {
    return res.status(400).json({ error: 'jid is required' });
  }

  const groupPath = path.join(GROUPS_DIR, jid);
  
  // 验证 Agent 是否存在
  if (!fs.existsSync(groupPath)) {
    return res.status(404).json({ error: 'Agent not found' });
  }

  const logPath = path.join(groupPath, 'logs', 'token.log');
  const now = Date.now();
  
  // 计算各统计周期的时间起点
  const oneDayAgo = now - 24 * 60 * 60 * 1000;  // 24小时前
  
  const todayStart = new Date();
  todayStart.setHours(0, 0, 0, 0);  // 今日零点
  
  const monthStart = new Date();
  monthStart.setDate(1);  // 本月1日
  monthStart.setHours(0, 0, 0, 0);

  // 统计各周期 Token 用量
  const currentSession = parseTokenLog(logPath, oneDayAgo);
  const today = parseTokenLog(logPath, todayStart.getTime());
  const thisMonth = parseTokenLog(logPath, monthStart.getTime());

  res.json({
    currentSession: { totalTokens: currentSession },
    today: { totalTokens: today },
    thisMonth: { totalTokens: thisMonth }
  });
});

// ============================================================================
// GET /api/token/history - 获取 Token 使用历史（按天统计）
// ============================================================================

/**
 * 获取指定 Agent 的 Token 使用历史
 * 
 * 路由：GET /api/token/history?jid=001&range=week
 * 
 * 查询参数：
 *   - jid: Agent ID（必填）
 *   - range: 时间范围（可选，默认 week）
 *            - week: 最近7天
 *            - month: 最近30天
 * 
 * 响应格式：
 *   {
 *     "range": "week",
 *     "data": [
 *       { "date": "2024-01-15", "total": 1234 },
 *       { "date": "2024-01-14", "total": 5678 }
 *     ]
 *   }
 * 
 * 用途：
 *   - 绘制 Token 使用趋势图
 *   - 分析使用模式
 * 
 * 注意：
 *   - 数据按天聚合
 *   - 只返回有数据的日期
 */
router.get('/history', (req, res) => {
  const { jid, range = 'week' } = req.query;
  
  // 参数验证
  if (!jid || typeof jid !== 'string') {
    return res.status(400).json({ error: 'jid is required' });
  }

  const groupPath = path.join(GROUPS_DIR, jid);
  
  // 验证 Agent 是否存在
  if (!fs.existsSync(groupPath)) {
    return res.status(404).json({ error: 'Agent not found' });
  }

  const logPath = path.join(groupPath, 'logs', 'token.log');
  const data: { date: string; total: number }[] = [];
  
  if (fs.existsSync(logPath)) {
    const content = fs.readFileSync(logPath, 'utf8');
    const lines = content.split('\n');
    const dailyMap: Record<string, number> = {};
    
    // 逐行解析日志，按日期聚合
    for (const line of lines) {
      if (!line.trim()) continue;
      const parts = line.split('|');
      if (parts.length >= 5) {
        const timestamp = parseInt(parts[0], 10);
        const totalTokens = parseInt(parts[4], 10);
        if (!isNaN(timestamp) && !isNaN(totalTokens)) {
          const date = new Date(timestamp).toISOString().slice(0, 10); // YYYY-MM-DD
          dailyMap[date] = (dailyMap[date] || 0) + totalTokens;
        }
      }
    }
    
    // 按日期倒序排序
    const dates = Object.keys(dailyMap).sort().reverse();
    
    // 根据 range 参数限制返回数量
    const limit = range === 'week' ? 7 : range === 'month' ? 30 : 7;
    for (let i = 0; i < Math.min(limit, dates.length); i++) {
      data.push({ date: dates[i], total: dailyMap[dates[i]] });
    }
  }
  
  res.json({ range, data });
});

// ============================================================================
// GET /api/token/summary - 获取所有 Agent 的 Token 用量汇总
// ============================================================================

/**
 * 获取所有 Agent 的 Token 用量汇总
 * 
 * 路由：GET /api/token/summary
 * 
 * 响应格式：
 *   {
 *     "agents": [
 *       { "jid": "001", "name": "001", "today": 1234, "thisMonth": 56789 },
 *       { "jid": "002", "name": "002", "today": 5678, "thisMonth": 12345 }
 *     ],
 *     "totalToday": 6912,
 *     "totalThisMonth": 69134
 *   }
 * 
 * 用途：
 *   - 管理员查看所有 Agent 的 Token 消耗
 *   - 系统整体成本监控
 * 
 * 注意：
 *   - 遍历 groups 目录下所有 Agent
 *   - 每个 Agent 的 name 目前使用 jid，可扩展为从配置读取
 */
router.get('/summary', (req, res) => {
  try {
    const agents: { jid: string; name: string; today: number; thisMonth: number }[] = [];
    
    // 计算各周期的时间起点
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    
    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);
    
    // 遍历 groups 目录下所有 Agent
    if (fs.existsSync(GROUPS_DIR)) {
      const items = fs.readdirSync(GROUPS_DIR);
      for (const item of items) {
        const groupPath = path.join(GROUPS_DIR, item);
        
        // 只处理目录
        if (fs.statSync(groupPath).isDirectory()) {
          const logPath = path.join(groupPath, 'logs', 'token.log');
          
          const today = parseTokenLog(logPath, todayStart.getTime());
          const thisMonth = parseTokenLog(logPath, monthStart.getTime());
          
          agents.push({
            jid: item,
            name: item,  // TODO: 从 Agent 配置读取友好名称
            today,
            thisMonth
          });
        }
      }
    }
    
    // 计算总计
    const totalToday = agents.reduce((sum, a) => sum + a.today, 0);
    const totalThisMonth = agents.reduce((sum, a) => sum + a.thisMonth, 0);
    
    res.json({ agents, totalToday, totalThisMonth });
  } catch (err: any) {
    logger.error({ err }, 'Failed to get token summary');
    res.status(500).json({ error: err.message });
  }
});

export default router;
