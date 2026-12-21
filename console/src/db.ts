/**
 * ============================================================
 * db.ts - 数据层（单文件 SQLite）
 * ============================================================
 *
 * 位置：<STORE_DIR>/console.db
 *
 * ============================================================
 * 数据模型：一个实例 = 一个公司
 * ============================================================
 *
 *   本中台部署在某个 RClaw 实例里，而**一个实例就是一个公司**
 *   （各公司跑在自己的物理机上，天然隔绝）。
 *   所以这里没有"多租户"，也不需要跨公司隔离 ——
 *   数据库里只有这一个公司的信息，外加这个公司里的人。
 *
 *   三张表：
 *     company      本实例所属公司（单例行）
 *     users        中台账号：super_admin / company_admin / employee
 *     audit_logs   操作留痕
 *
 * ============================================================
 * 数据库里没有任何凭据
 * ============================================================
 *   百炼 API Key 的真身是 <项目根>/.env 的 DASHSCOPE_API_KEY，
 *   这里**不保存副本** —— 看就读 .env，换就写 .env。
 *   唯一算敏感的字段是 users.password_hash，用 bcrypt 单向哈希。
 */

import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import bcrypt from 'bcrypt';
import crypto from 'crypto';

import { config } from './config.js';
import { getAccountDb } from './account-db.js';
import { CONSOLE_ENV_PATH } from './config.js';
import { removeEnvKey } from './envFile.js';

export const DB_PATH = path.join(config.storeDir, 'console.db');

/** 单例公司的固定主键 */
export const COMPANY_ID = 'default';

let db: Database.Database;

export function initDb(): Database.Database {
  fs.mkdirSync(config.storeDir, { recursive: true });

  db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  // ⚠️ company / audit_logs 已移到账号库（account-db.ts 的 ensureSchema）。
  //    这里不再建表 —— 业务库（console.db）只放业务表。
  migrate();

  return db;
}

/**
 * 增量迁移（幂等）
 *
 * 早期版本按"多租户"设计过（companies 表 + users.company_id），
 * 那是凭空想象的需求 —— 一个实例就是一个公司，物理机隔绝。
 * 这里把那些多余的痕迹清掉。
 */
function migrate(): void {
  const stmt = (sql: string) => {
    try {
      db.exec(sql);
    } catch {
      /* 列/表不存在或已处理，忽略 */
    }
  };

  // 清掉多租户时代的残留
  stmt(`DROP TABLE IF EXISTS companies`);
  stmt(`ALTER TABLE users DROP COLUMN company_id`);

  // audit_logs 曾按公司分区，现在不需要了（表很小，留着列也无害，这里删掉）
  stmt(`ALTER TABLE audit_logs DROP COLUMN company_id`);
}

/** 确保公司单例行存在（首次启动时创建） */
function ensureCompanyRow(): void {
  const row = getAccountDb().prepare(`SELECT id FROM company WHERE id = ?`).get(COMPANY_ID);
  if (row) return;

  const name = config.initialCompanyName;
  const now = Date.now();
  getAccountDb()
    .prepare(
      `INSERT INTO company (id, name, remark, created_at, updated_at)
       VALUES (?, ?, NULL, ?, ?)`,
    )
    .run(COMPANY_ID, name, now, now);
  console.log(`[初始化] 已创建公司记录: ${name}（可在超管页面改名）`);
}

/**
 * 只初始化"账号侧"（账号库 + 公司记录），**不创建业务库**。
 *
 * 基座用这个：没有业务表，就不该产生 console.db 这个文件。
 * 有业务的产品（比如菜场）用 initDb() + initMpSchema()。
 */
export function initAccountOnly(): void {
  ensureCompanyRow();
}

export function getDb(): Database.Database {
  if (!db) throw new Error('数据库尚未初始化，请先调用 initDb()');
  return db;
}

export function newId(): string {
  return crypto.randomUUID();
}

// ============================================================
// 审计日志
// ============================================================

export interface AuditInput {
  userId?: string | null;
  action: string;
  detail?: unknown;
  ip?: string | null;
}

/**
 * 写一条审计日志
 *
 * 注意：detail 里**绝对不要**塞明文凭据。
 * 记录"改了哪些字段、备份到哪"就够了，不要记录值。
 */
