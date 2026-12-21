/**
 * ============================================================
 * account-db.ts - 账号库（与主程序共用）
 * ============================================================
 *
 * 为什么单独一个库：
 *   · 账号是平台级的，跟哪个业务库无关；主程序登录、中台登录用的是**同一批账号**
 *   · 主程序本来就在写 <RCLAW_ROOT>/store/local-users.db
 *   · 中台以前把 users 放在 console/store/console.db，导致"网页账号"和
 *     "客户端账号"是两套 —— 同一个人要建两遍，停用也只停一边
 *
 * 这个库里的 users 表是**两边共用**的：
 *   主程序：登录、注册、初始化向导（init_step / wizard_data）
 *   中台：  角色、行为权限（actions）、是否激活（activated_at）、能否登录网页
 *
 * 并发：两边同时写，所以开 WAL + busy_timeout。
 * ============================================================
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

import { config } from './config.js';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3') as typeof import('better-sqlite3');

let db: import('better-sqlite3').Database | null = null;

/** 账号库路径（<RCLAW_ROOT>/store/local-users.db） */
export function accountDbPath(): string {
  return config.accountDbPath;
}

export function getAccountDb(): import('better-sqlite3').Database {
  if (db) return db;

  const file = accountDbPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');

  ensureSchema(db);
  return db;
}

/**
 * 建表 / 加列（幂等）
 *
 * 主程序先建过 users（只有 id/email/password_hash/role/created_at/init_step/wizard_data），
 * 这里补上中台需要的列；反过来中台先建也行 —— 主程序的 `CREATE TABLE IF NOT EXISTS`
 * 不会覆盖。
 */
function ensureSchema(database: import('better-sqlite3').Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id                   TEXT PRIMARY KEY,
      email                TEXT UNIQUE,
      password_hash        TEXT,
      role                 TEXT DEFAULT 'employee',
      name                 TEXT,
      status               TEXT NOT NULL DEFAULT 'active',
      must_change_password INTEGER NOT NULL DEFAULT 0,
      activated_at         INTEGER,
      console_access       INTEGER NOT NULL DEFAULT 0,
      actions              TEXT NOT NULL DEFAULT '',
      created_at           INTEGER,
      last_login_at        INTEGER,
      init_step            INTEGER DEFAULT 0,
      wizard_data          TEXT
    )
  `);

  const add = (sql: string) => {
    try {
      database.exec(sql);
    } catch {
      /* 列已存在 */
    }
  };
  add(`ALTER TABLE users ADD COLUMN name TEXT`);
  add(`ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active'`);
  add(`ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0`);
  add(`ALTER TABLE users ADD COLUMN activated_at INTEGER`);
  add(`ALTER TABLE users ADD COLUMN console_access INTEGER NOT NULL DEFAULT 0`);
  add(`ALTER TABLE users ADD COLUMN actions TEXT NOT NULL DEFAULT ''`);
  add(`ALTER TABLE users ADD COLUMN last_login_at INTEGER`);

  // 全局配置（Agent 上限等）
  database.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_by TEXT,
      updated_at INTEGER
    )
  `);

  // ==========================================================
  // Agent 令牌 / 中台设置 / 操作审计
  //
  // ⚠️ 这三张表**不属于业务**，所以放在账号库里：
  //   业务库（console.db）只该有商品/订单/采购/库存/出库这些表。
  //   没有业务的公司（基座）只需要这一个库就能跑起来。
  // ==========================================================
  database.exec(`
    CREATE TABLE IF NOT EXISTS mp_agent_token (
      id            TEXT PRIMARY KEY,
      folder        TEXT NOT NULL UNIQUE,
      agent_name    TEXT NOT NULL,
      token_hash    TEXT NOT NULL UNIQUE,
      api_base      TEXT,
      scope         TEXT NOT NULL DEFAULT 'write',
      user_id       TEXT,
      status        TEXT NOT NULL DEFAULT 'active',
      last_used_at  INTEGER,
      use_count     INTEGER NOT NULL DEFAULT 0,
      rotated_at    INTEGER,
      created_at    INTEGER NOT NULL
    )
  `);
  database.exec(`CREATE INDEX IF NOT EXISTS idx_mp_agent_token_status ON mp_agent_token(status)`);

  database.exec(`
    CREATE TABLE IF NOT EXISTS mp_setting (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      updated_by TEXT
    )
  `);

  database.exec(`
    CREATE TABLE IF NOT EXISTS mp_op_log (
      id         TEXT PRIMARY KEY,
      actor      TEXT,
      actor_type TEXT NOT NULL,
      token_id   TEXT,
      action     TEXT NOT NULL,
      entity     TEXT,
      entity_id  TEXT,
      detail     TEXT,
      ip         TEXT,
      created_at INTEGER NOT NULL
    )
  `);
  database.exec(`CREATE INDEX IF NOT EXISTS idx_mp_op_log ON mp_op_log(created_at DESC)`);
  database.exec(`CREATE INDEX IF NOT EXISTS idx_mp_op_log_actor ON mp_op_log(actor, created_at DESC)`);

  // ----------------------------------------------------------
  // 公司信息（单例行） + 操作审计
  //   这两张也是管理而不是业务，所以同样归账号库。
  //   console.db 里只留业务表（商品/订单/采购/库存/出库）。
  // ----------------------------------------------------------
  database.exec(`
    CREATE TABLE IF NOT EXISTS company (
      id         TEXT PRIMARY KEY,
      name       TEXT NOT NULL,
      remark     TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `);

  database.exec(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id         TEXT PRIMARY KEY,
      user_id    TEXT,
      action     TEXT NOT NULL,
      detail     TEXT,
      ip         TEXT,
      created_at INTEGER NOT NULL
    )
  `);
  database.exec(`CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC)`);

  database.exec(`CREATE INDEX IF NOT EXISTS idx_users_role ON users(role)`);
  database.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email)`);
}

// ============================================================
// 设置读写
// ============================================================

export function getSetting(key: string): string | null {
  const row = getAccountDb()
    .prepare(`SELECT value FROM settings WHERE key = ?`)
    .get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setSetting(key: string, value: string, updatedBy?: string | null): void {
  getAccountDb()
    .prepare(
      `INSERT INTO settings (key, value, updated_by, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value,
         updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    )
    .run(key, value, updatedBy ?? null, Date.now());
}

/** Agent 数量上限：默认 5，可按员工单独设 */
export function maxAgentsFor(userId: string): number {
  const perUser = getSetting(`agent.max_agents.user:${userId}`);
  if (perUser) return Math.max(0, Number(perUser) || 0);
  const global = getSetting('agent.max_agents');
  return global ? Math.max(0, Number(global) || 0) : 5;
}
