/**
 * ============================================================
 * search_skills 工具 - 语义搜索技能
 * ============================================================
 * 
 * 职责：
 *   在技能库中语义搜索相关技能，返回技能的完整内容。
 * 
 * 工作流程：
 *   1. Agent 根据用户需求编写查询文本
 *   2. 调用向量服务将查询转为语义向量
 *   3. 在 LanceDB 的 skills 表中搜索最相似的技能
 *   4. 返回相关技能的完整信息（名称、描述、完整内容）
 * 
 * 使用场景：
 *   - 用户询问"有什么技能可以帮助我分析数据"
 *   - Agent 需要查找可复用的技能
 *   - 发现系统中已有的能力
 * 
 * 注意事项：
 *   - 技能需先通过 create_skill 工具创建
 *   - 返回的技能内容可直接用于 load_skill
 * ============================================================
 */

import * as lancedb from '@lancedb/lancedb';
import type { VectorQuery } from '@lancedb/lancedb';
import { embed } from '../../utils/modelService.js';
import { LANCE_DB_PATH } from '../../utils/constants.js';



/**
 * search_skills 工具的输入参数
 */
interface SearchSkillsParams {
  /** 查询内容，描述需要什么样的技能 */
  query: string;
  /** 返回条数，默认 5，最大 10 */
  limit?: number;
}

/**
 * search_skills 工具的执行函数
 * 
 * @param args - 包含 query 和 limit 的参数对象
 * @returns 匹配的技能列表
 */
export async function execute(args: SearchSkillsParams) {
  const { query, limit = 5 } = args;
  
  // ============================================================
  // 1. 参数校验
  // ============================================================
  if (!query || query.trim() === '') {
    return { error: 'query is required and cannot be empty' };
  }
  
  const safeLimit = Math.min(Math.max(1, limit), 10);
  
  try {
    // ============================================================
    // 2. 连接数据库并检查表是否存在
    // ============================================================
    const db = await lancedb.connect(LANCE_DB_PATH);
    
    const tableNames = await db.tableNames();
    if (!tableNames.includes('skills')) {
      return { error: 'skills table not found. Please initialize the database first.' };
    }
    
    const table = await db.openTable('skills');
    
    // ============================================================
    // 3. 将查询文本转为语义向量
    // ============================================================
    const queryVector = await embed({
      contents: [{ type: 'text', value: query.trim() }],
      instruction: 'For semantic retrieval of Agent skills matching this query'
    });
    
    // ============================================================
    // 4. 向量相似度搜索
    // ============================================================
    const results = await (table.search(queryVector) as VectorQuery)
      .distanceType('cosine')
      .limit(safeLimit)
      .toArray();
    
    // 洗掉 BigInt（LanceDB 返回的 _rowid 等字段可能是 BigInt）
    const cleanResults = JSON.parse(JSON.stringify(results, (key, value) =>
      typeof value === 'bigint' ? Number(value) : value
    ));
    
    const skills = cleanResults.map((r: any) => ({
      name: r.name,
      description: r.description || '',
      content: r.content,
      created_at: r.created_at,
      updated_at: r.updated_at,
      score: r._distance
    }));
      
    return {
      success: true,
      query: query.trim(),
      results: skills,
      count: skills.length
    };
    
  } catch (err) {
    console.error('search_skills error:', err);
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 工具的元数据（用于动态加载和文档生成）
 */
export const metadata = {
  name: 'search_skills',
  description: 'Semantic search for related skills in the skill library, return the complete content of the skill',
  parameters: [
    { name: 'query', type: 'string', required: true, description: 'Query content, describe what kind of skill is needed' },
    { name: 'limit', type: 'number', required: false, description: 'The number of results to return, default 5, maximum 10' }
  ],
  returns: {
    success: 'boolean',
    query: 'string',
    results: 'array - The list of matched skills',
    count: 'number'
  },
  tags: ['skill', 'search', 'semantic', 'vector']
};