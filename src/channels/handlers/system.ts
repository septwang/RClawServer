/**
 * 系统管理模块
 * 
 * 提供系统级操作接口，主要用于系统重置功能
 * 
 * 功能：
 * - 系统重置：清空所有数据、重新生成密钥、恢复出厂状态
 * 
 * 安全特性：
 * - 只有主 Agent 拥有者可以执行重置
 * - 需要验证邮箱和密码
 * - 重置后所有设备需要重新连接
 * 
 * 重置清理范围：
 * - 消息数据库 (messages.db)
 * - 用户数据库 (local-users.db)
 * - Agent 目录 (groups/)
 * - IPC 通信目录 (data/ipc/)
 * - 会话记录目录 (data/sessions/)
 * - 密钥目录 (keys/) - 删除后重新生成
 * 
 * 注意：
 * - 重置操作不可逆，执行前应确认用户权限
 * - 重置后 Connector 需要重新握手（自动重连）
 */

import { Router } from 'express';
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import bcrypt from 'bcrypt';
import { logger } from '../../logger.js';
import { initServerKeys } from '../internalUtils/deviceKeys.js';

const router = Router();

// ============================================================
// 路径常量
// ============================================================

/** 存储目录路径（存放数据库文件） */
const STORE_DIR = process.env.STORE_DIR || path.join(process.cwd(), 'store');

/** 主程序消息数据库路径（存储聊天记录、群组、任务等） */
const DB_PATH = path.join(STORE_DIR, 'messages.db');

/** 用户数据库路径（存储用户账号、wizard_data 等） */
const USER_DB_PATH = path.join(STORE_DIR, 'local-users.db');

/** Agent 工作区目录（存放每个 Agent 的配置、文件、向量库等） */
const GROUPS_DIR = process.env.GROUPS_DIR || path.join(process.cwd(), 'groups');

/** 数据目录（存放 IPC 通信和会话记录） */
const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');

/** 密钥目录（存放服务器 RSA 密钥对和设备注册表） */
const KEYS_DIR = path.join(process.cwd(), 'keys');

// ============================================================
// POST /api/system/reset - 系统重置
// ============================================================

/**
 * 系统重置接口
 * 
 * 路由：POST /api/system/reset
 * 
 * 请求体格式：
 *   {
 *     "email": "admin@example.com",    // 管理员邮箱
 *     "password": "123456"              // 管理员密码
 *   }
 * 
 * 响应格式：
 *   成功：{ "success": true, "message": "系统已完全重置，密钥已重新生成" }
 *   失败：{ "error": "错误信息" }
 * 
 * 权限要求：
 *   - 只有拥有主 Agent 的用户可以执行重置
 *   - 需要验证邮箱和密码
 * 
 * 重置流程：
 *   1. 验证用户身份和权限
 *   2. 清空消息数据库 (messages.db)
 *   3. 清空用户数据库 (local-users.db)
 *   4. 清空 groups 目录（所有 Agent 数据）
 *   5. 清空 IPC 目录（进程间通信文件）
 *   6. 清空 sessions 目录（会话记录）
 *   7. 删除并重新生成密钥目录（服务器密钥对 + 设备注册表）
 * 
 * 重置后影响：
 *   - 所有用户账号被删除
 *   - 所有 Agent 被删除
 *   - 所有设备公钥被清除
 *   - 服务器密钥对更新
 *   - Connector 需要重新握手并重新注册设备
 *   - 需要重新创建管理员账号
 * 
 * 注意：
 *   - 此操作不可逆，执行前应二次确认
 *   - 重置过程中会断开所有活跃连接
 *   - 重置完成后 Connector 会自动重连（需实现自动重连逻辑）
 */
