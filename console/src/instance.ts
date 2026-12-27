/**
 * ============================================================
 * instance.ts - RClaw 实例的状态探测与重启
 * ============================================================
 *
 * 中台是独立进程，RClaw 主程序是另一个进程。这个模块负责：
 *   1. 探测 RClaw 主程序活着没有（端口 + /health）
 *   2. 探测两个模型服务（embedding / vision）活着没有
 *   3. 通过项目根目录的 stop.sh + start.sh 重启实例
 *
 * ============================================================
 * ⚠️ 命名撞车问题（已处理，但要知道）
 * ============================================================
 *   stop.sh / start.sh 都用 `pgrep -f "dist/index.js"` 找 RClaw 主程序。
 *   而中台**最开始**也叫 dist/index.js —— 结果：
 *     stop.sh 会把中台自己杀掉
 *     start.sh 会误以为 RClaw 已在运行而直接跳过
 *   所以中台入口已改名为 dist/server.js（见 package.json）。
 *   如果你以后改回 index.js，重启功能会立刻坏掉。
 *
 * ============================================================
 * ⚠️ 重启是"发射后不管"
 * ============================================================
 *   stop.sh 会杀掉 RClaw，期间中台的这次 HTTP 请求本来可以正常返回，
 *   但为了不让重启流程被中台自身的生命周期影响，这里用
 *   detached + unref 把 stop.sh + start.sh 甩到独立进程组里跑，
 *   输出重定向到 logs/console-restart-<时间戳>.log。
 *   前端随后轮询 /api/instance/status 看结果，并可以拉日志。
 */

import fs from 'fs';
import path from 'path';
import net from 'net';
import { execFile } from 'child_process';
import { spawn } from 'child_process';

import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { getInstanceEnvValue } from './instanceEnv.js';

const ROOT = config.paths.projectRoot;

/** RClaw 主程序内部端口 */
const PORT_HTTP = 3001; // 内部 HTTP
const PORT_TUNNEL = 3000; // 对外隧道
const PORT_WS = 3004; // WebSocket

// ============================================================
// 探测工具
// ============================================================

/** TCP 端口是否有人监听 */
function probePort(port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = new net.Socket();
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
    sock.connect(port, '127.0.0.1');
  });
}

/** 取 RClaw 主程序的 /health（该路由是公开的，不需要鉴权） */
async function fetchHealth(): Promise<{ ok: boolean; body: unknown }> {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2000);
    const res = await fetch(`http://127.0.0.1:${PORT_HTTP}/health`, {
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      /* 非 JSON 也无妨 */
    }
    return { ok: res.ok, body };
  } catch {
    return { ok: false, body: null };
  }
}

/**
 * pgrep -f <pattern>，返回 PID 列表；没有则空数组
 *
 * ⚠️ 踩过的坑：pattern **不能以 `-` 开头**。
 *    传 '--service-type embedding' 会被 pgrep 当成命令行选项，
 *    直接报 `illegal option -- -` 并返回非 0，
 *    于是这里静默返回空数组 —— 表现为"服务明明在跑，状态灯却不亮"。
 *    所以下面调用时一律去掉开头那两个减号。
 */
function pgrep(pattern: string): Promise<number[]> {
  if (pattern.startsWith('-')) {
    console.error(`[instance] pgrep 模式不能以 - 开头：${pattern}`);
  }
  return new Promise((resolve) => {
    execFile('pgrep', ['-f', pattern], (err, stdout) => {
      if (err) {
        resolve([]);
        return;
      }
      resolve(
        String(stdout)
          .split('\n')
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isInteger(n) && n > 0),
      );
    });
  });
}

// ============================================================
// 状态
// ============================================================

export interface InstanceStatus {
  rclaw: {
    running: boolean;
    health: unknown;
    pids: number[];
  };
  ports: {
    tunnel: boolean;
    http: boolean;
    ws: boolean;
  };
  modelServices: {
    embedding: boolean;
    vision: boolean;
  };
  /**
   * 重启所需的前置条件。
   *
   * 注：原先还有 .rclaw-installed.json / .model-downloaded.json 两项，
   * 但那两个检查已在 2026-09 从 start.sh 中移除（云端版本就不需要下载本地模型），
   * 所以这里也不再统计、前端也不再告警。
   */
  startGates: {
    startScript: boolean;
    stopScript: boolean;
    mainBundle: boolean;
  };
  /** 是否有实例操作（启动/停止/重启）正在进行中 */
  busy: boolean;
  lastRestartLog: string | null;
}

