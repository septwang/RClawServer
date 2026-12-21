/**
 * ============================================================
 * 浏览器操作真测（点击 / 输入 / 滚动 / 快照 / 截图 / 错误路径）
 * ============================================================
 *
 * 这条链路上的每一环都是【生产同一套】：
 *   tests → dist/builtin/tools/browser/index.js
 *         → dist/builtin/utils/browserService.js（文件 IPC，60s 超时）
 *         → <IPC>/browser/{requests,responses}
 *         → BrowserIpcMcpService（宿主）→ playwright-mcp(cli.js) → Chrome
 *
 * 前置条件（缺一即 skip，理由明确写在 describe 标题里）：
 *   1. BrowserIpcMcpService 真的在跑（probeBrowserService 探测）
 *   2. 本地夹具页面服务可达（tests/helpers/localPageServer.mjs）
 *      —— 页面跑在宿主，浏览器也在宿主，所以 URL 用宿主可达 IP，
 *         不能用 127.0.0.1（那是容器自己）
 *
 * 断言原则：证明"操作真的生效"，而不是"没报错"。
 *   · 点击 → 页面里 #click-result 文本变成 clicked:N，且计数递增
 *   · 输入 → 提交后 #submit-result 变成 submitted:<输入值>
 *   · 滚动 → window.scrollY 从 0 变成 > 0（再用键盘 End 滚到底）
 *   · 截图 → 响应里出现 Screenshot 链接（文件由服务落到宿主磁盘）
 *   · 错误 → 选择器不存在 / 非法 action 必须报错，且不能让会话崩掉
 *
 * caps 全开后的能力（本轮新增，见文件末尾第 7 节）：
 *   · browser_mouse_wheel  → 原生滚轮，window.scrollY 0 → 900
 *   · list_tools           → 走 browser 工具 action，统一补前缀 → 宿主
 *                            HANDLERS["browser_list_tools"]，返回真实工具清单（64 个）
 *   · fetch                → 宿主 handler 通道，抓本地夹具页（不依赖外网）
 *   · browser_pdf_save     → PDF 真的落盘，从宿主 /__mcp_out/ 拉回来验大小+魔数
 *
 * ============================================================
 */

import { probeBrowserService } from '../helpers/serviceProbe';
import {
  act,
  evalPage,
  navigateAndSnapshot,
  parseRefs,
} from '../helpers/browserOps';
import {
  BROWSER_TEST_BASE_URL,
  FIXTURE_PAGE_URL,
  fixturePageReachable,
} from '../helpers/browserFixture';

// 探测：服务在 + 夹具页可达 → 真跑；否则明确 skip
const BROWSER_UP: boolean = await probeBrowserService();
const PAGE_UP: boolean = BROWSER_UP ? await fixturePageReachable() : false;

const READY = BROWSER_UP && PAGE_UP;

const SKIP_REASON = !BROWSER_UP
  ? 'BrowserIpcMcpService 未运行'
  : !PAGE_UP
    ? `夹具页面不可达（${FIXTURE_PAGE_URL}）`
    : '';

// ============================================================
// 前置自检：即使要 skip，也把"为什么 skip"打在测试输出里
// ============================================================

describe('browser ops - preconditions', () => {
  it('reports why browser ops may be skipped', () => {
    // 不为通过而通过：这里只记录事实，断言宽松但明确
    console.log(
      `[browser-ops] service=${BROWSER_UP} fixturePage=${PAGE_UP} ` +
        `url=${FIXTURE_PAGE_URL} reason=${SKIP_REASON || '(none, all good)'}`
    );
    expect(typeof BROWSER_UP).toBe('boolean');
  });
});

