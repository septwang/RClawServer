/**
 * ============================================================
 * routes/mp-observability.ts - 可观测性：自省 / 修订 / 回滚 / 日志 / 自检
 * ============================================================
 *
 * 挂载：/api/mp
 *
 * ============================================================
 * 这个文件解决的核心问题
 * ============================================================
 *   需求原话："给 agent 一个完整的可观测理解的整体操作，需要什么他自己会调用接口"
 *
 *   所以这里不只是给人看的报表，更是**给 agent 自省用**的：
 *     GET  /me             我是谁、能干什么、现在几点、有哪些能力
 *     GET  /time           服务端时间（agent 算"今天"必须问它，不能自己猜）
 *     GET  /revisions      库存改动史（"刚才那笔是谁改的"）
 *     POST /revisions/:id/rollback   撤掉一次错误改动
 *     GET  /op-logs        全部操作留痕
 *     GET  /health/detail  数据自检（孤儿批次、负库存、未配换算的 SKU…）
 *     GET  /stats          规模统计
 */

import { Router } from 'express';
import fs from 'fs';
import path from 'path';
import type { Request } from 'express';

import { config } from '../config.js';
import { canSeePrice, canSeeProfit } from '../mp-agent.js';
import { getDb } from '../db.js';
import { getAccountDb } from '../account-db.js';
import { requireScope, requireSupervisor, requireApi, requireAdminAccount } from '../mp-agent.js';
import {
  mpOk,
  mpBad,
  mpNotFound,
  mpConflict,
  mpClientIp,
  writeOpLog,
  parsePage,
  pathParam,
  optStr,
  today,
  localDate,
  startOfDay,
  endOfDay,
} from '../mp-common.js';
import { listOpLogs } from '../op-log.js';

const router = Router();

function actorOf(req: Request): string {
  return req.mp?.name ?? 'unknown';
}

// ============================================================
// 自省
// ============================================================

/**
 * GET /api/mp/me
 *
 * agent 第一件事就该调它：我是什么身份、什么权限、中台时间、有哪些能力。
 * 把这些写进接口而不是让 agent 去猜（或去读文档），
 * 是"给 agent 足够的情况"这个定位的直接体现。
 */
router.get('/me', requireScope('read'), (req, res) => {
  const p = req.mp!;

  mpOk(res, {
    identity: {
      kind: p.kind,
      /** agent 的 group 文件夹名；中台登录账号为 null */
      folder: p.folder,
      name: p.name,
      scope: p.scope,
    },
    server: {
      /** agent 算"今天/本周"必须用这个，不能自己猜 */
      now: Date.now(),
      nowIso: new Date().toISOString(),
      /** 本地日（所有 orderDate / deliveryDate 都按这个口径） */
      localDate: today(),
      timezone: config.mp.tz,
    },
    // 这个人/agent 能看到多少"钱"：前端据此决定要不要显示
    // 应收/成本/毛利那几列（看不到就别画出来，别显示一个"—"占位）
    visibility: {
      price: canSeePrice(p),
      profit: canSeeProfit(p),
    },
    // ==========================================================
    // 能力清单（基座版）
    // ==========================================================
    //   基座本身没有业务接口，所以这里只列"身份 / 时间 / 审计"这几条。
    //   具体产品（比如菜场）在这套基座上加了什么接口，由它自己的版本补。
    capabilities: {
      /** 这个身份能自己调的接口 */
      mine: [
        'GET  /api/mp/me       你的身份 + 服务器时间 + 能看到哪些字段',
        'GET  /api/mp/time     服务器时间 / 本地日（算日期用它，别自己猜）',
        'GET  /api/mp/op-logs  操作审计（你做过什么）',
      ],
      /** 只能在中台由人操作的接口（agent 调用一律 403） */
      humanOnly: [
        'POST /api/mp/agents/:folder/token     分配/轮换 agent 令牌',
        'POST /api/mp/agents/:folder/revoke    吊销令牌',
        'POST /api/mp/agents/rotate-all        一键全轮换',
        'PUT  /api/mp/agents/:folder/config    改 agent 身份/权限/地址',
        'GET/PUT /api/mp/agents/settings       全局默认地址',
      ],
      /** 只有公司管理员及以上能用 */
      adminOnly: [
        'POST /api/mp/backup   在线备份账号库',
        'GET  /api/mp/backup   看备份列表',
      ],
      rule:
        '你（agent）的身份来自令牌，权限来自令牌所属账号。' +
        '**日期由你自己算好传进来**（中台只是接收数据，不替你算日期）。' +
        '令牌、配置这类"人对系统的支配"在中台做，需要时去告诉人，不要自己试。',
    },
    /** 一句话提醒 */
    guardrails: [
      '所有写操作都带 externalId，防止重试重复入账',
      '名字有歧义时问人，不要猜',
    ],
  });
});

/** GET /api/mp/time —— 单独的时间接口（比 /me 轻，agent 频繁用） */
router.get('/time', requireScope('read'), (_req, res) => {
  mpOk(res, {
    now: Date.now(),
    nowIso: new Date().toISOString(),
    localDate: today(),
    timezone: config.mp.tz,
    /** 当天的起止时间戳，方便 agent 查"今天" */
    todayStart: startOfLocalDay(today()),
    todayEnd: startOfLocalDay(today()) + 86_400_000 - 1,
  });
});

function startOfLocalDay(date: string): number {
  const [y, m, d] = date.split('-').map(Number);
  // Asia/Shanghai = UTC+8；用 Date.UTC 反推本地零点
  return Date.UTC(y, m - 1, d, 0, 0, 0) - 8 * 3600_000;
}

// ============================================================
// 操作日志
// ============================================================

