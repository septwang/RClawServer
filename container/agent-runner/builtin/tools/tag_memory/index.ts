/**
 * ============================================================
 * tag_memory 工具 - 给记忆添加标签
 * ============================================================
 * 
 * 职责：
 *   给长期记忆库中的指定记忆添加标签。
 * 
 * 工作流程：
 *   1. 接收记忆 ID 和要添加的标签列表
 *   2. 查找记忆是否存在
 *   3. 合并现有标签并去重
 *   4. 更新记忆的标签字段
 * 
 * 使用场景：
 *   - 为记忆添加分类标签
 *   - 补充或修正记忆的标签
 *   - 便于后续按标签检索
 * 
 * 注意事项：
 *   - 不涉及向量化，直接更新数据库
 *   - 标签会自动去重，不会重复添加
 * ============================================================
 */

import * as lancedb from '@lancedb/lancedb';
import { LANCE_DB_PATH } from '../../utils/constants.js';


/**
 * tag_memory 工具的输入参数
 */
interface TagMemoryParams {
  /** 要添加标签的记忆 ID */
  memory_id: string;
  /** 要添加的标签列表 */
  tags: string[];
}

/**
 * tag_memory 工具的执行函数
 * 
 * @param args - 包含 memory_id 和 tags 的参数对象
 * @returns 执行结果，包含更新后的标签列表
 */
export async function execute(args: TagMemoryParams) {
  const { memory_id, tags } = args;
  
  // ============================================================
  // 1. 参数校验
  // ============================================================
  if (!memory_id || memory_id.trim() === '') {
    return { error: 'memory_id is required and cannot be empty' };
  }
  
  if (!tags || tags.length === 0) {
    return { error: 'tags is required and cannot be empty' };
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
    // 3. 查找记忆是否存在
    // ============================================================
    const results = await table.query()
      .where(`id = '${memory_id.trim()}'`)
      .limit(1)
      .toArray();
      
    if (results.length === 0) {
      return { error: `The memory does not exist: ${memory_id}` };
    }
    
    const memory = results[0] as any;
    const existingTags: string[] = memory.tags || [];
    
    // ============================================================
    // 4. 合并标签并去重
    // ============================================================
    const tagSet = new Set<string>();
    for (const tag of existingTags) tagSet.add(tag);
    for (const tag of tags) tagSet.add(tag.trim());
    const newTags = Array.from(tagSet);
    
    // ============================================================
    // 5. 更新记忆的标签
    // ============================================================
    // ★ 必须用新版签名 { where, values } ★
    //   旧版位置参数 update(updates, where) 在本版 lancedb 会被解析错 →
    //   报 "Failed to convert JavaScript value Object [...] into rust type String"；
    //   实测 update({ where, values: { tags: [...] } }) 可正常写 list 列。
    await (table as any).update({
      where: `id = '${memory_id.trim()}'`,
      values: { tags: newTags },
    });
    
    // ============================================================
    // 6. 返回结果
    // ============================================================
    // 计算实际新增的标签
    const addedTags = tags.filter(tag => !existingTags.includes(tag));
    
    return {
      success: true,
      memory_id: memory_id.trim(),
      added_tags: addedTags,
      all_tags: newTags,
      message: `The tags have been added: ${addedTags.join(', ') || 'No new tags'}`
    };
    
  } catch (err) {
    console.error('tag_memory error:', err);
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 工具的元数据（用于动态加载和文档生成）
 */
export const metadata = {
  name: 'tag_memory',
  description: 'Add tags to the specified memory in the long-term memory library',
  parameters: [
    { name: 'memory_id', type: 'string', required: true, description: 'The ID of the memory to add tags to' },
    { name: 'tags', type: 'array', required: true, description: 'The list of tags to add' }
  ],
  returns: {
    success: 'boolean',
    memory_id: 'string',
    added_tags: 'array - The actual added tags',
    all_tags: 'array - The updated list of all tags',
    message: 'string'
  },
  tags: ['memory', 'tag', 'update', 'organize']
};