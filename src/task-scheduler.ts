/**
 * ============================================================
 * 任务调度器模块
 *
 * 本模块负责管理定时任务的调度和执行。
 *
 * 功能：
 * 1. 定期检查到期任务
 * 2. 通过队列执行任务（控制并发）
 * 3. 计算下次运行时间（支持 cron、interval、once）
 * 4. 记录任务执行日志
 * 5. 处理流式输出和容器生命周期
 *
 * 调度类型：
 * - cron: Cron 表达式（如 "0 9 * * *" 表示每天上午 9 点）
 * - interval: 间隔时间（毫秒，如 3600000 = 每小时）
 * - once: 一次性任务（在指定时间执行一次）
 *
 * 上下文模式：
 * - isolated: 隔离模式，任务使用新会话
 * - group: 群组模式，任务使用群组的当前会话
 * ============================================================
 */

import { ChildProcess } from 'child_process';
import { CronExpressionParser } from 'cron-parser';
import fs from 'fs';

import { ASSISTANT_NAME, SCHEDULER_POLL_INTERVAL} from './config.js';
import {
  ContainerOutput,
  runContainerAgent,
  writeTasksSnapshot,
} from './container-runner.js';
import {
  getAllTasks,
  getDueTasks,
  getTaskById,
  logTaskRun,
  updateTask,
  updateTaskAfterRun,
} from './db.js';
import { GroupQueue } from './group-queue.js';
import { resolveGroupFolderPath } from './group-folder.js';
import { logger } from './logger.js';
import { RegisteredGroup, ScheduledTask } from './types.js';
import { getUserTimezone } from './timezone.js';
import { pushUserMessage } from './channels/internalUtils/pushUserMessage.js';

// ============================================================
// 下次运行时间计算
// ============================================================

/**
 * 计算周期性任务的下次运行时间
 *
 * 采用锚定策略：基于任务的调度时间而非当前时间计算下次运行。
 * 这样可以防止基于间隔的任务随时间累积漂移。
 *
 * @param task - 定时任务
 * @returns 下次运行的 ISO 时间戳，once 类型返回 null
 *
 * @example
 * // 假设当前时间戳为 2026-01-05T10:00:00Z
 * // 一个每 30 分钟的任务，上次运行于 2026-01-05T09:30:00Z
 * // 下次运行应该是 2026-01-05T10:00:00Z（对齐到整点）
 * // 而非 2026-01-05T10:01:00Z（基于当前时间）
 */
export function computeNextRun(task: ScheduledTask): string | null {
  // 一次性任务不重复执行
  if (task.schedule_type === 'once') return null;

  const now = Date.now();

  if (task.schedule_type === 'cron') {
    // Cron 表达式：使用 cron-parser 计算下次执行时间
    const interval = CronExpressionParser.parse(task.schedule_value, {
      tz: getUserTimezone(),
    });
    return interval.next().toISOString();
  }

  if (task.schedule_type === 'interval') {
    const ms = parseInt(task.schedule_value, 10);

    // 防止无效间隔值导致无限循环
    if (!ms || ms <= 0) {
      logger.warn(
        { taskId: task.id, value: task.schedule_value },
        'Invalid interval value',
      );
      // 返回 1 分钟后的时间，作为安全默认值
      return new Date(now + 60_000).toISOString();
    }

    // 锚定到调度时间，避免漂移
    // 跳过所有错过的间隔，确保总是落在未来
    let next = new Date(task.next_run!).getTime() + ms;
    while (next <= now) {
      next += ms;
    }
    return new Date(next).toISOString();
  }

  return null;
}

// ============================================================
// 依赖项接口
// ============================================================

/**
 * 调度器依赖项接口
 * 定义调度器需要的回调函数和服务
 */
export interface SchedulerDependencies {
  /** 获取已注册群组的回调 */
  registeredGroups: () => Record<string, RegisteredGroup>;

  /** 获取会话映射的回调 */
  getSessions: () => Record<string, string>;

  /** 消息队列实例 */
  queue: GroupQueue;

  /** 进程注册回调 */
  onProcess: (
    groupJid: string,
    proc: ChildProcess,
    containerName: string,
    groupFolder: string,
  ) => void;

