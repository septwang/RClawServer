/**
 * ============================================================
 * routes/mp-agents.ts - agent 管理（扫 groups 目录 + 分配令牌）
 * ============================================================
 *
 * 挂载：/api/mp
 *
 * ============================================================
 * 权限：**只能用中台登录态**，agent 令牌一律拒绝
 * ============================================================
 *   这个路由组能给别人发令牌。如果 agent 令牌也能调它，
 *   一枚被泄漏的令牌就能给自己（或任何 group）重新发一枚永久令牌 ——
 *   等于无法吊销。所以这里必须走 requireConsoleSession。
 *
 * ============================================================
 * 事实源是磁盘
 * ============================================================
 *   GET /agents 的结果来自**实时扫描** groups 目录，
 *   库里的记录只是"发过什么令牌"的账。两者不一致时以磁盘为准。
 */

import { Router } from 'express';
import type { Request } from 'express';

import path from 'path';

import { config } from '../config.js';
import { getAccountDb } from '../account-db.js';
import { updateEnvFile } from '../envFile.js';
import { getDb } from '../db.js';
import { requireConsoleSession, requireScope, requireSupervisor } from '../mp-agent.js';
import {
  scanGroupFolders,
  findTokenByFolder,
  assignToken,
  revokeToken,
  syncStatus,
  markOrphans,
  maskToken,
  globalAgentApiBase,
  validateApiBase,
  setSetting,
  getSetting,
  SETTING_AGENT_API_BASE,
  type MpScope,
} from '../mp-agent.js';
import {
  pathParam,
  mpOk,
  mpBad,
  mpNotFound,
  mpConflict,
  mpClientIp,
  writeOpLog,
  reqStr,
  optStr,
} from '../mp-common.js';

const router = Router();

function actorOf(req: Request): string {
  return req.user?.email ?? req.mp?.name ?? 'unknown';
}

/**
 * 改 agent 配置的门禁：**只认中台登录态 + 主管及以上**
 *
 * ============================================================
 * 为什么需要这一层（原来的漏洞）
 * ============================================================
 *   这些接口原来只挂了 `requireConsoleSession` —— 它只能证明"请求来自一个人
 *   而不是 agent"，**不区分是谁**。结果是：
 *     · 任何中台登录账号（包括普通员工）都能给别人发令牌、改配置
 *     · 一枚被泄漏的令牌能用来给自己续一枚永久令牌，等于无法吊销
 *
 *   现在收紧成（requireSupervisor）：
 *     · agent 令牌         → 403（requireConsoleSession 挡掉）
 *     · employee          → 403（requireSupervisor 的角色判断挡掉）
 *     · company_admin 主管 → 允许
 *     · super_admin       → 允许
 *
 *   门禁挂在**挂载处**（每个路由的中间件列表里一刀切），
 *   不在 handler 里逐个判断 —— 漏判一个就是一个越权漏洞。
 */
// ⚠️ 用 mp-agent.ts 里导出的那个，而不是本地拼一个 ——
//    本地这个只用 JWT 里的角色，管理员把某人降权后旧 token 仍能过。
//    导出的那个会**复核一次库里的最新角色**，保证"降权立即生效"。
// （原来本地拼的已经删掉，避免遮蔽）

// ============================================================
// 列表 / 对账
// ============================================================

/**
 * GET /api/mp/agents
 *
 * 扫 groups 目录列出所有 agent，并附上库里的令牌状态。
 * 这是"新建了一个群，怎么给它发令牌"的入口。
 */
router.get('/agents', requireScope('read'), (_req, res) => {
  const folders = scanGroupFolders();

  const owners = new Map<string, { userId: string; email: string; name: string | null }>();
  const agents = folders.map((f) => {
    const row = findTokenByFolder(f.folder);
    if (row?.user_id && !owners.has(row.user_id)) {
      const u = getAccountDb()
        .prepare(`SELECT id, email, name FROM users WHERE id = ?`)
        .get(row.user_id) as { id: string; email: string; name: string | null } | undefined;
      if (u) owners.set(u.id, { userId: u.id, email: u.email, name: u.name });
    }
    return {
      folder: f.folder,
      /** 归属账号：权限跟它走 */
      owner: row?.user_id ? owners.get(row.user_id) ?? null : null,
      /** 身份标签：库里的优先（人可以改），否则用文件夹名 */
      agentName: row?.agent_name ?? f.envAgentName ?? f.folder,
      hasEnv: f.hasEnv,
      /** .env 里是否有令牌（盘上的事实） */
      envHasToken: f.hasToken,
      /** 库里是否有有效令牌 */
      tokenStatus: row ? row.status : 'none',
      scope: row?.scope ?? (f.envScope as MpScope | null) ?? null,
      lastUsedAt: row?.last_used_at ?? null,
      useCount: row?.use_count ?? 0,
      rotatedAt: row?.rotated_at ?? null,
      createdAt: row?.created_at ?? null,
      /** 这个 agent 实际会连的地址（单独配的优先，否则跟着全局） */
      apiBase: row?.api_base ?? f.envApiBase ?? globalAgentApiBase(),
      /** true = 跟着全局默认走；false = 单独配过 */
      followsGlobal: !row?.api_base,
      envApiBase: f.envApiBase,
      /** 盘上有令牌但库里没有效记录 → 需要重新分配 或 纳管 */
      drift: f.hasToken && (!row || row.status !== 'active'),
      /** 身份标签只存在于 .env，库里没有 → 上次写盘后没入库（异常态） */
      orphaned: row?.status === 'orphan',
    };
  });

  mpOk(res, {
    groupsDir: config.mp.agentGroupsDir,
    apiBase: config.mp.agentApiBase,
    /** 容器里的 agent 用这个地址访问中台；绝不是 127.0.0.1 */
    note: 'MP_API_BASE 会被写进每个 group 的 .env，容器内即 /workspace/group/.env',
    agents,
  });
});

