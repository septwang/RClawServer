/**
 * ============================================================
 * trace.ts - 过程/思考记录的同步接口（业务层）
 * 位置：src/channels/handlers/agents/session/trace.ts
 * 路由：GET /api/agents/session/trace?jid=&since=&limit=&turnId=
 * ============================================================
 *
 * ★ 这个文件【只做业务】★
 *   鉴权、参数校验、状态码、返回字段命名。
 *   SQL / JSON 解析 / 表结构全在 internalUtils/traceDatabase.ts（listTurns）。
 *
 * 挂载与认证（这里不用写任何中间件代码）：
 *   channels/index.ts 的挂载顺序是
 *     app.use(decryptRequest) → app.use(encryptResponse) → app.use(authMiddleware)
 *     → app.use('/api/agents', agentsRouter)
 *   所以本路由天然在【加解密中间件之后】，并且【必须带 Authorization: Bearer <token>】才能调。
 *   （App 层已拦一次；这里按既有约定再用 getUserIdFromRequest 复核一次，与 messages.ts 一致。）
 *
 * 前端怎么用（两种模式，照 session/messages 的分页路子）：
 *   ① 往回翻（首次打开 / 用户往上翻）：
 *        GET …?jid=<jid>&limit=50&offset=0    → 最新 50 轮
 *        GET …?jid=<jid>&limit=50&offset=50   → 再往前 50 轮 …… hasMore=false 就是到底了
 *   ② 增量（App 冷启动补齐"关着时错过的过程/思考"）：
 *        GET …?jid=<jid>&since=<lastUpdated>  → 只要比游标新的（updated_at 严格递增 ⇒ 不会漏）
 *   某一轮  GET …?jid=<jid>&turnId=<id>
 *   since 给了就走增量（忽略 offset）；limit 默认 50、上限 100
 *
 * 没有 trace.db / 没表（老 agent）→ 200 + 空数组，不算错误
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { logger } from '../../../../logger.js';
import { getUserIdFromRequest } from '../shared/init.js';
import { listTurns } from '../../../internalUtils/traceDatabase.js';

const GROUPS_DIR = process.env.GROUPS_DIR || path.join(process.cwd(), 'groups');

/** limit 默认 / 上限（与 DB 层、与 session/messages 的 50 一致；这里先夹一次，DB 层还会再夹一次） */
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

/**
 * GET /api/agents/session/trace
 *
 * 返回：
 *   {
 *     turns: [ { id, user:{content,ts}, trace:[{content,ts}], done, updated_at } ],
 *     total: <本次几轮>,
 *     lastUpdated: <本批最大 updated_at，前端下次当 since 传>,
 *     hasMore: <还有没有更多>
 *   }
 */
export function getSessionTrace(req: any, res: any) {
  // 1. 身份验证
  const userId = getUserIdFromRequest(req);
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  // 2. 参数解析（GET：参数在 URL 上，和 session/messages 一样）
  const { jid, since, limit, offset, turnId } = req.query;

  if (!jid || typeof jid !== 'string') {
    return res.status(400).json({ error: 'jid is required' });
  }

  const limitNum = Math.min(Math.max(parseInt(String(limit)) || DEFAULT_LIMIT, 1), MAX_LIMIT);
  const sinceNum = Number(since) || 0;                         // >0 = 增量模式
  const offsetNum = Math.max(parseInt(String(offset)) || 0, 0); // 往回翻的偏移
  const turnIdStr = typeof turnId === 'string' && turnId ? turnId : undefined;

  // 3. Agent 目录必须存在
  const groupPath = path.join(GROUPS_DIR, jid);
  if (!fs.existsSync(groupPath)) {
    return res.status(404).json({ error: 'Agent not found' });
  }

  try {
    // 4. 数据库的事交给 DB 层（没库 / 没表 → 它返回空结果，不是错误）
    const result = listTurns(jid, {
      since: sinceNum > 0 ? sinceNum : undefined,
      limit: limitNum,
      offset: sinceNum > 0 ? undefined : offsetNum,   // 增量模式忽略 offset
      turnId: turnIdStr,
    });

    // 5. 组装返回（total = 这个 agent 一共多少轮，和 session/messages 的约定一致）
    res.json({
      turns: result.turns,
      total: result.total,
      lastUpdated: result.lastUpdated,
      hasMore: result.hasMore,
    });
  } catch (err: any) {
    logger.error({ err, jid, since, limit, turnId }, 'Failed to get session trace');
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
}
