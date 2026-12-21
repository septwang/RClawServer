/**
 * ============================================================
 * update_task 工具 - 更新定时任务
 * ============================================================
 * 
 * 职责：更新现有定时任务的配置。只更新提供的字段，其他保持不变。
 * 
 * 可更新的字段：
 *   - prompt: 任务要执行的提示词
 *   - schedule_type: 计划类型（cron / interval / once）
 *   - schedule_value: 计划值
 * 
 * ============================================================
 * 时区说明（重要！）
 * ============================================================
 * 
 * 与 schedule_task 一致，所有时间均为本地时间。
 * once 类型的 schedule_value 不能带 Z 后缀或 ±HH:MM 时区偏移。
 * 
 * ============================================================
 * 踩坑记录
 * ============================================================
 * 
 * 【坑1】时区问题（与 schedule_task 相同，2026-05）
 *   修复: 工具内部严格校验 once 时间格式，检测到 Z 或时区偏移直接拒绝。
 */

import { writeIpcFile } from '../../utils/ipctool.js';
import { CronExpressionParser } from 'cron-parser';
import { config } from '../../utils/config.js';
import { IPC_TASKS_DIR } from '../../utils/constants.js';

const isMain = config.isMain;
const groupFolder = config.groupFolder;

interface UpdateTaskParams {
  task_id: string;
  prompt?: string;
  schedule_type?: 'cron' | 'interval' | 'once';
  schedule_value?: string;
}

export async function execute(args: UpdateTaskParams) {
  const { task_id, prompt, schedule_type, schedule_value } = args;
  
  // ============================================================
  // 1. 参数校验
  // ============================================================
  if (!task_id || task_id.trim() === '') {
    return { error: 'task_id is required and cannot be empty' };
  }
  
  if (prompt === undefined && schedule_type === undefined && schedule_value === undefined) {
    return { error: 'At least one field must be provided (prompt, schedule_type, schedule_value)' };
  }
  
  // ============================================================
  // 2. 验证计划表达式
  // ============================================================
  if (schedule_type === 'cron' || (!schedule_type && schedule_value)) {
    if (schedule_value) {
      try {
        CronExpressionParser.parse(schedule_value);
      } catch {
        return { error: `Invalid cron: "${schedule_value}".` };
      }
    }
  }
  if (schedule_type === 'interval' && schedule_value) {
    const ms = parseInt(schedule_value, 10);
    if (isNaN(ms) || ms <= 0) {
      return { error: `Invalid interval: "${schedule_value}".` };
    }
  }
  if (schedule_type === 'once' && schedule_value) {
    // 【坑1修复】严格校验 once 时间格式
    if (/[Zz]$/.test(schedule_value) || /[+-]\d{2}:\d{2}$/.test(schedule_value)) {
      return {
        error: `Timestamp must be local time without timezone suffix. Got "${schedule_value}" — use format like "2026-02-01T15:30:00".`
      };
    }
    // ★ 与 schedule_task 对齐：还要校验这个时间【能不能被解析】★
    //   原来只查后缀 → 'not-a-date' 会被当成合法值下发，任务真正执行时才炸。
    const date = new Date(schedule_value);
    if (isNaN(date.getTime())) {
      return {
        error: `Invalid timestamp: "${schedule_value}". Use local time format like "2026-02-01T15:30:00".`
      };
    }
  }
  
  // ============================================================
  // 3. 构建 IPC 请求
  // ============================================================
  const data: Record<string, string | undefined> = {
    type: 'update_task',
    taskId: task_id.trim(),
    groupFolder,
    isMain: String(isMain),
    timestamp: new Date().toISOString(),
  };
  if (prompt !== undefined) {
    // ★更新任务：先剥掉开头所有旧前缀，再统一加调度器那一套★（用户 2026-10-23）
    //   原来这里写的是 `[系统任务] ${prompt}` ✗
    //   · 新建走的是 `[TASK REMINDER]: …`（schedule_task:124）
    //   · 这里又用另一套 ⇒ 更新一次就变成 `[系统任务] [TASK REMINDER]: …` ✗
    //   · 而主题的 TASK_RE 只认 `[TASK ...]:` ⇒ 两串前缀都剥不掉、直接露在正文里 ✗
    //   现在：循环剥（老数据可能已叠了多串）⇒ 永远只剩一个 `[TASK REMINDER]:` ✓ 幂等 ✓
    let body = String(prompt).trim();
    // 只认调度器这一套前缀（[系统任务] 那套已废弃，老数据由用户手动修正 ✓）
    const PREFIX = /^\[TASK REMINDER[^\]]*\]:?\s*/i;
    while (PREFIX.test(body)) body = body.replace(PREFIX, '').trim();
    data.prompt = `[TASK REMINDER]: ${body}`;
  }
  if (schedule_type !== undefined) data.schedule_type = schedule_type;
  if (schedule_value !== undefined) data.schedule_value = schedule_value;

  // ============================================================
  // 4. 写入 IPC 请求
  // ============================================================
  writeIpcFile(IPC_TASKS_DIR, data);

  // ============================================================
  // 5. 返回结果
  // ============================================================
  return { 
    success: true, 
    message: `Task ${task_id} update requested.` 
  };
}

/**
 * 工具的元数据
 */
export const metadata = {
  name: 'update_task',
  description: 'Update an existing scheduled task. Only provided fields are changed; omitted fields stay the same.',
  parameters: [
    { name: 'task_id', type: 'string', required: true, description: 'The task ID to update' },
    { name: 'prompt', type: 'string', required: false, description: 'New prompt for the task' },
    { name: 'schedule_type', type: 'string', required: false, description: 'New schedule type: cron / interval / once' },
    { name: 'schedule_value', type: 'string', required: false, description: 'New schedule value (see schedule_task for format). once: local time WITHOUT Z suffix.' }
  ],
  returns: {
    success: 'boolean',
    message: 'string'
  },
  tags: ['task', 'schedule', 'update']
};