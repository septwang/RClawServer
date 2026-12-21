/**
 * ============================================================
 * embed 工具 - 多模态向量化
 * ============================================================
 * 
 * 调用向量服务的 embed 接口，将文本、图片或图文混合内容转化为语义向量。
 * 
 * 使用场景：
 *   - 将文档、图片存入向量数据库前进行向量化
 *   - 将用户查询转化为向量，用于语义搜索
 *   - 计算两段内容的语义相似度
 *   - 跨模态检索（以文搜图、以图搜文等）
 * 
 * 图片项给**文件名**，工具内部读文件、转 base64：
 *   contents: [
 *     { type: "text",  value: "这是一张风景照" },
 *     { type: "image", value: "photo.png" }
 *   ]
 * 文件名相对于 media 目录（/workspace/group/media）。
 * 
 * 注意事项：
 *   - instruction 参数虽然可选，但提供准确的意图描述能显著提升向量精度
 *   - 图文混合时，模型会自动融合理解，无需手动处理
 *   - 返回的向量维度由模型动态决定
 * ============================================================
 */

import fs from 'fs-extra';
import path from 'path';
import { embed as modelEmbed } from '../../utils/modelService.js';
import type { ContentItem } from '../../utils/modelService.js';
import { MEDIA_DIR, SUPPORTED_FORMATS } from '../../utils/constants.js';
import { resolveScopedMediaBase } from '../../utils/projectPath.js';

/**
 * 读取 media 目录下的图片并转为 base64
 * 
 * 路径处理与 read_image 保持一致：
 *   - 限制在 media 目录内，防路径遍历
 *   - 只允许常见图片格式
 */
async function readMediaImageAsBase64(filename: string, baseDir: string = MEDIA_DIR): Promise<string> {
  const name = (filename || '').trim();
  if (!name) {
    throw new Error('filename cannot be empty');
  }

  const safePath = path.normalize(name).replace(/^(\.\.(\/|\\|$))+/, '');
  const resolvedPath = path.join(baseDir, safePath);

  if (!resolvedPath.startsWith(baseDir)) {
    throw new Error(`Invalid file path: path traversal detected: ${filename}`);
  }
  if (!await fs.pathExists(resolvedPath)) {
    throw new Error(`File not found: ${filename}`);
  }

  const ext = path.extname(resolvedPath).toLowerCase();
  if (!SUPPORTED_FORMATS[ext]) {
    const supported = Object.keys(SUPPORTED_FORMATS).join(', ');
    throw new Error(`Unsupported image format: ${ext}, supported: ${supported}`);
  }

  const buffer = await fs.readFile(resolvedPath);
  return buffer.toString('base64');
}

/**
 * embed 工具的输入参数
 */
interface EmbedParams {
  /** 
   * 内容数组，支持文本和图片混合
   * 每项格式：
   *   - { type: "text",  value: "文本内容" }
   *   - { type: "image", value: "photo.png" }   ← 图片给文件名
   */
  contents: ContentItem[];
  
  /** 
   * 任务意图描述，帮助模型理解向量的用途
   * 例如："用于图文匹配检索"、"用于语义相似度计算"、"用于对比分析"
   * 可选但强烈建议提供，可显著提升向量精度
   */
  instruction?: string;
  /** 可选：Project id；传了图片的 value 从 /workspace/project/<id> 读 */
  project_id?: string;
}

/**
 * embed 工具的执行函数
 * 
 * @param params - 向量化参数
 * @returns 包含向量数组和维度的对象
 */
export async function execute(params: EmbedParams): Promise<{
  vector: number[];
  dimension: number;
}> {
  const { contents, instruction } = params;
  const scope = resolveScopedMediaBase(params.project_id);
  if (!scope.ok) throw new Error(scope.error);
  
  // 参数校验
  if (!contents || contents.length === 0) {
    throw new Error('contents cannot be empty, at least one text or image is required');
  }
  
  // 图片项：value 是文件名，就地读文件转 base64
  const resolvedContents: ContentItem[] = [];
  for (const item of contents) {
    if (item?.type === 'image') {
      resolvedContents.push({
        type: 'image',
        value: await readMediaImageAsBase64(String(item.value), scope.baseDir),
      });
      continue;
    }
    resolvedContents.push(item);
  }
  
  // 调用向量服务
  const vector = await modelEmbed({ contents: resolvedContents, instruction });
  
  return {
    vector,
    dimension: vector.length,
  };
}

/**
 * 工具的元数据（用于动态加载和文档生成）
 */
export const metadata = {
  name: 'embed',
  description: 'Multimodal vectorization - convert text, image, or mixed text and image content into semantic vectors',
  parameters: [
    { name: 'contents', type: 'array', required: true, description: 'Content array. Text item: {type:"text", value:"..."}. Image item: {type:"image", value:"photo.png"} where value is an image file name relative to the media directory' },
    { name: 'instruction', type: 'string', required: false, description: 'Task intention description, help the model understand the purpose of the vector' },
    { name: 'project_id', type: 'string', required: false, description: 'Optional Project id. When provided, image values in contents are read relative to /workspace/project/<project_id>/ instead of /workspace/group/media.' },
  ],
  returns: {
    vector: 'number[] - Semantic vector array',
    dimension: 'number - Vector dimension'
  },
  tags: ['vector', 'embedding', 'multimodal', 'semantic', 'retrieval']
};
