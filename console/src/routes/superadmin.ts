/**
 * ============================================================
 * routes/superadmin.ts - 超级管理员接口
 * ============================================================
 *
 * 挂载：/api/admin   （需登录 + role = super_admin，见 index.ts）
 *
 * 职责（一个实例一个公司，所以没有"公司列表"这种东西）：
 *   - 改公司名称 / 备注
 *   - **配置 / 更换百炼 API Key**（首次部署时公司管理员还不存在，必须超管能配）
 *   - 分配 / 重置公司管理员（一个公司只有一个）
 *   - 查审计日志
 *
 * 权限边界写在 index.ts 的挂载处，不在 handler 里自觉判断。
 */

import { Router } from 'express';

import { config } from '../config.js';
import { getAccountDb, getSetting, setSetting, maxAgentsFor } from '../account-db.js';
import { allGrantableKeys, serializeActions } from '../mp-api-catalog.js';
import { getDb, writeAudit } from '../db.js';
import { clientIp, createUser, hashPassword, requireRole } from '../auth.js';
import { generatePassword } from '../crypto.js';
import { getInstanceEnvValue, maskValue } from '../instanceEnv.js';
import { getCompany, updateCompany } from '../company.js';
import { updateApiKey } from '../apiKey.js';

const router = Router();

// 第二道保险（第一道在 index.ts 的挂载处）
router.use(requireRole('super_admin'));

interface AdminRow {
  id: string;
  email: string;
  name: string | null;
  status: string;
  last_login_at: number | null;
}

function getCompanyAdmin(): AdminRow | null {
  return (
    (getAccountDb()
      .prepare(
        `SELECT id, email, name, status, last_login_at FROM users
         WHERE role = 'company_admin' ORDER BY created_at LIMIT 1`,
      )
      .get() as AdminRow | undefined) ?? null
  );
}

/** 统计一下这个公司里有多少员工，方便超管一眼看到规模 */
function countEmployees(): number {
  const row = getAccountDb()
    .prepare(`SELECT COUNT(*) AS n FROM users WHERE role = 'employee'`)
    .get() as { n: number };
  return row.n;
}

/**
 * GET /api/admin/company
 *
 * API Key 只给掩码，且直接读实例 .env（那是唯一真相，库里不留副本）。
 */
router.get('/company', (_req, res) => {
  const company = getCompany();
  const admin = getCompanyAdmin();
  const apiKey = getInstanceEnvValue('DASHSCOPE_API_KEY');

  res.json({
    company: {
      name: company?.name ?? '',
      remark: company?.remark ?? null,
      createdAt: company?.created_at ?? null,
      updatedAt: company?.updated_at ?? null,
    },
    admin: admin
      ? {
          id: admin.id,
          email: admin.email,
          name: admin.name || '',
          status: admin.status,
          lastLoginAt: admin.last_login_at,
        }
      : null,
    employeeCount: countEmployees(),
    apiKey: { masked: maskValue(apiKey), configured: !!apiKey },
    paths: { instanceEnv: config.paths.instanceEnv },
  });
});

/** PATCH /api/admin/company  body: { name?, remark? } */
router.patch('/company', (req, res) => {
  const { name, remark } = req.body ?? {};
  const changed: string[] = [];

  if (name !== undefined) {
    const v = String(name).trim();
    if (!v) {
      res.status(400).json({ error: '公司名称不能为空' });
      return;
    }
    updateCompany({ name: v });
    changed.push('name');
  }
  if (remark !== undefined) {
    updateCompany({ remark: remark === null ? null : String(remark) });
    changed.push('remark');
  }

  if (changed.length === 0) {
    res.status(400).json({ error: '没有需要更新的字段' });
    return;
  }

  writeAudit({
    userId: req.user!.id,
    action: 'company.update',
    detail: { changed },
    ip: clientIp(req),
  });

  res.json({ ok: true });
});

