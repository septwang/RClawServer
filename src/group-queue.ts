/**
 * ============================================================
 * 群组消息队列模块
 *
 * 本模块管理消息和任务的并发执行，控制同时运行的容器数量。
 *
 * 核心功能：
 * 1. 消息队列：管理待处理消息，按群组排队
 * 2. 任务队列：管理定时任务，高优先级处理
 * 3. 并发控制：限制同时运行的容器数量
 * 4. 重试机制：失败时使用指数退避重试
 * 5. IPC 通信：向运行中的容器发送消息
 *
 * 状态管理：
 * 每个群组有一个状态对象，跟踪：
 * - 是否处于活跃状态（正在处理消息/任务）
 * - 是否处于空闲等待状态（容器空闲，等待 IPC 输入）
 * - 待处理的消息
 * - 待处理的任务
 * - 关联的容器进程
 * ============================================================
 */

import { ChildProcess } from 'child_process';
import fs from 'fs';
import path from 'path';

import { DATA_DIR, MAX_CONCURRENT_CONTAINERS } from './config.js';
import { logger } from './logger.js';

/**
 * 队列任务接口
 */
interface QueuedTask {
  /** 任务 ID */
  id: string;

  /** 群组 JID */
  groupJid: string;

  /** 任务执行函数 */
  fn: () => Promise<void>;
}

/**
 * 最大重试次数
 * 超过后放弃重试，等待下一条消息触发
 */
const MAX_RETRIES = 5;

/**
 * 基础重试延迟（毫秒）
 * 使用指数退避：5000, 10000, 20000, 40000, 80000
 */
const BASE_RETRY_MS = 5000;

/**
 * 第 n 次重试要退避多久（毫秒）
 *   delay = BASE_RETRY_MS * 2^(n-1)
 * ★公式只此一处★：这里排重试用它 ✓；状态接口 / 推送算 retryDelayMs 也用它 ✓
 *   ⇒ 两边永远同一个数 ✓（改公式只改这里 ✓）
 */
export function retryDelayMsFor(retryCount: number | null | undefined): number {   // DB 里可能是 null ✓
  const n = Math.max(1, Number(retryCount) || 1);
  return BASE_RETRY_MS * Math.pow(2, n - 1);
}

/**
 * 群组状态接口
 */
interface GroupState {
  /** 是否处于活跃状态（正在处理消息/任务） */
  active: boolean;

  /** 是否处于空闲等待状态 */
  idleWaiting: boolean;

  /** 是否为任务容器 */
  isTaskContainer: boolean;

  /** 正在运行的任务 ID */
  runningTaskId: string | null;

  /** 是否有待处理消息 */
  pendingMessages: boolean;

  /** 待处理任务列表 */
  pendingTasks: QueuedTask[];

  /** 关联的容器进程 */
  process: ChildProcess | null;

  /** 容器名称 */
  containerName: string | null;

  /** 群组文件夹 */
  groupFolder: string | null;

  /** 重试次数 */
  retryCount: number;
}

/**
 * 群组消息队列类
 *
 * 管理多个群组的消息和任务队列。
 * 确保：
 * - 每个群组同时只有一个活跃容器
 * - 任务优先于消息处理
 * - 严格控制最大并发数
 */
export class GroupQueue {
  /** 群组状��映射 */
  private groups = new Map<string, GroupState>();

  /** 当前活跃容器数量 */
  private activeCount = 0;

  /** 等待执行槽位的群组队列 */
  private waitingGroups: string[] = [];

  /** 消息处理函数（由主模块设置） */
  private processMessagesFn: ((groupJid: string) => Promise<boolean>) | null =
    null;

  /** 关闭状态标志 */
  private shuttingDown = false;

  /**
   * 获取或创建群组状态
   *
   * @param groupJid - 群组 JID
   * @returns 群组状态对象
   */
  private getGroup(groupJid: string): GroupState {
    let state = this.groups.get(groupJid);
    if (!state) {
      // 初始化默认状态
      state = {
        active: false,
        idleWaiting: false,
        isTaskContainer: false,
        runningTaskId: null,
        pendingMessages: false,
        pendingTasks: [],
        process: null,
        containerName: null,
        groupFolder: null,
        retryCount: 0,
      };
      this.groups.set(groupJid, state);
    }
    return state;
  }

  /**
   * 设置消息处理函数
   *
   * 由主模块在启动时设置，用于处理群组消息。
   *
   * @param fn - 消息处理函数
   */
  setProcessMessagesFn(fn: (groupJid: string) => Promise<boolean>): void {
    this.processMessagesFn = fn;
  }

  // ============================================================
  // 消息入队
  // ============================================================

