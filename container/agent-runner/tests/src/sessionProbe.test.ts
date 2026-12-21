/**
 * ============================================================
 * 会话写入探针（小规模复现"卡死"）2026-10-15
 * ============================================================
 * 目的：压力测试在 500 并发时整个进程卡住（日志里连第一个用例都没跑出来 ✗）
 *   ⇒ 这个探针用 N=50 + 每步打时间戳 ⇒ 卡在哪一步一眼看见 ✓
 * 步骤：建会话 → 50 条过程并发 → 显式 flush → 读文件校验 ✓
 */

import fs from 'fs';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

vi.mock('../../dist/builtin/utils/conversation.js', () => ({
  saveConversation: vi.fn().mockResolvedValue(true),
}));

import * as sessionManager from '../../dist/src/sessionManager.js';

const SESSIONS_DIR = '/workspace/group/sessions';
const T0 = Date.now();
const log = (m: string) => console.log(`[探针 +${String(Date.now() - T0).padStart(5)}ms] ${m}`);

function clean() {
  if (fs.existsSync(SESSIONS_DIR)) fs.rmSync(SESSIONS_DIR, { recursive: true, force: true });
}
function readAny(): any {
  const f = fs.readdirSync(SESSIONS_DIR).filter((x) => x.endsWith('.json'))[0];
  return JSON.parse(fs.readFileSync(`${SESSIONS_DIR}/${f}`, 'utf-8'));
}

beforeEach(() => clean());
afterEach(() => clean());

describe('探针', () => {
  it('小规模：1 用户 + 50 过程并发 + flush', async () => {
    log('① 建会话（appendMessage 用户消息）');
    await sessionManager.appendMessage({ id: 'u1', role: 'user', content: '探针', timestamp: Date.now() } as any);
    log('② 用户消息写完');

    const N = 50;
    log(`③ 并发发起 ${N} 条 appendProcessing（不 await）`);
    const jobs = Array.from({ length: N }, (_, i) =>
      sessionManager.appendProcessing('u1', { content: `过程 ${i}`, ts: Date.now(), msgType: 'process' } as any)
    );
    log('④ 全部已入队，等 Promise.all');
    await Promise.all(jobs);
    log('⑤ 50 条都返回了');

    log('⑥ 调 flushSessionWrites()');
    await sessionManager.flushSessionWrites();
    log('⑦ flush 返回');

    const s = readAny();
    const msg = s.messages.find((m: any) => m.id === 'u1');
    log(`⑧ 读回：processing=${msg && msg.processing ? msg.processing.length : -1} 条`);
    expect(msg.processing.length).toBe(N);
    log('⑨ ✓ 完成');
  }, 30000);
});
