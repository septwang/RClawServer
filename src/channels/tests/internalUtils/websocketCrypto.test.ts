import { describe, it, expect, vi, beforeEach } from 'vitest';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import jwt from 'jsonwebtoken';

vi.mock('../../../logger.js', () => ({
  logger: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn()
  }
}));

vi.mock('../../internalUtils/deviceKeys.js', () => ({
  getServerPrivateKey: vi.fn(),
  getDevicePublicKeyPem: vi.fn()
}));

const {
  decryptAuthMessage,
  decryptMessage,
  encryptMessage,
  getSession,
  setSessionWs,
  setSessionUserId,
  isReady,
  removeSession,
  getAllDeviceIds,
  getActiveSessionCount
} = await import('../../internalUtils/websocketCrypto.js');

const { getServerPrivateKey, getDevicePublicKeyPem } = await import('../../internalUtils/deviceKeys.js');

describe('websocketCrypto', () => {
  const testDeviceId = 'test-device-001';
  const testUserId = 'test-user-001';
  const testAesKey = crypto.randomBytes(32);
  const testServerPrivateKey = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  }).privateKey;
  const testDeviceKeyPair = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });
  const testJwtSecret = 'test-jwt-secret-12345';
  // ★ 让代码用的密钥跟本测试签 token 的密钥一致 ★
  //   代码里【环境变量优先于 .env 文件】（生产/测试都如此），
  //   只 mock fs.readFileSync 已经不够：环境变量没设时才会读文件。
  process.env.JWT_SECRET = testJwtSecret;

  beforeEach(() => {
    vi.clearAllMocks();
    removeSession(testDeviceId);
    
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    vi.spyOn(fs, 'readFileSync').mockReturnValue(`JWT_SECRET=${testJwtSecret}`);
    (getServerPrivateKey as any).mockReturnValue(testServerPrivateKey);
    (getDevicePublicKeyPem as any).mockReturnValue(testDeviceKeyPair.publicKey);
  });

  function rsaEncrypt(publicKey: string, data: Buffer): string {
    const encrypted = crypto.publicEncrypt(
      { key: publicKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
      data
    );
    return encrypted.toString('base64');
  }

  function aesEncryptForTest(aesKey: Buffer, plaintext: string): string {
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, nonce);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return Buffer.concat([nonce, encrypted, authTag]).toString('base64');
  }

  function signData(privateKey: string, data: string): string {
    const sign = crypto.createSign('sha256');
    sign.update(data);
    sign.end();
    return sign.sign(
      { key: privateKey, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_AUTO },
      'base64'
    );
  }

  describe('decryptAuthMessage', () => {
    it('应该成功解密有效的认证消息', async () => {
      const token = jwt.sign({ id: testUserId }, testJwtSecret, { expiresIn: '1h' });
      const authData = { type: 'auth', token };
      const encryptedData = aesEncryptForTest(testAesKey, JSON.stringify(authData));
      const encryptedKey = rsaEncrypt(testServerPrivateKey, Buffer.from(testAesKey.toString('base64')));
      const signature = signData(testDeviceKeyPair.privateKey, encryptedKey + encryptedData);

      const result = decryptAuthMessage(testDeviceId, encryptedKey, encryptedData, signature);
      expect(result.success).toBe(true);
      expect(result.userId).toBe(testUserId);
    });

    it('应该拒绝未注册的设备', async () => {
      (getDevicePublicKeyPem as any).mockReturnValue(null);
      const result = decryptAuthMessage(testDeviceId, 'test', 'test', 'test');
      expect(result.success).toBe(false);
      expect(result.error).toBe('Device not registered');
    });

    it('应该拒绝无效的签名', async () => {
      const result = decryptAuthMessage(testDeviceId, 'test', 'test', 'invalid-signature');
      expect(result.success).toBe(false);
      expect(result.error).toBe('Invalid signature');
    });

    it('应该拒绝无效长度的AES密钥', async () => {
      // 直接测试decryptAuthMessage函数的逻辑，避免调用aesEncryptForTest
      const invalidAesKey = crypto.randomBytes(16);
      const encryptedKey = rsaEncrypt(testServerPrivateKey, Buffer.from(invalidAesKey.toString('base64')));
      // 使用有效的AES密钥生成加密数据
      const validAesKey = crypto.randomBytes(32);
      const encryptedData = aesEncryptForTest(validAesKey, '{}');
      const signature = signData(testDeviceKeyPair.privateKey, encryptedKey + encryptedData);
      const result = decryptAuthMessage(testDeviceId, encryptedKey, encryptedData, signature);
      expect(result.success).toBe(false);
      expect(result.error).toBe('Invalid AES key length');
    });

    it('应该拒绝无效的认证数据格式', async () => {
      const encryptedData = aesEncryptForTest(testAesKey, JSON.stringify({ type: 'invalid' }));
      const encryptedKey = rsaEncrypt(testServerPrivateKey, Buffer.from(testAesKey.toString('base64')));
      const signature = signData(testDeviceKeyPair.privateKey, encryptedKey + encryptedData);
      const result = decryptAuthMessage(testDeviceId, encryptedKey, encryptedData, signature);
      expect(result.success).toBe(false);
      expect(result.error).toBe('Invalid auth data');
    });

    it('应该拒绝过期的token', async () => {
      const expiredToken = jwt.sign({ id: testUserId }, testJwtSecret, { expiresIn: '-1h' });
      const authData = { type: 'auth', token: expiredToken };
      const encryptedData = aesEncryptForTest(testAesKey, JSON.stringify(authData));
      const encryptedKey = rsaEncrypt(testServerPrivateKey, Buffer.from(testAesKey.toString('base64')));
      const signature = signData(testDeviceKeyPair.privateKey, encryptedKey + encryptedData);
      const result = decryptAuthMessage(testDeviceId, encryptedKey, encryptedData, signature);
      expect(result.success).toBe(false);
      expect(result.error).toBe('Token expired');
    });

    it('应该拒绝无效的token', async () => {
      const authData = { type: 'auth', token: 'invalid-token' };
      const encryptedData = aesEncryptForTest(testAesKey, JSON.stringify(authData));
      const encryptedKey = rsaEncrypt(testServerPrivateKey, Buffer.from(testAesKey.toString('base64')));
      const signature = signData(testDeviceKeyPair.privateKey, encryptedKey + encryptedData);
      const result = decryptAuthMessage(testDeviceId, encryptedKey, encryptedData, signature);
      expect(result.success).toBe(false);
      expect(result.error).toBe('Invalid token');
    });
  });

  describe('会话管理', () => {
    beforeEach(async () => {
      const token = jwt.sign({ id: testUserId }, testJwtSecret, { expiresIn: '1h' });
      const authData = { type: 'auth', token };
      const encryptedData = aesEncryptForTest(testAesKey, JSON.stringify(authData));
      const encryptedKey = rsaEncrypt(testServerPrivateKey, Buffer.from(testAesKey.toString('base64')));
      const signature = signData(testDeviceKeyPair.privateKey, encryptedKey + encryptedData);
      decryptAuthMessage(testDeviceId, encryptedKey, encryptedData, signature);
    });

    it('应该能够获取会话', () => {
      const session = getSession(testDeviceId);
      expect(session).toBeDefined();
      expect(session?.deviceId).toBe(testDeviceId);
    });

    it('应该检查会话是否就绪', () => {
      expect(isReady(testDeviceId)).toBe(true);
      expect(isReady('non-existent')).toBe(false);
    });

    it('应该能够设置和获取会话的WebSocket', () => {
      const testWs = { send: vi.fn() };
      setSessionWs(testDeviceId, testWs);
      const session = getSession(testDeviceId);
      expect(session?.ws).toBe(testWs);
    });

    it('应该能够设置和获取会话的用户ID', () => {
      const newUserId = 'new-user-002';
      setSessionUserId(testDeviceId, newUserId);
      const session = getSession(testDeviceId);
      expect(session?.userId).toBe(newUserId);
    });

    it('应该能够加密和解密消息', () => {
      const testMessage = 'Hello, WebSocket!';
      const encrypted = encryptMessage(testDeviceId, testMessage);
      expect(encrypted).not.toBeNull();
      
      const decrypted = decryptMessage(testDeviceId, encrypted!);
      expect(decrypted).toBe(testMessage);
    });

    it('应该返回null当加密非存在会话的消息', () => {
      const encrypted = encryptMessage('non-existent', 'test');
      expect(encrypted).toBeNull();
    });

    it('应该返回null当解密非存在会话的消息', () => {
      const decrypted = decryptMessage('non-existent', 'test');
      expect(decrypted).toBeNull();
    });

    it('应该能够移除会话', () => {
      removeSession(testDeviceId);
      expect(isReady(testDeviceId)).toBe(false);
      expect(getSession(testDeviceId)).toBeUndefined();
    });

    it('应该获取所有设备ID', () => {
      const deviceIds = getAllDeviceIds();
      expect(deviceIds).toContain(testDeviceId);
    });

    it('应该获取活跃会话数量', () => {
      expect(getActiveSessionCount()).toBe(1);
    });
  });
});
