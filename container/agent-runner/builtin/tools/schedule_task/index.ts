/**
 * ============================================================
 * schedule_task 工具 - 创建定时任务
 * ============================================================
 * 
 * 职责：创建定时任务，按指定计划自动执行。
 * 
 * 支持的计划类型：
 *   - cron: Cron 表达式，如 "0 9 * * *"（每天 9 点）
 *   - interval: 间隔毫秒数，最小 60000（1 分钟）
 *   - once: 本地时间字符串，如 "2026-02-01T15:30:00"
 * 
 * ============================================================
 * 时区说明（重要！）
 * ============================================================
 * 
 * 所有时间均为本地时间（容器所在时区）。
 * once 类型传入的时间字符串不能带 Z 后缀或 ±HH:MM 时区偏移。
 * LLM 只需要知道当前容器时间，所有换算在工具内部完成。
 * 主程序零改动。
 * 
 * ============================================================
 * 踩坑记录
 * ============================================================
 * 
 * 【坑1】LLM 传了带 Z 的 UTC 时间导致任务延迟 8 小时（2026-05）
 *   现象: LLM 用 new Date().toISOString() 生成 once 时间，带 Z 后缀，
 *         主程序存入数据库后跟 getDueTasks 的 UTC 比较出错。
 *   修复: 工具内部严格校验，检测到 Z 或时区偏移直接拒绝，
 *         提示 LLM 用本地时间格式重新传。LLM 会自动修正。
 *   教训: 不要让 LLM 做时区换算，工具端校验 + 清晰的错误提示是最稳妥的方案。
 */

import { writeIpcFile } from '../../utils/ipctool.js';
import { CronExpressionParser } from 'cron-parser';
import { config } from '../../utils/config.js';
import { IPC_TASKS_DIR } from '../../utils/constants.js';

const isMain = config.isMain;
const chatJid = config.jid;
const groupFolder = config.groupFolder;

interface ScheduleTaskParams {
  prompt: string;
  schedule_type: 'cron' | 'interval' | 'once';
  schedule_value: string;
  context_mode?: 'group' | 'isolated';
  target_group_jid?: string;
}

export async function execute(args: ScheduleTaskParams) {
  const { 
    prompt, 
    schedule_type, 
    schedule_value, 
    context_mode = 'group',
    target_group_jid 
  } = args;
  
  // ============================================================
  // 1. 参数校验
  // ============================================================
  if (!prompt || prompt.trim() === '') {
    return { error: 'prompt is required and cannot be empty' };
  }
  if (!schedule_type) {
    return { error: 'schedule_type is required' };
  }
  if (!schedule_value || schedule_value.trim() === '') {
    return { error: 'schedule_value is required' };
  }
  
  // ============================================================
  // 2. 验证计划表达式
  // ============================================================
  if (schedule_type === 'cron') {
    try {
      CronExpressionParser.parse(schedule_value.trim());
    } catch {
      return { 
        error: `Invalid cron: "${schedule_value}". Use format like "0 9 * * *" (daily 9am) or "*/5 * * * *" (every 5 min).` 
      };
    }
  } else if (schedule_type === 'interval') {
    const ms = parseInt(schedule_value, 10);
    if (isNaN(ms) || ms <= 0) {
      return { 
        error: `Invalid interval: "${schedule_value}". Must be positive milliseconds (e.g., "300000" for 5 min).` 
      };
    }
  } else if (schedule_type === 'once') {
    // 【坑1修复】严格校验：once 时间必须是本地时间，不能带 Z 或时区偏移
    if (/[Zz]$/.test(schedule_value) || /[+-]\d{2}:\d{2}$/.test(schedule_value)) {
      return {
        error: `Timestamp must be local time without timezone suffix. Got "${schedule_value}" — use format like "2026-02-01T15:30:00".`
      };
    }
    const date = new Date(schedule_value);
    if (isNaN(date.getTime())) {
      return {
        error: `Invalid timestamp: "${schedule_value}". Use local time format like "2026-02-01T15:30:00".`
      };
    }
  } else {
    return { error: `Invalid schedule_type: ${schedule_type}. Supported: cron, interval, once` };
  }
  
  // ============================================================
  // 3. 确定目标 JID
  // ============================================================
  const targetJid = isMain && target_group_jid ? target_group_jid : chatJid;
  if (!targetJid) {
    return { error: 'Cannot determine target Agent JID' };
  }
  
  // ============================================================
  // 4. 生成任务 ID 并写入 IPC
  // ============================================================
  const taskId = `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  
  const data = {
    type: 'schedule_task',
    taskId,
    prompt:  `[TASK REMINDER]: ${prompt.trim()}`, 
    schedule_type,
    schedule_value: schedule_value.trim(),
    context_mode,
    targetJid,
    createdBy: groupFolder,
    timestamp: new Date().toISOString(),
  };
  
  writeIpcFile(IPC_TASKS_DIR, data);
  
  // ============================================================
  // 5. 返回结果
  // ============================================================
  return {
    success: true,
    task_id: taskId,
    schedule_type,
    schedule_value: schedule_value.trim(),
    target_jid: targetJid,
    context_mode,
    message: `Task ${taskId} scheduled: ${schedule_type} - ${schedule_value}`
  };
}

/**
 * 工具的元数据
 */
export const metadata = {
  name: 'schedule_task',
  description: `Schedule a recurring or one-time task. The task will run as a full agent with access to all tools. Returns the task ID for future reference. To modify an existing task, use update_task instead.

CONTEXT MODE - Choose based on task type:
- "group": Task runs in the group's conversation context, with access to chat history. Use for tasks that need context about ongoing discussions, user preferences, or recent interactions.
- "isolated": Task runs in a fresh session with no conversation history. Use for independent tasks that don't need prior context. When using isolated mode, include all necessary context in the prompt itself.

SCHEDULE VALUE FORMAT (all times are LOCAL timezone):
- cron: Standard cron expression (e.g., "*/5 * * * *" for every 5 minutes, "0 9 * * *" for daily at 9am LOCAL time)
- interval: Milliseconds between runs (e.g., "300000" for 5 minutes, "3600000" for 1 hour)
- once: Local time WITHOUT "Z" suffix (e.g., "2026-02-01T15:30:00"). Do NOT use UTC/Z suffix.`,

  parameters: [
    { name: 'prompt', type: 'string', required: true, description: 'What the agent should do when the task runs. For isolated mode, include all necessary context here.' },
    { name: 'schedule_type', type: 'string', required: true, description: 'cron=recurring at specific times, interval=recurring every N ms, once=run once at specific time' },
    { name: 'schedule_value', type: 'string', required: true, description: 'cron: "*/5 * * * *" | interval: milliseconds like "300000" | once: local timestamp like "2026-02-01T15:30:00" (no Z suffix!)' },
    { name: 'context_mode', type: 'string', required: false, description: 'group=runs with chat history and memory, isolated=fresh session (include context in prompt). Default: group' },
    { name: 'target_group_jid', type: 'string', required: false, description: '(Main group only) JID of the group to schedule the task for. Defaults to the current group.' }
  ],
  returns: {
    success: 'boolean',
    task_id: 'string',
    schedule_type: 'string',
    schedule_value: 'string',
    target_jid: 'string',
    context_mode: 'string',
    message: 'string'
  },
  tags: ['task', 'schedule', 'cron', 'timer']
};