/**
 * ============================================================
 * browserService 浏览器服务 IPC 测试
 * ============================================================
 *
 * 测试通过文件系统 IPC 与 BrowserIpcMcpService 通信。
 *
 * IPC 流程：
 *   1. 写入请求到 /workspace/ipc/browser/requests/
 *   2. 轮询等待 /workspace/ipc/browser/responses/ 中的响应
 *      （dist/builtin/utils/browserService.js:16，60s 超时）
 *   3. 返回结果
 *
 * ⚠️ skip 策略（用户明确说：browser 肯定没有，因为服务没启动）：
 *   · IPC 目录结构用例  → 一定跑（纯本地，不需要服务）
 *   · healthCheck / listTools / callBrowserMCPTool / close
 *                      → 需要 BrowserIpcMcpService 真在跑。
 *                        先探测（tests/helpers/serviceProbe.ts），
 *                        服务不在就 skipIf 明确跳过。
 *   原来这些用例是 try/catch 吞异常"假装通过"，实际上什么也没测。
 *
 *   手动开跑：让 BrowserIpcMcpService 在跑且能读写 /workspace/ipc/browser/，
 *   探测会自动发现并打开这些用例。
 * ============================================================
 */

import fs from 'fs-extra';
import path from 'path';
import {
  callBrowserMCPTool,
  listTools,
  close,
  healthCheck,
} from '../../dist/builtin/utils/browserService.js';
import { IPC_DIR } from '../helpers/setup';
import { probeBrowserService } from '../helpers/serviceProbe';
import { FIXTURE_PAGE_URL, fixturePageReachable } from '../helpers/browserFixture';

const BROWSER_UP: boolean = await probeBrowserService();
// 断言"真的导航成功了"需要页面可达；页面与浏览器都在宿主，
// 所以不再指向 example.com（外网依赖 + 断言不到内容）。
const PAGE_UP: boolean = BROWSER_UP ? await fixturePageReachable() : false;

// ============================================================
// IPC 目录验证（不需要服务）
// ============================================================

describe('browser IPC directory', () => {
  const browserDir = path.join(IPC_DIR, 'browser');
  const requestsDir = path.join(browserDir, 'requests');
  const responsesDir = path.join(browserDir, 'responses');

  it('should have requests directory', () => {
    expect(fs.existsSync(requestsDir)).toBe(true);
  });

  it('should have responses directory', () => {
    expect(fs.existsSync(responsesDir)).toBe(true);
  });
});

// ============================================================
// healthCheck - 浏览器服务健康检查（需要服务）
// ============================================================

describe.skipIf(!BROWSER_UP)('healthCheck [needs BrowserIpcMcpService]', () => {
  it('should return boolean', async () => {
    const result = await healthCheck();
    expect(typeof result).toBe('boolean');
  });

  it('should return true when the browser service is running', async () => {
    // 走到这里说明探测到服务在跑 → healthCheck 必须为 true
    await expect(healthCheck()).resolves.toBe(true);
  });
});

// ============================================================
// listTools - 列出可用浏览器工具（需要服务）
// ============================================================

describe.skipIf(!BROWSER_UP)('listTools [needs BrowserIpcMcpService]', () => {
  it('should return an array of tools', async () => {
    const tools = await listTools();
    expect(Array.isArray(tools)).toBe(true);
  });
});

// ============================================================
// callBrowserMCPTool - 调用浏览器 MCP 工具（需要服务）
// ============================================================

describe.skipIf(!PAGE_UP)(
  'callBrowserMCPTool [needs BrowserIpcMcpService + fixture page]',
  () => {
    it('should write request file and get a response', async () => {
      const result: any = await callBrowserMCPTool('browser_navigate', {
        url: FIXTURE_PAGE_URL,
      });
      expect(result).toBeDefined();
      // 断言真的导航到了夹具页（而不是"返回了非空"）
      expect(String(result)).toContain('RClaw Browser Test Page');
    });

    it('should remove the request file after the service answered', async () => {
      await callBrowserMCPTool('browser_navigate', { url: FIXTURE_PAGE_URL });
      const requestsDir = path.join(IPC_DIR, 'browser', 'requests');
      const files = await fs.readdir(requestsDir);
      // 服务正常应答时，请求文件会被清掉（只有超时/异常才会残留）
      expect(files.filter((f) => f.endsWith('.json'))).toEqual([]);
    });
  }
);

// ============================================================
// close - 关闭浏览器会话（需要服务）
// ============================================================

describe.skipIf(!BROWSER_UP)('close [needs BrowserIpcMcpService]', () => {
  it('should send close request without error', async () => {
    await expect(close()).resolves.toBeUndefined();
  });
});