export async function getInstanceStatus(): Promise<InstanceStatus> {
  const [httpUp, tunnelUp, wsUp, health, mainPids, embPids, visPids] =
    await Promise.all([
      probePort(PORT_HTTP),
      probePort(PORT_TUNNEL),
      probePort(PORT_WS),
      fetchHealth(),
      // 注意：中台自己是 dist/server.js，因此不会匹配到这里
      pgrep('dist/index\\.js'),
      // 去掉开头的 `--`，否则 pgrep 会把模式当选项（见 pgrep 函数注释）
      pgrep('service-type embedding'),
      pgrep('service-type vision'),
    ]);

  return {
    rclaw: {
      running: httpUp && health.ok,
      health: health.body,
      pids: mainPids,
    },
    ports: { tunnel: tunnelUp, http: httpUp, ws: wsUp },
    modelServices: {
      embedding: embPids.length > 0,
      vision: visPids.length > 0,
    },
    startGates: {
      startScript: fs.existsSync(path.join(ROOT, 'start.sh')),
      stopScript: fs.existsSync(path.join(ROOT, 'stop.sh')),
      mainBundle: fs.existsSync(path.join(ROOT, 'dist', 'index.js')),
    },
    busy: actionState.running,
    lastRestartLog: actionState.logFile ?? findLatestRestartLog(),
  };
}

// ============================================================
// 重启
// ============================================================

const actionState: { running: boolean; logFile: string | null } = {
  running: false,
  logFile: null,
};

export type InstanceAction = 'stop' | 'start' | 'restart';

/** 每个动作对应的 shell 片段与说明 */
const ACTION_SPEC: Record<
  InstanceAction,
  { label: string; steps: string[] }
> = {
  stop: {
    label: '停止',
    steps: ['echo "[console] 执行 ./stop.sh"', './stop.sh 2>&1', 'echo "[console] stop.sh 退出码: $?"'],
  },
  start: {
    label: '启动',
    steps: ['echo "[console] 执行 ./start.sh"', './start.sh 2>&1', 'echo "[console] start.sh 退出码: $?"'],
  },
  restart: {
    label: '重启',
    steps: [
      'echo "[console] 第 1 步：./stop.sh"',
      './stop.sh 2>&1',
      'echo "[console] stop.sh 退出码: $?"',
      'sleep 2',
      'echo ""',
      'echo "[console] 第 2 步：./start.sh"',
      './start.sh 2>&1',
      'echo "[console] start.sh 退出码: $?"',
    ],
  },
};

/**
 * 执行一个实例操作（启动 / 停止 / 重启）
 *
 * 关键点：
 *   - detached: true + unref()：让这个 shell 脱离中台的进程组，
 *     中台即使被误杀也不影响操作走完
 *   - 输出重定向到日志文件：前端可以拉出来看，失败原因一目了然
 *   - 同一时刻只允许一个操作（否则 stop 和 start 会互相踩）
 */
export function runInstanceAction(
  action: InstanceAction,
): { ok: boolean; logFile: string; error?: string } {
  if (actionState.running) {
    return {
      ok: false,
      logFile: actionState.logFile ?? '',
      error: '上一次操作还在进行中，请稍候',
    };
  }

  const spec = ACTION_SPEC[action];
  if (!spec) {
    return { ok: false, logFile: '', error: `未知操作：${action}` };
  }

  const scripts: Array<[string, string]> = [
    ['stop.sh', path.join(ROOT, 'stop.sh')],
    ['start.sh', path.join(ROOT, 'start.sh')],
  ];
  // 只校验本次真正会用到的脚本：
  //   停止 只需要 stop.sh；启动 只需要 start.sh；重启 两个都要。
  const needed =
    action === 'stop' ? ['stop.sh'] : action === 'start' ? ['start.sh'] : ['stop.sh', 'start.sh'];

  for (const name of needed) {
    const full = scripts.find(([n]) => n === name)![1];
    if (!fs.existsSync(full)) {
      return { ok: false, logFile: '', error: `找不到脚本：${full}` };
    }
  }

  const logDir = path.join(ROOT, 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const logFile = path.join(logDir, `console-restart-${stamp}.log`);

  const script = [
    `echo "[console] ==== ${spec.label}开始 $(date '+%F %T') ===="`,
    ...spec.steps,
    `echo ""`,
    `echo "[console] ==== ${spec.label}流程结束 $(date '+%F %T') ===="`,
  ].join('\n');

  const fd = fs.openSync(logFile, 'a');
  let child;
  try {
    child = spawn('/bin/bash', ['-c', script], {
      cwd: ROOT,
      detached: true,
      stdio: ['ignore', fd, fd],
    });
  } catch (err) {
    fs.closeSync(fd);
    return { ok: false, logFile, error: `启动脚本失败：${String(err)}` };
  }
  fs.closeSync(fd);
  child.unref();

  actionState.running = true;
  actionState.logFile = logFile;

  // 脚本一退出就解锁，这样用户可以立刻再做下一个操作。
  const unlock = () => {
    actionState.running = false;
    if (timer) clearTimeout(timer);
  };
  let timer: NodeJS.Timeout | null = setTimeout(unlock, 120_000); // 兜底
  child.once('exit', unlock);
  child.once('error', unlock);

  return { ok: true, logFile };
}

/**
 * 读操作日志的尾部（前端用来显示失败原因）
 *
 * ⚠️ 这里按**行边界**截断，不是按字节偏移直接切。
 *    日志里有中文，按字节切会把一个 UTF-8 多字节字符劈成两半，
 *    解码出来就是乱码。先跳到偏移量之后的第一个换行符，
 *    从那里开始才是合法的 UTF-8 边界。
 */
export function readRestartLog(logFile: string | null, maxBytes = 8000): string {
  if (!logFile || !fs.existsSync(logFile)) return '';
  try {
    const size = fs.statSync(logFile).size;
    const start = Math.max(0, size - maxBytes);
    const fd = fs.openSync(logFile, 'r');
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);

    if (start === 0) return buf.toString('utf8');

    // 丢掉第一行（它可能被截断），从下一个换行符之后开始
    const firstNewline = buf.indexOf(0x0a);
    if (firstNewline === -1) return buf.toString('utf8');
    return buf.subarray(firstNewline + 1).toString('utf8');
  } catch (err) {
    return `（读取日志失败：${String(err)}）`;
  }
}

