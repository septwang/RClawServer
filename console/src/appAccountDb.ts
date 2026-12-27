/**
 * 个人版中台读取实例 App 账号库（store/local-users.db）。
 * 中台不再有自己的登录账号体系；只有拥有主 Agent 的主账号能进来。
 */
import path from 'node:path';
import Database from 'better-sqlite3';
import { config } from './config.js';

let db: Database.Database | null = null;

export function appAccountDbPath(): string {
  return path.join(config.paths.projectRoot, 'store', 'local-users.db');
}

export function getAppAccountDb(): Database.Database {
  if (db) return db;
  db = new Database(appAccountDbPath());
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  return db;
}
