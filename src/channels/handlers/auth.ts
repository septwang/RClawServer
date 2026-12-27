/**
 * 认证模块
 * 提供用户注册、登录、刷新 token、登出等功能
 * 
 * 双 token 机制：
 * - Access Token（短期，5分钟）：用于 API 认证，存前端内存，通过 Authorization header 传递
 * - Refresh Token（长期，7天）：用于刷新 Access Token，存储在客户端（如 localStorage）
 * 
 * 安全特性：
 * - 单点登录：新设备登录时，旧设备的 Refresh Token 被撤销
 * - 加密传输：所有 Token 都在加密请求体/响应体中传输（由 cryptoMiddleware 保护）
 * - 防暴力破解：账户锁定机制（5次失败锁定5分钟）
 * 
 * 注意：
 * - 本模块不设置任何 Cookie，所有 Token 通过 JSON 响应体返回
 * - Refresh Token 需要客户端自行存储（localStorage 等）
 * - 所有请求/响应都经过 AES 加密（由外层中间件处理）
 */

import { Router } from 'express';
import Database from 'better-sqlite3';
import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import { logger } from '../../logger.js';
import {
  createRefreshToken,
  validateRefreshToken,
  revokeAllRefreshTokens,
  revokeRefreshToken
} from '../internalUtils/userDatabase.js';
import { isAccountLocked, recordFailedAttempt, clearFailedAttempts } from '../internalUtils/accountLock.js';
import {
  checkAccountInvite,
  claimAccountInvite,
  clearInitialAdminInviteFile,
  markInstanceInitialized,
} from '../internalUtils/accountPolicy.js';

// ============================================================
// 统一响应信封
// ============================================================
// 【与客户端的约定】后端只下发【码】，不下发给用户看的文案。
//   成功：{ ok: true,  code: 'LOGIN_OK',     data: { ... } }
//   失败：{ ok: false, code: 'EMAIL_EXISTS', message: 'English, for logs only' }
//
// message 是英文且仅供日志：客户端只认 code（SDK 的 SystemText 按 auth.<CODE>
// 渲染中英文）。码表见 SDK 源码 Front/rclaw-sdk-web/src/core/Codes.ts 的 AUTH_CODES。

/** 成功响应 */
function ok(res: any, code: string, data: any = {}) {
  return res.json({ ok: true, code, data });
}

/** 失败响应（message 只给日志看，客户端只认 code） */
function fail(res: any, status: number, code: string, message: string, extra: any = {}) {
  return res.status(status).json({ ok: false, code, message, ...extra });
}

/**
 * 密码强度校验（注册与改密共用同一口径）
 *
 * 【为什么必须放后端】前端那条正则只是即时反馈，直接打 API 能绕过它。
 * 逐条返回不同的码，前端才能明确说"缺大写"而不是笼统一句"密码太弱"。
 */
function checkPasswordStrength(pw: string): { code: string; message: string } | null {
  if (pw.length < 8) {
    return { code: 'PASSWORD_TOO_SHORT', message: 'Password must be at least 8 characters' };
  }
  if (!/[a-z]/.test(pw)) {
    return { code: 'PASSWORD_NEED_LOWER', message: 'Password must contain a lowercase letter' };
  }
  if (!/[A-Z]/.test(pw)) {
    return { code: 'PASSWORD_NEED_UPPER', message: 'Password must contain an uppercase letter' };
  }
  if (!/\d/.test(pw)) {
    return { code: 'PASSWORD_NEED_DIGIT', message: 'Password must contain a digit' };
  }
  if (!/[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?]/.test(pw)) {
    return { code: 'PASSWORD_NEED_SYMBOL', message: 'Password must contain a symbol' };
  }
  return null;
}

// ============================================================
// 路径常量
// ============================================================

/** 环境变量文件路径 */
import { ENV_PATH, jwtSecretFromEnv } from '../../config.js';

