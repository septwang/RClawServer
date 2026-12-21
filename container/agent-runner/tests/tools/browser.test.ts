/**
 * ============================================================
 * browser 工具测试
 * ============================================================
 *
 * 职责：
 *   统一浏览器操作入口，通过 action 参数路由到具体的浏览器操作。
 *
 * 测试覆盖：
 *   1. 参数校验（空 action）—— 不需要服务
 *   2. close / list_tools / 其它 action —— 【需要 BrowserIpcMcpService 真在跑】
 *   3. 元数据验证 —— 不需要服务
 *
 * ⚠️ 关于 skip（用户明确说：browser 肯定没有，因为服务没启动）：
 *   这个工具本身几乎没有逻辑，它只是把请求写进
 *   /workspace/ipc/browser/requests/ 然后死等响应文件
 *   （dist/builtin/utils/browserService.js:16 waitForResponse，60s 超时）。
 *   容器里默认没有浏览器服务，所以：
 *     · 纯参数校验 / 元数据 → 一定跑
 *     · 需要服务的用例     → 先探测一次（tests/helpers/serviceProbe.ts），
 *                            服务不在就 skipIf 明确跳过。
 *   原来这些用例是"try/catch 吞掉异常就算过"，等于没测；现在改成
 *   要么真断言、要么明确 skip。
 *
 *   手动开跑的办法：让 BrowserIpcMcpService 真在跑，并且能读写
 *   /workspace/ipc/browser/{requests,responses}/，再跑本文件即可
 *   —— 探测会自动发现它并把 skip 的用例打开，不需要改任何开关。
 * ============================================================
 */

import { execute, metadata } from '../../dist/builtin/tools/browser/index.js';
import { callBrowserMCPTool } from '../../dist/builtin/utils/browserService.js';
import { probeBrowserService } from '../helpers/serviceProbe';
import { FIXTURE_PAGE_URL, fixturePageReachable } from '../helpers/browserFixture';

// 探测一次：服务在 → 相关用例真跑；不在 → 明确 skip（跳过原因写在 describe 标题里）
const BROWSER_UP: boolean = await probeBrowserService();
// 页面可达性：浏览器跑在【宿主】，夹具页面也跑在【宿主】；
// 容器里解析不到可达 IP 时明确跳过 —— 不再用外网 example.com
// （断网/代理环境会假失败，而且那里断言不到页面内容）。
const PAGE_UP: boolean = BROWSER_UP ? await fixturePageReachable() : false;

// ============================================================
// 参数校验（不需要浏览器服务）
// ============================================================

describe('browser - parameter validation', () => {
  // 生产文案（dist/builtin/tools/browser/index.js:27）现在是英文
  it('should throw for empty action', async () => {
    await expect(execute({ action: '' } as any)).rejects.toThrow('action parameter cannot be empty');
  });

  it('should throw for whitespace action', async () => {
    await expect(execute({ action: '   ' } as any)).rejects.toThrow('action parameter cannot be empty');
  });

  it('should throw for missing action', async () => {
    await expect(execute({} as any)).rejects.toThrow('action parameter cannot be empty');
  });
});

// ============================================================
// list_tools 操作（需要浏览器服务）
//
// 命名规则（本轮收敛为【一条】）：容器侧的 action 只要不以 "browser_" 开头，
// 就统一补上 "browser_" 前缀 —— 目标既可能是 playwright-mcp 的 MCP 工具，
// 也可能是 BrowserIpcMcpService 自己在 HANDLERS 里注册的宿主 handler，
// 两者【同名同规则】，容器侧不再为任何 action 做"裸名映射"。
//
// 上一轮的过渡方案（把 action='list_tools' 显式映射到宿主裸名
// HANDLERS['list_tools']）已删除：宿主那条 handler 已改名
//   HANDLERS['list_tools'] → HANDLERS['browser_list_tools']
// 于是
//   execute({action:'list_tools'})         → 补前缀 → browser_list_tools ✓
//   execute({action:'browser_list_tools'}) → 原样   → browser_list_tools ✓
// 两种写法走同一个宿主通道，返回 { tools: [...], count }。
//
// ⚠️ 这里【不再】用 browserService.listTools() 做断言：那个 helper 发的是旧裸名
//    type='list_tools'（宿主已无此 key，会落到 _dynamic → not found），
//    生产代码 execute() 也不再引用它。改为直接打新通道名。
// ============================================================

