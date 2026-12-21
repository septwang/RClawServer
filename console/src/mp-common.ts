/**
 * ============================================================
 * mp-common.ts - 菜场中台通用工具
 * ============================================================
 *
 * 这里集中三件"每个路由都要用、且每个路由都可能写错"的事：
 *   1. 响应信封（统一 { ok, data, error }）
 *   2. 本地日归属（按 MP_TZ 算"今天"）
 *   3. 入参解析（数量/金额必须能落库，浮点必须收口）
 *
 * ============================================================
 * 为什么金额和数量要"收口"
 * ============================================================
 *   浮点直接入库会积累误差：0.1 + 0.2 = 0.30000000000000004。
 *   一百条明细加起来，台账就会和手算差几分钱，老板一定会发现。
 *
 *   所以所有数量/金额在入库前统一走 roundNum()：
 *   数量保留 3 位小数（斤可以称到克），金额保留 2 位小数（分）。
 *
 * ============================================================
 * 为什么日期要单独算
 * ============================================================
 *   库里时间戳统一存 **UTC 毫秒**，但"今天是哪一天"是**本地概念**。
 *   北京时间 2026-09-25 08:00 是 UTC 2026-09-25 00:00，同一天；
 *   但北京时间 2026-09-25 07:00 是 UTC 2026-09-24 23:00，**差一天**。
 *   菜场凌晨就开始收货，这个差异是真实存在的。
 *
 *   所以 order_date / delivery_date 一律用 localDate() 算出来再落库，
 *   不允许用 new Date().toISOString().slice(0,10)（那是 UTC 日）。
 */

import { randomUUID } from 'crypto';
import type { Request, Response } from 'express';

import { config } from './config.js';
import { getDb, newId } from './db.js';

// ============================================================
// ID
// ============================================================

/**
 * 生成带业务前缀的 id
 *
 * 前缀不是为了技术，是为了**看日志和排查时一眼能认出这是什么**。
 * `p_xxx` 是商品、`o_xxx` 是订单、`b_xxx` 是批次，比纯 uuid 好读太多。
 */
export function mpId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
}

export { newId };

// ============================================================
// 本地日 / 时间
// ============================================================

/**
 * 把时间戳转成指定时区的 `YYYY-MM-DD`
 *
 * 用 Intl 而不是手算时差：手算会在夏令时和闰秒上出错，
 * 而且换时区要改代码。Intl 的 en-CA 语言环境恰好输出 YYYY-MM-DD。
 */
export function localDate(ts: number = Date.now(), tz = config.mp.tz): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ts));
}

/** 今天（本地日） */
export function today(tz = config.mp.tz): string {
  return localDate(Date.now(), tz);
}

/**
 * 某个本地日的起始毫秒（当天 00:00:00.000，按 MP_TZ）
 *
 * 用来把"按日期查历史"翻译成给毫秒时间戳字段的比较条件。
 * 实现方式：拿当天 UTC 正午做探针，问 Intl "这在目标时区是几点"，
 * 差值就是该时区的偏移量 —— 不写死 +8，换个时区配置也对。
 */
export function startOfDay(date: string, tz = config.mp.tz): number {
  const [y, m, d] = date.split('-').map(Number);
  // UTC 正午做探针（离两端都远，不会被时区偏移推错日期）
  const noonUtc = Date.UTC(y, m - 1, d, 12, 0, 0, 0);
  const hourStr = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour: '2-digit',
    hour12: false,
  }).format(new Date(noonUtc));
  const localHour = Number(hourStr) % 24;
  const offsetMs = (localHour - 12) * 3600_000;
  return Date.UTC(y, m - 1, d, 0, 0, 0, 0) - offsetMs;
}

/** 某个本地日的最后一毫秒（当天 23:59:59.999，按 MP_TZ） */
export function endOfDay(date: string, tz = config.mp.tz): number {
  return startOfDay(date, tz) + 24 * 3600_000 - 1;
}

/** 校验 `YYYY-MM-DD` 格式 */
export function isDate(s: unknown): boolean {
  return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);
}

/**
 * 把本地日加上 n 天（用于"上周同期"这类对比）
 *
 * 用 UTC 正午做基准再偏移，避免跨越时区边界时掉一天。
 */
export function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const t = Date.UTC(y, m - 1, d, 12, 0, 0) + n * 86_400_000;
  return new Date(t).toISOString().slice(0, 10);
}

