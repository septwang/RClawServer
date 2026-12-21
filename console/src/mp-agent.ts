/**
 * ============================================================
 * mp-agent.ts - agent 令牌分配 + 请求鉴权
 * ============================================================
 *
 * ============================================================
 * 核心设计：事实源是磁盘，不是界面
 * ============================================================
 *   <RCLAW_ROOT>/groups/ 下**每个文件夹 = 一个 agent**。
 *   中台直接扫这个目录发现 agent，给每个 group 生成一枚令牌，
 *   写进该 group 的 .env，skill 脚本从容器里读它。
 *
 *   为什么不在界面上手工建令牌：
 *     手工建的令牌没有 group 归属 —— 它在磁盘上不存在对应的 agent，
 *     没人会去用它，最终变成一堆孤儿记录。
 *     而 group 文件夹是**真实存在**的事实，跟着它走不会错。
 *
 * ============================================================
 * 令牌的生命周期
 * ============================================================
 *   生成：明文只在**写入 .env 的那一刻**存在于内存，
 *         库里只存 sha256，接口响应里也**不回显明文**
 *         （superadmin 想看就去 cat groups/<folder>/.env）
 *
 *   校验：每次请求回库查 token_hash —— 与既有 requireRole 同策略。
 *         这样"吊销立即生效"，不用等什么过期时间。
 *
 *   轮换：重新生成 → 覆盖 .env → 旧哈希从库里删掉 → 旧令牌立刻失效。
 *
 * ============================================================
 * 写 .env 的两个致命细节
 * ============================================================
 *   ① 只改 MP_* 那几行，别动别的
 *      groups/<folder>/.env 里还有 MODEL_API_KEY / MODEL_BASE_URL / MAX_TURNS，
 *      那是 RClaw 自己要用的。必须用 updateEnvFile 做**行级替换**，
 *      绝不能重新生成整个文件 —— 否则那个 agent 直接连不上模型。
 *
 *   ② backup: false
 *      updateEnvFile 默认会写 .env.bak-<时间戳>，而**整个 group 目录是
 *      挂进容器的**（groups/<folder> → /workspace/group）。
 *      备份里含明文令牌 = 把旧令牌塞进容器。
 *      库里有哈希足够追溯，不需要文件备份。
 *
 * ============================================================
 * 隔离是天然安全的
 * ============================================================
 *   每个容器只挂载**自己那一个** group 目录和**自己那一个** IPC 命名空间
 *   （见 src/container-runner.ts:150-185，注释写明"防止跨群组特权升级"）。
 *   所以采购 agent 读不到收单 agent 的 .env，令牌不会横向泄漏。
 *   我们不需要为此做任何额外的事。
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import type { Request, Response, NextFunction } from 'express';

import { config } from './config.js';
import { getAccountDb } from './account-db.js';
import { parseActions, MP_API_CATALOG } from './mp-api-catalog.js';
import { verifySessionInto } from './auth.js';
import { updateEnvFile, readEnvFile } from './envFile.js';
import { mpId, writeOpLog, mpFail, mpClientIp } from './mp-common.js';

// ============================================================
// 令牌工具
// ============================================================

/** 明文令牌：mp_ + 64 位十六进制（32 字节随机） */
export function generateToken(): string {
  return config.mp.tokenPrefix + crypto.randomBytes(32).toString('hex');
}

/** 只存哈希。sha256 足够 —— 令牌本身是 32 字节随机，不存在被爆破的可能 */
export function hashToken(plain: string): string {
  return crypto.createHash('sha256').update(plain).digest('hex');
}

// ============================================================
// 全局设置
// ============================================================

/** 所有未单独配置的 agent 连中台的默认地址 */
export const SETTING_AGENT_API_BASE = 'agent_api_base';

