/**
 * ============================================================
 * search_documents 工具 - 语义搜索文档
 * ============================================================
 * 
 * 职责：
 *   在已索引的文档库中语义搜索相关内容。
 * 
 * 工作流程：
 *   1. 接收用户查询文本
 *   2. 调用向量服务将查询转为语义向量
 *   3. 在 LanceDB 的 documents 表中进行向量相似度搜索
 *   4. 返回相关文档块，按相似度排序
 * 
 * 使用场景：
 *   - 在知识库中查找信息
 *   - 检索已索引的文档内容
 *   - 限定在特定文档内搜索
 * 
 * 注意事项：
 *   - 文档需要先通过 index_documents 工具索引
 *   - 可通过 filename 参数限定搜索范围
 * ============================================================
 */

import * as lancedb from '@lancedb/lancedb';
import type { VectorQuery } from '@lancedb/lancedb';
import { embed } from '../../utils/modelService.js';
import { LANCE_DB_PATH } from '../../utils/constants.js';
import { resolveScopedMediaBase } from '../../utils/projectPath.js';
import {
  ensureProjectIdColumn,
  escapeSqlLiteral,
  projectScopeClause,
} from '../../utils/projectVectorScope.js';



/**
 * search_documents 工具的输入参数
 */
interface SearchDocumentsParams {
  /** 查询内容，语义完整的句子效果最好 */
  query: string;
  /** 返回条数，默认 5，最大 20 */
  limit?: number;
  /** 限定搜索的文档文件名（可选） */
  filename?: string;
  /** 可选：Project id；传了只搜这个 Project 的文档索引（不混私有） */
  project_id?: string;
}

/**
 * search_documents 工具的执行函数
 * 
 * @param args - 包含 query、limit、filename 的参数对象
 * @returns 匹配的文档块列表
 */
export async function execute(args: SearchDocumentsParams) {
  const { query, limit = 5, filename } = args;
  const scope = resolveScopedMediaBase(args.project_id);
  if (!scope.ok) return { error: scope.error };
  
  // ============================================================
  // 1. 参数校验
  // ============================================================
  if (!query || query.trim() === '') {
    return { error: 'query is required and cannot be empty' };
  }
  
  const safeLimit = Math.min(Math.max(1, limit), 20);
  
  try {
    // ============================================================
    // 2. 连接数据库并检查表是否存在
    // ============================================================
    const db = await lancedb.connect(LANCE_DB_PATH);
    
    const tableNames = await db.tableNames();
    if (!tableNames.includes('documents')) {
      return { error: 'documents table not found. Please initialize the database first.' };
    }
    
    const table = await db.openTable('documents');
    await ensureProjectIdColumn(table);
    
    // ============================================================
    // 3. 将查询文本转为语义向量
    // ============================================================
    const queryVector = await embed({
      contents: [{ type: 'text', value: query.trim() }],
      instruction: 'For semantic retrieval of documents matching this query'
    });
    
    // ============================================================
    // 4. 向量相似度搜索
    // ============================================================
    let searchQuery = (table.search(queryVector) as VectorQuery)
      .distanceType('cosine')
      .limit(safeLimit);
    
    // 始终按 project 作用域过滤（空串 = 私有 media，不跨项目混搜）
    const conditions = [projectScopeClause(scope.projectId)];
    if (filename && filename.trim() !== '') {
      conditions.push(`filename = '${escapeSqlLiteral(filename.trim())}'`);
    }
    searchQuery = searchQuery.where(conditions.join(' AND '));
    
    const results = await searchQuery.toArray();
    
    // 洗掉 BigInt（LanceDB 返回的 _rowid 等字段可能是 BigInt）
    const cleanResults = JSON.parse(JSON.stringify(results, (key, value) =>
      typeof value === 'bigint' ? Number(value) : value
    ));
    
    // ============================================================
    // 5. 格式化返回结果
    // ============================================================
    const documents = cleanResults.map((r: any) => ({
      filename: r.filename,
      project_id: r.project_id || '',
      text: r.text,
      chunk_index: r.chunkIndex,
      timestamp: r.timestamp,
      score: r._distance // 余弦距离（0=方向相同，2=方向相反），越小越相似
    }));
    
    return {
      success: true,
      query: query.trim(),
      results: documents,
      count: documents.length,
      filename: filename || null
      ,project_id: scope.projectId || null
    };
    
  } catch (err) {
    console.error('search_documents error:', err);
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 工具的元数据（用于动态加载和文档生成）
 */
export const metadata = {
  name: 'search_documents',
  description: 'Semantic search for related content in the indexed document library',
  parameters: [
    { name: 'query', type: 'string', required: true, description: 'The query content, a sentence with complete semantics is best' },
    { name: 'limit', type: 'number', required: false, description: 'The number of results to return, default 5, maximum 20' },
    { name: 'filename', type: 'string', required: false, description: 'The name of the document to search, only search the document with the specified name' }
    ,{ name: 'project_id', type: 'string', required: false, description: 'Optional Project id. When provided, search only that Project document scope. Omit to search only the private media scope; Project and private indexes are not mixed.' }
  ],
  returns: {
    success: 'boolean',
    query: 'string',
    results: 'array - The list of matched document chunks',
    count: 'number',
    filename: 'string | null'
  },
  tags: ['document', 'search', 'semantic', 'vector', 'retrieval']
};
