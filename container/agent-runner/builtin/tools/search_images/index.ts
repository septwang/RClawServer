/**
 * ============================================================
 * search_images 工具 - 语义搜索图片
 * ============================================================
 * 
 * 职责：
 *   在图片库中语义搜索图片。支持三种模式：
 *     1. text: 文字搜图（以文搜图）
 *     2. image: 以图搜图
 *     3. multimodal: 图文融合搜索
 * 
 * 工作流程：
 *   1. 根据模式读取图片或使用查询文本
 *   2. 调用向量服务生成查询向量
 *   3. 在 LanceDB 的 images 表中进行向量相似度搜索
 *   4. 返回相关图片列表，按相似度排序
 * 
 * 使用场景：
 *   - 用文字描述查找图片
 *   - 上传一张图片找相似的图片
 *   - 结合文字和图片进行精确搜索
 * 
 * 注意事项：
 *   - 图片需先通过 save_image 工具入库
 *   - 以图搜图需要图片已存在于 media 目录
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import * as lancedb from '@lancedb/lancedb';
import type { VectorQuery } from '@lancedb/lancedb';
import { embed } from '../../utils/modelService.js';
import { LANCE_DB_PATH } from '../../utils/constants.js';
import { resolveScopedMediaBase } from '../../utils/projectPath.js';
import {
  ensureProjectIdColumn,
  projectScopeClause,
} from '../../utils/projectVectorScope.js';



/**
 * search_images 工具的输入参数
 */
interface SearchImagesParams {
  /** 查询文本（text/multimodal 模式需要） */
  query?: string;
  /** 查询图片文件名（image/multimodal 模式需要） */
  filename?: string;
  /** 搜索模式：text / image / multimodal，不传则自动推断 */
  mode?: 'text' | 'image' | 'multimodal';
  /** 返回条数，默认 5，最大 20 */
  limit?: number;
  /** 可选：Project id；传了 query filename 从 /workspace/project/<id> 读，并只搜这个 Project 的图片 */
  project_id?: string;
}

/**
 * images 表里两个向量列的名字
 *
 * LanceDB 在一张表存在多个向量列时无法自动判断该查哪一列，必须显式指定，
 * 否则整条查询直接失败：
 *   More than one vector columns found, please specify which column to create index or query
 */
export const IMAGE_VECTOR_COLUMN = 'image_vector';
export const MULTIMODAL_VECTOR_COLUMN = 'multimodal_vector';

/**
 * 选择本次查询使用哪个向量列
 *
 * 两列的含义（见 save_image 工具）：
 *   image_vector      纯图片向量，入库时必定写入（非 NULL）
 *   multimodal_vector caption + image 的融合向量，只有传了 caption 才写入（可为 NULL）
 *
 * 选择规则：
 *   image（以图搜图）           → image_vector：纯图对纯图最精确
 *   text / multimodal（带文字） → multimodal_vector：它是唯一编码了文字语义的列
 *
 * 两种兜底（必须有，否则文字搜图会从「报错」变成「静默查不到」）：
 *   1. multimodal_vector 全为 NULL（所有图片都没写 caption）
 *   2. 库里根本没有这一列（模板升级前建的旧库）
 * 命中兜底时退回 image_vector：同一个指令感知模型产出的向量在同一空间内，
 * 文字向量对纯图向量仍可比较，只是少了 caption 语义。
 *
 * @param table images 表（只用到 countRows）
 * @param mode  已推断好的搜索模式
 * @returns 用于相似度计算的向量列名
 */
export async function pickVectorColumn(
  table: { countRows(filter?: string): Promise<number> },
  mode: 'text' | 'image' | 'multimodal',
  scopeClause?: string
): Promise<string> {
  if (mode === 'image') {
    return IMAGE_VECTOR_COLUMN;
  }

  try {
    const usable = await table.countRows(
      `${MULTIMODAL_VECTOR_COLUMN} IS NOT NULL${scopeClause ? ` AND ${scopeClause}` : ''}`
    );
    if (usable > 0) {
      return MULTIMODAL_VECTOR_COLUMN;
    }
    console.warn(
      `[search_images] no data available for ${MULTIMODAL_VECTOR_COLUMN} (images have no caption), ` +
        `falling back to ${IMAGE_VECTOR_COLUMN} query`
    );
  } catch (err) {
    console.warn(
      `[search_images] failed to read ${MULTIMODAL_VECTOR_COLUMN} (an old database may not have this column), ` +
        `falling back to ${IMAGE_VECTOR_COLUMN} query: ` +
        (err instanceof Error ? err.message : String(err))
    );
  }

  return IMAGE_VECTOR_COLUMN;
}

/**
 * search_images 工具的执行函数
 * 
 * @param args - 搜索参数
 * @returns 匹配的图片列表
 */
