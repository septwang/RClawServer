/**
 * ============================================================
 * index 主入口模块测试
 * ============================================================
 * 
 * 测试 Agent 主入口的各个组件：
 *   1. 配置初始化
 *   2. 输出标记
 *   3. 环境变量处理
 *   4. 进程间通信标记
 * ============================================================
 */

import { getConfig, updateConfig, resetConfigCache } from '../../dist/builtin/utils/config.js';
import {
  OUTPUT_START_MARKER,
  OUTPUT_END_MARKER,
  IPC_INPUT_CLOSE_SENTINEL,
  IPC_POLL_MS,
  DEFAULT_MAX_TURNS,
} from '../../dist/builtin/utils/constants.js';

describe('config system', () => {
  afterEach(() => { resetConfigCache(); });

  it('should start with default config', () => {
    const cfg = getConfig();
    expect(cfg.maxTurns).toBe(DEFAULT_MAX_TURNS);
    expect(cfg.isPro).toBe(false);
  });

  it('should clear cache on update', () => {
    updateConfig({ chatJid: 'first@g.us' });
    const cfg1 = getConfig();
    expect(cfg1.jid).toBe('first@g.us');
    updateConfig({ chatJid: 'second@g.us' });
    const cfg2 = getConfig();
    expect(cfg2.jid).toBe('second@g.us');
  });
});

describe('output markers', () => {
  it('should have start marker', () => {
    expect(OUTPUT_START_MARKER).toBe('---RCLAW_OUTPUT_START---');
  });
  it('should have end marker', () => {
    expect(OUTPUT_END_MARKER).toBe('---RCLAW_OUTPUT_END---');
  });
  it('should wrap output with markers', () => {
    const output = { status: 'success', result: 'Hello' };
    const wrapped = `${OUTPUT_START_MARKER}${JSON.stringify(output)}${OUTPUT_END_MARKER}`;
    expect(wrapped.startsWith(OUTPUT_START_MARKER)).toBe(true);
    expect(wrapped.endsWith(OUTPUT_END_MARKER)).toBe(true);
  });
});

describe('IPC signals', () => {
  it('should define close sentinel', () => {
    expect(IPC_INPUT_CLOSE_SENTINEL).toContain('_close');
  });
  it('should define poll interval', () => {
    expect(IPC_POLL_MS).toBe(500);
  });
});

describe('config proxy', () => {
  it('should access config values', () => {
    const cfg = getConfig();
    expect(cfg.maxTurns).toBeDefined();
  });
});

describe('environment variables', () => {
  it('should handle secrets via updateConfig', () => {
    updateConfig({
      secrets: { API_SECRET: 'my-api-secret', DB_PASSWORD: 'my-db-password' },
    });
    expect(process.env.API_SECRET).toBe('my-api-secret');
    expect(process.env.DB_PASSWORD).toBe('my-db-password');
    delete process.env.API_SECRET;
    delete process.env.DB_PASSWORD;
  });
});

describe('main agent', () => {
  it('should set main agent when configured', () => {
    updateConfig({ isMain: true });
    const cfg = getConfig();
    expect(cfg.isMain).toBe(true);
  });
});