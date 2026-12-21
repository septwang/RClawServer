/**
 * ============================================================
 * op-log.ts - 操作审计（读）
 * ============================================================
 *
 * 审计表 `mp_op_log` 在**账号库**（store/local-users.db），
 * 因为它不属于任何业务：谁在什么时候调了哪个接口，是所有产品都需要的。
 *
 * 写入在 mp-common.ts 的 writeOpLog()，这里只负责查询。
 */

import { getAccountDb } from './account-db.js';

export interface ListOpLogsParams {
  actor?: string | null;
  action?: string | null;
  entity?: string | null;
  entityId?: string | null;
  from?: number | null;
  to?: number | null;
  limit: number;
  offset: number;
}

function parseJson(raw: string | null): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export function listOpLogs(p: ListOpLogsParams): {
  items: Record<string, unknown>[];
  total: number;
} {
  const db = getAccountDb();
  const where: string[] = [];
  const args: unknown[] = [];

  if (p.actor) {
    where.push(`actor = ?`);
    args.push(p.actor);
  }
  // action 支持前缀匹配：`agent.` 能查所有 agent 相关操作
  if (p.action) {
    where.push(`action LIKE ?`);
    args.push(`${p.action}%`);
  }
  if (p.entity) {
    where.push(`entity = ?`);
    args.push(p.entity);
  }
  if (p.entityId) {
    where.push(`entity_id = ?`);
    args.push(p.entityId);
  }
  if (p.from) {
    where.push(`created_at >= ?`);
    args.push(p.from);
  }
  if (p.to) {
    where.push(`created_at <= ?`);
    args.push(p.to);
  }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

  const total = (
    db
      .prepare(`SELECT COUNT(*) AS n FROM mp_op_log ${whereSql}`)
      .get(...(args as never[])) as { n: number }
  ).n;

  const rows = db
    .prepare(
      `SELECT * FROM mp_op_log ${whereSql}
        ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    )
    .all(...(args as never[]), p.limit, p.offset) as Record<string, unknown>[];

  return {
    items: rows.map((r) => ({
      id: r.id,
      actor: r.actor,
      actorType: r.actor_type,
      tokenId: r.token_id,
      action: r.action,
      entity: r.entity,
      entityId: r.entity_id,
      detail: parseJson(r.detail as string | null),
      ip: r.ip,
      createdAt: r.created_at,
    })),
    total,
  };
}
