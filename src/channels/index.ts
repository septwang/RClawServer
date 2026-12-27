// ============================================================================
// index.ts - 主通道（HTTP + WebSocket）
// ============================================================================
// RClaw 主通道
// 提供 HTTP API + WebSocket 实时通信
//
// 架构说明：
// - HTTP 服务监听 127.0.0.1:3001（内部，不直接暴露）
// - WebSocket 服务监听 127.0.0.1:3004（内部，不直接暴露）
// - 隧道监听 0.0.0.0:3000（对外统一入口）
//
// 加密说明：
// - HTTP API：RSA + 签名（由 cryptoMiddleware 处理）
// - WebSocket：RSA 认证 + RSA 密钥交换 + AES 会话加密（由 websocketHandler 处理）
// ============================================================================

import { internalNotifyRouter } from './handlers/agents/manageAgent/index.js';
import express from 'express';
import http from 'http';
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { fileURLToPath } from 'url';
import { WebSocketServer, WebSocket } from 'ws';
import jwt from 'jsonwebtoken';
import cookieParser from 'cookie-parser';
import { registerChannel } from './registry.js';
import type { Channel, NewMessage } from '../types.js';
import type { ChannelOpts } from './registry.js';
import { logger } from '../logger.js';
import { initModelService, stopModelService } from './internalUtils/initModelService.js';
import { initBrowserService, stopBrowserService } from './internalUtils/initBrowserService.js';



// 隧道模块导入
import {
  startLanTunnel,
  stopLanTunnel,
  startCloudTunnel,
  stopCloudTunnel,
  getTunnelStatus
} from './internalUtils/tunnel.js';

// 配置管理导入
import { loadTunnelConfig, saveTunnelConfig, getDeviceId } from './internalUtils/config.js';

// 内部工具导入
import { ensureJwtSecret } from './internalUtils/jwtSecret.js';
import { initUserDatabase } from './internalUtils/userDatabase.js';
import { decryptRequest, encryptResponse } from './internalUtils/cryptoMiddleware.js';
import { initServerKeys } from './internalUtils/deviceKeys.js';

// 路由模块导入
import authRouter from './handlers/auth.js';
import systemRouter from './handlers/system.js';
import agentsRouter from './handlers/agents/index.js';
import pluginsRouter from './handlers/plugins.js';
import tokenRouter from './handlers/token.js';
import tasksRouter from './handlers/tasks.js';
import versionRouter from './handlers/version.js';
import modelRouter from "./handlers/model.js";
import deviceRouter from './handlers/device.js';
import templatesRouter from './handlers/templates.js';
import projectsRouter from './handlers/projects.js';
import accountInviteAuthorizationsRouter from './handlers/accountInviteAuthorizations.js';

// ============================================================================
// 路径常量
// ============================================================================

/** 当前文件的绝对路径（用于 ESM 模块） */
const __filename = fileURLToPath(import.meta.url);

/** 当前文件所在目录的绝对路径 */
const __dirname = path.dirname(__filename);

/** 环境变量文件路径（项目根目录下的 .env） */
import { ENV_PATH, jwtSecretFromEnv } from '../config.js';

// ============================================================================
// 端口配置
// ============================================================================

// ★ 三个端口都支持 env 覆盖 ★
//   默认值不变（生产行为不变）；测试要起自己的实例，必须避开正在跑的 3001/3004。
/** HTTP 服务内部端口（只监听 127.0.0.1，不对外暴露） */
const HTTP_INTERNAL_PORT = Number(process.env.HTTP_INTERNAL_PORT) || 3001;

/** WebSocket 服务内部端口（只监听 127.0.0.1，不对外暴露） */
const WS_INTERNAL_PORT = Number(process.env.WS_INTERNAL_PORT) || 3004;

/** 隧道对外端口（监听 0.0.0.0，对外暴露） */
const TUNNEL_EXTERNAL_PORT = Number(process.env.TUNNEL_EXTERNAL_PORT) || 3000;

// ============================================================================
// 初始化（同步执行）
// ============================================================================

/** 初始化用户数据库（SQLite，存储用户账号信息） */
initUserDatabase();

/** 确保 JWT_SECRET 存在（用于 token 签名） */
ensureJwtSecret();

/** 初始化服务器 RSA 密钥对（用于加密通信） */
initServerKeys();