  /** 发送消息回调 */
  sendMessage: (data: {
    type: string;
    id: string;
    to: string;
    items: Array<{
      content: string;
      caption?: string;
      text?: string;
   }>;
    timestamp: number;
    groupFolder: string;
}) => Promise<void>;
}

// ============================================================
// 任务执行
// ============================================================

/**
 * 执行单个定时任务
 *
 * 执行流程：
 * 1. 验证群组文件夹存在
 * 2. 查找任务关联的群组
 * 3. 更新任务快照
 * 4. 在容器中运行 AI 代理
 * 5. 处理流式输出
 * 6. 记录执行日志
 * 7. 计算并更新下次运行时间
 *
 * @param task - 要执行的任务
 * @param deps - 调度器依赖项
 */
async function runTask(
  task: ScheduledTask,
  deps: SchedulerDependencies,
): Promise<void> {
  const startTime = Date.now();
  let groupDir: string;

  // 验证群组文件夹存在
  try {
    groupDir = resolveGroupFolderPath(task.group_folder);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);

    // 暂停无效群组的任务，避免重试浪费资源
    updateTask(task.id, { status: 'paused' });
    logger.error(
      { taskId: task.id, groupFolder: task.group_folder, error },
      'Task has invalid group folder',
    );

    // 记录执行日志
    logTaskRun({
      task_id: task.id,
      run_at: new Date().toISOString(),
      duration_ms: Date.now() - startTime,
      status: 'error',
      result: null,
      error,
    });
    return;
  }

  // 确保群组目录存在
  fs.mkdirSync(groupDir, { recursive: true });

  logger.info(
    { taskId: task.id, group: task.group_folder },
    'Running scheduled task',
  );

  // 查找任务关联的群组
  const groups = deps.registeredGroups();
  const group = Object.values(groups).find(
    (g) => g.folder === task.group_folder,
  );

  if (!group) {
    logger.error(
      { taskId: task.id, groupFolder: task.group_folder },
      'Group not found for task',
    );

    logTaskRun({
      task_id: task.id,
      run_at: new Date().toISOString(),
      duration_ms: Date.now() - startTime,
      status: 'error',
      result: null,
      error: `Group not found: ${task.group_folder}`,
    });
    return;
  }

  // 更新任务快照供容器读取
  const isMain = group.isMain === true;
  const tasks = getAllTasks();
  writeTasksSnapshot(
    task.group_folder,
    isMain,
    tasks.map((t) => ({
      id: t.id,
      groupFolder: t.group_folder,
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
  );

  let result: string | null = null;
  let error: string | null = null;

  // 获取会话 ID（用于群组上下文模式）
  const sessions = deps.getSessions();
  const sessionId =
    task.context_mode === 'group' ? sessions[task.group_folder] : undefined;

  // ============================================================
  // 任务容器关闭策略
  // 任务完成后立即关闭容器，无需等待 IDLE_TIMEOUT
  // 任务是一次性的，不需要等待查询循环
  // ============================================================
  const TASK_CLOSE_DELAY_MS = 10000; // 10 秒延迟处理最后的 MCP 调用
  let closeTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * 安排容器关闭
   */
  const scheduleClose = () => {
    if (closeTimer) return; // 已安排则跳过
    closeTimer = setTimeout(() => {
      logger.debug({ taskId: task.id }, 'Closing task container after result');
      deps.queue.closeStdin(task.chat_jid);
    }, TASK_CLOSE_DELAY_MS);
  };

  // ★这条 task 提醒的 id★（用户 2026-10-14 定）
  //   task 提醒不像"内部消息/改名通知"那样在库里有一行 ⇒ id 由这里现生成，
  //   然后【一路带进容器】（ContainerInput.messageId）⇒ 容器写会话文件时就用它
  //   ⇒ 实时推送的 id == 会话文件里的 id ⇒ 客户端按 id 去重 ✓ 不会变成两条 ✓
  const taskMessageId = `task-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

  try {
    // ★task 提醒也要让前端实时看到★（否则要等下次进聊天页拉历史才出现 ✗）
    //   内容就是投给 agent 的那份 prompt（会话文件里也是它 ⇒ 正文一致 ✓）
    //   推不出去不影响任务执行：pushUserMessage 内部已 catch ✓
    await pushUserMessage({
      chatJid: task.chat_jid,
      id: taskMessageId,
      items: [{ content: task.prompt }],
      timestamp: Date.now(),
      groupFolder: task.group_folder,
    });

    // 在容器中运行 AI 代理
    const output = await runContainerAgent(
      group,
      {
        prompt: task.prompt,
        sessionId,
        groupFolder: task.group_folder,
        chatJid: task.chat_jid,
        isMain,
        isScheduledTask: true,
        assistantName: ASSISTANT_NAME,
        // ★这条 task 提醒的 id★：容器写会话文件时【有给就用给的】✓
        messageId: taskMessageId,
      },
      (proc, containerName) =>
        deps.onProcess(task.chat_jid, proc, containerName, task.group_folder),

      // 流式输出处理
      async (streamedOutput: ContainerOutput) => {
        if (streamedOutput.result) {
          result = streamedOutput.result;

          // 转发结果给用户
          // await deps.sendMessage({
          //   type: 'message',
          //   id: '',
          //   to: task.chat_jid,
          //   items: [{ content: streamedOutput.result }],
          //   timestamp: Date.now(),
          //   groupFolder: task.group_folder
          // });
          scheduleClose();
        }
        if (streamedOutput.status === 'success') {
          deps.queue.notifyIdle(task.chat_jid);
        }
        if (streamedOutput.status === 'error') {
          error = streamedOutput.error || 'Unknown error';
        }
      },
    );

    // 清除关闭计时器
    if (closeTimer) clearTimeout(closeTimer);

    // 处理执行结果
    if (output.status === 'error') {
      error = output.error || 'Unknown error';
    } else if (output.result) {
      // 结果已通过流式回调发送给用户
      result = output.result;
    }

    logger.info(
      { taskId: task.id, durationMs: Date.now() - startTime },
      'Task completed',
    );
  } catch (err) {
    if (closeTimer) clearTimeout(closeTimer);
    error = err instanceof Error ? err.message : String(err);
    logger.error({ taskId: task.id, error }, 'Task failed');
  }

  // 计算执行时长
  const durationMs = Date.now() - startTime;

  // 记录执行日志
  logTaskRun({
    task_id: task.id,
    run_at: new Date().toISOString(),
    duration_ms: durationMs,
    status: error ? 'error' : 'success',
    result,
    error,
  });

  // 计算下次运行时间并更新任务
  const nextRun = computeNextRun(task);
  const resultSummary = error
    ? `Error: ${error}`
    : result
      ? result.slice(0, 200)
      : 'Completed';
  updateTaskAfterRun(task.id, nextRun, resultSummary);
}

// ============================================================
// 调度器循环
// ============================================================

/**
 * 调度器运行状态标志
 * 防止重复启动多个调度循环
 */
let schedulerRunning = false;

/**
 * 启动任务调度循环
 *
 * 定期检查到期任务并通过队列执行。
 * 使用指数退避策略处理任务执行的并发限制。
 *
 * @param deps - 调度器依赖项
 */
export function startSchedulerLoop(deps: SchedulerDependencies): void {
  // 防止重复启动
  if (schedulerRunning) {
    logger.debug('Scheduler loop already running, skipping duplicate start');
    return;
  }
  schedulerRunning = true;
  logger.info('Scheduler loop started');

  /**
   * 主调度循环
   */
  const loop = async () => {
    try {
      // 获取所有到期任务
      const dueTasks = getDueTasks();
      if (dueTasks.length > 0) {
        logger.info({ count: dueTasks.length }, 'Found due tasks');
      }

      // 处理每个到期任务
      for (const task of dueTasks) {
        // 重新检查任务状态（可能在上次检查后被暂停/取消）
        const currentTask = getTaskById(task.id);
        if (!currentTask || currentTask.status !== 'active') {
          continue;
        }

        // 通过队列执行任务（控制并发）
        deps.queue.enqueueTask(currentTask.chat_jid, currentTask.id, () =>
          runTask(currentTask, deps),
        );
      }
    } catch (err) {
      logger.error({ err }, 'Error in scheduler loop');
    }

    // 等待下一次轮询
    setTimeout(loop, SCHEDULER_POLL_INTERVAL);
  };

  // 启动循环
  loop();
}

/**
 * 重置调度器状态（仅供测试使用）
 * @internal
 */
export function _resetSchedulerLoopForTests(): void {
  schedulerRunning = false;
}