/**
 * ============================================================
 * 时区转换工具模块
 *
 * 本模块提供时区感知的本地时间格式化功能。
 * 使用浏览器原生的 Intl API，无需外部依赖。
 * ============================================================
 */

/**
 * 设置当前进程时区为用户时区
 */
export function setUserTimezone(timezone: string): void {
  if (timezone) {
    process.env.TZ = timezone;
  }
}

export function getUserTimezone(): string {
  return process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function formatLocalTime(utcIso: string | number, timezone: string): string {
  const isoStr = typeof utcIso === 'number'
    ? new Date(utcIso).toISOString()
    : utcIso;
  const date = new Date(isoStr);

  return date.toLocaleString('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
}