// ============================================================================
// 辅助函数
// ============================================================================

/**
 * 获取 JWT Secret
 * 
 * 从 .env 文件读取 JWT_SECRET，用于验证 Access Token
 * 
 * @returns JWT Secret 字符串
 * 
 * 注意：
 *   - 此函数在启动时和每次需要时都会读取文件
 *   - Secret 在 ensureJwtSecret() 中已确保存在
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

// ============================================================================
// HttpChannel 类实现
// ============================================================================

/**
 * HTTP 通道类
 * 
 * 职责：
 *   1. 创建和配置 Express 应用
 *   2. 注册所有 HTTP 路由
 *   3. 管理 WebSocket 服务
 *   4. 管理隧道（局域网/云端）
 * 
 * 实现 Channel 接口，可被主程序统一管理
 */
class HttpChannel implements Channel {
  /** 通道名称，用于标识 */
  public name = 'http';
  
  /** HTTP 服务实例 */
  private server: http.Server | null = null;
  
  /** WebSocket 服务实例 */
  private wsServer: WebSocketServer | null = null;
  
  /** Express 应用实例 */
  private app: express.Application;
  
  /** 通道是否已连接（已启动） */
  private connected = false;

  /** 局域网隧道是否已开启 */
  private lanTunnelEnabled: boolean = false;
  
  /** 云端隧道是否已开启 */
  private cloudTunnelEnabled: boolean = false;

