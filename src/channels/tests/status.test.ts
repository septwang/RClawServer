import { describe, it, expect, beforeAll } from 'vitest';

/**
 * ============================================================
 * status.test.ts - Agent「当前状态」的唯一形状
 * ============================================================
 *
 * 测什么（这三样是 API 和 WS 推送共用的同一份东西 ✓）：
 *   · buildAgentState(jid)      → 完整状态（GET /status 的响应体 = WS 推送的 state ✓）
 *   · buildAgentStateBrief(jid)  → 最小状态（state_snapshot 里每个 agent 用的 ✓）
 *   · retryDelayMsFor(n)         → 退避时长（排重试和状态接口共用的唯一公式 ✓）
 *
 * 隔离：vitest.config.ts 已把 store/ groups/ 指到 os.tmpdir() 的独立目录 ✓
 *       （本文件只碰测试库，不动真实数据 ✓）
 */

import {
  initDatabase,
  storeChatMetadata,
  storeMessage,
  markBatchProcessing,
  markBatchRetrying,
  markBatchAnswered,
  markBatchFailed,
  markBatchCancelled,
  createUserQuestion,
} from '../../db.js';
import { buildAgentState, buildAgentStateBrief } from '../handlers/agents/session/status.js';
import { retryDelayMsFor } from '../../group-queue.js';

/** 造一条"用户发给 agent"的消息；返回它的 batchId 用不到，状态按 batch 走 ✓ */
function seed(jid: string, id: string): void {
  // messages 有外键指向 chats ⇒ 先建 chat 行 ✓（正常流程里是收消息时建的 ✓）
  try { storeChatMetadata(jid, String(Date.now()), 'Test Agent', 'test', false); } catch (e) { /* 已存在就算了 ✓ */ }
  storeMessage({
    id,
    chat_jid: jid,
    sender: 'user-1',
    sender_name: 'Tester',
    content: 'hello',
    type: 'message',
    timestamp: String(Date.now()),
  } as any);
}

beforeAll(() => {
  initDatabase();
});

describe('retryDelayMsFor —— 退避公式（排重试 / 状态接口共用）', () => {
  it('第 1/2/3 次分别是 5s / 10s / 20s', () => {
    expect(retryDelayMsFor(1)).toBe(5000);
    expect(retryDelayMsFor(2)).toBe(10000);
    expect(retryDelayMsFor(3)).toBe(20000);
  });
  it('null / 0 / 负数 都按第 1 次兜底', () => {
    expect(retryDelayMsFor(null)).toBe(5000);
    expect(retryDelayMsFor(0)).toBe(5000);
    expect(retryDelayMsFor(-3)).toBe(5000);
  });
});

