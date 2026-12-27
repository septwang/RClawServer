/**
 * ============================================================
 * config.ts - 环境变量解析
 * ============================================================
 *
 * ⚠️ 本服务涉及**两个 .env 文件**，不要混淆：
 *
 *   1) console/.env                        ← 中台自己的配置
 *        PORT / JWT_SECRET / TLS_* / BALANCE_URL / RECHARGE_URL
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
import crypto from 'crypto';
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

/**
 * 是不是本地模型版（embedding / vision 跑在本机）
 *
 * 两种判定，任一命中就算：
 *   1. 显式设置 RCLAW_LOCAL_MODELS=1
 *   2. 实例根目录下有 vector-models/（本地模型版的随包模型）
 *
 * 用途：本地版**不需要百炼 API Key**，中台页面要把这一块藏掉，
 * 免得用户以为还得去填（填了也没用，模型根本不走 HTTP）。
 */
export const LOCAL_MODELS =
  process.env.RCLAW_LOCAL_MODELS === '1' ||
  fs.existsSync(path.join(PROJECT_ROOT, 'vector-models'));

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

  tls:
    TLS_CERT && TLS_KEY
      ? { cert: path.resolve(TLS_CERT), key: path.resolve(TLS_KEY) }
      : null,

  publicBaseUrl: pick('PUBLIC_BASE_URL'),

  /** 中台自己的数据目录（默认 console/store） */
  storeDir: path.resolve(CONSOLE_DIR, pick('STORE_DIR') || './store'),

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