/** 存储目录路径 */
const STORE_DIR = process.env.STORE_DIR || path.join(process.cwd(), 'store');

/** 用户数据库路径 */
const USER_DB_PATH = path.join(STORE_DIR, 'local-users.db');

// ============================================================
// JWT Secret 管理
// ============================================================

/**
 * 获取 JWT Secret
 * 
 * 从 .env 文件读取 JWT_SECRET，用于签名 Access Token
 * 
 * @returns JWT Secret 字符串
 * 
 * 注意：
 *   - JWT_SECRET 在服务器启动时由 ensureJwtSecret() 确保存在
 *   - 此函数每次调用都会读取文件，确保配置更新后能生效
 * 
 * @example
 * const secret = getJwtSecret();
 * const token = jwt.sign({ id: userId }, secret, { expiresIn: '5m' });
 */
function getJwtSecret(): string {
  // ★ 环境变量优先（设了就完全不看 .env）—— 测试固定注入，避免并行测试互扰 ★
  const fromEnv = jwtSecretFromEnv();
  if (fromEnv) return fromEnv;

  if (fs.existsSync(ENV_PATH)) {
    const content = fs.readFileSync(ENV_PATH, 'utf8');
    const match = content.match(/JWT_SECRET=(.+)/);
    if (match) return match[1].trim();
  }
  return '';
}

// ============================================================
// 配置常量
// ============================================================

/** Access Token 有效期（5分钟） */
const ACCESS_TOKEN_EXPIRY = '5m';

/** Refresh Token 有效期（100 年 ✓ 见下方说明；单位：天） */
// ★refresh token 有效期：100 年★（用户 2026-10-18）
//   理由：等效于"设备长期凭证"——登录一次就一直有效 ✓
//   安全兜底：① 每次登录都会 revokeAllRefreshTokens（任何设备登录一次，旧 token 立即作废 ✓）
//            ② 所有请求都必须用设备私钥签名（光有 token 没用 ✗）
//            ③ 私钥在 App 私有目录（别的 App 读不到 ✓）
//   副作用：refreshExpiresIn = 36500 天 ≈ 3.15e9 秒（JS number 安全 ✓）
const REFRESH_TOKEN_EXPIRY_DAYS = 36500;

// ============================================================
// 辅助函数
// ============================================================

/**
 * 生成随机 Refresh Token
 * 
 * 使用 64 字节随机数，足够安全
 * 
 * @returns 64 字节十六进制字符串
 * 
 * @example
 * const token = generateRefreshToken();
 * // token = "a7f3e8d2c1b4a9e6f7d8c9b0a1f2e3d4..."
 */
function generateRefreshToken(): string {
  return crypto.randomBytes(64).toString('hex');
}

/**
 * 计算 Refresh Token 过期时间戳
 * 
 * @returns 过期时间戳（毫秒），当前时间 + 7天
 * 
 * @example
 * const expiresAt = getRefreshTokenExpiry();
 * // expiresAt = 1734567890000
 */
function getRefreshTokenExpiry(): number {
  return Date.now() + REFRESH_TOKEN_EXPIRY_DAYS * 24 * 60 * 60 * 1000;
}

// ============================================================
// 路由实例
// ============================================================

const router = Router();

// ============================================================
// POST /api/auth/register - 用户注册
// ============================================================

