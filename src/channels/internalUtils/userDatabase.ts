/**
 * 用户数据库初始化模块
 * 负责创建 SQLite 数据库和表结构
 * 
 * 位置：internalUtils（不暴露给前端）
 */

import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import crypto from 'crypto';
import { logger } from '../../logger.js';
import { ensureAccountPolicySchema, ensureInitialAdminInvite, backfillInstanceAdmin } from './accountPolicy.js';

const STORE_DIR = process.env.STORE_DIR || path.join(process.cwd(), 'store');
const USER_DB_PATH = path.join(STORE_DIR, 'local-users.db');

/**
 * 初始化用户数据库
 * 创建 users 表和 refresh_tokens 表存储用户账号信息
 * 
 * users 表：存储用户基本信息
 *   - id: 用户唯一标识（UUID）
 *   - email: 用户邮箱，唯一索引
 *   - name: 用户姓名（账号显示名）
 *   - password_hash: bcrypt 加密的密码
 *   - role: 用户角色（user/admin）
 *   - created_at: 注册时间戳
 *   - init_step: 初始化向导进度（0-7）
 *   - wizard_data: 向导配置数据（JSON 字符串）
 * 
 * refresh_tokens 表：存储刷新令牌
 *   - id: 令牌唯一标识（UUID）
 *   - user_id: 所属用户 ID，外键关联 users(id)
 *   - token: 刷新令牌字符串（随机生成，唯一）
 *   - expires_at: 过期时间戳（毫秒）
 *   - revoked: 是否已撤销（0=有效，1=已撤销）
 *   - created_at: 创建时间戳
 * 
 * 索引：
 *   - idx_refresh_tokens_user_id: 按用户 ID 查询，用于撤销用户所有令牌
 *   - idx_refresh_tokens_token: 按令牌查询，用于验证令牌
 */
export function initUserDatabase(): void {
  // 确保存储目录存在
  if (!fs.existsSync(STORE_DIR)) {
    fs.mkdirSync(STORE_DIR, { recursive: true });
  }
  
  const userDb = new Database(USER_DB_PATH);
  
  // ============================================================
  // 1. 用户表 users
  // ============================================================
  userDb.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,                    -- 用户 UUID
      email TEXT UNIQUE,                      -- 邮箱，唯一
      name TEXT,                              -- 用户姓名（显示名）
      password_hash TEXT,                     -- bcrypt 加密的密码
      role TEXT DEFAULT 'user',               -- 角色：user / admin
      created_at INTEGER,                     -- 注册时间戳
      init_step INTEGER DEFAULT 0,            -- 初始化向导步骤（0-7）
      wizard_data TEXT                        -- 向导配置数据（JSON） 
   )
  `);

  // 个人版 App 账号：状态/实例管理员字段、邀请码表、实例初始化标记。
  ensureAccountPolicySchema(userDb);
  ensureInitialAdminInvite(userDb, STORE_DIR);
  try {
    const messagesDbPath = path.join(STORE_DIR, 'messages.db');
    if (fs.existsSync(messagesDbPath)) {
      const messagesDb = new Database(messagesDbPath, { readonly: true });
      const main = messagesDb.prepare('SELECT jid FROM registered_groups WHERE is_main = 1 LIMIT 1').get() as { jid?: string } | undefined;
      messagesDb.close();
      if (main?.jid) backfillInstanceAdmin(userDb, main.jid);
    }
  } catch (e) {
    logger.warn({ err: e }, '[UserDB] backfill instance admin failed');
  }

  // 兼容旧库：console 版会补 name 列；主程序先建库时也要有这一列
  try {
    const cols = (userDb.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>).map(c => c.name);
    if (!cols.includes('name')) userDb.exec('ALTER TABLE users ADD COLUMN name TEXT');
  } catch (e) {
    logger.warn({ err: e }, '[UserDB] add name column failed');
  }
  
  // ============================================================
  // 2. 刷新令牌表 refresh_tokens
  // ============================================================
  userDb.exec(`
    CREATE TABLE IF NOT EXISTS refresh_tokens (
      id TEXT PRIMARY KEY,                    -- 令牌 UUID
      user_id TEXT NOT NULL,                  -- 所属用户 ID
      token TEXT NOT NULL UNIQUE,             -- 刷新令牌字符串（随机生成）
      expires_at INTEGER NOT NULL,            -- 过期时间戳（毫秒）
      revoked INTEGER DEFAULT 0,              -- 是否已撤销：0=有效，1=已撤销
      created_at INTEGER NOT NULL,            -- 创建时间戳
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);
  
  // ============================================================
  // 3. 创建索引（提高查询性能）
  // ============================================================
  // 按用户 ID 查询所有令牌（用于撤销用户所有令牌）
  userDb.exec(`
    CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user_id 
    ON refresh_tokens(user_id)
  `);
  
  // 按令牌查询（用于验证令牌）
  userDb.exec(`
    CREATE INDEX IF NOT EXISTS idx_refresh_tokens_token 
    ON refresh_tokens(token)
  `);
  
  userDb.close();
  logger.info(`[UserDB] initialized: ${USER_DB_PATH}`);
}

