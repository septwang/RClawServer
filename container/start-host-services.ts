#!/usr/bin/env tsx
/**
 * ============================================================
 * container/start-host-services.ts —— 宿主侧"真实服务"启动器（测试侧脚本）
 * ============================================================
 *
 * 目的：
 *   agent-runner 容器测试里有 20 条用例需要【真实服务】：
 *     · 模型服务（embedding / vision，走 dashscope HTTP）
 *     · BrowserIpcMcpService（真实 Chrome）
 *   本脚本把它们拉起来，让容器测试经文件 IPC 真的连上。
 *
 * 为什么不能直接跑 `node dist/index.js`：
 *   1. 那会拉起整个 RClaw 主程序（WhatsApp/HTTP/DB…），测试不需要
 *   2. 我们需要控制 DATA_DIR 指向一个可丢弃的临时目录
 *
 * 为什么用一个"临时根目录 + 软链"而不是 DATA_DIR 环境变量：
 *   · initModelService/initBrowserService 自己支持 DATA_DIR（process.env），
 *     但它们 spawn 的【Python 子进程】不支持：
 *       ModelIPCService/utils/config.py  : DATA_DIR = os.getcwd()/data
 *       BrowserIpcMcpService/utils/config.py : DATA_DIR = ROOT_DIR/data（ROOT_DIR=os.getcwd()）
 *     子进程从继承的 cwd 找 data/、store/、.env、runtime/、browser-mcp-server/。
 *   · 所以做法是：造一个 <tmpRoot>，里面 data/ 是【真目录】（IPC 走这里），
 *     其余资源软链回仓库。然后 tsx 用 cwd=<tmpRoot> 启动服务。
 *
 * 用法（在仓库根目录）：
 *   npx tsx container/start-host-services.ts
 *
 * 环境变量：
 *   SERVICES_TMP_ROOT       临时根目录，默认 /tmp/rclaw-host-services
 *   SKIP_MODEL_SERVICE=1    只起浏览器服务（dashscope 不通时很有用）
 *   SKIP_BROWSER_SERVICE=1  只起模型服务
 *   BROWSER_EXTRA_ARGS      传给浏览器服务的额外参数（默认空；服务本身硬编码 --isolated）
 *   PLAYWRIGHT_BROWSERS_PATH
 *       Playwright 的浏览器注册表目录，默认 <tmpRoot>/data/pw-browsers。
 *       ⚠️ 为什么必须显式设置：默认目录是 ~/Library/Caches/ms-playwright（macOS）。
 *         Playwright 启动时会往那里写安装标记文件；如果那个目录不可写
 *         （例如被终端沙箱 / MDM / SIP 限制），launch 直接失败：
 *           Error: async initializeServer: EPERM ... ms-playwright/b/browser@<hash>
 *         指到临时目录即可绕开，且不影响"用系统 Chrome 还是自带 Chromium"的选择。
 *
 * 起好之后：
 *   <tmpRoot>/data/ipc/           ← 服务的 IPC 根（每个 jid 一个子目录）
 *   <tmpRoot>/data/ipc/_health_check/{embedding,vision,browser}/...
 *
 * 与容器的对接（见容器测试日志里的"起服务 + 跑测试"命令）：
 *   container run ... -v <tmpRoot>/data/ipc/<JID>:/workspace/ipc
 *   → 容器写 /workspace/ipc/browser/requests/x.json
 *   → 宿主 <tmpRoot>/data/ipc/<JID>/browser/requests/x.json
 *   → 服务扫到并处理，写 responses/x.json
 *
 * ============================================================
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

// 本文件是 ESM（仓库 package.json "type": "module"），没有 __dirname
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

const TMP_ROOT = process.env.SERVICES_TMP_ROOT || path.join(os.tmpdir(), 'rclaw-host-services');
const DATA_DIR = path.join(TMP_ROOT, 'data');
const JID = process.env.SERVICES_JID || 'agent-test';

const SKIP_MODEL = process.env.SKIP_MODEL_SERVICE === '1';
const SKIP_BROWSER = process.env.SKIP_BROWSER_SERVICE === '1';

log(`repo     : ${REPO_ROOT}`);
log(`tmp root : ${TMP_ROOT}`);
log(`jid      : ${JID}`);

// ============================================================
// 0. 单实例保护（不然很容易踩坑）
// ============================================================
// 两个服务实例同时轮询同一个 IPC 目录 → 两个进程都会去处理同一个请求文件，
// 两个都写 responses/<id>.tmp 再 rename，先 rename 成功的那个把 .tmp 拿走，
// 后一个就报 FileNotFoundError，容器侧看到 error 就以为用例失败。
// 所以：发现上一个 launcher 还活着就拒绝启动。
const LOCK_ENV = path.join(TMP_ROOT, 'services.env');
const ALLOW_DUPLICATE = process.env.SERVICES_ALLOW_DUPLICATE === '1';
if (!ALLOW_DUPLICATE && fs.existsSync(LOCK_ENV)) {
  const prevPid = Number(
    (/SERVICES_LAUNCHER_PID=(\d+)/.exec(fs.readFileSync(LOCK_ENV, 'utf-8')) || [])[1] || 0
  );
  if (prevPid) {
    let alive = false;
    try {
      process.kill(prevPid, 0);
      alive = true;
    } catch {
      alive = false;
    }
    if (alive) {
      log(`❌ 已有一个服务实例在跑（pid=${prevPid}, ${LOCK_ENV}）`);
      log('   两个实例会抢同一个 IPC 目录，导致响应 rename 互相打断。');
      log('   处理：kill 掉旧的，或换 SERVICES_TMP_ROOT，');
      log('   或 SERVICES_ALLOW_DUPLICATE=1 明确允许（不推荐）。');
      process.exit(9);
    }
  }
}

// ============================================================
// 1. 搭临时根目录（软链资源 + 真 data 目录）
// ============================================================
fs.mkdirSync(TMP_ROOT, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

// 每个 jid 一个 IPC 子目录（与生产 data/ipc/<folder> 完全同构）
fs.mkdirSync(path.join(DATA_DIR, 'ipc', JID, 'browser', 'requests'), { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'ipc', JID, 'browser', 'responses'), { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'ipc', JID, 'embedding', 'requests'), { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'ipc', JID, 'embedding', 'responses'), { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'ipc', JID, 'vision', 'requests'), { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'ipc', JID, 'vision', 'responses'), { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'run'), { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'logs'), { recursive: true });

// 服务运行时会从 cwd 找这些资源；软链回仓库，避免复制 300MB+
const LINKED = [
  'dist',
  'runtime',
  'store',
  'browser-mcp-server',
  'node_modules',
  'groups',
  'lancedb_template',
];
for (const name of LINKED) {
  const src = path.join(REPO_ROOT, name);
  const dst = path.join(TMP_ROOT, name);
  if (!fs.existsSync(src)) continue;
  if (fs.existsSync(dst) || fs.lstatSync(dst, { throwIfNoEntry: false })) {
    // 已存在：是软链就留着（可能指向别处 → 重建，保证指向本仓库）
    const st = fs.lstatSync(dst);
    if (st.isSymbolicLink()) fs.unlinkSync(dst);
    else continue; // 真目录（例如上次留下的 data）→ 不动
  }
  fs.symlinkSync(src, dst);
}

// .env（dashscope key 等）也要能从 cwd 读到
for (const name of ['.env', 'config.json']) {
  const src = path.join(REPO_ROOT, name);
  const dst = path.join(TMP_ROOT, name);
  if (!fs.existsSync(src)) continue;
  if (fs.lstatSync(dst, { throwIfNoEntry: false })) continue;
  fs.symlinkSync(src, dst);
}

// ============================================================
// 2. 环境变量：DATA_DIR + Playwright 浏览器注册表目录
// ============================================================
process.env.DATA_DIR = DATA_DIR;
process.env.PLAYWRIGHT_BROWSERS_PATH =
  process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(DATA_DIR, 'pw-browsers');
fs.mkdirSync(process.env.PLAYWRIGHT_BROWSERS_PATH, { recursive: true });

// ★ Playwright MCP 会在 $HOME/Library/Caches/ms-playwright/... 下写"浏览器版本标记"文件
//   （实测报错：async initializeServer: EPERM ... ms-playwright/b/browser@<hash>）。
//   在【受限环境】里 $HOME/Library/Caches 可能不可写（终端沙箱 / MDM / 只读 home），
//   那时浏览器会话起不来。指向一个可写 HOME 即可绕开，且不影响用系统 Chrome：
//   实测 HOME=/tmp/fakehome 时浏览器正常启动并成功导航。
//   生产环境 HOME 可写，本来就不需要这一步。
if (process.env.SERVICES_OVERRIDE_HOME !== '0') {
  const fakeHome = path.join(TMP_ROOT, 'home');
  fs.mkdirSync(path.join(fakeHome, 'Library', 'Caches'), { recursive: true });
  process.env.HOME = fakeHome;
  process.env.XDG_CACHE_HOME = path.join(fakeHome, 'Library', 'Caches');
  log(`HOME     : ${fakeHome} (可写；只为绕开受限环境对 ~/Library/Caches 的写保护)`);
}

// ★ 关键：把 cwd 切到临时根目录
//   initXxxService 里 spawn 的子进程【不设置 cwd】→ 继承本进程的 cwd。
//   而子进程（Python 侧）是从 cwd 找 data/ 的：
//     ModelIPCService/utils/config.py     : DATA_DIR   = os.getcwd()/data
//     BrowserIpcMcpService/utils/config.py: ROOT_DIR   = os.getcwd()
//   不切 cwd 的话，服务会去写【仓库真实的 data/】，污染生产目录
//   （实测：日志打印 IPC 基础目录 = <repo>/data/ipc）。
//   切换前先把两个二进制的绝对路径算出来，后面用绝对路径 spawn 无关紧要
//   —— initXxxService 内部用的是 path.join(process.cwd(), 'dist', ...)，
//   所以必须在 chdir 【之前】把资源软链准备好（上面已做）。
process.chdir(TMP_ROOT);
log(`cwd      : ${process.cwd()}`);

// ============================================================
// 3. 起服务（用生产自己的初始化函数，保证与线上同一条代码路径）
// ============================================================
const {
  initBrowserService,
  stopBrowserService,
} = await import(path.join(REPO_ROOT, 'src/channels/internalUtils/initBrowserService.ts'));

let stopModelService: (() => void) | null = null;

if (!SKIP_BROWSER) {
  await initBrowserService();
  log('✅ browser service ready');
}

if (!SKIP_MODEL) {
  const mod = await import(path.join(REPO_ROOT, 'src/channels/internalUtils/initModelService.ts'));
  stopModelService = mod.stopModelService;
  await mod.initModelService();
  log('✅ model service ready');
}

// ============================================================
// 4. 自检：按生产同格式发一次 health
// ============================================================
await new Promise((r) => setTimeout(r, 1000));
for (const channel of ['browser', 'embedding', 'vision']) {
  const ok = await probe(channel);
  log(`probe ${channel}: ${ok ? '✅ ok' : '❌ no response'}`);
}

log('services up; Ctrl-C to stop');
log(`IPC_DATA_DIR=${DATA_DIR}`);

// 落一份运行时信息，供测试脚本确定"宿主 IPC 目录"和"JID"
// （macOS 上 os.tmpdir() 是 /var/folders/... 而不是 /tmp，
//  写死路径一定会对不上，所以由启动器自己写出来）
const runtimeInfoPath = path.join(TMP_ROOT, 'services.env');
fs.writeFileSync(
  runtimeInfoPath,
  [
    `SERVICES_TMP_ROOT=${TMP_ROOT}`,
    `SERVICES_DATA_DIR=${DATA_DIR}`,
    `SERVICES_JID=${JID}`,
    `SERVICES_HOST_IPC_DIR=${path.join(DATA_DIR, 'ipc', JID)}`,
    `SERVICES_LAUNCHER_PID=${process.pid}`,
    '',
  ].join('\n')
);
log(`runtime info: ${runtimeInfoPath}`);

// ============================================================
// 5. 优雅退出
// ============================================================
let shuttingDown = false;
function shutdown(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  log('stopping services...');
  try {
    if (!SKIP_BROWSER) stopBrowserService();
  } catch (e) {
    log(`stopBrowserService error: ${String(e)}`);
  }
  try {
    stopModelService?.();
  } catch (e) {
    log(`stopModelService error: ${String(e)}`);
  }
  setTimeout(() => process.exit(0), 3000);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// 兜底：让进程保持存活（初始化函数返回后主程序本该继续跑别的东西）
await new Promise(() => undefined);

// ============================================================
// 工具函数
// ============================================================

function log(msg: string): void {
  process.stderr.write(`[host-services] ${msg}\n`);
}

/** 与 tests/helpers/serviceProbe.ts 完全同格式的 health 探测 */
async function probe(channel: string, waitMs = 3000): Promise<boolean> {
  const requestsDir = path.join(DATA_DIR, 'ipc', JID, channel, 'requests');
  const responsesDir = path.join(DATA_DIR, 'ipc', JID, channel, 'responses');
  fs.mkdirSync(requestsDir, { recursive: true });
  fs.mkdirSync(responsesDir, { recursive: true });

  const id = `hostprobe_${channel}_${Date.now()}`;
  const reqPath = path.join(requestsDir, `${id}.json`);
  const resPath = path.join(responsesDir, `${id}.json`);

  const payload: Record<string, unknown> = { id, type: 'health' };
  if (channel === 'browser') payload.session_id = JID;
  fs.writeFileSync(reqPath, JSON.stringify(payload, null, 2));

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(resPath)) {
      log(`  ${channel} health: ${fs.readFileSync(resPath, 'utf-8').replace(/\s+/g, ' ').slice(0, 160)}`);
      fs.rmSync(resPath, { force: true });
      fs.rmSync(reqPath, { force: true });
      return true;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  fs.rmSync(reqPath, { force: true });
  return false;
}
