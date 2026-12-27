/**
 * ============================================================
 * routes/auth.ts - 登录 / 登出 / 当前用户
 * ============================================================
 *
 * 挂载：/api/auth   （登录、登出公开；/me 需登录）
 *
 * 只有拥有主 Agent 的主账号可以登录中台。
 */

import { Router } from 'express';

import {
  changeOwnPassword,
  clearSessionCookie,
  clientIp,
  login,
  requireAuth,
  requireRole,
  setSessionCookie,
  signSession,
} from '../auth.js';
import { writeAudit } from '../db.js';
import { getAppAccountDb } from '../appAccountDb.js';
import { revokeMainSessions } from '../instance.js';

const router = Router();

/**
 * POST /api/auth/login
 * body: { email, password }
 */
router.post('/login', (req, res) => {
  const { email, password } = req.body ?? {};
  if (!email || !password) {
    res.status(400).json({ error: '请填写邮箱和密码' });
    return;
  }

  const result = login(String(email), String(password), clientIp(req));
  if (!result.ok || !result.user) {
    res.status(result.status).json({ error: result.error });
    return;
  }

  setSessionCookie(res, signSession(result.user));

  res.json({ user: result.user });
});

/** POST /api/auth/logout */
router.post('/logout', (req, res) => {
  if (req.user) {
    writeAudit({ userId: req.user.id, action: 'auth.logout', ip: clientIp(req) });
  }
  clearSessionCookie(res);
  res.json({ ok: true });
});

/**
 * GET /api/auth/me
 *
 * 前端每次进页面都用它判断「我是谁、该看哪个界面」。
 * 这里回库复核一次 name / status / last_login_at，保证停用或改名立即反映。
 */
router.get('/me', requireAuth, (req, res) => {
  const user = req.user!;

  const row = getAppAccountDb()
    .prepare(
      `SELECT name, status, last_login_at, is_instance_admin
       FROM users WHERE id = ?`,
    )
    .get(user.id) as
    | {
        name: string | null;
        status: string;
        last_login_at: number | null;
        is_instance_admin: number;
      }
    | undefined;

  if (!row) {
    res.status(401).json({ error: '账号不存在，请重新登录' });
    return;
  }
  if (row.status === 'disabled') {
    res.status(403).json({ error: '该账号已被停用' });
    return;
  }
  if (!row.is_instance_admin) {
    res.status(403).json({ error: '只有拥有主 Agent 的主账号可以登录中台' });
    return;
  }

  res.json({
    user: {
      ...user,
      name: row.name,
      status: row.status,
      lastLoginAt: row.last_login_at ?? null,
      mustChangePassword: false,
    },
  });
});

/**
 * POST /api/auth/name
 * body: { name: string }
 * 任意已登录账号可修改自己的显示姓名（登录仍用邮箱）。
 */
router.post('/name', requireAuth, requireRole('owner'), (req, res) => {
  const user = req.user!;
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  if (!name) {
    res.status(400).json({ error: '请填写姓名' });
    return;
  }
  if (name.length > 50) {
    res.status(400).json({ error: '姓名不能超过 50 个字符' });
    return;
  }
  const result = getAppAccountDb().prepare('UPDATE users SET name = ? WHERE id = ?').run(name, user.id);
  if (!result.changes) {
    res.status(404).json({ error: '账号不存在' });
    return;
  }
  writeAudit({
    userId: user.id,
    action: 'profile.name',
    detail: { name },
    ip: clientIp(req),
  });
  res.json({ ok: true, name });
});

/**
 * POST /api/auth/change-password
 * body: { oldPassword, newPassword }
 *
 * 三种角色都能调，但**超级管理员会被拒**（密码由环境变量管理）。
 * 改成功后清掉 must_change_password，前端弹窗随之关闭。
 */
router.post('/change-password', requireAuth, requireRole('owner'), async (req, res) => {
  const user = req.user!;

  const result = changeOwnPassword(
    user.id,
    String(req.body?.oldPassword ?? ''),
    String(req.body?.newPassword ?? ''),
  );

  if (!result.ok) {
    writeAudit({
      userId: user.id,
      action: 'auth.password.change.fail',
      detail: { reason: result.error },
      ip: clientIp(req),
    });
    res.status(result.status).json({ error: result.error });
    return;
  }

  writeAudit({
    userId: user.id,
    action: 'auth.password.change',
    ip: clientIp(req),
  });

  const revoked = await revokeMainSessions(user.id);
  if (!revoked) console.error('[auth.password.change] main session revoke failed:', user.id);

  clearSessionCookie(res);
  res.json({ ok: true, message: '密码已修改，请重新登录' });
});

export default router;
