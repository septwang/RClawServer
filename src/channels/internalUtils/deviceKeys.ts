// ============================================================================
// deviceKeys.ts - 设备密钥管理模块
// ============================================================================
// 职责：
//   1. 生成服务器 RSA 密钥对（首次启动）
//   2. 管理服务器公钥/私钥的存储和读取
//   3. 管理设备（Connector）公钥的注册、存储、查询
//   4. 提供公钥格式转换功能（Base64 ↔ PEM）
// ============================================================================
//
// 公钥格式说明：
//   - DER 格式：二进制，不可读，体积小
//   - PEM 格式：文本格式，包含 "-----BEGIN/END PUBLIC KEY-----" 头尾和换行
//   - Base64（纯）：只有 Base64 字符串，没有头尾和换行，便于 JSON 传输
//
// 为什么使用纯 Base64 存储？
//   1. 客户端（Rust）发送的是 DER → Base64 编码，没有头尾
//   2. 服务器原样存储，不需要解析
//   3. 返回给客户端时也是纯 Base64，客户端直接解码，不需要处理 PEM
//   4. 验签时再转换成 PEM 格式给 Node.js crypto 模块使用
//   5. 避免在多个地方重复处理头尾和换行，减少出错
//
// 设备注册日志说明：
//   - 新设备首次注册：打印 "[密钥] 新设备已注册: {deviceId}"
//   - 已有设备再次验证：打印 "[密钥] 已注册设备验证: {deviceId}"
//   - 已有设备公钥变更：打印 "[密钥] 设备公钥已更新: {deviceId} (旧指纹 -> 新指纹)"
//   - 这样维护人员可以清楚知道是新增设备还是已有设备重连
// ============================================================================

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { logger } from '../../logger.js';

// ============================================================================
// 常量定义
// ============================================================================

/** 服务器密钥存储目录 */
const SERVER_KEY_DIR = path.join(process.cwd(), 'keys');

/** 服务器私钥文件路径（PEM 格式） */
const SERVER_PRIVATE_KEY_FILE = path.join(SERVER_KEY_DIR, 'server_private.pem');

/** 服务器公钥文件路径（PEM 格式） */
const SERVER_PUBLIC_KEY_FILE = path.join(SERVER_KEY_DIR, 'server_public.pem');

/** 设备注册表文件路径 */
const DEVICES_FILE = path.join(SERVER_KEY_DIR, 'devices.json');

// ============================================================================
// 设备注册表数据结构
// ============================================================================

interface Device {
    device_id: string;      // 设备唯一标识
    public_key: string;     // 设备公钥（纯 Base64 格式，无 PEM 头尾）
    created_at: number;     // 注册时间戳（毫秒）
    last_seen: number;      // 最后活跃时间戳（毫秒）
}

// ============================================================================
// 服务器密钥初始化
// ============================================================================

/**
 * 初始化服务器 RSA 密钥对
 * 
 * 流程：
 *   1. 确保密钥目录存在
 *   2. 检查密钥文件是否已存在
 *   3. 如果不存在，生成新的 RSA-2048 密钥对
 *   4. 保存到文件（PEM 格式）
 * 
 * 注意：此函数在服务器启动时调用，只会执行一次
 */
export function initServerKeys(): void {
    // 确保密钥目录存在
    if (!fs.existsSync(SERVER_KEY_DIR)) {
        fs.mkdirSync(SERVER_KEY_DIR, { recursive: true });
    }
    
    // 密钥已存在，直接返回
    if (fs.existsSync(SERVER_PRIVATE_KEY_FILE) && fs.existsSync(SERVER_PUBLIC_KEY_FILE)) {
        logger.info('[Keys] server key pair already exists');
        return;
    }
    
    logger.info('[Keys] generating server key pair...');
    
    // 生成 RSA-2048 密钥对
    const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },   // PEM 格式公钥
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' }  // PEM 格式私钥
    });
    
    // 保存到文件
    fs.writeFileSync(SERVER_PRIVATE_KEY_FILE, privateKey);
    fs.writeFileSync(SERVER_PUBLIC_KEY_FILE, publicKey);
    
    logger.info('[Keys] server key pair generated');
}

// ============================================================================
// 服务器公钥管理
// ============================================================================

/**
 * 获取服务器公钥（纯 Base64 格式）
 * 
 * 流程：
 *   1. 读取 PEM 格式的公钥文件
 *   2. 去掉 "-----BEGIN PUBLIC KEY-----" 头
 *   3. 去掉 "-----END PUBLIC KEY-----" 尾
 *   4. 去掉所有换行符（\n 和 \r）
 *   5. 返回纯 Base64 字符串
 * 
 * 为什么要返回纯 Base64？
 *   客户端（Rust）期望的是纯 Base64，可以直接 BASE64.decode()
 *   如果返回 PEM（带头尾和换行），客户端解码会失败
 * 
 * @returns 纯 Base64 格式的公钥字符串
 */
export function getServerPublicKey(): string {
    const pem = fs.readFileSync(SERVER_PUBLIC_KEY_FILE, 'utf8');
    
    // 提取 Base64 内容：去掉头尾和所有换行
    return pem
        .replace('-----BEGIN PUBLIC KEY-----', '')   // 去掉头
        .replace('-----END PUBLIC KEY-----', '')     // 去掉尾
        .replace(/\n/g, '')                          // 去掉换行
        .replace(/\r/g, '')                          // 去掉回车
        .trim();
}

/**
 * 获取服务器私钥（PEM 格式）
 * 
 * 私钥用于：
 *   1. 解密客户端发来的加密数据（RSA-OAEP）
 *   2. 签名响应数据
 * 
 * @returns PEM 格式的私钥字符串
 */
