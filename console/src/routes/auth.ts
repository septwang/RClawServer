/**
 * ============================================================
 * routes/auth.ts - 登录 / 登出 / 当前用户
 * ============================================================
 *
 * 挂载：/api/auth   （登录、登出公开；/me 需登录）
 *
 * 三种角色都用这一套登录，前端拿到 role 后各自跳到自己的页面。
 */

import { Router } from 'express';

import {
  changeOwnPassword,
  clearSessionCookie,
  clientIp,
  login,
  requireAuth,
  setSessionCookie,
  signSession,
} from '../auth.js';
import { getDb, writeAudit } from '../db.js';
import { getAccountDb } from '../account-db.js';
import { getCompany } from '../company.js';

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

  const company = getCompany();
  res.json({
    // mustChangePassword=true 时，前端会弹一个不可关闭的弹窗强制改密码
    mustChangePassword: !!result.mustChangePassword,
    user: {
      ...result.user,
      companyName: company?.name ?? null,
    },
  });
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

  // ⚠️ 账号在**账号库**（与主程序共用），不在业务库
  const row = getAccountDb()
    .prepare(
      `SELECT name, status, last_login_at, must_change_password
       FROM users WHERE id = ?`,
    )
    .get(user.id) as
    | {
        name: string | null;
        status: string;
        last_login_at: number | null;
        must_change_password: number;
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

  const company = getCompany();
  res.json({
    user: {
      ...user,
      name: row.name,
      status: row.status,
      lastLoginAt: row.last_login_at ?? null,
      companyName: company?.name ?? null,
      // 超管永不强制改密（密码来自环境变量）
      mustChangePassword:
        user.role !== 'super_admin' && !!row.must_change_password,
    },
  });
});

/**
 * POST /api/auth/name
 * body: { name: string }
 * 任意已登录账号可修改自己的显示姓名（登录仍用邮箱）。
 */
router.post('/name', requireAuth, (req, res) => {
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
  const result = getAccountDb().prepare('UPDATE users SET name = ? WHERE id = ?').run(name, user.id);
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
router.post('/change-password', requireAuth, (req, res) => {
  const user = req.user!;

  const result = changeOwnPassword(
    user.id,
    user.role,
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

  res.json({ ok: true, message: '密码已修改' });
});

export default router;
