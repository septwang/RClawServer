/**
 * ============================================================
 * maintain_vector_index 工具 - 维护向量索引（智能版 v2）
 * ============================================================
 * 
 * 职责：
 *   定期维护 LanceDB 各表的向量索引，确保语义搜索性能不随数据量增长而下降。
 * 
 * 维护的表（共 7 个）：
 *   - conversations: 对话历史，用于 get_conversation_context
 *   - memories: 长期记忆，用于 recall
 *   - tools: 工具描述，用于 search_tools
 *   - documents: 文档内容，用于 search_documents
 *   - images: 图片向量，用于 search_images
 *   - summaries: 文档摘要，用于 get_summary
 *   - skills: Agent 技能，用于 search_skills
 * 
 * ============================================================
 * 索引策略（全部逻辑在本文件内完成，无外部依赖）
 * ============================================================
 * 
 * 本工具通过定时任务定期执行。每次执行时对每个表做以下判断：
 * 
 *   1. 表不存在 → 状态: skipped（跳过，不报错）
 * 
 *   2. 表存在但数据量 < 256 条 → 状态: insufficient
 *      - 原因：IVF_PQ 索引训练需要最少 256 条数据
 *      - 不创建索引，等下次数据量达标后再处理
 * 
 *   3. 数据量达标且无索引 → 状态: created
 *      - 分区数按 sqrt(数据量) 动态计算
 *      - 例如：1000 条数据 → 31 个分区，10000 条 → 100 个分区
 * 
 *   4. 已有索引，分区数仍在合理范围 → 状态: optimized
 *      - 合理范围：当前分区数在理想值的 0.5x ~ 2x 之间
 *      - 执行 optimize() 增量更新新数据，不重建索引
 * 
 *   5. 已有索引，但分区数偏差过大 → 状态: rebuilt
 *      - 偏差过大：分区数 > 理想值 2x 或 < 理想值 0.5x
 *      - 说明数据量变化很大，删除旧索引，用新的分区数重建
 *      - 例如：数据从 1000 涨到 10000，分区数从 31 重建为 100
 * 
 *   6. 任何异常 → 状态: failed
 *      - 捕获错误并记录，不阻塞其他表的处理
 * 
 * ============================================================
 * 设计原理
 * ============================================================
 * 
 * 【为什么分区数要跟随数据量动态调整？】
 *   IVF 索引把向量空间划分成 N 个格子（聚类中心）。
 *   搜索时只扫描最近的几个格子，不用全表扫描。
 *   
 *   格子太少：每个格子里的向量太多，搜索退化成半表扫描
 *   格子太多：很多格子是空的，训练时间变长，搜索精度下降
 *   
 *   经验公式：sqrt(数据量) 能保持每个格子大约 sqrt(数据量) 条向量。
 *   例如 10000 条数据，100 个格子，每格约 100 条，搜索时扫几个格子就够了。
 * 
 * 【为什么不每次重建？】
 *   重建索引需要重新训练聚类中心，数据量大时很慢。
 *   大部分时候数据量变化不大，optimize() 增量更新就够了。
 *   只在数据量发生数量级变化（分区数偏差 > 2x）时才重建。
 * 
 * 【为什么状态要区分 skipped 和 insufficient？】
 *   LLM 看到返回结果后会做决策。
 *   skipped = 表不存在（可能是还没初始化）
 *   insufficient = 表存在但数据不够（正常现象，等数据多了会自动创建）
 *   如果不区分，LLM 可能会误以为表出错了，然后瞎猜乱操作。
 * ============================================================
 */

import * as lancedb from '@lancedb/lancedb';
import { embed } from '../../utils/modelService.js';
import { LANCE_DB_PATH } from '../../utils/constants.js';

// ============================================================
// 配置常量
// ============================================================

/** IVF_PQ 索引训练所需的最小数据量（LanceDB 硬性要求） */
const THRESHOLD = 256;

/** 需要维护的所有表名 */
const TABLES = [
  'conversations',
  'memories',
  'tools',
  'documents',
  'images',
  'summaries',
  'skills'
];

/** 各表用来建索引的向量字段名（images 表比较特殊，用 image_vector） */
const VECTOR_FIELDS: Record<string, string> = {
  conversations: 'vector',
  memories: 'vector',
  tools: 'vector',
  documents: 'vector',
  images: 'image_vector',
  summaries: 'vector',
  skills: 'vector'
};

// ============================================================
// 工具函数
// ============================================================

/**
 * 获取当前 Embedding 模型的向量维度
 * 
 * 调用一次 embed 接口，用返回向量的长度作为维度。
 * 这个维度用来计算 PQ（Product Quantization）的子向量数。
 * 
 * @returns 向量维度（如 2048）
 */
async function getVectorDim(): Promise<number> {
  const vec = await embed({
    contents: [{ type: 'text', value: 'dimension_test' }],
    instruction: 'For retrieving vector dimension'
  });
  return vec.length;
}

