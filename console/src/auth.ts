/**
 * 个人版中台鉴权：唯一可登录的是拥有主 Agent 的 App 主账号。
 * 账号状态/管理员资格每次请求都回查 local-users.db，停用立即生效。
 */
import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';

import { config } from './config.js';
import { writeAudit } from './db.js';
import { getAppAccountDb } from './appAccountDb.js';

export const COOKIE_NAME = 'rclaw_console_token';
export type Role = 'owner';
export interface SessionUser { id: string; email: string; role: Role; name: string | null; }
declare global {
  namespace Express { interface Request { user?: SessionUser; } }
}

export function signSession(user: SessionUser): string {
  return jwt.sign({ email: user.email, role: user.role, name: user.name }, config.jwtSecret, { subject: user.id, expiresIn: `${config.sessionHours}h` });
}
export function setSessionCookie(res: Response, token: string): void {
  res.cookie(COOKIE_NAME, token, { httpOnly: true, sameSite: 'lax', secure: !!config.tls, maxAge: config.sessionHours * 60 * 60 * 1000, path: '/' });
}
export function clearSessionCookie(res: Response): void { res.clearCookie(COOKIE_NAME, { path: '/' }); }

function readToken(req: Request): string {
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) return header.slice(7).trim();
  const cookies = (req as Request & { cookies?: Record<string, string> }).cookies;
  return cookies?.[COOKIE_NAME] ?? '';
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const token = readToken(req);
  if (!token) { res.status(401).json({ error: '未登录' }); return; }
  try {
    const payload = jwt.verify(token, config.jwtSecret) as jwt.JwtPayload;
    const account = getAppAccountDb().prepare('SELECT status, password_changed_at FROM users WHERE id = ?')
      .get(String(payload.sub ?? '')) as { status?: string; password_changed_at?: number | null } | undefined;
    if (!account) { clearSessionCookie(res); res.status(401).json({ error: '账号不存在，请重新登录' }); return; }
    if (account.status === 'disabled') { res.status(403).json({ error: '该账号已被停用' }); return; }
    if (account.password_changed_at && Number(payload.iat ?? 0) < Number(account.password_changed_at)) {
      clearSessionCookie(res);
      res.status(401).json({ error: '密码已修改，请重新登录', code: 'AUTH_PASSWORD_CHANGED' });
      return;
    }
    req.user = { id: String(payload.sub ?? ''), email: String(payload.email ?? ''), role: 'owner', name: (payload.name as string | null) ?? null };
    next();
  } catch { res.status(401).json({ error: '登录已过期，请重新登录' }); }
}

/** 个人版只允许 owner（拥有主 Agent 的主账号）。 */
export function requireRole(...roles: Role[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) { res.status(401).json({ error: '未登录' }); return; }
    if (!roles.includes(req.user.role)) { res.status(403).json({ error: '没有权限执行该操作' }); return; }
    const row = getAppAccountDb().prepare('SELECT status, is_instance_admin FROM users WHERE id = ?')
      .get(req.user.id) as { status: string; is_instance_admin: number } | undefined;
    if (!row) { res.status(401).json({ error: '账号不存在，请重新登录' }); return; }
    if (row.status === 'disabled') { res.status(403).json({ error: '该账号已被停用' }); return; }
    if (!row.is_instance_admin) { res.status(403).json({ error: '只有拥有主 Agent 的主账号可以登录中台' }); return; }
    next();
  };
}

export function clientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd) return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress ?? '';
}

export interface LoginResult { ok: boolean; status: number; error?: string; user?: SessionUser; }

export function login(email: string, password: string, ip: string): LoginResult {
  const database = getAppAccountDb();
  const row = database.prepare('SELECT id, email, password_hash, name, status, is_instance_admin FROM users WHERE email = ?')
    .get(String(email || '').trim().toLowerCase()) as { id: string; email: string; password_hash: string; name: string | null; status: string; is_instance_admin: number } | undefined;
  const genericFail: LoginResult = { ok: false, status: 401, error: '邮箱或密码错误' };
  if (!row) { writeAudit({ action: 'auth.login.fail', detail: { email, reason: 'no_such_user' }, ip }); return genericFail; }
  if (!bcrypt.compareSync(String(password || ''), row.password_hash)) {
    writeAudit({ userId: row.id, action: 'auth.login.fail', detail: { email, reason: 'bad_password' }, ip });
    return genericFail;
  }
  if (row.status === 'disabled') { writeAudit({ userId: row.id, action: 'auth.login.fail', detail: { reason: 'account_disabled' }, ip }); return { ok: false, status: 403, error: '该账号已被停用，请联系管理员' }; }
  if (!row.is_instance_admin) return { ok: false, status: 403, error: '只有拥有主 Agent 的主账号可以登录中台' };
  database.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(Date.now(), row.id);
  writeAudit({ userId: row.id, action: 'auth.login.ok', ip });
  return { ok: true, status: 200, user: { id: row.id, email: row.email, role: 'owner', name: row.name } };
}

export interface ChangePasswordResult { ok: boolean; status: number; error?: string; }

export function changeOwnPassword(userId: string, oldPassword: string, newPassword: string): ChangePasswordResult {
  if (!oldPassword || !newPassword) return { ok: false, status: 400, error: '请填写当前密码和新密码' };
  if (newPassword.length < 8) return { ok: false, status: 400, error: '新密码至少 8 位' };
  if (newPassword === oldPassword) return { ok: false, status: 400, error: '新密码不能与当前密码相同' };
  const db = getAppAccountDb();
  const row = db.prepare('SELECT password_hash, status FROM users WHERE id = ?').get(userId) as { password_hash: string; status: string } | undefined;
  if (!row) return { ok: false, status: 401, error: '账号不存在，请重新登录' };
  if (!bcrypt.compareSync(oldPassword, row.password_hash)) return { ok: false, status: 400, error: '当前密码不正确' };
  const now = Math.floor(Date.now() / 1000);
  db.prepare('UPDATE users SET password_hash = ?, password_changed_at = ? WHERE id = ?').run(bcrypt.hashSync(newPassword, 10), now, userId);
  db.prepare('UPDATE refresh_tokens SET revoked = 1 WHERE user_id = ?').run(userId);
  return { ok: true, status: 200 };
}