/**
 * 用户注册接口
 * 
 * 路由：POST /api/auth/register
 * 
 * 请求体格式（已由 cryptoMiddleware 解密）：
 *   {
 *     "email": "user@example.com",
 *     "password": "123456"
 *   }
 * 
 * 响应格式（由 cryptoMiddleware 加密）：
 *   成功：{
 *     "accessToken": "eyJhbGciOiJIUzI1NiIs...",
 *     "refreshToken": "a7f3e8d2c1b4...",
 *     "userId": "uuid-xxx",
 *     "role": "user",
 *     "expiresIn": 300,
 *     "refreshExpiresIn": 604800
 *   }
 *   失败：{ "error": "错误信息" }
 * 
 * 验证规则：
 *   - 邮箱必须包含 @
 *   - 密码至少6位
 *   - 邮箱不能重复
 * 
 * 流程：
 *   1. 验证邮箱和密码格式
 *   2. 检查邮箱是否已存在
 *   3. 加密密码（bcrypt）
 *   4. 创建用户记录
 *   5. 生成 Access Token 和 Refresh Token
 *   6. 存储 Refresh Token 到数据库
 *   7. 返回双 Token（全部在响应体中，不设置 Cookie）
 * 
 * 注意：
 *   - 所有 Token 通过 JSON 响应体返回，不设置 Cookie
 *   - 客户端需要自行存储 Refresh Token（如 localStorage）
 */
router.post('/register', async (req, res) => {
  const { email, password, name } = req.body;
  const inviteCode = String(req.body?.inviteCode ?? req.body?.invite_code ?? '').trim();
  
  // ============================================================
  // 1. 参数验证
  // ============================================================
  if (!email || !password) {
    return fail(res, 400, 'AUTH_FIELDS_REQUIRED', 'Email and password required');
  }
  if (!inviteCode) {
    return fail(res, 400, 'AUTH_INVITE_REQUIRED', 'Invite code is required');
  }

  // 姓名是账号的显示名：注册时必须填写
  const displayName = typeof name === 'string' ? name.trim() : '';
  if (!displayName) {
    return fail(res, 400, 'AUTH_NAME_REQUIRED', 'Name is required');
  }
  if (displayName.length > 50) {
    return fail(res, 400, 'AUTH_NAME_TOO_LONG', 'Name must be at most 50 characters');
  }

  // 邮箱格式验证（简单验证）
  if (!email.includes('@')) {
    return fail(res, 400, 'EMAIL_INVALID', 'Invalid email format');
  }

  // 密码强度：逐条给码
  const weak = checkPasswordStrength(password);
  if (weak) {
    return fail(res, 400, weak.code, weak.message);
  }
  
  const userDb = new Database(USER_DB_PATH);

  try {
    // 邀请码必须是有效的一次性码；空库第一个主账号用首次初始化凭证。
    const inviteResult = checkAccountInvite(userDb, inviteCode);
    if (!inviteResult.ok) {
      const inviteMessages: Record<string, string> = {
        INVITE_INVALID: 'Invite code is invalid',
        INVITE_USED: 'Invite code was already used',
        INVITE_EXPIRED: 'Invite code has expired',
        INVITE_REVOKED: 'Invite code was revoked',
      };
      const inviteCodeErr = inviteResult.code || 'AUTH_INVITE_INVALID';
      const mapKey = inviteCodeErr.replace(/^AUTH_/, '');
      return fail(res, 400, 'AUTH_' + mapKey, inviteMessages[mapKey] || 'Invite code is invalid');
    }

    // ============================================================
    // 2. 检查邮箱是否已存在
    // ============================================================
    const existing = userDb.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (existing) {
      return fail(res, 400, 'EMAIL_EXISTS', 'Email already exists');
    }

    // ============================================================
    // 3. 创建用户
    // ============================================================
    const id = crypto.randomUUID();
    const hash = bcrypt.hashSync(password, 10);
    const now = Date.now();
    const isFirstUser = Number((userDb.prepare('SELECT COUNT(*) AS n FROM users').get() as any).n) === 0;

    const claimOk = userDb.transaction(() => {
      if (!claimAccountInvite(userDb, inviteResult.invite!.id, id)) return false;
      userDb.prepare(`
        INSERT INTO users (id, email, name, password_hash, role, created_at, wizard_data, status, is_instance_admin)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?)
      `).run(id, email, displayName, hash, 'user', now, null, isFirstUser ? 1 : 0);
      if (isFirstUser) {
        markInstanceInitialized(userDb);
        userDb.prepare("UPDATE account_invites SET revoked_at = ?, revoked_by = 'system' WHERE used_at IS NULL AND revoked_at IS NULL AND note = 'initial admin'")
          .run(now);
      }
      return true;
    })();
    if (!claimOk) return fail(res, 409, 'AUTH_INVITE_USED', 'Invite code was already used');
    if (isFirstUser) clearInitialAdminInviteFile(STORE_DIR);

    // ============================================================
    // 4. 生成双 Token
    // ============================================================

    // 4.1 Access Token（JWT，5分钟）
    const accessToken = jwt.sign(
      { id, email, role: 'user' },
      getJwtSecret(),
      { expiresIn: ACCESS_TOKEN_EXPIRY }
    );

    // 4.2 Refresh Token（随机字符串，7天）
    const refreshToken = generateRefreshToken();
    const refreshExpiry = getRefreshTokenExpiry();

    // 存储 Refresh Token 到数据库
    createRefreshToken(id, refreshToken, refreshExpiry);

    // ============================================================
    // 5. 返回双 Token（全部在响应体中）
    // ============================================================
    // 注意：不设置任何 Cookie，所有 Token 通过 JSON 返回
    // 响应体会被 cryptoMiddleware 自动加密
    ok(res, 'REGISTER_OK', {
      accessToken,
      refreshToken,
      userId: id,
      role: 'user',
      expiresIn: 5 * 60,              // 5分钟，单位秒
      refreshExpiresIn: REFRESH_TOKEN_EXPIRY_DAYS * 24 * 60 * 60  // 7天，单位秒
    });
  } finally {
    userDb.close();
  }
});

