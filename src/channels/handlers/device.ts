// ============================================================================
// device.ts - 设备密钥交换路由
// ============================================================================
// 职责：
//   1. 提供服务器公钥给客户端（用于加密）
//   2. 接收客户端注册（保存设备公钥）
// ============================================================================
//
// 路由说明：
//   GET  /api/device/public-key  - 获取服务器公钥（纯 Base64 格式）
//   POST /api/device/register    - 注册设备公钥
//
// 注意：
//   - 此路由在加密中间件之前，所以是明文通信
//   - 因为客户端还没有服务器公钥，无法加密请求
//   - 握手完成后，后续所有请求都会走加密中间件
// ============================================================================

import { Router } from 'express';
import { registerDevice, getServerPublicKey } from '../internalUtils/deviceKeys.js';

const router = Router();

/**
 * GET /api/device/public-key
 * 
 * 获取服务器公钥
 * 
 * 用途：客户端（Connector）首次连接时获取服务器公钥
 * 
 * 返回格式：
 *   {
 *     "public_key": "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA..."
 *   }
 * 
 * 注意：
 *   - 返回的是纯 Base64 格式，没有 PEM 头尾
 *   - 客户端可以直接 BASE64.decode() 得到 DER 格式
 *   - 这样可以避免客户端处理 PEM 头尾和换行
 */
router.get('/public-key', (req, res) => {
    // getServerPublicKey() 返回纯 Base64 格式
    const publicKeyBase64 = getServerPublicKey();
    res.json({ public_key: publicKeyBase64 });
});

/**
 * POST /api/device/register
 * 
 * 注册设备公钥
 * 
 * 用途：客户端（Connector）将本地的公钥注册到服务器
 * 
 * 请求格式：
 *   {
 *     "device_id": "e85e9d82a409...",
 *     "public_key": "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA..."
 *   }
 * 
 * 返回格式：
 *   {
 *     "success": true
 *   }
 * 
 * 注意：
 *   - public_key 是纯 Base64 格式（客户端 DER → Base64）
 *   - 服务器原样存储，不解析
 *   - 验签时再转换成 PEM 格式
 */
router.post('/register', (req, res) => {
    const { device_id, public_key } = req.body;
    
    if (!device_id || !public_key) {
        return res.status(400).json({ error: 'Missing device_id or public_key' });
    }
    
    // 注册设备：存储设备公钥（纯 Base64 格式）
    registerDevice(device_id, public_key);
    
    res.json({ success: true });
});

export default router;
