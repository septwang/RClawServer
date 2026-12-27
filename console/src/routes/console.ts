/**
 * ============================================================
 * routes/console.ts - 个人版中台接口
 * ============================================================
 *
 * 挂载：/api/console   （需登录 + role = owner，见 index.ts）
 *
 * 职责：
 *   1. 汇总（API Key 掩码 / 阿里云链接）
 *   2. 更换百炼 API Key（**真实写入本实例的 .env**）
 *   3. 阿里云资金页链接（看余额 / 充值）
 *   4. 管理 App 账号
 *   5. 看审计日志
 *
 * 整个路由组只允许 owner（拥有主 Agent 的主账号）访问。
 *
 * ============================================================
 * 关于 API Key：只读 .env，数据库不存副本
 * ============================================================
 *   ModelIPCService 启动时读的是 <项目根>/.env，
 *   所以 API Key 的唯一真相就是那个文件：
 *     看 Key = 读 .env       换 Key = 改写 .env 里的一行
 *   数据库留副本只会带来"两边不一致"和"多一处泄露面"两个问题。
 *
 * ============================================================
 * 关于余额：只给链接，不碰账号凭据
 * ============================================================
 *   用 API 查余额必须托管**账号级 RAM AccessKey**，风险与收益不成比例；
 *   充值更是没有 API。所以两个动作都收敛为"跳转 + 用户自己登录"。
 */

import path from 'node:path';
import Database from 'better-sqlite3';
import jwt from 'jsonwebtoken';
import { Router } from 'express';

import { config } from '../config.js';
import { getDb, writeAudit } from '../db.js';
import { clientIp, requireRole } from '../auth.js';
import { getInstanceEnvValue, maskValue } from '../instanceEnv.js';
import { revokeMainSessions, stopMainAccountAgents } from '../instance.js';
import { updateApiKey } from '../apiKey.js';
import { getAppAccountDb } from '../appAccountDb.js';
import { createAppAccountInvite, listAppAccountInvites, revokeAppAccountInvite } from '../accountInvites.js';

const router = Router();

// 第二道保险（第一道在 index.ts 的挂载处）
router.use(requireRole('owner'));

// ============================================================
// 汇总
// ============================================================

/** GET /api/console/summary */
router.get('/summary', (req, res) => {
  const apiKey = getInstanceEnvValue('DASHSCOPE_API_KEY');

  res.json({
    apiKey: {
      /** 掩码后的 key，前端只显示这个 */
      masked: maskValue(apiKey),
      configured: !!apiKey,
      /** 唯一来源就是实例 .env */
      source: apiKey ? 'instance_env' : 'none',
    },
    paths: { instanceEnv: config.paths.instanceEnv },
  });
});

// ============================================================
// 1. 更换 API Key（写入实例 .env）
// ============================================================

/**
 * PUT /api/console/api-key
 * body: { apiKey }
 *
 * 只做一件事：把 DASHSCOPE_API_KEY 写进 <项目根>/.env。
 * 写 .env 由 instanceEnv.ts 负责：先备份、原子写、保留权限、行级替换。
 *
 * 逻辑与审计见 updateApiKey()。
 */
router.put('/api-key', (req, res) => {
  const result = updateApiKey({
    apiKey: req.body?.apiKey,
    actorId: req.user!.id,
    actorRole: req.user!.role,
    ip: clientIp(req),
  });

  if (!result.ok) {
    res.status(result.status).json({ error: result.error });
    return;
  }
  res.json(result);
});

// ============================================================
// 2. 阿里云资金页链接（看余额 / 充值）
// ============================================================

/**
 * GET /api/console/links
 *
 * 链接可在 console/.env 里更换（BALANCE_URL / RECHARGE_URL）。
 */
router.get('/links', (req, res) => {
  writeAudit({
    userId: req.user!.id,
    action: 'links.open',
    ip: clientIp(req),
  });

  res.json({
    balanceUrl: config.balanceUrl,
    rechargeUrl: config.rechargeUrl,
    note: '阿里云未开放余额查询与充值的第三方接口，需在阿里云页面登录后自行操作。',
  });
});

// ============================================================
// 3. 账号管理（个人版：App 账号，存在 local-users.db）
// ============================================================

interface AppAccountRow {
  id: string;
  email: string;
  name: string | null;
  status: string;
  is_instance_admin: number;
  created_at: number | null;
  last_login_at: number | null;
}

function findAppAccount(id: string): AppAccountRow | null {
  return (getAppAccountDb()
    .prepare(`SELECT id, email, name, status, is_instance_admin, created_at, last_login_at
              FROM users WHERE id = ?`)
    .get(id) as AppAccountRow | undefined) ?? null;
}

/** GET /api/console/accounts — 列出本人所在实例的 App 账号 */
router.get('/accounts', (_req, res) => {
  const rows = getAppAccountDb()
    .prepare(`SELECT id, email, name, status, is_instance_admin, created_at, last_login_at
              FROM users ORDER BY is_instance_admin DESC, created_at DESC`)
    .all() as AppAccountRow[];
  res.json({ accounts: rows.map((r) => ({ ...r, must_change_password: 0 })) });
});

