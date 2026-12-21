/**
 * ============================================================
 * consolidate_memories 工具 - 合并相似记忆
 * ============================================================
 * 
 * 职责：
 *   扫描长期记忆库，找出语义相似的记忆并合并，删除重复条目。
 * 
 * 工作流程：
 *   1. 读取 memories 表中的所有记忆及其向量
 *   2. 两两计算余弦相似度
 *   3. 相似度超过阈值的视为重复，保留第一条，删除后续
 *   4. 返回合并和删除的数量
 * 
 * 使用场景：
 *   - 定期整理记忆库，避免冗余
 *   - 用户要求清理重复记忆时
 * 
 * 注意事项：
 *   - 直接操作数据库中的向量，不调用向量服务
 *   - 阈值越高越保守（只合并几乎完全相同的记忆）
 *   - LanceDB 连接无需手动关闭
 * ============================================================
 */

import * as lancedb from '@lancedb/lancedb';
import { LANCE_DB_PATH, DEFAULT_THRESHOLD} from '../../utils/constants.js';

/**
 * consolidate_memories 工具的输入参数
 */
interface ConsolidateMemoriesParams {
  /** 相似度阈值（0-1），默认 0.85。超过此值视为重复 */
  similarity_threshold?: number;
  /** 重要性过滤（预留，暂未使用） */
  importance?: string;
}

/**
 * consolidate_memories 工具的执行函数
 * 
 * @param args - 包含相似度阈值的参数对象
 * @returns 执行结果，包含合并和删除的数量
 */
export async function execute(args: ConsolidateMemoriesParams) {
  const { similarity_threshold = DEFAULT_THRESHOLD, importance = 'highest' } = args;
  
  // ============================================================
  // 1. 参数校验
  // ============================================================
  if (similarity_threshold < 0 || similarity_threshold > 1) {
    return { error: 'similarity_threshold must be between 0 and 1' };
  }
  
  try {
    // ============================================================
    // 2. 连接数据库并检查表是否存在
    // ============================================================
    const db = await lancedb.connect(LANCE_DB_PATH);
    
    const tableNames = await db.tableNames();
    if (!tableNames.includes('memories')) {
      return { error: 'memories table not found' };
    }
    
    const table = await db.openTable('memories');
    
    // ============================================================
    // 3. 获取所有记忆
    // ============================================================
    const allMemories = await table.query().toArray();
    
    if (allMemories.length === 0) {
      return {
        success: true,
        merged_count: 0,
        deleted_count: 0,
        message: 'No memories need to be consolidated.'
      };
    }
    
    // ============================================================
    // 4. 计算相似度并标记重复项
    // ============================================================
    const merged: Map<number, number> = new Map();  // 记录每个基准记忆合并了多少条
    const toDelete = new Set<number>();              // 标记要删除的记忆索引
    
    for (let i = 0; i < allMemories.length; i++) {
      if (toDelete.has(i)) continue;
      
      const current = allMemories[i] as any;
      const currentVec = current.vector.toArray();
      
      for (let j = i + 1; j < allMemories.length; j++) {
        if (toDelete.has(j)) continue;
        
        const other = allMemories[j] as any;
        const otherVec = other.vector.toArray();
        
        // 计算余弦相似度
        let dot = 0;
        let norm1 = 0;
        let norm2 = 0;
        
        for (let k = 0; k < currentVec.length; k++) {
          dot += currentVec[k] * otherVec[k];
          norm1 += currentVec[k] * currentVec[k];
          norm2 += otherVec[k] * otherVec[k];
        }
        
        const similarity = dot / (Math.sqrt(norm1) * Math.sqrt(norm2));
        
        // 超过阈值视为重复
        if (similarity > similarity_threshold) {
          toDelete.add(j);
          merged.set(i, (merged.get(i) || 0) + 1);
        }
      }
    }
    
    // ============================================================
    // 5. 执行删除
    // ============================================================
    const mergedCount = merged.size;
    const deletedCount = toDelete.size;
    
    if (deletedCount > 0) {
      const toDeleteIds = Array.from(toDelete).map(i => (allMemories[i] as any).id);
      for (const id of toDeleteIds) {
        await table.delete(`id = '${id}'`);
      }
    }
    
    // ============================================================
    // 6. 返回结果
    // ============================================================
    return {
      success: true,
      merged_count: mergedCount,
      deleted_count: deletedCount,
      message: `Merged ${mergedCount} groups of similar memories, deleted ${deletedCount} duplicate memories.`
    };
    
  } catch (err) {
    console.error('consolidate_memories error:', err);
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 工具的元数据（用于动态加载和文档生成）
 */
export const metadata = {
  name: 'consolidate_memories',
  description: 'Scan the long-term memory library, merge semantically similar memories, and delete duplicate entries',
  parameters: [
    { 
      name: 'similarity_threshold', 
      type: 'number', 
      required: false, 
      description: 'Similarity threshold (0-1), default 0.85. If it exceeds this value, it is considered a duplicate' 
    },
    { 
      name: 'importance', 
      type: 'string', 
      required: false, 
      description: 'Importance filtering (reserved parameter, not used yet)' 
    }
  ],
  returns: {
    success: 'boolean - Whether the operation was successful',
    merged_count: 'number - The number of memory groups merged',
    deleted_count: 'number - The number of duplicate memories deleted',
    message: 'string - Result message'
  },
  tags: ['memory', 'maintenance', 'deduplication', 'cleanup']
};