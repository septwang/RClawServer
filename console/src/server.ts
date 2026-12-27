/**
 * ============================================================
 * index.ts - 数据中台服务入口
 * ============================================================
 *
 * 一个**独立进程**，与 RClaw 实例（Node 主程序 + ModelIPCService）并行运行：
 *
 *   ┌────────────────────────── RClaw-saas-mac/ ──────────────────────────┐
 *   │  .env            ← 本中台**读写**它（DASHSCOPE_API_KEY）             │
 *   │  src/            ← RClaw 主程序（不动）                              │
 *   │  ModelIPCService/← 模型服务（读 .env）                               │
 *   │  console/        ← 本中台（独立进程、独立端口、独立 SQLite）          │
 *   └─────────────────────────────────────────────────────────────────────┘
 *
 * 端口分工（默认值，均可改）：
 *   3000  RClaw 隧道（对外）
 *   3001  RClaw HTTP（内部）
 *   3004  RClaw WebSocket（内部）
 *   8443  本中台（HTTP 或 HTTPS）
 */

import fs from 'fs';
import http from 'http';
import https from 'https';
import path from 'path';
import express from 'express';
import cookieParser from 'cookie-parser';

import { config } from './config.js';
import { initDb, DB_PATH } from './db.js';
import { requireAuth, requireRole } from './auth.js';
import authRouter from './routes/auth.js';
import consoleRouter from './routes/console.js';
import instanceRouter from './routes/instance.js';

const PUBLIC_DIR = path.join(config.paths.consoleDir, 'public');

function main(): void {
  // ----------------------------------------------------------
  // 1. 数据层
  // ----------------------------------------------------------
  initDb();

  // ----------------------------------------------------------
  // 2. 应用
  // ----------------------------------------------------------
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));
  app.use(cookieParser());

  // ----------------------------------------------------------
  // 3. 健康检查（公开）
  // ----------------------------------------------------------
  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      service: 'rclaw-console',
      tls: !!config.tls,
      projectRoot: config.paths.projectRoot,
      instanceEnv: config.paths.instanceEnv,
      instanceEnvExists: fs.existsSync(config.paths.instanceEnv),
    });
  });

  // ----------------------------------------------------------
  // 4. 静态页面（公开：只是 HTML/JS，不含任何数据）
  // ----------------------------------------------------------
  if (!fs.existsSync(PUBLIC_DIR)) {
    console.warn(`[警告] 前端目录不存在: ${PUBLIC_DIR}（页面将无法访问）`);
  }
  app.use(express.static(PUBLIC_DIR, { index: false }));

  // 根路径跳登录页
  app.get('/', (_req, res) => {
    res.redirect('/login.html');
  });

  // 旧地址兼容（个人版首页原名 company.html）
  app.get('/company.html', (_req, res) => {
    res.redirect('/console.html');
  });

  // ----------------------------------------------------------
  // 5. 接口
  // ----------------------------------------------------------
  // ============================================================
  // 个人中台：只有一个角色 —— 拥有主 Agent 的主账号（owner）
  // ============================================================
  app.use('/api/auth', authRouter);
  app.use('/api/console', requireAuth, requireRole('owner'), consoleRouter);
  app.use('/api/instance', requireAuth, requireRole('owner'), instanceRouter);

  // 404（仅对 /api 前缀返回 JSON，其余返回简单文本）
  app.use((req, res) => {
    if (req.path.startsWith('/api/')) {
      res.status(404).json({ error: '接口不存在' });
    } else {
      res.status(404).send('Not Found');
    }
  });

  // 兜底错误处理：绝不把堆栈吐给前端
  app.use(
    (
      err: Error,
      _req: express.Request,
      res: express.Response,
      _next: express.NextFunction,
    ) => {
      // body-parser 的 JSON 解析失败是**客户端**问题，应该 400。
      // 而且它发生在鉴权中间件之前，所以这里必须自己判，
      // 否则一个畸形的请求体会被报成 500（看起来像服务端故障）。
      if (err instanceof SyntaxError && 'body' in err) {
        res.status(400).json({ error: '请求体不是合法 JSON' });
        return;
      }
      console.error('[未捕获错误]', err);
      res.status(500).json({ error: '服务器内部错误' });
    },
  );

  // ----------------------------------------------------------
  // 6. 启动
  // ----------------------------------------------------------
  const server = config.tls
    ? https.createServer(
        {
          cert: fs.readFileSync(config.tls.cert),
          key: fs.readFileSync(config.tls.key),
        },
        app,
      )
    : http.createServer(app);

  const scheme = config.tls ? 'https' : 'http';

  server.listen(config.port, config.bindHost, () => {
    console.log('');
    console.log('='.repeat(64));
    console.log('  RClaw 数据中台已启动');
    console.log('='.repeat(64));
    console.log(`  监听        : ${scheme}://${config.bindHost}:${config.port}`);
    console.log(`  中台目录    : ${config.paths.consoleDir}`);
    console.log(`  RClaw 实例  : ${config.paths.projectRoot}`);
    console.log(`  实例 .env   : ${config.paths.instanceEnv}`);
    console.log(`  中台数据库  : ${DB_PATH}`);
    console.log(`  充值跳转    : ${config.rechargeUrl}`);
    console.log('='.repeat(64));

    if (!config.tls) {
      console.log('');
      console.log('  ⚠️  当前以 HTTP 运行，登录 Cookie 与密码是明文的。');
      console.log('     生产环境请二选一：');
      console.log('       1) 在 console/.env 里配置 TLS_CERT / TLS_KEY 启用 HTTPS');
      console.log('       2) 放在 nginx / Caddy 后面由反向代理终结 TLS');
      console.log('');
    }
    if (!fs.existsSync(config.paths.instanceEnv)) {
      console.log(`  ⚠️  未找到实例 .env: ${config.paths.instanceEnv}`);
      console.log('     "更换 API Key" 首次使用时会自动创建该文件。');
      console.log('');
    }
  });

  // 优雅退出
  const shutdown = (signal: string) => {
    console.log(`\n[${signal}] 正在关闭数据中台...`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main();