/** POST /api/console/invites — 生成一次性 App 注册邀请码（只在此响应里返回明文一次） */
router.post('/invites', (req, res) => {
  const inv = createAppAccountInvite(getAppAccountDb(), req.user!.id, typeof req.body?.note === 'string' ? req.body.note.slice(0, 100) : undefined);
  writeAudit({ userId: req.user!.id, action: 'account.invite.create', detail: { id: inv.id, expiresAt: inv.expiresAt }, ip: clientIp(req) });
  res.status(201).json({ ok: true, invite: { ...inv, status: 'pending' } });
});

/** GET /api/console/invites — 邀请码状态列表（不返回 hash / 明文） */
router.get('/invites', (_req, res) => {
  res.json({ invites: listAppAccountInvites(getAppAccountDb(), 100) });
});

/** POST /api/console/invites/:id/revoke */
router.post('/invites/:id/revoke', (req, res) => {
  const ok = revokeAppAccountInvite(getAppAccountDb(), req.params.id, req.user!.id);
  if (!ok) { res.status(404).json({ error: '邀请码不存在或已不再有效' }); return; }
  writeAudit({ userId: req.user!.id, action: 'account.invite.revoke', detail: { id: req.params.id }, ip: clientIp(req) });
  res.json({ ok: true });
});

/** PATCH /api/console/accounts/:id — 改姓名 / 停用或恢复账号 */
router.patch('/accounts/:id', async (req, res) => {
  const account = findAppAccount(req.params.id);
  if (!account) { res.status(404).json({ error: '账号不存在' }); return; }
  if (account.is_instance_admin) { res.status(403).json({ error: '主账号不能被停用或修改' }); return; }
  const { name, status } = req.body ?? {};
  if (status !== undefined && !['active', 'disabled'].includes(String(status))) {
    res.status(400).json({ error: 'status 只能是 active 或 disabled' }); return;
  }
  const fields: string[] = []; const values: unknown[] = [];
  if (name !== undefined) {
    const n = typeof name === 'string' ? name.trim() : '';
    if (!n) { res.status(400).json({ error: '请填写姓名' }); return; }
    if (n.length > 50) { res.status(400).json({ error: '姓名不能超过 50 个字符' }); return; }
    fields.push('name = ?'); values.push(n);
  }
  if (status !== undefined) {
    fields.push('status = ?'); values.push(String(status));
    if (status === 'disabled') {
      getAppAccountDb().prepare('UPDATE refresh_tokens SET revoked = 1 WHERE user_id = ?').run(account.id);
    }
  }
  if (!fields.length) { res.status(400).json({ error: '没有需要更新的字段' }); return; }
  values.push(account.id);
  getAppAccountDb().prepare(`UPDATE users SET ${fields.join(', ')} WHERE id = ?`).run(...(values as never[]));
  writeAudit({ userId: req.user!.id, action: 'account.update', detail: { id: account.id, changed: fields.map((f) => f.split(' ')[0]) }, ip: clientIp(req) });
  if (status === 'disabled') {
    const revoked = await revokeMainSessions(account.id);
    if (!revoked) console.error('[account.update] main session revoke failed:', account.id);
    const stopped = await stopMainAccountAgents(account.id);
    if (!stopped) {
      res.status(502).json({ error: 'ACCOUNT_AGENT_STOP_FAILED', message: '账号已停用，但停止名下 Agent 失败，请重试' });
      return;
    }
  }
  res.json({ ok: true });
});

