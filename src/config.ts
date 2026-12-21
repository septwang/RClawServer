/**
 * ============================================================
 * RClaw 配置文件
 *
 * 本模块负责加载和管理 RClaw 运行所需的所有配置项。
 * 配置值从环境变量和 .env 文件中读取。
 *
 * 安全性说明：
 * - 敏感信息（如密钥）不在此处读取，而是直接从磁盘加载到容器运行时
 * - 这样可以避免敏感信息泄露到子进程环境变量中
 * ============================================================
 */

import os from 'os';
import path from 'path';

import { readEnvFile } from './env.js';

/**
 * 从 .env 文件读取配置值（回退到 process.env）。
 * 敏感密钥不在此处读取——它们保留在磁盘上，仅在需要时由 container-runner.ts 加载，
 * 以避免泄露到子进程。
 */
const envConfig = readEnvFile(['ASSISTANT_NAME', 'ASSISTANT_HAS_OWN_NUMBER']);

/**
 * 助手名称 - 用于识别消息中的触发词
 * 默认值为 'Andy'
 * 优先级：环境变量 > .env 文件 > 默认值
 */
export const ASSISTANT_NAME =
  process.env.ASSISTANT_NAME || envConfig.ASSISTANT_NAME || 'Ray';

/**
 * 助手是否拥有自己的号码（用于区分自己和代理发送的消息）
 * 当设置为 true 时，该号码发送的消息会被标记为机器人消息
 */
export const ASSISTANT_HAS_OWN_NUMBER =
  (process.env.ASSISTANT_HAS_OWN_NUMBER ||
    envConfig.ASSISTANT_HAS_OWN_NUMBER) === 'true';

/**
 * 消息轮询间隔（毫秒）
 * 控制检查新消息的频率
 */
export const POLL_INTERVAL = 2000;

/**
 * 任务调度器轮询间隔（毫秒）
 * 控制检查定时任务的频率
 */
export const SCHEDULER_POLL_INTERVAL = 60000;

// ============================================================
// 路径配置
// 容器挂载需要绝对路径
// ============================================================

/** 获取当前项目根目录的绝对路径 */
const PROJECT_ROOT = process.cwd();

/** 获取用户主目录路径 */
const HOME_DIR = process.env.HOME || os.homedir();

/**
 * 挂载白名单配置文件路径
 * 存储在用户配置目录外，确保容器内的代理无法修改安全配置
 */
export const MOUNT_ALLOWLIST_PATH = path.join(
  HOME_DIR,
  '.config',
  'rclaw',
  'mount-allowlist.json',
);

/**
 * 发送者白名单配置文件路径
 * 用于控制哪些发送者可以触发助手响应
 */
export const SENDER_ALLOWLIST_PATH = path.join(
  HOME_DIR,
  '.config',
  'rclaw',
  'sender-allowlist.json',
);

/** 数据存储根目录 */
// ★ 支持 env 覆盖 ★
//   默认仍然是 <项目>/store（生产行为不变）；
//   测试用 STORE_DIR=临时目录 起一份隔离的数据，绝不会碰真实数据。
export const STORE_DIR = process.env.STORE_DIR
  ? path.resolve(process.env.STORE_DIR)
  : path.resolve(PROJECT_ROOT, 'store');

/** 群组文件夹根目录 */
export const GROUPS_DIR = process.env.GROUPS_DIR
  ? path.resolve(process.env.GROUPS_DIR)
  : path.resolve(PROJECT_ROOT, 'groups');

/**
 * 共享目录（与 groups 同级，在项目根目录下）：
 *   global/   → 全局知识/公共内存，挂载到 /workspace/global（只读）
 *   project/  → Project 共享文件根目录，按成员挂载到 /workspace/project/<id>
 *
 * 刻意不放在 groups/ 里面：groups/ 只放 Agent 私有目录，很多
 * readdir(GROUPS_DIR) 逻辑会把所有子目录当 Agent，放进去会被误统计/误清理。
 * 以 GROUPS_DIR 的父目录为共享根，兼容 GROUPS_DIR 的 env 覆盖和测试隔离。
 */
const SHARED_ROOT = path.resolve(GROUPS_DIR, '..');

export const GLOBAL_DIR = process.env.GLOBAL_DIR
  ? path.resolve(process.env.GLOBAL_DIR)
  : path.join(SHARED_ROOT, 'global');

export const PROJECTS_DIR = process.env.PROJECTS_DIR
  ? path.resolve(process.env.PROJECTS_DIR)
  : path.join(SHARED_ROOT, 'project');

/** 数据目录（用于迁移旧的 JSON 文件） */
export const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.resolve(PROJECT_ROOT, 'data');

