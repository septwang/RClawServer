/**
 * ============================================================
 * list_tasks 工具 - 列出所有定时任务
 * ============================================================
 * 
 * 职责：
 *   读取 IPC 目录下的任务快照文件，列出当前 Agent 可见的定时任务。
 * 
 * 权限控制：
 *   - 主 Agent：可查看所有任务
 *   - 普通 Agent：只能查看自己创建的任务
 * 
 * 数据来源：
 *   - 主程序定期将任务状态写入 /workspace/ipc/current_tasks.json
 *   - 本工具直接读取该文件，无需查询数据库
 * 
 * 使用场景：
 *   - 用户想知道有哪些定时任务
 *   - 查看任务状态（active/paused）
 *   - 获取下次运行时间
 * 
 * 注意事项：
 *   - 不涉及向量化
 *   - 数据由主程序维护，本工具只读
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { config } from '../../utils/config.js';
import{ IPC_ROOT } from '../../utils/constants.js';

const TASKS_FILE = path.join(IPC_ROOT, 'current_tasks.json');
const isMain = config.isMain;
const groupFolder = config.groupFolder;

/**
 * list_tasks 工具的执行函数
 * 
 * @returns 任务列表和统计信息
 */
export async function execute() {
  try {
    // ============================================================
    // 1. 检查任务文件是否存在
    // ============================================================
    if (!fs.existsSync(TASKS_FILE)) {
      return { 
        success: true,
        tasks: [], 
        count: 0,
        message: 'No scheduled tasks.' 
      };
    }
    
    // ============================================================
    // 2. 读取所有任务
    // ============================================================
    const allTasks = JSON.parse(fs.readFileSync(TASKS_FILE, 'utf-8'));
    
    // ============================================================
    // 3. 权限过滤
    // ============================================================
    const tasks = isMain
      ? allTasks
      : allTasks.filter((t: any) => t.groupFolder === groupFolder);
    
    if (tasks.length === 0) {
      return { 
        success: true,
        tasks: [], 
        count: 0,
        message: 'No scheduled tasks.' 
      };
    }
    
    // ============================================================
    // 4. 格式化返回
    // ============================================================
    return {
      success: true,
      tasks: tasks.map((t: any) => ({
        id: t.id,
        agent_id: t.groupFolder,
        prompt: t.prompt,
        schedule_type: t.schedule_type,
        schedule_value: t.schedule_value,
        context_mode: t.context_mode,
        next_run: t.next_run,
        last_run: t.last_run,
        last_result: t.last_result,
        status: t.status,
        created_at: t.created_at,
      })),
      
      count: tasks.length,
      message: `There are ${tasks.length} scheduled tasks`
    };
    
  } catch (err) {
    console.error('list_tasks error:', err);
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 工具的元数据（用于动态加载和文档生成）
 */
export const metadata = {
  name: 'list_tasks',
  description: 'List the currently visible scheduled tasks, including status and next run time. The main Agent can view all Agent tasks, and the ordinary Agent can only view the tasks they created. If you need to know the name of each task agent, you can use the list_available_agents tool to get the name corresponding to the agent_id.',
  parameters: [],   // ★ 必须是数组：字符串会被 for...of 按字符迭代，生成名为 "undefined" 的假参数 ★
  returns: {
    success: 'boolean - Whether successful to get task list',
    tasks: 'array - Scheduled task list, each item contains the following fields:',
    'tasks[].id': 'string - Task unique identifier',
    'tasks[].agent_id': 'string - The ID (JID) of the Agent to which the task belongs, you can use the list_available_agents tool to get the name corresponding to the agent_id',
    'tasks[].prompt': 'string - Prompt when the task is executed, describing what the task should do',
    'tasks[].schedule_type': 'string - Scheduling type: cron (Cron expression), interval (fixed interval, milliseconds), once (once)',
    'tasks[].schedule_value': 'string - Scheduling value: cron is an expression (e.g. "0 9 * * *"), interval is a number of milliseconds (e.g. "3600000"), once is a local timestamp (e.g. "2026-02-01T15:30:00" (no Z suffix!))',
    'tasks[].context_mode': 'string - Context mode: group (group context), isolated (isolated context)',
    'tasks[].next_run': 'string|null - Next execution time (ISO format timestamp), null for completed tasks',
    'tasks[].last_run': 'string|null - Last execution time (ISO format timestamp), null for tasks that have never been executed',
    'tasks[].last_result': 'string|null - Last execution result, null for tasks that have never been executed',
    'tasks[].status': 'string - Task status: active (running), paused (paused), completed (completed)',
    'tasks[].created_at': 'string - Task creation time (ISO format timestamp)',
    count: 'number - The total number of tasks returned',
    message: 'string - Result description information'
  },
  tags: ['task', 'schedule', 'list', 'query']
};