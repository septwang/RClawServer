// ★ 钩子要显式导入 ★：globals 没开，代码里用了 beforeEach/afterEach 却没导入 →
//   "beforeEach is not defined"
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { ensureJwtSecret } from '../../internalUtils/jwtSecret.js';

describe('JWT Secret', () => {
  // ★ 用 ENV_PATH 指的那份（vitest 已把它指到临时目录）★
  //   原来直接操作 <cwd>/.env：既会动仓库那份，又会跟并行跑的其他测试互相干扰
  //   （曾经害得 e2e 测试偶发 401：密钥文件正好被这个测试删/改的窗口撞上）
  const testEnvPath = path.join(process.cwd(), '.env.test');
  const originalEnvPath = process.env.ENV_PATH as string;
  let backupEnv: string | null = null;

  let savedEnvSecret: string | undefined;

  beforeEach(() => {
    // ★ 临时取消环境变量里的 JWT_SECRET ★
    //   代码里环境变量优先（部署/其他测试用），但本测试要验的正是【.env 文件】那条路
    savedEnvSecret = process.env.JWT_SECRET;
    delete process.env.JWT_SECRET;
    // 备份原 .env 文件
    if (fs.existsSync(originalEnvPath)) {
      backupEnv = fs.readFileSync(originalEnvPath, 'utf8');
    }
  });

  afterEach(() => {
    if (savedEnvSecret !== undefined) process.env.JWT_SECRET = savedEnvSecret;
    // 清理测试 .env 文件
    if (fs.existsSync(testEnvPath)) {
      fs.unlinkSync(testEnvPath);
    }
    // 恢复原 .env 文件
    if (backupEnv !== null) {
      fs.writeFileSync(originalEnvPath, backupEnv);
    } else if (fs.existsSync(originalEnvPath)) {
      fs.unlinkSync(originalEnvPath);
    }
  });

  it('should generate new jwt secret when not exists', () => {
    // 确保原文件不存在
    if (fs.existsSync(originalEnvPath)) {
      fs.unlinkSync(originalEnvPath);
    }
    
    const secret = ensureJwtSecret();
    expect(secret).toBeTruthy();
    expect(secret.length).toBe(64); // 32 bytes hex encoded
  });

  it('should read existing jwt secret from env file', () => {
    // 创建测试 .env 文件
    const testSecret = 'test-secret-1234567890abcdef1234567890abcdef';
    fs.writeFileSync(originalEnvPath, `JWT_SECRET=${testSecret}\n`);
    
    const secret = ensureJwtSecret();
    expect(secret).toBe(testSecret);
  });
});