  /**
   * 构造函数
   * 
   * @param opts - 通道回调函数集合
   * @param opts.onMessage - 收到消息时的回调
   * @param opts.onChatMetadata - 聊天元数据更新时的回调
   * @param opts.registeredGroups - 获取已注册群组的函数
   * 
   * 说明：
   *   - 在构造函数中配置 Express 中间件和路由
   *   - 不在这里启动服务，等待 connect() 方法调用
   */
  constructor(private opts: ChannelOpts) {
    // 创建 Express 应用
    this.app = express();
    
    // 解析 JSON 请求体
    this.app.use(express.json());
    
    // 解析 Cookie
    this.app.use(cookieParser());

    // ============================================================
    // 健康检查接口（无需认证）
    // ============================================================
    /**
     * GET /health
     * 
     * 健康检查端点，用于 Connector 检测服务是否可用
     * 
     * @returns { status: 'ok', timestamp: number }
     * 
     * 注意：此接口不需要任何认证，是公开的
     */
    this.app.get('/health', (req, res) => {
      res.json({ status: 'ok', timestamp: Date.now() });
    });

    // ============================================================
    // JWT 认证中间件
    // ============================================================
    /**
     * JWT 认证中间件
     * 
     * 验证请求中的 Access Token
     * 
     * 公开路径（不需要认证）：
     *   - /health - 健康检查
     *   - /api/auth/login - 登录
     *   - /api/auth/register - 注册
     *   - /api/auth/refresh - 刷新 token
     *   - /api/auth/check-users - 检查是否有用户
     * 
     * API 请求认证：
     *   - 从 Authorization header 获取 token
     */
    const authMiddleware = (req: express.Request, res: express.Response, next: express.NextFunction) => {
      // 公开路径列表（不需要认证）
      const publicPaths = [
        '/health',
        '/api/version',
        '/api/auth/login',
        '/api/auth/register',
        '/api/auth/refresh',
        '/api/auth/check-users'
      ];

      // 公开路径直接放行
      if (publicPaths.includes(req.path)) {
        return next();
      }

      
      // ============================================================
      // API 请求认证
      // ============================================================
      // 从 Authorization header 获取 token
      const authHeader = req.headers.authorization;
      if (!authHeader) {
        return res.status(401).json({ error: 'Missing authorization header' });
      }

      // 格式：Bearer <token>
      const token = authHeader.split(' ')[1];
      if (!token) {
        return res.status(401).json({ error: 'Invalid token format' });
      }

      try {
        const secret = getJwtSecret();
        const decoded = jwt.verify(token, secret) as any;
        // 个人版：JWT 通过不代表账号还有效，立即回查账号状态，停用/删除立即封禁。
        try {
          const accountDbPath = path.join(process.env.STORE_DIR || path.join(process.cwd(), 'store'), 'local-users.db');
          const statusDb = new Database(accountDbPath, { readonly: true });
          const account = statusDb.prepare('SELECT status, password_changed_at FROM users WHERE id = ?').get(decoded.id) as { status?: string; password_changed_at?: number | null } | undefined;
          statusDb.close();
          if (!account) return res.status(401).json({ error: '账号不存在，请重新登录', code: 'AUTH_USER_NOT_FOUND' });
          if (account.status === 'disabled') return res.status(403).json({ error: '该账号已被停用', code: 'AUTH_ACCOUNT_DISABLED' });
          if (account.password_changed_at && Number(decoded.iat ?? 0) < Number(account.password_changed_at)) return res.status(401).json({ error: '密码已修改，请重新登录', code: 'AUTH_PASSWORD_CHANGED' });
        } catch (statusErr) {
          return res.status(503).json({ error: '无法校验账号状态，请稍后重试' });
        }
        (req as any).user = decoded;
        next();
      } catch (err: any) {
        // Token 过期
        if (err.name === 'TokenExpiredError') {
          return res.status(401).json({ error: 'Token expired' });
        }
        // Token 无效
        return res.status(401).json({ error: 'Invalid token' });
      }
    };

    // ============================================================
    // HTTP 路由配置（注意顺序很重要！）
    // ============================================================

    // 1. 密钥交换接口（明文，不加密，不需要认证）
    //    用于 Connector 首次握手，获取服务器公钥并注册设备公钥
    this.app.use('/api/device', deviceRouter);
    // ★Agent 内部通知（Python 建完 agent 回调）⇒ 必须在 decryptRequest 之前★
    //   Python 发的是明文 JSON ✓ 不走加密信封 ✓
    this.app.use('/api/internal', internalNotifyRouter);

    // ============================================================
    // 中台内部：账号停用 / 删除 / 改密后，立即踢掉已在线会话。
    // 这是独立进程之间的本地事件回调，不是轮询；必须放在 decrypt/auth 之前。
    // 鉴权：只允许 127.0.0.1，并校验用 JWT_SECRET 签的 scope=session_revoke 短期 token。
    // ============================================================
    this.app.post('/api/internal/session-revoke', async (req: express.Request, res: express.Response) => {
      const ip = String(req.ip || '').replace(/^::ffff:/, '');
      if (ip !== '127.0.0.1' && ip !== '::1') {
        return res.status(403).json({ error: 'internal only' });
      }
      const auth = String(req.headers.authorization || '');
      const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      const secret = getJwtSecret();
      if (!token || !secret) return res.status(401).json({ error: 'missing internal token' });
      let userId = '';
      try {
        const payload = jwt.verify(token, secret) as any;
        if (payload?.scope !== 'session_revoke' || typeof payload?.userId !== 'string' || !payload.userId) {
          return res.status(403).json({ error: 'invalid internal token' });
        }
        userId = payload.userId;
      } catch {
        return res.status(401).json({ error: 'invalid internal token' });
      }
      try {
        const { kickUserSessions } = await import('./handlers/websocketHandler.js');
        const kicked = kickUserSessions(userId, 'auth_lost');
        logger.info({ userId, kicked }, '[Internal] session revoke pushed');
        return res.json({ ok: true, kicked });
      } catch (err) {
        logger.error({ err, userId }, '[Internal] session revoke failed');
        return res.status(500).json({ error: 'session revoke failed' });
      }
    });


    // ============================================================
    // 中台内部：停用 / 删除账号前，给名下所有 Agent 发出停止按钮并等结束。
    // 与 session-revoke 同一条本地回环 + 短期 internal JWT；scope 分开，不能互用。
    // ============================================================
    this.app.post('/api/internal/account-stop-agents', async (req: express.Request, res: express.Response) => {
      const ip = String(req.ip || '').replace(/^::ffff:/, '');
      if (ip !== '127.0.0.1' && ip !== '::1') return res.status(403).json({ error: 'internal only' });
      const auth = String(req.headers.authorization || '');
      const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
      const secret = getJwtSecret();
      if (!token || !secret) return res.status(401).json({ error: 'missing internal token' });
      let userId = '';
      try {
        const payload = jwt.verify(token, secret) as any;
        if (payload?.scope !== 'account_stop' || typeof payload?.userId !== 'string' || !payload.userId) {
          return res.status(403).json({ error: 'invalid internal token' });
        }
        userId = payload.userId;
      } catch {
        return res.status(401).json({ error: 'invalid internal token' });
      }
      try {
        const { stopAccountAgents } = await import('../index.js');
        const result = await stopAccountAgents(userId);
        logger.info({ userId, ...result }, '[Internal] account agents stopped');
        if (result.failed.length > 0) return res.status(409).json({ ok: false, ...result });
        return res.json({ ok: true, ...result });
      } catch (err) {
        logger.error({ err, userId }, '[Internal] account agent stop failed');
        return res.status(500).json({ error: 'account agent stop failed' });
      }
    });

    // 2. 加密中间件（之后的所有请求都需要加密）
    //    自动解密请求体，加密响应体
    this.app.use(decryptRequest);
    this.app.use(encryptResponse);
    
    // 3. JWT 认证中间件（此时请求已经被解密了）
    this.app.use(authMiddleware);


    // 5. HTTP API 路由
    this.app.use('/api/auth', authRouter);        // 认证相关（登录/注册/刷新）
    this.app.use('/api/system', systemRouter);    // 系统相关（重置等）
    this.app.use('/api/agents', agentsRouter);    // Agent 管理
    this.app.use('/api/plugins', pluginsRouter);   // 插件管理
    this.app.use('/api/token', tokenRouter);       // Token 用量统计
    this.app.use('/api/tasks', tasksRouter);       // 定时任务管理
    this.app.use('/api/projects', projectsRouter); // Project 授权确认（邀请 / 所有权转移）
    this.app.use('/api/account-invite-authorizations', accountInviteAuthorizationsRouter); // 注册邀请码授权
    this.app.use('/api', versionRouter);           // 版本信息
    this.app.use("/api/models", modelRouter);      // 模型测试
    this.app.use('/api/templates', templatesRouter); // Agent 模版（只读）
  }

