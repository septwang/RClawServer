// ============================================================================
// cryptoMiddleware.ts - HTTP 请求/响应加密中间件
// ============================================================================
// 职责：
//   1. 解密客户端发来的加密请求体（混合加密：RSA + AES）
//   2. 验证客户端签名（RSA-PSS-SHA256）
//   3. 加密响应体（AES）
//   4. 签名响应体（RSA-PSS-SHA256）
// ============================================================================
//
// 协议说明：
//
//   请求格式：
//     {
//       "device_id": "明文设备ID",
//       "signature": "RSA签名（对 encrypted_key + encrypted_data 签名）",
//       "encrypted_key": "RSA加密的AES密钥（Base64）",
//       "encrypted_data": "AES加密的请求体（Base64）"
//     }
//
//   响应格式：
//     {
//       "signature": "RSA签名（对 encrypted_data 签名）",
//       "encrypted_data": "AES加密的响应体（Base64）"
//     }
//
//   加密流程：
//     1. 客户端生成随机 AES-256 密钥 K
//     2. 用 K 加密请求体
//     3. 用服务器 RSA 公钥加密 K
//     4. 发送 { device_id, signature, encrypted_key, encrypted_data }
//     5. 服务器用 RSA 私钥解密 encrypted_key 得到 K
//     6. 用 K 解密 encrypted_data 得到请求体
//     7. 验签
//     8. 处理请求
//     9. 用 K 加密响应体
//     10. 签名后返回
// ============================================================================

import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import { getServerPrivateKey, getDevicePublicKeyPem, updateDeviceLastSeen } from './deviceKeys.js';
import { logger } from '../../logger.js';

// ============================================================================
// 类型定义
// ============================================================================

/**
 * 加密请求的格式
 * 客户端发送的请求体必须符合此结构
 */
interface EncryptedRequest {
    device_id: string;      // 设备唯一标识（明文）
    signature: string;      // RSA 签名（Base64 编码）
    encrypted_key: string;  // RSA 加密的 AES 密钥（Base64 编码）
    encrypted_data: string; // AES 加密的请求体数据（Base64 编码）
}

/**
 * 扩展 Express Request 对象
 * 添加加密相关的自定义属性
 */
declare global {
    namespace Express {
        interface Request {
            deviceId?: string;   // 解密后的设备 ID
            aesKey?: Buffer;     // 当前请求的 AES 密钥（32字节，用于加密响应）
        }
    }
}

// ============================================================================
// RSA 加解密函数（只用于加密/解密 AES 密钥）
// ============================================================================

/**
 * RSA 私钥解密
 * 
 * 用途：服务器用私钥解密客户端发来的 encrypted_key，得到 AES 密钥
 * 
 * @param privateKeyPem - PEM 格式的 RSA 私钥字符串
 * @param encryptedBase64 - Base64 编码的加密数据（客户端用服务器公钥加密）
 * @returns 解密后的 Buffer（内容是 AES 密钥的 Base64 字符串）
 * 
 * 算法：RSA-OAEP-SHA256
 *   - OAEP 填充：更安全，比 PKCS1v1.5 更难被攻击
 *   - SHA256 作为哈希函数
 */
function rsaDecrypt(privateKeyPem: string, encryptedBase64: string): Buffer {
    return crypto.privateDecrypt(
        {
            key: privateKeyPem,
            padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
            oaepHash: 'sha256'
        },
        Buffer.from(encryptedBase64, 'base64')
    );
}

/**
 * RSA 公钥加密
 * 
 * 用途：服务器用公钥加密数据（本项目中主要用于签名验证，加密功能较少使用）
 * 
 * @param publicKeyPem - PEM 格式的 RSA 公钥字符串
 * @param plaintext - 明文的 Buffer
 * @returns Base64 编码的密文
 */
function rsaEncrypt(publicKeyPem: string, plaintext: Buffer): string {
    const encrypted = crypto.publicEncrypt(
        {
            key: publicKeyPem,
            padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
            oaepHash: 'sha256'
        },
        plaintext
    );
    return encrypted.toString('base64');
}

// ============================================================================
// AES 加解密函数（用于加密实际业务数据）
// ============================================================================

/**
 * AES-256-GCM 解密
 * 
 * 用途：用 AES 密钥解密客户端发来的 encrypted_data，得到原始请求体 JSON
 * 
 * @param aesKey - 32 字节的 AES-256 密钥
 * @param encryptedBase64 - Base64 编码的密文
 * @returns 解密后的明文字符串（UTF-8）
 * 
 * 密文格式（由客户端 Rust 代码生成）：
 *   [12字节 nonce] + [加密数据] + [16字节认证标签]
 * 
 * 解密步骤：
 *   1. Base64 解码
 *   2. 提取前 12 字节作为 nonce
 *   3. 提取最后 16 字节作为认证标签
 *   4. 剩余部分为密文
 *   5. 用 AES-256-GCM 解密并验证
 */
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

