/**
 * ============================================================
 * 时区工具模块
 * ============================================================
 * 
 * 本模块提供时区相关的工具函数。
 * 
 * 背景：
 *   - 主程序通过 Docker -e TZ=Asia/Shanghai 传递时区
 *   - 容器内的 process.env.TZ 已正确设置
 *   - 但 toISOString() 始终返回 UTC 时间，需要避免使用
 * 
 * 使用方式：
 *   import { getLocalDate, formatLocalDate, formatLocalDateTime } from './timezone.js';
 *   
 *   const dateStr = formatLocalDate(); // "20260115"
 *   const timeStr = formatLocalDateTime(); // "2026-01-15 14:30:00"
 * 
 * ============================================================
 */

/**
 * 获取当前本地时间
 * 
 * 容器已通过 TZ 环境变量设置时区，new Date() 会自动使用。
 * 
 * @returns 本地时间的 Date 对象
 */
export function getLocalDate(): Date {
    return new Date();
  }
  
  /**
   * 格式化本地日期为紧凑格式
   * 
   * 用于会话文件名等场景。
   * 
   * @param date - Date 对象（默认为当前时间）
   * @returns 格式化的日期字符串，如 "20260115"
   * 
   * @example
   * formatLocalDate(); // "20260115"
   * formatLocalDate(new Date('2026-01-15T10:30:00+08:00')); // "20260115"
   */
  export function formatLocalDate(date: Date = new Date()): string {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}${month}${day}`;
  }
  
  /**
   * 格式化本地日期时间
   * 
   * 用于日志、审计记录等可读场景。
   * 
   * @param date - Date 对象（默认为当前时间）
   * @returns 格式化的日期时间字符串，如 "2026-01-15 14:30:00"
   * 
   * @example
   * formatLocalDateTime(); // "2026-01-15 14:30:00"
   */
  export function formatLocalDateTime(date: Date = new Date()): string {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    const hours = String(date.getHours()).padStart(2, '0');
    const minutes = String(date.getMinutes()).padStart(2, '0');
    const seconds = String(date.getSeconds()).padStart(2, '0');
    return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
  }
  
  /**
   * 格式化本地时间为 ISO 风格（但使用本地时区）
   * 
   * 用于需要 ISO 格式但不想用 UTC 的场景。
   * 
   * @param date - Date 对象（默认为当前时间）
   * @returns ISO 风格的本地时间字符串，如 "2026-01-15T14:30:00"
   * 
   * @example
   * formatLocalISO(); // "2026-01-15T14:30:00"
   */
  export function formatLocalISO(date: Date = new Date()): string {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    const hours = String(date.getHours()).padStart(2, '0');
    const minutes = String(date.getMinutes()).padStart(2, '0');
    const seconds = String(date.getSeconds()).padStart(2, '0');
    return `${year}-${month}-${day}T${hours}:${minutes}:${seconds}`;
  }
  
  /**
   * 获取当前时区名称
   * 
   * @returns IANA 时区名称，如 "Asia/Shanghai"
   */
  export function getCurrentTimezone(): string {
    return process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;
  }
  
  /**
   * 将 UTC 时间戳转换为本地时间的 Date 对象
   * 
   * @param utcTimestamp - UTC 时间戳（毫秒）
   * @returns 本地时间的 Date 对象
   */
  export function utcToLocal(utcTimestamp: number): Date {
    return new Date(utcTimestamp);
  }
  
  /**
   * 检查当前时区是否已正确设置
   * 
   * 用于启动时的健康检查。
   * 
   * @returns true = 时区已设置
   */
  export function isTimezoneSet(): boolean {
    return !!process.env.TZ;
  }