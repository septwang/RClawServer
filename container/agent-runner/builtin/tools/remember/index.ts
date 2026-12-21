/**
 * ============================================================
 * remember 工具 - 存入长期记忆
 * ============================================================
 * 
 * 职责：
 *   将信息存入长期记忆库（memories 表），自动进行语义向量化。
 * 
 * 工作流程：
 *   1. 接收要记忆的内容、重要性、标签
 *   2. 调用向量服务的 embed 接口将内容转为语义向量
 *   3. 存入 LanceDB 的 memories 表
 *   4. 返回成功确认
 * 
 * 使用场景：
 *   - 记录用户偏好和习惯
 *   - 保存重要的对话要点
 *   - 存储需要后续回忆的知识
 *   - 记住用户明确要求记住的信息
 * ============================================================
 */

import * as lancedb from '@lancedb/lancedb';
import { embed } from '../../utils/modelService.js';
import { LANCE_DB_PATH } from '../../utils/constants.js';

/**
 * remember 工具的输入参数
 */
interface RememberParams {
  /** 要记忆的内容，语义完整的句子或段落效果最好 */
  content: string;
  /** 重要性等级：high / medium / low，默认 medium */
  importance?: string;
  /** 标签列表，用于分类检索，如 ["用户偏好", "重要"] */
  tags?: string[];
}

/**
 * remember 工具的执行函数
 * 
 * @param args - 包含 content、importance、tags 的参数对象
 * @returns 执行结果，包含成功状态和消息
 */
export async function execute(args: RememberParams) {
  const { content, importance = 'medium', tags = [] } = args;
  
  // ============================================================
  // 1. 参数校验
  // ============================================================
  if (!content || content.trim() === '') {
    return { error: 'content is required and cannot be empty' };
  }
  
  // 校验 importance 值
  const validImportance = ['high', 'medium', 'low'];
  if (!validImportance.includes(importance)) {
    return { error: `importance must be one of: ${validImportance.join(', ')}` };
  }
  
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
    // 3. 将内容转为语义向量
    // ============================================================
    const vector = await embed({
      contents: [{ type: 'text', value: content.trim() }],
      instruction: 'For long-term memory semantic storage and retrieval'
    });
    
    // ============================================================
    // 4. 存入 memories 表
    // ============================================================
    await table.mergeInsert('id')
    .whenMatchedUpdateAll()
    .whenNotMatchedInsertAll()
    .execute([{
        id: crypto.randomUUID(),
        text: content.trim(),
        vector: vector,
        importance: importance,
        tags: tags,
        timestamp: Date.now()
    }]);
    
    return {
      success: true,
      message: `Memory has been saved, importance: ${importance}`,
      content: content.trim(),
      importance,
      tags
    };
    
  } catch (err) {
    console.error('remember error:', err);
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 工具的元数据（用于动态加载和文档生成）
 */
export const metadata = {
  name: 'remember',
  description: 'Save information into the long-term memory library, automatically perform semantic vectorization, and support subsequent semantic retrieval',
  parameters: [
    { 
      name: 'content', 
      type: 'string', 
      required: true, 
      description: 'The content to remember, a semantic complete sentence or paragraph is best' 
    },
    { 
      name: 'importance', 
      type: 'string', 
      required: false, 
      description: 'Importance level: high / medium / low, default medium' 
    },
    { 
      name: 'tags', 
      type: 'array', 
      required: false, 
      description: 'Tag list, used for classification retrieval, such as ["user preferences", "important"]' 
    }
  ],
  returns: {
    success: 'boolean - Whether successful',
    message: 'string - Result message',
    content: 'string - The saved content',
    importance: 'string - Importance level',
    tags: 'array - Tag list'
  },
  tags: ['memory', 'storage', 'save', 'vector', 'long-term']
};