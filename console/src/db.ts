/**
 * console.db —— 个人版中台的审计日志库。
 * 账号在 store/local-users.db，本库不保存账号/公司信息。
 */
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import crypto from 'crypto';

import { config } from './config.js';

export const DB_PATH = path.join(config.storeDir, 'console.db');

let db: Database.Database;

export function initDb(): Database.Database {
  fs.mkdirSync(config.storeDir, { recursive: true });
  db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id         TEXT PRIMARY KEY,
      user_id    TEXT,
      action     TEXT NOT NULL,
      detail     TEXT,
      ip         TEXT,
      created_at INTEGER NOT NULL
    )
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC)');
  try { db.exec('ALTER TABLE audit_logs DROP COLUMN company_id'); } catch { /* column absent */ }

  // 个人版中台不再有公司/中台账号表；清掉旧企业版遗留表。
  db.exec('DROP TABLE IF EXISTS company');
  db.exec('DROP TABLE IF EXISTS users');
  return db;
}

export function getDb(): Database.Database {
  if (!db) throw new Error('数据库尚未初始化，请先调用 initDb()');
  return db;
}

export function newId(): string {
  return crypto.randomUUID();
}

export function writeAudit(input: { userId?: string | null; action: string; detail?: unknown; ip?: string | null }): void {
  try {
    getDb().prepare(`INSERT INTO audit_logs (id, user_id, action, detail, ip, created_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(
      newId(), input.userId ?? null, input.action,
      input.detail === undefined ? null : JSON.stringify(input.detail), input.ip ?? null, Date.now(),
    );
  } catch (err) {
    console.error('[audit] 写入失败:', err);
  }
}
