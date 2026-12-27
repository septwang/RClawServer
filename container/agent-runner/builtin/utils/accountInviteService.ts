/**
 * 注册邀请码 Agent 工具 → 宿主 IPC 客户端。
 *
 * 跨账号请求会等待主账号主人点击授权卡片（用户可以很久不点），
 * 所以这里的等待没有超时；同账号 / 主人本人请求会立即收到响应。
 */
import crypto from 'node:crypto';
import fs from 'fs-extra';
import path from 'node:path';
import {
  IPC_ACCOUNT_INVITE_REQUESTS_DIR,
  IPC_ACCOUNT_INVITE_RESPONSES_DIR,
} from './constants.js';
import { config } from './config.js';
import { error } from './logger.js';

export class AccountInviteIpcError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'AccountInviteIpcError';
    this.code = code;
  }
}

type AccountInviteIpcResponse = {
  id?: string;
  ok?: boolean;
  result?: any;
  error?: { code?: string; message?: string };
};

const POLL_INTERVAL_MS = 150;

function generateRequestId(type: string): string {
  return `${type}_${Date.now()}_${crypto.randomUUID()}`;
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  const tmp = `${filePath}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), 'utf-8');
  await fs.rename(tmp, filePath);
}

async function waitForResponse(requestId: string): Promise<AccountInviteIpcResponse> {
  const responsePath = path.join(IPC_ACCOUNT_INVITE_RESPONSES_DIR, `${requestId}.json`);
  // 不设超时：跨账号授权卡片可能一直等主人点击。
  while (true) {
    try {
      const raw = await fs.readFile(responsePath, 'utf-8');
      const response = JSON.parse(raw) as AccountInviteIpcResponse;
      try { await fs.remove(responsePath); } catch { /* best effort */ }
      return response;
    } catch (err: any) {
      if (err?.code !== 'ENOENT') {
        error(`[account-invite] failed to read response, retrying: ${err}`);
      }
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }
}

export async function callAccountInviteTool<T = any>(
  type: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  await fs.ensureDir(IPC_ACCOUNT_INVITE_REQUESTS_DIR);
  await fs.ensureDir(IPC_ACCOUNT_INVITE_RESPONSES_DIR);
  const requestId = generateRequestId(type);
  const requestPath = path.join(IPC_ACCOUNT_INVITE_REQUESTS_DIR, `${requestId}.json`);
  await atomicWriteJson(requestPath, {
    id: requestId,
    type,
    args,
    session_id: config.jid,
    groupFolder: config.groupFolder,
    ts: Date.now(),
  });
  try {
    const response = await waitForResponse(requestId);
    if (!response?.ok) {
      throw new AccountInviteIpcError(
        response?.error?.code || 'ACCOUNT_INVITE_IPC_ERROR',
        response?.error?.message || 'Account invite request failed',
      );
    }
    return response.result as T;
  } finally {
    try { if (await fs.pathExists(requestPath)) await fs.remove(requestPath); }
    catch (err) { error(`[account-invite] failed to clean request file: ${err}`); }
  }
}

/** 工具层统一错误封装：与现有 builtin 工具习惯一致，返回 { error, code? }。 */
export async function runAccountInviteTool(type: string, args: Record<string, unknown> = {}): Promise<any> {
  try {
    return await callAccountInviteTool(type, args);
  } catch (err) {
    if (err instanceof AccountInviteIpcError) {
      return { error: err.message, code: err.code };
    }
    return { error: err instanceof Error ? err.message : String(err) };
  }
}
