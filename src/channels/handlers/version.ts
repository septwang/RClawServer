// ============================================================================
// version.ts - 版本信息路由
// ============================================================================
// 职责：
//   1. 获取 RClaw 系统版本信息
//   2. 获取版本号、版本类型、构建日期
//   3. 获取运行时环境信息（Node.js 版本、Docker 版本）
// ============================================================================
//
// 版本说明：
//   - 版本号从 package.json 读取
//   - 版本类型：community（社区版）或 pro（专业版）
//   - 构建日期：编译时的 ISO 时间戳
//
// 用途：
//   - 前端显示版本信息
//   - 检查更新
//   - 问题排查时确认版本
// ============================================================================

import { Router } from 'express';
import fs from 'fs';
import path from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';
import { versionContainer } from '../../container-runtime.js';

const router = Router();
const execAsync = promisify(exec);

// ============================================================================
// GET /api/version - 获取版本信息
// ============================================================================

/**
 * 获取系统版本信息
 * 
 * 路由：GET /api/version
 * 
 * 响应格式：
 *   {
 *     "version": "1.2.3",
 *     "edition": "community",
 *     "buildDate": "2024-01-15T10:30:00.000Z",
 *     "node": "v20.10.0",
 *     "container": "Container version 1.0.0"
 *   }
 * 
 * 字段说明：
 *   - version: RClaw 版本号（从 package.json 读取）
 *   - edition: 版本类型（community / pro）
 *   - buildDate: 构建日期（环境变量 BUILD_DATE，否则为当前时间）
 *   - node: Node.js 运行时版本
 *   - container: container 版本（如果安装了 Docker）
 * 
 * 用途：
 *   - 前端显示版本信息
 *   - API 兼容性检查
 *   - 问题反馈时提供版本信息
 * 
 * 注意：
 *   - 此接口是公开的，不需要认证
 *   - container 版本信息可能为空字符串（未安装 container）
 */
router.get('/version', async (req, res) => {
  // ============================================================
  // 1. 读取 package.json 获取版本号
  // ============================================================
  const packagePath = path.join(process.cwd(), 'package.json');
  let version = '1.0.0';
  let edition = process.env.EDITION === 'pro' ? 'pro' : 'community';
  let containerVersion = 'unknown';
  
  try {
    const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
    version = pkg.version || '1.0.0';
  } catch (err) {
    console.error('Failed to read package.json', err);
  }
  
    // ============================================================
  // 2. 获取 container 版本
  // ============================================================
  try {
    const dockerResult = await execAsync(versionContainer());
    containerVersion = dockerResult.stdout.trim();
  } catch (err) {
    // container 未安装，保持默认值
    containerVersion = 'not installed';
  }
  // ============================================================
  // 3. 返回版本信息
  // ============================================================
  res.json({
    version,
    edition,
    buildDate: process.env.BUILD_DATE || new Date().toISOString(),
    node: process.version,
    container: containerVersion

  });
});

export default router;