/**
 * GET /api/mp/agents/sync
 *
 * 只**报告**盘库差异，不做任何写入。
 * 对账结果要人看过再决定动作，自动建/自动删都太危险
 * （自动建会在有人试跑新 group 时凭空发令牌；自动删会在目录被临时挪走时废掉正常令牌）。
 */
router.get('/agents/sync', requireScope('read'), (_req, res) => {
  const diff = syncStatus();
  mpOk(res, {
    ...diff,
    hint:
      'discovered 里的 agent 可以用 POST /agents/:folder/token 分配；' +
      'orphaned 建议先确认目录是否真的没了，再决定是否标记废弃',
  });
});

/** POST /api/mp/agents/sync —— 把磁盘上消失的 group 标记为 orphan（不删记录） */
router.post('/agents/sync', requireSupervisor, requireScope('admin'), (req, res) => {
  const orphaned = markOrphans();
  writeOpLog({
    actor: actorOf(req),
    actorType: 'user',
    action: 'agent.sync.orphan',
    detail: { orphaned },
    ip: mpClientIp(req),
  });
  mpOk(res, { orphaned });
});

// ============================================================
// 全局默认地址
// ============================================================

/**
 * GET /api/mp/agents/settings
 *
 * 读全局默认地址，以及**哪些 agent 在用它**（哪些单独配过）。
 */
router.get('/agents/settings', requireScope('read'), (_req, res) => {
  const globalBase = globalAgentApiBase();
  const folders = scanGroupFolders();

  const following: { folder: string; agentName: string }[] = [];
  const overridden: { folder: string; agentName: string; apiBase: string }[] = [];

  for (const f of folders) {
    const row = findTokenByFolder(f.folder);
    // 库里有 api_base 就算单独配过；没有就是跟着全局走
    if (row?.api_base) {
      overridden.push({
        folder: f.folder,
        agentName: row.agent_name,
        apiBase: row.api_base,
      });
    } else {
      following.push({ folder: f.folder, agentName: row?.agent_name ?? f.folder });
    }
  }

  mpOk(res, {
    /** 所有没单独配置的 agent 连这个地址 */
    agentApiBase: globalBase,
    /** 这个值是从哪来的：数据库设置 / 环境变量 */
    source: getSetting(SETTING_AGENT_API_BASE) ? 'setting' : 'env',
    envValue: config.mp.agentApiBase,
    followingCount: following.length,
    overriddenCount: overridden.length,
    following,
    overridden,
    note:
      '改这里会**批量重写**所有"跟着全局走"的 agent 的 .env；' +
      '单独配过地址的 agent 不受影响（要改它们用 PUT /agents/:folder/config）',
  });
});

/**
 * PUT /api/mp/agents/settings
 * body: { agentApiBase }
 *
 * 改全局默认地址 → **批量重写所有跟着全局走的 agent 的 .env**。
 *
 * ⚠️ 只有主管及以上能改（requireSupervisor）。
 */
