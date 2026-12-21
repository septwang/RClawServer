import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * ============================================================
 * registerStep.test.ts - 真注册前的【第二道门】
 * ============================================================
 *
 * 用户定的规矩：jid 和名字都必须【全局唯一】，而且要在两处各查一次：
 *   ① 存草稿（init-step）—— 见 initStep.test.ts
 *   ② 真注册（register-step，本文件）
 *
 * 为什么两道都要：
 *   · 草稿可能是很久以前存的，期间别人已经注册了同名 / 同 jid ✗
 *   · 也兜住"改之前就已经存进去的同名草稿" ✗
 *   · 而且这里跨账号必须查：以前只扫自己那份 wizardData.agents ✗
 *     ⇒ A 账号有"小黑"，B 账号还能注册出第二个"小黑" ✗
 *
 * 本文件只测【门】（早退的 409）：门在真正干活（建目录 / 复制模板库 / 注册 group）之前 ✓
 * 所以这里不需要容器、不需要真库 ✓
 * ============================================================
 */

vi.mock('../../../../../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// index.js 会拉起一堆运行时依赖；本文件只走早退路径 ⇒ 打桩就够
vi.mock('../../../../../index.js', () => ({
  registerGroup: vi.fn(),
}));

vi.mock('../../../../handlers/agents/shared/utils.js', async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    getUserWizardData: vi.fn(),
    saveUserWizardData: vi.fn(),
    // ★ 全局唯一的两把尺子：默认"没人占" ✓ 要造冲突的用例自己 mockReturnValue ✓
    findJidOwner: vi.fn().mockReturnValue(null),
    findNameOwner: vi.fn().mockReturnValue(null),
  };
});

vi.mock('../../../../handlers/agents/shared/init.js', () => ({
  getUserIdFromRequest: vi.fn().mockReturnValue('test-user'),
}));

const { registerAgentStep } = await import('../../../../handlers/agents/manageAgent/registerStep.js');
const { getUserWizardData, saveUserWizardData, findJidOwner, findNameOwner } = await import(
  '../../../../handlers/agents/shared/utils.js'
);

function fakeRes() {
  const res: any = { code: 200, body: null };
  res.status = (c: number) => { res.code = c; return res; };
  res.json = (b: any) => { res.body = b; return res; };
  return res;
}

/** 自己名下的一条【已完成】配置（register-step 只会读到它） */
const MINE = { agents: { xiaohei: { name: '小黑', initStep: 8 } } };

beforeEach(() => {
  vi.clearAllMocks();
  (getUserWizardData as any).mockReturnValue(JSON.parse(JSON.stringify(MINE)));
  (findJidOwner as any).mockReturnValue(null);
  (findNameOwner as any).mockReturnValue(null);
});

describe('register-step：真注册前的第二道门（jid / 名字全局唯一）', () => {
  it('★ jid 被别的账号占着 → 409 jid_taken（不往下干活）★', async () => {
    (findJidOwner as any).mockReturnValue('other-user');
    const res = fakeRes();
    await registerAgentStep({ body: { jid: 'xiaohei', phase: 'init' } }, res);
    expect(res.code).toBe(409);
    expect(res.body.code).toBe('jid_taken');
    // 一个字都没写 ✓
    expect(saveUserWizardData).not.toHaveBeenCalled();
  });

  it('★ 名字被别的账号用着 → 409 name_taken（不往下干活）★', async () => {
    (findNameOwner as any).mockReturnValue({ userId: 'other-user', jid: 'other-account-agent' });
    const res = fakeRes();
    await registerAgentStep({ body: { jid: 'xiaohei', phase: 'init' } }, res);
    expect(res.code).toBe(409);
    expect(res.body.code).toBe('name_taken');
    expect(saveUserWizardData).not.toHaveBeenCalled();
  });

  it('归属就是自己（自己的 jid + 自己的名字）→ 不算冲突，不返回 409 ✓', async () => {
    (findJidOwner as any).mockReturnValue('test-user');                                  // 自己的 jid
    (findNameOwner as any).mockReturnValue({ userId: 'test-user', jid: 'xiaohei' });      // 自己这条的名字
    const res = fakeRes();
    // phase 传一个不存在的 ⇒ 走到后面的 phase 分支就早退（本用例只关心"没有被当成冲突"✓）
    await registerAgentStep({ body: { jid: 'xiaohei', phase: 'no-such-phase' } }, res);
    expect(res.code).not.toBe(409);
  });

  it('★ 非法 jid（中文 / 空格 / 保留字）→ 400 jid_invalid（只发码，界面按码翻译）★', async () => {
    for (const jid of ['眼镜哥', 'my agent', 'global']) {
      const res = fakeRes();
      await registerAgentStep({ body: { jid, phase: 'init' } }, res);
      expect(res.code, jid).toBe(400);
      expect(res.body.code, jid).toBe('jid_invalid');
    }
  });

  it('向导里根本没有这条配置 → 404（门在最后，不影响原有行为）', async () => {
    (getUserWizardData as any).mockReturnValue({ agents: {} });
    const res = fakeRes();
    await registerAgentStep({ body: { jid: 'xiaohei', phase: 'init' } }, res);
    expect(res.code).toBe(404);
  });
});