export function getSetting(key: string): string | null {
  const row = getAccountDb()
    .prepare(`SELECT value FROM mp_setting WHERE key = ?`)
    .get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setSetting(key: string, value: string, actor?: string | null): void {
  getAccountDb()
    .prepare(
      `INSERT INTO mp_setting (key, value, updated_at, updated_by)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value,
                                      updated_at = excluded.updated_at,
                                      updated_by = excluded.updated_by`,
    )
    .run(key, value, Date.now(), actor ?? null);
}

/**
 * 全局默认地址
 *
 * 优先级：设置表 > 环境变量 `MP_AGENT_API_BASE` > 按端口推出来的默认值。
 * 设置表排最前，这样主管在中台改一次就立刻生效，不用去动 .env 重启。
 */
export function globalAgentApiBase(): string {
  return getSetting(SETTING_AGENT_API_BASE) ?? config.mp.agentApiBase;
}

/**
 * 校验一个 agent 要连的地址
 *
 * 三条规则，都是为了"让 agent 真能连上"：
 *   ① 必须是 http(s)
 *   ② **不能是回环地址** —— 容器里的 127.0.0.1 指容器自己
 *   ③ 不能有尾部斜杠（拼路径时会变成 //api/mp/…）
 */
export function validateApiBase(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const v = String(raw ?? '').trim().replace(/\/+$/, '');
  if (!v) return { ok: false, error: '地址不能为空' };
  if (!/^https?:\/\//i.test(v)) {
    return { ok: false, error: '地址必须以 http:// 或 https:// 开头' };
  }
  if (/^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0)\b/i.test(v)) {
    return {
      ok: false,
      error:
        '不能是 127.0.0.1 / localhost / 0.0.0.0 —— 容器里的回环地址指容器自己，' +
        'agent 会连不上。请填宿主机在容器网络里的地址（macOS Apple Container 通常是 192.168.64.1）',
    };
  }
  return { ok: true, value: v };
}

// ============================================================
// 扫 groups 目录
// ============================================================

export interface GroupFolder {
  folder: string;
  /** group 目录的绝对路径 */
  dir: string;
  /** .env 是否存在 */
  hasEnv: boolean;
  /** .env 里当前是否已配了 MP_AGENT_TOKEN */
  hasToken: boolean;
  /** .env 里的身份标签（可能为空） */
  envAgentName: string | null;
  /** .env 里的 scope */
  envScope: string | null;
  /** .env 里的 API base */
  envApiBase: string | null;
  /** .env 修改时间（判断是否比库里的记录新） */
  envMtime: number | null;
}

/**
 * 扫描 groups 目录
 *
 * 只认目录，且跳过 `global`（那是公共只读内存目录，不是 agent）
 * 和所有以 `.` 开头的目录。
 */
export function scanGroupFolders(): GroupFolder[] {
  const root = config.mp.agentGroupsDir;
  if (!fs.existsSync(root)) return [];

  const out: GroupFolder[] = [];
  for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    if (ent.name.startsWith('.')) continue;
    if (ent.name === 'global') continue; // 公共目录，不是一个 agent

    const dir = path.join(root, ent.name);
    const envPath = path.join(dir, '.env');
    const hasEnv = fs.existsSync(envPath);

    let envAgentName: string | null = null;
    let envScope: string | null = null;
    let envApiBase: string | null = null;
    let hasToken = false;
    let envMtime: number | null = null;

    if (hasEnv) {
      const env = readEnvFile(envPath);
      hasToken = !!env.MP_AGENT_TOKEN;
      envAgentName = env.MP_AGENT_NAME ?? null;
      envScope = env.MP_AGENT_SCOPE ?? null;
      envApiBase = env.MP_API_BASE ?? null;
      try {
        envMtime = fs.statSync(envPath).mtimeMs;
      } catch {
        /* 读不到就算了 */
      }
    }

    out.push({
      folder: ent.name,
      dir,
      hasEnv,
      hasToken,
      envAgentName,
      envScope,
      envApiBase,
      envMtime,
    });
  }

  return out.sort((a, b) => a.folder.localeCompare(b.folder));
}

// ============================================================
// 令牌表操作
// ============================================================

export type MpScope = 'read' | 'write' | 'admin';

export interface AgentTokenRow {
  id: string;
  folder: string;
  agent_name: string;
  token_hash: string;
  scope: MpScope;
  /** 归属账号（P2 起用于取权限） */
  user_id: string | null;
  /** 这个 agent 连中台的地址；为空表示用全局默认 */
  api_base: string | null;
  status: 'active' | 'revoked' | 'orphan';
  last_used_at: number | null;
  use_count: number;
  rotated_at: number | null;
  created_at: number;
}

export function findTokenByFolder(folder: string): AgentTokenRow | null {
  return (
    (getAccountDb()
      .prepare(`SELECT * FROM mp_agent_token WHERE folder = ?`)
      .get(folder) as AgentTokenRow | undefined) ?? null
  );
}

export interface AssignResult {
  folder: string;
  agentName: string;
  scope: MpScope;
  /** 这次是新分配还是轮换 */
  created: boolean;
  /** .env 写入结果 */
  env: { updated: string[]; added: string[] };
  apiBase: string;
  /** .env 里 MP_AGENT_TOKEN 的掩码，供界面确认写对了 */
  maskedToken: string;
  /**
   * 是否需要重启 agent 容器
   *
   * 恒为 false —— 因为 skill 脚本是**运行时现读** .env 的
   * （见 DESIGN 文档 5.2）。但保留这个字段，
   * 万一以后有 skill 改成启动时读，这里能立刻反馈出来。
   */
  restartRequired: boolean;
}

