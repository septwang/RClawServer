/**
 * ============================================================
 * cancel_task 工具 - 取消定时任务
 * ============================================================
 * 
 * 职责：
 *   取消并删除指定的定时任务。
 * 
 * 工作流程：
 *   1. 接收任务 ID
 *   2. 通过 IPC 写入任务取消请求
 *   3. 主程序处理并删除任务
 * 
 * 使用场景：
 *   - 用户不再需要某个定时任务
 *   - 清理无效或已完成的任务
 * 
 * 注意事项：
 *   - 只能取消自己创建的任务（主程序会做权限校验）
 *   - 取消后任务将被永久删除，无法恢复
 * ============================================================
 */

import { writeIpcFile } from '../../utils/ipctool.js';
import { config } from '../../utils/config.js';
import {IPC_TASKS_DIR} from '../../utils/constants.js';

const isMain = config.isMain;
const groupFolder = config.groupFolder;

/**
 * cancel_task 工具的输入参数
 */
interface CancelTaskParams {
  /** 要取消的任务 ID */
  task_id: string;
}

/**
 * cancel_task 工具的执行函数
 * 
 * @param args - 包含 task_id 的参数对象
 * @returns 执行结果，包含成功状态和消息
 */
export async function execute(args: CancelTaskParams) {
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
    type: 'cancel_task',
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
    message: `Task ${task_id} cancellation request submitted` 
  };
}

/**
 * 工具的元数据（用于动态加载和文档生成）
 */
export const metadata = {
  name: 'cancel_task',
  description: 'Cancel and delete a specified scheduled task',
  parameters: [
    { 
      name: 'task_id', 
      type: 'string', 
      required: true, 
      description: 'The ID of the task to cancel' 
    }
  ],
  returns: {
    success: 'boolean - Whether the operation was successful',
    message: 'string - Result message'
  },
  tags: ['task', 'schedule', 'cancel', 'delete']
};