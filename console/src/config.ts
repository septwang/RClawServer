/**
 * ============================================================
 * config.ts - 环境变量解析
 * ============================================================
 *
 * ⚠️ 本服务涉及**两个 .env 文件**，不要混淆：
 *
 *   1) console/.env                        ← 中台自己的配置
 *        PORT / JWT_SECRET / SUPERADMIN_* / TLS_* / BALANCE_URL / RECHARGE_URL
 *        由本文件解析。
 *
 *   2) <项目根>/.env  即 RClaw-saas-mac/.env  ← RClaw 实例的配置
 *        DASHSCOPE_API_KEY / RCLAW_VISION_MODEL / JWT_SECRET ...
 *        这是 ModelIPCService 启动时读的那个文件
 *        （见 ModelIPCService/utils/config.py：ROOT_ENV = os.getcwd()/.env）。
 *        **中台通过 instanceEnv.ts 读写它**，从而做到"更换 API Key"。
 *
 * 取值优先级：进程环境变量 > console/.env > 代码默认值
 *
 * ============================================================
 * 关于密钥：为什么自动生成（而不是让你手填 openssl）
 * ============================================================
 *
 *   本服务只需要一个密钥：JWT_SECRET（登录态签名）。
 *
 *   库里不保存任何可逆加密的凭据 —— 百炼 API Key 的真身就是实例的 .env，
 *   数据库不留副本，因此不需要"凭据加密密钥"这种东西。
 *
 *   该密钥缺失时**首次启动自动生成**，并写回 console/.env（权限 600）。
 *   这与 RClaw 主项目的做法一致（见 src/channels/internalUtils/jwtSecret.ts）。
 *
 *   为什么不让你手敲 openssl：
 *     与 RClaw 主项目的做法保持一致（见 src/channels/internalUtils/jwtSecret.ts），
 *     零配置启动。你仍然可以显式设置 JWT_SECRET 覆盖它（优先采用显式值），
 *     例如用 KMS / Docker secret / systemd EnvironmentFile 托管。
 */

import fs from 'fs';
import path from 'path';
import crypto, { randomBytes } from 'crypto';
import { fileURLToPath } from 'url';

import { readEnvFile, updateEnvFile } from './envFile.js';

// ============================================================
// 路径推导
// ============================================================
// import.meta.url 在两种运行方式下都指向 console/ 内部：
//   dev : console/src/config.ts   → dirname=console/src  → '..' = console/
//   prod: console/dist/config.js  → dirname=console/dist → '..' = console/
// 因此不依赖 process.cwd()，从任何目录启动推导结果都一致。

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

/** 中台自身目录：<项目根>/console */
export const CONSOLE_DIR = path.resolve(MODULE_DIR, '..');

/** RClaw 实例根目录：RClaw-saas-mac（可用 RCLAW_ROOT 覆盖） */
export const PROJECT_ROOT = process.env.RCLAW_ROOT
  ? path.resolve(process.env.RCLAW_ROOT)
  : path.resolve(CONSOLE_DIR, '..');

/** 中台自己的 .env */
export const CONSOLE_ENV_PATH = path.join(CONSOLE_DIR, '.env');

/** RClaw 实例的 .env —— 中台读写的目标文件 */
export const INSTANCE_ENV_PATH = path.join(PROJECT_ROOT, '.env');

// ============================================================
// .env 解析
// ============================================================

const envFile = readEnvFile(CONSOLE_ENV_PATH);

/** 按顺序取值：进程环境变量优先，其次 console/.env，都没有返回 '' */
function pick(...keys: string[]): string {
  for (const key of keys) {
    const v = process.env[key];
    if (v !== undefined && v.trim() !== '') return v.trim();
  }
  for (const key of keys) {
    const v = envFile[key];
    if (v !== undefined && v.trim() !== '') return v.trim();
  }
  return '';
}

