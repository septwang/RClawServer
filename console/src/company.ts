/**
 * ============================================================
 * company.ts - 本实例所属公司（单例）
 * ============================================================
 *
 * 一个实例就是一个公司，所以这里只有一条记录（id = 'default'）。
 * 超管可以改它的名称与备注；除此之外没有别的操作。
 */

import { COMPANY_ID } from './db.js';
import { getAccountDb } from './account-db.js';

export interface CompanyRow {
  id: string;
  name: string;
  remark: string | null;
  created_at: number;
  updated_at: number;
}

/** 读公司记录（单例） */
export function getCompany(): CompanyRow | null {
  return (
    (getAccountDb()
      .prepare(`SELECT * FROM company WHERE id = ?`)
      .get(COMPANY_ID) as CompanyRow | undefined) ?? null
  );
}

/** 改名 / 改备注 */
export function updateCompany(fields: {
  name?: string;
  remark?: string | null;
}): void {
  const sets: string[] = [];
  const values: unknown[] = [];

  if (fields.name !== undefined) {
    sets.push('name = ?');
    values.push(fields.name);
  }
  if (fields.remark !== undefined) {
    sets.push('remark = ?');
    values.push(fields.remark);
  }
  if (sets.length === 0) return;

  sets.push('updated_at = ?');
  values.push(Date.now());
  values.push(COMPANY_ID);

  getAccountDb()
    .prepare(`UPDATE company SET ${sets.join(', ')} WHERE id = ?`)
    .run(...(values as never[]));
}