/**
 * AES-256-GCM 加密
 * 
 * 用途：用 AES 密钥加密响应体，返回给客户端
 * 
 * @param aesKey - 32 字节的 AES-256 密钥（与请求使用同一个密钥）
 * @param plaintext - 要加密的明文字符串
 * @returns Base64 编码的密文
 * 
 * 输出格式（与 Rust 客户端期望的格式一致）：
 *   [12字节 nonce] + [加密数据] + [16字节认证标签]
 */
function aesEncrypt(aesKey: Buffer, plaintext: string): string {
    const nonce = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, nonce);
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const ciphertextWithTag = Buffer.concat([encrypted, authTag]);
    const result = Buffer.concat([nonce, ciphertextWithTag]);
    return result.toString('base64');
}

// ============================================================================
// RSA 签名/验签函数（PSS 模式）
// ============================================================================

/**
 * RSA 验签（PSS 模式）
 * 
 * 用途：验证客户端发来的签名，确保请求未被篡改
 * 
 * @param publicKeyPem - PEM 格式的设备公钥（用于验签）
 * @param encryptedKey - 加密的 AES 密钥（Base64 字符串）
 * @param encryptedData - 加密的请求体（Base64 字符串）
 * @param signatureBase64 - 客户端发来的签名（Base64 编码）
 * @returns true = 签名有效，false = 签名无效
 * 
 * 签名数据：encrypted_key + encrypted_data
 * 
 * 为什么要包含 encrypted_key？
 *   防止攻击者替换 AES 密钥。如果只签 encrypted_data，攻击者可以：
 *     1. 用自己的 AES 密钥重新加密请求体
 *     2. 用自己的公钥加密新密钥
 *     3. 替换 encrypted_key 和 encrypted_data
 *     4. 签名仍然有效（因为只签了 encrypted_data）
 *   通过签 encrypted_key + encrypted_data，攻击者无法替换密钥而不被检测
 */