  // ============================================================
  // WebSocket 服务设置
  // ============================================================

  /**
   * 设置 WebSocket 服务（加密版本）
   * 
   * 职责：
   *   1. 创建 WebSocket 服务器（只监听本地 127.0.0.1）
   *   2. 动态导入 WebSocket 处理器
   *   3. 绑定连接、消息、关闭、错误事件
   * 
   * 注意：
   *   - WebSocket 服务不直接对外暴露，通过隧道转发
   *   - 所有消息都经过加密处理（由 websocketHandler 负责）
   */
  private setupWebSocket(): void {
    // 创建 WebSocket 服务器（只监听本地，不直接暴露给外部）
    this.wsServer = new WebSocketServer({ port: WS_INTERNAL_PORT, host: '127.0.0.1' });
    logger.info(`[WebSocket] internal service started, listening on ws://127.0.0.1:${WS_INTERNAL_PORT}`);

    // 动态导入 WebSocket 处理器（避免循环依赖）
    import('./handlers/websocketHandler.js').then((wsHandler) => {
      // ============================================================
      // 初始化业务处理器
      // 注册 message、get_agents 等消息类型的处理逻辑
      // ============================================================
      wsHandler.initHandlers(this);

      // ============================================================
      // 监听新连接
      // ============================================================
      this.wsServer!.on('connection', (ws, req) => {
        const clientIp = req.socket.remoteAddress?.replace('::ffff:', '') || '';
        logger.info(`[WebSocket] new connection: IP=${clientIp}`);

        // 消息处理（全部委托给加密处理器）
        // 支持的消息类型：
        //   - auth_encrypted: RSA 加密的认证信息
        //   - key_exchange: RSA 加密的 AES 密钥
        //   - encrypted_message: AES 加密的业务消息
        //   - ping: 心跳检测
        ws.on('message', async (data) => {
          await wsHandler.handleMessage(ws, data as Buffer);
        });

        // 连接关闭处理（清理会话）
        ws.on('close', () => {
          wsHandler.handleClose(ws);
        });

        // 错误处理
        ws.on('error', (error) => {
          wsHandler.handleError(ws, error);
        });
      });
    }).catch(err => {
      logger.error({ err }, '[WebSocket] failed to load handlers');
    });
  }

  // ============================================================
  // 隧道管理方法
  // ============================================================

