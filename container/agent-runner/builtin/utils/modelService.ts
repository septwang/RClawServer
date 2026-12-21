/**
 * ============================================================
 * modelService.ts - 模型服务客户端（纯 IPC 版本）
 * ============================================================
 * 
 * 通过文件系统 IPC 与 EmbeddingIPCService / VisionIPCService 通信。
 * 
 * ============================================================
 * 通信协议说明
 * ============================================================
 * 
 * 目录结构：
 *   /workspace/ipc/embedding/
 *   ├── requests/     # Agent 写入 embedding 请求文件
 *   └── responses/    # EmbeddingIPCService 写入响应文件
 *   /workspace/ipc/vision/
 *   ├── requests/     # Agent 写入 vision 请求文件
 *   └── responses/    # VisionIPCService 写入响应文件
 * 
 * 请求文件命名：{type}-{timestamp}-{random}.json
 * 响应文件命名：与请求相同的 {id}.json
 * 
 * ============================================================
 * 接口说明（v2.0 统一接口）
 * ============================================================
 * 
 * 1. embed - 统一多模态向量化
 *    请求：{ id, type: "embed", contents: [...], instruction? }
 *    响应：{ vector: number[], dimension: number, elapsed_ms: number }
 * 
 * 2. vision - 统一多模态视觉理解
 *    请求：{ id, type: "vision", image: "...", prompt: "...", system_instruction? }
 *    响应：{ text: string, elapsed_ms: number }
 * 
 * 3. health - 健康检查
 *    请求：{ id, type: "health" }
 *    响应：{ status: "ok", model_loaded: boolean, dimension: number, device: string }
 * 
 * ============================================================
 * 可靠性保障
 * ============================================================
 * 
 * 1. 原子写入：先写 .tmp 再 rename，不会读到半成品
 * 2. 持久化：请求文件写入磁盘后才开始处理
 * 3. 顺序处理：模型服务按文件名排序处理
 * 4. 断点恢复：服务重启后，未处理的请求文件会继续处理
 * 5. 错误不崩溃：所有异常被捕获并写入 error 响应
 * 
 * 因此不需要超时机制，Agent 只需等待响应文件出现。
 * ============================================================
 */

import fs from 'fs-extra';
import path from 'path';
import { info, error } from './logger.js';

// ============================================================
// 路径配置
// ============================================================

/** 
 * IPC 基础目录（容器内路径）
 * 对应宿主机 data/ipc/{groupFolder}/embedding/ 和 /vision/
 */
import { IPC_EMBEDDING_REQUESTS_DIR, IPC_EMBEDDING_RESPONSES_DIR, IPC_VISION_REQUESTS_DIR, IPC_VISION_RESPONSES_DIR } from './constants.js';

// ============================================================
// 类型定义
// ============================================================

/**
 * 内容项
 */
export interface ContentItem {
  /** 内容类型 */
  type: 'text' | 'image';
  /** 内容值（文本或 Base64 编码的图片） */
  value: string;
}

/**
 * embed 请求参数
 */
export interface EmbedParams {
  /** 内容列表，至少一项 */
  contents: ContentItem[];
  /** 任务指令，可选。如 "用于图文匹配检索" */
  instruction?: string;
}

/**
 * vision 请求参数
 */
export interface VisionParams {
  /** Base64 编码的图片数组，支持单张或多张 */
  images?: string[];
  /** LLM 传入的具体任务，如 "对比这两张图片的差异" */
  prompt: string;
  /** 系统指令，可选。不传则使用服务端预设 */
  systemInstruction?: string;
}

/**
 * IPC 请求格式（内部使用）
 */
interface IpcRequest {
  /** 请求唯一标识 */
  id: string;
  /** 请求类型：embed / vision / health */
  type: string;
  /** embed 专用：内容列表 */
  contents?: ContentItem[];
  /** embed 专用：任务指令 */
  instruction?: string;
  /** vision 专用：图片 */
  images?: string[];
  /** vision 专用：用户提示词 */
  prompt?: string;
  /** vision 专用：系统指令 */
  system_instruction?: string;
}

/**
 * embed 响应格式
 */
interface EmbedResponse {
  id: string;
  type: string;
  vector: number[] | null;
  dimension: number;
  elapsed_ms: number;
  error: string | null;
}

/**
 * vision 响应格式
 */
interface VisionResponse {
  id: string;
  type: string;
  text: string;
  elapsed_ms: number;
  error: string | null;
}

/**
 * health 响应格式
 */
