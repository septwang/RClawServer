/**
 * ============================================================
 * config 配置管理模块测试
 * ============================================================
 * 
 * 测试配置的加载、更新和缓存机制。
 * 
 * 配置优先级：
 *   1. updateConfig() 运行时更新（最高）
 *   2. /workspace/group/.env 文件
 *   3. 硬编码默认值（最低）
 * ============================================================
 */

import { getConfig, updateConfig, resetConfigCache, config } from '../../dist/builtin/utils/config.js';

// ============================================================
// getConfig - 获取当前配置
// ============================================================

describe('getConfig', () => {
  afterEach(() => {
    resetConfigCache();
    // 清理环境变量
    delete process.env.JID;
    delete process.env.GROUP_FOLDER;
    delete process.env.SESSION_ID;
    delete process.env.IS_MAIN;
  });

  it('should return default config values', () => {
    const cfg = getConfig();

    // ⚠️ 默认值已变（dist/builtin/utils/constants.js:60-61 + config.js:3-19）：
    //    maxTurns 100（不是 10）、sessionMaxSize 150*1024（不是 1MB）、
    //    而且没有 vectorDbType 这个键，只有 vectorDbPath。
    expect(cfg.maxTurns).toBe(100);
    expect(cfg.sessionMaxSize).toBe(150 * 1024);
    expect(cfg.recallMinSimilarity).toBe(0.7);
    expect(cfg.vectorDbPath).toContain('memory.lance');
    expect(cfg.modelTemperature).toBe(0.7);
    expect(cfg.modelMaxTokens).toBe(4000);
    expect(cfg.isPro).toBe(false);
  });

  it('should reflect environment variables after updateConfig', () => {
    updateConfig({
      chatJid: 'agent-001@g.us',
      groupFolder: 'my-agent',
      sessionId: 'session-abc',
      isMain: true,
    });

    const cfg = getConfig();

    expect(cfg.jid).toBe('agent-001@g.us');
    expect(cfg.groupFolder).toBe('my-agent');
    expect(cfg.sessionId).toBe('session-abc');
    expect(cfg.isMain).toBe(true);
  });

  it('should cache config between calls', () => {
    const cfg1 = getConfig();
    const cfg2 = getConfig();

    // 值相同
    expect(cfg1.maxTurns).toBe(cfg2.maxTurns);
  });

  it('should refresh after resetConfigCache', () => {
    updateConfig({ chatJid: 'first@g.us' });
    const cfg1 = getConfig();
    expect(cfg1.jid).toBe('first@g.us');

    resetConfigCache();

    updateConfig({ chatJid: 'second@g.us' });
    const cfg2 = getConfig();
    expect(cfg2.jid).toBe('second@g.us');
  });
});

// ============================================================
// updateConfig - 运行时更新配置
// ============================================================

describe('updateConfig', () => {
  afterEach(() => {
    resetConfigCache();
  });

  it('should set process.env values', () => {
    updateConfig({ chatJid: 'jid-1', groupFolder: 'folder-1' });

    expect(process.env.JID).toBe('jid-1');
    expect(process.env.GROUP_FOLDER).toBe('folder-1');
  });

  it('should handle secrets', () => {
    updateConfig({
      secrets: { API_KEY: 'secret-123', DB_PASS: 'pass-456' },
    });

    expect(process.env.API_KEY).toBe('secret-123');
    expect(process.env.DB_PASS).toBe('pass-456');
  });

  it('should handle empty input without error', () => {
    const before = getConfig();
    updateConfig({});
    const after = getConfig();

    // 应该保持之前的值
    expect(after.maxTurns).toBe(before.maxTurns);
  });
});

// ============================================================
// config proxy - 代理对象
// ============================================================

describe('config proxy', () => {
  it('should access config values via proxy', () => {
    expect((config as any).maxTurns).toBe(100);
    expect((config as any).vectorDbPath).toContain('memory.lance');
  });

  it('should reflect updated values', () => {
    updateConfig({ sessionId: 'proxy-test' });
    expect((config as any).sessionId).toBe('proxy-test');
  });
});