router.post('/reset', (req, res) => {
  const { email, password } = req.body;
  
  // ============================================================
  // 1. 参数验证
  // ============================================================
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password required' });
  }
  
  try {
    // ============================================================
    // 2. 验证用户身份和权限
    // ============================================================
    const userDb = new Database(USER_DB_PATH);
    let user: any;
    try {
      user = userDb.prepare('SELECT * FROM users WHERE email = ?').get(email) as any;
    } finally {
      userDb.close();
    }

    // 用户不存在或密码错误，记录失败尝试
    if (!user || !bcrypt.compareSync(password, user.password_hash)) {
      logger.warn({ email }, '[Reset] authentication failed: email does not exist or password is incorrect');
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    // 检查该用户是否拥有主 Agent（只有主 Agent 拥有者才能重置系统）
    const wizardData = user.wizard_data ? JSON.parse(user.wizard_data) : { agents: {} };
    const hasMainAgent = Object.values(wizardData.agents || {}).some((a: any) => a.isMain === true);

    if (!hasMainAgent) {
      logger.warn({ email }, '[Reset] insufficient permission: the user does not own the main Agent');
      return res.status(403).json({ error: 'Only main agent owner can reset the system' });
    }
    
    // ============================================================
    // 3. 清空消息数据库 (messages.db)
    // ============================================================
    // messages.db 包含：
    //   - chats: 聊天会话
    //   - messages: 聊天消息
    //   - sessions: 会话记录
    //   - scheduled_tasks: 定时任务
    //   - task_run_logs: 任务执行日志
    //   - registered_groups: 已注册的 Agent 群组
    //   - router_state: 路由状态
    const db = new Database(DB_PATH);
    try {
      db.exec('DELETE FROM task_run_logs');
      db.exec('DELETE FROM scheduled_tasks');
      db.exec('DELETE FROM messages');
      db.exec('DELETE FROM sessions');
      db.exec('DELETE FROM chats');
      db.exec('DELETE FROM registered_groups');
      db.exec('DELETE FROM router_state');
    } finally {
      db.close();
    }
    logger.info('[Reset] main program database cleared');
    
    // ============================================================
    // 4. 清空用户数据库 (local-users.db)
    // ============================================================
    // local-users.db 包含：
    //   - users: 用户账号、密码、角色、wizard_data 等
    //   - refresh_tokens: 刷新令牌
    if (fs.existsSync(USER_DB_PATH)) {
      const userDb2 = new Database(USER_DB_PATH);
      try {
        userDb2.exec('DELETE FROM users');
      } finally {
        userDb2.close();
      }
      logger.info('[Reset] user database cleared');
    }
    
    // ============================================================
    // 5. 清空 groups 目录（所有 Agent 数据）
    // ============================================================
    // groups/{jid}/ 包含：
    //   - .env: Agent 配置
    //   - CLAUDE.md, MEMORY.md, RULES.md, SOUL.md: Agent 定义文件
    //   - TOOLS.md: 工具描述
    //   - memory.lance/: 向量数据库
    //   - media/: 媒体文件
    //   - sessions/: 会话记录
    //   - logs/: 日志文件
    //   - plugins/: 插件（工具、模型）
    if (fs.existsSync(GROUPS_DIR)) {
      const items = fs.readdirSync(GROUPS_DIR);
      for (const item of items) {
        const fullPath = path.join(GROUPS_DIR, item);
        try {
          fs.rmSync(fullPath, { recursive: true, force: true });
        } catch (err) {
          logger.warn({ err, path: fullPath }, '[Reset] deletion failed, continuing');
        }
      }
      // 重新创建空的 groups 目录
      fs.mkdirSync(GROUPS_DIR, { recursive: true });
      logger.info('[Reset] groups directory cleared');
    }
    
    // ============================================================
    // 6. 清空 IPC 目录
    // ============================================================
    // data/ipc/ 存放进程间通信的 socket 文件
    const ipcDir = path.join(DATA_DIR, 'ipc');
    if (fs.existsSync(ipcDir)) {
      const items = fs.readdirSync(ipcDir);
      for (const item of items) {
        const fullPath = path.join(ipcDir, item);
        try {
          fs.rmSync(fullPath, { recursive: true, force: true });
        } catch (err) {
          logger.warn({ err, path: fullPath }, '[Reset] deletion failed, continuing');
        }
      }
      fs.mkdirSync(ipcDir, { recursive: true });
      logger.info('[Reset] IPC directory cleared');
    }
    
    // ============================================================
    // 7. 清空 sessions 目录
    // ============================================================
    // data/sessions/ 存放 WebSocket 会话记录
    const sessionsDir = path.join(DATA_DIR, 'sessions');
    if (fs.existsSync(sessionsDir)) {
      const items = fs.readdirSync(sessionsDir);
      for (const item of items) {
        const fullPath = path.join(sessionsDir, item);
        try {
          fs.rmSync(fullPath, { recursive: true, force: true });
        } catch (err) {
          logger.warn({ err, path: fullPath }, '[Reset] deletion failed, continuing');
        }
      }
      fs.mkdirSync(sessionsDir, { recursive: true });
      logger.info('[Reset] sessions directory cleared');
    }
    
    // ============================================================
    // 8. 删除并重新生成密钥目录
    // ============================================================
    // keys/ 目录包含：
    //   - server_private.pem: 服务器 RSA 私钥（用于解密客户端请求）
    //   - server_public.pem: 服务器 RSA 公钥（分发给客户端）
    //   - devices.json: 设备注册表（device_id → 设备公钥映射）
    // 
    // 为什么要删除并重新生成？
    //   - 确保重置后所有旧设备无法继续通信
    //   - 防止已泄露的私钥继续被使用
    //   - 实现真正的"出厂设置"
    if (fs.existsSync(KEYS_DIR)) {
      fs.rmSync(KEYS_DIR, { recursive: true, force: true });
      logger.info('[Reset] keys directory deleted');
    }
    
    // 重新创建 keys 目录
    fs.mkdirSync(KEYS_DIR, { recursive: true });
    
    // 重新生成服务器 RSA 密钥对
    // initServerKeys() 会检查密钥文件是否存在，不存在则生成新的
    // 由于我们刚删除了整个目录，这里会生成全新的密钥对
    initServerKeys();
    logger.info('[Reset] server key pair regenerated');
    
    // ============================================================
    // 9. 返回成功响应
    // ============================================================
    logger.info(`[Reset] system reset, executed by: ${email}`);
    res.json({ 
      success: true, 
      message: '系统已完全重置，密钥已重新生成，请重启 Connector 或等待自动重连'
    });
    
  } catch (err: any) {
    // 捕获所有未预期的错误
    logger.error({ err }, '[Reset] reset failed');
    res.status(500).json({ error: err.message });
  }
});

export default router;