/**
 * 计算 PQ（Product Quantization）子向量数
 * 
 * PQ 压缩的原理：把原始向量按维度切分成多个子向量，每个子向量单独量化。
 * 经验值：每 16 维划分为一个子向量。
 * 
 * 例如：2048 维向量 → 2048 / 16 = 128 个子向量
 * 
 * @param dim - 向量维度
 * @returns 子向量数量，最小为 1
 */
function calcNumSubVectors(dim: number): number {
  return Math.max(1, Math.floor(dim / 16));
}

/**
 * 根据数据量计算理想的 IVF 分区数
 * 
 * 公式：sqrt(数据量)
 * 
 * 为什么用 sqrt？
 * - 1000 条数据 → 31 个格子 → 每格约 32 条
 * - 10000 条数据 → 100 个格子 → 每格约 100 条
 * - 100000 条数据 → 316 个格子 → 每格约 316 条
 * 
 * 搜索时只需要扫描最近的几个格子（默认 10 个左右），
 * 所以搜索复杂度从 O(N) 降到 O(sqrt(N))。
 * 
 * @param count - 表当前的总行数
 * @returns 理想分区数，最小为 1
 */
function calcIdealPartitions(count: number): number {
  return Math.max(1, Math.floor(Math.sqrt(count)));
}

/**
 * 判断现有分区数是否需要重建索引
 * 
 * 用比例判断，而不是绝对值：
 * - actual / ideal > 2.0 → 格子太多，太稀疏，搜索精度下降
 * - actual / ideal < 0.5 → 格子太少，太密集，搜索退化成半表扫描
 * 
 * 在 0.5x ~ 2x 范围内都不重建，只做 optimize() 增量更新。
 * 
 * @param actual - 现有索引的实际分区数
 * @param ideal - 根据当前数据量算出的理想分区数
 * @returns true = 需要删除旧索引并重建
 */
function needsRebuild(actual: number, ideal: number): boolean {
  if (ideal === 0) return false;
  const ratio = actual / ideal;
  return ratio > 2.0 || ratio < 0.5;
}

// ============================================================
// 主执行函数
// ============================================================

/**
 * maintain_vector_index 工具的执行函数
 * 
 * 这个工具不需要参数，通过定时任务直接调用。
 * 每次执行遍历所有 7 个表，根据数据量和索引状态决定操作。
 * 
 * @returns 维护结果，包含每个表的状态和汇总统计
 */
