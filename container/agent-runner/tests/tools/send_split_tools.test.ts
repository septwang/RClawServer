/**
 * ============================================================
 * 拆分后的三个工具测试：send_media / send_progress / send_final_reply
 * ============================================================
 *
 * 背景（为什么拆）：
 *   原来只有一个 send_message，模型要自己判断"这条算不算最终回复"，
 *   实测会发两遍同一个文件、还会问"我到底该不该收尾" ⇒ 拆成三个工具，
 *   ★意图写在工具名里★，模型不用再传任何"是不是最终"的标志 ✓
 *
 * 覆盖：
 *   send_media       1. 只收媒体/卡片类型（message 要被拒）✓
 *                    2. 文件必须在 media/ 里（不存在 ⇒ File not found，不写 IPC）✓
 *                    3. video / voice 也检查（新加的）✓
 *                    4. 存在则发送成功 ⇒ IPC 落盘 type = msgType、带 messageid ✓
 *                    5. link 卡片不需要文件 ✓
 *                    6. 元数据：msgType + items 都必填 ✓
 *   send_progress    1. 纯文字 ⇒ IPC type = ★report★（模型不用传 msgType）✓
 *                    2. 元数据：只有 items ✓
 *   send_final_reply 1. 纯文字 ⇒ IPC type = message ✓
 *                    2. 元数据：只有 items ✓
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { execute as sendMedia, metadata as mediaMeta } from '../../dist/builtin/tools/send_media/index.js';
import { execute as sendProgress, metadata as progressMeta } from '../../dist/builtin/tools/send_progress/index.js';
import { execute as sendFinal, metadata as finalMeta } from '../../dist/builtin/tools/send_final_reply/index.js';
import { IPC_DIR, WORKSPACE } from '../helpers/setup';

const MESSAGES_DIR = path.join(IPC_DIR, 'messages');
const MEDIA_DIR = path.join(WORKSPACE, 'media');

/** 调工具前后对比 IPC 目录，取这次新写出来的那个文件 ✓（避免受别的用例影响） */
async function runAndReadIpc(fn: () => Promise<any>): Promise<{ result: any; ipc: any | null }> {
  const before = new Set(fs.existsSync(MESSAGES_DIR) ? fs.readdirSync(MESSAGES_DIR) : []);
  const result: any = await fn();
  const after = fs.existsSync(MESSAGES_DIR) ? fs.readdirSync(MESSAGES_DIR) : [];
  const fresh = after.filter((f) => !before.has(f) && f.endsWith('.json'));
  const ipc = fresh.length
    ? JSON.parse(fs.readFileSync(path.join(MESSAGES_DIR, fresh[fresh.length - 1]), 'utf-8'))
    : null;
  return { result, ipc };
}

beforeEach(() => {
  process.env.JID = 'test-agent@g.us';
  process.env.GROUP_FOLDER = 'test-group';
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
});

afterAll(() => {
  delete process.env.JID;
  delete process.env.GROUP_FOLDER;
});

// ============================================================
// send_media —— 媒体 + 卡片
// ============================================================

describe('send_media', () => {
  it('元数据：msgType 与 items 都必填', () => {
    expect(mediaMeta.parameters.map((p: any) => p.name)).toEqual(['msgType', 'items']);
    expect(mediaMeta.parameters.every((p: any) => p.required === true)).toBe(true);
  });

  it('拒绝纯文字类型 message（文字走 send_progress / send_final_reply）', async () => {
    const { result } = await runAndReadIpc(() =>
      sendMedia({ msgType: 'message', items: [{ content: 'hi' }] } as any)
    );
    expect(result.error).toContain('Invalid msgType');
  });

  it('拒绝空 items', async () => {
    const { result } = await runAndReadIpc(() => sendMedia({ msgType: 'file', items: [] } as any));
    expect(result.error).toContain('items');
  });

  it('file 不在 media/ ⇒ File not found，且★不写 IPC★', async () => {
    const { result, ipc } = await runAndReadIpc(() =>
      sendMedia({ msgType: 'file', items: [{ content: '不存在的文件.docx' }] } as any)
    );
    expect(result.error).toContain('File not found');
    expect(ipc).toBeNull();
  });

  it('video / voice 同样要在 media/ 里（新加的检查）', async () => {
    for (const msgType of ['video', 'voice']) {
      const { result, ipc } = await runAndReadIpc(() =>
        sendMedia({ msgType, items: [{ content: 'no-such-file.mp4' }] } as any)
      );
      expect(result.error).toContain('File not found');
      expect(ipc).toBeNull();
    }
  });

  it('file 存在于 media/ ⇒ 发送成功：IPC type=file、带 messageid、items 原样', async () => {
    fs.writeFileSync(path.join(MEDIA_DIR, 'report.pdf'), 'dummy');
    const { result, ipc } = await runAndReadIpc(() =>
      sendMedia({ msgType: 'file', items: [{ content: 'report.pdf', caption: '月报' }] } as any)
    );
    expect(result.success).toBe(true);
    expect(result.messageid).toBeTruthy();
    expect(ipc.type).toBe('file');
    expect(ipc.id).toBe(result.messageid);
    expect(ipc.items[0].content).toBe('report.pdf');
    expect(ipc.items[0].caption).toBe('月报');
    expect(ipc.to).toBe('test-agent@g.us');
  });

  it('link 卡片不需要文件 ⇒ 直接成功', async () => {
    const { result, ipc } = await runAndReadIpc(() =>
      sendMedia({ msgType: 'link', items: [{ content: 'https://example.com', caption: '标题' }] } as any)
    );
    expect(result.success).toBe(true);
    expect(ipc.type).toBe('link');
  });
});

// ============================================================
// send_progress —— 中途汇报（type = report）
// ============================================================

describe('send_progress', () => {
  it('元数据：只有 items（模型不用传 msgType）', () => {
    expect(progressMeta.parameters.map((p: any) => p.name)).toEqual(['items']);
  });

  it('纯文字 ⇒ 发送成功，IPC 的 type ★是 report★', async () => {
    const { result, ipc } = await runAndReadIpc(() =>
      sendProgress({ items: [{ content: '已经找到 3 个文件，开始处理…' }] } as any)
    );
    expect(result.success).toBe(true);
    expect(ipc.type).toBe('report');
    expect(ipc.items[0].content).toContain('已经找到');
  });

  it('拒绝空 items', async () => {
    const { result } = await runAndReadIpc(() => sendProgress({ items: [] } as any));
    expect(result.error).toContain('items');
  });
});

// ============================================================
// send_final_reply —— 最终回复（type = message）
// ============================================================

describe('send_final_reply', () => {
  it('元数据：只有 items', () => {
    expect(finalMeta.parameters.map((p: any) => p.name)).toEqual(['items']);
  });

  it('纯文字 ⇒ 发送成功，IPC 的 type 是 message', async () => {
    const { result, ipc } = await runAndReadIpc(() =>
      sendFinal({ items: [{ content: '都做好了 ✅' }] } as any)
    );
    expect(result.success).toBe(true);
    expect(ipc.type).toBe('message');
    expect(ipc.items[0].content).toContain('都做好了');
  });

  it('拒绝空 items', async () => {
    const { result } = await runAndReadIpc(() => sendFinal({ items: [] } as any));
    expect(result.error).toContain('items');
  });
});
