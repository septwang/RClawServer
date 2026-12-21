import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';

const testConfigPath = path.join(process.cwd(), 'config.test.json');
const originalConfigPath = path.join(process.cwd(), 'config.json');

vi.mock('../../internalUtils/config.js', async () => {
  const actual = await vi.importActual('../../internalUtils/config.js');
  return {
    ...actual,
    CONFIG_PATH: testConfigPath
  };
});

// ★ 用 vi.hoisted 声明 ★
//   vi.mock 的工厂会被提升到文件顶部执行；工厂里引用普通顶层 const 会报
//   "There was an error when mocking a module ... no top level variables inside"。
//   vi.hoisted 里的东西会跟着一起提升，才能安全地被工厂引用。
const { mockFsData, mockExistsSync, mockReadFileSync, mockWriteFileSync, mockUnlinkSync, mockMkdirSync } =
  vi.hoisted(() => {
    const data = new Map<string, string>();
    return {
      mockFsData: data,
      mockExistsSync: vi.fn((p: string) => data.has(p)),
      mockReadFileSync: vi.fn((p: string) => data.get(p) || ''),
      mockWriteFileSync: vi.fn((p: string, d: string) => { data.set(p, d); }),
      mockUnlinkSync: vi.fn((p: string) => data.delete(p)),
      mockMkdirSync: vi.fn(() => true),
    };
  });

vi.mock('fs', async (importOriginal) => {
  const actual: any = await importOriginal();
  // ★ 具名导出与 default 指向同一套，且都带上真实方法 ★
  //   源码里既有 `import fs from 'fs'`（用 default）也有 `import { existsSync }`；
  //   logger 之类还会用到 createWriteStream —— 只给几个 mock 会报
  //   "default.mkdirSync is not a function" / "default.createWriteStream is not a function"。
  const mocked: any = {
    ...actual,
    existsSync: mockExistsSync,
    mkdirSync: mockMkdirSync,
    readFileSync: mockReadFileSync,
    writeFileSync: mockWriteFileSync,
    unlinkSync: mockUnlinkSync,
  };
  return { ...mocked, default: mocked };
});

const {
  loadTunnelConfig,
  saveTunnelConfig,
  getDeviceId
} = await import('../../internalUtils/config.js');

describe('Tunnel Config', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFsData.clear();
  });

  it('should load default config when no config exists', () => {
    const config = loadTunnelConfig();
    expect(config.lanEnabled).toBe(true);
    expect(config.cloudEnabled).toBe(false);
    expect(config.apiKey).toBeNull();
    expect(config.deviceId).toBeNull();
  });

  it('should save and load config correctly', () => {
    const testConfig = {
      lanEnabled: false,
      cloudEnabled: true,
      apiKey: 'test-api-key',
      deviceId: 'test-device-id'
    };

    saveTunnelConfig(testConfig);
    const loaded = loadTunnelConfig();

    expect(loaded).toEqual(testConfig);
  });

  it('should generate device id if not exists', () => {
    const deviceId = getDeviceId();
    expect(deviceId).toMatch(/^device_\d+_\w+$/);

    const deviceId2 = getDeviceId();
    expect(deviceId2).toBe(deviceId);
  });
});