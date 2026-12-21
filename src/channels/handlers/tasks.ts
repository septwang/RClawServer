// ============================================================================
// tasks.ts - 定时任务管理路由
// ============================================================================
// 职责：
//   1. 获取 Agent 的定时任务列表
//   2. 获取已完成的任务列表
//   3. 获取待执行的任务列表
//   4. 获取所有 Agent 的任务概览
// ============================================================================
//
// 定时任务说明：
//   - 任务由 Agent 创建，用于定时执行特定操作
//   - 支持 cron 表达式或间隔时间
//   - 任务状态：active（活跃）、paused（暂停）、completed（已完成）
//
// 数据表结构（scheduled_tasks）：
//   - id: 任务唯一标识
//   - prompt: 任务提示词/指令
//   - schedule_type: 调度类型（cron/interval）
//   - schedule_value: 调度配置（cron表达式或间隔毫秒数）
//   - context_mode: 上下文模式
//   - next_run: 下次执行时间戳
//   - last_run: 上次执行时间戳
//   - last_result: 上次执行结果
//   - status: 任务状态
//   - created_at: 创建时间戳
//   - chat_jid: 所属 Agent ID
//
// 注意：
//   - 所有接口都需要 JWT 认证
//   - 任务数据存储在 messages.db 中
// ============================================================================

import { Router } from 'express';
import Database from 'better-sqlite3';
import path from 'path';
import { logger } from '../../logger.js';

const router = Router();

/** 存储目录路径 */
const STORE_DIR = path.join(process.cwd(), 'store');

/** 消息数据库路径（包含定时任务表） */
const DB_PATH = path.join(STORE_DIR, 'messages.db');

/**
 * 任务行数据结构
 * 对应 scheduled_tasks 表的行记录
 */
interface TaskRow {
  id: string;               // 任务唯一标识
  prompt: string;           // 任务提示词/指令
  schedule_type: string;    // 调度类型：cron / interval
  schedule_value: string;   // 调度配置：cron表达式 或 间隔毫秒数
  context_mode: string;     // 上下文模式
  next_run: string | null;   // 下次执行时间戳
  last_run: string | null;   // 上次执行时间戳
  last_result: string | null; // 上次执行结果
  status: string;           // 状态：active / paused / completed
  created_at: string;       // 创建时间戳
  chat_jid: string;         // 所属 Agent ID
  jid: string;              // 别名，同 chat_jid
}

// ============================================================================
// GET /api/tasks/list - 获取 Agent 的定时任务列表
// ============================================================================

/**
 * 获取指定 Agent 的定时任务列表
 * 
 * 路由：GET /api/tasks/list?jid=001
 * 
 * 查询参数：
 *   - jid: Agent ID（必填）
 * 
 * 响应格式：
 *   {
 *     "tasks": [
 *       {
 *         "id": "task_001",
 *         "prompt": "每天早上8点发送天气预报",
 *         "schedule_type": "cron",
 *         "schedule_value": "0 8 * * *",
 *         "context_mode": "normal",
 *         "next_run": "1705305600000",
 *         "last_run": "1705219200000",
 *         "last_result": "success",
 *         "status": "active",
 *         "created_at": "1705123456789"
 *       }
 *     ]
 *   }
 * 
 * 排序：按创建时间倒序（最新的在前）
 * 
 * 注意：
 *   - 只返回指定 Agent 的任务
 *   - 包含所有状态的任务（active/paused/completed）
 */