/**
 * 给一个 group 分配（或轮换）令牌
 *
 * 步骤：
 *   1. 生成明文令牌
 *   2. **先写 .env**（失败就中止，不留"库里有、盘上没有"的中间态）
 *   3. 再写库（哈希）
 *
 * 顺序很重要：如果反过来（先写库再写盘），写盘失败就会留下一条
 * "库里有效但 agent 拿不到"的记录，排查起来很痛苦。
 */
export function assignToken(params: {
  folder: string;
  agentName?: string | null;
  scope?: MpScope;
  /**
   * 这个 agent 连接中台的地址。
   *
   * 不传就用全局默认（config.mp.agentApiBase）。
   * 为什么允许按 agent 单独设：不同 agent 可能连不同中台
   * （比如测试环境和生产环境各一个），写死全局值就覆盖不了。
   */
  apiBase?: string | null;
  actor?: string | null;
  rotate?: boolean;
}): AssignResult | { error: string; status: number } {
  const { folder } = params;

  // ---- 校验 group 真实存在 ----
  const dir = path.join(config.mp.agentGroupsDir, folder);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    return { error: `groups 目录下不存在「${folder}」`, status: 404 };
  }

  const existing = findTokenByFolder(folder);

  // 读一下这个 group 现在的 .env（下面多处要用）
  const curEnv = fs.existsSync(path.join(dir, '.env'))
    ? readEnvFile(path.join(dir, '.env'))
    : {};

  // 解析这次的 apiBase：显式传入 > 库里已存的 > .env 里现有的 > 全局默认
  // ==========================================================
  // 两个不同的概念，**必须分开存**（这里踩过坑）
  // ==========================================================
  //   explicitBase  人显式给这个 agent 配的地址；没给就是 null
  //   effectiveBase 它实际会连的地址（explicit 优先，否则全局默认）
  //
  //   库里**只存 explicitBase**。如果存 effectiveBase，每个 agent 都会
  //   看起来"单独配过"，于是"改全局默认"就一个也管不到 —— 全局设置形同虚设。
  //
  //   .env 里写 effectiveBase —— 那是给 skill 脚本读的真实值。
  const explicitBase = params.apiBase?.trim() || null;
  if (explicitBase) {
    const v = validateApiBase(explicitBase);
    if (v.ok === false) return { error: v.error, status: 400 };
  }

  // 显式给了就用它；没给则沿用库里已有的覆盖；再没有就跟随全局
  const storedOverride = explicitBase ?? existing?.api_base ?? null;
  const effectiveBase = explicitBase ?? existing?.api_base ?? globalAgentApiBase();
  // 兼容下面的旧变量名
  const apiBase = effectiveBase;
  const overrideToStore = storedOverride;

  // ==========================================================
  // 幂等早返回：**只在"确实没有任何改动"时才走这里**
  // ==========================================================
  //   ⚠️ 这里踩过坑：原来只看"已有有效令牌"就早返回，
  //      结果 PUT /config 改了 apiBase/agentName/scope 却**没写盘** ——
  //      接口回显"改好了"，.env 里还是旧值。
  //      所以必须把"这次请求想要的配置"和"现状"逐项比一遍，
  //      有一项不同就得往下走、真的去写。
  //
  //   令牌本身不重新生成（rotate=false 时），所以不会打断正在跑的 agent。
  const wantedName = params.agentName?.trim() || existing?.agent_name || folder;
  const wantedScope = params.scope ?? existing?.scope ?? 'write';

  // 这次请求想让库里的"覆盖"变成什么
  const wantedOverride = explicitBase ?? existing?.api_base ?? null;
  // 这次请求想让 .env 里的"实际地址"变成什么
  const wantedEffective = explicitBase ?? existing?.api_base ?? globalAgentApiBase();

  const nothingChanged =
    existing !== null &&
    existing.status === 'active' &&
    !params.rotate &&
    existing.agent_name === wantedName &&
    existing.scope === wantedScope &&
    (existing.api_base ?? null) === wantedOverride &&
    (curEnv.MP_API_BASE ?? null) === wantedEffective;

  if (nothingChanged && existing) {
    return {
      folder,
      agentName: existing.agent_name,
      scope: existing.scope,
      created: false,
      env: { updated: [], added: [] },
      apiBase: wantedEffective,
      maskedToken: maskToken(curEnv.MP_AGENT_TOKEN ?? ''),
      restartRequired: false,
    };
  }

  const agentName = params.agentName?.trim() || existing?.agent_name || folder;
  const scope: MpScope = params.scope ?? existing?.scope ?? 'write';

  // ---- 生成明文 ----
  const plain = generateToken();

  // ---- 先写 .env ----
  let envResult: { updated: string[]; added: string[] };
  try {
    const r = updateEnvFile(
      path.join(dir, '.env'),
      {
        MP_API_BASE: apiBase,
        MP_AGENT_TOKEN: plain,
        MP_AGENT_NAME: agentName,
        MP_AGENT_SCOPE: scope,
      },
      {
        // ⚠️ 必须 false：备份文件会跟着 group 目录挂进容器
        backup: false,
        appendComment:
          '以下由菜场数据中台写入（MP_* 前缀）。请勿手工修改，重新分配令牌会被覆盖。',
      },
    );
    envResult = { updated: r.updated, added: r.added };
  } catch (err) {
    return { error: `写入 .env 失败：${String(err)}`, status: 500 };
  }

  // ---- 再写库 ----
  const db = getAccountDb();
  const now = Date.now();
  if (existing) {
    db.prepare(
      `UPDATE mp_agent_token
          SET agent_name = ?, token_hash = ?, scope = ?, status = 'active',
              api_base = ?, rotated_at = ?, use_count = 0, last_used_at = NULL
        WHERE folder = ?`,
    ).run(agentName, hashToken(plain), scope, overrideToStore, now, folder);
  } else {
    db.prepare(
      `INSERT INTO mp_agent_token
         (id, folder, agent_name, token_hash, scope, status, api_base, use_count, created_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?, 0, ?)`,
    ).run(mpId('tok'), folder, agentName, hashToken(plain), scope, overrideToStore, now);
  }

  writeOpLog({
    actor: params.actor ?? null,
    actorType: 'user',
    action: existing ? 'agent.token.rotate' : 'agent.token.assign',
    entity: 'agent_token',
    entityId: folder,
    detail: { agentName, scope },
  });

  return {
    folder,
    agentName,
    scope,
    created: !existing,
    env: envResult,
    apiBase,
    maskedToken: maskToken(plain),
    restartRequired: false,
  };
}