// ============================================================
// POST /api/auth/login - 用户登录
// ============================================================

/**
 * 用户登录接口
 * 
 * 路由：POST /api/auth/login
 * 
 * 请求体格式（已由 cryptoMiddleware 解密）：
 *   {
 *     "email": "user@example.com",
 *     "password": "123456"
 *   }
 * 
 * 响应格式（由 cryptoMiddleware 加密）：
 *   成功：{
 *     "accessToken": "eyJhbGciOiJIUzI1NiIs...",
 *     "refreshToken": "a7f3e8d2c1b4...",
 *     "userId": "uuid-xxx",
 *     "role": "user",
 *     "expiresIn": 300,
 *     "refreshExpiresIn": 604800
 *   }
 *   失败：{ "error": "错误信息" }
 * 
 * 安全特性：
 *   - 账户锁定：5次失败锁定5分钟
 *   - 单点登录：新登录会撤销所有旧的 Refresh Token
 *   - 防用户枚举：邮箱不存在也返回相同错误
 * 
 * 流程：
 *   1. 检查账户是否被锁定
 *   2. 查询用户
 *   3. 验证密码
 *   4. 清除失败记录
 *   5. 生成新的 Access Token 和 Refresh Token
 *   6. 撤销所有旧的 Refresh Token（单点登录）
 *   7. 存储新的 Refresh Token
 *   8. 返回双 Token（全部在响应体中，不设置 Cookie）
 */