  /**
   * 开启局域网隧道
   * 
   * 功能：监听 0.0.0.0:3000，允许局域网内其他设备访问
   * 
   * 使用场景：
   *   - 用户希望在局域网内通过 IP 访问 RClaw
   *   - 手机、平板等设备连接同一 WiFi 时使用
   * 
   * 注意：此方法会修改隧道状态，重复调用无效
   */
  enableLanTunnel(): void {
    if (!this.lanTunnelEnabled) {
      startLanTunnel();
      this.lanTunnelEnabled = true;
      logger.info('[Tunnel] LAN mode enabled');
    }
  }

  /**
   * 关闭局域网隧道
   * 
   * 功能：停止监听 0.0.0.0:3000，仅允许本机访问
   * 
   * 注意：此方法会修改隧道状态，重复调用无效
   */
  disableLanTunnel(): void {
    if (this.lanTunnelEnabled) {
      stopLanTunnel();
      this.lanTunnelEnabled = false;
      logger.info('[Tunnel] LAN mode disabled');
    }
  }

  /**
   * 开启云端隧道
   * 
   * 功能：连接到云端服务器，通过公网域名转发流量
   * 
   * 使用场景：
   *   - 用户希望从外网（互联网）访问 RClaw
   *   - 没有公网 IP 或不想配置端口转发时使用
   * 
   * @param apiKey - API Key（服务间认证，从配置读取）
   * @param deviceId - 设备唯一标识（用于云端识别设备）
   * 
   * 注意：此方法会修改隧道状态，重复调用无效
   */
  enableCloudTunnel(apiKey: string, deviceId: string): void {
    if (!this.cloudTunnelEnabled) {
      startCloudTunnel(apiKey, deviceId);
      this.cloudTunnelEnabled = true;
      logger.info('[Tunnel] cloud mode enabled');
    }
  }

  /**
   * 关闭云端隧道
   * 
   * 功能：断开与云端服务器的连接，停止公网转发
   * 
   * 注意：此方法会修改隧道状态，重复调用无效
   */
  disableCloudTunnel(): void {
    if (this.cloudTunnelEnabled) {
      stopCloudTunnel();
      this.cloudTunnelEnabled = false;
      logger.info('[Tunnel] cloud mode disabled');
    }
  }

  // ============================================================
  // 通道生命周期方法（实现 Channel 接口）
  // ============================================================

  /**
   * 启动通道
   * 
   * 流程：
   *   1. 启动 HTTP 服务（监听 127.0.0.1:3001）
   *   2. 启动 WebSocket 服务（监听 127.0.0.1:3004）
   *   3. 加载隧道配置
   *   4. 根据配置开启隧道（局域网/云端）
   * 
   * @returns Promise<void>
   * 
   * 注意：
   *   - HTTP 和 WebSocket 服务只监听本地，不直接对外暴露
   *   - 对外访问通过隧道（端口 3000）转发
   *   - 如果端口被占用，会抛出异常
   */
  async connect(): Promise<void> {

     // 0. 初始化向量服务和浏览器服务
    await initBrowserService();
    logger.info('[BROWSER] browser service started');
    await initModelService();
    logger.info('[VECTOR] vector service started');

     // 兜底：异常崩溃时清理子进程
    process.on('exit', () => {
      stopBrowserService();
      logger.info('[BROWSER] browser service stopped');
      stopModelService();
      logger.info('[VECTOR] vector service stopped');
    });

    // 1. 启动 HTTP 服务（只监听本地）
    this.server = http.createServer(this.app);

    await new Promise<void>((resolve) => {
      this.server!.listen(HTTP_INTERNAL_PORT, '127.0.0.1', () => {
        logger.info(`[channel] HTTP internal service started, listening on http://127.0.0.1:${HTTP_INTERNAL_PORT}`);
        resolve();
      });
    });

    // 2. 启动 WebSocket 服务（只监听本地）
    this.setupWebSocket();

    // 3. 加载隧道配置
    const config = loadTunnelConfig();
    
    logger.info(`[Config] loading tunnel config: ${JSON.stringify({
      lanEnabled: config.lanEnabled,
      cloudEnabled: config.cloudEnabled,
      hasApiKey: !!config.apiKey
    })}`);

    // 4. 根据配置开启隧道
    if (config.lanEnabled) {
      this.enableLanTunnel();
    }

    if (config.cloudEnabled && config.apiKey) {
      const deviceId = getDeviceId();
      this.enableCloudTunnel(config.apiKey, deviceId);
    }

    this.connected = true;
    logger.info(`[channel] HTTP channel started`);
    logger.info(`[channel] external access addresses:`);
    logger.info(`  local access: http://127.0.0.1:${TUNNEL_EXTERNAL_PORT}`);
    logger.info(`  cloud forwarding: ${config.cloudEnabled && config.apiKey ? 'enabled' : 'disabled (API Key required)'}`);
  }

