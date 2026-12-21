/**
 * get_process_trace（2026-10-14 改：数据源 = 会话文件里的 processing）
 *   要求：参数/返回字段跟以前一样（user / trace / done）+ 新增 status / note ✓
 */
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'fs-extra';
import { SESSIONS_DIR } from '../../dist/builtin/utils/constants.js';
import * as sessionManager from '../../dist/src/sessionManager.js';

/** 时间戳必须严格递增（同毫秒会让"之后有没有 assistant 回复"判不出来 ✗） */
let TS = Date.now();
const nextTs = () => (TS += 1000);
import { execute } from '../../dist/builtin/tools/get_process_trace/index.js';

async function reset() {
  await fs.remove(SESSIONS_DIR);
  await fs.ensureDir(SESSIONS_DIR);
}

async function addTurn(id: string, text: string, processing: any[], extra: any = {}) {
  await sessionManager.appendMessage({
    id, role: 'user',
    content: JSON.stringify([{ content: text }]),
    timestamp: nextTs(),
    processing,
    ...extra,
  } as any);
}

async function addReply(text = 'ok') {
  await sessionManager.appendMessage({
    id: `a-${Math.random().toString(36).slice(2, 8)}`, role: 'assistant',
    content: JSON.stringify([{ content: text }]), timestamp: nextTs(),
  } as any);
}

describe('get_process_trace（读会话文件）', () => {
  beforeEach(reset);

  it('默认返回"上一次"那一轮：形状不变 + done/status', async () => {
    await addTurn('m-a', '第一轮', [{ content: '[TOOL] x', ts: 1, msgType: 'process' }]);
    await addReply();
    await addTurn('m-b', '第二轮', [{ content: '[TOOL] y', ts: 2, msgType: 'process' }]);
    await addReply();
    await addTurn('m-c', '当前轮', []);            // 当前轮：要被排除 ✓

    const r: any = await execute({});
    expect(r.turns).toHaveLength(1);
    expect(Object.keys(r.turns[0]).sort()).toEqual(['done', 'note', 'status', 'trace', 'user'].filter((k) => k in r.turns[0]).sort());
    expect(r.turns[0].user.content).toBe('第二轮');
    expect(r.turns[0].trace[0].content).toBe('[TOOL] y');
    expect(r.turns[0].done).toBe(1);
    expect(r.turns[0].status).toBe('done');
  });

  it('按原话查（跨会话文件）', async () => {
    await addTurn('m-x', '帮我查美元汇率', [{ content: '[TOOL] fx', ts: 1, msgType: 'process' }]);
    await addReply();
    await addTurn('m-cur', '当前轮', []);
    const r: any = await execute({ query: '美元' });
    expect(r.turns).toHaveLength(1);
    expect(r.turns[0].user.content).toBe('帮我查美元汇率');
  });

  it('被用户打断 ⇒ status=cancelled + note', async () => {
    await addTurn('m-cancel', '写个长文档', [{ content: '[TOOL] write', ts: 1, msgType: 'process' }],
                  { cancelled: true, cancel_reason: 'USER_STOPPED' });
    await addTurn('m-cur2', '当前轮', []);
    const r: any = await execute({});
    expect(r.turns[0].status).toBe('cancelled');
    expect(String(r.turns[0].note)).toContain('stop');
  });

  it('报错中断 ⇒ status=failed + note 带错误码', async () => {
    await addTurn('m-fail', '查点东西', [], { failed: true, failure_code: 'PROVIDER_ERROR', failure_text: 'Insufficient Balance' });
    await addTurn('m-cur3', '当前轮', []);
    const r: any = await execute({});
    expect(r.turns[0].status).toBe('failed');
    expect(String(r.turns[0].note)).toContain('PROVIDER_ERROR');
    expect(String(r.turns[0].note)).toContain('Insufficient Balance');
  });

  it('n 被夹在 1..3', async () => {
    for (let i = 0; i < 5; i++) { await addTurn(`m-${i}`, `第${i}轮`, []); await addReply(); }
    await addTurn('m-now', '当前轮', []);
    const r: any = await execute({ n: 99 });
    expect(r.turns.length).toBe(3);
  });
});