router.post('/login', (req, res) => {
  const { email, password } = req.body;
  
  // ============================================================
  // 1. 参数验证
  // ============================================================
  if (!email || !password) {
    return fail(res, 400, 'AUTH_FIELDS_REQUIRED', 'Email and password required');
  }

  // ============================================================
  // 2. 检查账户是否被锁定（防暴力破解）
  // ============================================================
  const lockCheck = isAccountLocked(email);
  if (lockCheck.locked) {
    // 秒数走字段（remainingSeconds），不再嵌在文案里
    return fail(res, 429, 'AUTH_ACCOUNT_LOCKED', 'Account locked', {
      remainingSeconds: lockCheck.remainingSeconds
    });
  }

  const userDb = new Database(USER_DB_PATH);

  try {
    // ============================================================
    // 3. 查询用户
    // ============================================================
    const user = userDb.prepare('SELECT * FROM users WHERE email = ?').get(email) as any;

    // 邮箱不存在，记录失败次数（防止枚举用户）
    if (!user) {
      const result = recordFailedAttempt(email);
      if (result.locked) {
        return fail(res, 429, 'AUTH_ACCOUNT_LOCKED', 'Too many attempts', {
          remainingSeconds: result.remainingSeconds
        });
      }
      // 返回相同错误，不暴露邮箱是否存在
      return fail(res, 401, 'AUTH_INVALID_CREDENTIALS', 'Invalid credentials');
    }

    // ============================================================
    // 4. 验证密码
    // ============================================================
    if (!bcrypt.compareSync(password, user.password_hash)) {
      const result = recordFailedAttempt(email);
      if (result.locked) {
        return fail(res, 429, 'AUTH_ACCOUNT_LOCKED', 'Too many wrong passwords', {
          remainingSeconds: result.remainingSeconds
        });
      }
      return fail(res, 401, 'AUTH_INVALID_CREDENTIALS', 'Invalid credentials');
    }

    if (user.status === 'disabled') {
      return fail(res, 403, 'AUTH_ACCOUNT_DISABLED', 'Account disabled');
    }

    // ============================================================
    // 5. 登录成功，清除失败记录
    // ============================================================
    clearFailedAttempts(email);
    userDb.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(Date.now(), user.id);

    // ============================================================
    // 6. 生成双 Token
    // ============================================================

    // 6.1 Access Token（JWT，5分钟）
    const accessToken = jwt.sign(
      { id: user.id, email: user.email, role: user.role },
      getJwtSecret(),
      { expiresIn: ACCESS_TOKEN_EXPIRY }
    );

    // 6.2 Refresh Token（随机字符串，7天）
    const refreshToken = generateRefreshToken();
    const refreshExpiry = getRefreshTokenExpiry();

    // ============================================================
    // 7. 单点登录：撤销该用户所有旧的 Refresh Token
    // ============================================================
    // 注意：新 token 还没存，所以 exceptToken 传空，先撤销旧的
    revokeAllRefreshTokens(user.id);

    // 存储新的 Refresh Token
    createRefreshToken(user.id, refreshToken, refreshExpiry);

    // ============================================================
    // 8. 返回双 Token（全部在响应体中）
    // ============================================================
    // 注意：不设置任何 Cookie，所有 Token 通过 JSON 返回
    // 响应体会被 cryptoMiddleware 自动加密
    ok(res, 'LOGIN_OK', {
      accessToken,
      refreshToken,
      userId: user.id,
      role: user.role,
      expiresIn: 5 * 60,              // 5分钟，单位秒
      refreshExpiresIn: REFRESH_TOKEN_EXPIRY_DAYS * 24 * 60 * 60  // 7天，单位秒
    });
  } finally {
    userDb.close();
  }
});

// ============================================================
// POST /api/auth/refresh - 刷新 Access Token
// ============================================================

/**
 * 刷新 Access Token 接口
 * 
 * 路由：POST /api/auth/refresh
 * 
 * 请求体格式（已由 cryptoMiddleware 解密）：
 *   {
 *     "refreshToken": "a7f3e8d2c1b4..."
 *   }
 * 
 * 响应格式（由 cryptoMiddleware 加密）：
 *   成功：{
 *     "accessToken": "eyJhbGciOiJIUzI1NiIs...",
 *     "expiresIn": 300
 *   }
 *   失败：{ "error": "错误信息" }
 * 
 * 流程：
 *   1. 从请求体获取 Refresh Token
 *   2. 验证 Refresh Token 是否有效（未撤销、未过期）
 *   3. 查询用户信息
 *   4. 生成新的 Access Token
 *   5. 返回新的 Access Token（不生成新的 Refresh Token）
 * 
 * 注意：
 *   - 此接口不需要 Access Token 认证，是公开路径
 *   - Refresh Token 从加密请求体中读取
 *   - 成功刷新后，旧的 Refresh Token 仍然有效（可继续用于刷新）
 *   - 如需撤销 Refresh Token，调用 /logout 接口
 */