/**
 * 吊销一个 group 的令牌
 *
 * 同时做两件事：清掉库里的哈希、清掉 .env 里的那几行。
 * 只做一件都会留下一个"看起来还能用"的令牌。
 */
export function revokeToken(params: {
  folder: string;
  actor?: string | null;
}): { ok: boolean; error?: string; status?: number } {
  const { folder } = params;
  const existing = findTokenByFolder(folder);
  if (!existing) return { ok: false, error: '该 agent 没有令牌记录', status: 404 };

  // 清 .env（值传空串 = 删除该行）
  const dir = path.join(config.mp.agentGroupsDir, folder);
  if (fs.existsSync(path.join(dir, '.env'))) {
    try {
      updateEnvFile(
        path.join(dir, '.env'),
        { MP_AGENT_TOKEN: '' },
        { backup: false },
      );
    } catch (err) {
      return { ok: false, error: `清理 .env 失败：${String(err)}`, status: 500 };
    }
  }

  getAccountDb()
    .prepare(`UPDATE mp_agent_token SET status = 'revoked' WHERE folder = ?`)
    .run(folder);

  writeOpLog({
    actor: params.actor ?? null,
    actorType: 'user',
    action: 'agent.token.revoke',
    entity: 'agent_token',
    entityId: folder,
  });

  return { ok: true };
}

/** 掩码：mp_ab12…ef34 */
export function maskToken(plain: string): string {
  if (!plain) return '';
  if (plain.length <= 12) return '*'.repeat(plain.length);
  return `${plain.slice(0, 8)}…${plain.slice(-4)}`;
}

// ============================================================
// 同步：扫盘 ↔ 库
// ============================================================

export interface SyncResult {
  /** 磁盘上有、库里没有 */
  discovered: string[];
  /** 磁盘上没了、库里有 → 标记 orphan */
  orphaned: string[];
  /** .env 里有令牌但库里没记录（手工改过盘） */
  untracked: string[];
  /** 两边都有，正常 */
  matched: string[];
}

/**
 * 对账但不写任何东西 —— 只报告差异，让人决定怎么办
 *
 * 刻意**不自动建/不自动删**：
 *   自动建会在有人新建 group 试跑时凭空发一堆令牌；
 *   自动删会在目录被临时挪走时把正常令牌废掉。
 *   对账是给人看的，动作要人点。
 */
