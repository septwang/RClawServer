/**
 * ============================================================
 * routes/company.ts - 公司管理员接口
 * ============================================================
 *
 * 挂载：/api/company   （需登录 + role = company_admin，见 index.ts）
 *
 * 职责：
 *   1. 汇总（公司名 / API Key 掩码 / 阿里云链接）
 *   2. 更换百炼 API Key（**真实写入本实例的 .env**）
 *   3. 阿里云资金页链接（看余额 / 充值）
 *   4. 管理本公司员工账号
 *   5. 看审计日志
 *
 * ⚠️ 员工**没有**这些权限。整个路由组在 index.ts 挂载时就要求
 *    role = company_admin，员工访问任意一个都会拿到 403。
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

import { Router } from 'express';

import { config } from '../config.js';
import { catalogByGroup, MP_API_CATALOG, parseActions, serializeActions } from '../mp-api-catalog.js';
import { getAccountDb } from '../account-db.js';
import { getDb, writeAudit } from '../db.js';
import { clientIp, createUser, hashPassword, requireRole } from '../auth.js';
import { generatePassword } from '../crypto.js';
import { getInstanceEnvValue, maskValue } from '../instanceEnv.js';
import { getCompany } from '../company.js';
import { updateApiKey } from '../apiKey.js';

const router = Router();

// 第二道保险（第一道在 index.ts 的挂载处）
router.use(requireRole('company_admin'));

// ============================================================
// 汇总
// ============================================================

/** GET /api/company/summary */
router.get('/summary', (req, res) => {
  const company = getCompany();
  const apiKey = getInstanceEnvValue('DASHSCOPE_API_KEY');

  res.json({
    company: {
      name: company?.name ?? '',
      remark: company?.remark ?? null,
    },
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
 * PUT /api/company/api-key
 * body: { apiKey }
 *
 * 只做一件事：把 DASHSCOPE_API_KEY 写进 <项目根>/.env。
 * 写 .env 由 instanceEnv.ts 负责：先备份、原子写、保留权限、行级替换。
 *
 * 校验与审计逻辑与超管的 /api/admin/company/api-key 共用 updateApiKey()。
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
 * GET /api/company/links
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
// 3. 员工账号管理
// ============================================================

interface EmployeeRow {
  id: string;
  email: string;
  name: string | null;
  status: string;
  must_change_password: number;
  created_at: number;
  last_login_at: number | null;
}

/**
 * 取一个员工
 *
 * 一个实例一个公司，所以不需要按公司过滤；
 * 但**必须**限定 role='employee' —— 否则管理员可以拿这个接口
 * 去改超管账号（虽然改不动密码，但能停用超管，那是提权）。
 */
function findEmployee(id: string): EmployeeRow | null {
  return (
    (getAccountDb()
      .prepare(
        `SELECT id, email, name, status, must_change_password, created_at, last_login_at
         FROM users WHERE id = ? AND role = 'employee'`,
      )
      .get(id) as EmployeeRow | undefined) ?? null
  );
}

/**
 * GET /api/company/permissions
 *
 * 建员工时用的权限清单：7 大类、每类分查看/操作、每条带中文说明。
 * 模板是"常见角色"的默认勾选，管理员选完还能改。
 */
router.get('/permissions', (_req, res) => {
  const groups = catalogByGroup();
  res.json({
    groups,
    total: groups.reduce((n, g) => n + g.entries.length, 0),
    templates: PERMISSION_TEMPLATES,
  });
});

/** GET /api/company/employees */
router.get('/employees', (_req, res) => {
  const rows = getAccountDb()
    .prepare(
      `SELECT id, email, name, status, must_change_password, actions,
              created_at, last_login_at
       FROM users WHERE role = 'employee' ORDER BY created_at DESC`,
    )
    .all() as EmployeeRow[];
  res.json({
    employees: rows.map((r) => ({ ...r, actions: parseActions((r as any).actions) })),
  });
});

/**
 * POST /api/company/employees
 * body: { email, name?, password? }
 *
 * password 留空则自动生成，并在响应里回传**一次**。
 */
router.post('/employees', (req, res) => {
  const email = String(req.body?.email ?? '').trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    res.status(400).json({ error: '请填写合法的邮箱地址' });
    return;
  }

  const name = req.body?.name ? String(req.body.name).trim() : '';
  if (!name) {
    res.status(400).json({ error: '请填写员工姓名' });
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

  if (getAccountDb().prepare(`SELECT id FROM users WHERE email = ?`).get(email)) {
    res.status(409).json({ error: '该邮箱已被占用' });
    return;
  }

  const actions = Array.isArray(req.body?.actions) ? req.body.actions : [];
  const id = createUser({
    email,
    password,
    role: 'employee',
    name,
    // 建号一律要改初始密码
    mustChangePassword: true,
    actions,
  });

  writeAudit({
    userId: req.user!.id,
    action: 'employee.create',
    detail: { email, name, passwordGenerated: generated },
    ip: clientIp(req),
  });

  res.status(201).json({
    ok: true,
    employee: { id, email, name, status: 'active' },
    generatedPassword: generated ? password : undefined,
  });
});

/** PATCH /api/company/employees/:id  body: { name?, status? } */
router.patch('/employees/:id', (req, res) => {
  const emp = findEmployee(req.params.id);
  if (!emp) {
    res.status(404).json({ error: '员工不存在' });
    return;
  }

  const { name, status, actions } = req.body ?? {};
  if (status !== undefined && !['active', 'disabled'].includes(String(status))) {
    res.status(400).json({ error: 'status 只能是 active 或 disabled' });
    return;
  }
  if (actions !== undefined && !Array.isArray(actions)) {
    res.status(400).json({ error: 'actions 必须是数组' });
    return;
  }

  const fields: string[] = [];
  const values: unknown[] = [];
  const changed: string[] = [];

  if (name !== undefined) {
    const nextName = typeof name === 'string' ? name.trim() : '';
    if (!nextName) {
      res.status(400).json({ error: '请填写员工姓名' });
      return;
    }
    if (nextName.length > 50) {
      res.status(400).json({ error: '姓名不能超过 50 个字符' });
      return;
    }
    fields.push('name = ?');
    values.push(nextName);
    changed.push('name');
  }
  if (status !== undefined) {
    fields.push('status = ?');
    values.push(String(status));
    changed.push('status');
  }
  if (actions !== undefined) {
    fields.push('actions = ?');
    values.push(serializeActions(actions));
    changed.push('actions');
  }
  if (fields.length === 0) {
    res.status(400).json({ error: '没有需要更新的字段' });
    return;
  }

  values.push(emp.id);
  getAccountDb()
    .prepare(`UPDATE users SET ${fields.join(', ')} WHERE id = ?`)
    .run(...(values as never[]));

  writeAudit({
    userId: req.user!.id,
    action: 'employee.update',
    detail: { email: emp.email, changed },
    ip: clientIp(req),
  });

  res.json({ ok: true });
});

/** POST /api/company/employees/:id/password  body: { password? } */
router.post('/employees/:id/password', (req, res) => {
  const emp = findEmployee(req.params.id);
  if (!emp) {
    res.status(404).json({ error: '员工不存在' });
    return;
  }

  const generated = !req.body?.password;
  const password = generated ? generatePassword() : String(req.body.password);
  if (password.length < 8) {
    res.status(400).json({ error: '密码至少 8 位' });
    return;
  }

  getAccountDb()
    .prepare(
      `UPDATE users SET password_hash = ?, must_change_password = 1,
                        activated_at = NULL WHERE id = ?`,
    )
    .run(hashPassword(password), generated ? 1 : 0, emp.id);

  writeAudit({
    userId: req.user!.id,
    action: 'employee.password.reset',
    detail: { email: emp.email, passwordGenerated: generated },
    ip: clientIp(req),
  });

  res.json({ ok: true, generatedPassword: generated ? password : undefined });
});

/** DELETE /api/company/employees/:id */
router.delete('/employees/:id', (req, res) => {
  const emp = findEmployee(req.params.id);
  if (!emp) {
    res.status(404).json({ error: '员工不存在' });
    return;
  }

  getAccountDb().prepare(`DELETE FROM users WHERE id = ?`).run(emp.id);

  writeAudit({
    userId: req.user!.id,
    action: 'employee.delete',
    detail: { email: emp.email },
    ip: clientIp(req),
  });

  res.json({ ok: true });
});

// ============================================================
// 4. 审计日志
// ============================================================

/** GET /api/company/audit-logs?limit= */
router.get('/audit-logs', (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 100, 500);
  // ⚠️ 跨库：audit_logs 在业务库、users 在账号库，不能 JOIN —— 分两步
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
// 权限模板：常见角色的默认勾选
// ============================================================

/**
 * 某个大类里所有接口的 key
 *
 * ⚠️ **默认排除 kind='field'**（字段级权限：看出库售价 / 看毛利）。
 *   它们是"能不能看钱"，和"能不能调某类接口"不是一回事：
 *   整组包进去会让"库管"这种模板顺手拿到毛利 —— 谁也没打算给。
 *   要给的模板显式写 `'field:deliveries.price'` 这种 key。
 */
function groupKeys(group: string, kind?: 'view' | 'op'): string[] {
  return MP_API_CATALOG
    .filter(
      (e) =>
        e.grantable &&
        e.group === group &&
        e.kind !== 'field' && // 字段权限不随大类打包
        (!kind || e.kind === kind),
    )
    .map((e) => e.key);
}

export const PERMISSION_TEMPLATES = [
  {
    id: 'order_taker',
    name: '录单员',
    desc: '**只录单**：建单/加单/看单，查商品和客户；不能改价、不能截止、不看库存和账',
    actions: [
      // 订单：只给"录入 + 看"
      'POST /orders/ingest',
      'POST /orders/ingest/preview',
      'POST /orders/add',
      // 改/删明细：接口权限给了，但服务端会再查「是不是自己录的单」
      'PATCH /orders/items/:itemId',
      'DELETE /orders/items/:itemId',
      'GET /orders',
      'GET /orders/daily',
      'GET /orders/:id',
      'GET /orders/today',
      'GET /orders/by-customer/:customerId',
      // 录单要能查商品和客户
      'GET /products',
      'GET /products/:id',
      'POST /products/resolve',
      'GET /customers',
      'GET /customers/:id',
      'POST /customers/resolve',
    ],
  },
  {
    id: 'buyer',
    name: '采购员',
    desc: '分派、报量、报到货，看采购价和库存',
    actions: [
      ...groupKeys('采购'),
      ...groupKeys('入库'),
      ...groupKeys('定价', 'view'),
      ...groupKeys('库存', 'view'),
      ...groupKeys('商品与客户', 'view'),
    ],
  },
  {
    id: 'warehouse',
    name: '库管',
    desc: '入库、出库、发货、小票、报损盘点',
    actions: [
      ...groupKeys('入库'),
      ...groupKeys('出库'),
      ...groupKeys('库存'),
      ...groupKeys('定价', 'view'),
      ...groupKeys('订单', 'view'),
      ...groupKeys('商品与客户', 'view'),
    ],
  },
  {
    id: 'manager',
    name: '主管',
    desc: '全部业务 + 全部报表',
    actions: [
      ...groupKeys('订单'),
      ...groupKeys('采购'),
      ...groupKeys('入库'),
      ...groupKeys('定价'),
      ...groupKeys('库存'),
      ...groupKeys('出库'),
      ...groupKeys('商品与客户'),
      ...groupKeys('报表'),
    ],
  },
  {
    id: 'accountant',
    name: '财务',
    desc: '全部数据只看，不改',
    actions: [
      ...groupKeys('订单', 'view'),
      ...groupKeys('采购', 'view'),
      ...groupKeys('入库', 'view'),
      ...groupKeys('定价', 'view'),
      ...groupKeys('库存', 'view'),
      ...groupKeys('出库', 'view'),
      ...groupKeys('商品与客户', 'view'),
      ...groupKeys('报表'),
    ],
  },
];

export default router;