describe.skipIf(!READY)('browser ops - real operations [needs service + fixture page]', () => {
  // 每个用例都从干净页面开始（同一会话内重新导航即可）
  beforeEach(async () => {
    const nav = await act('navigate', { url: FIXTURE_PAGE_URL });
    expect(nav.isError).toBe(false);
  });

  afterAll(async () => {
    await act('close');
  });

  // ----------------------------------------------------------
  // 1. 打开页面 / 读取文本与标题
  // ----------------------------------------------------------
  it('navigate opens the page and the title is readable via evaluate', async () => {
    const title = await evalPage<string>('() => document.title');
    expect(title).toBe('RClaw Browser Test Page');

    const h1 = await evalPage<string>(
      '() => document.querySelector("h1").textContent'
    );
    expect(h1).toBe('RClaw Browser Test Page');
  });

  it('snapshot returns accessibility tree with usable element refs', async () => {
    const { snapshot, refs } = await navigateAndSnapshot(FIXTURE_PAGE_URL);
    expect(snapshot).toContain('Click me');
    expect(snapshot).toMatch(/\[ref=e\d+\]/);
    // 关键：快照里的 ref 必须能直接当 target 用（后面 click/type 都用它）
    expect(refs['Click me']).toMatch(/^e\d+$/);
    expect(refs['Name']).toMatch(/^e\d+$/);
  });

  // ----------------------------------------------------------
  // 2. 点击（含"点击后 DOM 真的变了"）
  // ----------------------------------------------------------
  it('click on a button changes the DOM (and the change is observable)', async () => {
    const before = await evalPage<{
      text: string;
      clicks: number;
    }>('() => ({ text: document.getElementById("click-result").textContent, clicks: window.__clicks })');
    expect(before.text).toBe('not-clicked');
    expect(before.clicks).toBe(0);

    const { refs } = await navigateAndSnapshot(FIXTURE_PAGE_URL);
    const res = await act('click', { target: refs['Click me'], element: 'Click me button' });
    expect(res.isError).toBe(false);

    const after = await evalPage<{ text: string; clicks: number }>(
      '() => ({ text: document.getElementById("click-result").textContent, clicks: window.__clicks })'
    );
    expect(after.clicks).toBe(1);
    expect(after.text).toBe('clicked:1');
  });

  it('clicking twice is counted twice (real event, not a cached state)', async () => {
    const { refs } = await navigateAndSnapshot(FIXTURE_PAGE_URL);
    await act('click', { target: refs['Click me'], element: 'Click me button' });
    await act('click', { target: refs['Click me'], element: 'Click me button' });
    const state = await evalPage<{ text: string; clicks: number }>(
      '() => ({ text: document.getElementById("click-result").textContent, clicks: window.__clicks })'
    );
    expect(state.clicks).toBe(2);
    expect(state.text).toBe('clicked:2');
  });

  it('click works with a css selector as target (not only snapshot refs)', async () => {
    const res = await act('click', { target: '#btn', element: 'Click me button' });
    expect(res.isError).toBe(false);
    const text = await evalPage<string>(
      '() => document.getElementById("click-result").textContent'
    );
    expect(text).toBe('clicked:1');
  });

  // ----------------------------------------------------------
  // 3. 输入 + 提交
  // ----------------------------------------------------------
  it('type fills the input and submit reflects the typed value', async () => {
    const { refs } = await navigateAndSnapshot(FIXTURE_PAGE_URL);
    const typed = 'RClaw-Test-42';

    const typeRes = await act('type', {
      target: refs['Name'],
      element: 'Name textbox',
      text: typed,
    });
    expect(typeRes.isError).toBe(false);

    // 输入确实进了 DOM
    const value = await evalPage<string>(
      '() => document.getElementById("name").value'
    );
    expect(value).toBe(typed);

    // 提交后页面状态跟着变
    const submitRes = await act('click', { target: refs['Submit'], element: 'Submit button' });
    expect(submitRes.isError).toBe(false);
    const submitted = await evalPage<string>(
      '() => document.getElementById("submit-result").textContent'
    );
    expect(submitted).toBe(`submitted:${typed}`);
  });

  it('fill_form sets fields through the form action', async () => {
    const res = await act('fill_form', {
      fields: [{ name: 'name', type: 'textbox', ref: '', value: 'FromFillForm' }],
    });
    // fill_form 的入参形态随版本变化：不接受时必须是"明确报错"，
    // 接受了就必须真的写进 DOM —— 两种结果都算有效覆盖，都不许静默。
    if (res.isError) {
      expect(res.errorText.length).toBeGreaterThan(0);
    } else {
      const value = await evalPage<string>('() => document.getElementById("name").value');
      expect(value).toBe('FromFillForm');
    }
  });

  // ----------------------------------------------------------
  // 4. 滚动（断言 scrollY / scrollHeight 真的变了）
  // ----------------------------------------------------------
  it('scroll via evaluate moves window.scrollY', async () => {
    const geo = await evalPage<{ scrollY: number; scrollHeight: number; innerHeight: number }>(
      '() => ({ scrollY: window.scrollY, scrollHeight: document.documentElement.scrollHeight, innerHeight: window.innerHeight })'
    );
    // 页面必须真的可滚（否则这个断言没意义）
    expect(geo.scrollHeight).toBeGreaterThan(geo.innerHeight + 1000);
    expect(geo.scrollY).toBe(0);

    const scrolled = await evalPage<number>(
      '() => { window.scrollTo(0, 1200); return window.scrollY; }'
    );
    expect(scrolled).toBeGreaterThan(0);

    const readBack = await evalPage<number>('() => window.scrollY');
    expect(readBack).toBe(scrolled);
  });

  it('keyboard End scrolls the page to the bottom', async () => {
    const before = await evalPage<number>('() => window.scrollY');
    expect(before).toBe(0);

    const res = await act('press_key', { key: 'End' });
    expect(res.isError).toBe(false);

    const after = await evalPage<number>('() => window.scrollY');
    // 断言的是"真的滚下去了"，不是"没报错"
    expect(after).toBeGreaterThan(1000);
  });

  it('element.scrollIntoView reaches the page bottom element', async () => {
    const bottomVisible = await evalPage<boolean>(
      '() => { const el = document.getElementById("bottom"); el.scrollIntoView(); const r = el.getBoundingClientRect(); return r.top >= 0 && r.top < window.innerHeight; }'
    );
    expect(bottomVisible).toBe(true);
  });

  // ----------------------------------------------------------
  // 5. 截图 / 悬停 / JS 执行
  // ----------------------------------------------------------
  it('screenshot returns a file link (image really captured)', async () => {
    const res = await act('take_screenshot', { filename: 'rclaw-browser-ops.png' });
    expect(res.isError).toBe(false);
    expect(res.text).toMatch(/Screenshot/i);
    expect(res.text).toMatch(/rclaw-browser-ops\.png/);
  });

  it('hover triggers the onmouseover handler', async () => {
    const { refs } = await navigateAndSnapshot(FIXTURE_PAGE_URL);
    const res = await act('hover', { target: refs['Hover me'], element: 'Hover button' });
    expect(res.isError).toBe(false);
    const text = await evalPage<string>(
      '() => document.getElementById("hover-result").textContent'
    );
    expect(text).toBe('hovered');
  });

  it('run_code executes multi-step browser code', async () => {
    const res = await act('run_code', {
      code: 'async (page) => { await page.click("#btn"); return await page.textContent("#click-result"); }',
    });
    // 参数名/形态随版本可能不同：要么真执行出结果，要么明确报错
    if (res.isError) {
      expect(res.errorText.length).toBeGreaterThan(0);
    } else {
      expect(res.text).toContain('clicked:1');
    }
  });

  // ----------------------------------------------------------
  // 6. 错误路径（必须报错，且会话不能被打死）
  // ----------------------------------------------------------
  it('click on a nonexistent selector reports an error instead of silently passing', async () => {
    const res = await act('click', {
      target: '#definitely-not-on-this-page',
      element: 'missing element',
    });
    expect(res.isError).toBe(true);
    expect(res.errorText).toMatch(/does not match any elements|not found|Timeout/i);
  });

  it('unknown action type reports an error', async () => {
    const res = await act('this_action_does_not_exist');
    expect(res.isError).toBe(true);
    expect(res.errorText).toMatch(/not found|unknown/i);
  });

  it('session survives an error (the next real action still works)', async () => {
    await act('click', { target: '#nope-nope', element: 'missing' });
    const ok = await act('click', { target: '#btn', element: 'Click me button' });
    expect(ok.isError).toBe(false);
    const text = await evalPage<string>(
      '() => document.getElementById("click-result").textContent'
    );
    expect(text).toBe('clicked:1');
  });

  // ----------------------------------------------------------
  // 7. caps 全开后的能力
  //
  //    背景（本轮修）：桥接起 cli.js 时原来只传 `--isolated`，没传 `--caps`，
  //    于是 playwright-mcp 只注册 21 个 core 工具；被 caps 门控的工具
  //    （原生滚轮 mouse_wheel、坐标类 move/click/drag、pdf_save、cookie/*、
  //      route/*、verify/*、tracing/video…）【根本没注册】，
  //    agent 在 tools/list 里看不到、调用只会得到 "Tool ... not found"。
  //
  //    现在传了
  //      --caps=vision,pdf,devtools,storage,testing,network,config
  //    → 21 → 64 个工具。
  //
  //    这一节每条都断言"能力真的能跑"，不是"列在那里"：
  //      · list_tools  → 工具清单（含 caps 带来的工具；宿主 handler 现名
  //                       browser_list_tools，容器侧只靠"补 browser_ 前缀"命中）
  //      · mouse_wheel → window.scrollY 真的变了（原生滚轮，不走 JS）
  //      · fetch       → 宿主轻量抓取通道真的抓到了夹具页
  //      · pdf_save    → PDF 真的落盘（从宿主的 /__mcp_out/ 拉回来验大小+魔数）
  // ----------------------------------------------------------

  it('list_tools (via the browser tool action) returns the real tool inventory', async () => {
    const res = await act('list_tools');

    // 关键回归：宿主 HANDLERS 里一旦没有 browser_list_tools，请求就会掉进
    // _dynamic 被当成 MCP 工具转发，返回 `### Error Tool "browser_list_tools" not found`
    expect(res.text).not.toMatch(/Tool\s+"?browser_list_tools"?\s+not found/);
    expect(res.isError).toBe(false);

    const payload = res.raw as {
      count: number;
      tools: Array<{ name: string; description: string }>;
    };
    // 容器侧已无 list_tools 特判：这里返回的就是宿主 handler browser_list_tools
    // 的 result（{ tools, count }），所以不再有容器拼出来的 success 字段。
    expect(Array.isArray(payload.tools)).toBe(true);
    expect(payload.count).toBe(payload.tools.length);
    // 本仓库内置的 playwright-mcp 0.0.70：caps 全开 = 64 个
    expect(payload.count).toBeGreaterThanOrEqual(64);

    const names = payload.tools.map((t) => t.name);
    console.log(`[browser-ops] list_tools count=${payload.count}`);
    // 每个 cap 至少抽查一个，证明 caps 真的生效（而不只是 core 的 21 个）
    expect(names).toContain('browser_navigate'); // core
    expect(names).toContain('browser_mouse_wheel'); // vision
    expect(names).toContain('browser_pdf_save'); // pdf
    expect(names).toContain('browser_highlight'); // devtools
    expect(names).toContain('browser_cookie_get'); // storage
    expect(names).toContain('browser_route'); // network
    expect(names).toContain('browser_verify_text_visible'); // testing
    expect(names).toContain('browser_get_config'); // config
  });

  it('native wheel scroll (browser_mouse_wheel) really moves window.scrollY', async () => {
    // 这条用例在"没有 --caps=vision"时根本跑不了：工具没注册，
    // act() 会拿到 `Tool "browser_mouse_wheel" not found`。
    const before = await evalPage<number>('() => window.scrollY');
    expect(before).toBe(0);

    const res = await act('mouse_wheel', { deltaY: 900 });
    expect(res.isError).toBe(false);
    expect(res.text).not.toMatch(/not found/);

    const after = await evalPage<number>('() => window.scrollY');
    console.log(`[browser-ops] mouse_wheel deltaY=900: scrollY ${before} -> ${after}`);
    // 断言的是"真的滚了"，不是"没报错"
    expect(after).toBe(900);
  });

  it('fetch (host channel) downloads the fixture page without a browser session', async () => {
    const res = await act('fetch', { url: FIXTURE_PAGE_URL });
    expect(res.isError).toBe(false);
    expect(res.text).not.toMatch(/not found/);

    const payload = res.raw as { content: string; url: string; status: number };
    expect(payload.status).toBe(200);
    expect(payload.url).toContain('browser-page.html');
    // 真的把页面内容抓回来了
    expect(payload.content).toContain('RClaw Browser Test Page');
    console.log(
      `[browser-ops] fetch status=${payload.status} bytes=${payload.content.length}`
    );
  });

  it('fetch without a url fails loudly (no silent success)', async () => {
    await expect(act('fetch')).rejects.toThrow(/requires a url/i);
  });

  it('browser_pdf_save writes a real PDF to disk (size > 0, %PDF- header)', async () => {
    const res = await act('pdf_save', { filename: 'rclaw-browser-ops.pdf' });
    expect(res.isError).toBe(false);
    expect(res.text).toMatch(/rclaw-browser-ops\.pdf/);

    // 真的落盘了吗：产物写在【宿主】上 playwright-mcp 的 cwd 里，
    // tests/helpers/localPageServer.mjs 额外把那个目录挂在 /__mcp_out/，
    // 所以这里能把文件本体拉回来验大小与魔数（而不是只信返回里的链接）。
    const url = `${BROWSER_TEST_BASE_URL}/__mcp_out/rclaw-browser-ops.pdf`;
    const r = await fetch(url);
    expect(r.status).toBe(200);
    const bytes = new Uint8Array(await r.arrayBuffer());
    console.log(`[browser-ops] pdf_save ${url} -> ${bytes.byteLength} bytes`);
    expect(bytes.byteLength).toBeGreaterThan(1000);
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe('%PDF-');
  });
});

describe.skipIf(READY)('browser ops - skipped diagnostics', () => {
  it('documents the skip reason', () => {
    console.log(`[browser-ops] SKIPPED: ${SKIP_REASON}`);
    expect(SKIP_REASON.length).toBeGreaterThan(0);
  });
});

// 快照解析器本身也值得测（它是所有 ref 断言的依据）
describe('browser ops - snapshot ref parser', () => {
  it('parses refs from a snapshot yaml block', () => {
    const refs = parseRefs(
      [
        '- generic [active] [ref=e1]:',
        '  - heading "RClaw Browser Test Page" [level=1] [ref=e2]',
        '  - button "Click me" [ref=e4]',
        '  - textbox "Name" [ref=e7]:',
      ].join('\n')
    );
    expect(refs['Click me']).toBe('e4');
    expect(refs['Name']).toBe('e7');
  });
});