export function syncStatus(): SyncResult {
  const folders = scanGroupFolders();
  const rows = getAccountDb()
    .prepare(`SELECT folder, status FROM mp_agent_token`)
    .all() as { folder: string; status: string }[];
  const byFolder = new Map(rows.map((r) => [r.folder, r.status]));

  const result: SyncResult = {
    discovered: [],
    orphaned: [],
    untracked: [],
    matched: [],
  };

  for (const f of folders) {
    const row = byFolder.get(f.folder);
    if (!row || row === 'revoked') {
      // 磁盘有 .env 且有令牌，但库里没有有效记录 → 盘比库新
      if (f.hasToken) result.untracked.push(f.folder);
      else result.discovered.push(f.folder);
    } else {
      result.matched.push(f.folder);
    }
    byFolder.delete(f.folder);
  }

  // 剩下的就是库里还有、磁盘上没了的
  for (const [folder, status] of byFolder) {
    if (status !== 'orphan') result.orphaned.push(folder);
  }

  return result;
}

/** 把磁盘上已消失的 agent 的令牌标记为 orphan（不删行，留审计） */
export function markOrphans(): string[] {
  const folders = new Set(scanGroupFolders().map((f) => f.folder));
  const rows = getAccountDb()
    .prepare(`SELECT folder FROM mp_agent_token WHERE status = 'active'`)
    .all() as { folder: string }[];

  const orphaned: string[] = [];
  for (const r of rows) {
    if (!folders.has(r.folder)) {
      getAccountDb()
        .prepare(`UPDATE mp_agent_token SET status = 'orphan' WHERE folder = ?`)
        .run(r.folder);
      orphaned.push(r.folder);
    }
  }
  return orphaned;
}

// ============================================================
// 请求鉴权
// ============================================================

export interface MpPrincipal {
  kind: 'agent' | 'user';
  /** agent 的 group 文件夹名；user 时为 null */
  folder: string | null;
  /** 身份标签："采购:老张" / user 的邮箱 */
  name: string;
  scope: MpScope;
  tokenId: string | null;
  /** 中台账号 id（agent 令牌也会解析出归属账号） */
  userId?: string;
  /** 账号角色：super_admin / company_admin / employee */
  role?: string;
  /** 能调用的接口键（超管为空也表示全放行） */
  actions?: string[];
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      mp?: MpPrincipal;
    }
  }
}

/**
 * 这个身份能不能看**成本/毛利**？
 *
 * 为什么单独判：
 *   毛利不是"有没有出库权限"的事 —— 出库员要看应收，但成本、毛利、净利
 *   是老板的账。所以出库单列表、库存均价这些接口要按这个裁剪字段，
 *   不能因为"能看出库单"就把 grossProfit 一起给出去。
 *
 * 判据：超管/公司管理员 always；员工看 actions 里有没有报表类的查看权限。
 */
// 「能看账」= 勾了**带毛利的那几个报表**，或者单独给了出库单的字段级毛利开关。
//
//   ⚠️ 不是"报表组任意一个"：
//     采购报表（今天买了什么、花了多少）、库存报表（有多少货、值多少钱）、
//     损耗报表（烂了多少）—— 这些是**统计**，里面没有卖价也没有毛利。
//     采购员要统计采购额、库管要看库存，都不该因此解锁毛利。
//
//   真正带毛利的是下面这些（日/周/月/区间/利润率/趋势/商品/客户/看板）。
const PROFIT_KEYS = [
  'GET /reports/daily',
  'GET /reports/daily.csv',
  'GET /reports/weekly',
  'GET /reports/monthly',
  'GET /reports/period',
  'GET /reports/profit',
  'GET /reports/trend',
  'GET /reports/products',   // 商品维度带毛利
  'GET /reports/customers',  // 客户维度带毛利
  'GET /reports/dashboard',
];
const PROFIT_FIELD = 'field:deliveries.profit';

export function canSeeProfit(p: MpPrincipal | undefined): boolean {
  if (!p) return false;
  if (p.role === 'super_admin' || p.role === 'company_admin') return true;
  const acts = p.actions ?? [];
  return acts.some((k) => PROFIT_KEYS.includes(k)) || acts.includes(PROFIT_FIELD);
}

/**
 * 这个身份能不能看**售价 / 应收**？
 *
 * 出库员只做"这车货发给谁、多少斤"，小票上连金额都不印 —— 售价是老板的账。
 * 能看钱的三种人：管理员、有报表权限的（主管/财务）、以及**能定价的人**
 * （PATCH /deliveries/:id —— 定价的人当然要知道自己定的价）。
 */
export function canSeePrice(p: MpPrincipal | undefined): boolean {
  if (!p) return false;
  if (canSeeProfit(p)) return true;
  const acts = p.actions ?? [];
  // ⚠️ 定价权**不再等于**看售价权 —— 两者分开：
  //    定价的人只该看到"他正在改的那一单"（详情接口单独放行），
  //    不该在列表里看到全部单的金额。
  return acts.includes('field:deliveries.price');
}

