/**
 * ============================================================
 * search_by_tag 工具 - 按标签搜索记忆
 * ============================================================
 * 
 * 职责：
 *   根据标签精确匹配长期记忆库中的记忆。
 * 
 * 匹配模式：
 *   - any: 包含任一标签（OR 逻辑）
 *   - all: 包含所有标签（AND 逻辑）
 * 
 * 使用场景：
 *   - 按分类查找记忆
 *   - 筛选特定主题的记忆
 *   - 结合标签进行精确检索
 * 
 * 注意事项：
 *   - 不涉及向量化，纯标签过滤
 *   - 如需语义搜索，请使用 recall 工具
 * ============================================================
 */

import * as lancedb from '@lancedb/lancedb';
import { LANCE_DB_PATH } from "../../utils/constants.js";


/**
 * search_by_tag 工具的输入参数
 */
interface SearchByTagParams {
  /** 要搜索的标签列表 */
  tags: string[];
  /** 返回条数，默认 10 */
  limit?: number;
  /** 匹配模式：any（包含任一）或 all（包含全部），默认 any */
  match_type?: 'any' | 'all';
}

/**
 * search_by_tag 工具的执行函数
 * 
 * @param args - 包含 tags、limit、match_type 的参数对象
 * @returns 匹配的记忆列表
 */
export async function execute(args: SearchByTagParams) {
  const { tags, limit = 10, match_type = 'any' } = args;
  
  // ============================================================
  // 1. 参数校验
  // ============================================================
  if (!tags || tags.length === 0) {
    return { error: 'tags is required and cannot be empty' };
  }
  
  if (limit < 1 || limit > 100) {
    return { error: 'limit must be between 1 and 100' };
  }
  
  if (match_type !== 'any' && match_type !== 'all') {
    return { error: 'match_type must be "any" or "all"' };
  }
  
  try {
    const db = await lancedb.connect(LANCE_DB_PATH);
    
    // ============================================================
    // 2. 检查表是否存在
    // ============================================================
    const tableNames = await db.tableNames();
    
    if (!tableNames.includes('memories')) {
      return { error: 'memories table not found' };
    }
    
    const table = await db.openTable('memories');
    
    // ============================================================
    // 3. 构建查询
    // ============================================================
    let query = table.query();
    
    if (match_type === 'any') {
      // 包含任一标签（OR 逻辑）
      const conditions = tags.map(tag => `ARRAY_CONTAINS(tags, '${tag}')`).join(' OR ');
      query = query.where(conditions);
    } else {
      // 包含所有标签（AND 逻辑）
      for (const tag of tags) {
        query = query.where(`ARRAY_CONTAINS(tags, '${tag}')`);
      }
    }
    
    // ============================================================
    // 4. 执行查询
    // ============================================================
    const results = await query
      .limit(limit)
      .toArray();
    
    // 洗掉 BigInt（LanceDB 返回的 _rowid 等字段可能是 BigInt）
    const cleanResults = JSON.parse(JSON.stringify(results, (key, value) =>
      typeof value === 'bigint' ? Number(value) : value
    ));
    
    // ============================================================
    // 5. 格式化返回结果
    // ============================================================
    const memories = cleanResults
      .sort((a: any, b: any) => Number(b.timestamp) - Number(a.timestamp))
      .map((r: any) => ({
        id: r.id,
        text: r.text,
        importance: r.importance,
        tags: r.tags,
        timestamp: r.timestamp
      }));
    
    return {
      success: true,
      results: memories,
      count: memories.length,
      query_tags: tags,
      match_type: match_type
    };
    
  } catch (err) {
    console.error('search_by_tag error:', err);
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 工具的元数据（用于动态加载和文档生成）
 */
export const metadata = {
  name: 'search_by_tag',
  description: 'Precisely match memories in the long-term memory database by tags',
  parameters: [
    { name: 'tags', type: 'array', required: true, description: 'The list of tags to search' },
    { name: 'limit', type: 'number', required: false, description: 'The number of results to return, default 10, maximum 100' },
    { name: 'match_type', type: 'string', required: false, description: 'Matching mode: any (contains any) or all (contains all), default any' }
  ],
  returns: {
    success: 'boolean',
    results: 'array - The list of matched memories',
    count: 'number - The number of results returned',
    query_tags: 'array - The tags queried',
    match_type: 'string - The matching mode'
  },
  tags: ['memory', 'search', 'tag', 'filter', 'long-term memory']
};