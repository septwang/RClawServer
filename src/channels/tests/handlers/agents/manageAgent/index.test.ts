import { describe, it, expect, vi } from 'vitest';

// Mock 所有依赖项
vi.mock('../../../../logger.js', () => ({
  logger: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn()
  }
}));

// ★ 必须同时给具名导出和 default ★
//   源码里有 `import fs from 'fs'`（registerStep.ts），只给具名导出会报
//   "No "default" export is defined on the "fs" mock"。
vi.mock('fs', () => {
  const mocked = {
    existsSync: vi.fn().mockReturnValue(false),
    mkdirSync: vi.fn().mockReturnValue(true),
    readFileSync: vi.fn().mockReturnValue(''),
    writeFileSync: vi.fn(),
    readdirSync: vi.fn().mockReturnValue([]),
    unlinkSync: vi.fn(),
    renameSync: vi.fn(),
    rmdirSync: vi.fn(),
    cpSync: vi.fn(),
  };
  return { ...mocked, default: mocked };
});

vi.mock('better-sqlite3', () => ({
  __esModule: true,
  default: function(this: any) {
    return {
      prepare: vi.fn().mockReturnValue({
        get: vi.fn().mockReturnValue({ count: 0 }),
        run: vi.fn()
      }),
      close: vi.fn()
    };
  }
}));

vi.mock('../../../../group-folder.js', () => ({
  isValidGroupFolder: vi.fn().mockReturnValue(true)
}));

// ★ 桩掉【应用根】(src/index.ts) ★
//   原因：工具/模型/注册这些模块会 `import { queue } from '../../../../index.js'`，
//   而 src/index.ts → channels/index.ts → handlers/agents/index.ts → 又回头 import
//   这些模块，形成【循环】。从"本目录"这个角度进环时，handlers/agents/index.ts
//   里的 handler 还是 undefined → router.post(path, undefined) 直接抛
//   "argument handler must be a function"。
//   冒烟测试只关心"本模块能不能导入"，所以把应用根换成桩，切断这个环。
//   （应用自身不受影响：它是从 src/index.ts 进环的，ESM 会先初始化入口。）
vi.mock('../../../../../index.js', () => ({
  queue: {
    enqueue: vi.fn(),
    enqueueTask: vi.fn(),
    dequeue: vi.fn(),
    size: vi.fn().mockReturnValue(0),
    getStats: vi.fn().mockReturnValue({ size: 0, pending: 0 }),
    pause: vi.fn(),
    resume: vi.fn(),
  },
  registerGroup: vi.fn(),
}));

vi.mock('../../../shared/utils.js', () => ({
  getUserWizardData: vi.fn().mockReturnValue({
    agents: {
      'test-agent': {
        name: 'Test Agent',
        config: {
          model: {
            provider: 'openai',
            apiKey: 'test-api-key',
            model: 'gpt-3.5-turbo'
          }
        }
      }
    }
  }),
  saveUserWizardData: vi.fn()
}));

vi.mock('../../../shared/initVectorDb.js', () => ({
  initAgentVectorDb: vi.fn().mockResolvedValue(undefined),
  preloadAgentConfigs: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('../../../shared/init.js', () => ({
  getUserIdFromRequest: vi.fn().mockReturnValue('test-user')
}));

describe('导出契约', () => {
  // ★ 断言"导出的名字恰好是这些、而且都是函数" ★
  //   原来只断言 module 被定义 —— 于是 barrel 里改过名（registerAgent →
  //   registerAgentStep）也照样"通过"，测试等于没测。
  const EXPECTED = [
    'deleteAgent',
    'listAgents',
    'renameAgent',
    'setAgentAvatar',
    'restartAgent',
    'initStepGet',
    'initStepPost',
    'registerAgentStep',
    'internalNotifyRouter',
  ];

  it('导出名与设计一致', async () => {
    const mod: any = await import('../../../../handlers/agents/manageAgent/index.js');
    expect(Object.keys(mod).sort()).toEqual([...EXPECTED].sort());
  });

  it('每个导出都是函数', async () => {
    const mod: any = await import('../../../../handlers/agents/manageAgent/index.js');
    for (const name of EXPECTED) {
      expect(typeof mod[name]).toBe('function');
    }
  });
});