/**
 * 找磁盘上最新的一份重启日志
 *
 * 为什么需要它：`restartState.logFile` 只在内存里，
 * 中台自己重启一次就丢了 —— 而重启中台恰恰是常见操作。
 * 磁盘上的日志文件还在，所以这里兜底扫一遍 logs/ 取最新的。
 */
export function findLatestRestartLog(): string | null {
  try {
    const logDir = path.join(ROOT, 'logs');
    if (!fs.existsSync(logDir)) return null;
    const files = fs
      .readdirSync(logDir)
      .filter((f) => /^console-restart-\d+\.log$/.test(f))
      .sort(); // 文件名是时间戳，字典序即时间序
    if (files.length === 0) return null;
    return path.join(logDir, files[files.length - 1]);
  } catch {
    return null;
  }
}

/** 允许前端读取的日志白名单校验：必须是项目 logs/ 目录下的 console-restart-*.log */
export function isSafeLogPath(p: string): boolean {
  const resolved = path.resolve(p);
  const logDir = path.resolve(path.join(ROOT, 'logs'));
  return (
    resolved.startsWith(logDir + path.sep) &&
    /console-restart-[\d]+\.log$/.test(resolved)
  );
}


// ============================================================================
// 账号状态实时失效：通知主程序立即踢掉该账号的在线 WebSocket 会话
// ============================================================================

/**
 * 中台（独立进程）完成停用/删号/改密后调用。
 * 走主程序 127.0.0.1 的内部接口，用主程序 JWT_SECRET 签一个只允许
 * scope=session_revoke 的 1 分钟 token；主程序收到后从内存映射里直接踢人。
 * 这是事件回调，不是轮询。
 */
export async function revokeMainSessions(userId: string): Promise<boolean> {
    try {
        const mainSecret = getInstanceEnvValue('JWT_SECRET');
        if (!mainSecret) {
            console.error('[console] revokeMainSessions skipped: instance JWT_SECRET missing');
            return false;
        }
        const port = getInstanceEnvValue('HTTP_INTERNAL_PORT') || '3001';
        const token = jwt.sign({ scope: 'session_revoke', userId }, mainSecret, { expiresIn: '1m' });
        const r = await fetch(`http://127.0.0.1:${port}/api/internal/session-revoke`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ userId }),
            signal: AbortSignal.timeout(3000),
        });
        if (!r.ok) {
            let body = '';
            try { body = await r.text(); } catch { /* ignore */ }
            console.error('[console] revokeMainSessions failed:', r.status, body.slice(0, 200));
            return false;
        }
        return true;
    } catch (err) {
        console.error('[console] revokeMainSessions failed:', err);
        return false;
    }
}


/**
 * 停用 / 删除账号前：让主程序对名下所有 Agent 走停止按钮并等当前回合结束。
 * 必须等它返回；删除流程只能在这之后继续 stopContainer / 归档。
 */
export async function stopMainAccountAgents(userId: string): Promise<boolean> {
    try {
        const mainSecret = getInstanceEnvValue('JWT_SECRET');
        if (!mainSecret) {
            console.error('[console] stopMainAccountAgents skipped: instance JWT_SECRET missing');
            return false;
        }
        const port = getInstanceEnvValue('HTTP_INTERNAL_PORT') || '3001';
        const token = jwt.sign({ scope: 'account_stop', userId }, mainSecret, { expiresIn: '1m' });
        const r = await fetch(`http://127.0.0.1:${port}/api/internal/account-stop-agents`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ userId }),
        });
        let body: any = null;
        try { body = await r.json(); } catch { /* ignore */ }
        if (!r.ok || !body?.ok) {
            console.error('[console] stopMainAccountAgents failed:', r.status, body);
            return false;
        }
        return true;
    } catch (err) {
        console.error('[console] stopMainAccountAgents failed:', err);
        return false;
    }
}
