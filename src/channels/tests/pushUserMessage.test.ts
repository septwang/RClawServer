import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * ============================================================
 * pushUserMessage.test.ts - 服务端注入消息的实时推送，两个字段必须带对
 * ============================================================
 *
 * 背景（用户 2026-10-14 定）：task 提醒 / 内部 agent 消息 / 改名通知
 *   以前只有 agent 能看到，前端要等下次进聊天页拉历史才出现 ✗ ⇒ 现在要实时推 ✓
 *
 * 钉住两件事（任一错都会在客户端表现为"画错边 / 重复一条"）：
 *   ① role:'user'  —— 这三类在会话文件里都是 role=user（画右侧）；
 *                     ws 的 'message' 推送默认被当成 agent 说的（画左侧）✗
 *   ② id           —— ★与"容器写会话文件时用的 id"一致★
 *                     ⇒ 客户端先看到实时这条，之后拉历史那条按 id 去重 ✓ 不会两条 ✓
 *   ③ 推不出去（抛错）⇒ 只记 warn、返回 false，绝不把异常抛给主流程 ✓
 * ============================================================
 */

vi.mock('../../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock('../../db.js', () => ({
  getRegisteredGroup: vi.fn().mockReturnValue({ folder: 'folder-from-db' }),
}));

// ★ websocketHandler 是【动态引入】的（避免把重依赖拉进模块加载期）⇒ 桩照样生效 ✓
const send = vi.hoisted(() => ({ fn: vi.fn().mockResolvedValue(true) }));
vi.mock('../handlers/websocketHandler.js', () => ({ sendToAgent: send.fn }));

const { pushUserMessage } = await import('../internalUtils/pushUserMessage.js');

describe('pushUserMessage：服务端注入消息的实时推送', () => {
  beforeEach(() => {
    send.fn.mockClear();
    send.fn.mockResolvedValue(true);
  });

  it('★必须带 role=user 和同一个 id★（客户端据此画右侧 + 按 id 去重）', async () => {
    const ok = await pushUserMessage({
      chatJid: 'aga@g.us',
      id: 'inj-123',
      items: [{ content: '[TASK REMINDER]: 该喝水了' }],
      timestamp: 1791900000000,
    });
    expect(ok).toBe(true);
    expect(send.fn).toHaveBeenCalledTimes(1);

    const arg = send.fn.mock.calls[0][0];
    expect(arg.type).toBe('message');
    expect(arg.role).toBe('user');                 // ★① 画右侧★
    expect(arg.id).toBe('inj-123');                // ★② 与容器写会话的 id 一致★
    expect(arg.to).toBe('aga@g.us');
    expect(arg.timestamp).toBe(1791900000000);
    expect(arg.items[0].content).toContain('[TASK REMINDER]');
    expect(arg.groupFolder).toBe('folder-from-db'); // 没给就按 chatJid 查 ✓
  });

  it('显式给了 groupFolder 就不再查库', async () => {
    const { getRegisteredGroup } = await import('../../db.js');
    vi.mocked(getRegisteredGroup).mockClear();
    await pushUserMessage({
      chatJid: 'aga@g.us',
      id: 't-1',
      items: [{ content: 'hi' }],
      groupFolder: 'given-folder',
    });
    expect(send.fn.mock.calls[0][0].groupFolder).toBe('given-folder');
    expect(getRegisteredGroup).not.toHaveBeenCalled();
  });

  it('★推不出去也不抛★（返回 false，只记 warn ⇒ 不影响改名/任务/投递主流程）', async () => {
    send.fn.mockRejectedValueOnce(new Error('user offline'));
    await expect(
      pushUserMessage({ chatJid: 'aga@g.us', id: 'x', items: [{ content: 'y' }] }),
    ).resolves.toBe(false);
  });

  it('缺 id / 缺 items ⇒ 根本不推（不乱发没有身份的推送）', async () => {
    expect(await pushUserMessage({ chatJid: 'aga@g.us', id: '', items: [{ content: 'y' }] })).toBe(false);
    expect(await pushUserMessage({ chatJid: 'aga@g.us', id: 'z', items: [] })).toBe(false);
    expect(await pushUserMessage({ chatJid: '', id: 'z', items: [{ content: 'y' }] })).toBe(false);
    expect(send.fn).not.toHaveBeenCalled();
  });
});