  /**
   * 关闭通道
   * 
   * 流程：
   *   1. 关闭局域网隧道（如果已开启）
   *   2. 关闭云端隧道（如果已开启）
   *   3. 关闭 WebSocket 服务
   *   4. 关闭 HTTP 服务
   * 
   * @returns Promise<void>
   * 
   * 注意：此方法会等待所有服务关闭后才 resolve
   */
  async disconnect(): Promise<void> {
    
    return new Promise((resolve) => {
      // 0. 关闭向量服务和浏览器服务
      stopBrowserService();
      logger.info('[BROWSER] browser service stopped');
      stopModelService();
      logger.info('[VECTOR] vector service stopped');
      
      // 关闭隧道
      if (this.lanTunnelEnabled) {
        this.disableLanTunnel();
      }
      if (this.cloudTunnelEnabled) {
        this.disableCloudTunnel();
      }
      
      // 关闭 WebSocket 服务
      if (this.wsServer) {
        this.wsServer.close();
      }
      
      // 关闭 HTTP 服务
      if (this.server) {
        this.server.close(() => {
          this.connected = false;
          logger.info('[channel] HTTP channel closed');
          resolve();
        });
      } else {
        resolve();
      }
    });
  }

  /**
   * 检查通道是否已连接
   * 
   * @returns true = 已连接，false = 未连接
   */
  isConnected(): boolean { 
    return this.connected; 
  }

  /**
   * 检查是否拥有某个 JID（群组/会话）
   * 
   * HTTP 通道是所有 JID 的默认处理器
   * 当没有其他通道认领某个 JID 时，由 HTTP 通道处理
   * 
   * @param jid - 群组/会话 ID
   * @returns 始终返回 true（HTTP 通道作为默认通道）
   */
  ownsJid(jid: string): boolean { 
    return true; 
  }

  // ============================================================
  // 消息推送（服务器 → 客户端）
  // ============================================================
  // 注意：WebSocket 会话管理已迁移到 websocketHandler.ts
  // 这里只需要调用 handler 中的 sendToAgent 方法即可
  // ============================================================

  /**
   * 向客户端推送消息
   * 
   * 流程：
   *   1. 根据 jid 查找所属用户 ID
   *   2. 根据用户 ID 找到活跃的 WebSocket 连接
   *   3. 用 AES 加密消息并发送
   * 
   * @param jid - Agent ID（用于查找所属用户）
   * @param text - 消息内容（可能包含 [IMAGE]、[FILE] 等特殊标记）
   * @returns Promise<void>
   * 
   * 注意：
   *   - 此方法由主程序调度器调用
   *   - 如果用户不在线，消息会被丢弃（记录警告）
   */
  async sendMessage(data: {
      type: string;
      id: string;
      to: string;
      items: Array<{
        content: string;
        caption?: string;
        text?: string;
       }>;
      timestamp: number;
      groupFolder: string;
      project_id?: string;
      state?: Record<string, any>;   // ★type:'state' 时的状态本体 ✓ 见 types.ts 注释 ✓
  }): Promise<void> {
      try {
          const wsHandler = await import('./handlers/websocketHandler.js');
          const success = await wsHandler.sendToAgent(data);
          
          if (success) {
              logger.info(`[channel] message pushed: to=${data.to}, type=${data.type}`);
          } else {
              logger.warn(`[channel] message push failed: to=${data.to} (the user may be offline)`);
          }
      } catch (err) {
          logger.error({ err, jid: data.to }, '[channel] send message error');
      }
  }
}

// ============================================================================
// 注册通道
// ============================================================================

/**
 * 注册 HTTP 通道到通道注册表
 * 
 * 主程序启动时会调用此函数，获取 HttpChannel 实例
 * 
 * @param opts - 通道回调函数集合
 * @returns HttpChannel 实例
 */
registerChannel('http', (opts: ChannelOpts) => {
  logger.info('🚀 registering HTTPS channel...');
  return new HttpChannel(opts);
});
