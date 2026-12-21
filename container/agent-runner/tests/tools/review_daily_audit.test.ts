/**
 * ============================================================
 * review_daily_audit 工具测试
 * ============================================================
 * 
 * 职责：
 *   回顾指定日期的工具调用记录，分析高频模式。
 * 
 * 测试覆盖：
 *   1. 参数校验（非法 limit、非法日期格式）
 *   2. 无审计日志时的处理
 *   3. 日志解析和统计分析
 *   4. 日期过滤
 *   5. 高频工具/会话识别
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { execute, metadata } from '../../dist/builtin/tools/review_daily_audit/index.js';
import { WORKSPACE } from '../helpers/setup';

// ⚠️ 生产读的文件名是 `tool_calls_<YYYY-MM-DD>.jsonl`（constants.js:35 getAuditFile，
//    review_daily_audit/index.js:4-5），不是没有日期的 `tool_calls.jsonl`：
//    · 不带 date 参数 → 扫描 AUDIT_DIR 下【所有】 tool_calls_*.jsonl 再合并
//    · 带 date 参数   → 只读 tool_calls_<date>.jsonl
//    老测试写的是 tool_calls.jsonl（连前缀都不匹配）→ 生产永远读到 0 条。
const AUDIT_DIR = path.join(WORKSPACE, 'audit');
const AUDIT_DATE = '2026-04-22';
const OTHER_DATE = '2026-04-23';
const AUDIT_FILE = path.join(AUDIT_DIR, `tool_calls_${AUDIT_DATE}.jsonl`);
const OTHER_DATE_FILE = path.join(AUDIT_DIR, `tool_calls_${OTHER_DATE}.jsonl`);

/** 删掉目录下所有 tool_calls_*.jsonl（no-date 模式会扫描全部，必须清干净） */
function removeAllAuditFiles(): void {
  if (!fs.existsSync(AUDIT_DIR)) return;
  for (const f of fs.readdirSync(AUDIT_DIR)) {
    if (f.startsWith('tool_calls_') && f.endsWith('.jsonl')) {
      fs.unlinkSync(path.join(AUDIT_DIR, f));
    }
  }
}

// ============================================================
// 参数校验
// ============================================================

describe('review_daily_audit - parameter validation', () => {
  it('should reject limit below 1', async () => {
    const result: any = await execute({ limit: 0 });
    expect(result.error).toContain('limit must be between 1 and 2000');
  });

  it('should reject limit above 2000', async () => {
    const result: any = await execute({ limit: 2001 });
    expect(result.error).toContain('limit must be between 1 and 2000');
  });

  it('should reject invalid date format', async () => {
    const result: any = await execute({ date: '2026/04/22' });
    expect(result.error).toContain('date must be in YYYY-MM-DD format');
  });
});

// ============================================================
// 无审计日志
// ============================================================

describe('review_daily_audit - empty audit log', () => {
  beforeEach(() => {
    removeAllAuditFiles();
  });

  it('should return empty result when no audit file exists', async () => {
    const result: any = await execute({});

    expect(result.success).toBe(true);
    expect(result.total_calls).toBe(0);
    // 生产文案（index.js:77）现在是英文
    expect(result.message).toContain('No audit records.');
  });
});

// ============================================================
// 日志解析和统计
// ============================================================

describe('review_daily_audit - log analysis', () => {
  beforeAll(() => {
    const dir = path.dirname(AUDIT_FILE);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const entries = [
      { timestamp: '2026-04-22T10:00:00Z', tool_name: 'read_file', session_id: 's1', parameters: {}, result: {}, elapsed_ms: 100 },
      { timestamp: '2026-04-22T10:01:00Z', tool_name: 'read_file', session_id: 's1', parameters: {}, result: {}, elapsed_ms: 200 },
      { timestamp: '2026-04-22T10:02:00Z', tool_name: 'read_file', session_id: 's1', parameters: {}, result: {}, elapsed_ms: 150 },
      { timestamp: '2026-04-22T10:03:00Z', tool_name: 'write_file', session_id: 's1', parameters: {}, result: {}, elapsed_ms: 300 },
      { timestamp: '2026-04-22T11:00:00Z', tool_name: 'browser', session_id: 's2', parameters: {}, result: {}, elapsed_ms: 500 },
      { timestamp: '2026-04-22T11:01:00Z', tool_name: 'browser', session_id: 's2', parameters: {}, result: {}, elapsed_ms: 600 },
      { timestamp: '2026-04-22T11:02:00Z', tool_name: 'browser', session_id: 's2', parameters: {}, result: {}, elapsed_ms: 700 },
      { timestamp: '2026-04-22T11:03:00Z', tool_name: 'browser', session_id: 's2', parameters: {}, result: {}, elapsed_ms: 800 },
      { timestamp: '2026-04-22T11:04:00Z', tool_name: 'browser', session_id: 's2', parameters: {}, result: {}, elapsed_ms: 900 },
    ];

    fs.writeFileSync(AUDIT_FILE, entries.map(e => JSON.stringify(e)).join('\n'));
  });

  afterAll(() => {
    removeAllAuditFiles();
  });

  it('should parse and count tool calls', async () => {
    const result: any = await execute({ limit: 500 });

    expect(result.success).toBe(true);
    expect(result.total_calls).toBe(9);
  });

  it('should group by tool', async () => {
    const result: any = await execute({});

    expect(result.by_tool.read_file).toBe(3);
    expect(result.by_tool.write_file).toBe(1);
    expect(result.by_tool.browser).toBe(5);
  });

  it('should group by session', async () => {
    const result: any = await execute({});

    expect(result.by_session.s1).toBe(4);
    expect(result.by_session.s2).toBe(5);
  });

  it('should identify high frequency tools', async () => {
    const result: any = await execute({});

    // browser 调用 5 次（>=3），应出现在高频工具中
    const browserEntry = result.high_freq_tools.find((t: any) => t.name === 'browser');
    expect(browserEntry).toBeDefined();
    expect(browserEntry.count).toBe(5);
  });

  it('should identify high frequency sessions', async () => {
    const result: any = await execute({});

    // s2 调用 5 次（>=5），应出现在高频会话中
    const s2Entry = result.high_freq_sessions.find((s: any) => s.session_id === 's2');
    expect(s2Entry).toBeDefined();
  });

  it('should filter by date', async () => {
    // 另一天的记录要写进【另一个】文件名，否则 date 过滤读的是同一个文件、
    // 结果条数一样，过滤逻辑等于没测到（生产按文件名分天）。
    const extraEntry = { timestamp: `${OTHER_DATE}T10:00:00Z`, tool_name: 'read_file', session_id: 's3', parameters: {}, result: {}, elapsed_ms: 100 };
    fs.writeFileSync(OTHER_DATE_FILE, JSON.stringify(extraEntry) + '\n');

    const resultAll: any = await execute({});
    const resultFiltered: any = await execute({ date: AUDIT_DATE });

    expect(resultFiltered.total_calls).toBe(9);
    expect(resultAll.total_calls).toBe(10);
    expect(resultFiltered.total_calls).toBeLessThan(resultAll.total_calls);
  });

  it('should skip malformed JSON lines', async () => {
    fs.appendFileSync(AUDIT_FILE, 'not valid json line\n');

    const result: any = await execute({});

    // 不应该崩溃，正常解析有效行
    expect(result.success).toBe(true);
  });
});

// ============================================================
// 元数据验证
// ============================================================

describe('review_daily_audit - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('review_daily_audit');
  });
});