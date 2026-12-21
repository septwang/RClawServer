import { describe, it, expect, vi } from 'vitest';

vi.mock('../../../logger.js', () => ({
  logger: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn()
  }
}));

// ★ 这里【不能】再 mock express ★
//   原来把 Router 换成 { post: vi.fn(), get: vi.fn() } 的空壳，
//   于是路由表根本不存在 → 想断言"接口面"就只能断言 module 被定义（等于没测）。
//   现在用真 Router：可以逐条核对挂载了哪些接口。

// ★ 桩掉【应用根】(src/index.ts) ★
//   本文件直接 import agents 路由表 → 它会 import manageAgent/tools/model 的 barrel
//   → 其中 registerStep 又 `import { registerGroup } from src/index.ts`
//   → src/index.ts → channels/index.ts → 又回头 import 本路由表，
//   形成【循环】：此刻 registerAgentStep 还是 undefined →
//   router.post('/register-step', undefined) 抛 "argument handler must be a function"。
//   这里把应用根换成桩，切断这个环（应用自身不受影响：它从 src/index.ts 进环）。
vi.mock('../../../../index.js', () => ({
  queue: {
    enqueue: vi.fn(), enqueueTask: vi.fn(), dequeue: vi.fn(),
    size: vi.fn().mockReturnValue(0),
    getStats: vi.fn().mockReturnValue({ size: 0, pending: 0 }),
    pause: vi.fn(), resume: vi.fn(),
  },
  registerGroup: vi.fn(),
}));

describe('agents 路由表（API 接口面）', () => {
  it('挂载的接口与设计一致（增删/改名/头像/工具/技能/模型/会话/媒体/文件）', async () => {
    const mod: any = await import('../../../handlers/agents/index.js');
    // ★ 默认导出的形状要兼容两种 ★
    //   Express 5 + ESM interop 下，default 有时是 router 本身、
    //   有时是 { default: router } —— 直接取 default.stack 会拿到 0 条路由（踩过）
    const router = mod.default?.stack ? mod.default : mod.default?.default;
    expect(router).toBeTruthy();
    expect(Array.isArray(router.stack)).toBe(true);

    // express Router 的每个路由层：route.path + route.methods
    const routes = (router.stack || [])
      .filter((l: any) => l.route)
      .map((l: any) => ({
        method: Object.keys(l.route.methods)[0],
        path: l.route.path,
      }));

    // ★ 期望的接口面（method → paths）★
    //   增删改任何一条都会在这里体现：少挂/多挂/改名都会失败
    const EXPECTED: Record<string, string[]> = {
      post: [
        '/register-step', '/delete', '/rename', '/avatar', '/restart', '/init-step',
        '/tools/add', '/tools/remove', '/skills/add', '/skills/remove',
        '/model/add', '/model/remove', '/model/set', '/files/write',
      ],
      get: [
        '/list', '/init-step', '/tools/list', '/skills/list',
        '/model/list', '/model/get', '/sessions', '/session/messages',
        '/session/status', '/session/trace', '/media', '/files', '/files/read',
      ],
    };
    const expected = Object.entries(EXPECTED).flatMap(([method, paths]) =>
      paths.map((path) => ({ method, path })),
    );

    // 一条不多、一条不少（少了接口会立刻暴露）
    expect(routes.length).toBe(expected.length);
    for (const r of expected) {
      expect(routes).toContainEqual(r);
    }
  });

  it('每个接口的处理函数都是函数（不是 undefined）', async () => {
    const mod: any = await import('../../../handlers/agents/index.js');
    const router2 = mod.default?.stack ? mod.default : mod.default?.default;
    const handlers = (router2.stack || [])
      .filter((l: any) => l.route)
      .flatMap((l: any) => l.route.stack.map((h: any) => h.handle));
    expect(handlers.length).toBeGreaterThan(0);
    for (const h of handlers) expect(typeof h).toBe('function');
  });
});