interface HealthResponse {
  id: string;
  type: string;
  status: string;
  model_loaded: boolean;
  dimension: number;
  device: string;
  error?: string;
}

// ============================================================
// 工具函数
// ============================================================

/**
 * 生成唯一的请求 ID
 * 格式：{type}-{timestamp}-{random}
 */
function generateRequestId(type: string): string {
  const timestamp = Date.now();
  const random = Math.random().toString(36).slice(2, 10);
  return `${type}-${timestamp}-${random}`;
}

/**
 * 原子写入 JSON 文件
 * 先写入临时文件，成功后再重命名，确保不会读到不完整的文件
 */
async function atomicWriteJson(filepath: string, data: any): Promise<void> {
  const tempPath = `${filepath}.tmp`;
  await fs.writeFile(tempPath, JSON.stringify(data, null, 2), 'utf-8');
  await fs.rename(tempPath, filepath);
}

/**
 * 等待响应文件出现
 * 每隔 100ms 检查一次，直到文件出现
 * 
 * 为什么不需要超时？
 * - 向量服务不会因为处理请求而崩溃（所有异常都被捕获）
 * - 请求文件已持久化，服务重启后会继续处理
 * - 唯一可能永久等待的情况是服务进程被 kill -9，此时 Agent 本身也无法正常工作
 */
