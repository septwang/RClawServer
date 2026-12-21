/**
 * ============================================================
 * mp-internal.ts - 主程序 ↔ 中台的内部接口
 * ============================================================
 *
 * 不是给 Agent、也不是给浏览器用的，只给同机的 RClaw 主程序调用。
 *
 * 为什么需要它：
 *   员工在客户端点"新建 Agent"时，这个 Agent 得能连上中台。
 *   但员工不该看到令牌、也不该手工配 —— 主程序知道"是谁在建"，
 *   所以由主程序带 userId 来换一个令牌，直接写进 Agent 的 .env。
 *
 * 鉴权：X-Internal-Key + MP_INTERNAL_KEY（共享密钥）。
 *   不配这个 env = 接口关闭，主程序那边失败就跳过（Agent 照建，只是没接中台）。
 * ============================================================
 */
import { Router } from 'express';

import { config } from '../config.js';
import { mpId } from '../mp-common.js';
import { getDb } from '../db.js';
import { getAccountDb, maxAgentsFor } from '../account-db.js';
import { generateToken, hashToken, globalAgentApiBase } from '../mp-agent.js';

const router = Router();

/** POST /api/internal/agent-issue */
router.post('/agent-issue', (req, res) => {
  const expected = config.mp.internalKey;
  if (!expected) {
    res.status(503).json({ ok: false, error: '内部接口未启用（未配置 MP_INTERNAL_KEY）' });
    return;
  }
  if (req.get('x-internal-key') !== expected) {
    res.status(401).json({ ok: false, error: '内部密钥不正确' });
    return;
  }

  const userId = String(req.body?.userId ?? '').trim();
  const folder = String(req.body?.folder ?? '').trim();
  const agentName = String(req.body?.agentName ?? '').trim() || folder;

  if (!userId || !folder) {
    res.status(400).json({ ok: false, error: 'userId 和 folder 必填' });
    return;
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(folder)) {
    res.status(400).json({ ok: false, error: 'folder 只能包含字母、数字、下划线、短横线' });
    return;
  }

  const user = getAccountDb()
    .prepare(`SELECT id, name, role, status FROM users WHERE id = ?`)
    .get(userId) as { id: string; name: string | null; role: string; status: string } | undefined;
  if (!user) {
    res.status(404).json({ ok: false, error: '账号不存在' });
    return;
  }
  if (user.status === 'disabled') {
    res.status(403).json({ ok: false, error: '账号已停用，不能再建 Agent' });
    return;
  }

  const db = getAccountDb();
  const existing = db
    .prepare(`SELECT id FROM mp_agent_token WHERE folder = ?`)
    .get(folder) as { id: string } | undefined;

  // 新建才检查上限；轮换已有的不占名额
  if (!existing) {
    const n = db
      .prepare(`SELECT COUNT(*) AS n FROM mp_agent_token WHERE user_id = ? AND status = 'active'`)
      .get(userId) as { n: number };
    const max = maxAgentsFor(userId);
    if (n.n >= max) {
      res.status(409).json({
        ok: false,
        error: `这个账号最多建 ${max} 个 Agent，已经到上限了`,
        code: 'AGENT_LIMIT',
        limit: max,
        current: n.n,
      });
      return;
    }
  }

  const plain = generateToken();
  const now = Date.now();

  if (existing) {
    // 轮换：换令牌，保留 folder
    db.prepare(
      `UPDATE mp_agent_token
          SET token_hash = ?, agent_name = ?, user_id = ?, status = 'active',
              rotated_at = ?, use_count = 0
        WHERE id = ?`,
    ).run(hashToken(plain), agentName, userId, now, existing.id);
  } else {
    db.prepare(
      `INSERT INTO mp_agent_token
         (id, folder, agent_name, token_hash, user_id, scope, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'write', 'active', ?)`,
    ).run(mpId('tok'), folder, agentName, hashToken(plain), userId, now);
  }

  res.json({
    ok: true,
    userId,
    folder,
    agentName,
    // ★ 必须用 globalAgentApiBase()，不能用 config.mp.agentApiBase ★
    //   前者优先级是「页面设置 > env > 默认」，后者只是启动时读的 env。
    //   用后者会导致：主管在页面上把地址改成新值、已有 agent 被批量重写（那条路走对了），
    //   但**新建的 agent 还是老地址** —— 因为 agent-issue 这里返回的是 env 里的旧值。
    apiBase: globalAgentApiBase(),
    token: plain,
    rotated: !!existing,
  });
});

export default router;
