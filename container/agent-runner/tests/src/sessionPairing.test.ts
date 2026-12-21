/**
 * ============================================================
 * 配对向量化测试（sessionManager）
 * ============================================================
 *
 * 规则（当前实现）：
 *   · 用户消息 ⇒ 只落盘，★不向量化★，缓存进 pendingUserMessages[]（累加不覆盖 ✓）
 *   · 中途的助手消息（send_progress / send_media）⇒ 只落盘 + 缓存进 pendingAssistantParts[]
 *   · 最终回复（send_final_reply）⇒ 落盘后把【用户消息们 + 中途内容 + 最终回复】
 *     拼成一条 "用户: …\n助手: …" ★配对向量化一次★
 *   · ★向量化成功之后才清空两个缓存★
 *     ⇒ 被打断 / agent 没回复 / 向量化失败：内容留着，★下一次配对一起带上（绝不丢）★
 * ============================================================
 */

import fs from 'fs';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

vi.mock('../../dist/builtin/utils/conversation.js', () => ({
  saveConversation: vi.fn().mockResolvedValue(true),
}));

import { saveConversation } from '../../dist/builtin/utils/conversation.js';
import * as sessionManager from '../../dist/src/sessionManager.js';

const SESSIONS_DIR = '/workspace/group/sessions';

function cleanSessions() {
  if (fs.existsSync(SESSIONS_DIR)) {
    fs.rmSync(SESSIONS_DIR, { recursive: true, force: true });
  }
}

function readSession(): any {
  const f = fs.readdirSync(SESSIONS_DIR).filter((x) => x.endsWith('.json'))[0];
  return JSON.parse(fs.readFileSync(`${SESSIONS_DIR}/${f}`, 'utf-8'));
}

/** 用户消息（含定时任务那种 ✓ 它们也是 role='user' ✓） */
const user = (id: string, content: string) =>
  sessionManager.appendMessage({ id, role: 'user', content, timestamp: Date.now() } as any);

/** 中途的助手消息：send_progress（report）/ send_media（file 等） */
const part = (id: string, content: string, type = 'report') =>
  sessionManager.appendAssistantPart({ id, role: 'assistant', content, type, timestamp: Date.now() } as any);

/** 最终回复：send_final_reply（type = message ✓） */
const final = (id: string, content: string) =>
  sessionManager.appendMessage({ id, role: 'assistant', content, type: 'message', timestamp: Date.now() } as any);

const lastCall = () => (saveConversation as any).mock.calls[(saveConversation as any).mock.calls.length - 1];

beforeEach(() => {
  cleanSessions();
  (saveConversation as any).mockClear();
});

afterEach(() => {
  cleanSessions();
});

describe('配对向量化', () => {
  it('用户消息 ⇒ 只落盘，不向量化', async () => {
    await user('u1', '帮我做个报表');
    expect(saveConversation).not.toHaveBeenCalled();
    expect(readSession().messages.length).toBe(1);
  });

  it('中途汇报 / 媒体 ⇒ 只落盘，不单独向量化', async () => {
    await user('u1', '帮我做个报表');
    await part('p1', '先找数据…', 'report');
    await part('m1', '[{"content":"report.pdf"}]', 'file');

    expect(saveConversation).not.toHaveBeenCalled();
    expect(readSession().messages.length).toBe(3);        // 用户 + report + file ✓ 都落盘了 ✓
  });

  it('最终回复 ⇒ 与用户消息 + 中途内容★配对向量化一次★', async () => {
    await user('u1', '帮我做个报表');
    await part('p1', '先找数据…', 'report');
    await part('m1', '[{"content":"report.pdf"}]', 'file');
    await final('f1', '做完了 ✅');

    expect(saveConversation).toHaveBeenCalledTimes(1);
    const [, role, content] = lastCall();
    expect(role).toBe('assistant');
    expect(content).toContain('用户: 帮我做个报表');
    expect(content).toContain('先找数据…');
    expect(content).toContain('report.pdf');
    expect(content).toContain('做完了 ✅');
  });

  it('★被打断（没有最终回复）⇒ 缓存不丢 ⇒ 下一次配对一起带上★', async () => {
    await user('u1', '第一件事');
    await part('p1', '做到一半…', 'report');      // 这一轮被打断，没有最终回复 ✗
    await user('u2', '第二件事');                 // 用户又发了一条
    await final('f2', '第二件做完了 ✅');

    expect(saveConversation).toHaveBeenCalledTimes(1);
    const content = lastCall()[2];
    expect(content).toContain('第一件事');
    expect(content).toContain('做到一半…');
    expect(content).toContain('第二件事');
    expect(content).toContain('第二件做完了 ✅');
  });

  it('向量化成功之后才清空缓存 ⇒ 下一次配对照样只带这一轮的内容', async () => {
    await user('u1', '第一件事');
    await final('f1', '完成 1');
    expect(saveConversation).toHaveBeenCalledTimes(1);

    await user('u2', '第二件事');
    await final('f2', '完成 2');
    expect(saveConversation).toHaveBeenCalledTimes(2);

    const second = lastCall()[2];
    expect(second).toContain('第二件事');
    expect(second).not.toContain('第一件事');       // 上一轮已经配对过 ⇒ 不再重复入记忆 ✓
  });
});