async function waitForResponse<T>(requestId: string, serviceType: 'embedding' | 'vision'): Promise<T> {
  // 按服务类型选择响应目录（embedding / vision 分离）
  const responsesDir = serviceType === 'embedding' ? IPC_EMBEDDING_RESPONSES_DIR : IPC_VISION_RESPONSES_DIR;
  const responsePath = path.join(responsesDir, `${requestId}.json`);

  while (true) {
    if (await fs.pathExists(responsePath)) {
      const content = await fs.readFile(responsePath, 'utf-8');
      const response = JSON.parse(content) as T;
      // 读取后立即删除，避免残留文件
      await fs.remove(responsePath);
      return response;
    }
    // 等待 100ms 再检查，避免空转消耗 CPU
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * 发送 IPC 请求并等待响应
 * 
 * @param request - IPC 请求对象
 * @param serviceType - 服务类型：embedding / vision（决定请求/响应目录）
 */
async function sendIpcRequest<T>(request: IpcRequest, serviceType: 'embedding' | 'vision'): Promise<T> {
  // 按服务类型选择目录（embedding / vision 分离，各服务进程扫各自目录）
  const requestsDir = serviceType === 'embedding' ? IPC_EMBEDDING_REQUESTS_DIR : IPC_VISION_REQUESTS_DIR;
  const responsesDir = serviceType === 'embedding' ? IPC_EMBEDDING_RESPONSES_DIR : IPC_VISION_RESPONSES_DIR;

  // 确保目录存在
  await fs.ensureDir(requestsDir);
  await fs.ensureDir(responsesDir);

  const requestId = request.id;
  const requestPath = path.join(requestsDir, `${requestId}.json`);

  // 写入请求文件
  await atomicWriteJson(requestPath, request);

  // 等待响应
  const response = await waitForResponse<T>(requestId, serviceType);

  // 清理请求文件（正常情况响应处理时已删除，这里是兜底）
  try {
    if (await fs.pathExists(requestPath)) {
      await fs.remove(requestPath);
    }
  } catch {
    // 忽略清理错误
  }

  return response;
}

// ============================================================
// 公开 API
// ============================================================

/**
 * 统一多模态向量化
 * 
 * 自动识别 contents 中的内容类型，支持：
 * - 纯文本
 * - 纯图片
 * - 图文混合（自动融合）
 * 
 * @param params - 向量化参数
 * @returns 向量数组（维度由模型服务动态决定）
 * @throws 如果参数无效或服务返回错误
 * 
 * @example
 * // 纯文本
 * const vec = await embed({
 *   contents: [{ type: 'text', value: '你好世界' }],
 *   instruction: '用于文本检索'
 * });
 * 
 * @example
 * // 纯图片
 * const vec = await embed({
 *   contents: [{ type: 'image', value: base64Image }],
 *   instruction: '用于图像检索'
 * });
 * 
 * @example
 * // 图文混合
 * const vec = await embed({
 *   contents: [
 *     { type: 'text', value: '橘猫在沙发上睡觉' },
 *     { type: 'image', value: base64Image }
 *   ],
 *   instruction: '用于视觉问答检索'
 * });
 */
export async function embed(params: EmbedParams): Promise<number[]> {
  const { contents, instruction } = params;

  if (!contents || contents.length === 0) {
    throw new Error('contents is required and cannot be empty');
  }

  const request: IpcRequest = {
    id: generateRequestId('embed'),
    type: 'embed',
    contents,
    instruction,
  };

  const response = await sendIpcRequest<EmbedResponse>(request, 'embedding');

  if (response.error) {
    throw new Error(`Embedding failed: ${response.error}`);
  }

  if (!response.vector) {
    throw new Error('No vector in response');
  }

  info(`[vector] embed completed in ${response.elapsed_ms}ms, dimension: ${response.dimension}`);
  return response.vector;
}

/**
 * 统一多模态视觉理解
 * 
 * LLM 自由传入 prompt，服务端预设 System Instruction。
 * 可通过 systemInstruction 参数覆盖预设。
 * 
 * @param params - 视觉理解参数
 * @returns 模型生成的文本结果
 * @throws 如果参数无效或服务返回错误
 * 
 * @example
 * // OCR 提取
 * const text = await vision({
 *   image: base64Image,
 *   prompt: '提取这张图片中的所有文字，按阅读顺序输出'
 * });
 * 
 * @example
 * // 图像描述
 * const desc = await vision({
 *   image: base64Image,
 *   prompt: '请用中文客观描述这张图片的内容。'
 * });
 * 
 * @example
 * // 纯文本脱敏
 * const text = await vision({
 *   prompt: '请脱敏以下文本：\n\n张三，电话13812345678',
 *   systemInstruction: '你是脱敏助手，只输出脱敏结果'
 * });
 * 
 * @example
 * // 自定义角色（覆盖预设）
 * const analysis = await vision({
 *   image: base64Contract,
 *   prompt: '分析图中条款，指出风险点',
 *   systemInstruction: '你是一位资深的合同审核大师...'
 * });
 */
export async function vision(params: VisionParams): Promise<string> {
  const { images, prompt, systemInstruction } = params;

  if (!prompt || prompt.trim() === '') {
    throw new Error('prompt is required and cannot be empty');
  }

  const hasImages = images && images.length > 0;
  const startTime = Date.now();

  // ============================================================
  // 有图片：走 vision 请求
  // ============================================================
  if (hasImages) {
    const request: IpcRequest = {
      id: generateRequestId('vision'),
      type: 'vision',
      images: images,
      prompt,
      system_instruction: systemInstruction,
    };

    const response = await sendIpcRequest<VisionResponse>(request, 'vision');

    if (response.error) {
      throw new Error(`Vision failed: ${response.error}`);
    }

    info(`[vector] vision completed in ${response.elapsed_ms}ms, images: ${images.length}`);
    return response.text || '';
  }

  // ============================================================
  // 无图片：走纯文本 vision 请求
  // ============================================================
  const request: IpcRequest = {
    id: generateRequestId('vision'),
    type: 'vision',
    prompt,
    system_instruction: systemInstruction,
  };

  const response = await sendIpcRequest<VisionResponse>(request, 'vision');

  if (response.error) {
    throw new Error(`Vision failed: ${response.error}`);
  }

  const elapsedMs = Date.now() - startTime;
  info(`[vector] text vision completed in ${elapsedMs}ms`);
  return response.text || '';
}

/**
 * 健康检查
 * 
 * 测试模型服务是否正常运行。
 * 
 * @returns true 表示服务正常，false 表示不可用
 */
export async function healthCheck(): Promise<boolean> {
  try {
    const request: IpcRequest = {
      id: generateRequestId('health'),
      type: 'health',
    };

    const response = await sendIpcRequest<HealthResponse>(request, 'embedding');
    return response.error === undefined && response.status === 'ok';
  } catch (err) {
    error(`[vector] Health check failed: ${err}`);
    return false;
  }
}

/**
 * 初始化模型服务
 * 
 * @throws 如果服务不可用
 */
export async function initModelService(): Promise<void> {
  info(`[model] Initialize model service (IPC mode)`);
  info(`[model] Embedding IPC: ${IPC_EMBEDDING_REQUESTS_DIR}, Vision IPC: ${IPC_VISION_REQUESTS_DIR}`);

  const isHealthy = await healthCheck();
  if (!isHealthy) {
    throw new Error('Model service health check failed. Please ensure Embedding/Vision service is running.');
  }

  info('[model] Model service connected successfully');
}

// ============================================================
// 默认导出
// ============================================================

export default {
  embed,
  vision,
  healthCheck,
  initModelService,
};