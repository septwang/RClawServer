/**
 * ============================================================
 * save_image 工具 - 保存图片并向量化入库
 * ============================================================
 * 
 * 职责：
 *   将图片存入图片库，并生成向量供后续语义检索。
 * 
 * 工作流程：
 *   1. 读取 media 目录下的图片文件
 *   2. 调用向量服务生成纯图片向量
 *   3. 如果提供了 caption，同时生成图文融合向量
 *   4. 存入 LanceDB 的 images 表
 *   5. 返回成功确认
 * 
 * 使用场景：
 *   - 用户上传图片后，需要入库以便后续检索
 *   - 为图片添加描述，实现"以文搜图"
 * 
 * 双向量设计：
 *   - image_vector: 纯图片向量，用于"以图搜图"
 *   - multimodal_vector: 图文融合向量，用于"以文搜图"（需要 caption）
 * 
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import * as lancedb from '@lancedb/lancedb';
import { embed } from '../../utils/modelService.js';
import { LANCE_DB_PATH } from '../../utils/constants.js';
import { info, error } from '../../utils/logger.js';
import { resolveScopedMediaBase } from '../../utils/projectPath.js';
import {
  ensureProjectIdColumn,
  escapeSqlLiteral,
  projectScopeClause,
} from '../../utils/projectVectorScope.js';

/**
 * save_image 工具的输入参数
 */
interface SaveImageParams {
  /** 图片文件名（相对于 /workspace/group/media） */
  filename: string;
  /** 图片描述，用于生成图文融合向量，实现"以文搜图" */
  caption?: string;
  /** 标签列表，用于分类检索 */
  tags?: string[];
  /** 可选：Project id；传了从 /workspace/project/<id> 读图并写入该 Project 的图片索引作用域 */
  project_id?: string;
}

/**
 * save_image 工具的执行函数
 * 
 * @param args - 包含 filename、caption、tags 的参数对象
 * @returns 执行结果
 */
export async function execute(args: SaveImageParams) {
  const { filename, caption = '', tags = [] } = args;
  const scope = resolveScopedMediaBase(args.project_id);
  if (!scope.ok) return { error: scope.error };
  
  // ============================================================
  // 1. 参数校验
  // ============================================================
  if (!filename || filename.trim() === '') {
    return { error: 'filename is required and cannot be empty' };
  }
  
  // 安全检查：防止路径遍历
  if (filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
    return { error: 'Invalid filename: path traversal not allowed' };
  }
  
  try {
    // ============================================================
    // 2. 读取图片文件
    // ============================================================
    const imagePath = path.join(scope.baseDir, filename.trim());
    if (!fs.existsSync(imagePath)) {
      return { error: `Image not found: ${filename}` };
    }
    
    const imageBuffer = fs.readFileSync(imagePath);
    const base64Image = imageBuffer.toString('base64');
    
    info(`[save_image] Reading image: ${filename} (${imageBuffer.length} bytes)`);
    
    // ============================================================
    // 3. 生成纯图片向量
    // ============================================================
    const imageVector = await embed({
      contents: [{ type: 'image', value: base64Image }],
      instruction: 'For image semantic storage and retrieval (use image to search for images)'
    });
    
    info(`[save_image] Pure image vector generation completed, dimension: ${imageVector.length}`);
    
    // ============================================================
    // 4. 生成图文融合向量（如果有 caption）
    // ============================================================
    let multimodalVector: number[] | null = null;
    if (caption && caption.trim().length > 0) {
      multimodalVector = await embed({
        contents: [
          { type: 'text', value: caption.trim() },
          { type: 'image', value: base64Image }
        ],
        instruction: 'For multimodal semantic storage and retrieval (use text or image with caption to search for images)'
      });
      info(`[save_image] Multimodal vector generation completed, dimension: ${multimodalVector.length}`);
    }
    
    // ============================================================
    // 5. 存入 images 表
    // ============================================================
    const db = await lancedb.connect(LANCE_DB_PATH);
    
    try {
      const tableNames = await db.tableNames();

      if (!tableNames.includes('images')) {
        return { error: 'images table not found. Please initialize the database first.' };
      }

      const table = await db.openTable('images');
      await ensureProjectIdColumn(table);
      const scopeClause = projectScopeClause(scope.projectId);

      // 检查是否已存在相同图片（用向量前10个值快速比对）
      const safeFilename = filename.trim();
      const safeFilenameSql = escapeSqlLiteral(safeFilename);
      const existing = await table.query()
          .where(`filename = '${safeFilenameSql}' AND ${scopeClause}`)
          .limit(1)
          .toArray();

      if (existing.length > 0) {
          const oldFirst10 = existing[0].image_vector.toArray().slice(0, 10).join(',');
          const newFirst10 = imageVector.slice(0, 10).join(',');
          if (oldFirst10 === newFirst10) {
              return {
                  success: true,
                  filename: safeFilename,
                  message: `The image "${filename}" already exists, skipping update.`
              };
          }
      }

      const record: any = {
          filename: safeFilename,
          image_vector: imageVector,
          caption: caption.trim() || '',
          tags: tags || [],
          timestamp: Date.now(),
          project_id: scope.projectId
      };
      if (multimodalVector) {
          record.multimodal_vector = multimodalVector;
      }

      await table.mergeInsert(['filename', 'project_id'])
          .whenMatchedUpdateAll()
          .whenNotMatchedInsertAll()
          .execute([record]);


      info(`[save_image] The image has been stored: ${filename}`);

      return {
        success: true,
        filename: filename.trim(),
        ...(scope.projectId ? { project_id: scope.projectId } : {}),
        has_caption: !!(caption && caption.trim().length > 0),
        has_multimodal_vector: !!multimodalVector,
        tags: tags || [],
        message: `The image "${filename}" has been stored and vectorized` +
                 (multimodalVector ? '(contains multimodal vector)' : '')
      };
    } catch (err) {
      error(`[save_image] Execution failed: ${err}`);
      return { error: err instanceof Error ? err.message : String(err) };
    }
  } catch (err) {
    error(`[save_image] Execution failed: ${err}`);
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 工具的元数据（用于动态加载和文档生成）
 */
export const metadata = {
  name: 'save_image',
  description: 'Save the image into the image library, and generate vectors for subsequent semantic retrieval (support image search and text search)',
  parameters: [
    { 
      name: 'filename', 
      type: 'string', 
      required: true, 
      description: 'The image file name (relative to /workspace/group/media)' 
    },
    { 
      name: 'caption', 
      type: 'string', 
      required: false, 
      description: 'The image description, used to generate multimodal vectors, to implement "text search"' 
    },
    { 
      name: 'tags', 
      type: 'array', 
      required: false, 
      description: 'Tag list, used for classification retrieval' 
    },
    {
      name: 'project_id',
      type: 'string',
      required: false,
      description: 'Optional Project id. When provided, the image is read from /workspace/project/<project_id>/ and indexed in that Project scope instead of private media.'
    }
  ],
  returns: {
    success: 'boolean - Whether successful',
    filename: 'string - The file name',
    has_caption: 'boolean - Whether there is a description',
    has_multimodal_vector: 'boolean - Whether multimodal vectors have been generated',
    tags: 'array - Tag list',
    message: 'string - Result message'
  },
  tags: ['image', 'vector', 'storage', 'multimodal']
};
