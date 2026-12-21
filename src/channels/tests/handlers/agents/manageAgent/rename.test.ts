import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * ============================================================
 * rename.test.ts - 改名的重名校验必须在【能走到的正常路径】上
 * ============================================================
 *
 * 起因：rename.ts 里的重名校验原来写在
 *   `if (!wizardData.agents || !wizardData.agents[jid]) return 403`
 * 那个分支的 return 之后 —— 永远执行不到，
 * 于是"把 A 改成 B 已经在用的名字"也会成功（用户报的"同名居然也可以更改成功"）。
 *
 * 这个用例钉住三件事：
 *   ① A → B 的名字：409 name_taken，而且【一个字都没写】（在任何写入之前返回）
 *   ② A → A 自己的名字：放行（判据是 k !== jid，自己的名字不算重名）
 *   ③ A → 全新名字：200，且写法用 trim 后的名字
 *      （" 丙 " 与 "丙" 不能各存一份 —— 存 wizard_data、落库、喂缓存都用同一份）
 * ============================================================
 */

vi.mock('../../../../../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// ★ 落库那一步的桩：只关心 UPDATE 到底写了什么名字 ★
//   用 vi.hoisted 是因为 vi.mock 的工厂会被提升到 import 之前，拿不到普通顶层变量。
const sqlite = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('better-sqlite3', () => ({
  __esModule: true,
  default: function () {
    return { prepare: () => ({ run: sqlite.run }), close: vi.fn() };
  },
}));

// 共享 db 的"模拟人类发一条消息"：本用例只验校验与写入的名字，桩掉真库
vi.mock('../../../../../db.js', () => ({
  storeMessage: vi.fn(),
  storeChatMetadata: vi.fn(),
}));

vi.mock('../../../../../agent-name.js', () => ({
  resolveAgentName: vi.fn().mockReturnValue('测试 Agent'),
  warmAgentName: vi.fn(),
}));

vi.mock('../../../../handlers/agents/shared/utils.js', () => ({
  getUserWizardData: vi.fn(),
  saveUserWizardData: vi.fn(),
  // ★ 名字唯一性是【跨用户】查的（全局唯一）★：默认"没人用"
  findNameOwner: vi.fn().mockReturnValue(null),
}));

// ★ 实时推送那一步的桩★（用户 2026-10-14 定：改名通知要保持实时）
//   桩掉是为了断言"推了什么"：role 必须是 user、id 必须与入库那个 id 一致
//   （否则客户端会把这条画到左侧、并且之后拉历史会多出一条 ✗）
const push = vi.hoisted(() => ({ fn: vi.fn().mockResolvedValue(true) }));
vi.mock('../../../../internalUtils/pushUserMessage.js', () => ({
  pushUserMessage: push.fn,
}));

vi.mock('../../../../handlers/agents/shared/init.js', () => ({
  getUserIdFromRequest: vi.fn().mockReturnValue('test-user'),
}));

const { renameAgent } = await import('../../../../handlers/agents/manageAgent/rename.js');
const { getUserWizardData, saveUserWizardData, findNameOwner } = await import(
  '../../../../handlers/agents/shared/utils.js'
);
const { warmAgentName } = await import('../../../../../agent-name.js');
const { storeMessage } = await import('../../../../../db.js');

/** 造一个假的 res，记录 status 与 body */
function fakeRes() {
  const res: any = { code: 200, body: null };
  res.status = (c: number) => { res.code = c; return res; };
  res.json = (b: any) => { res.body = b; return res; };
  return res;
}

/** 库里已有的两个 agent：aga 叫「甲」，agb 叫「乙」 */
const AGENTS = {
  aga: { name: '甲', initStep: 8 },
  agb: { name: '乙', initStep: 8 },
};

// ★ 用同一个对象模拟真实行为 ★
//   renameAgent 会就地改 agents[jid].name，真库下次读出来就是新名字；
//   如果每次 mock 都返回新副本，就验不到"trim 后写进去的名字"确实成了判据。
let store: any;

beforeEach(() => {
  vi.clearAllMocks();
  store = { agents: JSON.parse(JSON.stringify(AGENTS)) };
  (getUserWizardData as any).mockImplementation(() => store);
  // ★ findNameOwner 是跨用户扫库的真实现 ⇒ 这里用 store 造一个"同账号版"的等价桩 ★
  //   （同一账号内的重名判定必须和以前一样 ✓；跨账号那条另有用例 mockReturnValue ✓）
  (findNameOwner as any).mockImplementation((name: string) => {
    const wanted = String(name || '').trim();
    if (!wanted) return null;
    const hit = Object.keys(store.agents).find(
      (k) => String((store.agents as any)[k].name || '').trim() === wanted,
    );
    return hit ? { userId: 'test-user', jid: hit } : null;
  });
});

describe('rename：重名校验', () => {
  it('① 改成别人在用的名字 → 409 name_taken 且不写入；② 改成自己的名字 / ③ 全新名字 → 200', () => {
    // ① A → B 的名字：拦住，且还没开始写
    const clash = fakeRes();
    renameAgent({ body: { jid: 'aga', name: '乙' } }, clash);
    expect(clash.code).toBe(409);
    expect(clash.body.error).toBe('name_taken');
    // ★ 只发 code：中英文由 SDK 字典根据 code 查出来 ★
    expect(clash.body.code).toBe('name_taken');
    expect(saveUserWizardData).not.toHaveBeenCalled();
    expect(warmAgentName).not.toHaveBeenCalled();
    expect(sqlite.run).not.toHaveBeenCalled();

    // ② A → A 自己的名字：不算重名，放行
    const own = fakeRes();
    renameAgent({ body: { jid: 'aga', name: '甲' } }, own);
    expect(own.code).toBe(200);
    expect(own.body.success).toBe(true);

    // ③ A → 全新名字（首尾带空格）：放行，且写入的是 trim 后的「丙」
    const fresh = fakeRes();
    renameAgent({ body: { jid: 'aga', name: '  丙  ' } }, fresh);
    expect(fresh.code).toBe(200);
    expect(fresh.body.success).toBe(true);

    expect(store.agents.aga.name).toBe('丙');
    expect((saveUserWizardData as any).mock.calls.at(-1)[1].agents.aga.name).toBe('丙');
    expect(warmAgentName).toHaveBeenLastCalledWith('aga', '丙');

    // ★实时推送（新）：这条通知也要马上推给前端，且三个字段必须对★
    //   ① role='user'  ⇒ 客户端画右侧（与会话文件里的 role=user 一致 ✓）
    //   ② id           ⇒ ★与入库/会话文件同一个 id★ ⇒ 之后拉历史按 id 去重，不会两条 ✓
    //   ③ items 正文   ⇒ 与入库那份一致 ✓
    //   （①②任一错都会在客户端表现为"重复一条 / 画错边" ⇒ 这里钉死）
    //   ② 和 ③ 各成功改名一次 ⇒ 各推一条（两次都推 = 对；这里验最后那条 ✓）
    expect(push.fn).toHaveBeenCalledTimes(2);
    const pushed = push.fn.mock.calls.at(-1)![0];
    const stored = vi.mocked(storeMessage).mock.calls.at(-1)![0];
    expect(pushed.chatJid).toBe('aga');
    expect(pushed.id).toBe(stored.id);                       // ★推送 id == 入库 id★
    expect(pushed.items[0].content).toContain('丙');
    expect(String(pushed.items[0].content)).toContain('改成了');
    expect(sqlite.run).toHaveBeenLastCalledWith('丙', 'aga');

    // ③ 之后再拿「 丙 」去占 → 也是 409（说明写进去的正是判据用的那份 trim 后的名字）
    const clashAfterTrim = fakeRes();
    renameAgent({ body: { jid: 'agb', name: ' 丙 ' } }, clashAfterTrim);
    expect(clashAfterTrim.code).toBe(409);
    expect(clashAfterTrim.body.error).toBe('name_taken');
    expect(clashAfterTrim.body.code).toBe('name_taken');
  });

  it('★ 改成【别的账号】在用的名字 → 409 name_taken（名字全局唯一）★', () => {
    // 用户定的规则：名字和 jid 都是全局唯一 ⇒ 别人账号占着的名字也不许改过去 ✗
    (findNameOwner as any).mockReturnValue({ userId: 'other-user', jid: 'other-account-agent' });
    const res = fakeRes();
    renameAgent({ body: { jid: 'aga', name: '乙' } }, res);
    expect(res.code).toBe(409);
    expect(res.body.error).toBe('name_taken');
    expect(res.body.code).toBe('name_taken');
    expect(saveUserWizardData).not.toHaveBeenCalled();   // ★一个字都没写★
  });
});