export function getServerPrivateKey(): string {
    return fs.readFileSync(SERVER_PRIVATE_KEY_FILE, 'utf8');
}

// ============================================================================
// 设备公钥管理
// ============================================================================

/**
 * 公钥指纹（SHA-256 前 12 位十六进制）
 *
 * 只用于日志里标识公钥、比对是否发生变化，不参与任何验签逻辑。
 */
function keyFingerprint(publicKeyBase64: string): string {
    return crypto.createHash('sha256').update(publicKeyBase64).digest('hex').slice(0, 12);
}

/**
 * 注册或更新设备公钥
 * 
 * 流程：
 *   1. 读取现有设备列表
 *   2. 如果设备已存在：公钥相同则只更新最后活跃时间；公钥不同则替换为新公钥
 *   3. 如果设备不存在，添加新记录
 *   4. 保存到文件
 *   5. 打印清晰的日志，区分新设备和已有设备
 * 
 * 注意：
 *   - 已有设备若公钥不同，会替换为新公钥（客户端卸载重装后会重新生成密钥对）
 *   - 同一个 device_id 始终只保留一条记录，因此不会产生孤儿设备
 * 
 * @param deviceId - 设备唯一标识
 * @param publicKeyBase64 - 设备公钥（纯 Base64 格式）
 */
export function registerDevice(deviceId: string, publicKeyBase64: string): void {
    let devices: Device[] = [];
    
    // 读取现有设备列表
    if (fs.existsSync(DEVICES_FILE)) {
        devices = JSON.parse(fs.readFileSync(DEVICES_FILE, 'utf8'));
    }
    
    const existing = devices.find(d => d.device_id === deviceId);
    
    if (existing) {
        // 设备已存在：更新最后活跃时间
        existing.last_seen = Date.now();

        // 公钥变更处理
        //   客户端卸载重装 / 清空应用数据后，本地会重新生成密钥对；
        //   而 device_id 在安卓上由 ANDROID_ID 决定、卸载重装后不变，
        //   于是会出现「同一个 device_id、却是新的公钥」。
        //   这时必须把公钥换成新的，否则该设备之后所有请求都会验签失败
        //   （401），而且用户自己无法恢复。
        //   仍然是同一条记录，只是换掉公钥，所以不会产生孤儿设备。
        if (existing.public_key !== publicKeyBase64) {
            logger.info(
                `[Keys] device public key updated: ${deviceId} ` +
                `(${keyFingerprint(existing.public_key)} -> ${keyFingerprint(publicKeyBase64)})`
            );
            existing.public_key = publicKeyBase64;
        } else {
            logger.info(`[Keys] registered device verified: ${deviceId}`);
        }
    } else {
        // 新设备，添加记录
        devices.push({
            device_id: deviceId,
            public_key: publicKeyBase64,
            created_at: Date.now(),
            last_seen: Date.now()
        });
        logger.info(`[Keys] new device registered: ${deviceId}`);
    }
    
    // 保存到文件
    fs.writeFileSync(DEVICES_FILE, JSON.stringify(devices, null, 2));
}

/**
 * 获取设备公钥（纯 Base64 格式）
 * 
 * 用于：返回给客户端或其他需要 Base64 格式的场景
 * 
 * @param deviceId - 设备唯一标识
 * @returns 设备公钥的纯 Base64 字符串，如果设备不存在返回 null
 */
export function getDevicePublicKey(deviceId: string): string | null {
    if (!fs.existsSync(DEVICES_FILE)) return null;
    
    const devices: Device[] = JSON.parse(fs.readFileSync(DEVICES_FILE, 'utf8'));
    const device = devices.find(d => d.device_id === deviceId);
    return device ? device.public_key : null;
}

/**
 * 获取设备公钥（PEM 格式）
 * 
 * 用途：Node.js crypto 模块的 verify 和 encrypt 方法需要 PEM 格式
 * 
 * 转换过程：
 *   1. 获取纯 Base64 格式的公钥
 *   2. 按 64 字符换行（PEM 格式要求）
 *   3. 添加 "-----BEGIN PUBLIC KEY-----" 头
 *   4. 添加 "-----END PUBLIC KEY-----" 尾
 * 
 * 为什么要每 64 字符换行？
 *   PEM 格式规范要求每行不超过 64 个字符，否则某些库会解析失败
 * 
 * @param deviceId - 设备唯一标识
 * @returns PEM 格式的公钥字符串，如果设备不存在返回 null
 */
export function getDevicePublicKeyPem(deviceId: string): string | null {
    const base64 = getDevicePublicKey(deviceId);
    if (!base64) return null;
    
    // 按 64 字符换行
    const formatted = base64.match(/.{1,64}/g)?.join('\n') || base64;
    
    // 添加 PEM 头尾
    return `-----BEGIN PUBLIC KEY-----\n${formatted}\n-----END PUBLIC KEY-----\n`;
}

/**
 * 更新设备的最后活跃时间
 * 
 * 用途：用于设备在线状态管理（可选）
 * 
 * @param deviceId - 设备唯一标识
 */
export function updateDeviceLastSeen(deviceId: string): void {
    if (!fs.existsSync(DEVICES_FILE)) return;
    
    const devices: Device[] = JSON.parse(fs.readFileSync(DEVICES_FILE, 'utf8'));
    const device = devices.find(d => d.device_id === deviceId);
    
    if (device) {
        device.last_seen = Date.now();
        fs.writeFileSync(DEVICES_FILE, JSON.stringify(devices, null, 2));
    }
}
