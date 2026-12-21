import { describe, it, expect, beforeEach, vi } from 'vitest';
import path from 'path';

const mockFsData = new Map<string, string>();
const mockExistsSync = vi.fn((filePath: string) => {
  return mockFsData.has(filePath as string);
});
const mockMkdirSync = vi.fn(() => true);
const mockReadFileSync = vi.fn((filePath: string) => {
  const data = mockFsData.get(filePath as string);
  if (data !== undefined) return data;
  if ((filePath as string).includes('server_private')) {
    return '-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDHh8gv\n-----END PRIVATE KEY-----\n';
  }
  if ((filePath as string).includes('server_public')) {
    return '-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAx4fIL\n-----END PUBLIC KEY-----\n';
  }
  if ((filePath as string).includes('devices.json')) {
    return '[]';
  }
  return '';
});
const mockWriteFileSync = vi.fn((filePath: string, data: string) => {
  mockFsData.set(filePath as string, data);
});

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal() as any;   // importOriginal 返回 unknown ⇒ 要展开必须先断言
  return {
    ...actual,
    default: {
      // ★ 带上真实方法 ★：logger 会 fs.createWriteStream(...)，
      //   只给这几个 mock 会报 "default.createWriteStream is not a function"
      ...actual,
      existsSync: mockExistsSync,
      mkdirSync: mockMkdirSync,
      readFileSync: mockReadFileSync,
      writeFileSync: mockWriteFileSync,
      readdirSync: vi.fn().mockReturnValue([]),
      unlinkSync: vi.fn(),
      renameSync: vi.fn(),
      rmdirSync: vi.fn()
    },
    existsSync: mockExistsSync,
    mkdirSync: mockMkdirSync,
    readFileSync: mockReadFileSync,
    writeFileSync: mockWriteFileSync,
    readdirSync: vi.fn().mockReturnValue([]),
    unlinkSync: vi.fn(),
    renameSync: vi.fn(),
    rmdirSync: vi.fn()
  };
});

const {
  initServerKeys,
  getServerPublicKey,
  getServerPrivateKey,
  registerDevice,
  getDevicePublicKey,
  getDevicePublicKeyPem,
  updateDeviceLastSeen
} = await import('../../internalUtils/deviceKeys.js');

describe('Device Keys', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFsData.clear();
    mockExistsSync.mockReturnValue(false);
  });

  it('should initialize server keys', () => {
    initServerKeys();
    expect(mockMkdirSync).toHaveBeenCalled();
    expect(mockWriteFileSync).toHaveBeenCalled();
  });

  it('should get server public key as base64', () => {
    initServerKeys();
    const publicKey = getServerPublicKey();
    expect(publicKey).toBeTruthy();
  });

  it('should get server private key as pem', () => {
    initServerKeys();
    const privateKey = getServerPrivateKey();
    expect(privateKey).toBeTruthy();
  });

  it('should register new device', () => {
    const deviceId = 'test-device-123';
    const publicKey = 'test-public-key-base64';

    mockExistsSync.mockImplementation((path: string) => {
      return path.includes('devices.json');
    });

    registerDevice(deviceId, publicKey);

    const retrieved = getDevicePublicKey(deviceId);
    expect(retrieved).toBe(publicKey);
  });

  it('should get device public key as pem', () => {
    const deviceId = 'test-device-456';
    const publicKey = 'test-public-key-base64';

    mockExistsSync.mockImplementation((path: string) => {
      return path.includes('devices.json');
    });

    registerDevice(deviceId, publicKey);

    const pem = getDevicePublicKeyPem(deviceId);
    expect(pem).toBeTruthy();
  });

  it('should return null for non-existent device', () => {
    const publicKey = getDevicePublicKey('non-existent-device');
    expect(publicKey).toBeNull();
  });
});