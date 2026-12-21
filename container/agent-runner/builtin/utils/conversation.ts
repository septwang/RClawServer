/**
 * ============================================================
 * conversation.ts - 对话存储模块
 * ============================================================
 * 
 * 本模块负责将对话消息存入 LanceDB 的 conversations 表。
 * 
 * 调用时机：
 *   - sessionManager.appendMessage() 内部调用
 *   - 每次存储用户消息或助手回复时
 * 
 * ============================================================
 */

import * as lancedb from '@lancedb/lancedb';
import { embed } from './modelService.js';
import { LANCE_DB_PATH } from './constants.js';

/**
 * 保存对话消息到向量数据库
 * 
 * @param sessionId - 会话 ID
 * @param role - 消息角色（user / assistant）
 * @param content - 消息内容
 * @param vector - 可选的预计算向量（不传则自动向量化）
 * @returns true = 保存成功，false = 保存失败
 */
export async function saveConversation(
  sessionId: string,
  role: string,
  content: string,
  vector?: number[]
): Promise<boolean> {
  try {
    // 连接 LanceDB
    const db = await lancedb.connect(LANCE_DB_PATH);
    const tableNames = await db.tableNames();
    
    // 确保 conversations 表存在
    if (!tableNames.includes('conversations')) {
      console.error('conversations table not found');
      return false;
    }
    
    const table = await db.openTable('conversations');
    
    // 如果没有传入向量，自动向量化
    // 使用新的统一 embed 接口
    const embedding = vector || await embed({
      contents: [{ type: 'text', value: content }],
      instruction: 'For conversation semantic storage and retrieval'  // 帮助模型理解这是对话内容
    });
    
    // 插入记录
    await table.add([{
      id: crypto.randomUUID(),
      sessionId,
      role,
      content,
      vector: embedding,
      timestamp: Date.now()
    }]);
    
    return true;
  } catch (err) {
    console.error('saveConversation error:', err);
    return false;
  }
}