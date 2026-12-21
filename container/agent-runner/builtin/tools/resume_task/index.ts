/**
 * ============================================================
 * resume_task 工具 - 恢复定时任务
 * ============================================================
 * 
 * 职责：
 *   恢复之前暂停的定时任务，任务将重新按计划执行。
 * 
 * 工作流程：
 *   1. 接收任务 ID
 *   2. 通过 IPC 写入任务恢复请求
 *   3. 主程序处理并将任务状态改为 active
 * 
 * 权限控制：
 *   - 主 Agent：可恢复任何任务
 *   - 普通 Agent：只能恢复自己创建的任务（主程序校验）
 * 
 * 使用场景：
 *   - 重新启用之前暂停的定时任务
 *   - 调试完成后恢复任务
 * 
 * 注意事项：
 *   - 只能恢复处于 paused 状态的任务
 *   - 权限校验由主程序完成
 * ============================================================
 */

import { writeIpcFile } from '../../utils/ipctool.js';
import { config } from '../../utils/config.js';
import { IPC_TASKS_DIR }from '../../utils/constants.js';


const isMain = config.isMain;
const groupFolder = config.groupFolder;

/**
 * resume_task 工具的输入参数
 */
interface ResumeTaskParams {
  /** 要恢复的任务 ID */
  task_id: string;
}

/**
 * resume_task 工具的执行函数
 * 
 * @param args - 包含 task_id 的参数对象
 * @returns 执行结果
 */
export async function execute(args: ResumeTaskParams) {
  const { task_id } = args;
  
  // ============================================================
  // 1. 参数校验
  // ============================================================
  if (!task_id || task_id.trim() === '') {
    return { error: 'task_id is required and cannot be empty' };
  }
  
  // ============================================================
  // 2. 写入 IPC 请求
  // ============================================================
  const data = {
    type: 'resume_task',
    taskId: task_id.trim(),
    groupFolder,
    isMain,
    timestamp: new Date().toISOString(),
  };
  
  writeIpcFile(IPC_TASKS_DIR, data);
  
  // ============================================================
  // 3. 返回结果
  // ============================================================
  return { 
    success: true, 
    message: `Task ${task_id} recovery request has been submitted` 
  };
}

/**
 * 工具的元数据（用于动态加载和文档生成）
 */
export const metadata = {
  name: 'resume_task',
  description: 'Restore previously paused scheduled tasks, which will be executed according to plan again',
  parameters: [
    { 
      name: 'task_id', 
      type: 'string', 
      required: true, 
      description: 'The ID of the task to restore' 
    }
  ],
  returns: {
    success: 'boolean - Whether successful',
    message: 'string - Result message'
  },
  tags: ['task', 'schedule', 'resume']
};