router.post('/refresh', (req, res) => {
  // ============================================================
  // 1. 从请求体获取 Refresh Token
  // ============================================================
  // 注意：整个请求体已被 cryptoMiddleware 解密
  const { refreshToken } = req.body;
   
  if (!refreshToken) {
    return fail(res, 401, 'REFRESH_TOKEN_MISSING', 'No refresh token provided');
  }

  // ============================================================
  // 2. 验证 Refresh Token
  // ============================================================
  // validateRefreshToken 会检查：
  //   - Token 是否存在
  //   - Token 是否被撤销（revoked = 0）
  //   - Token 是否过期（expires_at > now）
  const { userId, valid } = validateRefreshToken(refreshToken);
  
  if (!valid) {
    return fail(res, 401, 'REFRESH_TOKEN_INVALID', 'Invalid or expired refresh token');
  }
  
  // ============================================================
  // 3. 查询用户信息
  // ============================================================
  const userDb = new Database(USER_DB_PATH);
  const user = userDb.prepare('SELECT id, email, role, status FROM users WHERE id = ?').get(userId) as any;
  userDb.close();

  if (!user) {
    return fail(res, 401, 'AUTH_USER_NOT_FOUND', 'User not found');
  }
  if (user.status === 'disabled') {
    revokeRefreshToken(refreshToken);
    return fail(res, 403, 'AUTH_ACCOUNT_DISABLED', 'Account disabled');
  }
  
  // ============================================================
  // 4. 生成新的 Access Token
  // ============================================================
  const newAccessToken = jwt.sign(
    { id: user.id, email: user.email, role: user.role },
    getJwtSecret(),
    { expiresIn: ACCESS_TOKEN_EXPIRY }
  );
  
  // ============================================================
  // 5. 返回新的 Access Token
  // ============================================================
  // 注意：不生成新的 Refresh Token，旧的 Refresh Token 仍然有效
  // 响应体会被 cryptoMiddleware 自动加密
  ok(res, 'REFRESH_OK', {
    accessToken: newAccessToken,
    expiresIn: 5 * 60  // 5分钟，单位秒
  });
});

// ============================================================
// POST /api/auth/logout - 用户登出
// ============================================================

/**
 * 用户登出接口
 * 
 * 路由：POST /api/auth/logout
 * 
 * 请求体格式（已由 cryptoMiddleware 解密）：
 *   {
 *     "refreshToken": "a7f3e8d2c1b4..."
 *   }
 * 
 * 响应格式（由 cryptoMiddleware 加密）：
 *   成功：{ "success": true }
 *   失败：{ "error": "错误信息" }
 * 
 * 流程：
 *   1. 从请求体获取 Refresh Token
 *   2. 撤销该 Refresh Token（使其失效）
 *   3. 返回成功
 * 
 * 注意：
 *   - 只撤销当前设备的 Refresh Token，不影响其他设备
 *   - Access Token 无法主动撤销，只能等待其自然过期（5分钟）
 *   - 如果不想等待 Access Token 过期，客户端应丢弃本地存储的 Access Token
 */
router.post('/logout', (req, res) => {
  // ============================================================
  // 1. 从请求体获取 Refresh Token
  // ============================================================
  const { refreshToken } = req.body;
  
  // ============================================================
  // 2. 撤销 Refresh Token（如果提供）
  // ============================================================
  if (refreshToken) {
    revokeRefreshToken(refreshToken);
    logger.info({ refreshTokenPrefix: refreshToken.substring(0, 16) }, 'Refresh token revoked');
  }
  
  // ============================================================
  // 3. 返回成功
  // ============================================================
  // 注意：不设置 Cookie 清除（因为根本没设置 Cookie）
  // 客户端应自行丢弃本地存储的 Access Token 和 Refresh Token
  ok(res, 'LOGOUT_OK');
});

