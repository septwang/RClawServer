/**
 * ============================================================
 * auth.ts - 登录态与角色鉴权
 * ============================================================
 *
 * ============================================================
 * 三层角色与权限边界（这是本服务最关键的约束）
 * ============================================================
 *
 *   super_admin   平台方。env 种子创建。
 *                 能做：改公司名称、分配/重置公司管理员、看审计日志
 *                 不能做：更换 API Key（那是公司管理员的事）
 *
 *   company_admin 公司管理员。由超管分配（一个公司只有一个）。
 *                 能做：更换 API Key、管理本公司员工、看阿里云链接
 *                 不能做：碰超管接口
 *
 *   employee      员工。由公司管理员创建。
 *                 能做：**只看自己的账号信息**、改自己的密码
 *                 不能做：更换 API Key、管理员工、看阿里云链接、看审计日志
 *
 * ============================================================
 * 密码策略
 * ============================================================
 *   super_admin   密码由**部署时的环境变量**决定，页面上不可修改
 *                 （也就不存在"强制改密"这件事）
 *   company_admin / employee
 *                 可以自助改密码。若初始密码是**系统自动生成的随机密码**，
 *                 则该账号被标记 must_change_password=1，
 *                 登录后必须改完密码才能访问任何业务接口
 *                 （前端弹不可关闭的弹窗，后端 requireRole 也会拦截 ——
 *                  只靠前端弹窗是能被绕过的）。
 *
 * 权限靠「挂载处的 requireRole」强制，而不是靠 handler 内部自觉判断 ——
 * 因为漏判一个 handler 就是一个越权漏洞。
 * 见 index.ts 的三行挂载。
 *
 * ============================================================
 * 令牌
 * ============================================================
 *   httpOnly Cookie（浏览器）+ Authorization: Bearer（脚本/curl）
 *   httpOnly 让前端 JS 读不到 token，降低 XSS 窃取风险。
 */

import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';

import { config } from './config.js';
import { getDb, newId, writeAudit } from './db.js';
import { getAccountDb } from './account-db.js';
import { serializeActions } from './mp-api-catalog.js';

export const COOKIE_NAME = 'rclaw_console_token';

export type Role = 'super_admin' | 'company_admin' | 'employee';

export interface SessionUser {
  id: string;
  email: string;
  role: Role;
  name: string | null;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: SessionUser;
    }
  }
}

// ============================================================
// 令牌
// ============================================================

export function signSession(user: SessionUser): string {
  return jwt.sign(
    { email: user.email, role: user.role, name: user.name },
    config.jwtSecret,
    { subject: user.id, expiresIn: `${config.sessionHours}h` },
  );
}

export function setSessionCookie(res: Response, token: string): void {
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: 'lax',
    // 生产环境走 HTTPS；本地 HTTP 调试时若开 secure 浏览器不会回传 Cookie
    secure: !!config.tls,
    maxAge: config.sessionHours * 60 * 60 * 1000,
    path: '/',
  });
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(COOKIE_NAME, { path: '/' });
}

function readToken(req: Request): string {
  // Cookie 优先（浏览器场景）
  const cookies = (req as Request & { cookies?: Record<string, string> }).cookies;
  const fromCookie = cookies?.[COOKIE_NAME];
  if (fromCookie) return fromCookie;

  // 回退到 Bearer：运维脚本/agent 通道用 Bearer 捎带中台登录态。
  // 注意这里**不做形态判断** —— 传进来一个 mp_ 开头的 agent 令牌
  // 会在 jwt.verify 处失败，得到 401，这正是期望行为。
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) return header.slice(7).trim();

  return '';
}

// ============================================================
// 中间件
// ============================================================

/**
 * 校验登录态并**填充 req.user**；失败调用 fail() 并返回 null
 *
 * 抽出来是为了让 requireAuth（Cookie）和 requireConsoleSession（Bearer）
 * 共用同一套 JWT 解析，避免两处各写一遍、日后改一处漏一处。
 */
export function verifySessionInto(
  req: Request,
  token: string,
): SessionUser | null {
  if (!token) return null;
  try {
    const payload = jwt.verify(token, config.jwtSecret) as jwt.JwtPayload;
    const user: SessionUser = {
      id: String(payload.sub ?? ''),
      email: String(payload.email ?? ''),
      role: payload.role as Role,
      name: (payload.name as string | null) ?? null,
    };
    req.user = user;
    return user;
  } catch {
    return null;
  }
}