router.put('/agents/settings', requireSupervisor, requireScope('admin'), (req, res) => {
  const body = req.body ?? {};
  const v = validateApiBase(String(body.agentApiBase ?? ''));
  if (v.ok === false) {
    mpBad(res, v.error);
    return;
  }

  const prev = globalAgentApiBase();
  setSetting(SETTING_AGENT_API_BASE, v.value, actorOf(req));

  // ==========================================================
  // 批量重写"跟着全局走"的 agent
  // ==========================================================
  //   判据（两者取其一，且都必须**没有**自己的 api_base）：
  //     · 库里的 api_base 为空 → 它本来就是跟着全局走
  //     · .env 里的值 == 旧的全局值 → 说明它只是在跟随，不是人特意配的
  //
  //   这样"改全局"就能真正管到那批 agent，
  //   而被人单独配过地址的 agent **原样不动**。
  const folders = scanGroupFolders();
  const updated: string[] = [];
  const skippedOverridden: string[] = [];
  const failed: { folder: string; error: string }[] = [];

  for (const f of folders) {
    const row = findTokenByFolder(f.folder);

    // 单独配过 → 不动
    if (row?.api_base) {
      skippedOverridden.push(f.folder);
      continue;
    }
    // .env 里的值和旧全局值不同 → 有人在文件里手工改过，也不动
    if (f.envApiBase && f.envApiBase !== prev) {
      skippedOverridden.push(f.folder);
      continue;
    }
    // 没有 .env 的 group 等分配令牌时再写；这里不动
    if (!f.hasEnv) continue;

    try {
      updateEnvFile(
        path.join(config.mp.agentGroupsDir, f.folder, '.env'),
        { MP_API_BASE: v.value },
        { backup: false },
      );
      updated.push(f.folder);
    } catch (err) {
      failed.push({ folder: f.folder, error: String(err) });
    }
  }

  writeOpLog({
    actor: actorOf(req),
    actorType: 'user',
    action: 'agent.settings.update',
    entity: 'setting',
    entityId: SETTING_AGENT_API_BASE,
    detail: { from: prev, to: v.value, updated, skippedOverridden, failed },
    ip: mpClientIp(req),
  });

  mpOk(res, {
    agentApiBase: v.value,
    previous: prev,
    /** 跟着改了 .env 的 agent */
    updated,
    /** 单独配过、原样不动的 agent */
    skippedOverridden,
    failed,
    note: 'skill 脚本运行时现读 .env，改完即时生效，不用重启容器',
  });
});

// ============================================================
// 分配 / 轮换 / 吊销
// ============================================================

/**
 * POST /api/mp/agents/:folder/token
 * body: { agentName?, scope?, rotate? }
 *
 * 给一个 group 生成令牌并**写入它的 .env**。
 *
 * ⚠️ 必须 requireConsoleSession —— 只有"人"能发令牌。
 */
router.post('/agents/:folder/token', requireSupervisor, requireScope('admin'), (req, res) => {
  const folder = pathParam(req, 'folder');
  const body = req.body ?? {};

  const scope = optStr(body.scope) as MpScope | null;
  if (scope && !['read', 'write', 'admin'].includes(scope)) {
    mpBad(res, 'scope 只能是 read / write / admin');
    return;
  }

  const r = assignToken({
    folder,
    agentName: body.agentName,
    scope: scope ?? undefined,
    // 可按 agent 单独指定它连中台的地址（不传用全局默认）
    apiBase: optStr(body.apiBase) ?? undefined,
    actor: actorOf(req),
    rotate: !!body.rotate,
  });

  if ('error' in r) {
    if (r.status === 404) mpNotFound(res, r.error);
    else if (r.status === 400) mpBad(res, r.error);
    else mpConflict(res, r.error);
    return;
  }

  // 明文令牌**故意不回显** —— 它已经写进 .env，要看就去 cat 那个文件。
  // 接口回显等于令牌在网络和日志里多走一遍，没有必要。
  mpOk(res, {
    ...r,
    tokenWrittenTo: `${config.mp.agentGroupsDir}/${folder}/.env`,
    containerPath: '/workspace/group/.env',
    plaintextReturned: false,
    /** agent 会连这个地址（可用 PUT /agents/:folder/config 改） */
    apiBase: r.apiBase,
    readItBy: `grep '^MP_AGENT_TOKEN=' ${config.mp.agentGroupsDir}/${folder}/.env`,
  });
});

/**
 * POST /api/mp/agents/:folder/revoke
 *
 * 同时清库和清 .env —— 只做一个都会留下"看起来还能用"的令牌。
 */
router.post('/agents/:folder/revoke', requireSupervisor, requireScope('admin'), (req, res) => {
  const r = revokeToken({ folder: pathParam(req, 'folder'), actor: actorOf(req) });
  if (r.ok === false) {
    if (r.status === 404) mpNotFound(res, r.error!);
    else mpBad(res, r.error!);
    return;
  }
  mpOk(res, { revoked: pathParam(req, 'folder') });
});

/**
 * POST /api/mp/agents/rotate-all
 *
 * 一键轮换全部 agent 的令牌 —— 令牌泄漏应急用。
 * 逐个写 .env，最后统一报告成功/失败清单。
 */
