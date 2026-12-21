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

import { config, ensureInternalKey } from './config.js';
import { initAccountOnly, seedSuperadmin, DB_PATH } from './db.js';
import { bindOrphanAgentsToSuperadmin } from './mp-agent.js';
import { requireAuth, requireRole } from './auth.js';
import { requireConsoleSession, requirePrincipal } from './mp-agent.js';
import authRouter from './routes/auth.js';
import superadminRouter from './routes/superadmin.js';
import companyRouter from './routes/company.js';
import employeeRouter from './routes/employee.js';
import instanceRouter from './routes/instance.js';
import mpAgentsRouter from './routes/mp-agents.js';
import mpObservabilityRouter from './routes/mp-observability.js';
import mpInternalRouter from './routes/mp-internal.js';

const PUBLIC_DIR = path.join(config.paths.consoleDir, 'public');

function main(): void {
  // ----------------------------------------------------------
  // 1. 数据层
  // ----------------------------------------------------------
  // 基座没有业务表：只初始化账号库，不创建 console.db
  initAccountOnly();
  seedSuperadmin();
  // 主程序 ↔ 中台的共享密钥：没配就自动生成并写进两边 .env
  ensureInternalKey();
  // ⚠️ 基座没有业务表：账号 / 令牌 / 设置 / 审计 都在账号库（local-users.db），
  //    mp_agent_token 等三张表由 account-db.ts 的 ensureSchema 建好。

  // P2：接口权限生效前，把没归属账号的 Agent 令牌先绑到超管，避免现有 Agent 全挂
  const bound = bindOrphanAgentsToSuperadmin();
  if (bound) console.log(`[账号] 已把 ${bound} 个未归属的 Agent 令牌绑到超管`);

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

  // ----------------------------------------------------------
  // 5. 接口
  // ----------------------------------------------------------
  // ============================================================
  // 权限边界（本服务最关键的约束，改这里要格外小心）
  // ============================================================
  //
  //   /api/auth     公开（登录/登出）+ /me（任意已登录角色）
  //   /api/admin    super_admin    —— 公司信息、分配公司管理员、审计日志
  //   /api/company  company_admin  —— API Key、员工管理、阿里云链接
  //   /api/employee employee       —— 只能读自己的账号信息
  //   /api/instance super_admin / company_admin —— 实例状态、重启
  //
  // 门禁**必须挂在路由挂载处**，不能只靠 handler 内部判断：
  //   漏判一个 handler 就是一个越权漏洞；挂在这里则整组一次性覆盖。
  //   员工访问 /api/company/* 会在进 handler 之前就拿到 403。
  app.use('/api/auth', authRouter);

  // ============================================================
  // ⚠️ 安全边界：以下四组管理路由**显式拒绝 agent 令牌**
  // ============================================================
  //   requireConsoleSession 拒绝 mp_ 开头的令牌，并把登录态填进 req.user，
  //   之后 requireAuth / requireRole 照常接力（它们会回库复核状态）。
  //
  //   没有这一层会怎样：一枚"只能记单"的 agent 令牌，
  //   可以直接打 /api/company/api-key 把百炼密钥换掉 ——
  //   从"能记单"跳到"能接管实例"，是整套系统里最严重的越权路径。
  app.use(
    '/api/admin',
    requireConsoleSession,
    requireAuth,
    requireRole('super_admin'),
    superadminRouter,
  );
  app.use(
    '/api/company',
    requireConsoleSession,
    requireAuth,
    requireRole('company_admin'),
    companyRouter,
  );
  app.use(
    '/api/employee',
    requireConsoleSession,
    requireAuth,
    requireRole('employee'),
    employeeRouter,
  );
  // 实例状态与重启：超管 + 公司管理员（换 Key 的人要能自己重启）
  app.use(
    '/api/instance',
    requireConsoleSession,
    requireAuth,
    requireRole('super_admin', 'company_admin'),
    instanceRouter,
  );

  // ============================================================
  // 菜场数据中台（业务接口）
  // ============================================================
  //   门禁在**挂载处**一刀切，不在每个 handler 里自觉判断
  //   （漏判一个 handler 就是一个越权漏洞 —— 与既有四组同一原则）。
  //
  //   requirePrincipal 认两种身份：
  //     · agent 令牌（Bearer mp_xxx）→ 一个 group 一枚，scope 受限
  //     · 中台登录态（Cookie / Bearer JWT）→ 管理员，scope = admin
  // 主程序 ↔ 中台：内部接口（X-Internal-Key，不走 agent/网页鉴权）
  app.use('/api/internal', mpInternalRouter);

  app.use('/api/mp', requirePrincipal, mpObservabilityRouter);
  app.use('/api/mp', requirePrincipal, mpAgentsRouter);

  // ============================================================
  // 二维码落点：**公开，无需登录**
  // ============================================================
  //   扫码的人是收货方的门卫/食堂管理员/司机，不是平台用户。
  //   路由内部只返回"送给谁、送了什么、多少"，
  //   成本/毛利/供应商在 SQL 层就没查（见 mp-delivery.ts 的 getPublicDelivery）。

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
    console.log(`  超管账号    : ${config.superadmin.email}`);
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
