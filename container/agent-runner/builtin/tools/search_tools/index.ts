/**
 * ============================================================
 * search_tools 工具 - 语义搜索工具
 * ============================================================
 * 
 * 在工具库中语义搜索相关工具。
 * 
 * 工作流程：
 *   1. 接收查询文本（描述想找什么工具）
 *   2. 调用向量服务将查询转为语义向量
 *   3. 在 LanceDB 的 tools 表中搜索最相似的工具
 *   4. 返回相关工具列表，parameters 以结构化数组返回
 * 
 * 使用场景：
 *   - 用户询问"有什么工具可以帮我搜索文件"
 *   - Agent 需要发现可用工具
 *   - 查找特定功能的工具
 * 
 * 注意事项：
 *   - 工具库在 Agent 创建时自动预置
 *   - 返回的工具信息可直接用于 function calling
 *   - parameters 为结构化数组，与 metadata.parameters 格式一致
 *   - example 为 JSON 字符串，LLM 可直接理解
 *   - scenarios / notes 为辅助说明，不参与向量化
 * 
 * ============================================================
 * 表结构与向量化说明
 * ============================================================
 * 
 * tools 表字段:
 *   - name, description, usage, parameters → 参与向量化（核心检索字段）
 *   - scenarios, notes, example → 只存储，不参与向量化
 *   - tags → 只存储，可用于标签过滤（search_by_tag）
 * 
 * ============================================================
 */

import * as lancedb from '@lancedb/lancedb';
import type { VectorQuery } from '@lancedb/lancedb';
import { embed } from '../../utils/modelService.js';
import { LANCE_DB_PATH } from '../../utils/constants.js';

interface SearchToolsParams {
  query: string;
  limit?: number;
}

export async function execute(args: SearchToolsParams) {
  const { query, limit = 5 } = args;
  
  if (!query || query.trim() === '') {
    return { error: 'query is required and cannot be empty' };
  }
  
  const safeLimit = Math.min(Math.max(1, limit), 10);
  
  try {
    const db = await lancedb.connect(LANCE_DB_PATH);
    
    const tableNames = await db.tableNames();
    if (!tableNames.includes('tools')) {
      return { error: 'tools table not found. Please initialize the database first.' };
    }
    
    const table = await db.openTable('tools');
    
    // 向量相似度搜索
    const queryVector = await embed({
      contents: [{ type: 'text', value: query.trim() }],
      instruction: 'For semantic retrieval of Agent tools matching this query'
    });
    
    const results = await (table.search(queryVector) as VectorQuery)
      .distanceType('cosine')
      .limit(safeLimit)
      .toArray();
    
    // 洗掉 BigInt（LanceDB 返回的 _rowid 等字段可能是 BigInt）
    const cleanResults = JSON.parse(JSON.stringify(results, (key, value) =>
      typeof value === 'bigint' ? Number(value) : value
    ));
    
    // 格式化返回结果
    // parameters 已是结构化数组，直接返回
    // example 是 JSON 字符串，LLM 可直接理解
    const tools = cleanResults.map((r: any) => ({
      name: r.name,
      description: r.description,
      usage: r.usage,
      parameters: r.parameters || [],
      scenarios: r.scenarios,
      notes: r.notes,
      example: r.example,
      tags: r.tags,
      score: r._distance,
    }));
    
    return {
      success: true,
      query: query.trim(),
      results: tools,
      count: tools.length
    };
    
  } catch (err) {
    console.error('search_tools error:', err);
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

export const metadata = {
  name: 'search_tools',
  description: 'Semantic search for related tools in the tool library',
  parameters: [
    { name: 'query', type: 'string', required: true, description: 'Query content, describe what kind of tool is needed' },
    { name: 'limit', type: 'number', required: false, description: 'The number of results to return, default 5, maximum 10' }
  ],
  returns: {
    success: 'boolean',
    query: 'string',
    results: 'array - The list of matched tools, parameters is a structured array, example is a JSON string',
    count: 'number'
  },
  tags: ['tool', 'search', 'semantic', 'vector', 'discovery']
};