export async function execute() {
  // 用 Record 记录每个表的处理结果，key 是表名
  const results: Record<string, any> = {};
  
  try {
    // ============================================================
    // 1. 连接数据库，获取所有表名
    // ============================================================
    const db = await lancedb.connect(LANCE_DB_PATH);
    const tableNames = await db.tableNames();
    
    // ============================================================
    // 2. 获取向量维度和 PQ 子向量数
    // 这两个值建索引时用到，全局统一
    // ============================================================
    const vectorDim = await getVectorDim();
    const numSubVectors = calcNumSubVectors(vectorDim);
    
    // ============================================================
    // 3. 逐个表处理
    // 每张表独立处理，一张表失败不影响其他表
    // ============================================================
    for (const tableName of TABLES) {
      try {
        // ----------------------------------------------------------
        // 情况 1：表不存在 → skipped
        // 可能是还没初始化，不报错，跳过
        // ----------------------------------------------------------
        if (!tableNames.includes(tableName)) {
          results[tableName] = { 
            status: 'skipped', 
            reason: 'table not found' 
          };
          continue;
        }
        
        // 打开表，获取行数和向量字段名
        const table = await db.openTable(tableName);
        const vectorField = VECTOR_FIELDS[tableName];
        const count = await table.countRows();
        
        // ----------------------------------------------------------
        // 情况 2：数据量不足阈值 → insufficient
        // IVF_PQ 需要至少 256 条数据才能训练，数据太少就跳过
        // 注意：这里用 insufficient 而不是 skipped，
        // 让 LLM 区分"表不存在"和"数据还不够"
        // ----------------------------------------------------------
        if (count < THRESHOLD) {
          results[tableName] = { 
            status: 'insufficient', 
            count, 
            threshold: THRESHOLD,
            message: `Data count ${count} below threshold ${THRESHOLD}. Index will be created when data grows.`
          };
          continue;
        }
        
        // 计算当前数据量下的理想分区数
        const idealPartitions = calcIdealPartitions(count);
        
        // 检查表中是否已有索引
        let existingIndex: any = null;
        try {
          const indices = await (table as any).listIndices();
          // 找到作用在向量字段上的那个索引
          existingIndex = indices.find((idx: any) => 
            idx.fields?.includes(vectorField)
          );
        } catch {
          // listIndices 可能抛异常（旧版本 LanceDB 不支持），
          // 此时当作无索引处理
          existingIndex = null;
        }
        
        // ----------------------------------------------------------
        // 情况 3：无索引 + 数据量达标 → created
        // 第一次创建 IVF_PQ 索引，分区数按 sqrt(count) 计算
        // ----------------------------------------------------------
        if (!existingIndex) {
          await (table as any).createIndex(vectorField, {
            indexType: 'IVF_PQ',
            // 度量必须与查询侧一致（查询统一用 .distanceType('cosine')）。
            // 若这里用默认的 l2，索引建好后排序结果会与建索引前不一致。
            metricType: 'cosine',
            numPartitions: idealPartitions,
            numSubVectors
          });
          
          results[tableName] = { 
            status: 'created', 
            count, 
            partitions: idealPartitions,
            message: `Index created with ${idealPartitions} partitions (sqrt of ${count} records).`
          };
          continue;
        }
        
        // ----------------------------------------------------------
        // 情况 4 & 5：已有索引 → 判断是否需要重建
        // 
        // 尝试从索引元数据中读取当前的分区数。
        // LanceDB 不同版本返回的字段名可能不同，
        // 如果都读不到，用理想值作为兜底（不会触发重建）
        // ----------------------------------------------------------
        const actualPartitions = existingIndex.num_partitions 
          || existingIndex.numPartitions 
          || idealPartitions;
        
        if (needsRebuild(actualPartitions, idealPartitions)) {
          // ----------------------------------------------------------
          // 情况 5：分区数偏差过大 → rebuilt
          // 数据量发生了数量级变化（增长 4 倍以上或缩减 4 倍以上），
          // 删除旧索引，用新的分区数重建
          // ----------------------------------------------------------
          await (table as any).dropIndex(vectorField);
          await (table as any).createIndex(vectorField, {
            indexType: 'IVF_PQ',
            // 度量必须与查询侧一致（查询统一用 .distanceType('cosine')）。
            // 若这里用默认的 l2，索引建好后排序结果会与建索引前不一致。
            metricType: 'cosine',
            numPartitions: idealPartitions,
            numSubVectors
          });
          
          results[tableName] = { 
            status: 'rebuilt', 
            count,
            old_partitions: actualPartitions,
            new_partitions: idealPartitions,
            message: `Index rebuilt: ${actualPartitions} → ${idealPartitions} partitions because data grew to ${count} records.`
          };
        } else {
          // ----------------------------------------------------------
          // 情况 4：分区数在合理范围 → optimized
          // 用 LanceDB 的 optimize() 做增量更新，
          // 把新写入的数据纳入索引，不重建
          // ----------------------------------------------------------
          await table.optimize();
          
          results[tableName] = { 
            status: 'optimized', 
            count,
            partitions: actualPartitions,
            message: `Index optimized with ${actualPartitions} partitions for ${count} records.`
          };
        }
        
      } catch (err: any) {
        // ----------------------------------------------------------
        // 情况 6：任何异常 → failed
        // 一张表失败不影响其他表的处理
        // ----------------------------------------------------------
        results[tableName] = { 
          status: 'failed', 
          error: err.message || String(err) 
        };
      }
    }
    
    // ============================================================
    // 4. 统计汇总
    // 把各状态的数量算出来，方便 LLM 快速理解整体情况
    // ============================================================
    const countByStatus = (status: string) => 
      Object.values(results).filter((r: any) => r.status === status).length;
    
    return { 
      success: true, 
      tables: results,
      summary: {
        created: countByStatus('created'),
        rebuilt: countByStatus('rebuilt'),
        optimized: countByStatus('optimized'),
        insufficient: countByStatus('insufficient'),
        skipped: countByStatus('skipped'),
        failed: countByStatus('failed'),
        total: TABLES.length
      },
      config: { 
        vector_dim: vectorDim, 
        num_sub_vectors: numSubVectors 
      },
      timestamp: Date.now() 
    };
    
  } catch (err) {
    // 整个流程的兜底异常处理（如数据库连接失败等）
    console.error('maintain_vector_index error:', err);
    return { 
      success: false, 
      error: err instanceof Error ? err.message : String(err) 
    };
  }
}

// ============================================================
// 工具元数据（给 LLM 做 Function Calling 用的）
// ============================================================

export const metadata = {
  name: 'maintain_vector_index',
  description: 'Maintain vector indexes across all 7 LanceDB tables. Creates IVF_PQ indexes when data reaches threshold, optimizes existing indexes, and rebuilds when data has grown enough to require more partitions. No parameters required — call directly.',
  parameters: [],   // ★ 必须是数组：本工具由定时任务调用，没有参数 ★
  returns: {
    success: 'boolean - Whether the overall maintenance succeeded',
    tables: 'object - Per-table status, keyed by table name. Each entry has status (created/rebuilt/optimized/insufficient/skipped/failed) and details',
    summary: 'object - Count of tables by status: created, rebuilt, optimized, insufficient, skipped, failed, total',
    config: 'object - Current vector dimension and num_sub_vectors used for index creation',
    timestamp: 'number - Unix timestamp when maintenance ran'
  },
  tags: ['maintenance', 'vector', 'index', 'lancedb', 'performance']
};