  /**
   * 入队消息检查
   *
   * 如果群组处于活跃状态，将消息标记为待处理。
   * 如果达到并发限制，加入等待队列。
   * 否则，立即启动容器处理消息。
   *
   * @param groupJid - 群组 JID
   */
  enqueueMessageCheck(groupJid: string): void {
    // 关闭期间不接受新消息
    if (this.shuttingDown) return;

    const state = this.getGroup(groupJid);

    // 群组活跃时，标记待处理消息
    if (state.active) {
      state.pendingMessages = true;
      logger.debug({ groupJid }, 'Container active, message queued');
      return;
    }

    // 达到并发限制时，加入等待队列
    if (this.activeCount >= MAX_CONCURRENT_CONTAINERS) {
      state.pendingMessages = true;
      if (!this.waitingGroups.includes(groupJid)) {
        this.waitingGroups.push(groupJid);
      }
      logger.debug(
        { groupJid, activeCount: this.activeCount },
        'At concurrency limit, message queued',
      );
      return;
    }

    // 立即启动容器处理消息
    this.runForGroup(groupJid, 'messages').catch((err) =>
      logger.error({ groupJid, err }, 'Unhandled error in runForGroup'),
    );
  }

  /**
   * 入队任务
   *
   * 与消息不同，任务：
   * - 有固定 ID，防止重复入队
   * - 优先处理（任务 > 消息）
   * - 如果容器空闲且有任务待处理，立即关闭容器
   *
   * @param groupJid - 群组 JID
   * @param taskId - 任务 ID
   * @param fn - 任务执行函数
   */
  enqueueTask(groupJid: string, taskId: string, fn: () => Promise<void>): void {
    if (this.shuttingDown) return;

    const state = this.getGroup(groupJid);

    // 防止重复入队：检查正在运行的任务和待处理任务
    if (state.runningTaskId === taskId) {
      logger.debug({ groupJid, taskId }, 'Task already running, skipping');
      return;
    }
    if (state.pendingTasks.some((t) => t.id === taskId)) {
      logger.debug({ groupJid, taskId }, 'Task already queued, skipping');
      return;
    }

    // 群组活跃时，加入待处理任务队列
    if (state.active) {
      state.pendingTasks.push({ id: taskId, groupJid, fn });

      // 如果容器空闲，关闭它以运行新任务
      if (state.idleWaiting) {
        this.closeStdin(groupJid);
      }
      logger.debug({ groupJid, taskId }, 'Container active, task queued');
      return;
    }

    // 达到并发限制时，加入等待队列
    if (this.activeCount >= MAX_CONCURRENT_CONTAINERS) {
      state.pendingTasks.push({ id: taskId, groupJid, fn });
      if (!this.waitingGroups.includes(groupJid)) {
        this.waitingGroups.push(groupJid);
      }
      logger.debug(
        { groupJid, taskId, activeCount: this.activeCount },
        'At concurrency limit, task queued',
      );
      return;
    }

    // 立即执行任务
    this.runTask(groupJid, { id: taskId, groupJid, fn }).catch((err) =>
      logger.error({ groupJid, taskId, err }, 'Unhandled error in runTask'),
    );
  }

  /**
   * 注册容器进程
   *
   * 当容器启动时调用，用于跟踪进程引用。
   *
   * @param groupJid - 群组 JID
   * @param proc - 容器进程
   * @param containerName - 容器名称
   * @param groupFolder - 群组文件夹
   */
  registerProcess(
    groupJid: string,
    proc: ChildProcess,
    containerName: string,
    groupFolder?: string,
  ): void {
    const state = this.getGroup(groupJid);
    state.process = proc;
    state.containerName = containerName;
    if (groupFolder) state.groupFolder = groupFolder;
  }

  /**
   * 通知容器空闲
   *
   * 当容器处理完当前请求并等待更多输入时调用。
   * 如果有待处理任务，立即关闭容器。
   *
   * @param groupJid - 群组 JID
   */
  notifyIdle(groupJid: string): void {
    const state = this.getGroup(groupJid);
    state.idleWaiting = true;

    // 有待处理任务时，立即关闭容器
    if (state.pendingTasks.length > 0) {
      this.closeStdin(groupJid);
    }
  }

  // ============================================================
  // IPC 消息发送
  // ============================================================

