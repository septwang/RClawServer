/**
 * ============================================================
 * memory_stats 工具 - 记忆统计信息
 * ============================================================
 * 
 * 职责：
 *   统计长期记忆库（memories 表）的数量和分布。
 * 
 * 使用场景：
 *   - 用户想知道"我记住了多少东西"
 *   - 了解记忆库规模和重要性分布
 *   - 调试和监控
 * 
 * ============================================================
 */

import * as lancedb from '@lancedb/lancedb';
import { LANCE_DB_PATH } from '../../utils/constants.js';


export async function execute() {
  try {
    const db = await lancedb.connect(LANCE_DB_PATH);
    const tableNames = await db.tableNames();
    
    if (!tableNames.includes('memories')) {
      return { error: 'memories table not found' };
    }
    
    const table = await db.openTable('memories');
    const all = await table.query().toArray();
    
    const stats = {
      total: all.length,
      by_importance: {
        high: all.filter((m: any) => m.importance === 'high').length,
        medium: all.filter((m: any) => m.importance === 'medium').length,
        low: all.filter((m: any) => m.importance === 'low').length
      },
      oldest_timestamp: all.length > 0 
        ? Math.min(...all.map((m: any) => Number(m.timestamp)))  
        : null,
      newest_timestamp: all.length > 0 
        ? Math.max(...all.map((m: any) => Number(m.timestamp))) 
        : null
    };
    
    return { success: true, stats };
    
  } catch (err) {
    console.error('memory_stats error:', err);
    return { error: err instanceof Error ? err.message : String(err) };
  }
}
/**
 * 工具的元数据（用于动态加载和文档生成）
 */
// memory_stats - 补 returns
export const metadata = {
  name: 'memory_stats',
  description: 'Check the statistics of the long-term memory library',
  parameters: [],   // ★ 必须是数组（同上）★
  returns: {
    success: 'boolean - Whether successful',
    stats: 'object - Statistics of the long-term memory library',
  },
  tags: ['memory', 'stats', 'monitoring']
};