/** 校验登录态；失败 401 */
export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const token = readToken(req);
  if (!token) {
    res.status(401).json({ error: '未登录' });
    return;
  }
  if (!verifySessionInto(req, token)) {
    res.status(401).json({ error: '登录已过期，请重新登录' });
    return;
  }
  next();
}

/**
 * 角色门禁。**必须**在 requireAuth 之后使用，且必须挂在路由挂载处。
 *
 * 注意这里还额外查一次库：
 *   JWT 里带着签发时的 role，如果管理员把某个员工停用了、或者改了角色，
 *   旧 token 在有效期内仍然能通过。所以这里复核一次库里的最新状态，
 *   保证"停用立即生效"。
 */
export function requireRole(...roles: Role[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: '未登录' });
      return;
    }
    if (!roles.includes(req.user.role)) {
      res.status(403).json({ error: '没有权限执行该操作' });
      return;
    }

    // ⚠️ 账号在**账号库**（与主程序共用），不是业务库
    const row = getAccountDb()
      .prepare(`SELECT role, status FROM users WHERE id = ?`)
      .get(req.user.id) as { role: Role; status: string } | undefined;

    if (!row) {
      res.status(401).json({ error: '账号不存在，请重新登录' });
      return;
    }
    if (row.status === 'disabled') {
      res.status(403).json({ error: '该账号已被停用' });
      return;
    }
    if (!roles.includes(row.role)) {
      res.status(403).json({ error: '没有权限执行该操作' });
      return;
    }

    // 用随机密码建号的用户，必须先改密码。
    // 前端会弹不可关闭的弹窗，但只靠前端是能被绕过的（直接打接口），
    // 所以这里也拦一道：/api/auth/* 不受影响，业务接口一律拒绝。
    const mustChange = getAccountDb()
      .prepare(`SELECT must_change_password AS m FROM users WHERE id = ?`)
      .get(req.user.id) as { m: number } | undefined;
    if (mustChange?.m) {
      res.status(403).json({
        error: '请先修改初始密码',
        code: 'MUST_CHANGE_PASSWORD',
      });
      return;
    }

    next();
  };
}

// ============================================================
// 登录
// ============================================================

interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  role: Role;
  name: string | null;
  status: string;
  must_change_password: number;
  console_access: number;
  activated_at: number | null;
}

export function clientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd) return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress ?? '';
}

export interface LoginResult {
  ok: boolean;
  status: number;
  error?: string;
  user?: SessionUser;
  /** true 表示用的是系统生成的随机密码，必须先改密码 */
  mustChangePassword?: boolean;
}

/**
 * 校验邮箱密码
 *
 * 安全细节：
 *   - 用户不存在与密码错误返回**同一个**文案，避免枚举邮箱
 *   - 被停用的账号直接拒绝
 */
export function login(email: string, password: string, ip: string): LoginResult {
  const database = getAccountDb();
  const row = database
    .prepare(
      `SELECT id, email, password_hash, role, name, status,
              must_change_password, console_access, activated_at
       FROM users WHERE email = ?`,
    )
    .get(String(email || '').trim().toLowerCase()) as UserRow | undefined;

  const genericFail: LoginResult = { ok: false, status: 401, error: '邮箱或密码错误' };

  if (!row) {
    writeAudit({ action: 'auth.login.fail', detail: { email, reason: 'no_such_user' }, ip });
    return genericFail;
  }
  if (!bcrypt.compareSync(String(password || ''), row.password_hash)) {
    writeAudit({
      userId: row.id,
      action: 'auth.login.fail',
      detail: { email, reason: 'bad_password' },
      ip,
    });
    return genericFail;
  }
  if (row.status === 'disabled') {
    writeAudit({
      userId: row.id,
      action: 'auth.login.fail',
      detail: { reason: 'account_disabled' },
      ip,
    });
    return { ok: false, status: 403, error: '该账号已被停用，请联系管理员' };
  }
  // 未激活（activated_at 为 NULL）= 管理员刚建出来、还没改初始密码。
  //   ⚠️ 这里**不能拒绝登录** —— 那样死锁：不登录就不能改密码，不改密码就不能登录。
  //   正确做法：放进来，但 mustChangePassword=true，前端强制跳改密页
  //   （其他业务接口由 requireActivated 拦）。
  //
  // API / 自助注册建出来的账号默认 console_access=0：不能登录网页，等管理员授权
  if (!row.console_access) {
    writeAudit({
      userId: row.id,
      action: 'auth.login.fail',
      detail: { reason: 'no_console_access' },
      ip,
    });
    return {
      ok: false,
      status: 403,
      error: '该账号还没有开通网页登录，请联系管理员授权',
    };
  }

  database
    .prepare(`UPDATE users SET last_login_at = ? WHERE id = ?`)
    .run(Date.now(), row.id);

  const user: SessionUser = {
    id: row.id,
    email: row.email,
    role: row.role,
    name: row.name,
  };
  writeAudit({ userId: row.id, action: 'auth.login.ok', ip });
  return {
    ok: true,
    status: 200,
    user,
    // 超管永不需要改密（它的密码来自环境变量）
    mustChangePassword: row.role !== 'super_admin' && !!row.must_change_password,
  };
}