/**
 * PUT /api/admin/company/api-key
 * body: { apiKey }
 *
 * 与 /api/company/api-key 是同一个动作（共用 updateApiKey），
 * 区别只是入口与所需角色。首次部署时用这个。
 */
router.put('/company/api-key', (req, res) => {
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

/**
 * POST /api/admin/company/admin
 * body: { email, name, password? }
 *
 * 一个公司只有一个管理员：
 *   - 已存在 → 覆盖邮箱与密码（相当于"重置"）
 *   - 不存在 → 新建
 * password 留空则自动生成，并在响应里返回**一次**。
 */
router.post('/company/admin', (req, res) => {
  const email = String(req.body?.email ?? '').trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    res.status(400).json({ error: '请填写合法的邮箱地址' });
    return;
  }

  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!name) {
    res.status(400).json({ error: '请填写管理员姓名' });
    return;
  }
  if (name.length > 50) {
    res.status(400).json({ error: '姓名不能超过 50 个字符' });
    return;
  }

  const generated = !req.body?.password;
  const password = generated ? generatePassword() : String(req.body.password);
  if (password.length < 8) {
    res.status(400).json({ error: '密码至少 8 位' });
    return;
  }

  const existing = getCompanyAdmin();

  const clash = getAccountDb()
    .prepare(`SELECT id FROM users WHERE email = ?`)
    .get(email) as { id: string } | undefined;
  if (clash && clash.id !== existing?.id) {
    res.status(409).json({ error: '该邮箱已被占用' });
    return;
  }

  let adminId: string;
  if (existing) {
    adminId = existing.id;
    // 重置：要改初始密码、退回未激活、权限补回全量
    //   （原来这里的 SQL 有 4 个占位符但只传 3 个参数，一调就 500）
    getAccountDb()
      .prepare(
        `UPDATE users SET email = ?, name = ?, password_hash = ?, status = 'active',
                          must_change_password = 1,
                          activated_at = NULL,
                          actions = ?
         WHERE id = ?`,
      )
      .run(email, name, hashPassword(password), serializeActions(allGrantableKeys()), adminId);
  } else {
    adminId = createUser({
      email,
      password,
      role: 'company_admin',
      name,
      // 公司管理员是公司里最高的业务角色：默认**全权限**
      actions: allGrantableKeys(),
      // 随机密码 → 首次登录强制修改
      mustChangePassword: true,
    });
  }

  writeAudit({
    userId: req.user!.id,
    action: existing ? 'company.admin.reset' : 'company.admin.create',
    detail: { email, name, passwordGenerated: generated },
    ip: clientIp(req),
  });

  res.json({
    ok: true,
    admin: { id: adminId, email, name },
    generatedPassword: generated ? password : undefined,
  });
});

/**
 * PATCH /api/admin/company/admin
 * body: { name }
 * 只修改管理员姓名，不改邮箱/密码，不要求重新激活。
 */
router.patch('/company/admin', (req, res) => {
  const admin = getCompanyAdmin();
  if (!admin) {
    res.status(404).json({ error: '还没有公司管理员' });
    return;
  }
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!name) {
    res.status(400).json({ error: '请填写管理员姓名' });
    return;
  }
  if (name.length > 50) {
    res.status(400).json({ error: '姓名不能超过 50 个字符' });
    return;
  }
  getAccountDb().prepare('UPDATE users SET name = ? WHERE id = ?').run(name, admin.id);
  writeAudit({
    userId: req.user!.id,
    action: 'company.admin.rename',
    detail: { email: admin.email, name },
    ip: clientIp(req),
  });
  res.json({ ok: true, admin: { id: admin.id, email: admin.email, name } });
});

/** DELETE /api/admin/company/admin */
router.delete('/company/admin', (req, res) => {
  const admin = getCompanyAdmin();
  if (!admin) {
    res.status(404).json({ error: '还没有公司管理员' });
    return;
  }

  getAccountDb().prepare(`DELETE FROM users WHERE id = ?`).run(admin.id);
  writeAudit({
    userId: req.user!.id,
    action: 'company.admin.delete',
    detail: { email: admin.email },
    ip: clientIp(req),
  });
  res.json({ ok: true });
});

