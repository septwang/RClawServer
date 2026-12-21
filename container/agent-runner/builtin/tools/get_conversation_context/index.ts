/**
 * ============================================================
 * get_conversation_context 工具 - 检索对话历史上下文
 * ============================================================
 * 
 * 职责：
 *   从对话历史（conversations 表）中语义检索相关的对话片段。
 * 
 * 工作流程：
 *   1. 接收查询文本、可选的会话ID和返回数量限制
 *   2. 调用向量服务的 embed 接口将查询转为语义向量
 *   3. 在 LanceDB 的 conversations 表中进行向量相似度搜索
 *   4. 返回相关的对话记录，按相似度排序
 * 
 * 使用场景：
 *   - 回忆之前讨论过的话题
 *   - 理解当前对话的上下文
 *   - 查找用户之前提到过的信息
 *   - 回答需要引用历史对话的问题
 * 
 * 注意事项：
 *   - 本工具只检索 conversations 表（对话历史）
 *   - 如需检索长期记忆，请使用 recall 工具
 *   - 如果指定 session_id，则只在该会话内搜索
 * ============================================================
 */

import * as lancedb from '@lancedb/lancedb';
import type { VectorQuery } from '@lancedb/lancedb';
import { embed } from '../../utils/modelService.js';
import { LANCE_DB_PATH } from '../../utils/constants.js';



/**
 * get_conversation_context 工具的输入参数
 */
interface GetConversationContextParams {
  /** 查询内容，描述你想找的对话内容 */
  query: string;
  /** 会话ID，不传则搜索所有会话 */
  session_id?: string;
  /** 返回条数，默认 5，最大 20 */
  limit?: number;
}

/**
 * get_conversation_context 工具的执行函数
 * 
 * @param args - 包含 query、可选 session_id 和 limit 的参数对象
 * @returns 执行结果，包含匹配的对话记录列表
 */
export async function execute(args: GetConversationContextParams) {
  const { query, session_id, limit = 5 } = args;
  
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
    
    if (!tableNames.includes('conversations')) {
      return { error: 'conversations table not found. Please initialize the database first.' };
    }
    
    const table = await db.openTable('conversations');
    
    // ============================================================
    // 3. 将查询文本转为语义向量
    // ============================================================
    const queryVector = await embed({
      contents: [{ type: 'text', value: query.trim() }],
      instruction: 'for semantic retrieval query of conversation history'
    });
    
    // ============================================================
    // 4. 向量相似度搜索
    // ============================================================
    let searchQuery = (table.search(queryVector) as VectorQuery)
      .distanceType('cosine')
      .limit(safeLimit);
    
    if (session_id) {
      searchQuery = searchQuery.where(`sessionId = '${session_id}'`);
    }
    
    const results = await searchQuery.toArray();
    
    // 洗掉 BigInt（LanceDB 返回的 _rowid 等字段可能是 BigInt）
    const cleanResults = JSON.parse(JSON.stringify(results, (key, value) =>
      typeof value === 'bigint' ? Number(value) : value
    ));
    // ============================================================
    // 5. 格式化返回结果
    // ============================================================
    const conversations = cleanResults.map((r: any) => ({
      role: r.role,
      content: r.content,
      sessionId: r.sessionId,
      timestamp: r.timestamp,
      score: r._distance
    }));
    
    return {
      success: true,
      query: query.trim(),
      results: conversations,
      count: conversations.length,
      session_id: session_id || 'all'
    };
    
  } catch (err) {
    console.error('get_conversation_context error:', err);
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 工具的元数据（用于动态加载和文档生成）
 */
export const metadata = {
  name: 'get_conversation_context',
  description: 'When you need to recall what was discussed earlier in this or previous conversations, use this tool. Provide a query describing what you want to find, and it returns semantically similar conversation fragments. Use this BEFORE answering questions that reference past discussions.',
  parameters: [
    { 
      name: 'query', 
      type: 'string', 
      required: true, 
      description: 'Query content, describe the conversation content you want to find' 
    },
    { 
      name: 'session_id', 
      type: 'string', 
      required: false, 
      description: 'Session ID, if not passed, search all sessions' 
    },
    { 
      name: 'limit', 
      type: 'number', 
      required: false, 
      description: 'Return number, default 5, maximum 20' 
    }
  ],
  returns: {
    success: 'boolean - Whether the operation was successful',
    query: 'string - Original query content',
    results: 'array - Matched conversation record list, each item contains role, content, sessionId, timestamp, score',
    count: 'number - The number of returned records',
    session_id: 'string - The session ID searched, all means all sessions'
  },
  tags: ['conversation', 'context', 'search', 'history', 'semantic']
};