function verifySignature(
    publicKeyPem: string,
    encryptedKey: string,
    encryptedData: string,
    signatureBase64: string
): boolean {
    const verify = crypto.createVerify('sha256');
    verify.update(encryptedKey + encryptedData);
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

/**
 * RSA 签名（PSS 模式）
 * 
 * 用途：服务器用私钥签名响应体，供客户端验证
 * 
 * @param privateKeyPem - PEM 格式的服务器私钥
 * @param encryptedData - AES 加密后的响应体（Base64 字符串）
 * @returns Base64 编码的签名
 * 
 * 签名数据：encrypted_data（只签名加密后的数据，不签名 AES 密钥）
 * 为什么响应不包含 encrypted_key？因为响应复用请求的 AES 密钥
 */
function signData(privateKeyPem: string, encryptedData: string): string {
    const sign = crypto.createSign('sha256');
    sign.update(encryptedData);
    sign.end();
    return sign.sign(
        {
            key: privateKeyPem,
            padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
            saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST
        },
        'base64'
    );
}

// ============================================================================
// decryptRequest - 解密请求中间件
// ============================================================================

/**
 * 解密请求中间件
 * 
 * 职责：
 *   1. 识别加密请求（通过 X-Encrypted header）
 *   2. 验签
 *   3. 解密请求体
 *   4. 将解密后的 JSON 存入 req.body
 *   5. 保存 AES 密钥供响应加密使用
 * 
 * 使用方式：app.use(decryptRequest);
 * 
 * 注意：非加密请求直接放行，加密请求解密失败时返回 400/401 错误
 */
export function decryptRequest(req: Request, res: Response, next: NextFunction) {
    // 非加密请求直接放行（客户端在加密请求的 header 中设置 X-Encrypted: true）
    if (req.headers['x-encrypted'] !== 'true') {
        return next();
    }

    const encryptedReq: EncryptedRequest = req.body;

    // 1. 验证请求格式完整性
    if (!encryptedReq.device_id || !encryptedReq.signature ||
        !encryptedReq.encrypted_key || !encryptedReq.encrypted_data) {
        logger.warn({
            hasDeviceId: !!encryptedReq.device_id,
            hasSignature: !!encryptedReq.signature,
            hasEncryptedKey: !!encryptedReq.encrypted_key,
            hasEncryptedData: !!encryptedReq.encrypted_data,
            ip: req.ip,
            url: req.url
        }, '[Crypto] incomplete request format');
        return res.status(400).json({ error: 'Invalid encrypted request format' });
    }

    try {
        // 2. 获取设备公钥（用于验签）
        const devicePublicKeyPem = getDevicePublicKeyPem(encryptedReq.device_id);
        if (!devicePublicKeyPem) {
            logger.warn({
                deviceId: encryptedReq.device_id,
                ip: req.ip,
                url: req.url
            }, '[Crypto] device not registered');
            return res.status(401).json({ error: 'Device not registered' });
        }

        // 3. 验签（签名数据 = encrypted_key + encrypted_data）
        const isValid = verifySignature(
            devicePublicKeyPem,
            encryptedReq.encrypted_key,
            encryptedReq.encrypted_data,
            encryptedReq.signature
        );

        if (!isValid) {
            logger.warn({
                deviceId: encryptedReq.device_id,
                ip: req.ip,
                url: req.url
            }, '[Crypto] signature verification failed');
            return res.status(401).json({ error: 'Invalid signature' });
        }

        // 4. RSA 私钥解密 encrypted_key，得到 AES 密钥的 Base64
        const serverPrivateKey = getServerPrivateKey();
        let aesKeyBase64Buffer: Buffer;
        try {
            aesKeyBase64Buffer = rsaDecrypt(serverPrivateKey, encryptedReq.encrypted_key);
        } catch (err: any) {
            logger.error({
                deviceId: encryptedReq.device_id,
                error: err.message
            }, '[Crypto] RSA decryption failed');
            return res.status(400).json({ error: 'RSA decryption failed' });
        }

        // 5. 将 AES 密钥从 Base64 字符串转为 Buffer
        const aesKeyBase64 = aesKeyBase64Buffer.toString('utf8');
        let aesKey: Buffer;
        try {
            aesKey = Buffer.from(aesKeyBase64, 'base64');
        } catch (err: any) {
            logger.error({
                deviceId: encryptedReq.device_id,
                error: err.message
            }, '[Crypto] AES key Base64 decoding failed');
            return res.status(400).json({ error: 'Invalid AES key format' });
        }

        // 验证密钥长度（AES-256 必须是 32 字节）
        if (aesKey.length !== 32) {
            logger.error({
                deviceId: encryptedReq.device_id,
                expected: 32,
                actual: aesKey.length
            }, '[Crypto] invalid AES key length');
            return res.status(400).json({ error: 'Invalid AES key length' });
        }

        // 6. AES 解密 encrypted_data，得到请求体
        let decryptedData: string;
        try {
            decryptedData = aesDecrypt(aesKey, encryptedReq.encrypted_data);
        } catch (err: any) {
            logger.error({
                deviceId: encryptedReq.device_id,
                error: err.message
            }, '[Crypto] AES decryption failed');
            return res.status(400).json({ error: 'AES decryption failed' });
        }

        // 7. 解析 JSON
        try {
            req.body = JSON.parse(decryptedData);
        } catch (err: any) {
            logger.error({
                deviceId: encryptedReq.device_id,
                error: err.message
            }, '[Crypto] JSON parsing failed');
            return res.status(400).json({ error: 'Invalid JSON in decrypted data' });
        }

        // 8. 保存到 req 对象
        req.deviceId = encryptedReq.device_id;
        req.aesKey = aesKey;

        // 更新设备最后活跃时间
        updateDeviceLastSeen(encryptedReq.device_id);

        logger.debug({
            deviceId: encryptedReq.device_id,
            url: req.url
        }, '[Crypto] decryption succeeded');

        next();

    } catch (err) {
        logger.error({ err, deviceId: encryptedReq.device_id }, '[Crypto] unknown error during decryption');
        return res.status(400).json({ error: 'Decryption failed' });
    }
}

// ============================================================================
// encryptResponse - 加密响应中间件
// ============================================================================

/**
 * 加密响应中间件
 * 
 * 职责：
 *   1. 识别加密请求（通过 X-Encrypted header）
 *   2. 用请求的 AES 密钥加密响应体
 *   3. 签名响应体
 *   4. 返回加密格式 { signature, encrypted_data }
 * 
 * 使用方式：app.use(encryptResponse);
 * 
 * 注意：
 *   - 必须在 res.json 被调用之前执行
 *   - 通过 monkey-patch res.json 方法实现拦截
 *   - 非加密请求直接放行
 */
export function encryptResponse(req: Request, res: Response, next: NextFunction) {
    // 非加密请求直接放行
    if (req.headers['x-encrypted'] !== 'true') {
        return next();
    }

    const aesKey = req.aesKey;

    if (!aesKey) {
        logger.error({
            deviceId: req.deviceId,
            url: req.url
        }, '[Crypto] missing AES key, cannot encrypt response');
        return next();
    }

    const serverPrivateKey = getServerPrivateKey();
    const originalJson = res.json.bind(res);

    // 替换 res.json 方法，在发送响应前加密数据
    res.json = function (data: any) {
        try {
            const plaintext = JSON.stringify(data);
            const encryptedData = aesEncrypt(aesKey, plaintext);
            const signature = signData(serverPrivateKey, encryptedData);

            return originalJson({
                signature: signature,
                encrypted_data: encryptedData
            });
        } catch (err) {
            logger.error({ err, deviceId: req.deviceId }, '[Crypto] failed to encrypt response');
            return originalJson({ error: 'Encryption failed' });
        }
    } as any;

    next();
}
