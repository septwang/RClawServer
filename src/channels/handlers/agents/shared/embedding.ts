/**
 * ============================================================
 * 向量化模块（IPC 版本）- 主程序专用
 * ============================================================
 * 
 * 职责：
 *   1. 通过 IPC 调用模型服务获取 embedding
 *   2. 返回动态维度的向量（由模型决定，自动适配）
 *   3. 用于创建 Agent 时初始化 LanceDB 表
 * 
 * 注意：
 *   - 此模块在主程序创建 Agent 时被调用
 *   - 走纯 IPC 通信，不需要 HTTP、不需要 API Key
 *   - 使用新的统一 embed 接口（v2.0）
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { logger } from '../../../../logger.js';

// ============================================================
// IPC 配置（和 Agent 容器内完全一致）
// ============================================================

/** IPC 基础目录 */
const IPC_BASE_DIR = path.join(process.cwd(), 'data', 'ipc');

/** 主程序的 Agent ID（用于 IPC 通信） */
const MAIN_AGENT_ID = 'REGISTER_AGENT';

/** 请求目录（embedding 服务专用） */
const REQUESTS_DIR = path.join(IPC_BASE_DIR, MAIN_AGENT_ID, 'embedding', 'requests');

/** 响应目录（embedding 服务专用） */
const RESPONSES_DIR = path.join(IPC_BASE_DIR, MAIN_AGENT_ID, 'embedding', 'responses');

// ============================================================
// 工具函数
// ============================================================

/**
 * 生成唯一请求 ID
 */
function generateRequestId(): string {
  return `embed-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 原子写入 JSON 文件
 */
function atomicWriteJson(filepath: string, data: unknown): void {
  const tempPath = `${filepath}.tmp`;
  fs.mkdirSync(path.dirname(filepath), { recursive: true });
  fs.writeFileSync(tempPath, JSON.stringify(data, null, 2));
  fs.renameSync(tempPath, filepath);
}

/**
 * 等待 IPC 响应
 */
async function waitForResponse(requestId: string): Promise<any> {
    const responsePath = path.join(RESPONSES_DIR, `${requestId}.json`);
    
    while (true) {
        if (fs.existsSync(responsePath)) {
            const content = fs.readFileSync(responsePath, 'utf-8');
            const response = JSON.parse(content);
            fs.unlinkSync(responsePath);
            return response;
        }
        await new Promise(resolve => setTimeout(resolve, 100));
    }
}

/**
 * 发送 IPC 请求并等待响应
 * 
 * 使用新的统一 embed 接口（v2.0）
 * 
 * @param text - 要向量化的文本
 * @param instruction - 任务指令（可选），帮助模型理解向量用途
 * @returns 向量数组
 */
async function sendIpcRequest(text: string, instruction?: string): Promise<number[]> {
  const requestId = generateRequestId();
  const requestPath = path.join(REQUESTS_DIR, `${requestId}.json`);
  
  // 构建新的统一 embed 请求格式
  const request = {
    id: requestId,
    type: 'embed',
    contents: [
      { type: 'text', value: text }
    ],
    instruction: instruction || 'For semantic retrieval'
  };
  
  // 写入请求
  atomicWriteJson(requestPath, request);
  
  try {
    // 等待响应
    const response = await waitForResponse(requestId);
    
    if (response.error) {
      throw new Error(`Embedding failed: ${response.error}`);
    }
    
    if (!response.vector) {
      throw new Error('No vector in response');
    }
    
    logger.debug(`Embedding completed in ${response.elapsed_ms}ms, dimension: ${response.dimension}`);
    return response.vector;
    
  } finally {
    // 清理请求文件
    try {
      if (fs.existsSync(requestPath)) {
        fs.unlinkSync(requestPath);
      }
    } catch {
      // 忽略清理错误
    }
  }
}

// ============================================================
// 公开 API
// ============================================================

/**
 * 获取向量维度
 * 
 * 通过发送测试文本获取模型实际输出维度。
 * 用于建表时动态创建正确维度的表结构。
 * 
 * @returns 向量维度（由模型决定，通常为 2048）
 */
export async function getVectorDim(): Promise<number> {
  const vec = await sendIpcRequest('dimension_test', ' Get the vector dimension');
  return vec.length;
}

/**
 * 调用向量服务获取 embedding
 * 
 * 将文本转换为语义向量，用于存入 LanceDB 或进行相似度搜索。
 * 
 * @param text - 要向量化的文本
 * @param instruction - 任务指令（可选），描述这段文本的用途，可提升向量精度
 * @returns 向量数组，维度由模型决定
 */
export async function getEmbedding(text: string, instruction?: string): Promise<number[]> {
  return sendIpcRequest(text, instruction);
}