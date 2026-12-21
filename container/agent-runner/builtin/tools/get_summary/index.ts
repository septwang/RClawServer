/**
 * ============================================================
 * get_summary 工具 - 获取文档摘要
 * ============================================================
 * 
 * 职责：
 *   从 summaries 表中查询指定文档的摘要。
 * 
 * 使用场景：
 *   - 快速了解文档内容，无需读取全文
 *   - 在搜索结果中展示文档摘要
 *   - 配合 summarize_document 使用
 * 
 * 工作流程：
 *   1. 接收文件名
 *   2. 在 summaries 表中按文件名查询
 *   3. 返回摘要内容和时间戳
 * 
 * 注意事项：
 *   - 摘要需要提前通过 summarize_document 工具生成并存入 summaries 表
 *   - 如果文档没有摘要，会返回提示信息
 *   - 不涉及向量化，直接按文件名精确匹配
 * ============================================================
 */

import * as lancedb from '@lancedb/lancedb';
import { LANCE_DB_PATH } from '../../utils/constants.js';
import { resolveScopedMediaBase } from '../../utils/projectPath.js';
import {
  ensureProjectIdColumn,
  escapeSqlLiteral,
  projectScopeClause,
} from '../../utils/projectVectorScope.js';


/**
 * get_summary 工具的输入参数
 */
interface GetSummaryParams {
  /** 文档文件名 */
  filename: string;
  /** 可选：Project id；传了查这个 Project 作用域的摘要 */
  project_id?: string;
}

/**
 * get_summary 工具的执行函数
 * 
 * @param args - 包含 filename 的参数对象
 * @returns 文档摘要内容和元数据
 */
export async function execute(args: GetSummaryParams) {
  const { filename } = args;
  const scope = resolveScopedMediaBase(args.project_id);
  if (!scope.ok) return { error: scope.error };
  
  // ============================================================
  // 1. 参数校验
  // ============================================================
  if (!filename || filename.trim() === '') {
    return { error: 'filename is required and cannot be empty' };
  }
  
  try {
    const db = await lancedb.connect(LANCE_DB_PATH);
    
    // ============================================================
    // 2. 检查表是否存在
    // ============================================================
    const tableNames = await db.tableNames();
    
    if (!tableNames.includes('summaries')) {
      return { 
        success: false,
        message: 'summaries table not found',
        filename: filename.trim()
      };
    }
    
    const table = await db.openTable('summaries');
    await ensureProjectIdColumn(table);
    
    // 按文件名精确匹配
    const results = await table.query()
      .where(`filename = '${escapeSqlLiteral(filename.trim())}' AND ${projectScopeClause(scope.projectId)}`)
      .limit(1)
      .toArray();
    
    // ============================================================
    // 3. 处理结果
    // ============================================================
    if (results.length === 0) {
      return {
        success: false,
        message: `No summary found for "${filename}". Please use summarize_document to get the summary first.`,
        filename: filename.trim()
      };
    }
    
    const summary = results[0] as any;
    
    return {
      success: true,
      filename: filename.trim(),
      ...(scope.projectId ? { project_id: scope.projectId } : {}),
      summary: summary.text,
      timestamp: typeof summary.timestamp === 'bigint' ? Number(summary.timestamp) : summary.timestamp,
      message: `Summary for "${filename}" has been retrieved`
    };
    
  } catch (err) {
    console.error('get_summary error:', err);
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 工具的元数据（用于动态加载和文档生成）
 */
export const metadata = {
  name: 'get_summary',
  description: 'Query the summary of the specified document from the summaries table',
  parameters: [
    { 
      name: 'filename', 
      type: 'string', 
      required: true, 
      description: 'Document file name' 
    },
    {
      name: 'project_id',
      type: 'string',
      required: false,
      description: 'Optional Project id. When provided, look up the summary in that Project scope; omit to look up the private media scope only.'
    }
  ],
  returns: {
    success: 'boolean - Whether the operation was successful',
    filename: 'string - File name',
    summary: 'string - Summary content',
    timestamp: 'number - Timestamp of summary generation',
    message: 'string - Result message'
  },
  tags: ['document', 'summary', 'query', 'cache']
};
