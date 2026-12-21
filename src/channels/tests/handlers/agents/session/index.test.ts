import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../../logger.js', () => ({
  logger: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn()
  }
}));

describe('导出契约', () => {
  // ★ 断言"导出的名字恰好是这些、而且都是函数" ★
  //   原来只断言 module 被定义 —— 于是 barrel 里改过名（registerAgent →
  //   registerAgentStep）也照样"通过"，测试等于没测。
  const EXPECTED = [
    'listSessions',
    'getSessionMessages',
    'getSessionStatus',
    'getSessionTrace',
  ];

  it('导出名与设计一致', async () => {
    const mod: any = await import('../../../../handlers/agents/session/index.js');
    expect(Object.keys(mod).sort()).toEqual([...EXPECTED].sort());
  });

  it('每个导出都是函数', async () => {
    const mod: any = await import('../../../../handlers/agents/session/index.js');
    for (const name of EXPECTED) {
      expect(typeof mod[name]).toBe('function');
    }
  });
});