// ============================================================
// 以下是 refresh_token 相关的辅助函数
// ============================================================

/**
 * 创建刷新令牌
 * 
 * 用户登录成功时调用，生成一个新的刷新令牌并存入数据库
 * 
 * @param userId - 用户 ID
 * @param token - 刷新令牌字符串（随机生成，如 crypto.randomBytes(64).toString('hex')）
 * @param expiresAt - 过期时间戳（毫秒），通常设置为 7 天后
 * 
 * @example
 * const token = crypto.randomBytes(64).toString('hex');
 * const expiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000;
 * createRefreshToken(user.id, token, expiresAt);
 */
export function createRefreshToken(userId: string, token: string, expiresAt: number): void {
  const userDb = new Database(USER_DB_PATH);
  const id = crypto.randomUUID();           // 生成唯一的令牌记录 ID
  const now = Date.now();                   // 当前时间戳
  
  userDb.prepare(`
    INSERT INTO refresh_tokens (id, user_id, token, expires_at, revoked, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, userId, token, expiresAt, 0, now);
  
  userDb.close();
}

/**
 * 验证刷新令牌是否有效
 * 
 * 当用户调用 /refresh 接口时，用此函数检查 Cookie 中的刷新令牌
 * 
 * @param token - 刷新令牌字符串
 * @returns 验证结果，包含用户 ID 和是否有效
 * 
 * @example
 * const { userId, valid } = validateRefreshToken(refreshToken);
 * if (valid) {
 *   // 生成新的 accessToken
 * } else {
 *   // 返回 401，需要重新登录
 * }
 */
export function validateRefreshToken(token: string): { userId: string; valid: boolean } {
  const userDb = new Database(USER_DB_PATH);
  // 查询令牌记录
  const row = userDb.prepare(`
    SELECT user_id, expires_at, revoked FROM refresh_tokens WHERE token = ?
  `).get(token) as { user_id: string; expires_at: number; revoked: number } | undefined;
  
  userDb.close();
  // 令牌不存在
  if (!row) {
    return { userId: '', valid: false };
  }
  
  // 检查是否有效：未撤销 且 未过期
  const isValid = row.revoked === 0 && row.expires_at > Date.now();
  return { userId: row.user_id, valid: isValid };
}

/**
 * 撤销用户的所有刷新令牌（单点登录用）
 * 
 * 当用户在新设备登录时，撤销该用户所有旧的刷新令牌
 * 这样旧设备下次刷新时会失败，需要重新登录
 * 
 * @param userId - 用户 ID
 * @param exceptToken - 可选，保留某个令牌不被撤销（通常是新登录生成的令牌）
 * 
 * @example
 * // 用户在新设备登录，撤销所有旧令牌
 * revokeAllRefreshTokens(user.id, newRefreshToken);
 * 
 * @example
 * // 用户手动登出，撤销所有令牌
 * revokeAllRefreshTokens(user.id);
 */
export function revokeAllRefreshTokens(userId: string, exceptToken?: string): void {
  const userDb = new Database(USER_DB_PATH);
  
  if (exceptToken) {
    // 撤销除 exceptToken 外的所有令牌
    userDb.prepare(`
      UPDATE refresh_tokens SET revoked = 1 
      WHERE user_id = ? AND token != ?
    `).run(userId, exceptToken);
  } else {
    // 撤销所有令牌
    userDb.prepare(`
      UPDATE refresh_tokens SET revoked = 1 WHERE user_id = ?
    `).run(userId);
  }
  
  userDb.close();
}

/**
 * 撤销单个刷新令牌
 * 
 * 用于用户手动登出时，撤销当前设备的刷新令牌
 * 
 * @param token - 要撤销的刷新令牌字符串
 * 
 * @example
 * // 用户点击登出按钮
 * revokeRefreshToken(refreshToken);
 */
export function revokeRefreshToken(token: string): void {
  const userDb = new Database(USER_DB_PATH);
  userDb.prepare(`UPDATE refresh_tokens SET revoked = 1 WHERE token = ?`).run(token);
  userDb.close();
}

/**
 * 清理过期的刷新令牌（可选，用于定时任务）
 * 
 * 删除所有已过期且已撤销的令牌，保持数据库整洁
 * 可以每小时调用一次
 * 
 * @returns 删除的记录数
 * 
 * @example
 * // 每小时执行一次
 * setInterval(() => {
 *   cleanupExpiredTokens();
 * }, 60 * 60 * 1000);
 */
export function cleanupExpiredTokens(): number {
  const userDb = new Database(USER_DB_PATH);
  const now = Date.now();
  
  // 删除已过期（expires_at < now）的令牌
  // 无论是否撤销，过期的都可以删
  const result = userDb.prepare(`
    DELETE FROM refresh_tokens WHERE expires_at < ?
  `).run(now);
  
  userDb.close();
  return result.changes;
}