/** 两个本地日之间相差多少天（b - a） */
export function diffDays(a: string, b: string): number {
  const [ay, am, ad] = a.split('-').map(Number);
  const [by, bm, bd] = b.split('-').map(Number);
  return Math.round(
    (Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86_400_000,
  );
}

// ============================================================
// 数值收口
// ============================================================

/** 数量保留 3 位小数 */
export function roundQty(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/** 金额保留 2 位小数（分） */
export function roundMoney(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * 解析一个必须为正数的字段
 * @returns 数字，或 null（表示非法）
 */
export function posNum(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

/** 解析一个可为 0 的非负数 */
export function nonNegNum(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

/** 解析一个可为负的数（库存调整、冲正） */
export function anyNum(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return n;
}

/** 必填字符串（trim 后不能为空） */
export function reqStr(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s === '' ? null : s;
}

/** 可选字符串（空串归一成 null，避免库里混着 '' 和 NULL） */
export function optStr(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

// ============================================================
// 响应信封
// ============================================================

export type MpErrorCode =
  | 'VALIDATION'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'AMBIGUOUS'
  | 'LOCKED'
  | 'INSUFFICIENT_STOCK'
  | 'IDEMPOTENT_REPLAY'
  | 'FORBIDDEN'
  | 'INTERNAL';

export interface MpError {
  code: MpErrorCode;
  message: string;
  /** 附加信息：候选列表、锁持有者、缺货明细… */
  detail?: unknown;
}

export function mpOk(res: Response, data: unknown, status = 200): void {
  res.status(status).json({ ok: true, data, error: null });
}

export function mpFail(
  res: Response,
  status: number,
  code: MpErrorCode,
  message: string,
  detail?: unknown,
): void {
  res.status(status).json({
    ok: false,
    data: null,
    error: { code, message, ...(detail === undefined ? {} : { detail }) },
  });
}

/** 常用错误的快捷方式 */
export const mpBad = (res: Response, msg: string, detail?: unknown) =>
  mpFail(res, 400, 'VALIDATION', msg, detail);
export const mpNotFound = (res: Response, msg = '记录不存在') =>
  mpFail(res, 404, 'NOT_FOUND', msg);
export const mpConflict = (res: Response, msg: string, detail?: unknown) =>
  mpFail(res, 409, 'CONFLICT', msg, detail);
export const mpAmbiguous = (res: Response, msg: string, detail?: unknown) =>
  mpFail(res, 409, 'AMBIGUOUS', msg, detail);

// ============================================================
// 分页
// ============================================================

export interface Page {
  limit: number;
  offset: number;
  page: number;
}

export function parsePage(req: Request, defaultLimit = 50, maxLimit = 500): Page {
  const limit = Math.min(Math.max(Number(req.query.limit) || defaultLimit, 1), maxLimit);
  const page = Math.max(Number(req.query.page) || 1, 1);
  return { limit, offset: (page - 1) * limit, page };
}

// ============================================================
// 幂等
// ============================================================

/**
 * 幂等键规范化
 *
 * 为什么要 trim + 限长：agent 有时会把整个 prompt 当 externalId 传进来，
 * 几 KB 的字符串塞进 UNIQUE 索引既浪费又容易撞车。
 */
export function normExternalId(v: unknown): string | null {
  const s = optStr(v);
  if (!s) return null;
  return s.slice(0, 200);
}

/**
 * 一次提交里有**多条明细**时，给 externalId 加上下标后缀
 *
 * 为什么需要：`mp_stock_receive.external_id` 上有 UNIQUE 约束，
 * 一次入库 3 个商品如果都用同一个 externalId 就会撞唯一键。
 * 所以第 2 条起用 `基键#1`、`基键#2`。
 *
 * ⚠️ 配套要求：**查询必须用 externalIdMatcher()**，
 *    否则会查不到带后缀的记录，幂等就失效了
 *    （这正是我们踩过的坑：存了 `k#0`，却拿 `k` 去查）。
 */
export function suffixedExternalId(base: string, index: number): string {
  // 第一条用基键，重放时最直观；其余加后缀
  return index === 0 ? base : `${base}#${index}`;
}

/** 幂等键的 SQL 匹配条件（匹配基键本身，或带 `#n` 后缀的） */
export function externalIdWhere(column = 'external_id'): string {
  return `(${column} = ? OR ${column} LIKE ? ESCAPE '\\')`;
}

/**
 * 构造 externalIdWhere() 需要的两个参数
 *
 * 会转义 LIKE 的元字符（`%` `_` `\`）—— externalId 是调用方给的自由文本，
 * 不转义的话一个含 `%` 的键会匹配到一堆无关记录，幂等判断就乱了。
 */
export function externalIdArgs(base: string): [string, string] {
  const escaped = base.replace(/[\\%_]/g, (m) => `\\${m}`);
  return [base, `${escaped}#%`];
}

// ============================================================
// 操作留痕
// ============================================================

export interface OpLogInput {
  actor?: string | null;
  actorType?: 'agent' | 'user' | 'system';
  tokenId?: string | null;
  action: string;
  entity?: string | null;
  entityId?: string | null;
  detail?: unknown;
  ip?: string | null;
}

/**
 * 写一条中台操作日志
 *
 * 与既有的 audit_logs 分开：
 *   audit_logs  记"人"在中台界面上的管理动作（换密钥、建员工）
 *   mp_op_log   记"业务"动作（收单、入库、出库），主体多半是 agent
 *
 * 两者的查询界面、保留策略、关心的人都不同，混在一起会互相淹没。
 */
export function writeOpLog(input: OpLogInput): void {
  try {
    getDb()
      .prepare(
        `INSERT INTO mp_op_log
           (id, actor, actor_type, token_id, action, entity, entity_id, detail, ip, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        mpId('log'),
        input.actor ?? null,
        input.actorType ?? 'system',
        input.tokenId ?? null,
        input.action,
        input.entity ?? null,
        input.entityId ?? null,
        input.detail === undefined ? null : JSON.stringify(input.detail),
        input.ip ?? null,
        Date.now(),
      );
  } catch (err) {
    // 留痕失败不能阻断业务，但必须吭声
    console.error('[mp_op_log] 写入失败:', err);
  }
}

// ============================================================
// 单位换算（全库唯一的换算入口）
// ============================================================

export interface UnitFactor {
  unit: string;
  factor: number;
}

/** 取某个 SKU 的全部单位换算 */
export function getUnitFactors(productId: string): UnitFactor[] {
  return getDb()
    .prepare(
      `SELECT unit, factor FROM mp_unit_conversion WHERE product_id = ? ORDER BY factor ASC`,
    )
    .all(productId) as UnitFactor[];
}

/**
 * 把数量从 `from` 单位换算到 `to` 单位
 *
 * @returns 换算后的数量，或 null 表示某个单位没有配置
 *
 * ⚠️ 这是**唯一**允许做单位换算的地方。
 *    skill 里绝不允许自己算 —— 一旦两处各有一套换算，
 *    库存和金额必然对不上，而且极难排查。
 */
export function convertQty(
  productId: string,
  qty: number,
  from: string,
  to: string,
): number | null {
  if (from === to) return roundQty(qty);

  const factors = getUnitFactors(productId);
  const f = factors.find((x) => x.unit === from);
  const t = factors.find((x) => x.unit === to);
  if (!f || !t) return null;

  // qty[from] → base（= qty × factor_from）→ qty[to]（= base ÷ factor_to）
  return roundQty((qty * f.factor) / t.factor);
}

/** 直接换算成基准单位 */
export function toBaseQty(productId: string, qty: number, unit: string): number | null {
  const factors = getUnitFactors(productId);
  const f = factors.find((x) => x.unit === unit);
  if (!f) return null;
  return roundQty(qty * f.factor);
}

// ============================================================
// 请求方身份
// ============================================================

/**
 * 取一个**路径参数**（Express 5 的 req.params 值可能是 string[]）
 *
 * Express 5 的类型把 `req.params.x` 放宽成 `string | string[]`，
 * 因为同一个 handler 可能挂在通配路由上。菜场中台的路径参数
 * 全部是单值，所以这里统一收口成 string，避免每个路由文件
 * 各自写一遍 `String(...)` 或类型断言。
 *
 * 顺带做 URL 解码 —— 别名里常有中文和斜杠。
 */
export function pathParam(req: Request, name: string): string {
  const v = (req.params as Record<string, string | string[] | undefined>)[name];
  if (v === undefined) return '';
  const s = Array.isArray(v) ? (v[0] ?? '') : v;
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** 取客户端 IP（优先 X-Forwarded-For，中台常放在反代后面） */
export function mpClientIp(req: Request): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd) return fwd.split(',')[0].trim();
  return req.socket?.remoteAddress ?? '';
}
