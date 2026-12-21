// ============================================================================
// websocketCrypto.ts - WebSocket 加解密模块
// ============================================================================
// 职责：
//   1. 管理每个 WebSocket 连接的 AES 密钥（会话密钥）
//   2. 解密混合加密的认证消息（RSA + AES）
//   3. 提供 AES-GCM 加密/解密工具函数
//   4. 管理所有活跃会话的生命周期
// ============================================================================

import crypto from 'crypto';
import { ENV_PATH, jwtSecretFromEnv } from '../../config.js';
import fs from 'fs';
import path from 'path';
import { getServerPrivateKey, getDevicePublicKeyPem } from './deviceKeys.js';
import { logger } from '../../logger.js';
import jwt from 'jsonwebtoken';

interface Session {
    ws: any;
    deviceId: string;
    userId: string;
    aesKey: Buffer;
}

const sessions = new Map<string, Session>();
let cachedJwtSecret: string | null = null;

function getJwtSecret(): string {
  // ★ 环境变量优先（设了就完全不看 .env）—— 测试固定注入，避免并行测试互扰 ★
  const fromEnv = jwtSecretFromEnv();
  if (fromEnv) return fromEnv;

    if (cachedJwtSecret) return cachedJwtSecret;
    const envPath = ENV_PATH;
    if (fs.existsSync(envPath)) {
        const content = fs.readFileSync(envPath, 'utf8');
        const match = content.match(/JWT_SECRET=(.+)$/m);
        if (match) {
            cachedJwtSecret = match[1].trim();
            return cachedJwtSecret;
        }
    }
    return '';
}


function rsaDecrypt(encryptedBase64: string): Buffer {
    
    if (!encryptedBase64) {
        throw new Error('encryptedBase64 is empty');
    }
    
    const buffer = Buffer.from(encryptedBase64, 'base64');
    
    const decrypted = crypto.privateDecrypt(
        {
            key: getServerPrivateKey(),
            padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
            oaepHash: 'sha256'
        },
        buffer
    );
    
    return decrypted;
}


function aesDecrypt(aesKey: Buffer, encryptedBase64: string): string {
    const data = Buffer.from(encryptedBase64, 'base64');
    const nonce = data.subarray(0, 12);
    const encrypted = data.subarray(12);
    const authTag = encrypted.subarray(encrypted.length - 16);
    const ciphertext = encrypted.subarray(0, encrypted.length - 16);
    const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, nonce);
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
}


function aesEncrypt(aesKey: Buffer, plaintext: string): string {
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, nonce);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const result = Buffer.concat([nonce, encrypted, authTag]);
    return result.toString('base64');
}

function verifySignature(publicKeyPem: string, data: string, signatureBase64: string): boolean {
    const verify = crypto.createVerify('sha256');
    verify.update(data);
    verify.end();
    return verify.verify(
        {
            key: publicKeyPem,
            padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
            saltLength: crypto.constants.RSA_PSS_SALTLEN_AUTO
        },
        Buffer.from(signatureBase64, 'base64')
    );
}

export function decryptAuthMessage(
    deviceId: string,
    encryptedKey: string,
    encryptedData: string,
    signature: string
): { success: boolean; token?: string; userId?: string; error?: string } {
   


    try {
        const devicePublicKeyPem = getDevicePublicKeyPem(deviceId);
        if (!devicePublicKeyPem) {
            return { success: false, error: 'Device not registered' };
        }

        const isValid = verifySignature(devicePublicKeyPem, encryptedKey + encryptedData, signature);
        if (!isValid) {
            return { success: false, error: 'Invalid signature' };
        }

        const aesKeyBuffer = rsaDecrypt(encryptedKey);
        const aesKeyBase64 = aesKeyBuffer.toString('utf8');
        


        const aesKey = Buffer.from(aesKeyBase64, 'base64');



        if (aesKey.length !== 32) {
            return { success: false, error: 'Invalid AES key length' };
        }
        const decryptedData = aesDecrypt(aesKey, encryptedData);



        const authData = JSON.parse(decryptedData);

        if (authData.type !== 'auth' || !authData.token) {
            return { success: false, error: 'Invalid auth data' };
        }

        const secret = getJwtSecret();
        let decoded: any;
        try {
            decoded = jwt.verify(authData.token, secret);
        } catch (err: any) {
            if (err.name === 'TokenExpiredError') {
                return { success: false, error: 'Token expired' };
            }
            return { success: false, error: 'Invalid token' };
        }

        const session: Session = {
            ws: null as any,
            deviceId,
            userId: decoded.id,
            aesKey
        };
        sessions.set(deviceId, session);

        return { success: true, token: authData.token, userId: decoded.id };
    } catch (err: any) {
        logger.error({ err }, '[WebSocketCrypto] failed to decrypt auth message');
        return { success: false, error: err.message };
    }
}

export function decryptMessage(deviceId: string, encryptedBase64: string): string | null {
    const session = sessions.get(deviceId);
    if (!session || !session.aesKey) {
        return null;
    }
    try {
        return aesDecrypt(session.aesKey, encryptedBase64);
    } catch (err) {
        logger.error({ err, deviceId }, '[WebSocketCrypto] AES decryption failed');
        return null;
    }
}

export function encryptMessage(deviceId: string, plaintext: string): string | null {
    const session = sessions.get(deviceId);
    if (!session || !session.aesKey) {
        return null;
    }
    try {
        return aesEncrypt(session.aesKey, plaintext);
    } catch (err) {
        logger.error({ err, deviceId }, '[WebSocketCrypto] AES encryption failed');
        return null;
    }
}

export function getSession(deviceId: string): Session | undefined {
    return sessions.get(deviceId);
}

export function setSessionWs(deviceId: string, ws: any): void {
    const session = sessions.get(deviceId);
    if (session) {
        session.ws = ws;
    }
}

export function setSessionUserId(deviceId: string, userId: string): void {
    const session = sessions.get(deviceId);
    if (session) {
        session.userId = userId;
    }
}

export function isReady(deviceId: string): boolean {
    const session = sessions.get(deviceId);
    return !!session && !!session.aesKey;
}

export function removeSession(deviceId: string): void {
    sessions.delete(deviceId);
    logger.info(`[WebSocketCrypto] session removed: ${deviceId}`);
}

export function getAllDeviceIds(): string[] {
    return Array.from(sessions.keys());
}

export function getActiveSessionCount(): number {
    return sessions.size;
}
