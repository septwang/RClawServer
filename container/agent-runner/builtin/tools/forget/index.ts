/**
 * ============================================================
 * forget 工具 - 删除指定的记忆
 * ============================================================
 * 
 * 职责：
 *   从长期记忆库（memories 表）中删除指定的记忆。
 * 
 * 使用场景：
 *   - 用户要求忘记某些信息
 *   - 清理错误或过时的记忆
 *   - 隐私保护（删除敏感记忆）
 * 
 * 安全机制：
 *   - 需要 confirm=true 确认删除（防止误操作）
 *   - 删除前检查记忆是否存在
 *   - 返回被删除的记忆内容供确认
 * 
 * 注意事项：
 *   - 删除操作不可逆，无法恢复
 *   - 不涉及向量化，直接按 ID 删除
 * ============================================================
 */

import * as lancedb from '@lancedb/lancedb';
import { LANCE_DB_PATH } from '../../utils/constants.js';

/**
 * forget 工具的输入参数
 */
interface ForgetParams {
  /** 要删除的记忆 ID */
  memory_id: string;
  /** 确认删除（必须为 true 才执行） */
  confirm?: boolean;
}

/**
 * forget 工具的执行函数
 * 
 * @param args - 包含 memory_id 和 confirm 的参数对象
 * @returns 执行结果，包含被删除的记忆信息
 */
export async function execute(args: ForgetParams) {
  const { memory_id, confirm = false } = args;
  
  // ============================================================
  // 1. 参数校验
  // ============================================================
  if (!memory_id || memory_id.trim() === '') {
    return { error: 'memory_id is required and cannot be empty' };
  }
  
  // ============================================================
  // 2. 确认检查（防止误操作）
  // ============================================================
  if (!confirm) {
    return {
      success: false,
      message: 'Please set confirm=true to confirm deletion. This operation is irreversible.',
      memory_id: memory_id
    };
  }
  
  try {
    const db = await lancedb.connect(LANCE_DB_PATH);
    
    // ============================================================
    // 3. 检查表是否存在
    // ============================================================
    const tableNames = await db.tableNames();
    
    if (!tableNames.includes('memories')) {
      return { error: 'memories table not found' };
    }
    
    const table = await db.openTable('memories');
    
    // ============================================================
    // 4. 查找记忆是否存在
    // ============================================================
    const results = await table.query()
      .where(`id = '${memory_id.trim()}'`)
      .limit(1)
      .toArray();
      
    if (results.length === 0) {
      return { error: `Memory does not exist: ${memory_id}` };
    }
    
    const memory = results[0] as any;
    
    // ============================================================
    // 5. 执行删除
    // ============================================================
    await table.delete(`id = '${memory_id.trim()}'`);
    
    // ============================================================
    // 6. 返回结果
    // ============================================================
    return {
      success: true,
      message: `Memory has been deleted: ${memory_id}`,
      memory_id: memory_id,
      deleted_content: memory.text?.slice(0, 200) + (memory.text?.length > 200 ? '...' : ''),
      importance: memory.importance,
      tags: (memory.tags as any)?.toArray?.() ?? memory.tags,
      // ★ tags 读回来是 Utf8Vector 包装对象 ✗ 不是数组 → 转普通数组再返回 ★
    };
    
  } catch (err) {
    console.error('forget error:', err);
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 工具的元数据（用于动态加载和文档生成）
 */
export const metadata = {
  name: 'forget',
  description: 'Delete specified memory from long-term memory database. Please first call the recall tool to find the memory ID to be deleted, then call this tool to delete it.',
  parameters: [
    { 
      name: 'memory_id', 
      type: 'string', 
      required: true, 
      description: 'The ID of the memory to be deleted' 
    },
    { 
      name: 'confirm', 
      type: 'boolean', 
      required: true, 
      description: 'Confirm deletion, must be true to execute' 
    }
  ],
  returns: {
    success: 'boolean - Whether the operation was successful',
    message: 'string - The result message',
    memory_id: 'string - The ID of the deleted memory',
    deleted_content: 'string - The preview of the deleted memory content',
    importance: 'string - The importance level of the memory',
    tags: 'array - The tags of the memory'
  },
  tags: ['memory', 'delete', 'forget', 'privacy']
};