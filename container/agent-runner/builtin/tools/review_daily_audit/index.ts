/**
 * ============================================================
 * review_daily_audit 工具 - 回顾审计日志
 * ============================================================
 * 
 * 职责：
 *   回顾指定日期的工具调用记录，供 Agent 自我分析和优化。
 * 
 * 数据来源：
 *   - 审计日志按日期分文件存储：/workspace/group/audit/tool_calls_YYYY-MM-DD.jsonl
 *   - 每次工具调用都会追加一条 JSONL 记录到当天的文件
 * 
 * 使用场景：
 *   - Agent 每日定时回顾："今天我帮用户做了什么？"
 *   - 发现高频工具调用模式，决定是否沉淀为 Skill
 *   - 分析用户行为，优化服务策略
 * 
 * 统计输出：
 *   - 总调用次数
 *   - 按工具分组统计
 *   - 按会话分组统计
 *   - 高频工具（调用 >= 3 次）
 *   - 高频会话（调用 >= 5 次）
 *   - 最近 50 条原始记录
 * 
 * 注意事项：
 *   - 不涉及向量化
 *   - 大量数据时会自动截断，避免上下文爆炸
 *   - 如果指定日期，只读取当天的 audit 文件
 *   - 如果不指定日期，扫描 audit 目录下所有 .jsonl 文件
 * ============================================================
 */

import fs from 'fs-extra';
import path from 'path';
import { AUDIT_DIR } from '../../utils/constants.js';

/**
 * review_daily_audit 工具的输入参数
 */
interface ReviewDailyAuditParams {
  /** 指定日期，格式 YYYY-MM-DD，不传则读取全部 */
  date?: string;
  /** 最大返回记录数，默认 500 */
  limit?: number;
}

/**
 * 审计记录结构
 */
interface AuditRecord {
  session_id: string;
  tool_name: string;
  arguments: Record<string, any>;
  result_preview: string;
  elapsed_ms: number;
  timestamp: number;
  user_query: string;
  success: boolean;
}

/**
 * 根据日期获取审计文件路径
 * @param dateStr - 日期字符串 YYYY-MM-DD
 * @returns 审计文件的完整路径
 */
function getAuditFilePath(dateStr: string): string {
  return path.join(AUDIT_DIR, `tool_calls_${dateStr}.jsonl`);
}

/**
 * 扫描 audit 目录下所有 .jsonl 文件
 * @returns 按文件名排序的 .jsonl 文件路径列表
 */
function scanAllAuditFiles(): string[] {
  if (!fs.existsSync(AUDIT_DIR)) {
    return [];
  }
  return fs.readdirSync(AUDIT_DIR)
    .filter(f => f.startsWith('tool_calls_') && f.endsWith('.jsonl'))
    .sort()
    .map(f => path.join(AUDIT_DIR, f));
}

/**
 * 读取并解析单个 JSONL 文件
 * @param filePath - 文件路径
 * @returns 解析后的审计记录数组
 */
function parseAuditFile(filePath: string): AuditRecord[] {
  const records: AuditRecord[] = [];
  
  if (!fs.existsSync(filePath)) {
    return records;
  }
  
  const content = fs.readFileSync(filePath, 'utf-8');
  const lines = content.split('\n').filter(line => line.trim() !== '');
  
  for (const line of lines) {
    try {
      const record = JSON.parse(line);
      // 确保 timestamp 是数字
      if (typeof record.timestamp === 'bigint') {
        record.timestamp = Number(record.timestamp);
      }
      if (typeof record.elapsed_ms === 'bigint') {
        record.elapsed_ms = Number(record.elapsed_ms);
      }
      records.push(record);
    } catch {
      // 忽略解析失败的行
    }
  }
  
  return records;
}

/**
 * review_daily_audit 工具的执行函数
 * 
 * @param args - 包含 date 和 limit 的参数对象
 * @returns 审计统计和原始记录
 */