export function writeAudit(input: AuditInput): void {
  try {
    getAccountDb()
      .prepare(
        `INSERT INTO audit_logs (id, user_id, action, detail, ip, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        newId(),
        input.userId ?? null,
        input.action,
        input.detail === undefined ? null : JSON.stringify(input.detail),
        input.ip ?? null,
        Date.now(),
      );
  } catch (err) {
    // 审计写入失败不应该阻断业务，但必须留下痕迹
    console.error('[audit] 写入失败:', err);
  }
}

// ============================================================
// 超级管理员种子（部署时用环境变量指定）
// ============================================================

/**
 * 幂等创建超级管理员
 *
 *   - 库里没有该邮箱 → 创建
 *   - 已存在但不是 super_admin → 提权并告警
 *   - 已是 super_admin → **不覆盖密码**（否则每次重启都重置回环境变量的值）
 *   - 设置了密码 + 重置开关 → 重置密码
 */
export function seedSuperadmin(): void {
  const { email, password, forceReset } = config.superadmin;
  const database = getAccountDb();

  // ⚠️ 只看 role，**不看 email**
  //   客户能改 .env 里的 SUPERADMIN_EMAIL；按 email 判断等于给他留了造超管的后门。
  const existing = database
    .prepare(`SELECT id, email, name FROM users WHERE role = 'super_admin' ORDER BY created_at LIMIT 1`)
    .get() as { id: string; email: string; name: string | null } | undefined;

  if (existing) {
    // 超级管理员的默认显示名是 RClaw。旧库里种子写死的是“超级管理员”，
    // 这里迁移一次；一旦改成过自己的名字（其他值）就不再覆盖。
    if (!existing.name || existing.name === '超级管理员') {
      database.prepare(`UPDATE users SET name = ? WHERE id = ?`).run('RClaw', existing.id);
    }

    // 库里已有超管：**完全不读 .env 里的账号密码**，正常启动。
    // 只有显式要求强制重置时，才用 .env 的密码一次。
    if (forceReset) {
      if (!password) {
        console.error(
          '\n[配置错误] 触发了密码重置，但没有提供 SUPERADMIN_PASSWORD。\n',
        );
        process.exit(1);
      }
      database
        .prepare(`UPDATE users SET password_hash = ? WHERE id = ?`)
        .run(bcrypt.hashSync(password, 10), existing.id);
      console.warn(`[种子] 已重置超级管理员 ${existing.email} 的密码`);

      // 用完就删：密码不该长期明文躺在 .env 里
      removeEnvKey(CONSOLE_ENV_PATH, 'SUPERADMIN_PASSWORD');
      removeEnvKey(CONSOLE_ENV_PATH, 'RW12268FORCE_RESET');
      console.warn('[种子] 已从 .env 删除明文密码');
      writeAudit({ action: 'seed.superadmin.reset', detail: { email: existing.email } });
    }
    return;
  }

  // 库里一个超管都没有 = 首次部署，必须提供账号
  if (!email || !password) {
    console.error(
      `\n[配置错误] 数据库里还没有超级管理员，首次启动必须提供：\n` +
        `  SUPERADMIN_EMAIL     超级管理员登录邮箱\n` +
        `  SUPERADMIN_PASSWORD  超级管理员初始密码（至少 8 位）\n` +
        `  配置文件：${CONSOLE_ENV_PATH}\n` +
        `  （建好之后这两行会自动从文件里删除，之后启动不再需要）\n`,
    );
    process.exit(1);
  }

  database
    .prepare(
      `INSERT INTO users
         (id, email, password_hash, role, name, status,
          console_access, activated_at, created_at)
       VALUES (?, ?, ?, 'super_admin', 'RClaw', 'active', 1, ?, ?)`,
    )
    .run(newId(), email, bcrypt.hashSync(password, 10), Date.now(), Date.now());

  console.log(`[种子] 已创建超级管理员: ${email}`);
  writeAudit({ action: 'seed.superadmin.create', detail: { email } });

  // ★ 写进库就把明文删掉 —— 之后启动只查库，不再需要这两行
  const removedEmail = removeEnvKey(CONSOLE_ENV_PATH, 'SUPERADMIN_EMAIL');
  const removedPwd = removeEnvKey(CONSOLE_ENV_PATH, 'SUPERADMIN_PASSWORD');
  if (removedEmail || removedPwd) {
    console.log('[种子] 已从 .env 删除 SUPERADMIN_EMAIL / SUPERADMIN_PASSWORD（之后启动不再需要）');
  }
}
