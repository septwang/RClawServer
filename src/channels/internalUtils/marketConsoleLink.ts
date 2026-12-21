/**
 * ============================================================
 * marketConsoleLink.ts - 新建 Agent 时自动接上中台
 * ============================================================
 *
 * 员工在客户端点"新建 Agent"，这个 Agent 得能调菜场中台。
 * 但员工不该看到令牌、也不该手工配 .env —— 所以：
 *
 *   主程序带着 userId 调中台内部接口 → 拿到令牌 → 写进 Agent 的 .env
 *
 * 配置（实例 .env）：
 *   MP_CONSOLE_URL   中台地址，默认 http://127.0.0.1:8443
 *   MP_INTERNAL_KEY  与中台共享的密钥
 *
 * 容错：中台没配 / 没起 / 报错 → **Agent 照样创建成功**，只是没接中台。
 *       它的 skill 会在对话里提示"还没接中台"，可以后补。
 * ============================================================
 */
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

import { GROUPS_DIR, ENV_PATH } from '../../config.js';
import { logger } from '../../logger.js';

/** 从 env 或实例 .env 读一个值（process.env 优先） */
function readEnv(key: string): string {
  if (process.env[key]) return String(process.env[key]);
  try {
    if (!fs.existsSync(ENV_PATH)) return '';
    for (const line of fs.readFileSync(ENV_PATH, 'utf8').split('\n')) {
      const t = line.trim();
      if (t.startsWith(`${key}=`)) return t.slice(key.length + 1).trim();
    }
  } catch {
    /* 读不到就当没有 */
  }
  return '';
}

/** 把 MP_* 写进 Agent 的 .env（保留其它行） */
function writeAgentEnv(folder: string, apiBase: string, token: string, name: string): void {
  const file = path.join(GROUPS_DIR, folder, '.env');
  let lines: string[] = [];
  if (fs.existsSync(file)) {
    lines = fs.readFileSync(file, 'utf8').split('\n');
  }
  const drop = /^(MP_API_BASE|MP_AGENT_TOKEN|MP_AGENT_NAME)=/;
  lines = lines.filter((l) => !drop.test(l));
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  lines.push(
    `MP_API_BASE=${apiBase}`,
    `MP_AGENT_TOKEN=${token}`,
    `MP_AGENT_NAME=${name}`,
  );
  fs.writeFileSync(file, lines.join('\n') + '\n');
}

export interface LinkResult {
  ok: boolean;
  reason?: string;
}

/**
 * 给**子 agent** 发它自己的中台令牌
 *
 * 调用方（ipc.ts）只管调这一个函数 —— 查归属账号、调接口、写 .env 都在这里，
 * 主程序不需要知道中台的库结构。
 *
 * 归属：子 agent 属于**创建它的那个 agent 的账号**（父 folder → user_id）。
 * 父 agent 没接中台 ⇒ 什么都不做（子 agent 也就没市场功能，这是对的）。
 */
export async function issueTokenForSubAgent(
  parentFolder: string,
  childFolder: string,
  childName: string,
): Promise<void> {
  const ownerId = getAgentOwnerUserId(parentFolder);
  if (!ownerId) {
    logger.info({ parentFolder, childFolder }, 'Parent agent has no console token, skip');
    return;
  }
  const r = await linkAgentToConsole(ownerId, childFolder, childName);
  if (!r.ok) {
    logger.warn({ parentFolder, childFolder, reason: r.reason }, 'Sub-agent token issue failed');
    return;
  }
  logger.info({ parentFolder, childFolder, owner: ownerId }, 'Sub-agent token issued');
}

/**
 * 查某个 agent（folder）属于哪个账号
 *
 * 中台令牌表 `mp_agent_token.user_id` —— 一个 folder 一行，
 * 令牌就是"这个 agent 属于谁"的唯一凭据。
 */
export function getAgentOwnerUserId(folder: string): string | null {
  try {
    const dbPath = path.join(process.cwd(), 'store', 'local-users.db');
    if (!fs.existsSync(dbPath)) return null;
    const db = new Database(dbPath, { readonly: true });
    try {
      const row = db
        .prepare(`SELECT user_id FROM mp_agent_token WHERE folder = ? AND status = 'active'`)
        .get(folder) as { user_id: string | null } | undefined;
      return row?.user_id ?? null;
    } finally {
      db.close();
    }
  } catch (err) {
    logger.warn({ err, folder }, 'getAgentOwnerUserId failed');
    return null;
  }
}

/**
 * 给刚建好的 Agent 发一个中台令牌，写进它的 .env
 *
 * @param userId 当前登录用户（Agent 的归属账号）
 * @param folder Agent 的 group 文件夹名
 * @param agentName 给中台看的身份标签
 */
export async function linkAgentToConsole(
  userId: string,
  folder: string,
  agentName: string,
): Promise<LinkResult> {
  const base = (readEnv('MP_CONSOLE_URL') || 'http://127.0.0.1:8443').replace(/\/+$/, '');
  const key = readEnv('MP_INTERNAL_KEY');
  if (!key) {
    return { ok: false, reason: 'MP_INTERNAL_KEY 未配置' };
  }

  try {
    const res = await fetch(`${base}/api/internal/agent-issue`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Key': key,
      },
      body: JSON.stringify({ userId, folder, agentName }),
      signal: AbortSignal.timeout(8000),
    });

    const data = (await res.json().catch(() => null)) as
      | { token?: string; apiBase?: string; error?: string }
      | null;

    if (!res.ok || !data?.token) {
      return { ok: false, reason: data?.error || `HTTP ${res.status}` };
    }

    writeAgentEnv(folder, data.apiBase || base, data.token, agentName);
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: String(err) };
  }
}

/**
 * 注册流程里调用：失败只记一条 warn，绝不影响 Agent 创建
 */
export async function linkAgentToConsoleSafe(
  userId: string,
  folder: string,
  agentName: string,
): Promise<void> {
  const r = await linkAgentToConsole(userId, folder, agentName);
  if (r.ok) {
    logger.info({ userId, folder }, '[中台] Agent 已接上中台');
  } else {
    logger.warn({ userId, folder, reason: r.reason }, '[中台] Agent 未接上中台（不影响创建）');
  }
}
