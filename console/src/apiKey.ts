/**
 * ============================================================
 * apiKey.ts - 更换百炼 API Key（个人中台使用）
 * ============================================================
 *
 * 为什么单独抽出来：
 *   个人中台只保留一个入口：
 *  *     /api/console/api-key
 *   校验规则、写 .env 的动作、审计内容完全一样，
 *   抽成一个函数就不会出现"两处规则不一致"的经典问题。
 *
 * 个人版由主账号直接管理 API Key。
 *   否则装完是个空壳，得先建管理员再让他登录改 Key，多绕一圈。
 *
 * API Key 的真身是 <项目根>/.env 的 DASHSCOPE_API_KEY ——
 * 数据库**不存副本**，所以这里只写 .env。
 */

import { config } from './config.js';
import { writeAudit } from './db.js';
import { maskValue, updateInstanceEnv } from './instanceEnv.js';

export interface ApiKeyUpdateResult {
  ok: boolean;
  status: number;
  error?: string;
  masked?: string;
  backupPath?: string | null;
  restartRequired?: boolean;
  message?: string;
}

/**
 * 校验并写入 API Key
 *
 * @param actorId   操作者 user id（用于审计）
 * @param actorRole 操作者角色（记进审计）
 */
export function updateApiKey(params: {
  apiKey: unknown;
  actorId: string;
  actorRole: string;
  ip: string;
}): ApiKeyUpdateResult {
  const apiKey = String(params.apiKey ?? '').trim();

  if (!apiKey) {
    return { ok: false, status: 400, error: '请填写 API Key' };
  }
  if (!apiKey.startsWith('sk-')) {
    return { ok: false, status: 400, error: '百炼 API Key 应以 sk- 开头' };
  }
  if (/\s/.test(apiKey)) {
    return { ok: false, status: 400, error: 'API Key 不能包含空格或换行' };
  }

  let written;
  try {
    written = updateInstanceEnv({ DASHSCOPE_API_KEY: apiKey });
  } catch (err) {
    return { ok: false, status: 500, error: `写入 .env 失败：${String(err)}` };
  }

  writeAudit({
    userId: params.actorId,
    action: 'apikey.update',
    // 只记"谁改的、改了什么文件、备份到哪"，**绝不记录 Key 的值**
    detail: {
      by: params.actorRole,
      file: config.paths.instanceEnv,
      backup: written.backupPath,
      masked: maskValue(apiKey),
    },
    ip: params.ip,
  });

  return {
    ok: true,
    status: 200,
    masked: maskValue(apiKey),
    backupPath: written.backupPath,
    restartRequired: written.restartRequired,
    message: written.restartRequired
      ? 'API Key 已写入 .env。需要重启 RClaw 实例（含 ModelIPCService）才会生效。'
      : 'API Key 已写入 .env。',
  };
}
