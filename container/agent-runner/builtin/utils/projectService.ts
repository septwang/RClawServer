/**
 * Project Agent 工具 → host 的 IPC 客户端。
 *
 * 请求目录：/workspace/ipc/project/requests/<id>.json
 * 响应目录：/workspace/ipc/project/responses/<id>.json
 * 与 ask_user / browser / embedding 服务同构：容器写 request，host 写 response。
 */

import crypto from 'crypto';
import fs from 'fs-extra';
import path from 'path';
import {
  IPC_PROJECT_REQUESTS_DIR,
  IPC_PROJECT_RESPONSES_DIR,
} from './constants.js';
import { config } from './config.js';
import { error } from './logger.js';

export class ProjectIpcError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ProjectIpcError';
    this.code = code;
  }
}

type ProjectIpcResponse = {
  id?: string;
  ok?: boolean;
  result?: any;
  error?: { code?: string; message?: string };
};

const POLL_INTERVAL_MS = 100;
const DEFAULT_TIMEOUT_MS = 30_000;

function generateRequestId(type: string): string {
  return `${type}_${Date.now()}_${crypto.randomUUID()}`;
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  const tmp = `${filePath}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), 'utf-8');
  await fs.rename(tmp, filePath);
}

async function waitForResponse(
  requestId: string,
  responsesDir: string,
  timeoutMs: number,
): Promise<ProjectIpcResponse> {
  const responsePath = path.join(responsesDir, `${requestId}.json`);
  const start = Date.now();
  while (true) {
    try {
      const raw = await fs.readFile(responsePath, 'utf-8');
      const response = JSON.parse(raw) as ProjectIpcResponse;
      try { await fs.remove(responsePath); } catch { /* best effort */ }
      return response;
    } catch (err: any) {
      if (err?.code !== 'ENOENT') {
        error(`[project] failed to read response, retrying: ${err}`);
      }
    }
    if (Date.now() - start > timeoutMs) {
      throw new ProjectIpcError('PROJECT_IPC_TIMEOUT', `Project request timed out: ${requestId}`);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

export async function callProjectTool<T = any>(
  type: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  await fs.ensureDir(IPC_PROJECT_REQUESTS_DIR);
  await fs.ensureDir(IPC_PROJECT_RESPONSES_DIR);

  const requestId = generateRequestId(type);
  const requestPath = path.join(IPC_PROJECT_REQUESTS_DIR, `${requestId}.json`);
  await atomicWriteJson(requestPath, {
    id: requestId,
    type,
    args,
    session_id: config.jid,
    groupFolder: config.groupFolder,
    ts: Date.now(),
  });

  try {
    const response = await waitForResponse(requestId, IPC_PROJECT_RESPONSES_DIR, DEFAULT_TIMEOUT_MS);
    if (!response?.ok) {
      throw new ProjectIpcError(
        response?.error?.code || 'PROJECT_IPC_ERROR',
        response?.error?.message || 'Project request failed',
      );
    }
    return response.result as T;
  } finally {
    try {
      if (await fs.pathExists(requestPath)) await fs.remove(requestPath);
    } catch (err) {
      error(`[project] failed to clean request file: ${err}`);
    }
  }
}

/** 工具层统一错误封装：与现有 builtin 工具习惯一致，返回 { error, code? }。 */
export async function runProjectTool(
  type: string,
  args: Record<string, unknown> = {},
): Promise<any> {
  try {
    return await callProjectTool(type, args);
  } catch (err) {
    if (err instanceof ProjectIpcError) {
      return { error: err.message, code: err.code };
    }
    return { error: err instanceof Error ? err.message : String(err) };
  }
}
