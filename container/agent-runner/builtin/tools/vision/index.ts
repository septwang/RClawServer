/**
 * ============================================================
 * vision 工具 - 多模态视觉理解
 * ============================================================
 * 
 * 调用向量服务的 vision 接口，对图片进行理解和分析。
 * 支持单张或多张图片，可用于 OCR、描述、问答、对比等场景。
 * 
 * 使用场景：
 *   - OCR 文字提取：从图片中提取文字内容
 *   - 图像描述：让模型描述图片中的内容
 *   - 视觉问答：回答关于图片的具体问题
 *   - 多图对比：对比多张图片，找出差异或分析关系
 *   - 文档分析：理解多页文档或报表
 * 
 * images 是**文件名数组**，工具内部读文件、转 base64：
 *   vision({ images: ["photo.png"], prompt: "提取文字" })
 *   vision({ images: ["a.png", "b.png"], prompt: "对比差异" })
 * 文件名相对于 media 目录（/workspace/group/media）。
 * 
 * 注意事项：
 *   - prompt 越具体明确，结果越精准
 *   - systemInstruction 可临时改变模型的角色和口吻
 *   - 多张图片会按数组顺序依次处理
 *   - 纯文本调用（不传图片）也是允许的
 * ============================================================
 */

import fs from 'fs-extra';
import path from 'path';
import { vision as modelVision } from '../../utils/modelService.js';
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
 * vision 工具的输入参数
 */
interface VisionParams {
  /** 
   * 图片的**文件名数组**（相对 media 目录），支持单张或多张
   * 例如：["photo.png"]、["a.png", "b.png"]
   */
  images?: string[];
  
  /** 
   * 具体任务描述，告诉模型你想对图片做什么
   * 例如："提取所有文字"、"描述这张图片"、"对比这两张图的差异"、"这张发票的金额是多少？"
   */
  prompt: string;
  
  /** 
   * 临时改变模型角色的系统指令
   * 例如："你是资深的合同审核大师，请用专业口吻分析"
   * 可选，不传则使用默认的"视觉分析大师"角色
   */
  systemInstruction?: string;
  /** 可选：Project id；传了 images 的文件名从 /workspace/project/<id> 读 */
  project_id?: string;
}

/**
 * vision 工具的执行函数
 * 
 * @param params - 视觉理解参数
 * @returns 包含分析文本的对象
 */
export async function execute(params: VisionParams): Promise<{
  text: string;
}> {
  const { images, prompt, systemInstruction } = params;
  const scope = resolveScopedMediaBase(params.project_id);
  if (!scope.ok) throw new Error(scope.error);
  
  // 参数校验
  if (!prompt || prompt.trim() === '') {
    throw new Error('prompt cannot be empty, please describe what you want to do with the image');
  }
  
  // 文件名 → base64（图片数据只在容器内流转，不进 LLM 上下文）
  const resolvedImages: string[] = [];
  for (const name of images || []) {
    if (name && String(name).trim()) {
      resolvedImages.push(await readMediaImageAsBase64(String(name), scope.baseDir));
    }
  }
  
  // 调用向量服务
  const text = await modelVision({
    images: resolvedImages.length > 0 ? resolvedImages : undefined,
    prompt,
    systemInstruction,
  });
  
  return { text };
}

/**
 * 工具的元数据（用于动态加载和文档生成）
 */
export const metadata = {
  name: 'vision',
  description: 'Multimodal visual understanding - OCR, description, question answering, multi-image comparison',
  parameters: [
    { name: 'images', type: 'array', required: false, description: 'Image file names relative to the media directory, e.g. ["photo.png"] or ["a.png","b.png"]' },
    { name: 'prompt', type: 'string', required: true, description: 'Detailed task description, tell the model what you want to do with the image' },
    { name: 'systemInstruction', type: 'string', required: false, description: 'System instruction to temporarily change the model\'s role' },
    { name: 'project_id', type: 'string', required: false, description: 'Optional Project id. When provided, image file names are relative to /workspace/project/<project_id>/ instead of /workspace/group/media.' },
  ],
  returns: {
    text: 'string - The analysis result text of the model for the image'
  },
  tags: ['vision', 'ocr', 'multimodal', 'image-understanding', 'comparison', 'qa']
};
