/**
 * ============================================================
 * list.ts - 获取 Agent 列表
 * ============================================================
 * 
 * 路由：GET /api/agents/list
 * 
 * 响应：
 *   {
 *     "agents": [
 *       { "id": "001", "name": "助手1", "isMain": true, "initStep": 8,
 *         "skin": [{ "theme": "default", "id": "girl" }] },
 *       ...
 *     ]
 *   }
 * 
 * 说明：
 *   - 返回当前用户的所有 Agent
 *   - isMain 从 registered_groups 表获取（权威来源）
 *   - name 和 initStep 从 wizard_data 获取
 *   - skin（头像）也从 wizard_data 获取，格式 [{ theme, id }, …]；没设置就是 null
 *     ★ 为什么是数组 ★：id 只在自己那个主题里才有意义，所以每个主题各记一份；
 *       客户端只认【当前主题那一项】，没有就提示用户去换头像。
 * ============================================================
 */

import path from 'path';
import Database from 'better-sqlite3';
import { logger } from '../../../../logger.js';
import { getUserWizardData, sanitizeSkin } from '../shared/utils.js';
import { getUserIdFromRequest } from '../shared/init.js';

import { resolveAgentName } from '../../../../agent-name.js';
const STORE_DIR = process.env.STORE_DIR || path.join(process.cwd(), 'store');
const DB_PATH = path.join(STORE_DIR, 'messages.db');
const USER_DB_PATH = path.join(STORE_DIR, 'local-users.db');

export function listAgents(req: any, res: any) {
  const userId = getUserIdFromRequest(req);
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  
  try {
    // ============================================================
    // 1. 从 local-users.db 获取该用户的 Agent 列表
    //    wizardData.agents 包含 name、initStep、config 等
    //    但不一定有 isMain（老数据可能缺失）
    // ============================================================
    const wizardData = getUserWizardData(userId);
    const wizardAgents = wizardData.agents || {};

    // 当前账号的姓名 / 邮箱 —— 列表里每个 Agent 都要带上归属账号
    let ownerName = '';
    let ownerEmail = '';
    try {
      const userDb = new Database(USER_DB_PATH);
      const row = userDb.prepare('SELECT email, name FROM users WHERE id = ?').get(userId) as
        | { email: string | null; name: string | null }
        | undefined;
      userDb.close();
      ownerEmail = row?.email || '';
      ownerName = row?.name || '';
    } catch (err) {
      logger.warn({ err, userId }, 'Failed to read account name for agent list');
    }

    // ============================================================
    // 2. 从 messages.db 的 registered_groups 表获取 isMain
    //    registered_groups 是 isMain 的权威来源
    // ============================================================
    const db = new Database(DB_PATH);
    const registeredMap: Record<string, boolean> = {};
    try {
      const rows = db.prepare('SELECT jid, is_main FROM registered_groups').all() as Array<{ jid: string; is_main: number }>;
      for (const row of rows) {
        registeredMap[row.jid] = row.is_main === 1;
      }
    } finally {
      db.close();
    }

    // ============================================================
    // 3. 合并数据
    //    - name、initStep → wizardData（用户配置）
    //    - isMain → registered_groups（系统权威）
    // ============================================================
    const agents = Object.entries(wizardAgents).map(([jid, data]: [string, any]) => ({
      id: jid,
      name: data.name || resolveAgentName(jid),
      isMain: registeredMap[jid] || false,
      initStep: data.initStep || 0,
      // ★ 头像（皮肤）：数组 [{ theme, id }, …]，每个主题一份；没设置 → null ★
      skin: sanitizeSkin(data.skin),
      // 归属账号：Agent / UI 知道这些 Agent 属于谁
      owner: {
        accountId: userId,
        accountName: ownerName || ownerEmail,
        accountEmail: ownerEmail,
      },
    }));
    
    res.json({ agents });
  } catch (err: any) {
    logger.error({ err }, 'Failed to list agents');
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
}
