#!/usr/bin/env node
/**
 * ============================================================
 * 本地静态页面服务器（测试侧夹具）
 * ============================================================
 *
 * 为什么需要它：
 *   浏览器测试要"真的操作一个页面"（点击 / 输入 / 滚动 / 快照 / 错误路径）。
 *   用外网 example.com 有三个问题：
 *     1. 断言不到 DOM 变化（我们不能改 example.com）
 *     2. 断网 / 代理 / 证书环境会直接失败
 *     3. 每次跑都依赖外网，不可复现
 *
 *   所以起一个本地 http 服务，把 tests/fixtures/ 下的静态页发出去。
 *
 * ⚠️ 谁在访问这个服务器？
 *   浏览器跑在【宿主】上（BrowserIpcMcpService → playwright-mcp → Chrome），
 *   测试代码跑在【容器】里。所以：
 *     · 服务器必须绑 0.0.0.0，不能只绑 127.0.0.1
 *     · 容器里拿 URL 时要指向【宿主的可达 IP】：不能是 127.0.0.1
 *       （= 容器自己）。见 tests/helpers/browserFixture.ts 的解析逻辑。
 *
 * 用法：
 *   node tests/helpers/localPageServer.mjs [port]
 *   PORT=18099 node tests/helpers/localPageServer.mjs
 *   打印一行 "BROWSER_TEST_BASE_URL=http://<ip>:<port>" 方便宿主脚本抓取
 *
 * ============================================================
 */

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_DIR = path.resolve(HERE, '..', 'fixtures');

/**
 * playwright-mcp 的"产物目录"（截图 / PDF 真正落盘的地方）。
 *
 * ⚠️ 为什么要把它也服务出来：
 *   BrowserIpcMcpService 起 cli.js 时把 cwd 设成了 cli.js 所在目录
 *   （ipc/handlers.py: cwd=str(mcp_cli.parent)），而 playwright-mcp 会把
 *   browser_pdf_save / browser_take_screenshot 的产物写到 clientWorkspace
 *   （= 那个 cwd）。产物落在【宿主】盘上，容器里的测试根本看不到它。
 *   于是这里额外把它只读地挂在 /__mcp_out/* 下：
 *   测试就能把产物拉回来验"真的落盘了、大小 > 0、魔数对"，
 *   而不是只断言"返回里有一个链接"。
 *
 *   仓库布局：<repo>/browser-mcp-server/playwright-mcp-main/packages/playwright-mcp
 *   HERE      = <repo>/container/agent-runner/tests/helpers
 */
const MCP_OUT_DIR = path.resolve(
  process.env.MCP_OUT_DIR ||
    path.join(
      HERE, '..', '..', '..', '..',
      'browser-mcp-server', 'playwright-mcp-main', 'packages', 'playwright-mcp'
    )
);
const MCP_OUT_PREFIX = '/__mcp_out/';

const PORT = Number(process.argv[2] || process.env.PORT || 18099);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.pdf': 'application/pdf',
};

function hostIPv4() {
  const ifaces = os.networkInterfaces();
  const candidates = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      candidates.push({ name, address: a.address });
    }
  }
  // 优先常见的有线/无线网卡（en0/en1），容器经虚拟网桥也能直达宿主 LAN IP
  candidates.sort((x, y) => (x.name.startsWith('en') ? -1 : 0) - (y.name.startsWith('en') ? -1 : 0));
  return candidates.length ? candidates[0].address : '127.0.0.1';
}

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);

  // 两条路由：
  //   /__mcp_out/<file>  → playwright-mcp 的产物目录（PDF/截图落盘处）
  //   其它               → tests/fixtures/ 静态页
  let root = FIXTURE_DIR;
  let rel = urlPath === '/' ? '/browser-page.html' : urlPath;
  if (rel.startsWith(MCP_OUT_PREFIX)) {
    root = MCP_OUT_DIR;
    rel = '/' + rel.slice(MCP_OUT_PREFIX.length);
  }

  // 目录穿越保护：解析后必须仍在对应根目录内
  const target = path.resolve(root, '.' + rel);
  if (!target.startsWith(root)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  fs.readFile(target, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found: ' + rel);
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(target)] || 'application/octet-stream',
      'cache-control': 'no-store',
    });
    res.end(data);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`BROWSER_TEST_BASE_URL=http://${hostIPv4()}:${PORT}`);
  console.log(`[localPageServer] fixtures=${FIXTURE_DIR} listening 0.0.0.0:${PORT}`);
  console.log(`[localPageServer] mcp artifacts=${MCP_OUT_DIR} at ${MCP_OUT_PREFIX}`);
});