/**
 * .env 文件路径（放 JWT_SECRET 等密钥）
 *
 * ★ 支持 env 覆盖 ★：默认仍是 <cwd>/.env（生产不变）；
 *   测试用临时 .env —— 否则并行跑的 jwtSecret.test.ts 会临时改动/删除
 *   仓库那份 .env，别的测试正好在这个窗口里验 JWT 就会莫名 401（踩过）。
 */
export const ENV_PATH = process.env.ENV_PATH
  ? path.resolve(process.env.ENV_PATH)
  : path.join(process.cwd(), '.env');

/**
 * 环境变量里的 JWT_SECRET（空串表示没设）
 *
 * ★ 环境变量优先于 .env 文件 ★
 *   部署时可以用环境注入密钥；测试用它固定一个值 ——
 *   否则并行跑的 jwtSecret.test.ts 会临时删改 .env，
 *   正在验 token 的测试就会莫名 401（踩过两次）。
 *
 * 用【函数】而不是常量：常量在模块加载时就定死了，
 * 测试想临时取消环境变量、回去验 .env 那条路就做不到了。
 */
export function jwtSecretFromEnv(): string {
  return (process.env.JWT_SECRET || '').trim();
}

// ============================================================
// 容器配置
// ============================================================

/**
 * 容器镜像名称
 * 默认使用 'rclaw-agent:latest'
 * 可通过 CONTAINER_IMAGE 环境变量覆盖
 */
export const CONTAINER_IMAGE =
  process.env.CONTAINER_IMAGE || 'rclaw-agent:latest';

/**
 * 容器超时时间（毫秒）
 * 默认 120000 = 2 分钟
 * 容器【多久没有任何输出】就硬杀（stopContainer，失败再 SIGKILL）。
 * 
 * 三个作用里的分工：
 *   1) 静默长回合的兜底 —— 现在主要由 30 秒心跳承担（busy 会 resetTimeout）
 *   2) _close 通知之后的"宽限期"上限 —— timeoutMs = max(本值, IDLE_TIMEOUT + 30s)
 *      即：通知容器自己关之后，最多再等 (本值 − IDLE_TIMEOUT) 才强杀
 *   3) 容器启动窗口的保护 —— 超时从容器创建起算（container-runner.ts），
 *      而启动到第一次输出之间是没有心跳的（实测约 1.4 秒）
 */
export const CONTAINER_TIMEOUT = parseInt(
  process.env.CONTAINER_TIMEOUT || '120000',
  10,
);

/**
 * 容器最大输出大小（字节）
 * 默认 10485760 字节 = 10MB
 * 用于防止容器输出过大导致内存问题
 */
export const CONTAINER_MAX_OUTPUT_SIZE = parseInt(
  process.env.CONTAINER_MAX_OUTPUT_SIZE || '10485760',
  10,
);

/** IPC 文件轮询间隔（毫秒） */
export const IPC_POLL_INTERVAL = 1000;

/**
 * 空闲超时时间（毫秒）
 * 默认 60000 = 1 分钟
 * 容器在最后一个结果处理完后保持存活的时间。
 * 
 * 到点只是【通知】，不是强杀：写 ipc/input/_close，让容器自己关
 * （容器侧先杀 MCP 子进程再 process.exit(0)，实测 0.6 秒）。
 * 强杀由 CONTAINER_TIMEOUT 兜底，宽限期至少 30 秒。
 * 
 * 注意：timeoutMs = max(CONTAINER_TIMEOUT, IDLE_TIMEOUT + 30s)，
 *       所以调小它不会压低硬超时（由 CONTAINER_TIMEOUT 兜住）。
 */
export const IDLE_TIMEOUT = parseInt(process.env.IDLE_TIMEOUT || '60000', 10);

/**
 * 最大并发容器数量
 * 限制同时运行的容器数量，防止资源耗尽
 * 默认值为 200，最小为 1
 */
export const MAX_CONCURRENT_CONTAINERS = Math.max(
  1,
  parseInt(process.env.MAX_CONCURRENT_CONTAINERS || '200', 10) || 5,
);

/**
 * 转义正则表达式特殊字符
 * 用于安全地构建动态正则表达式
 * @param str - 需要转义的原始字符串
 * @returns 转义后的字符串
 */
function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 触发模式正则表达式
 * 用于匹配消息中的触发词（如 @Andy）
 * 格式：@助手名称\b（单词边界）
 */
export const TRIGGER_PATTERN = new RegExp(
  `^@${escapeRegex(ASSISTANT_NAME)}\\b`,
  'i',
);

// ============================================================
// 时区配置
// ============================================================

/**
 * 定时任务的时区
 * 用于解析 cron 表达式等
 * 默认使用系统时区
 */
export const TIMEZONE =
  process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;
