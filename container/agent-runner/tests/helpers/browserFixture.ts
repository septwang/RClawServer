#!/usr/bin/env node
/**
 * ============================================================
 * tests/helpers/browserFixture.ts —— 浏览器测试夹具地址解析
 * ============================================================
 *
 * 背景（很容易踩错，所以单独一个文件讲清楚）：
 *   · Chrome 由【宿主】上的 BrowserIpcMcpService 拉起
 *   · 测试代码跑在【容器】里，经文件 IPC 发请求
 *   → 服务器地址必须是"宿主对容器的可达地址"，不能是 127.0.0.1
 *
 * 解析顺序：
 *   1. BROWSER_TEST_BASE_URL（宿主 run-agent-tests-live.sh 注入，最优先）
 *   2. 容器内 /etc/resolv.conf 的第一个 nameserver = 宿主在虚拟网桥上的地址
 *      （Apple container 实测：nameserver 192.168.64.1 = 宿主，可直连）
 *   3. 兜底 http://127.0.0.1:<port>（非容器直跑时可用）
 *
 * 端口：BROWSER_TEST_PORT，默认 18099（与 localPageServer.mjs 一致）。
 *
 * ============================================================
 */

import fs from 'fs';

export const BROWSER_TEST_PORT: number = Number(process.env.BROWSER_TEST_PORT || 18099);

function hostFromResolvConf(): string | null {
  try {
    const txt = fs.readFileSync('/etc/resolv.conf', 'utf-8');
    for (const line of txt.split('\n')) {
      const m = /^\s*nameserver\s+(\S+)/.exec(line);
      if (m) return m[1];
    }
  } catch {
    // 非 Linux / 无 resolv.conf → 交给下一档
  }
  return null;
}

function resolveBaseUrl(): string {
  const injected = process.env.BROWSER_TEST_BASE_URL;
  if (injected) return injected.replace(/\/+$/, '');

  const host = hostFromResolvConf();
  if (host) return `http://${host}:${BROWSER_TEST_PORT}`;

  return `http://127.0.0.1:${BROWSER_TEST_PORT}`;
}

/** 本地夹具页面的基地址，例如 http://192.168.64.1:18099 */
export const BROWSER_TEST_BASE_URL: string = resolveBaseUrl();

/** 夹具主页面（点击 / 输入 / 滚动 都在这一页上做） */
export const FIXTURE_PAGE_URL: string = `${BROWSER_TEST_BASE_URL}/browser-page.html`;

/**
 * 先把页面拉一次，确认容器 → 宿主静态服务器是通的。
 * 通了才真跑浏览器用例；不通就 skipIf 跳过，跳过原因明确（不是假装通过）。
 */
export async function fixturePageReachable(timeoutMs = 4000): Promise<boolean> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(FIXTURE_PAGE_URL, { signal: ctrl.signal });
    if (!res.ok) return false;
    const body = await res.text();
    return body.includes('RClaw Browser Test Page');
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
