/**
 * ============================================================
 * 容器空闲关停计时器（每个 chat 一份）
 * ============================================================
 *
 * 背景（真机故障 2026-10-01，callId=9ecb87dc-e886-4557-8429-b1ec71508204）：
 *
 * 容器是【常驻】的：一轮结束后并不退出，后续消息通过写 ipc/input/ 喂进去
 * 接着跑。但"空闲关停"的计时器原来是 processGroupMessages 里的局部变量 ——
 * 它只在"这个容器是怎么被拉起来的"那一次调用里存在；后续"把新消息喂给
 * 活跃容器"的那条路径（startMessageLoop → queue.sendToActiveContainer 写 ipc/input）
 * 既不新建、也不重置它。于是计时器带着上一轮结果的时间戳继续倒计时，
 * 在下一轮干到一半时把容器关掉：
 *
 *   11:51:49  上一回合最后一次真实结果      ← 计时器起点（IDLE_TIMEOUT=6min，当时的默认值；现已调为 1min）
 *   11:57:19  ask_user 那一轮开始           ← 距上次结果已 5 分 30 秒
 *   11:57:49  到点 → closeStdin 写 _close   ← 容器 process.exit(0)
 *   11:58:20  后端才把答案落盘              ← 已经没人读了
 *
 * 现在改成按 chatJid 保存一份，任何"容器在干活"的信号都重置它：
 *   1. 新消息派发给活跃容器（startMessageLoop → queue.sendToActiveContainer 成功）
 *   2. 新容器启动 / 一轮开始（processGroupMessages 调 runAgent 之前）
 *   3. 容器的任何输出（不论 status：success / error / busy / no_content /
 *      cancelled —— 一律算活动）
 *
 * 只有"真的没有任何活动"时才到点关停，回收容器不会因此失效：
 * 一轮的最后一个输出之后不再有信号，IDLE_TIMEOUT 到点就正常回收。
 *
 * 唯一例外（有意为之）：该会话还有未结算的题目（agent 状态 = asking）时，
 * 到点不关、改为推迟。
 *
 * 关于这个例外（2026-10 更新）：ask_user 会阻塞最长 30 分钟，但【心跳】在整个回合里
 * 每 30 秒发一次 {"status":"busy"}，而容器的任何输出都会重置本计时器 ——
 * 所以正常情况下这里【根本到不了点】。保留它是【第二层兜底】：
 * 万一心跳失效（bug / 异常 / 被改动），至少不会在等用户答题时把容器关掉、
 * 把答案丢掉（2026-10-01 真机故障就是这样）。
 * 顺带：deferrals 计数可当"心跳是否正常"的哨兵 —— 正常应长期为 0，一旦 >0 即异常。
 * 题目一旦结算，下一次到点就正常回收。
 * ============================================================
 */

/** 依赖注入项：生产用真实现，单测可用假时钟 / 桩 */
export interface IdleTimerDeps {
  /** 空闲多久后关停（毫秒），生产 = IDLE_TIMEOUT */
  idleTimeoutMs: number;

  /** 该 chat 是否还有未结算的题目（agent 状态 = asking） */
  isQuestionPending: (chatJid: string) => boolean;

  /** 关停：写 ipc/input/_close，让容器优雅退出 */
  closeStdin: (chatJid: string) => void;

  /** 日志（英文） */
  log: (message: string, fields?: Record<string, unknown>) => void;

  /** 排定定时器（可注入假时钟；默认 setTimeout） */
  schedule?: (fn: () => void, ms: number) => unknown;

  /** 取消定时器（可注入假时钟；默认 clearTimeout） */
  cancel?: (handle: unknown) => void;
}

/**
 * 每个 chat 一个空闲关停计时器
 *
 * 关键点：**任何**活动都调 reset()，重置的是同一个计时器，
 * 所以"上一轮的残留倒计时"不可能跨轮生效。
 */
export class ContainerIdleTimer {
  private readonly timers = new Map<string, unknown>();

  private readonly idleTimeoutMs: number;
  private readonly isQuestionPending: (chatJid: string) => boolean;
  private readonly closeStdin: (chatJid: string) => void;
  private readonly log: (message: string, fields?: Record<string, unknown>) => void;
  private readonly schedule: (fn: () => void, ms: number) => unknown;
  private readonly cancelTimer: (handle: unknown) => void;

  /** 推迟次数（可观测：容器被 ask_user 阻塞时会在到点反复推迟） */
  private deferrals = 0;

  constructor(deps: IdleTimerDeps) {
    this.idleTimeoutMs = deps.idleTimeoutMs;
    this.isQuestionPending = deps.isQuestionPending;
    this.closeStdin = deps.closeStdin;
    this.log = deps.log;
    this.schedule = deps.schedule ?? ((fn, ms) => setTimeout(fn, ms));
    this.cancelTimer = deps.cancel ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  /**
   * 重置（起算）某个 chat 的空闲计时器
   *
   * 容器侧任何活动都调它：新消息派发、一轮开始、任何输出。
   */
  reset(chatJid: string): void {
    this.cancel(chatJid);

    const handle = this.schedule(() => {
      this.timers.delete(chatJid);

      // 还有未结算的题目（asking）→ 推迟关停。
      // 注意：心跳（每 30 秒一次 busy）本身就在不断重置本计时器，所以这个分支
      // 正常【到不了点】；它是【心跳失效时的兜底】—— 否则等用户答题时容器会被关掉、
      // 答案文件没人读（2026-10-01 真机故障就是这样）。deferrals >0 即心跳异常。
      if (this.isQuestionPending(chatJid)) {
        this.deferrals++;
        this.log('Idle timeout deferred: an ask_user batch is still pending', { chatJid });
        this.reset(chatJid);
        return;
      }

      this.log('Idle timeout, closing container stdin', { chatJid });
      this.closeStdin(chatJid);
    }, this.idleTimeoutMs);

    this.timers.set(chatJid, handle);
  }

  /** 容器已经结束（runAgent 返回）→ 撤掉该 chat 的计时器 */
  clear(chatJid: string): void {
    this.cancel(chatJid);
  }

  /** 进程退出前的兜底清理 */
  clearAll(): void {
    for (const chatJid of Array.from(this.timers.keys())) this.cancel(chatJid);
  }

  /** 是否已为该 chat 排定关停（观测 / 单测用） */
  isArmed(chatJid: string): boolean {
    return this.timers.has(chatJid);
  }

  /** 已排定关停的 chat 列表（观测用） */
  armedChats(): string[] {
    return Array.from(this.timers.keys());
  }

  /** 因 pending 题目而推迟关停的累计次数（观测 / 单测用） */
  deferredCount(): number {
    return this.deferrals;
  }

  private cancel(chatJid: string): void {
    const handle = this.timers.get(chatJid);
    if (handle === undefined) return;
    this.cancelTimer(handle);
    this.timers.delete(chatJid);
  }
}
