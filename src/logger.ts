/**
 * ============================================================
 * 日志模块
 *
 * 本模块提供统一的日志记录功能。
 * 基于原始的手动格式化实现，不依赖 pino 等第三方库。
 * 
 * 功能：
 * - 彩色输出到终端（根据日志级别显示不同颜色）
 * - 同时写入纯文本日志文件（每小时自动轮转）
 * - 支持错误对象的特殊格式化
 * - 支持上下文字段输出
 * 
 * ============================================================
 * 开发记录
 * ============================================================
 * 
 * 【改造说明】
 * 原始版本只有终端彩色输出，不写文件。
 * 新增功能：按小时轮转的文件写入，保持终端输出逻辑完全不变。
 * 
 * 【文件写入方案】
 * - 使用自定义 rotatingFileStream，每次写入时检查小时是否变化
 * - 小时变化时自动关闭旧文件，创建新文件
 * - 写入格式：纯 JSON，每行一条日志，便于日志分析工具解析
 * 
 * 【优势】
 * - 无第三方依赖，仅使用 Node.js 内置模块
 * - 打包后 100% 稳定，无 worker_threads 问题
 * - 终端彩色输出逻辑完全保留
 * 
 * ============================================================
 */

import fs from 'fs';
import path from 'path';

// ============================================================
// 日志文件写入（新增功能 - 不修改原始逻辑）
// ============================================================

/**
 * 日志文件目录
 * 
 * 默认存储在项目根目录下的 logs/ 文件夹中。
 * 可通过环境变量 LOG_DIR 自定义路径。
 */
const LOG_DIR = process.env.LOG_DIR || path.join(process.cwd(), 'logs');

// 确保日志目录存在，如果不存在则递归创建
if (!fs.existsSync(LOG_DIR)) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

/**
 * 当前日志文件的写入流
 * 
 * 指向当前小时对应的日志文件，小时变化时会关闭旧流并创建新流。
 */
let fileStream: fs.WriteStream | null = null;

/**
 * 当前日志文件的小时标识
 * 
 * 格式：YYYY-MM-DD-HH（例如：2024-01-15-14）
 * 用于检测小时是否发生变化，从而决定是否需要轮转文件。
 */
let currentHour: string = '';

/**
 * 获取当前小时的日志文件路径
 * 
 * 文件名格式：server-YYYY-MM-DD-HH.log
 * 
 * @param hour - 小时标识，格式为 YYYY-MM-DD-HH
 * @returns 完整的日志文件路径
 */
function getLogFilePath(hour: string): string {
  return path.join(LOG_DIR, `server-${hour}.log`);
}

/**
 * 获取当前时间的小时标识
 * 
 * @returns 当前小时标识字符串，格式为 YYYY-MM-DD-HH
 */
function getCurrentHour(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  const hour = String(now.getHours()).padStart(2, '0');
  return `${year}-${month}-${day}-${hour}`;
}

/**
 * 获取当前小时对应的文件写入流
 * 
 * 实现日志轮转的核心逻辑：
 * 1. 同一小时内复用已有流
 * 2. 小时变化时关闭旧流，打开新流
 * 
 * @returns 当前小时对应的文件写入流
 */
function getFileStream(): fs.WriteStream {
  const hour = getCurrentHour();
  
  if (fileStream && currentHour === hour) {
    return fileStream;
  }
  
  if (fileStream) {
    fileStream.end();
  }
  
  currentHour = hour;
  fileStream = fs.createWriteStream(getLogFilePath(hour), { flags: 'a' });
  return fileStream;
}

/**
 * 写入日志到文件（新增功能）
 * 
 * 将日志以 JSON 格式写入当前小时的日志文件。
 * 每行一条 JSON，便于日志分析工具解析。
 * 
 * @param level - 日志级别
 * @param timestamp - 时间戳（格式：HH:MM:SS.mmm）
 * @param pid - 进程ID
 * @param data - 日志数据对象
 * @param msg - 日志消息
 */
