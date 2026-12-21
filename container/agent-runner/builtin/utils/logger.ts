/**
 * ============================================================
 * 日志模块
 * ============================================================
 * 
 * 本模块提供统一的日志记录功能。
 * 
 * 特点：
 *   - 简洁的日志级别：DEBUG、INFO、WARN、ERROR
 *   - 通过 LOG_LEVEL 环境变量控制输出级别
 *   - 输出到 stderr，与 stdout 的输出标记分离
 *   - 带时间戳和级别标签，便于调试
 * 
 * 使用方式：
 *   import { info, error, warn, debug } from './logger.js';
 *   
 *   info('user message processed');
 *   error('model call failed:', err);
 * 
 * ============================================================
 */

/**
 * 日志级别枚举
 */
export enum LogLevel {
  DEBUG = 0,
  INFO = 1,
  WARN = 2,
  ERROR = 3,
}

/**
 * 级别名称映射
 */
const LEVEL_NAMES: Record<LogLevel, string> = {
  [LogLevel.DEBUG]: 'DEBUG',
  [LogLevel.INFO]: 'INFO',
  [LogLevel.WARN]: 'WARN',
  [LogLevel.ERROR]: 'ERROR',
};

/**
 * 获取当前日志级别
 * 
 * 从环境变量 LOG_LEVEL 读取，默认为 INFO。
 * 支持的值：DEBUG、INFO、WARN、ERROR（不区分大小写）
 */
function getCurrentLevel(): LogLevel {
  const level = process.env.LOG_LEVEL?.toUpperCase();
  switch (level) {
    case 'DEBUG':
      return LogLevel.DEBUG;
    case 'INFO':
      return LogLevel.INFO;
    case 'WARN':
      return LogLevel.WARN;
    case 'ERROR':
      return LogLevel.ERROR;
    default:
      return LogLevel.INFO;
  }
}

/** 当前日志级别 */
const currentLevel = getCurrentLevel();

/**
 * 格式化时间戳
 * 
 * 格式：HH:MM:SS.mmm
 * 
 * @param date - Date 对象
 * @returns 格式化后的时间字符串
 */
function formatTimestamp(date: Date): string {
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const seconds = String(date.getSeconds()).padStart(2, '0');
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  return `${hours}:${minutes}:${seconds}.${ms}`;
}

/**
 * 写入日志
 * 
 * @param level - 日志级别
 * @param args - 日志内容
 */
function log(level: LogLevel, ...args: unknown[]): void {
  if (level < currentLevel) {
    return;
  }

  const timestamp = formatTimestamp(new Date());
  const levelName = LEVEL_NAMES[level];
  const prefix = `[${timestamp}] [${levelName}]`;

  // 输出到 stderr，避免干扰 stdout 的输出标记
  console.error(prefix, ...args);
}

/**
 * DEBUG 级别日志
 * 
 * 用于详细的调试信息，生产环境通常关闭。
 */
export function debug(...args: unknown[]): void {
  log(LogLevel.DEBUG, ...args);
}

/**
 * INFO 级别日志
 * 
 * 用于一般信息，如启动完成、配置加载等。
 */
export function info(...args: unknown[]): void {
  log(LogLevel.INFO, ...args);
}

/**
 * WARN 级别日志
 * 
 * 用于警告信息，如配置缺失但可使用默认值。
 */
export function warn(...args: unknown[]): void {
  log(LogLevel.WARN, ...args);
}

/**
 * ERROR 级别日志
 * 
 * 用于错误信息，如操作失败、异常等。
 */
export function error(...args: unknown[]): void {
  log(LogLevel.ERROR, ...args);
}