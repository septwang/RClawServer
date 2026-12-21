import { describe, it, expect, vi } from 'vitest';
import crypto from 'crypto';

// 测试加密中间件的内部函数（如果可以导出的话）
// 这里我们测试加密算法的基本功能

describe('Crypto Middleware', () => {
  it('should generate random bytes', () => {
    const random = crypto.randomBytes(32);
    expect(random.length).toBe(32);
  });

  it('should generate valid RSA key pair', () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    
    expect(privateKey).toContain('-----BEGIN PRIVATE KEY-----');
    expect(publicKey).toContain('-----BEGIN PUBLIC KEY-----');
  });

  it('should encrypt and decrypt with AES', () => {
    const key = crypto.randomBytes(32);
    const nonce = crypto.randomBytes(12);
    const plaintext = 'Hello, World!';
    
    const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, nonce);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    
    expect(decrypted.toString('utf8')).toBe(plaintext);
  });

  it('should sign and verify with RSA', () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    
    const data = 'test data to sign';
    
    const sign = crypto.createSign('sha256');
    sign.update(data);
    sign.end();
    const signature = sign.sign(
      {
        key: privateKey,
        padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
        saltLength: crypto.constants.RSA_PSS_SALTLEN_AUTO
      },
      'base64'
    );
    
    const verify = crypto.createVerify('sha256');
    verify.update(data);
    verify.end();
    const isValid = verify.verify(
      {
        key: publicKey,
        padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
        saltLength: crypto.constants.RSA_PSS_SALTLEN_AUTO
      },
      Buffer.from(signature, 'base64')
    );
    
    expect(isValid).toBe(true);
  });
});