function writeToFile(level: string, timestamp: string, pid: number, data: Record<string, unknown>, msg?: string): void {
  const stream = getFileStream();
  const logEntry: Record<string, unknown> = {
    timestamp: `${new Date().toISOString().slice(0, 10)} ${timestamp}`,
    level,
    pid,
    msg: msg || '',
  };
  
  // 合并额外字段（排除 err 特殊处理）
  for (const [key, value] of Object.entries(data)) {
    if (key === 'err') {
      logEntry.err = {
        type: value instanceof Error ? value.constructor.name : 'Error',
        message: value instanceof Error ? value.message : String(value),
        stack: value instanceof Error ? value.stack : undefined,
      };
    } else if (key !== 'msg') {
      logEntry[key] = value;
    }
  }
  
  stream.write(JSON.stringify(logEntry) + '\n');
}

// ============================================================
// 以下是原始代码，一字不改
// ============================================================

const LEVELS = { debug: 20, info: 30, warn: 40, error: 50, fatal: 60 } as const;
type Level = keyof typeof LEVELS;

const COLORS: Record<Level, string> = {
  debug: '\x1b[34m',
  info: '\x1b[32m',
  warn: '\x1b[33m',
  error: '\x1b[31m',
  fatal: '\x1b[41m\x1b[37m',
};
const KEY_COLOR = '\x1b[35m';
const MSG_COLOR = '\x1b[36m';
const RESET = '\x1b[39m';
const FULL_RESET = '\x1b[0m';

const threshold =
  LEVELS[(process.env.LOG_LEVEL as Level) || 'info'] ?? LEVELS.info;

function formatErr(err: unknown): string {
  if (err instanceof Error) {
    return `{\n      "type": "${err.constructor.name}",\n      "message": "${err.message}",\n      "stack":\n          ${err.stack}\n    }`;
  }
  return JSON.stringify(err);
}

function formatData(data: Record<string, unknown>): string {
  let out = '';
  for (const [k, v] of Object.entries(data)) {
    if (k === 'err') {
      out += `\n    ${KEY_COLOR}err${RESET}: ${formatErr(v)}`;
    } else {
      out += `\n    ${KEY_COLOR}${k}${RESET}: ${JSON.stringify(v)}`;
    }
  }
  return out;
}

function ts(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

function log(
  level: Level,
  dataOrMsg: Record<string, unknown> | string,
  msg?: string,
): void {
  if (LEVELS[level] < threshold) return;
  const tag = `${COLORS[level]}${level.toUpperCase()}${level === 'fatal' ? FULL_RESET : RESET}`;
  const stream = LEVELS[level] >= LEVELS.warn ? process.stderr : process.stdout;
  const timestamp = ts();
  const pid = process.pid;
  if (typeof dataOrMsg === 'string') {
    stream.write(
      `[${timestamp}] ${tag} (${pid}): ${MSG_COLOR}${dataOrMsg}${RESET}\n`,
    );
    // 新增：写入文件
    writeToFile(level, timestamp, pid, {}, dataOrMsg);
  } else {
    stream.write(
      `[${timestamp}] ${tag} (${pid}): ${MSG_COLOR}${msg}${RESET}${formatData(dataOrMsg)}\n`,
    );
    // 新增：写入文件
    writeToFile(level, timestamp, pid, dataOrMsg, msg);
  }
}

export const logger = {
  debug: (dataOrMsg: Record<string, unknown> | string, msg?: string) =>
    log('debug', dataOrMsg, msg),
  info: (dataOrMsg: Record<string, unknown> | string, msg?: string) =>
    log('info', dataOrMsg, msg),
  warn: (dataOrMsg: Record<string, unknown> | string, msg?: string) =>
    log('warn', dataOrMsg, msg),
  error: (dataOrMsg: Record<string, unknown> | string, msg?: string) =>
    log('error', dataOrMsg, msg),
  fatal: (dataOrMsg: Record<string, unknown> | string, msg?: string) =>
    log('fatal', dataOrMsg, msg),
};

// Route uncaught errors through logger so they get timestamps in stderr
process.on('uncaughtException', (err) => {
  logger.fatal({ err }, 'Uncaught exception');
  process.exit(1);
});

process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason }, 'Unhandled rejection');
});

// ============================================================
// 新增：进程退出前关闭日志流
// ============================================================

process.on('exit', () => {
  if (fileStream) {
    fileStream.end();
  }
});

// ============================================================
// 新增：SIGINT/SIGTERM 信号处理，确保日志流正常关闭
// ============================================================

process.on('SIGINT', () => {
  if (fileStream) {
    fileStream.end();
  }
  process.exit(0);
});

process.on('SIGTERM', () => {
  if (fileStream) {
    fileStream.end();
  }
  process.exit(0);
});