router.get('/list', (req, res) => {
  const { jid } = req.query;
  
  // 参数验证
  if (!jid || typeof jid !== 'string') {
    return res.status(400).json({ error: 'jid is required' });
  }

  try {
    const db = new Database(DB_PATH);
    const stmt = db.prepare(`
      SELECT id, prompt, schedule_type, schedule_value, context_mode, 
             next_run, last_run, last_result, status, created_at
      FROM scheduled_tasks 
      WHERE chat_jid = ?
      ORDER BY created_at DESC
    `);
    const rows = stmt.all(jid) as TaskRow[];
    db.close();
    
    res.json({ tasks: rows });
  } catch (err: any) {
    logger.error({ err, jid }, 'Failed to list tasks');
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// GET /api/tasks/completed - 获取已完成的任务列表
// ============================================================================

/**
 * 获取指定 Agent 的已完成任务列表
 * 
 * 路由：GET /api/tasks/completed?jid=001
 * 
 * 查询参数：
 *   - jid: Agent ID（必填）
 * 
 * 响应格式：
 *   {
 *     "tasks": [
 *       {
 *         "id": "task_001",
 *         "prompt": "每天早上8点发送天气预报",
 *         "schedule_type": "cron",
 *         "schedule_value": "0 8 * * *",
 *         "context_mode": "normal",
 *         "last_run": "1705219200000",
 *         "last_result": "success",
 *         "created_at": "1705123456789"
 *       }
 *     ]
 *   }
 * 
 * 注意：
 *   - 只返回 status = 'completed' 的任务
 *   - 按上次执行时间倒序（最近完成的在前）
 *   - 已完成的任务不会自动删除，用于历史记录查看
 */
router.get('/completed', (req, res) => {
  const { jid } = req.query;
  
  // 参数验证
  if (!jid || typeof jid !== 'string') {
    return res.status(400).json({ error: 'jid is required' });
  }

  try {
    const db = new Database(DB_PATH);
    const stmt = db.prepare(`
      SELECT id, prompt, schedule_type, schedule_value, context_mode, 
             last_run, last_result, created_at
      FROM scheduled_tasks 
      WHERE chat_jid = ? AND status = 'completed'
      ORDER BY last_run DESC
    `);
    const rows = stmt.all(jid) as TaskRow[];
    db.close();
    
    res.json({ tasks: rows });
  } catch (err: any) {
    logger.error({ err, jid }, 'Failed to list completed tasks');
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// GET /api/tasks/pending - 获取待执行的任务列表
// ============================================================================

/**
 * 获取指定 Agent 的待执行任务列表
 * 
 * 路由：GET /api/tasks/pending?jid=001
 * 
 * 查询参数：
 *   - jid: Agent ID（必填）
 * 
 * 响应格式：
 *   {
 *     "tasks": [
 *       {
 *         "id": "task_001",
 *         "prompt": "每天早上8点发送天气预报",
 *         "schedule_type": "cron",
 *         "schedule_value": "0 8 * * *",
 *         "context_mode": "normal",
 *         "next_run": "1705305600000",
 *         "status": "active",
 *         "created_at": "1705123456789"
 *       }
 *     ]
 *   }
 * 
 * 注意：
 *   - 只返回 status = 'active' 或 'paused' 的任务
 *   - 按下次执行时间正序（即将执行的在前）
 *   - 暂停的任务也会显示，但不会被执行
 */
router.get('/pending', (req, res) => {
  const { jid } = req.query;
  
  // 参数验证
  if (!jid || typeof jid !== 'string') {
    return res.status(400).json({ error: 'jid is required' });
  }

  try {
    const db = new Database(DB_PATH);
    // SQLite 不支持 NULLS LAST，使用 CASE WHEN 表达式实现相同效果
    // NULL 值排在最后，非 NULL 值按 next_run 升序排列
    const stmt = db.prepare(`
      SELECT id, prompt, schedule_type, schedule_value, context_mode,
             next_run, status, created_at
      FROM scheduled_tasks
      WHERE chat_jid = ? AND status IN ('active', 'paused')
      ORDER BY CASE WHEN next_run IS NULL THEN 1 ELSE 0 END, next_run ASC
    `);
    const rows = stmt.all(jid) as TaskRow[];
    db.close();

    res.json({ tasks: rows });
  } catch (err: any) {
    logger.error({ err, jid }, 'Failed to list pending tasks');
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// GET /api/tasks/all - 获取所有 Agent 的任务概览
// ============================================================================

/**
 * 获取所有 Agent 的任务概览（按 Agent 分组）
 * 
 * 路由：GET /api/tasks/all
 * 
 * 响应格式：
 *   {
 *     "tasks": [
 *       {
 *         "jid": "001",
 *         "tasks": [
 *           {
 *             "id": "task_001",
 *             "prompt": "每天早上8点发送天气预报",
 *             "schedule_type": "cron",
 *             "schedule_value": "0 8 * * *",
 *             "status": "active",
 *             "next_run": "1705305600000"
 *           }
 *         ]
 *       }
 *     ]
 *   }
 * 
 * 用途：
 *   - 管理员查看所有 Agent 的任务情况
 *   - 系统监控和调试
 * 
 * 注意：
 *   - 此接口返回所有 Agent 的任务，适合管理员使用
 *   - 不包含 last_result 等详细字段，只返回概览信息
 */
router.get('/all', (req, res) => {
  try {
    const db = new Database(DB_PATH);
    const stmt = db.prepare(`
      SELECT chat_jid as jid, id, prompt, schedule_type, schedule_value, 
             status, next_run
      FROM scheduled_tasks 
      ORDER BY chat_jid, created_at DESC
    `);
    const rows = stmt.all() as TaskRow[];
    db.close();

    // 按 Agent ID 分组
    const tasksByAgent: Record<string, any[]> = {};
    for (const row of rows) {
      const agentJid = row.chat_jid || row.jid;
      if (!tasksByAgent[agentJid]) {
        tasksByAgent[agentJid] = [];
      }
      tasksByAgent[agentJid].push({
        id: row.id,
        prompt: row.prompt,
        schedule_type: row.schedule_type,
        schedule_value: row.schedule_value,
        status: row.status,
        next_run: row.next_run
      });
    }

    // 转换为数组格式
    const tasks = Object.entries(tasksByAgent).map(([jid, tasks]) => ({ jid, tasks }));
    res.json({ tasks });
  } catch (err: any) {
    logger.error({ err }, 'Failed to list all tasks');
    res.status(500).json({ error: err.message });
  }
});

export default router;
