/**
 * ============================================================
 * recall 工具 - 从长期记忆检索
 * ============================================================
 * 
 * 职责：
 *   从长期记忆库（memories 表）中语义检索相关记忆。
 * 
 * 工作流程：
 *   1. 接收用户查询文本和返回数量限制
 *   2. 调用向量服务的 embed 接口将查询转为语义向量
 *   3. 在 LanceDB 的 memories 表中进行向量相似度搜索
 *   4. 返回相关记忆列表，按相似度排序
 * 
 * 使用场景：
 *   - 回忆用户的偏好和习惯
 *   - 查找之前保存的重要信息
 *   - 检索相关的知识条目
 *   - 回答需要历史记忆的问题
 * ============================================================
 */

import * as lancedb from '@lancedb/lancedb';
import type { VectorQuery } from '@lancedb/lancedb';
import { embed } from '../../utils/modelService.js';
import { LANCE_DB_PATH } from '../../utils/constants.js';



/**
 * recall 工具的输入参数
 */
interface RecallParams {
  /** 查询内容，语义完整的句子效果最好 */
  query: string;
  /** 返回条数，默认 5，最大 20 */
  limit?: number;
}

/**
 * recall 工具的执行函数
 * 
 * @param args - 包含 query 和可选 limit 的参数对象
 * @returns 执行结果，包含匹配的记忆列表
 */
export async function execute(args: RecallParams) {
  const { query, limit = 5 } = args;
  
  // ============================================================
  // 1. 参数校验
  // ============================================================
  if (!query || query.trim() === '') {
    return { error: 'query is required and cannot be empty' };
  }
  
  const safeLimit = Math.min(Math.max(1, limit), 20);
  
  try {
    const db = await lancedb.connect(LANCE_DB_PATH);
    
    // ============================================================
    // 2. 检查表是否存在
    // ============================================================
    const tableNames = await db.tableNames();
    
    if (!tableNames.includes('memories')) {
      return { error: 'memories table not found. Please initialize the database first.' };
    }
    
    const table = await db.openTable('memories');
    
    // ============================================================
    // 3. 将查询文本转为语义向量
    // ============================================================
    const queryVector = await embed({
      contents: [{ type: 'text', value: query.trim() }],
      instruction: 'For long-term memory semantic retrieval query'
    });
    
    // ============================================================
    // 4. 向量相似度搜索
    // ============================================================
    const results = await (table.search(queryVector) as VectorQuery)
      .distanceType('cosine')
      .limit(safeLimit)
      .toArray();
    
    // ============================================================
    // 5. 格式化返回结果
    // ============================================================
    const memories = results.map((r: any) => ({
      id: r.id,
      text: r.text,
      importance: r.importance,
      tags: r.tags,
      timestamp: typeof r.timestamp === 'bigint' ? Number(r.timestamp) : r.timestamp,
      score: typeof r._distance === 'bigint' ? Number(r._distance) : r._distance
    }));
    
    return {
      success: true,
      query: query.trim(),
      results: memories,
      count: memories.length
    };
    
  } catch (err) {
    console.error('recall error:', err);
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 工具的元数据（用于动态加载和文档生成）
 */
export const metadata = {
  name: 'recall',
  description: 'Retrieve relevant memories from the long-term memory library, return results sorted by similarity, and obtain the unique identifier of the memory for the forget tool to delete the memory.',
  parameters: [
    { 
      name: 'query', 
      type: 'string', 
      required: true, 
      description: 'Query content, a semantic complete sentence is best' 
    },
    { 
      name: 'limit', 
      type: 'number', 
      required: false, 
      description: 'Return number, default 5, maximum 20' 
    }
  ],
  returns: {
    success: 'boolean - Whether successful',
    query: 'string - Original query content',
    results: 'array - Matching memory list, each item contains the following fields:',
    'results[].id': 'string - The unique identifier of the memory, which can be used by the forget tool to delete the memory',
    'results[].text': 'string - The text content of the memory',
    'results[].importance': 'string - Importance level: high / medium / low',
    'results[].tags': 'array - The list of tags of the memory',
    'results[].timestamp': 'number - The timestamp of the memory creation (milliseconds)',
    'results[].score': 'number - Semantic similarity score (the smaller the more similar)',
    count: 'number - The number of memories returned'
  },
  tags: ['memory', 'search', 'retrieval', 'vector', 'semantic']
};