/**
 * 有没有**定价权**（能改一张草稿单的价）
 * 定价弹窗必须能看到这一单的当前价 —— 否则不知道在改什么。
 * 所以详情接口单独放行它，列表不放行。
 */
export function canPrice(p: MpPrincipal | undefined): boolean {
  if (!p) return false;
  if (p.role === 'super_admin' || p.role === 'company_admin') return true;
  return (p.actions ?? []).includes('PATCH /deliveries/:id');
}

/** 从请求里取 Bearer 令牌 */
function readBearer(req: Request): string {
  const header = req.headers.authorization;
  if (header && header.startsWith('Bearer ')) return header.slice(7).trim();
  return '';
}

/**
 * /api/mp/* 的统一门禁：认 agent 令牌，也认中台登录态
 *
 * 中台管理员在页面上也要能看这些数据，所以 JWT 也放行。
 * 但反过来**不行** —— agent 令牌绝不能进 /api/company 等管理路由，
 * 那个边界在 server.ts 用 requireConsoleSession 拦。
 */
export function requirePrincipal(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  // ==========================================================
  // 令牌从哪来：**Bearer 头 或 登录 Cookie**
  // ==========================================================
  //   agent  用 Bearer（它没有浏览器、也没有登录态）
  //   中台页面 用 Cookie（浏览器自动带，人不用管）
  //
  //   ⚠️ 一开始只读了 Bearer，结果**中台页面登录了也调不通 /api/mp/***
  //      —— 整页 401。人的界面和 agent 走同一组接口，
  //      两条取令牌的路都得支持。
  const bearer = readBearer(req);
  const cookie = readCookie(req);
  const token = bearer || cookie;

  if (!token) {
    mpFail(res, 401, 'FORBIDDEN', '缺少令牌（agent 用 Authorization: Bearer，中台页面用登录 Cookie）');
    return;
  }

  // ⚠️ 即使 API 被写成"只认 agent 令牌"，Cookie 也要能进 ——
  //    两边共用同一组业务接口。下面按哈希找不到 agent 令牌时，
  //    会自然回退到 JWT 校验那一步。
  void bearer;

  // ---- 先按 agent 令牌试 ----
  const hash = hashToken(token);
  const row = getAccountDb()
    .prepare(
      `SELECT * FROM mp_agent_token WHERE token_hash = ? AND status = 'active'`,
    )
    .get(hash) as AgentTokenRow | undefined;

  if (row) {
    // 回写使用痕迹（不阻塞请求；失败也无所谓）
    try {
      getAccountDb()
        .prepare(
          `UPDATE mp_agent_token
              SET last_used_at = ?, use_count = use_count + 1
            WHERE id = ?`,
        )
        .run(Date.now(), row.id);
    } catch {
      /* 忽略 */
    }

    // 令牌归属账号：权限以账号的 actions 为准
    const owner = row.user_id
      ? (getAccountDb()
          .prepare(`SELECT id, role, actions, status FROM users WHERE id = ?`)
          .get(row.user_id) as
          | { id: string; role: string; actions: string; status: string }
          | undefined)
      : undefined;

    if (owner && owner.status === 'disabled') {
      mpFail(res, 401, 'FORBIDDEN', '账号已停用，Agent 无法使用');
      return;
    }

    req.mp = {
      kind: 'agent',
      folder: row.folder,
      name: row.agent_name,
      scope: row.scope,
      tokenId: row.id,
      userId: owner?.id,
      role: owner?.role,
      actions: owner ? parseActions(owner.actions) : undefined,
    };
    next();
    return;
  }

  // ---- 再按中台登录态试（复用 auth.ts 的 JWT 解析，不重复实现） ----
  const user = verifySessionInto(req, token);
  if (user) {
    const row = getAccountDb()
      .prepare(`SELECT role, actions FROM users WHERE id = ?`)
      .get(user.id) as { role: string; actions: string } | undefined;

    req.mp = {
      kind: 'user',
      folder: null,
      name: user.email,
      scope: 'admin',
      tokenId: null,
      userId: user.id,
      role: row?.role,
      actions: row ? parseActions(row.actions) : [],
    };
    next();
    return;
  }

  mpFail(res, 401, 'FORBIDDEN', '令牌无效或已被吊销');
}

/**
 * 只允许「公司管理员及以上」的账号（含其名下的 Agent）
 *
 * 用途：备份这类"能备份整个库"的动作，不该给普通员工，也不进勾选清单 ——
 * 它是账号角色自带的，不是管理员能勾出来的。
 *
 * 判断依据是账号的 role（agent 令牌已经在 requirePrincipal 里解析出归属账号的 role）。
 */
