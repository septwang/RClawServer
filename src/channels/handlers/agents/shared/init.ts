// ============================================================================
// init.ts - Agent 初始化工具函数
// ============================================================================
// 职责：
//   1. 从请求中解析 JWT token，获取用户 ID
//   2. 提供共享的认证辅助函数，供 agents/index.ts 调用
// ============================================================================
//
// 注意：
//   - 这些是纯工具函数，不涉及 HTTP 路由
//   - 被 agents/index.ts 中的各个路由处理器调用
// ============================================================================

import fs from 'fs';
import path from 'path';
import jwt from 'jsonwebtoken';
import { logger } from '../../../../logger.js';

import { ENV_PATH, jwtSecretFromEnv } from '../../../../config.js';

/**
 * 获取 JWT Secret
 *
 * 从 .env 文件读取 JWT_SECRET，用于验证 Access Token
 *
 * @returns JWT Secret 字符串
 */
export function getJwtSecret(): string {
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

/**
 * 从请求中获取用户 ID
 *
 * 解析 Authorization header 中的 JWT token，提取用户 ID
 *
 * @param req - Express 请求对象
 * @returns 用户 ID，认证失败时返回 null
 *
 * 安全机制：
 *   - 验证 Authorization header 格式（必须是 "Bearer <token>" 格式）
 *   - 验证 token 不为空且为有效字符串
 *   - JWT 验证失败返回 null（不抛出异常）
 */
export function getUserIdFromRequest(req: any): string | null {
  const authHeader = req.headers.authorization;
  if (!authHeader) return null;

  // 验证 Authorization header 格式，必须是 "Bearer <token>" 格式
  const parts = authHeader.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer') {
    return null;
  }

  const token = parts[1];
  // 验证 token 不为空
  if (!token || typeof token !== 'string' || !token.trim()) {
    return null;
  }

  try {
    const secret = getJwtSecret();
    const decoded = jwt.verify(token, secret) as any;
    return decoded.id;
  } catch (err) {
    // JWT 验证失败，返回 null
    logger.debug({ err }, '[Auth] token verification failed');
    return null;
  }
}