export async function execute(args: ReviewDailyAuditParams) {
  const { date, limit = 500 } = args;
  
  // ============================================================
  // 1. 参数校验
  // ============================================================
  if (limit < 1 || limit > 2000) {
    return { error: 'limit must be between 1 and 2000' };
  }
  
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return { error: 'date must be in YYYY-MM-DD format, e.g. 2026-05-01' };
  }
  
  try {
    let records: AuditRecord[] = [];
    
    // ============================================================
    // 2. 读取审计日志
    // ============================================================
    if (date) {
      // 指定日期：只读当天的文件
      const filePath = getAuditFilePath(date);
      if (!fs.existsSync(filePath)) {
        return {
          success: true,
          date: date,
          total_calls: 0,
          by_tool: {},
          by_session: {},
          high_freq_tools: [],
          high_freq_sessions: [],
          raw: [],
          message: `No audit records for ${date}.`
        };
      }
      records = parseAuditFile(filePath);
    } else {
      // 未指定日期：扫描所有 .jsonl 文件
      const allFiles = scanAllAuditFiles();
      if (allFiles.length === 0) {
        return {
          success: true,
          date: 'all',
          total_calls: 0,
          by_tool: {},
          by_session: {},
          high_freq_tools: [],
          high_freq_sessions: [],
          raw: [],
          message: 'No audit records.'
        };
      }
      
      for (const file of allFiles) {
        const fileRecords = parseAuditFile(file);
        records.push(...fileRecords);
      }
    }
    
    if (records.length === 0) {
      return {
        success: true,
        date: date || 'all',
        total_calls: 0,
        by_tool: {},
        by_session: {},
        high_freq_tools: [],
        high_freq_sessions: [],
        raw: [],
        message: 'The audit record is empty or the format is incorrect.'
      };
    }
    
    // ============================================================
    // 3. 限制返回数量（避免上下文爆炸）
    // ============================================================
    const limited = records.slice(-Math.min(limit, records.length));
    
    // ============================================================
    // 4. 统计分析
    // ============================================================
    const byTool: Record<string, number> = {};
    const bySession: Record<string, number> = {};
    
    for (const r of limited) {
      byTool[r.tool_name] = (byTool[r.tool_name] || 0) + 1;
      bySession[r.session_id] = (bySession[r.session_id] || 0) + 1;
    }
    
    // 找出高频工具（调用次数 >= 3）
    const highFreqTools = Object.entries(byTool)
      .filter(([_, count]) => count >= 3)
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count);
    
    // 找出高频会话（调用次数 >= 5）
    const highFreqSessions = Object.entries(bySession)
      .filter(([_, count]) => count >= 5)
      .map(([session_id, count]) => ({ session_id, count }))
      .sort((a, b) => b.count - a.count);
    
    // ============================================================
    // 5. 生成洞察建议
    // ============================================================
    const insights: string[] = [];
    
    if (highFreqTools.length > 0) {
      const topTool = highFreqTools[0];
      insights.push(`High frequency tool: ${topTool.name} (${topTool.count} times), consider saving as a Skill with create_skill.`);
    }
    
    if (highFreqSessions.length > 0) {
      insights.push(`Found ${highFreqSessions.length} high-frequency sessions, recommend reviewing the interaction content.`);
    }
    
    if (limited.length >= limit) {
      insights.push(`The record has reached the upper limit (${limit} records), Narrow the date range to view earlier records.`);
    }
    
    // ============================================================
    // 6. 加工原始记录（去除向量等大字段，只保留关键信息）
    // ============================================================
    const raw = limited.slice(-50).map((r: AuditRecord) => ({
      tool_name: r.tool_name,
      session_id: r.session_id,
      result_preview: r.result_preview,
      elapsed_ms: r.elapsed_ms,
      timestamp: r.timestamp,
      user_query: r.user_query?.slice(0, 100) || '',
      success: r.success
    }));
    
    // ============================================================
    // 7. 返回结果
    // ============================================================
    return {
      success: true,
      date: date || 'all',
      total_calls: limited.length,
      total_records_all: records.length,
      by_tool: byTool,
      by_session: bySession,
      high_freq_tools: highFreqTools,
      high_freq_sessions: highFreqSessions,
      insights: insights,
      raw: raw
    };
    
  } catch (err) {
    console.error('review_daily_audit error:', err);
    return { 
      success: false,
      error: err instanceof Error ? err.message : String(err) 
    };
  }
}

/**
 * 工具的元数据（用于动态加载和文档生成）
 */
export const metadata = {
  name: 'review_daily_audit',
  description: 'Review the tool call records of a specified date, analyze high-frequency patterns, and assist in self-optimization.',
  parameters: [
    { 
      name: 'date', 
      type: 'string', 
      required: false, 
      description: 'The specified date, format YYYY-MM-DD, if not specified, return all' 
    },
    { 
      name: 'limit', 
      type: 'number', 
      required: false, 
      description: 'Maximum return record number, default 500, range 1-2000' 
    }
  ],
  returns: {
    success: 'boolean - Whether successful',
    date: 'string - The queried date',
    total_calls: 'number - The number of calls returned',
    total_records_all: 'number - The total number of all records',
    by_tool: 'object - Grouped by tool',
    by_session: 'object - Grouped by session',
    high_freq_tools: 'array - High frequency tool list (>=3 times)',
    high_freq_sessions: 'array - High frequency session list (>=5 times)',
    insights: 'array - Insights suggestions',
    raw: 'array - The last 50 original records'
  },
  tags: ['audit', 'analytics', 'self-improvement', 'monitoring']
};