/**
 * 解析数字型环境变量
 *
 * ⚠️ 必须显式处理空字符串：`Number('')` 等于 0（而不是 NaN）。
 *    SESSION_HOURS 踩过这个坑：没配 → 0 小时 → JWT 的 iat 等于 exp →
 *    Cookie 一签发就过期（Max-Age=0），表现为"登录成功但立刻 401"。
 */
function num(raw: string, fallback: number): number {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

// ============================================================
// 密钥：显式配置优先，缺失则自动生成并写回 console/.env
// ============================================================

/** 校验一个必须是 64 位十六进制的密钥 */
function assertHexSecret(key: string, label: string, value: string): void {
  if (!/^[0-9a-fA-F]{64}$/.test(value)) {
    console.error(
      `\n[配置错误] ${key}（${label}）必须是 64 位十六进制（32 字节），` +
        `当前长度 ${value.length}。\n` +
        `  你可以删掉这一行让服务自动生成，或执行：openssl rand -hex 32\n`,
    );
    process.exit(1);
  }
}

/**
 * 解析 JWT_SECRET：显式配置优先，缺失则自动生成并写回 console/.env
 */
function ensureJwtSecret(): string {
  const existing = pick('JWT_SECRET');
  if (existing) {
    assertHexSecret('JWT_SECRET', '登录态签名密钥', existing);
    return existing;
  }

  const generated = crypto.randomBytes(32).toString('hex');
  try {
    updateEnvFile(
      CONSOLE_ENV_PATH,
      { JWT_SECRET: generated },
      { backup: false, appendComment: '以下密钥由首次启动自动生成，请勿泄露、勿提交到仓库' },
    );
  } catch (err) {
    console.error(
      `\n[配置错误] JWT_SECRET 未配置，自动生成后写入失败：${String(err)}\n` +
        `  请检查 ${CONSOLE_ENV_PATH} 是否可写，或手动设置该环境变量。\n`,
    );
    process.exit(1);
  }

  console.log(`[密钥] JWT_SECRET（登录态签名密钥）未配置 → 已自动生成并写入 ${CONSOLE_ENV_PATH}`);
  return generated;
}

const JWT_SECRET = ensureJwtSecret();

// ============================================================
// 超管账号：必须显式提供（这是要人知道的凭据，不能随机）
// ============================================================

const missing: string[] = [];

function required(key: string, hint: string): string {
  const v = pick(key);
  if (!v) missing.push(`  ${key}  —— ${hint}`);
  return v;
}

// 超管账号：**只在"库里还没有超管"时需要**（首次部署）。
// 种子写库成功后会把这两行从 .env 删掉；之后启动只查库。
// 强制重置密码时临时加回来（重置开关见 forceReset）。
const SUPERADMIN_EMAIL = pick('SUPERADMIN_EMAIL');
const SUPERADMIN_PASSWORD = pick('SUPERADMIN_PASSWORD');

if (missing.length > 0) {
  console.error(
    `\n[配置错误] 以下必填环境变量缺失。\n` +
      `  配置文件应为: ${CONSOLE_ENV_PATH}\n` +
      `  可执行: cp ${path.join(CONSOLE_DIR, '.env.example')} ${CONSOLE_ENV_PATH}\n`,
  );
  console.error(missing.join('\n'));
  console.error('');
  process.exit(1);
}

if (SUPERADMIN_PASSWORD && SUPERADMIN_PASSWORD.length < 8) {
  console.error('\n[配置错误] SUPERADMIN_PASSWORD 至少 8 位。\n');
  process.exit(1);
}

const TLS_CERT = pick('TLS_CERT');
const TLS_KEY = pick('TLS_KEY');

if ((TLS_CERT && !TLS_KEY) || (!TLS_CERT && TLS_KEY)) {
  console.error('\n[配置错误] TLS_CERT 与 TLS_KEY 必须同时提供，否则无法启用 HTTPS。\n');
  process.exit(1);
}

// ============================================================
// 导出
// ============================================================

export const config = {
  port: num(pick('PORT'), 8443),
  bindHost: pick('BIND_HOST') || '0.0.0.0',

  jwtSecret: JWT_SECRET,
  sessionHours: num(pick('SESSION_HOURS'), 12),

  /** 首次启动时创建的公司名称（之后可在超管页面修改） */
  initialCompanyName: pick('COMPANY_NAME') || '未命名公司',

  superadmin: {
    email: SUPERADMIN_EMAIL.toLowerCase(),
    password: SUPERADMIN_PASSWORD,
    forceReset: pick('RW12268FORCE_RESET') === '1',
  },

  tls:
    TLS_CERT && TLS_KEY
      ? { cert: path.resolve(TLS_CERT), key: path.resolve(TLS_KEY) }
      : null,

  publicBaseUrl: pick('PUBLIC_BASE_URL'),

  /**
   * 菜场数据中台（mp）
   *
   * ============================================================
   * agentGroupsDir —— 事实源是磁盘
   * ============================================================
   *   <RCLAW_ROOT>/groups/ 下**每个文件夹 = 一个 agent**。
   *   中台直接扫这个目录来发现 agent 并分发令牌，
   *   而不是在界面上手工建令牌（手工建的没有 group 归属，是孤儿）。
   *
   * ============================================================
   * agentApiBase —— 必须填容器**能访问到**的地址
   * ============================================================
   *   ⚠️ 绝对不能是 127.0.0.1
   *
   *   容器里的 127.0.0.1 指的是**容器自己**，不是宿主机。
   *   macOS 的 Apple Container 用 bridge 网关，容器访问宿主机要走
   *   192.168.64.1（宿主机在 bridge 上的地址）。
   *
   *   这个值会被写进每个 group 的 .env（MP_API_BASE），
   *   skill 脚本读它来发请求。
   */
  mp: {
    agentGroupsDir: path.resolve(
      PROJECT_ROOT,
      pick('MP_AGENT_GROUPS_DIR') || './groups',
    ),
    agentApiBase:
      pick('MP_AGENT_API_BASE') ||
      `${TLS_CERT && TLS_KEY ? 'https' : 'http'}://192.168.64.1:${num(pick('PORT'), 8443)}`,
    /** 令牌明文前缀，便于一眼认出是菜场中台的令牌 */
    tokenPrefix: 'mp_',
    /** 显式长锁默认时长（毫秒） */
    lockTtlMs: num(pick('MP_LOCK_TTL_MS'), 30_000),
    /** 本地日归属时区（日切用） */
    tz: pick('MP_TZ') || 'Asia/Shanghai',
    /**
     * 内部接口密钥（主程序 ↔ 中台）
     *
     * 主程序新建 Agent 时调中台签发令牌，走这个共享密钥。
     * 不配 = 内部接口关闭（主程序那边失败就跳过，Agent 照建）。
     */
    internalKey: pick('MP_INTERNAL_KEY') || '',
  },

  /** 中台自己的数据目录（默认 console/store） */
  storeDir: path.resolve(CONSOLE_DIR, pick('STORE_DIR') || './store'),

  /**
   * 账号库（与主程序共用）
   *
   *   <RCLAW_ROOT>/store/local-users.db
   *
   * ★ 为什么在项目根而不是 console/store ★
   *   账号是平台级的：主程序登录、中台登录用的是同一批人。
   *   放在项目根，两边读写同一个文件；放在 console/store 就会变成两套账号。
   *
   * 可用 RCLAW_STORE_DIR 覆盖（测试用）。
   */
  accountDbPath: path.resolve(
    PROJECT_ROOT,
    pick('RCLAW_STORE_DIR') || './store',
    'local-users.db',
  ),

  /**
   * 阿里云资金页面链接
   *
   * 为什么不做"接口查余额"：
   *   查余额必须用**账号级 RAM AccessKey** 去签 BSS OpenAPI，
   *   那等于把客户整个阿里云账号的凭据交给本服务托管，风险和收益不成比例。
   *   直接给个链接让用户自己去阿里云登录查看，既简单又不碰账号凭据。
   *
   * 链接"可更换"：改 console/.env 的这两个键即可。
   */
  balanceUrl:
    pick('BALANCE_URL') ||
    'https://usercenter2.aliyun.com/finance/fund-management',

  rechargeUrl:
    pick('RECHARGE_URL') ||
    'https://usercenter2.aliyun.com/finance/fund-management/recharge',

  /**
   * 实例 .env 里中台**允许**读写的键（白名单）
   * 防止误改其他配置。要放开别的键，加到这里。
   */
  instanceEnvWritableKeys: [
    'DASHSCOPE_API_KEY',
    'RCLAW_EMBEDDING_MODEL',
    'RCLAW_VISION_MODEL',
    'RCLAW_EMBEDDING_DIM',
    'RCLAW_CLOUD_TIMEOUT',
    'RCLAW_CLOUD_IMAGE_MAX_PX',
    'RCLAW_CLOUD_MAX_IMAGES',
    'RCLAW_CLOUD_MAX_TEXT_TOKENS',
  ] as string[],

  paths: {
    consoleDir: CONSOLE_DIR,
    projectRoot: PROJECT_ROOT,
    consoleEnv: CONSOLE_ENV_PATH,
    instanceEnv: INSTANCE_ENV_PATH,
  },
};

export type AppConfig = typeof config;

// ============================================================
// 数值合法性兜底（防止 0 / 负数导致诡异行为）
// ============================================================

if (!Number.isInteger(config.port) || config.port <= 0 || config.port > 65535) {
  console.error(`\n[配置错误] PORT 非法: ${config.port}，应为 1-65535 的整数。\n`);
  process.exit(1);
}

if (!(config.sessionHours > 0)) {
  console.error(
    `\n[配置错误] SESSION_HOURS 必须大于 0，当前为 ${config.sessionHours}。\n` +
      `  为 0 会导致登录令牌一签发就过期（表现为"登录成功但立刻 401"）。\n`,
  );
  process.exit(1);
}

/**
 * 确保内部密钥存在
 *
 * 主程序新建 Agent 时要调中台换令牌，靠的是这个共享密钥。
 * 没配的话那条链路会静默跳过 —— Agent 建好了但连不上中台，很难排查。
 *
 * 所以：首次启动自动生成一个，同时写进**中台 .env** 和**实例 .env**，
 * 主程序每次调用时现读实例 .env，因此它**不需要重启**就能拿到。
 */
export function ensureInternalKey(): void {
  // ⚠️ 不能写成「有 key 就直接 return」。
  //
  //   那样只保证"生成过一次"，不保证"两边的 .env 里都有同一个 key"。
  //   踩过的坑：主程序的 .env 被覆盖/删除过，中台这边 key 还在
  //   ⇒ 直接 return ⇒ 主程序永远拿不到 ⇒ 建 Agent 报 "MP_INTERNAL_KEY 未配置"，
  //   而且怎么重启都不好。基座尤其要避免，因为它是给别人从零部署的。
  //
  //   所以这里每次都对齐写一遍（幂等：内容相同时等于没改）。
  const isNew = !config.mp.internalKey;
  const key = config.mp.internalKey || randomBytes(32).toString('hex');

  const write = (file: string) => {
    try {
      let lines: string[] = [];
      if (fs.existsSync(file)) lines = fs.readFileSync(file, 'utf8').split('\n');
      const filtered = lines.filter((l) => !l.trim().startsWith('MP_INTERNAL_KEY='));
      while (filtered.length && !filtered[filtered.length - 1].trim()) filtered.pop();
      filtered.push(`MP_INTERNAL_KEY=${key}`);
      fs.writeFileSync(file, filtered.join('\n') + '\n');
    } catch (err) {
      console.warn(`[配置] 写入 ${file} 失败：${String(err)}`);
    }
  };

  write(CONSOLE_ENV_PATH);
  write(INSTANCE_ENV_PATH);

  // 运行时内存里也设上（否则本次启动仍然调不通）
  config.mp.internalKey = key;
  if (isNew) {
    console.log('[配置] 已自动生成 MP_INTERNAL_KEY，并写入中台与实例的 .env');
  }
}
