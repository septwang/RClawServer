/**
 * ============================================================
 * instanceEnv.ts - 读写 RClaw 实例的 .env
 * ============================================================
 *
 * 目标文件：<项目根>/.env，即 RClaw-saas-mac/.env
 *
 * 这是 ModelIPCService 启动时读的配置源
 * （ModelIPCService/utils/config.py: ROOT_ENV = os.getcwd()/.env），
 * 所以「更换 API Key」在本项目里就等于：**安全地改写这个文件里的一行**。
 *
 * 真正的行级替换 / 备份 / 原子写逻辑在 envFile.ts（与 console/.env 共用），
 * 本文件只负责：**白名单 + 格式校验 + 语义判断**。
 */

import fs from 'fs';

import { config, INSTANCE_ENV_PATH } from './config.js';
import { readEnvFile, updateEnvFile } from './envFile.js';

export function readInstanceEnv(): Record<string, string> {
  return readEnvFile(INSTANCE_ENV_PATH);
}

export function instanceEnvExists(): boolean {
  return fs.existsSync(INSTANCE_ENV_PATH);
}

/** 取某个键的当前值；不存在返回 ''（明文，调用方负责脱敏） */
export function getInstanceEnvValue(key: string): string {
  return readInstanceEnv()[key] ?? '';
}

/** 脱敏展示：sk-abc...xyz */
export function maskValue(value: string): string {
  if (!value) return '';
  if (value.length <= 8) return '*'.repeat(value.length);
  return `${value.slice(0, 6)}${'*'.repeat(Math.min(16, value.length - 10))}${value.slice(-4)}`;
}

export interface UpdateResult {
  updated: string[];
  added: string[];
  backupPath: string | null;
  /** 改完之后是否需要重启 RClaw 才生效 */
  restartRequired: boolean;
}

/** 这些键改了必须重启 RClaw 才生效（provider 是启动时创建的单例） */
const RESTART_REQUIRED_KEYS = new Set([
  'DASHSCOPE_API_KEY',
  'RCLAW_EMBEDDING_MODEL',
  'RCLAW_VISION_MODEL',
]);

/**
 * 更新实例 .env 中的一个或多个键
 *
 * @param updates 键 → 新值。值为空字符串表示**删除该行**
 * @throws 键不在白名单、格式非法时抛错
 */
export function updateInstanceEnv(updates: Record<string, string>): UpdateResult {
  // ---- 1. 白名单校验（防止误改实例的其他配置）----
  const illegal = Object.keys(updates).filter(
    (k) => !config.instanceEnvWritableKeys.includes(k),
  );
  if (illegal.length > 0) {
    throw new Error(
      `不允许修改这些键：${illegal.join(', ')}。` +
        `如确需修改，请把键名加入 console/src/config.ts 的 instanceEnvWritableKeys。`,
    );
  }

  // ---- 2. 值格式校验 ----
  if ('DASHSCOPE_API_KEY' in updates && updates.DASHSCOPE_API_KEY) {
    const v = updates.DASHSCOPE_API_KEY.trim();
    if (!v.startsWith('sk-')) {
      throw new Error('百炼 API Key 必须以 sk- 开头，请检查是否复制完整');
    }
    if (/\s/.test(v)) {
      throw new Error('百炼 API Key 不能包含空格或换行');
    }
    updates.DASHSCOPE_API_KEY = v;
  }

  // ---- 3. 委托给通用 .env 写入器（备份 + 原子写 + 保留权限）----
  const result = updateEnvFile(INSTANCE_ENV_PATH, updates, {
    backup: true,
    appendComment: '由 RClaw 数据中台写入',
  });

  return {
    ...result,
    restartRequired: Object.keys(updates).some((k) => RESTART_REQUIRED_KEYS.has(k)),
  };
}