describe('buildAgentState —— 完整状态（API 与推送同一份）', () => {
  it('没有任何消息 ⇒ idle（只有 status 一个字段）', () => {
    expect(buildAgentState('no-such-agent')).toEqual({ status: 'idle' });
  });

  it('派发后 ⇒ processing', () => {
    const jid = 'st-processing';
    seed(jid, 'm1');
    markBatchProcessing(jid, '0', 'b1-' + jid);
    const st = buildAgentState(jid);
    expect(st.status).toBe('processing');
    // 字段齐全 ✓（客户端的"哪一条消息、什么时候"都靠它们）
    expect(st).toHaveProperty('clientMsgId');
    expect(st).toHaveProperty('timestamp');
    expect(st).toHaveProperty('seq');
  });

  it('可重试失败 ⇒ retrying，并带上【原因码 + 退避时长】', () => {
    const jid = 'st-retrying';
    seed(jid, 'm2');
    const batch = 'b2-' + jid;
    markBatchProcessing(jid, '0', batch);
    markBatchRetrying(jid, batch, 2, 5, 'TIMEOUT');
    const st = buildAgentState(jid);
    expect(st.status).toBe('retrying');
    expect(st.failureCode).toBe('TIMEOUT');          // ★原因码（SDK 按码写中英文 ✓）★
    expect(st.retryCount).toBe(2);
    expect(st.retryDelayMs).toBe(retryDelayMsFor(2)); // ★和排重试同一个公式 ✓★
  });

  it('终态失败 ⇒ failed + 原因码', () => {
    const jid = 'st-failed';
    seed(jid, 'm3');
    const batch = 'b3-' + jid;
    markBatchProcessing(jid, '0', batch);
    markBatchFailed(batch, 'INSUFFICIENT_BALANCE', 'raw error text');
    const st = buildAgentState(jid);
    expect(st.status).toBe('failed');
    expect(st.failureCode).toBe('INSUFFICIENT_BALANCE');
  });

  it('干完 ⇒ answered', () => {
    const jid = 'st-answered';
    seed(jid, 'm4');
    const batch = 'b4-' + jid;
    markBatchProcessing(jid, '0', batch);
    markBatchAnswered(batch);
    expect(buildAgentState(jid).status).toBe('answered');
  });

  it('用户取消 ⇒ cancelled', () => {
    const jid = 'st-cancelled';
    seed(jid, 'm5');
    const batch = 'b5-' + jid;
    markBatchProcessing(jid, '0', batch);
    markBatchCancelled(batch);
    expect(buildAgentState(jid).status).toBe('cancelled');
  });

  it('有人在等作答 ⇒ asking（优先级最高，带 ask 全量包）', () => {
    const jid = 'st-asking';
    seed(jid, 'm6');
    const batch = 'b6-' + jid;
    markBatchProcessing(jid, '0', batch);
    // 造一道"等作答"的题（参数就是 createUserQuestion 的原样 ✓ questions 是 JSON 字符串 ✓）
    createUserQuestion({
      call_id: 'call-1',
      chat_jid: jid,
      total: 1,
      questions: JSON.stringify([
        { id: 'q1', question: '选哪个？', options: ['A', 'B'] },
      ]),
    });
    const st = buildAgentState(jid);
    // ★ asking 盖过 processing（派生 + 优先级最高 ✓）
    expect(st.status).toBe('asking');
    expect(st.ask).toBeTruthy();
  });
});

describe('buildAgentStateBrief —— snapshot 用的【最小集】', () => {
  it('普通状态 ⇒ 只有 status', () => {
    expect(buildAgentStateBrief('no-such-agent')).toEqual({ status: 'idle' });
  });

  it('retrying ⇒ status + failureCode + retryDelayMs（★多的一个都不要★）', () => {
    const jid = 'brief-retrying';
    seed(jid, 'm7');
    const batch = 'b7-' + jid;
    markBatchProcessing(jid, '0', batch);
    markBatchRetrying(jid, batch, 3, 5, 'SERVER_ERROR');
    expect(buildAgentStateBrief(jid)).toEqual({
      status: 'retrying',
      failureCode: 'SERVER_ERROR',
      retryDelayMs: retryDelayMsFor(3),
    });
  });

  it('failed ⇒ status + failureCode（不带 retryDelayMs ✓）', () => {
    const jid = 'brief-failed';
    seed(jid, 'm8');
    const batch = 'b8-' + jid;
    markBatchProcessing(jid, '0', batch);
    markBatchFailed(batch, 'AUTH_FAILED', 'raw');
    expect(buildAgentStateBrief(jid)).toEqual({
      status: 'failed',
      failureCode: 'AUTH_FAILED',
    });
  });

  it('★最小集不含 ask / retryCount / failureText / clientMsgId / seq★', () => {
    const brief = buildAgentStateBrief('brief-retrying');
    expect(brief).not.toHaveProperty('ask');
    expect(brief).not.toHaveProperty('retryCount');
    expect(brief).not.toHaveProperty('failureText');
    expect(brief).not.toHaveProperty('clientMsgId');
    expect(brief).not.toHaveProperty('seq');
  });
});
