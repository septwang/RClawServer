/**
 * ============================================================
 * pause_task 工具 - 暂停定时任务
 * ============================================================
 * 
 * 职责：
 *   暂停指定的定时任务，任务将不再按计划执行，但保留配置。
 * 
 * 工作流程：
 *   1. 接收任务 ID
 *   2. 通过 IPC 写入任务暂停请求
 *   3. 主程序处理并将任务状态改为 paused
 * 
 * 权限控制：
 *   - 主 Agent：可暂停任何任务
 *   - 普通 Agent：只能暂停自己创建的任务（主程序校验）
 * 
 * 使用场景：
 *   - 临时停止某个定时任务
 *   - 调试时需要暂停任务
 * 
 * 注意事项：
 *   - 暂停后任务不会被删除，可通过 resume_task 恢复
 *   - 权限校验由主程序完成
 * ============================================================
 */

import { writeIpcFile } from '../../utils/ipctool.js';
import { config } from '../../utils/config.js';
import { IPC_TASKS_DIR } from '../../utils/constants.js';


const isMain = config.isMain;
const groupFolder = config.groupFolder;

/**
 * pause_task 工具的输入参数
 */
interface PauseTaskParams {
  /** 要暂停的任务 ID */
  task_id: string;
}

/**
 * pause_task 工具的执行函数
 * 
 * @param args - 包含 task_id 的参数对象
 * @returns 执行结果
 */
export async function execute(args: PauseTaskParams) {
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
    type: 'pause_task',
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
    message: `The pause request for task ${task_id} has been submitted` 
  };
}

/**
 * 工具的元数据（用于动态加载和文档生成）
 */
export const metadata = {
  name: 'pause_task',
  description: 'Suspend the specified scheduled task, the task is retained but no longer executed',
  parameters: [
    { 
      name: 'task_id', 
      type: 'string', 
      required: true, 
      description: 'The ID of the task to be suspended' 
    }
  ],
  returns: {
    success: 'boolean - Whether successful',
    message: 'string - Result message'
  },
  tags: ['task', 'schedule', 'pause']
};