export function requireAdminAccount() {
  return (req: Request, res: Response, next: NextFunction): void => {
    const p = req.mp;
    if (!p) {
      mpFail(res, 401, 'FORBIDDEN', '未鉴权');
      return;
    }
    if (p.role === 'super_admin' || p.role === 'company_admin') {
      next();
      return;
    }
    mpFail(res, 403, 'FORBIDDEN', '只有公司管理员能用这个功能', {
      code: 'NO_PERMISSION',
      name: '备份',
    });
  };
}

/**
 * 接口级权限门禁
 *
 * 每个业务接口声明自己的权限键（就是 `METHOD /path`），账号的 actions 里有才放行。
 *   · super_admin（超管）：全放行
 *   · 其他账号：只看 actions
 *   · agent 令牌：看它归属账号的 actions；没归属的直接 403
 *
 * 为什么用接口键而不是"行为"：
 *   行为得维护一张映射表（一个行为 → 多个接口），漏一个就是越权或误拦。
 *   接口键是 1:1，catalog 里有中文名，报错能说人话。
 */
export function requireApi(key: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const p = req.mp;
    if (!p) {
      mpFail(res, 401, 'FORBIDDEN', '未鉴权');
      return;
    }

    // 超管 + 公司管理员：永远全权限（**动态**，不存快照）
    //   为什么：接口会持续新增，如果管理员的权限是建号时的快照，
    //   每加一个接口他就 403 一次 —— 管理员本来就该有全部业务权限。
    //   员工才用快照（管理员勾出来的那些）。
    if (p.role === 'super_admin' || p.role === 'company_admin') {
      next();
      return;
    }

    // 没归属账号的 agent 令牌：先拒绝，让人去重新分配
    if (p.kind === 'agent' && !p.userId) {
      mpFail(
        res,
        403,
        'FORBIDDEN',
        '这个 Agent 还没有绑定账号，请在中台重新分配令牌',
        { code: 'AGENT_NOT_BOUND' },
      );
      return;
    }

    const list = p.actions ?? [];
    if (list.includes(key)) {
      next();
      return;
    }

    const entry = MP_API_CATALOG.find((e) => e.key === key);
    mpFail(
      res,
      403,
      'FORBIDDEN',
      `没有权限：${entry?.name ?? key}`,
      { code: 'NO_PERMISSION', key, name: entry?.name ?? key },
    );
  };
}

/**
 * 作用域门禁
 *
 * read  < write < admin
 *   read   只能查
 *   write  查 + 收单 + 报量 + 入库 + 出库
 *   admin  再加：调整库存、盘点、冲正、回滚
 */
const SCOPE_RANK: Record<MpScope, number> = { read: 1, write: 2, admin: 3 };

export function requireScope(min: MpScope) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const p = req.mp;
    if (!p) {
      mpFail(res, 401, 'FORBIDDEN', '未鉴权');
      return;
    }
    if (SCOPE_RANK[p.scope] < SCOPE_RANK[min]) {
      mpFail(
        res,
        403,
        'FORBIDDEN',
        `该操作需要 ${min} 权限，当前令牌是 ${p.scope}`,
        { required: min, actual: p.scope },
      );
      return;
    }
    next();
  };
}

/**
 * **严格只认「人」**：中台登录态放行，agent 令牌一律 403
 *
 * ============================================================
 * 这个函数是两个概念的**分界线**：身份类型 ≠ 权限档位
 * ============================================================
 *   scope（read/write/admin）是**权限档位** —— agent 也能被授予 admin。
 *   但有一类接口**无论 agent 的 scope 多高都不该开放**，因为它们
 *   不是"日常业务"，而是"人对系统的支配"：
 *
 *     · 令牌管理（分配/轮换/吊销）        —— agent 不能给自己续令牌
 *     · 改 agent 配置（地址/身份/scope）
 *     · 回滚库存改动
 *     · 冲正收错的货
 *     · 强制解锁
 *
 *   之前这些接口只挂了 requireScope('admin')，而**中台登录态的 scope 恒为
 *   'admin'** —— 于是"给 agent 发一枚 admin 令牌"就等于把它变成了主管。
 *   那是把权限档位当成了身份判断，是个真漏洞。
 *
 *   所以：**敏感操作一律挂本函数**，不看 scope，只看"是不是人"。
 *
 * 实现上先按 `mp_` 前缀挡掉 agent 令牌（明文形态不同），
 * 再让 JWT 校验兜底。这里**不调** requireAuth（那会要求 Cookie），
 * 因为运维脚本也常用 Bearer 调管理接口。
 */
