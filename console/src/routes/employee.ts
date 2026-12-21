/**
 * ============================================================
 * routes/employee.ts - 员工接口
 * ============================================================
 *
 * 挂载：/api/employee   （需登录 + role = employee，见 index.ts）
 *
 * 员工**只能看自己的账号信息**，就这一个接口。
 *
 * 之所以单独开一个路由组、而不是让员工复用 /api/company/*：
 *   权限边界靠"挂载处 requireRole"来强制，比在 handler 里逐个
 *   if (role === ...) 更不容易漏。员工访问 /api/company/* 会直接
 *   被挂载处的门禁挡在 403，压根进不到 handler。
 *
 * 员工不能做的事（明确列出，避免以后被误加）：
 *   - 更换 API Key         → /api/company/api-key
 *   - 管理其他员工          → /api/company/employees
 *   - 查看阿里云余额/充值链接 → /api/company/links
 *   - 查看审计日志          → /api/company/audit-logs
 *   - 改公司信息            → /api/admin/company
 */

import { Router } from 'express';

import { getDb } from '../db.js';
import { parseActions, MP_API_CATALOG } from '../mp-api-catalog.js';
import { getAccountDb } from '../account-db.js';
import { requireRole } from '../auth.js';
import { getCompany } from '../company.js';

const router = Router();

// 第二道保险（第一道在 index.ts 的挂载处）
router.use(requireRole('employee'));

/** GET /api/employee/me —— 只有自己的账号信息，没有别的 */
router.get('/me', (req, res) => {
  const user = req.user!;

  const row = getAccountDb()
    .prepare(`SELECT name, status, actions, created_at, last_login_at FROM users WHERE id = ?`)
    .get(user.id) as
    | {
        name: string | null;
        status: string;
        actions: string;
        created_at: number;
        last_login_at: number | null;
      }
    | undefined;

  if (!row) {
    res.status(401).json({ error: '账号不存在，请重新登录' });
    return;
  }

  const company = getCompany();
  res.json({
    me: {
      email: user.email,
      name: row.name,
      role: user.role,
      status: row.status,
      companyName: company?.name ?? null,
      createdAt: row.created_at,
      lastLoginAt: row.last_login_at,
    },
    // 这个账号能做什么（按大类分组，每条带中文名）
    permissions: buildPermissionSummary(parseActions(row.actions)),
  });
});

/** 把 actions 整理成「大类 → 中文名列表」，界面直接渲染 */
function buildPermissionSummary(keys: string[]) {
  const set = new Set(keys);
  const groups: { group: string; items: { name: string; desc: string }[] }[] = [];
  for (const e of MP_API_CATALOG) {
    if (!e.grantable || !set.has(e.key)) continue;
    let g = groups.find((x) => x.group === e.group);
    if (!g) { g = { group: e.group, items: [] }; groups.push(g); }
    g.items.push({ name: e.name, desc: e.desc });
  }
  return { total: set.size, groups };
}

export default router;
