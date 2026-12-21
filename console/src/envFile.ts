/**
 * ============================================================
 * envFile.ts - 通用 .env 读写（行级外科手术）
 * ============================================================
 *
 * 被两处使用：
 *   1. console/.env        —— 中台自身配置（自动生成密钥时写回这里）
 *   2. RClaw-saas-mac/.env —— 实例配置（"更换 API Key"时写这里）
 *
 * ============================================================
 * 为什么不能简单地 readFile + 全量重写
 * ============================================================
 *
 *   .env 是用户手工维护的，里面可能有：
 *     - 成段的注释（包括中文说明）
 *     - 空行、各种引号写法
 *     - 其他服务的键
 *   全量重写会把这些**全部抹掉**。
 *
 *   所以做「行级替换」：命中 `KEY=` 的那一行就地替换，其余原样保留；
 *   没命中才追加到文件末尾。
 *
 * 安全措施：
 *   - 写前备份（可选）：<file>.bak-<时间戳>
 *   - 原子写：先写 .tmp 再 rename，避免写一半断电导致配置损坏
 *   - 保留权限：原文件是 600 就还是 600
 */

import fs from 'fs';
import path from 'path';

interface EnvLine {
  key: string | null; // null 表示注释/空行等原样保留的行
  raw: string;
  removed?: boolean;
}

function parseLines(content: string): EnvLine[] {
  return content.split('\n').map((raw) => {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) return { key: null, raw };
    const idx = trimmed.indexOf('=');
    if (idx === -1) return { key: null, raw };
    return { key: trimmed.slice(0, idx).trim(), raw };
  });
}

/** 读取 .env 到一个字典（不注入 process.env） */
export function readEnvFile(filePath: string): Record<string, string> {
  const result: Record<string, string> = {};
  try {
    if (!fs.existsSync(filePath)) return result;
    for (const raw of fs.readFileSync(filePath, 'utf8').split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const idx = line.indexOf('=');
      if (idx === -1) continue;
      const key = line.slice(0, idx).trim();
      let value = line.slice(idx + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      result[key] = value;
    }
  } catch {
    /* 读不到就当空 */
  }
  return result;
}

export interface UpdateEnvOptions {
  /** 写前是否备份（默认 true；文件不存在时不备份） */
  backup?: boolean;
  /** 追加新键时插入的注释行（只在"首次追加"时插一次） */
  appendComment?: string;
}

export interface UpdateEnvResult {
  updated: string[];
  added: string[];
  backupPath: string | null;
}

/**
 * 行级更新 .env 中的一个或多个键
 *
 * @param updates 键 → 新值。值为空字符串表示**删除该行**
 */
export function updateEnvFile(
  filePath: string,
  updates: Record<string, string>,
  options: UpdateEnvOptions = {},
): UpdateEnvResult {
  const { backup = true, appendComment } = options;

  const existed = fs.existsSync(filePath);
  const original = existed ? fs.readFileSync(filePath, 'utf8') : '';

  // ---- 写前备份 ----
  let backupPath: string | null = null;
  if (backup && existed) {
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    backupPath = `${filePath}.bak-${stamp}`;
    try {
      fs.copyFileSync(filePath, backupPath);
    } catch (err) {
      throw new Error(`备份 ${path.basename(filePath)} 失败，已中止写入：${String(err)}`);
    }
  }

  // ---- 行级替换 ----
  const lines = parseLines(original);
  const hadTrailingNewline = original.endsWith('\n');
  if (hadTrailingNewline) lines.pop();

  const updated: string[] = [];
  const added: string[] = [];
  const handled = new Set<string>();

  for (const line of lines) {
    if (line.key && line.key in updates) {
      handled.add(line.key);
      const newValue = updates[line.key];
      if (newValue === '') {
        line.removed = true; // 删除该行
      } else {
        line.raw = `${line.key}=${newValue}`;
      }
      updated.push(line.key);
    }
  }

  const kept = lines.filter((l) => !l.removed);

  for (const [key, value] of Object.entries(updates)) {
    if (handled.has(key)) continue;
    handled.add(key);
    if (value === '') continue;
    if (added.length === 0 && appendComment) {
      kept.push({ key: null, raw: '' });
      kept.push({ key: null, raw: `# ${appendComment}` });
    }
    kept.push({ key, raw: `${key}=${value}` });
    added.push(key);
  }

  const next =
    kept.map((l) => l.raw).join('\n') + (hadTrailingNewline || kept.length ? '\n' : '');

  // ---- 原子写 + 保留权限 ----
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const mode = existed ? fs.statSync(filePath).mode & 0o777 : 0o600;
  const tmp = `${filePath}.tmp`;
  fs.writeFileSync(tmp, next, { encoding: 'utf8', mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, filePath);

  return { updated, added, backupPath };
}

/**
 * 从 .env 里删掉一个键（连同那行）
 *
 * 用途：超管账号种进数据库之后，就把明文密码那两行删掉 ——
 * 之后启动靠数据库，不再需要它们。
 */
export function removeEnvKey(filePath: string, key: string): boolean {
  try {
    if (!fs.existsSync(filePath)) return false;
    const lines = fs.readFileSync(filePath, 'utf8').split('\n');
    const kept = lines.filter((l) => !l.trim().startsWith(`${key}=`));
    if (kept.length === lines.length) return false;
    fs.writeFileSync(filePath, kept.join('\n'));
    return true;
  } catch {
    return false;
  }
}
