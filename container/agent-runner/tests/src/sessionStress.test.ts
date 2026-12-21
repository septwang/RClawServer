/**
 * ============================================================
 * 会话文件压力测试（2026-10-15，重写版）
 * ============================================================
 *
 * 被测的两件事（都在 src/sessionManager.ts 里）：
 *   ① 7 个写者的★进程内串行锁★
 *      原来：读快照 → 改内存 → 整份写回；并发时互相覆盖 ⇒ 丢更新 ✗
 *      实测：一轮里连发 3 个文件，会话文件里只活下来 1 条 ✗
 *   ② appendProcessing 的★合批★
 *      原来每条都"读+写+fsync"，一轮几十条累计 1~3 秒尾延迟 ✗
 *
 * 必测五件事：
 *   ① 1000 条并发 op：1000 过程 + 20 中途 + 3 标记（failed→clear→cancelled）
 *      + 1 条最终回复，全部 Promise.all 同时发起
 *      ⇒ ★一条不丢★、过程条 FIFO 顺序正确、中途+最终一条不少且最终在最后、
 *        标记终态正确、文件能 JSON.parse、几秒内完成 ✓
 *   ② 边写边读：写入期间一个读者反复读文件 ⇒ ★从不★解析失败（原子 rename 的意义 ✓）
 *   ③ 合批：300 条并发过程 ⇒ ★落盘次数远小于 300★（精确数 renameSync 次数 ✓）
 *   ④ 顺序：过程条目排在最终回复那条消息之前（flushFirst ✓）
 *   ⑤ 大内容：2 万字用户消息 + 100 条 5000 字过程 ⇒ 不掉不坏 ✓
 *
 * ★怎么数"落盘次数"★
 *   writeSessionFileAtomic = writeFileSync(tmp) → fsyncSync → renameSync(原子替换)。
 *   即"一次落盘 ⟺ 一次 renameSync"。所以这里把 fs-extra 的 renameSync 包一层计数，
 *   拿到的是★精确★的落盘次数（比"轮询 inode 变化"更准：轮询会漏采样 ✓）。
 * ============================================================
 */

// ★必须在 import 之前 hoisted★（vitest 的 vi.mock 工厂会被提升到 import 之上，
//   直接引用模块级 const 会踩 TDZ "Cannot access before initialization" ✗）
const h = vi.hoisted(() => ({ renames: [] as string[] }));

// 向量化（LanceDB）用 mock 拦掉：它慢、而且要真数据库
vi.mock('../../dist/builtin/utils/conversation.js', () => ({
  saveConversation: vi.fn().mockResolvedValue(true),
}));

// ★精确数落盘次数★：把 renameSync 包一层（其余全部透传真实实现 ✓）
vi.mock('fs-extra', async (importOriginal) => {
  const actual: any = await importOriginal();
  const real: any = actual && actual.default ? actual.default : actual;
  const patched: any = { ...real };
  patched.renameSync = (from: string, to: string) => {
    h.renames.push(String(to));
    return real.renameSync(from, to);
  };
  return { ...patched, default: patched };
});

import fs from 'fs';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';

import * as sessionManager from '../../dist/src/sessionManager.js';

const SESSIONS_DIR = '/workspace/group/sessions';

// ============================================================
// 工具
// ============================================================

function clean() {
  if (fs.existsSync(SESSIONS_DIR)) fs.rmSync(SESSIONS_DIR, { recursive: true, force: true });
}

/** 所有会话文件（文件名升序 = 旧→新 ✓） */
function sessionFiles(): string[] {
  return fs.readdirSync(SESSIONS_DIR).filter((x) => x.endsWith('.json')).sort();
}

/** 读一个会话文件（★能 JSON.parse 就说明没写坏★） */
function readFile(f: string): any {
  return JSON.parse(fs.readFileSync(`${SESSIONS_DIR}/${f}`, 'utf-8'));
}

/** 读最新的会话文件 */
function readNewest(): any {
  const files = sessionFiles();
  return readFile(files[files.length - 1]);
}

/**
 * 读【包含某条消息】的那个会话文件
 *   —— 会话文件超过 config.sessionMaxSize 会自动换新文件，
 *      所以校验"某一轮"要按消息 id 去找，不能盲取第一个 ✓
 */
function readFileWith(messageId: string): any {
  const files = sessionFiles();
  for (const f of files) {
    try {
      const s = readFile(f);
      if ((s.messages || []).some((m: any) => m.id === messageId)) return s;
    } catch { /* 读坏了会在断言里暴露 —— 但原子写保证不会 ✗ */ }
  }
  throw new Error(`没有找到包含消息 ${messageId} 的会话文件`);
}

const user = (id: string, content: string) =>
  sessionManager.appendMessage({ id, role: 'user', content, timestamp: Date.now() } as any);
const final = (id: string, content: string) =>
  sessionManager.appendMessage({ id, role: 'assistant', content, type: 'message', timestamp: Date.now() } as any);