export function requireConsoleSession(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const token = readBearer(req) || readCookie(req);

  if (!token) {
    res.status(401).json({ error: '未登录' });
    return;
  }

  // ⚠️ 关键：agent 令牌一律拒绝，即使它恰好有效
  if (token.startsWith(config.mp.tokenPrefix)) {
    writeOpLog({
      actor: 'unknown-agent',
      actorType: 'agent',
      action: 'security.agent_token_rejected',
      entity: 'route',
      entityId: req.path,
      detail: { method: req.method },
      ip: mpClientIp(req),
    });
    res.status(403).json({ error: 'agent 令牌无权访问管理接口' });
    return;
  }

  // 复用 auth.ts 的解析：成功时它会把 req.user 填好，
  // 于是下游的 requireAuth / requireRole 能直接接力（不必再解析一次）。
  if (!verifySessionInto(req, token)) {
    res.status(401).json({ error: '登录已过期，请重新登录' });
    return;
  }

  // 交给下游的 requireAuth/requireRole 继续处理（它们会回库复核）
  next();
}

/**
 * 语义别名：`requireConsoleSession` 读作"必须是人"。
 *
 * 在**业务路由**（/api/mp/*）里标记"只能在中台操作"的接口时用它，
 * 读代码的人一眼就知道这条是给人用的，不是给 agent 的。
 */
export const requireHuman = requireConsoleSession;

/**
 * **只认「人」里的主管及以上**：登录态 + 角色是 super_admin / company_admin
 *
 * ============================================================
 * 为什么需要它（踩过的坑）
 * ============================================================
 *   `requireHuman` 只保证"是个登录的人"，**不看角色** ——
 *   员工也是合法登录态，所以员工能过。
 *   而 `requireScope('admin')` 对中台登录态只比 scope 档位，**同样不看角色**。
 *
 *   于是"人事上不该做"的操作（备份、回滚、冲正、作废、定价、盘点、解锁）
 *   员工全都能调 —— 权限模型漏了一层。
 *
 *   所以敏感操作要 **requireSupervisor**：
 *     ① 是登录的人（不是 agent 令牌）
 *     ② 角色是主管或超管
 *
 * 用法：`router.post('/xxx', requireSupervisor, requireScope('admin'), handler)`
 */
export function requireSupervisor(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  requireConsoleSession(req, res, () => {
    const user = req.user;
    if (!user) {
      mpFail(res, 401, 'FORBIDDEN', '未登录');
      return;
    }

    // 先看 JWT 里带的角色
    if (user.role !== 'super_admin' && user.role !== 'company_admin') {
      mpFail(res, 403, 'FORBIDDEN', '该操作需要主管及以上权限', {
        required: ['super_admin', 'company_admin'],
        actual: user.role,
      });
      return;
    }

    // ⚠️ **再复核一次库里的最新角色** ——
    //    JWT 带的是签发时的角色。如果管理员把这人的角色降成员工、或者停用了，
    //    旧 token 在有效期内仍然能过。所以必须查一次库，保证"降权立即生效"。
    const row = getAccountDb()
      .prepare(`SELECT role, status FROM users WHERE id = ?`)
      .get(user.id) as { role: string; status: string } | undefined;

    if (!row) {
      mpFail(res, 401, 'FORBIDDEN', '账号不存在，请重新登录');
      return;
    }
    if (row.status === 'disabled') {
      mpFail(res, 403, 'FORBIDDEN', '该账号已被停用');
      return;
    }
    if (row.role !== 'super_admin' && row.role !== 'company_admin') {
      mpFail(res, 403, 'FORBIDDEN', '该操作需要主管及以上权限', {
        required: ['super_admin', 'company_admin'],
        actual: row.role,
      });
      return;
    }
    next();
  });
}

function readCookie(req: Request): string {
  const cookies = (req as Request & { cookies?: Record<string, string> }).cookies;
  return cookies?.rclaw_console_token ?? '';
}


/**
 * 把还没有归属账号的 Agent 令牌绑到超管
 *
 * 为什么要有这一步：P2 之前令牌跟账号没关系。开了接口权限之后，
 * 无主令牌会被一律拒绝 —— 现有 Agent 会全部挂掉。
 * 启动时一次性绑到超管名下（超管全放行），之后由人重新分配到具体员工。
 */
export function bindOrphanAgentsToSuperadmin(): number {
  const db = getAccountDb();
  const orphans = db
    .prepare(`SELECT id FROM mp_agent_token WHERE user_id IS NULL`)
    .all() as { id: string }[];
  if (!orphans.length) return 0;

  const su = getAccountDb()
    .prepare(`SELECT id FROM users WHERE role = 'super_admin' ORDER BY created_at LIMIT 1`)
    .get() as { id: string } | undefined;
  if (!su) return 0;

  const upd = db.prepare(`UPDATE mp_agent_token SET user_id = ? WHERE id = ?`);
  for (const o of orphans) upd.run(su.id, o.id);
  return orphans.length;
}
