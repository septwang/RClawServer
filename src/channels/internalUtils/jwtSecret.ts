/**
 * JWT Secret 管理模块
 * 负责 JWT_SECRET 的生成、读取和保存
 * 
 * 位置：internalUtils（不暴露给前端）
 */

import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { logger } from '../../logger.js';

import { ENV_PATH, jwtSecretFromEnv } from '../../config.js';

/**
 * 获取 .env 文件中的值
 */
function getEnvValue(filePath: string, key: string): string | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const content = fs.readFileSync(filePath, 'utf8');
    const match = content.match(new RegExp(`^${key}=(.+)$`, 'm'));
    return match ? match[1].trim() : null;
  } catch {
    return null;
  }
}

/**
 * 更新 .env 文件中的值
 */
function updateEnvValue(filePath: string, key: string, value: string): void {
  let content = '';
  if (fs.existsSync(filePath)) {
    content = fs.readFileSync(filePath, 'utf8');
  }
  
  const lines = content.split('\n');
  let found = false;
  
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith(`${key}=`)) {
      lines[i] = `${key}=${value}`;
      found = true;
      break;
    }
  }
  
  if (!found) {
    lines.push(`${key}=${value}`);
  }
  
  fs.writeFileSync(filePath, lines.join('\n'));
}

/**
 * 确保 JWT_SECRET 存在
 * 用于用户登录认证的 Token 签名
 */
export function ensureJwtSecret(): string {
  // ★ 环境变量优先：设了就完全不碰 .env 文件（部署注入 / 测试固定值都走这条）★
  const fromEnv = jwtSecretFromEnv();
  if (fromEnv) return fromEnv;

  let jwtSecret = getEnvValue(ENV_PATH, 'JWT_SECRET');
  
  if (!jwtSecret) {
    jwtSecret = crypto.randomBytes(32).toString('hex');
    updateEnvValue(ENV_PATH, 'JWT_SECRET', jwtSecret);
    logger.info(`[JWT_SECRET] generated and saved to ${ENV_PATH}`);
  } else {
    logger.info(`[JWT_SECRET] loaded from ${ENV_PATH}`);
  }
  
  return jwtSecret;
}
