/**
 * ============================================================
 * timezone 模块测试
 * ============================================================
 * 
 * 测试时区工具函数的正确性。
 * 
 * 注意：
 *   - 测试使用固定日期，不依赖系统时间
 *   - format 函数纯逻辑，不涉及外部依赖
 * ============================================================
 */

import {
  getLocalDate,
  formatLocalDate,
  formatLocalDateTime,
  formatLocalISO,
  getCurrentTimezone,
  utcToLocal,
  isTimezoneSet,
} from '../../dist/builtin/utils/timezone.js';

// ============================================================
// formatLocalDate - 格式化日期为 YYYYMMDD
// ============================================================

describe('formatLocalDate', () => {
  it('should format date as YYYYMMDD', () => {
    const date = new Date('2026-01-15T10:30:00+08:00');
    const result = formatLocalDate(date);
    expect(result).toBe('20260115');
  });

  it('should pad single-digit month and day with zero', () => {
    const date = new Date('2026-01-05T01:02:00+08:00');
    const result = formatLocalDate(date);
    expect(result).toBe('20260105');
  });

  it('should handle year boundary', () => {
    const date = new Date('2025-12-31T23:59:00+08:00');
    const result = formatLocalDate(date);
    expect(result).toBe('20251231');
  });
});

// ============================================================
// formatLocalDateTime - 格式化为 YYYY-MM-DD HH:mm:ss
// ============================================================

describe('formatLocalDateTime', () => {
  it('should format datetime correctly', () => {
    const date = new Date('2026-01-15T14:30:45+08:00');
    const result = formatLocalDateTime(date);
    expect(result).toBe('2026-01-15 14:30:45');
  });

  it('should pad hours, minutes, seconds with zero', () => {
    const date = new Date('2026-01-15T09:05:03+08:00');
    const result = formatLocalDateTime(date);
    expect(result).toBe('2026-01-15 09:05:03');
  });
});

// ============================================================
// formatLocalISO - 格式化为 ISO 风格（本地时区）
// ============================================================

describe('formatLocalISO', () => {
  it('should format as YYYY-MM-DDTHH:mm:ss', () => {
    const date = new Date('2026-01-15T14:30:45+08:00');
    const result = formatLocalISO(date);
    expect(result).toBe('2026-01-15T14:30:45');
  });
});

// ============================================================
// getCurrentTimezone - 获取当前时区
// ============================================================

describe('getCurrentTimezone', () => {
  it('should return a non-empty string', () => {
    const result = getCurrentTimezone();
    expect(typeof result).toBe('string');
    expect(result.length).toBeGreaterThan(0);
  });
});

// ============================================================
// utcToLocal - UTC 时间戳转本地 Date
// ============================================================

describe('utcToLocal', () => {
  it('should preserve timestamp value', () => {
    const timestamp = 1734567890000;
    const result = utcToLocal(timestamp);
    expect(result.getTime()).toBe(timestamp);
  });

  it('should return Date instance', () => {
    const result = utcToLocal(Date.now());
    expect(result).toBeInstanceOf(Date);
  });
});

// ============================================================
// isTimezoneSet - 检查时区是否已配置
// ============================================================

describe('isTimezoneSet', () => {
  it('should return boolean', () => {
    const result = isTimezoneSet();
    expect(typeof result).toBe('boolean');
  });
});