/** DELETE /api/console/accounts/:id — 无项目阻塞时，归档名下已注册 Agent 后删除账号 */
router.delete('/accounts/:id', async (req, res) => {
  const account = findAppAccount(req.params.id);
  if (!account) { res.status(404).json({ error: '账号不存在' }); return; }
  if (account.is_instance_admin) { res.status(403).json({ error: '主账号不能被删除' }); return; }
  const db = getAppAccountDb();
  let activeAgents: string[] = [];
  try {
    const wiz = db.prepare('SELECT wizard_data FROM users WHERE id = ?').get(account.id) as { wizard_data: string | null } | undefined;
    const parsed = wiz?.wizard_data ? JSON.parse(wiz.wizard_data) : null;
    const ownedByWizard = Object.keys(parsed?.agents || {});
    const messagesDbPath = path.join(config.paths.projectRoot, 'store', 'messages.db');
    const mdb = new Database(messagesDbPath, { readonly: true });
    try {
      const registered = new Set((mdb.prepare('SELECT jid FROM registered_groups').all() as Array<{ jid: string }>).map((r) => r.jid));
      activeAgents = ownedByWizard.filter((jid) => registered.has(jid));
      for (const jid of activeAgents) {
        const mainRow = mdb.prepare('SELECT is_main FROM registered_groups WHERE jid = ?').get(jid) as { is_main?: number } | undefined;
        if (Number(mainRow?.is_main) === 1) {
          res.status(409).json({ error: 'MAIN_AGENT_CANNOT_DELETE', message: '主 Agent 不能归档，主账号也不能删除' });
          return;
        }
        const rows = mdb.prepare(`
          SELECT p.id, p.name, p.status,
                 CASE WHEN p.owner_agent_id = ? THEN 'owner' ELSE m.role END AS role
          FROM projects p
          LEFT JOIN project_members m ON m.project_id = p.id AND m.agent_id = ?
          WHERE p.owner_agent_id = ? OR m.agent_id = ?
        `).all(jid, jid, jid, jid) as Array<{ id: string; name: string; status: string; role: string | null }>;
        const blocking = rows.filter((r) => r.role && r.role !== 'viewer');
        if (blocking.length > 0) {
          res.status(409).json({
            error: 'ACCOUNT_HAS_PROJECT_AGENTS',
            message: '该账号名下的 Agent 仍与项目有关（owner/manager/editor），不能删除账号；请先退出或转交项目',
            agents: activeAgents,
            projects: blocking,
          });
          return;
        }
      }
    } finally { mdb.close(); }
  } catch (err) {
    console.error('[account.delete] 检查 Agent/项目失败:', err);
    res.status(503).json({ error: '无法确认 Agent 的项目关系，请稍后重试' });
    return;
  }

  // 先断登录，再让名下所有 Agent 走停止按钮并等这一轮真正结束；
  // 没停干净就绝不能继续删除（更不能在它们等工具回复时 stopContainer）。
  const preRevoked = await revokeMainSessions(account.id);
  if (!preRevoked) console.error('[account.delete] main session revoke failed:', account.id);
  const allStopped = await stopMainAccountAgents(account.id);
  if (!allStopped) {
    res.status(502).json({ error: 'ACCOUNT_AGENT_STOP_FAILED', message: '停止名下 Agent 失败，未执行删除' });
    return;
  }

  if (activeAgents.length > 0) {
    const mainSecret = getInstanceEnvValue('JWT_SECRET');
    if (!mainSecret) {
      res.status(503).json({ error: '无法归档 Agent：实例 .env 缺少 JWT_SECRET' });
      return;
    }
    const port = getInstanceEnvValue('HTTP_INTERNAL_PORT') || '3001';
    const mainToken = jwt.sign({ id: account.id, email: account.email, role: 'user' }, mainSecret, { expiresIn: '2m' });
    const archivedAgents: string[] = [];
    for (const jid of activeAgents) {
      let r: Response;
      try {
        r = await fetch(`http://127.0.0.1:${port}/api/agents/delete`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${mainToken}` },
          body: JSON.stringify({ jid }),
        });
      } catch (err) {
        res.status(502).json({ error: 'ACCOUNT_AGENT_ARCHIVE_FAILED', message: `Agent「${jid}」归档失败：无法连接主程序`, archivedAgents });
        return;
      }
      let body: any = null;
      try { body = await r.json(); } catch { /* non-json */ }
      if (!r.ok) {
        res.status(502).json({ error: 'ACCOUNT_AGENT_ARCHIVE_FAILED', message: `Agent「${jid}」归档失败：${body?.message || body?.error || ('HTTP ' + r.status)}`, archivedAgents });
        return;
      }
      archivedAgents.push(jid);
    }
  }

  db.transaction(() => {
    db.prepare('DELETE FROM refresh_tokens WHERE user_id = ?').run(account.id);
    db.prepare('DELETE FROM users WHERE id = ?').run(account.id);
  })();
  writeAudit({ userId: req.user!.id, action: 'account.delete', detail: { id: account.id, email: account.email, archivedAgents: activeAgents }, ip: clientIp(req) });
  const revoked = await revokeMainSessions(account.id);
  if (!revoked) console.error('[account.delete] main session revoke failed:', account.id);
  res.json({ ok: true, archivedAgents: activeAgents });
});

// ============================================================
// 4. 审计日志
// ============================================================

/** GET /api/console/audit-logs?limit= */
router.get('/audit-logs', (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 100, 500);
  const rows = getDb().prepare('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT ?').all(limit) as Array<Record<string, any>>;
  const ids = Array.from(new Set(rows.map((r) => r.user_id).filter(Boolean))) as string[];
  const emails = new Map<string, string>();
  if (ids.length) {
    const placeholders = ids.map(() => '?').join(',');
    const users = getAppAccountDb().prepare(`SELECT id, email FROM users WHERE id IN (${placeholders})`).all(...ids) as Array<{ id: string; email: string }>;
    for (const u of users) emails.set(u.id, u.email);
  }
  res.json({ logs: rows.map((r) => ({ ...r, user_email: emails.get(String(r.user_id ?? '')) ?? null })) });
});

export default router;