const part = (id: string, content: string, type = 'file') =>
  sessionManager.appendAssistantPart({ id, role: 'assistant', content, type, timestamp: Date.now() } as any);
const proc = (id: string, content: string) =>
  sessionManager.appendProcessing(id, { content, ts: Date.now(), msgType: 'process' } as any);

beforeEach(() => {
  clean();
  h.renames.length = 0;
});
afterEach(() => clean());

describe('会话文件压力测试（锁 + 合批）', () => {
  // ============================================================
  // ① 1000 条并发
  // ============================================================
  it('① 1000 条并发 op ⇒ 一条不丢、FIFO 正确、最终在最后、几秒内完成', async () => {
    await user('u1', '压力测试');

    const N = 1000;
    const t0 = Date.now();

    // ★全部"同时"发起★（不要顺序 await ✗）
    const jobs: Array<Promise<any>> = [];
    for (let i = 0; i < N; i++) jobs.push(proc('u1', `过程 ${i}`));
    for (let i = 0; i < 20; i++) jobs.push(part(`p${i}`, `中途 ${i}`));
    jobs.push(sessionManager.markMessageFailed('u1', 'TEST_CODE', 'boom'));   // ① 失败
    jobs.push(sessionManager.clearMessageFailed('u1'));                       // ② 清除
    jobs.push(sessionManager.markMessageCancelled('u1', 'USER_STOPPED'));     // ③ 取消
    jobs.push(final('a-final', '最终回复'));

    const results = await Promise.all(jobs);
    await sessionManager.flushSessionWrites();
    const elapsed = Date.now() - t0;

    // ★能 JSON.parse ⇒ 没写坏★
    const s = readFileWith('u1');
    const msg = (s.messages || []).find((m: any) => m.id === 'u1');
    expect(msg).toBeTruthy();

    // ---- 1000 条过程：逐条比对 + FIFO 顺序 ----
    expect(Array.isArray(msg.processing)).toBe(true);
    expect(msg.processing.length).toBe(N);                                     // ★一条不少★
    expect(msg.processing.every((p: any) => p.msgType === 'process')).toBe(true);
    expect(msg.processing.map((p: any) => String(p.content)))
      .toEqual(Array.from({ length: N }, (_, i) => `过程 ${i}`));               // ★FIFO 顺序正确★
    // 1000 个 appendProcessing 的返回值必须都是 true
    expect(results.slice(0, N).filter((r) => r !== true)).toEqual([]);

    // ---- 20 条中途 + 1 条最终：一条不少，且最终在最后 ----
    const parts = (s.messages || []).filter((m: any) => /^p\d+$/.test(String(m.id)));
    expect(parts.length).toBe(20);                                             // ★中途一条不少★
    expect(parts.map((m: any) => m.id)).toEqual(Array.from({ length: 20 }, (_, i) => `p${i}`));
    expect((s.messages || []).filter((m: any) => m.id === 'a-final').length).toBe(1);
    expect(s.messages[s.messages.length - 1].id).toBe('a-final');               // ★最终在最后★

    // ---- 标记终态：failed → clear → cancelled ⇒ 只剩"已取消" ----
    expect(msg.cancelled).toBe(true);
    expect(msg.cancelReason).toBe('USER_STOPPED');
    expect(msg.failed).toBeUndefined();                                        // clear 生效 ✓
    expect(msg.failureCode).toBeUndefined();
    expect(msg.failureText).toBeUndefined();

    console.log(
      `[压力①] N=1000 并发耗时 ${elapsed}ms | messages=${s.messages.length}` +
      ` | processing=${msg.processing.length} | 落盘 rename=${h.renames.length}`
    );
    expect(elapsed).toBeLessThan(10000);                                       // ★几秒内★
  }, 30000);

  // ============================================================
  // ② 边写边读
  // ============================================================
  it('② 边写边读：写入期间读者反复读 ⇒ 从不解析失败（原子 rename ✓）', async () => {
    await user('u1', '边写边读');
    const big = '中'.repeat(3000);

    const bad: string[] = [];
    let reads = 0;
    let done = false;

    // 读者：一直读，直到写者收工
    const reader = (async () => {
      while (!done) {
        try {
          const s = readNewest();
          if (!Array.isArray(s.messages)) bad.push('messages 不是数组');
          reads++;
        } catch (e: any) {
          bad.push(String((e && e.message) || e));
        }
        await new Promise((r) => setTimeout(r, 0));   // 让出：让写者有机会 rename ✓
      }
    })();

    // 写者：分 20 轮、每轮 10 条 ⇒ 中途会真的发生多次 rename ✓
    for (let round = 0; round < 20; round++) {
      await Promise.all(
        Array.from({ length: 10 }, (_, i) => proc('u1', `r${round}-${i}:${big}`))
      );
    }
    await sessionManager.flushSessionWrites();
    done = true;
    await reader;

    expect(bad).toEqual([]);                                   // ★从来没有半截★
    expect(reads).toBeGreaterThan(10);                         // 读者确实读了很多次
    expect(h.renames.length).toBeGreaterThan(5);               // ★确实边写边读★（不是空跑）
    const msg = readFileWith('u1').messages.find((m: any) => m.id === 'u1');
    expect(msg.processing.length).toBe(200);                   // 200 条一条不丢 ✓
    console.log(`[压力②] 边写边读：读者成功读 ${reads} 次，解析失败 ${bad.length} 次，落盘 rename=${h.renames.length}`);
  }, 30000);

  // ============================================================
  // ③ 合批
  // ============================================================
  it('③ 合批：300 条并发过程 ⇒ 落盘次数远小于 300', async () => {
    await user('u1', '合批');
    const inoBefore = fs.statSync(`${SESSIONS_DIR}/${sessionFiles()[0]}`).ino;

    h.renames.length = 0;                                      // 从这里开始数落盘次数
    const t0 = Date.now();
    await Promise.all(Array.from({ length: 300 }, (_, i) => proc('u1', `批量 ${i}`)));
    await sessionManager.flushSessionWrites();
    const elapsed = Date.now() - t0;

    const jsonRenames = h.renames.filter((p) => p.endsWith('.json')).length;
    const s = readFileWith('u1');
    const inoAfter = fs.statSync(`${SESSIONS_DIR}/${sessionFiles()[0]}`).ino;

    // 一条不丢（合批不能拿"丢数据"换性能 ✗）
    const msg = s.messages.find((m: any) => m.id === 'u1');
    expect(msg.processing.length).toBe(300);
    expect(msg.processing.map((p: any) => String(p.content)))
      .toEqual(Array.from({ length: 300 }, (_, i) => `批量 ${i}`));

    console.log(
      `[压力③] 300 条并发过程 ⇒ 落盘 ${jsonRenames} 次（耗时 ${elapsed}ms）` +
      ` | inode ${inoBefore} → ${inoAfter}`
    );
    expect(jsonRenames).toBeGreaterThan(0);                    // ★证明计数在工作★（不是空跑）
    expect(jsonRenames).toBeLessThan(30);                      // ★远小于 300★
    expect(inoAfter).not.toBe(inoBefore);                      // 文件确实被新 inode 原子替换过 ✓
  }, 30000);

  // ============================================================
  // ④ 顺序
  // ============================================================
  it('④ 顺序：过程一定排在"最终回复"那条消息之前（flushFirst）', async () => {
    await user('u1', '先过程后回复');

    // ★故意不先 await 过程★：过程、中途、最终回复在同一个 tick 里一起发起 ⇒
    //   appendMessage 的"预刷"必须先把过程刷下去 ✓
    const p1 = proc('u1', '过程 A');
    const p2 = proc('u1', '过程 B');
    const mid = part('mid1', '中途汇报');
    const fin = final('a1', '最终回复');
    await Promise.all([p1, p2, mid, fin]);

    const s = readFileWith('u1');
    const msg = s.messages.find((m: any) => m.id === 'u1');
    expect(msg.processing.map((p: any) => p.content)).toEqual(['过程 A', '过程 B']);  // 没丢、顺序对 ✓

    const order = s.messages.map((m: any) => m.id);
    expect(order.indexOf('u1')).toBeLessThan(order.indexOf('mid1'));
    expect(order.indexOf('mid1')).toBeLessThan(order.indexOf('a1'));                 // ★最终在最后★
    expect(order[order.length - 1]).toBe('a1');
  }, 30000);

  // ============================================================
  // ⑤ 大内容
  // ============================================================
  it('⑤ 大内容：2 万字用户消息 + 100 条 5000 字过程 ⇒ 不掉不坏', async () => {
    const HUGE = 20000;
    await user('u1', 'x'.repeat(HUGE));

    const BIG = 5000;
    const bigBody = '大'.repeat(BIG);
    await Promise.all(
      Array.from({ length: 100 }, (_, i) => proc('u1', `${i}|${bigBody}`))
    );
    await sessionManager.flushSessionWrites();

    const s = readFileWith('u1');
    const msg = s.messages.find((m: any) => m.id === 'u1');
    expect(msg.processing.length).toBe(100);
    // 逐条校验：每条长度都对（没被截断 / 没互相覆盖）
    for (let i = 0; i < 100; i++) {
      expect(String(msg.processing[i].content)).toBe(`${i}|${bigBody}`);
    }
    // 2 万字用户消息完好
    const userMsg = s.messages.find((m: any) => m.id === 'u1');
    expect(String(userMsg.content).length).toBe(HUGE);
    console.log(`[压力⑤] 大内容：用户消息 ${String(userMsg.content).length} 字，过程 ${msg.processing.length} 条 × ${BIG} 字，落盘 rename=${h.renames.length}`);
  }, 30000);
});