export async function execute(args: SearchImagesParams) {
  const { query, filename, mode, limit = 5 } = args;
  const scope = resolveScopedMediaBase(args.project_id);
  if (!scope.ok) return { error: scope.error };
  
  // ============================================================
  // 1. 参数校验
  // ============================================================
  if (!query && !filename) {
    return { error: 'At least one of query or filename is required' };
  }
  
  const safeLimit = Math.min(Math.max(1, limit), 20);
  
  try {
    // ============================================================
    // 2. 连接数据库并检查表是否存在
    // ============================================================
    const db = await lancedb.connect(LANCE_DB_PATH);
    
    const tableNames = await db.tableNames();
    if (!tableNames.includes('images')) {
      return { error: 'images table not found. Please initialize the database first.' };
    }
    
    const table = await db.openTable('images');
    await ensureProjectIdColumn(table);
    const scopeClause = projectScopeClause(scope.projectId);
    
    // ============================================================
    // 3. 推断实际模式
    // ============================================================
    let actualMode = mode;
    if (!actualMode) {
      if (query && filename) actualMode = 'multimodal';
      else if (filename) actualMode = 'image';
      else actualMode = 'text';
    }
    
    // ============================================================
    // 4. 根据模式生成查询向量
    // ============================================================
    let queryVector: number[];
    let searchType: string;
    
    if (actualMode === 'multimodal' && query && filename) {
      // 图文融合搜索
      searchType = 'multimodal';
      const imagePath = path.join(scope.baseDir, filename.trim());
      if (!fs.existsSync(imagePath)) {
        return { error: `The image file does not exist: ${filename}` };
      }
      const imageBuffer = fs.readFileSync(imagePath);
      const base64Image = imageBuffer.toString('base64');
      
      queryVector = await embed({
        contents: [
          { type: 'text', value: query.trim() },
          { type: 'image', value: base64Image }
        ],
        instruction: 'For multimodal semantic retrieval matching this query (use image and text to search for images)'
      });
      
    } else if (actualMode === 'image' && filename) {
      // 以图搜图
      searchType = 'image_to_image';
      const imagePath = path.join(scope.baseDir, filename.trim());
      if (!fs.existsSync(imagePath)) {
        return { error: `The image file does not exist: ${filename}` };
      }
      const imageBuffer = fs.readFileSync(imagePath);
      const base64Image = imageBuffer.toString('base64');
      
      queryVector = await embed({
        contents: [{ type: 'image', value: base64Image }],
        instruction: 'For image semantic retrieval matching this image (use image to search for images)'
      });
      
    } else if (actualMode === 'text' && query) {
      // 文字搜图
      searchType = 'text_to_image';
      queryVector = await embed({
        contents: [{ type: 'text', value: query.trim() }],
        instruction: 'For text semantic retrieval matching this query (use text to search for images)'
      });
      
    } else {
      return { 
        error: `Invalid search mode or missing required parameters. Mode: ${actualMode}, query: ${!!query}, filename: ${!!filename}` 
      };
    }
    
    // ============================================================
    // 5. 向量相似度搜索
    // ============================================================
    // images 表有两个向量列，LanceDB 不会自动选，必须显式指定列名，
    // 否则整条查询直接失败（More than one vector columns found）。
    const vectorColumn = await pickVectorColumn(table, actualMode, scopeClause);

    let usedColumn = vectorColumn;
    let results: any[];

    try {
      results = await (table.search(queryVector) as VectorQuery)
        .distanceType('cosine')
        .column(vectorColumn)
        .limit(safeLimit)
        .where(scopeClause)
        .toArray();
    } catch (err) {
      // 兜底：多模态列可能因 NULL 值等原因无法检索。
      // 此时退回纯图向量——保证「查得到」优先于「查得准」，
      // 也绝不让失败从「报错」变成「静默查不到」。
      if (vectorColumn !== MULTIMODAL_VECTOR_COLUMN) {
        throw err;
      }
      console.warn(
        `[search_images] search with ${MULTIMODAL_VECTOR_COLUMN} failed, falling back to ${IMAGE_VECTOR_COLUMN}: ` +
          (err instanceof Error ? err.message : String(err))
      );
      usedColumn = IMAGE_VECTOR_COLUMN;
      results = await (table.search(queryVector) as VectorQuery)
        .distanceType('cosine')
        .column(IMAGE_VECTOR_COLUMN)
        .limit(safeLimit)
        .where(scopeClause)
        .toArray();
    }
    
    // 洗掉 BigInt（LanceDB 返回的 _rowid 等字段可能是 BigInt）
    const cleanResults = JSON.parse(JSON.stringify(results, (key, value) =>
      typeof value === 'bigint' ? Number(value) : value
    ));
    
    // ============================================================
    // 6. 格式化返回结果
    // ============================================================
    const images = cleanResults.map((r: any) => ({
      filename: r.filename,
      caption: r.caption || '',
      tags: r.tags || [],
      timestamp: r.timestamp,
      score: r._distance // 余弦距离（0=方向相同，2=方向相反），越小越相似
      ,project_id: r.project_id || ''
    }));
    
    return {
      success: true,
      results: images,
      count: images.length,
      search_type: searchType,
      mode: actualMode,
      vector_column: usedColumn
    };
    
  } catch (err) {
    console.error('search_images error:', err);
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 工具的元数据（用于动态加载和文档生成）
 */
export const metadata = {
  name: 'search_images',
  description: 'Semantic search for images in the image library, support text search, image search, and multimodal search',
  parameters: [
    { name: 'query', type: 'string', required: false, description: 'Query text' },
    { name: 'filename', type: 'string', required: false, description: 'Query image file name' },
    { name: 'mode', type: 'string', required: false, description: 'Search mode: text / image / multimodal' },
    { name: 'limit', type: 'number', required: false, description: 'The number of results to return, default 5, maximum 20' }
    ,{ name: 'project_id', type: 'string', required: false, description: 'Optional Project id. When provided, query image filename is read from /workspace/project/<id>/ and results are scoped to that Project (private images are not mixed in).' }
  ],
  returns: {
    success: 'boolean',
    results: 'array - The list of matched images',
    count: 'number',
    search_type: 'string',
    mode: 'string',
    vector_column: 'string - The vector column actually used (image_vector / multimodal_vector)'
  },
  tags: ['image', 'search', 'semantic', 'multimodal', 'vector']
};