describe.skipIf(!BROWSER_UP)('browser - list_tools action [needs BrowserIpcMcpService]', () => {
  /** 直接打宿主新通道（= 工具补前缀后实际发出的 type），拿回工具清单 */
  const hostListTools = async (): Promise<Array<{ name: string }>> => {
    const res: any = await callBrowserMCPTool('browser_list_tools');
    return (res?.tools ?? []) as Array<{ name: string }>;
  };

  it('host channel browser_list_tools returns the MCP tool list', async () => {
    const tools = await hostListTools();
    expect(Array.isArray(tools)).toBe(true);
    expect(tools.length).toBeGreaterThan(0);
  });

  it('should include the core navigation/click/snapshot tools', async () => {
    const names: string[] = (await hostListTools()).map((t) => t.name);
    expect(names).toContain('browser_navigate');
    expect(names).toContain('browser_click');
    expect(names).toContain('browser_snapshot');
    expect(names).toContain('browser_evaluate');
  });

  it('should include the caps-gated tools (bridge now passes --caps)', async () => {
    const names: string[] = (await hostListTools()).map((t) => t.name);
    // 这些在"只传 --isolated"时根本没注册
    expect(names).toContain('browser_mouse_wheel'); // vision
    expect(names).toContain('browser_pdf_save'); // pdf
    // caps 全开 = 64 个（core 21 + 43）
    expect(names.length).toBeGreaterThanOrEqual(64);
  });

  it('execute({action:"list_tools"}) works via the unified prefix rule', async () => {
    const result: any = await execute({ action: 'list_tools' } as any);
    console.log(`[browser] execute({action:'list_tools'}) -> count=${result?.count}`);
    // 返回的就是宿主 handler 的 result：{ tools, count }
    expect(typeof result).not.toBe('string');
    expect(Array.isArray(result?.tools)).toBe(true);
    expect(result.count).toBe(result.tools.length);
    expect(result.count).toBeGreaterThanOrEqual(64);
  });

  it('execute({action:"browser_list_tools"}) is accepted too (no prefix trap)', async () => {
    // 加了前缀 / 没加前缀两种写法都必须命中同一个宿主通道
    const result: any = await execute({ action: 'browser_list_tools' } as any);
    expect(Array.isArray(result?.tools)).toBe(true);
    expect(result.count).toBe(result.tools.length);
    expect(result.count).toBeGreaterThanOrEqual(64);
  });
});

// ============================================================
// 其他 action 自动补全前缀（需要浏览器服务 + 夹具页面）
// 断言"真的导航到了那一页"，而不是"返回了非空"
// ============================================================

describe.skipIf(!PAGE_UP)(
  'browser - action prefix [needs BrowserIpcMcpService + fixture page]',
  () => {
    // 注意：生产用的参数名是 payload（不是 params）—— dist/builtin/tools/browser/index.js:4
    it('should accept action without browser_ prefix', async () => {
      const result: any = await execute({
        action: 'navigate',
        payload: { url: FIXTURE_PAGE_URL },
      } as any);
      expect(typeof result).toBe('string');
      expect(result).toContain('RClaw Browser Test Page');
    });

    it('should accept action with browser_ prefix', async () => {
      const result: any = await execute({
        action: 'browser_navigate',
        payload: { url: FIXTURE_PAGE_URL },
      } as any);
      expect(typeof result).toBe('string');
      expect(result).toContain('RClaw Browser Test Page');
    });
  }
);

// ============================================================
// close 操作（需要浏览器服务）
// ★ 放在最后：close 会销毁服务端会话，是"收尾"动作
// ============================================================

describe.skipIf(!BROWSER_UP)('browser - close action [needs BrowserIpcMcpService]', () => {
  it('should close session successfully', async () => {
    const result: any = await execute({ action: 'close' });
    expect(result.success).toBe(true);
    expect(result.message).toContain('Browser session closed');
  });

  it('should still be able to open a session afterwards', async () => {
    // close 之后再发一个请求：服务会重建 MCP 会话（懒创建），不能永久坏掉
    // （用工具自身的 action 走一遍，不再依赖 browserService.listTools 的旧通道）
    const res: any = await execute({ action: 'list_tools' } as any);
    expect(Array.isArray(res?.tools)).toBe(true);
  });
});

// ============================================================
// 元数据验证（不需要浏览器服务）
// ============================================================

describe('browser - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('browser');
  });

  it('should have action as required parameter', () => {
    const param = (metadata.parameters as any[]).find((p: any) => p.name === 'action');
    expect(param).toBeDefined();
    expect(param!.required).toBe(true);
  });

  it('should have payload as optional', () => {
    // 生产参数名是 payload（老测试断言的 params 已经不存在了）
    const param = (metadata.parameters as any[]).find((p: any) => p.name === 'payload');
    expect(param).toBeDefined();
    expect(param!.required).toBe(false);
  });
});