// ============================================================
// 账号创建
// ============================================================

export function hashPassword(plain: string): string {
  return bcrypt.hashSync(plain, 10);
}

export function createUser(params: {
  email: string;
  password: string;
  role: Role;
  name?: string | null;
  /** 密码是系统随机生成的 → 置 1，强制用户首次登录后修改 */
  mustChangePassword?: boolean;
  /** 能调用的接口键（空 = 零权限） */
  actions?: string[];
}): string {
  const id = newId();
  getAccountDb()
    .prepare(
      `INSERT INTO users
         (id, email, password_hash, role, name, status,
          must_change_password, console_access, activated_at, actions, created_at)
       VALUES (?, ?, ?, ?, ?, 'active', 1, 1, NULL, ?, ?)`,
    )
    .run(
      id,
      params.email.trim().toLowerCase(),
      hashPassword(params.password),
      params.role,
      params.name ?? null,
      serializeActions(params.actions ?? []),
      Date.now(),
    );
  return id;
}

// ============================================================
// 自助修改密码
// ============================================================

export interface ChangePasswordResult {
  ok: boolean;
  status: number;
  error?: string;
}

/**
 * 修改自己的密码
 *
 * 规则：
 *   - **超级管理员不能改**：它的密码来自部署时的环境变量 SUPERADMIN_PASSWORD，
 *     页面上改了也会在下次重启被环境变量覆盖（不覆盖密码，但会显得"改了没用"），
 *     所以直接拒绝，避免造成误解。要改就去改 .env。
 *   - 其他人可以改，但必须**先验证当前密码**
 *   - 改完清掉 must_change_password 标记
 */
export function changeOwnPassword(
  userId: string,
  role: Role,
  oldPassword: string,
  newPassword: string,
): ChangePasswordResult {
  if (role === 'super_admin') {
    return {
      ok: false,
      status: 403,
      error: '超级管理员的密码由部署时的环境变量（SUPERADMIN_PASSWORD）管理，不能在页面修改',
    };
  }

  if (!oldPassword || !newPassword) {
    return { ok: false, status: 400, error: '请填写当前密码和新密码' };
  }
  if (newPassword.length < 8) {
    return { ok: false, status: 400, error: '新密码至少 8 位' };
  }
  if (newPassword === oldPassword) {
    return { ok: false, status: 400, error: '新密码不能与当前密码相同' };
  }

  const row = getAccountDb()
    .prepare(`SELECT password_hash, status, must_change_password FROM users WHERE id = ?`)
    .get(userId) as { password_hash: string; status: string } | undefined;

  if (!row) {
    return { ok: false, status: 401, error: '账号不存在，请重新登录' };
  }
  if (!bcrypt.compareSync(oldPassword, row.password_hash)) {
    return { ok: false, status: 400, error: '当前密码不正确' };
  }

  // 改完密码 = 账号激活：之后才能登录客户端
  getAccountDb()
    .prepare(
      `UPDATE users
          SET password_hash = ?,
              must_change_password = 0,
              activated_at = COALESCE(activated_at, ?)
        WHERE id = ?`,
    )
    .run(bcrypt.hashSync(newPassword, 10), Date.now(), userId);

  return { ok: true, status: 200 };
}
