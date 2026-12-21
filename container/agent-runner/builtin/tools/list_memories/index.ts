/**
 * ============================================================
 * list_memories 工具 - 列出所有记忆
 * ============================================================
 * 
 * 职责：
 *   列出长期记忆库（memories 表）中的所有记忆。
 * 
 * 使用场景：
 *   - 用户想知道"我记住了什么"
 *   - 查看记忆库概况
 *   - 调试和检查记忆内容
 * 
 * 注意事项：
 *   - 不涉及向量化，普通数据库查询
 *   - 返回结果按时间倒序排列
 * ============================================================
 */

import * as lancedb from '@lancedb/lancedb';
import { LANCE_DB_PATH } from '../../utils/constants.js';


interface ListMemoriesParams {
  /** 重要性过滤：high / medium / low，不传则返回全部 */
  importance?: string;
  /** 返回条数，默认 50 */
  limit?: number;
}

export async function execute(args: ListMemoriesParams) {
  const { importance, limit = 50 } = args;
  
  try {
    const db = await lancedb.connect(LANCE_DB_PATH);
    
    const tableNames = await db.tableNames();
    
    if (!tableNames.includes('memories')) {
      return { error: 'memories table not found' };
    }
    
    const table = await db.openTable('memories');
    
    // 获取总数
    const totalCount = await table.countRows();
    
    // 构建查询
    let query = table.query();
    if (importance) {
      query = query.where(`importance = '${importance}'`);
    }
    
    const results = await query.limit(limit).toArray();
    
    const memories = results
      .sort((a: any, b: any) => Number(b.timestamp) - Number(a.timestamp))
      .map((r: any) => ({
        id: r.id,
        text: r.text,
        importance: r.importance,
        tags: r.tags,
        timestamp: typeof r.timestamp === 'bigint' ? Number(r.timestamp) : r.timestamp
      }));
    
    return {
      success: true,
      count: memories.length,
      total: totalCount,
      memories
    };
    
  } catch (err) {
    console.error('list_memories error:', err);
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

export const metadata = {
  name: 'list_memories',
  description: 'List all memories in the long-term memory library, support filtering by importance',
  parameters: [
    { name: 'importance', type: 'string', required: false, description: 'Importance filtering: high / medium / low' },
    { name: 'limit', type: 'number', required: false, description: 'Return number, default 50' }
  ],
  returns: {
    success: 'boolean',
    count: 'number - The number of memories returned this time',
    total: 'number - Total number of memory libraries',
    memories: 'array - Memory list'
  },
  tags: ['memory', 'list', 'query']
};