/** GET /api/admin/audit-logs?limit= */
router.get('/audit-logs', (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 100, 500);
  // ⚠️ users 在账号库、audit_logs 在业务库，**不能跨库 JOIN** —— 分两步查再合并
  const rows = getAccountDb()
    .prepare(`SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT ?`)
    .all(limit) as any[];

  const userIds = [...new Set(rows.map((r) => r.user_id).filter(Boolean))] as string[];
  const emailById = new Map<string, string>();
  if (userIds.length) {
    const ph = userIds.map(() => '?').join(',');
    const users = getAccountDb()
      .prepare(`SELECT id, email FROM users WHERE id IN (${ph})`)
      .all(...userIds) as { id: string; email: string }[];
    for (const u of users) emailById.set(u.id, u.email);
  }
  res.json({
    logs: rows.map((r) => ({ ...r, user_email: emailById.get(r.user_id) ?? null })),
  });
});

// ============================================================
// Agent 数量上限（超管）
// ============================================================

/** GET /api/admin/agent-limit */
router.get('/agent-limit', (_req, res) => {
  const global = Number(getSetting('agent.max_agents') ?? 5);
  const rows = getAccountDb()
    .prepare(`SELECT id, email, name FROM users WHERE role = 'employee' ORDER BY created_at`)
    .all() as { id: string; email: string; name: string | null }[];

  res.json({
    global: Number.isFinite(global) ? global : 5,
    employees: rows.map((u) => ({
      userId: u.id,
      email: u.email,
      name: u.name,
      /** 单独设过就用单独的，否则跟全局 */
      limit: maxAgentsFor(u.id),
      overridden: getSetting(`agent.max_agents.user:${u.id}`) !== null,
    })),
  });
});

/** PUT /api/admin/agent-limit  body: { global?, userId?, limit? } */
router.put('/agent-limit', (req, res) => {
  const body = req.body ?? {};
  const actor = req.user!.id;

  if (body.global !== undefined) {
    const n = Number(body.global);
    if (!Number.isInteger(n) || n < 0 || n > 100) {
      res.status(400).json({ error: '全局上限必须是 0-100 的整数' });
      return;
    }
    setSetting('agent.max_agents', String(n), actor);
    writeAudit({
      userId: actor,
      action: 'agent.limit.global',
      detail: { limit: n },
      ip: clientIp(req),
    });
    res.json({ ok: true, global: n });
    return;
  }

  if (body.userId !== undefined) {
    const userId = String(body.userId);
    const user = getAccountDb()
      .prepare(`SELECT id, role FROM users WHERE id = ?`)
      .get(userId) as { id: string; role: string } | undefined;
    if (!user) {
      res.status(404).json({ error: '账号不存在' });
      return;
    }
    // limit = null → 取消单独设置，回到全局
    if (body.limit === null) {
      getAccountDb().prepare(`DELETE FROM settings WHERE key = ?`).run(`agent.max_agents.user:${userId}`);
      res.json({ ok: true, userId, limit: maxAgentsFor(userId), overridden: false });
      return;
    }
    const n = Number(body.limit);
    if (!Number.isInteger(n) || n < 0 || n > 100) {
      res.status(400).json({ error: '上限必须是 0-100 的整数' });
      return;
    }
    setSetting(`agent.max_agents.user:${userId}`, String(n), actor);
    writeAudit({
      userId: actor,
      action: 'agent.limit.user',
      detail: { targetUserId: userId, limit: n },
      ip: clientIp(req),
    });
    res.json({ ok: true, userId, limit: n, overridden: true });
    return;
  }

  res.status(400).json({ error: '要么给 global，要么给 userId + limit' });
});

export default router;
