/**
 * ============================================================
 * 环境变量读取模块
 *
 * 本模块负责从 .env 文件中安全地读取配置值。
 *
 * 安全性说明：
 * - 读取的值不会自动加载到 process.env
 * - 这样可以保持敏感信息（如 API 密钥）不泄露到子进程
 * - 调用者可以自行决定如何处理这些值
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { logger } from './logger.js';

export function readEnvFile(keys: string[]): Record<string, string> {
  // ★ 这里不能用 config.ts 的 ENV_PATH ★
  //   原因：config.ts 在模块加载时就会调用 readEnvFile()，而 env.ts 若从 config.ts
  //   导入 ENV_PATH 就会形成循环导入 → ESM 下 ENV_PATH 还处于 TDZ →
  //   "Cannot access 'ENV_PATH' before initialization"（启动即崩）。
  //   所以就地按同样的规则算一次（并同样尊重 ENV_PATH 覆盖，测试仍可隔离）。
  const envFile = process.env.ENV_PATH
    ? path.resolve(process.env.ENV_PATH)
    : path.join(process.cwd(), '.env');
  let content: string;

  try {
    content = fs.readFileSync(envFile, 'utf-8');
  } catch (err) {
    logger.debug({ err }, '.env file not found, using defaults');
    return {};
  }

  const result: Record<string, string> = {};
  const wanted = new Set(keys);

  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    if (!wanted.has(key)) continue;
    let value = trimmed.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (value) result[key] = value;
  }

  return result;
}
