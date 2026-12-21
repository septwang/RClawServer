/**
 * traceManager.ts - 过程与思考的【轮次管理层】（2026-10-14 改）
 *
 * ★trace.db 退休了★（跨系统共享目录上的 SQLite 会丢数据、还会坏库 ✗）
 *   过程/思考现在写进【那条 user 消息自己的 processing 字段】✓
 *     · id 天生一对：跟 user 消息同一条记录 ✓（不用再对锚点）
 *     · 普通文件写：一直被验证可靠的那条路径 ✓（会话文件本来就一直这样写 ✓）
 *     · 一条一条写 ⇒ 这一轮被打断 / 容器被杀，已经写下的都还在 ✓
 *     · 绝不进模型上下文：loadConversationHistory 只取 role/content ✓
 *
 * 分工：
 *   本层 = "哪一轮"的语义 ✓
 *   真正的文件读写全在 sessionManager（会话文件唯一的写者，原子写 ✓）
 *
 *   setTurn({ id })             轮开始：记住轮 id（= 那条 user 消息的 id）
 *   record(content, msgType)    ★把【推送给前端的那句话】原样追加一条★
 *   markDone()                  最终回复发出去了 → 把缓冲刷干净
 *   endTurn()                   回合出口：清上下文
 *
 * ★ 本层不拼格式 ★（跟以前一样）：content 由 messageHandler 拼好，这里原样入库 ⇒
 *   "前端看到的"和"落盘的"永远一模一样 ✓
 *
 * ★ 不打断回合 ★：任何异常都吞掉只打日志；没 setTurn 时写入静默跳过 ✓
 * ★ 顺序 ★：所有 append 串成一条 promise 队列 ⇒ 严格按到达顺序落盘 ✓
 */

import { appendProcessing } from './sessionManager.js';
import { warn } from '../builtin/utils/logger.js';
import type { TraceItem } from '../builtin/utils/types.js';

/** 当前正在记录的轮（null = 没在记，所有写入跳过） */
let currentTurnId: string | null = null;

/** 还没落盘的条目（user 消息还没写进会话文件时会短暂堆积 ⇒ 每次 record 都会重试刷 ✓） */
let pending: TraceItem[] = [];

/** 串行队列：保证"落盘顺序 == 产生顺序" ✓ */
let chain: Promise<void> = Promise.resolve();

/** 当前轮 id（给日志/调用方看） */
export function getTurnId(): string | null {
  return currentTurnId;
}

/**
 * 轮开始：登记这一轮
 *
 * @param t.id 轮的锚点 = runTurn 里算出来的 userMessageId（= 会话文件里那条用户消息的 id ✓）
 */
export function setTurn(t: { id: string; userContent?: string; userTs?: number }): void {
  const id = String(t?.id || '');
  if (!id) {
    warn('[traceManager] setTurn: id is required');
    return;
  }
  // 换轮前先把上一轮的状态清掉（正常流程不会重叠，防御性）
  currentTurnId = id;
  pending = [];
}

/** 把缓冲里的条目尽量写进去（写不进去的留在 pending，下次 record/markDone 再试 ✓） */
function flush(): void {
  const turnId = currentTurnId;
  if (!turnId || pending.length === 0) return;
  const batch = pending;
  pending = [];
  chain = chain
    .then(async () => {
      const rest: TraceItem[] = [];
      for (const item of batch) {
        let ok = false;
        try {
          ok = await appendProcessing(turnId, item);
        } catch (err) {
          warn('[traceManager] appendProcessing failed:', err);
        }
        // 写不进去（那条 user 消息还没落盘）⇒ 留到下一轮重试 ✓
        if (!ok) rest.push(item);
      }
      if (rest.length) pending = rest.concat(pending);
    })
    .catch((err) => {
      warn('[traceManager] flush chain error:', err);
    });
}

/** 当前轮结束（清上下文；行已经在会话文件里了） */
export function endTurn(): void {
  flush();
  currentTurnId = null;
  pending = [];
}

/** ★等所有缓冲都真正落盘★（给测试/收尾用；正常路径不用调 ✓） */
export async function flushNow(): Promise<void> {
  flush();
  await chain;
}

/** 这一轮的最终回复发出去了（把缓冲刷干净 ✓） */
export function markDone(): void {
  flush();
}

// ============================================================
// 记录
// ============================================================

/**
 * 把一条 content 记到当前轮 —— 就是【推送给前端的那句话】，原样入库
 *   · 没有当前轮（没 setTurn）⇒ 静默跳过 ✓
 *   · 一条一条写：攒进缓冲后立刻 flush，flush 内部严格串行 ✓
 *
 * @param msgType 'process'（调用工具 / 返回 / 失败）或 'thinking'（思考原文）
 *                —— 就是推送时用的那个 msgType，一起存进条目里 ✓
 */
export function record(content: string, msgType: 'process' | 'thinking'): void {
  if (!currentTurnId) return;
  pending.push({ content: String(content ?? ''), ts: Date.now(), msgType });
  flush();
}