// ============================================================
// GET /api/auth/me - 获取当前用户信息
// ============================================================

/**
 * 获取当前用户信息接口
 * 
 * 路由：GET /api/auth/me
 * 
 * 请求头（由 cryptoMiddleware 保护）：
 *   Authorization: Bearer <accessToken>
 * 
 * 响应格式（由 cryptoMiddleware 加密）：
 *   成功：{
 *     "id": "uuid-xxx",
 *     "email": "user@example.com",
 *     "role": "user",
 *     "wizardData": { ... }
 *   }
 *   失败：{ "error": "错误信息" }
 * 
 * 注意：
 *   - 此接口由 authMiddleware 保护，会自动验证 Access Token
 *   - 用户信息已由 authMiddleware 附加到 req.user
 */
router.get('/me', (req, res) => {
  // ============================================================
  // 1. 获取用户信息（由 authMiddleware 附加）
  // ============================================================
  const user = (req as any).user;
  
  if (!user) {
    return fail(res, 401, 'AUTH_UNAUTHENTICATED', 'Not authenticated');
  }

  // ============================================================
  // 2. 查询完整用户信息（包括 wizard_data）
  // ============================================================
  const userDb = new Database(USER_DB_PATH);
  const userRow = userDb.prepare(`
    SELECT id, email, name, role, wizard_data FROM users WHERE id = ?
  `).get(user.id) as any;
  userDb.close();
  
  if (!userRow) {
    return fail(res, 401, 'AUTH_USER_NOT_FOUND', 'User not found');
  }

  // ============================================================
  // 3. 返回用户信息
  // ============================================================
  ok(res, 'ME_OK', {
    id: userRow.id,
    email: userRow.email,
    name: userRow.name || '',
    role: userRow.role,
    wizardData: userRow.wizard_data ? JSON.parse(userRow.wizard_data) : null
  });
});

// ============================================================
// POST /api/auth/name - 修改当前用户的姓名
// ============================================================
/**
 * 修改当前账号的显示名。姓名不是登录凭据，登录仍用 email。
 * 请求体：{ name: string }
 * 响应：{ name: string }
 */
router.post('/name', (req, res) => {
  const user = (req as any).user;
  if (!user) {
    return fail(res, 401, 'AUTH_UNAUTHENTICATED', 'Not authenticated');
  }

  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!name) {
    return fail(res, 400, 'AUTH_NAME_REQUIRED', 'Name is required');
  }
  if (name.length > 50) {
    return fail(res, 400, 'AUTH_NAME_TOO_LONG', 'Name must be at most 50 characters');
  }

  const userDb = new Database(USER_DB_PATH);
  try {
    const result = userDb.prepare('UPDATE users SET name = ? WHERE id = ?').run(name, user.id);
    if (!result.changes) {
      return fail(res, 404, 'AUTH_USER_NOT_FOUND', 'User not found');
    }
    return ok(res, 'NAME_UPDATED', { name });
  } finally {
    userDb.close();
  }
});

// ============================================================
// POST /api/auth/change-password - 修改当前用户密码
// ============================================================

/**
 * 修改密码接口
 *
 * 路由：POST /api/auth/change-password
 *
 * 请求头（由 authMiddleware 保护）：
 *   Authorization: Bearer <accessToken>
 *
 * 请求体（已由 cryptoMiddleware 解密）：
 *   { "oldPassword": "旧密码", "newPassword": "新密码" }
 *
 * 响应格式（由 cryptoMiddleware 加密）：
 *   成功：{ "success": true }
 *   失败：{ "error": "错误信息" }
 *
 * 校验口径与 /register 保持一致：
 *   - 两个字段都不能为空        → 400
 *   - 新密码至少 6 位           → 400  （/register 就是这个下限）
 *   - 新密码不能与旧密码相同     → 400
 *
 * 注意：
 *   - 必须先校验旧密码：只靠 Bearer token 就允许改密，等于 token 一泄露
 *     就能永久接管账号
 *   - 不吊销已签发的 Refresh Token：多设备登录场景下把用户踢下线是反效果，
 *     Access Token 5 分钟自然过期
 */