router.post('/agents/rotate-all', requireSupervisor, requireScope('admin'), (req, res) => {
  const folders = scanGroupFolders().filter((f) => f.folder !== 'global');
  const results: { folder: string; ok: boolean; error?: string }[] = [];

  for (const f of folders) {
    const r = assignToken({
      folder: f.folder,
      actor: actorOf(req),
      rotate: true,
    });
    if ('error' in r) results.push({ folder: f.folder, ok: false, error: r.error });
    else results.push({ folder: f.folder, ok: true });
  }

  writeOpLog({
    actor: actorOf(req),
    actorType: 'user',
    action: 'agent.token.rotate_all',
    detail: { total: folders.length, failed: results.filter((r) => !r.ok).length },
    ip: mpClientIp(req),
  });

  mpOk(res, {
    total: folders.length,
    succeeded: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    results,
    restartRequired: false,
    note: 'skill 脚本运行时现读 .env，所以轮换即时生效，不需要重启容器',
  });
});

// ============================================================
// 配置
// ============================================================

/** GET /api/mp/agents/:folder/config */
router.get('/agents/:folder/config', requireScope('read'), (req, res) => {
  const row = findTokenByFolder(pathParam(req, 'folder'));
  const env = scanGroupFolders().find((f) => f.folder === pathParam(req, 'folder'));
  if (!row && !env) {
    mpNotFound(res, '该 agent 不存在');
    return;
  }
  mpOk(res, {
    folder: pathParam(req, 'folder'),
    agentName: row?.agent_name ?? env?.envAgentName ?? pathParam(req, 'folder'),
    scope: row?.scope ?? env?.envScope ?? null,
    status: row?.status ?? 'none',
    apiBase: env?.envApiBase ?? globalAgentApiBase(),
    envHasToken: env?.hasToken ?? false,
    lastUsedAt: row?.last_used_at ?? null,
    useCount: row?.use_count ?? 0,
  });
});

/**
 * PUT /api/mp/agents/:folder/config
 * body: { agentName?, scope?, apiBase? }
 *
 * 改身份标签 / 权限档位 / API 地址。
 * 改这些不需要换令牌（令牌本身不动），但要重写 .env 因为它们也在里面。
 */
router.put('/agents/:folder/config', requireSupervisor, requireScope('admin'), (req, res) => {
  const folder = pathParam(req, 'folder');
  const body = req.body ?? {};

  const scope = optStr(body.scope) as MpScope | null;
  if (scope && !['read', 'write', 'admin'].includes(scope)) {
    mpBad(res, 'scope 只能是 read / write / admin');
    return;
  }

  const row = findTokenByFolder(folder);
  const agentName = reqStr(body.agentName) ?? row?.agent_name ?? folder;
  const nextScope = scope ?? row?.scope ?? 'write';
  // apiBase：显式传入（可改）→ 交给 assignToken 校验并写入该 agent 的 .env
  const apiBase = optStr(body.apiBase);

  // 用 assignToken 的"不轮换"分支重写 .env，令牌保持不变
  const r = assignToken({
    folder,
    agentName,
    scope: nextScope,
    apiBase: apiBase ?? undefined,
    actor: actorOf(req),
    rotate: false,
  });

  if ('error' in r) {
    if (r.status === 404) mpNotFound(res, r.error);
    else if (r.status === 400) mpBad(res, r.error);
    else mpConflict(res, r.error);
    return;
  }

  writeOpLog({
    actor: actorOf(req),
    actorType: 'user',
    action: 'agent.config.update',
    entity: 'agent_token',
    entityId: folder,
    detail: { agentName, scope: nextScope, apiBase: r.apiBase },
    ip: mpClientIp(req),
  });

  mpOk(res, {
    folder,
    agentName: r.agentName,
    scope: r.scope,
    /** agent 现在会连这个地址 */
    apiBase: r.apiBase,
    envUpdated: r.env,
    note: '地址已写进该 agent 的 .env，skill 脚本运行时现读即可生效，不用重启',
  });
});

/** GET /api/mp/agents/:folder/status —— 该 agent 是否连过中台 */
router.get('/agents/:folder/status', requireScope('read'), (req, res) => {
  const row = findTokenByFolder(pathParam(req, 'folder'));
  if (!row) {
    mpNotFound(res, '该 agent 没有令牌记录');
    return;
  }

  const recentCalls = getAccountDb()
    .prepare(
      `SELECT action, entity, entity_id, created_at
         FROM mp_op_log
        WHERE actor = ?
        ORDER BY created_at DESC LIMIT 20`,
    )
    .all(row.agent_name) as {
    action: string;
    entity: string | null;
    entity_id: string | null;
    created_at: number;
  }[];

  mpOk(res, {
    folder: row.folder,
    agentName: row.agent_name,
    status: row.status,
    lastUsedAt: row.last_used_at,
    useCount: row.use_count,
    /** 从未被使用过 → 可能 .env 没写进去、或 agent 没重启、或压根没接上 */
    neverUsed: !row.last_used_at,
    recentCalls,
  });
});

export default router;
