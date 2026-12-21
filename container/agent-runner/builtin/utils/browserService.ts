/**
 * ============================================================
 * browserService.ts - 浏览器服务客户端（纯 IPC 版本）
 * ============================================================
 * 
 * 通过文件系统 IPC 与 BrowserIpcMcpService 通信。
 * 
 * ============================================================
 * 接口说明
 * ============================================================
 * 
 * 1. callBrowserMCPTool - 调用 MCP 工具（动态）
 *    请求：{ id, type: "browser_navigate", url: "..." }
 *    响应：{ result: any, elapsed_ms: number }
 * 
 * 2. listTools - 列出所有可用工具
 *    请求：{ id, type: "list_tools" }
 *    响应：{ result: { tools: [...], count: number } }
 * 
 * 3. close - 关闭浏览器会话（销毁子进程）
 *    请求：{ id, type: "browser_close" }
 *    响应：{ result: { success: true } }
 * 
 * 4. healthCheck - 健康检查
 *    请求：{ id, type: "health" }
 *    响应：{ result: { status: "ok", active_sessions: number } }
 * ============================================================
 */

import fs from 'fs-extra';
import path from 'path';
import { info, error } from './logger.js';
import { config } from './config.js';
// ============================================================
// 路径配置
// ============================================================
import { IPC_BROWSER_DIR, IPC_BROWSE_REQUESTS_DIR, IPC_BROWSE_RESPONSES_DIR } from './constants.js';
// ============================================================
// 类型定义
// ============================================================

interface IpcRequest {
  id: string;
  type: string;
  [key: string]: any;
}

interface IpcResponse {
  id: string;
  type: string;
  result?: any;
  elapsed_ms?: number;
  error?: string | null;
}

// ============================================================
// 工具函数
// ============================================================

function generateRequestId(type: string): string {
  const timestamp = Date.now();
  const random = Math.random().toString(36).slice(2, 8);
  return `${type}_${timestamp}_${random}`;
}

async function atomicWriteJson(filepath: string, data: any): Promise<void> {
  const tempPath = `${filepath}.tmp`;
  await fs.writeFile(tempPath, JSON.stringify(data, null, 2), 'utf-8');
  await fs.rename(tempPath, filepath);
}

async function waitForResponse<T>(requestId: string, timeoutMs: number = 60000): Promise<T> {
  const responsePath = path.join(IPC_BROWSE_RESPONSES_DIR, `${requestId}.json`);
  const startTime = Date.now();
  
  while (true) {
    if (await fs.pathExists(responsePath)) {
      const content = await fs.readFile(responsePath, 'utf-8');
      const response = JSON.parse(content);
      await fs.remove(responsePath);
      return response as T;
    }
    
    if (Date.now() - startTime > timeoutMs) {
      throw new Error(`Browser request timed out (${timeoutMs}ms): ${requestId}`);
    }
    
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function sendIpcRequest<T = any>(type: string, params: Record<string, any> = {}): Promise<T> {
  await fs.ensureDir(IPC_BROWSE_REQUESTS_DIR);
  await fs.ensureDir(IPC_BROWSE_RESPONSES_DIR);
  
  const requestId = generateRequestId(type);
  const request: IpcRequest = { 
    id: requestId, 
    type, 
    session_id: config.jid,
    ...params 
  };
  
  const requestPath = path.join(IPC_BROWSE_REQUESTS_DIR, `${requestId}.json`);
  await atomicWriteJson(requestPath, request);
  
  const response = await waitForResponse<IpcResponse>(requestId);
  
  try {
    if (await fs.pathExists(requestPath)) {
      await fs.remove(requestPath);
    }
  } catch {
    // 忽略清理错误
  }
  
  if (response.error) {
    throw new Error(response.error);
  }
  
  return response.result;
}

// ============================================================
// 公开 API
// ============================================================

/**
 * 调用浏览器 MCP 工具
 * 
 * @param toolName - 工具名称，如 "browser_navigate"、"browser_click" 等
 * @param params - 工具参数
 * @returns 工具执行结果
 */
export async function callBrowserMCPTool(toolName: string, params: Record<string, any> = {}): Promise<any> {
  info(`[browser] callTool: ${toolName}`);
  return sendIpcRequest(toolName, params);
}

/**
 * 列出所有可用工具
 */
export async function listTools(): Promise<Array<{ name: string; description: string }>> {
  info(`[browser] listTools`);
  const result = await sendIpcRequest<{ tools: Array<{ name: string; description: string }>; count: number }>('browser_list_tools');
  return result.tools || [];
}

/**
 * 关闭浏览器会话
 * 
 * 注意：这会终止 cli.js 子进程，释放所有资源。
 * 不是单单调用了 MCP 工具，而是我们服务自己管理的会话接口做了两件事情：
 * 1. 调用了 MCP 工具；2. 销毁了对应的会话。
 */
export async function close(): Promise<void> {
  info(`[browser] close session`);
  await sendIpcRequest('browser_close');
}

/**
 * 健康检查
 */
export async function healthCheck(): Promise<boolean> {
  try {
    const result = await sendIpcRequest<{ status: string }>('health');
    return result?.status === 'ok';
  } catch (err) {
    error(`[browser] Health check failed: ${err}`);
    return false;
  }
}

/**
 * 初始化浏览器服务
 */
export async function initBrowserService(): Promise<void> {
  info('[browser] Initialize browser service (IPC mode)');
  info(`[browser] IPC directory: ${IPC_BROWSER_DIR}`);
  const isHealthy = await healthCheck();
  if (!isHealthy) {
    throw new Error('Browser service health check failed. Please ensure BrowserIpcMcpService is running.');
  }
  await close();
  info('[browser] Browser service connected successfully');
}

// ============================================================
// 默认导出
// ============================================================

export default {
  callBrowserMCPTool,
  listTools,
  close,
  healthCheck,
  initBrowserService,
};