  /**
   * 向活跃容器发送消息
   *
   * 通过 IPC 文件机制向运行中的容器发送后续消息。
   * 消息通过 stdin 传递给容器内的代理。
   *
   * @param groupJid - 群组 JID
   * @param text - 消息文本
   * @param msgType - 消息类型
   * @param messageId - ★这条消息的 id★（可选；容器写会话文件时【有给就用给的】✓
   *                    服务端注入的消息靠它让"推送 id == 会话 id" ✓ 见 pushUserMessage.ts）
   * @returns true = 已写入 ipc/input/ 交给活跃容器；false = 无活跃容器 / 是任务容器 / 写盘失败
   */
  sendToActiveContainer(
    groupJid: string,
    text: string,
    msgType?: string,
    messageId?: string,
  ): boolean {
    const state = this.getGroup(groupJid);

    // 检查是否有活跃容器
    if (!state.active || !state.groupFolder || state.isTaskContainer)
      return false;

    // 代理即将收到新工作，不再空闲
    state.idleWaiting = false;

    // 写入 IPC 文件
    const inputDir = path.join(DATA_DIR, 'ipc', state.groupFolder, 'input');
    try {
      fs.mkdirSync(inputDir, { recursive: true });
      const filename = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}.json`;
      const filepath = path.join(inputDir, filename);
      const tempPath = `${filepath}.tmp`;

      // 使用原子写入，先写临时文件再重命名
      // ★id 一路带下去★：容器拿它当会话文件里那条用户消息的 id
      //   ⇒ 与后端 DB 行 / 实时推送同一个 id ⇒ 客户端按 id 去重 ✓
      fs.writeFileSync(
        tempPath,
        JSON.stringify({ type: 'message', text, msgType, id: messageId }),
      );
      fs.renameSync(tempPath, filepath);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 关闭容器 stdin
   *
   * 通过写入关闭哨兵文件来优雅关闭容器。
   * 容器内的代理会检测到 _close 文件并执行清理和关闭。
   *
   * @param groupJid - 群组 JID
   */
  closeStdin(groupJid: string): void {
    const state = this.getGroup(groupJid);
    if (!state.active || !state.groupFolder) return;

    const inputDir = path.join(DATA_DIR, 'ipc', state.groupFolder, 'input');
    try {
      fs.mkdirSync(inputDir, { recursive: true });
      fs.writeFileSync(path.join(inputDir, '_close'), '');
    } catch {
      // 忽略错误
    }
  }

   /**
   * 获取群组当前活跃容器的名称
   *
   * @param groupJid - 群组 JID
   * @returns 容器名称，无活跃容器时返回 undefined
   */
   getContainerName(groupJid: string): string | undefined {
    const state = this.groups.get(groupJid);
    return state?.containerName || undefined;
  }
 
  // ============================================================
  // 消息处理
  // ============================================================

  /**
   * 为群组运行消息处理
   *
   * @param groupJid - 群组 JID
   * @param reason - 原因标识（调试用）
   */
  private async runForGroup(
    groupJid: string,
    reason: 'messages' | 'drain',
  ): Promise<void> {
    const state = this.getGroup(groupJid);

    // 更新状态
    state.active = true;
    state.idleWaiting = false;
    state.isTaskContainer = false;
    state.pendingMessages = false;
    this.activeCount++;

    logger.debug(
      { groupJid, reason, activeCount: this.activeCount },
      'Starting container for group',
    );

    try {
      // 执行消息处理
      if (this.processMessagesFn) {
        const success = await this.processMessagesFn(groupJid);
        if (success) {
          state.retryCount = 0; // 成功后重置重试计数
        } else {
          this.scheduleRetry(groupJid, state);
        }
      }
    } catch (err) {
      logger.error({ groupJid, err }, 'Error processing messages for group');
      this.scheduleRetry(groupJid, state);
    } finally {
      // 清理状态
      state.active = false;
      state.process = null;
      state.containerName = null;
      state.groupFolder = null;
      this.activeCount--;

      // 处理该群组的其他待处理项
      this.drainGroup(groupJid);
    }
  }

  // ============================================================
  // 任务处理
  // ============================================================

  /**
   * 运行队列中的任务
   *
   * @param groupJid - 群组 JID
   * @param task - 任务对象
   */
  private async runTask(groupJid: string, task: QueuedTask): Promise<void> {
    const state = this.getGroup(groupJid);

    // 更新状态
    state.active = true;
    state.idleWaiting = false;
    state.isTaskContainer = true;
    state.runningTaskId = task.id;
    this.activeCount++;

    logger.debug(
      { groupJid, taskId: task.id, activeCount: this.activeCount },
      'Running queued task',
    );

    try {
      // 执行任务
      await task.fn();
    } catch (err) {
      logger.error({ groupJid, taskId: task.id, err }, 'Error running task');
    } finally {
      // 清理状态
      state.active = false;
      state.isTaskContainer = false;
      state.runningTaskId = null;
      state.process = null;
      state.containerName = null;
      state.groupFolder = null;
      this.activeCount--;

      // 处理该群组的其他待处理项
      this.drainGroup(groupJid);
    }
  }

  // ============================================================
  // 重试机制
  // ============================================================

  /**
   * 计划重���
   *
   * 使用指数退避策略：
   * - 第 1 次重试：5 秒
   * - 第 2 ���重试：10 秒
   * - 第 3 次重试：20 秒
   * - 第 4 次重试：40 秒
   * - 第 5 次重试：80 秒
   *
   * 超过最大重试次数后放弃，等待下一条消息触发重试。
   *
   * @param groupJid - 群组 JID
   * @param state - 群组状态
   */
  private scheduleRetry(groupJid: string, state: GroupState): void {
    state.retryCount++;

    if (state.retryCount > MAX_RETRIES) {
      logger.error(
        { groupJid, retryCount: state.retryCount },
        'Max retries exceeded, dropping messages (will retry on next incoming message)',
      );
      state.retryCount = 0; // 重置以支持后续恢复
      return;
    }

    // 计算退避延迟
    const delayMs = retryDelayMsFor(state.retryCount);   // ★唯一公式★ ✓
    logger.info(
      { groupJid, retryCount: state.retryCount, delayMs },
      'Scheduling retry with backoff',
    );

    // 在延迟后重新入队
    setTimeout(() => {
      if (!this.shuttingDown) {
        this.enqueueMessageCheck(groupJid);
      }
    }, delayMs);
  }

  // ============================================================
  // 队列清理
  // ============================================================

  /**
   * 清理群组的待处理项
   *
   * 处理顺序：
   * 1. 任务优先（因为任务不会被重新发现）
   * 2. 待处理消息
   * 3. 检查其他等待的群组
   *
   * @param groupJid - 群组 JID
   */
  private drainGroup(groupJid: string): void {
    if (this.shuttingDown) return;

    const state = this.getGroup(groupJid);

    // 任务优先处理
    if (state.pendingTasks.length > 0) {
      const task = state.pendingTasks.shift()!;
      this.runTask(groupJid, task).catch((err) =>
        logger.error(
          { groupJid, taskId: task.id, err },
          'Unhandled error in runTask (drain)',
        ),
      );
      return;
    }

    // 然后处理待处理消息
    if (state.pendingMessages) {
      this.runForGroup(groupJid, 'drain').catch((err) =>
        logger.error(
          { groupJid, err },
          'Unhandled error in runForGroup (drain)',
        ),
      );
      return;
    }

    // 此群组没有待处理项，检查其他等待的群组
    this.drainWaiting();
  }

  /**
   * 清理等待队列
   *
   * 当有可用槽位时，从等待队列中取出群组处理。
   * 优先处理任务，其次是消息。
   */
  private drainWaiting(): void {
    while (
      this.waitingGroups.length > 0 &&
      this.activeCount < MAX_CONCURRENT_CONTAINERS
    ) {
      const nextJid = this.waitingGroups.shift()!;
      const state = this.getGroup(nextJid);

      // 优先处理任务
      if (state.pendingTasks.length > 0) {
        const task = state.pendingTasks.shift()!;
        this.runTask(nextJid, task).catch((err) =>
          logger.error(
            { groupJid: nextJid, taskId: task.id, err },
            'Unhandled error in runTask (waiting)',
          ),
        );
      } else if (state.pendingMessages) {
        // 其次处理消息
        this.runForGroup(nextJid, 'drain').catch((err) =>
          logger.error(
            { groupJid: nextJid, err },
            'Unhandled error in runForGroup (waiting)',
          ),
        );
      }
      // 如果两者都没有待处理，跳过此群组
    }
  }

  // ============================================================
  // 关闭处理
  // ============================================================

  /**
   * 优雅关闭队列
   *
   * 不会杀死正在运行的容器，让它们自然结束。
   * 容器会通过 --rm 标志在退出时自动清理。
   * 这样可以防止 WhatsApp 重连重启时杀死正在工作的代理。
   *
   * @param _gracePeriodMs - 宽限期（未使用，保留接口兼容）
   */
  async shutdown(_gracePeriodMs: number): Promise<void> {
    this.shuttingDown = true;

    // 统计活跃容器但不杀死它们
    const activeContainers: string[] = [];
    for (const [jid, state] of this.groups) {
      if (state.process && !state.process.killed && state.containerName) {
        activeContainers.push(state.containerName);
      }
    }

    logger.info(
      { activeCount: this.activeCount, detachedContainers: activeContainers },
      'GroupQueue shutting down (containers detached, not killed)',
    );
  }
}
