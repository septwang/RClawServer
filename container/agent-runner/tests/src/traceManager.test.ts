/**
 * traceManager → 会话文件 processing（2026-10-14 改：trace.db 退休）
 *   ★核心验收：一条一条写 / 顺序对 / 打断后已写下的还在★
 */
import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'fs-extra';
import { SESSIONS_DIR } from '../../dist/builtin/utils/constants.js';
import * as traceManager from '../../dist/src/traceManager.js';
import * as sessionManager from '../../dist/src/sessionManager.js';

async function reset() {
  await fs.remove(SESSIONS_DIR);
  await fs.ensureDir(SESSIONS_DIR);
}

async function addUserMsg(id: string, text: string) {
  await sessionManager.appendMessage({
    id, role: 'user',
    content: JSON.stringify([{ content: text }]),
    timestamp: Date.now(),
  } as any);
}

async function itemsOf(id: string) {
  const msgs = await sessionManager.loadAllMessages();
  const m = msgs.find((x) => x.id === id) as any;
  return (m && m.processing) || [];
}

describe('traceManager → 会话文件的 processing', () => {
  beforeEach(reset);

  it('一条一条写进【那条 user 消息自己】：顺序与内容都对', async () => {
    const id = 'm-1';
    await addUserMsg(id, '你好');
    traceManager.setTurn({ id });
    traceManager.record('[TOOL] read_file', 'process');
    traceManager.record('思考原文', 'thinking');
    traceManager.record('[TOOL] read_file [RESULT] : ok', 'process');
    await traceManager.flushNow();

    const items = await itemsOf(id);
    expect(items.map((i: any) => i.content)).toEqual([
      '[TOOL] read_file', '思考原文', '[TOOL] read_file [RESULT] : ok',
    ]);
    expect(items.map((i: any) => i.msgType)).toEqual(['process', 'thinking', 'process']);
    expect(items.every((i: any) => typeof i.ts === 'number' && i.ts > 0)).toBe(true);
  });

  it('user 消息还没落盘 ⇒ 先缓冲，落盘后自动补齐', async () => {
    const id = 'm-2';
    traceManager.setTurn({ id });
    traceManager.record('early', 'process');       // 消息还没有
    await traceManager.flushNow();
    expect(await itemsOf(id)).toEqual([]);         // 写不进去就留着 ✓

    await addUserMsg(id, 'hi');
    traceManager.record('late', 'process');        // 下一次 record 会带上老的
    await traceManager.flushNow();
    expect((await itemsOf(id)).map((i: any) => i.content)).toEqual(['early', 'late']);
  });

  it('没 setTurn 时静默跳过（不打断回合）', async () => {
    traceManager.endTurn();
    expect(() => traceManager.record('nobody', 'process')).not.toThrow();
    await traceManager.flushNow();
  });

  it('★打断场景：写完就"进程没了" ⇒ 已写下的必须还在★', async () => {
    const id = 'm-3';
    await addUserMsg(id, '写个文档');
    traceManager.setTurn({ id });
    traceManager.record('[TOOL] write_file', 'process');
    await traceManager.flushNow();                 // 这是"被杀之前"已经落盘的
    traceManager.record('unflushed', 'process');   // 这条模拟"还没来得及写"

    // 模拟容器被杀：新开一个读取方（不再走本进程的任何状态）
    const onDisk = await itemsOf(id);
    expect(onDisk.map((i: any) => i.content)).toEqual(['[TOOL] write_file']);
  });
});