/**
 * GET /api/mp/op-logs?actor=&action=&entity=&from=&to=&page=
 *
 * `action` 支持**前缀匹配**：传 `stock.` 能查到所有库存相关操作。
 */
router.get('/op-logs', requireApi('GET /op-logs'), requireScope('read'), (req, res) => {
  const page = parsePage(req);
  const r = listOpLogs({
    actor: optStr(req.query.actor),
    action: optStr(req.query.action),
    entity: optStr(req.query.entity),
    entityId: optStr(req.query.entityId),
    from: req.query.from ? Number(req.query.from) : null,
    to: req.query.to ? Number(req.query.to) : null,
    limit: page.limit,
    offset: page.offset,
  });
  mpOk(res, { ...r, page: page.page, limit: page.limit });
});

// ============================================================
// 在线备份（生产必须）
// ============================================================

/**
 * POST /api/mp/backup
 *
 * **在线安全备份** —— 运行中也能做，不用停服务。
 *
 * ============================================================
 * 为什么不能直接 `cp console.db`
 * ============================================================
 *   SQLite 开了 WAL 模式后，一个新提交的数据**可能还在 console.db-wal 里**，
 *   没写回主库。这时 `cp console.db` 会拿到一个**看起来正常、但缺数据**的库 ——
 *   而且**不报错**，等到恢复时才发现少了订单。
 *
 *   用 `VACUUM INTO` 就没有这个问题：SQLite 会在事务里把**一致快照**
 *   写成一个全新的单文件库（自动包含 WAL 里的内容），
 *   运行中调用也安全。同时它顺带压缩碎片，产物通常更小。
 *
 * 产物路径：`<STORE_DIR>/backups/console-YYYYMMDD-HHMMSS.db`
 * 保留最近 `keep` 个（默认 14），更早的自动删掉。
 */
router.post('/backup', requireScope('write'), requireAdminAccount(), (req, res) => {
  const keep = Math.min(Math.max(Number(req.body?.keep) || 14, 1), 365);
  const dir = path.join(config.storeDir, 'backups');

  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (err) {
    mpBad(res, `建不了备份目录 ${dir}：${String(err)}`);
    return;
  }

  const stamp = new Date()
    .toISOString()
    .replace(/[-:T]/g, '')
    .slice(0, 14); // YYYYMMDDHHMMSS
  // 基座只有一个库：账号库（账号 + 令牌 + 设置 + 审计 + 公司）
  const file = path.join(dir, `users-${stamp}.db`);

  try {
    // ⚠️ VACUUM INTO 的路径要转义单引号（路径里可能有）
    getAccountDb().exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  } catch (err) {
    mpBad(res, `备份失败：${String(err)}`);
    return;
  }

  // 清理旧备份（只按文件名前缀匹配，绝不误删别的文件）
  const removed: string[] = [];
  try {
    const all = fs
      .readdirSync(dir)
      .filter((f) => /^users-\d{14}\.db$/.test(f))
      .sort(); // 时间戳命名 → 字典序即时间序
    for (const f of all.slice(0, Math.max(0, all.length - keep))) {
      fs.unlinkSync(path.join(dir, f));
      removed.push(f);
    }
  } catch {
    /* 清理失败不影响备份本身 */
  }

  const size = fs.statSync(file).size;
  writeOpLog({
    actor: actorOf(req),
    actorType: 'user',
    action: 'db.backup',
    entity: 'backup',
    entityId: file,
    detail: { sizeBytes: size, keep, removed },
    ip: mpClientIp(req),
  });

  mpOk(res, {
    file,
    sizeBytes: size,
    sizeMB: Math.round((size / 1024 / 1024) * 100) / 100,
    removedOld: removed,
    keep,
    note:
      '这是用 VACUUM INTO 做的一致性快照（含 WAL 里未落盘的数据），运行中做也安全。' +
      '**不要用 cp console.db 手动备份** —— 那样会漏掉 WAL 里的新数据，而且不报错。',
  });
});

/**
 * GET /api/mp/backup
 *
 * 看备份目录里有哪些备份、多大、最后一次是什么时候。
 */
router.get('/backup', requireScope('read'), requireAdminAccount(), (_req, res) => {
  const dir = path.join(config.storeDir, 'backups');
  let files: { name: string; sizeBytes: number; createdAt: number }[] = [];
  try {
    files = fs
      .readdirSync(dir)
      .filter((f) => /^users-\d{14}\.db$/.test(f))
      .map((f) => {
        const st = fs.statSync(path.join(dir, f));
        return { name: f, sizeBytes: st.size, createdAt: st.mtimeMs };
      })
      .sort((a, b) => b.createdAt - a.createdAt);
  } catch {
    /* 目录不存在 = 还没备份过 */
  }

  // WAL 大小也报出来 —— 它大说明有很多数据还没落盘
  let walBytes = 0;
  try {
    walBytes = fs.statSync(path.join(config.storeDir, 'console.db-wal')).size;
  } catch {
    /* 没有 WAL 文件 */
  }

  mpOk(res, {
    backupDir: dir,
    count: files.length,
    totalBytes: files.reduce((a, f) => a + f.sizeBytes, 0),
    latest: files[0] ?? null,
    items: files.slice(0, 50),
    /** WAL 多大 —— 越大说明越多数据只在 WAL 里，越需要尽快备份 */
    walSizeBytes: walBytes,
    note: files.length
      ? `最近一次备份：${files[0].name}`
      : '还没有备份过。建议每天收工后做一次（POST /api/mp/backup）。',
  });
});

// ============================================================
// 数据自检
// ============================================================



// ============================================================
// 规模统计
// ============================================================



export default router;