router.post('/change-password', (req, res) => {
  const { oldPassword, newPassword } = req.body;

  // ============================================================
  // 1. 基础校验
  // ============================================================
  if (!oldPassword || !newPassword) {
    return fail(res, 400, 'AUTH_FIELDS_REQUIRED', 'Old and new password required');
  }

  // 与 /register 同一套强度口径（同一个函数，不重复实现）
  const weak = checkPasswordStrength(newPassword);
  if (weak) {
    return fail(res, 400, weak.code, weak.message);
  }

  if (oldPassword === newPassword) {
    return fail(res, 400, 'PASSWORD_SAME_AS_OLD', 'New password must differ from the old one');
  }

  // ============================================================
  // 2. 取当前用户（由 authMiddleware 附加）
  // ============================================================
  const user = (req as any).user;

  if (!user) {
    return fail(res, 401, 'AUTH_UNAUTHENTICATED', 'Not authenticated');
  }

  const userDb = new Database(USER_DB_PATH);
  const userRow = userDb.prepare(`
    SELECT id, password_hash FROM users WHERE id = ?
  `).get(user.id) as any;

  // ============================================================
  // 3. 校验旧密码
  // ============================================================
  if (!userRow || !bcrypt.compareSync(oldPassword, userRow.password_hash)) {
    // 这里不 close：交给下面的 finally，避免同一条路径关两次连接
    // 不区分"用户不存在"和"旧密码错"，避免泄露账号是否存在
    return fail(res, 400, 'PASSWORD_OLD_WRONG', 'Current password is incorrect');
  }

  // ============================================================
  // 4. 写入新密码（bcrypt 10 轮，与注册一致）
  // ============================================================
  try {
    const hash = bcrypt.hashSync(newPassword, 10);
    userDb.prepare(`UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ?`).run(hash, Math.floor(Date.now() / 1000), userRow.id);
    revokeAllRefreshTokens(userRow.id);
    logger.info(`Password changed for user ${userRow.id}`);
    void import('./websocketHandler.js')
      .then((m) => m.kickUserSessions(userRow.id, 'auth_lost'))
      .catch((err) => logger.warn({ err }, 'Failed to kick WS session after password change'));
    ok(res, 'PASSWORD_CHANGED');
  } catch (err: any) {
    logger.error(`Failed to change password for user ${userRow.id}: ${err?.message}`);
    fail(res, 500, 'PASSWORD_UPDATE_FAILED', 'Failed to update password');
  } finally {
    userDb.close();
  }
});

// ============================================================
// GET /api/auth/check-users - 检查是否有用户（用于首次启动）
// ============================================================

/**
 * 检查系统中是否有注册用户
 * 
 * 路由：GET /api/auth/check-users
 * 
 * 响应格式：
 *   成功：{ "hasUsers": true/false }
 * 
 * 用途：
 *   - 首次启动时判断是否需要显示注册页面
 *   - 如果没有任何用户，前端应引导用户注册管理员账号
 * 
 * 注意：
 *   - 此接口是公开的，不需要认证
 *   - 用于引导首次安装后的初始用户注册
 */
router.get('/check-users', (req, res) => {
  const userDb = new Database(USER_DB_PATH);
  const count = userDb.prepare('SELECT COUNT(*) as count FROM users').get() as any;
  userDb.close();
  ok(res, 'CHECK_USERS_OK', { hasUsers: count.count > 0 });
});

export default router;
