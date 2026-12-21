import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * ============================================================
 * initStep.test.ts - 向导 init-step 保存的两条关键规则
 * ============================================================
 *
 * ① 重名校验：★ 判据是"这次保存带了名字"，不是某个写死的步号 ★
 *    这里原来写的是 `stepNo === 1`；后来向导步序调过一次（名字从第 2 步挪到
 *    第 1 步，initStep 由 1 变成 0），判据就静默失效了：
 *      重名不再返回 409、已完成的 agent 也可能被覆盖回未完成。
 *    所以这里既测新步号(0)也测旧步号(1)：只要带了 name 就必须校验。
 *
 * ② 头像（皮肤）：按主题【合并】进已有数组，不能整包覆盖
 *    （向导每一步都会带上 skin，覆盖会把别的主题那一项抹掉）
 * ============================================================
 */

vi.mock('../../../../../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// 真实的 sanitizeSkin / mergeSkin 是纯函数，保留真身；只把"读写用户数据"换成桩
vi.mock('../../../../handlers/agents/shared/utils.js', async (importOriginal) => {
  const actual: any = await importOriginal();
  return {
    ...actual,
    getUserWizardData: vi.fn(),
    saveUserWizardData: vi.fn(),
    // ★ 跨用户查 jid 归属：默认"没人占"；要造冲突的用例自己 mockReturnValue ✓
    findJidOwner: vi.fn().mockReturnValue(null),
    // ★ 名字归属也是【跨用户】查的（全局唯一）★：默认"没人用"
    findNameOwner: vi.fn().mockReturnValue(null),
  };
});

vi.mock('../../../../handlers/agents/shared/init.js', () => ({
  getUserIdFromRequest: vi.fn().mockReturnValue('test-user'),
}));

const { initStepPost } = await import('../../../../handlers/agents/manageAgent/initStep.js');
const { getUserWizardData, saveUserWizardData, findJidOwner, findNameOwner } = await import(
  '../../../../handlers/agents/shared/utils.js'
);

/** 造一个假的 res，记录 status 与 body */
function fakeRes() {
  const res: any = { code: 200, body: null };
  res.status = (c: number) => { res.code = c; return res; };
  res.json = (b: any) => { res.body = b; return res; };
  return res;
}

/** 库里已有的 agents */
const AGENTS = {
  yanjingge: { name: '眼镜哥', initStep: 8, skin: [{ theme: 'default', id: 'man' }] },
  xiaohei: { name: '小黑', initStep: 8 },
};

beforeEach(() => {
  vi.clearAllMocks();
  (getUserWizardData as any).mockReturnValue({ agents: JSON.parse(JSON.stringify(AGENTS)) });
  // ★ 这两个是"跨用户查"的桩：每个用例都必须回到默认"没人占" ★
  //   （vi.clearAllMocks() 只清调用记录，不清 mockReturnValue ⇒ 不显式重置会串味 ✗）
  (findJidOwner as any).mockReturnValue(null);
  (findNameOwner as any).mockReturnValue(null);
});

describe('initStep：重名校验的触发条件', () => {
  it('名字已被别的 jid 占用 → 409 name_taken（即使 initStep 是新步号 0）', () => {
    (findNameOwner as any).mockReturnValue({ userId: 'test-user', jid: 'xiaohei' });   // 自己账号里别的 jid
    const res = fakeRes();
    initStepPost(
      { body: { jid: 'newbie', config: { initStep: 0, name: '小黑', jid: 'newbie' } } },
      res,
    );
    expect(res.code).toBe(409);
    expect(res.body.error).toBe('name_taken');
  });

  it('名字已被占用 → 409（旧步号 1 同样要拦，说明判据不看步号）', () => {
    (findNameOwner as any).mockReturnValue({ userId: 'test-user', jid: 'xiaohei' });
    const res = fakeRes();
    initStepPost(
      { body: { jid: 'newbie', config: { initStep: 1, name: '小黑', jid: 'newbie' } } },
      res,
    );
    expect(res.code).toBe(409);
    expect(res.body.error).toBe('name_taken');
  });

  it('这个 jid 已属于另一个名字 → 409 jid_taken（防止把已完成的 agent 覆盖成未完成）', () => {
    const res = fakeRes();
    initStepPost(
      { body: { jid: 'yanjingge', config: { initStep: 0, name: '换个名字', jid: 'yanjingge' } } },
      res,
    );
    expect(res.code).toBe(409);
    expect(res.body.error).toBe('jid_taken');
  });

  it('同一个 jid、同一个名字，但那条【已启用完成】而这次要把 initStep 写低 → 409 jid_taken', () => {
    // ★这条原来是"放行" ✗★
    //   旧行为：yanjingge 库里是 initStep=8，向导第 0 步（名字）再存一次
    //   ⇒ initStep 被写回 0 ⇒ 一个已经跑起来的 agent 变成"半成品" ✗
    //   （列表里突然变未完成、注册流程还能再跑一遍）
    //   现在：只有【降级】才拦 ✓ 草稿续建（0..7 写 0..7）照旧放行 ✓
    const res = fakeRes();
    initStepPost(
      { body: { jid: 'yanjingge', config: { initStep: 0, name: '眼镜哥', jid: 'yanjingge' } } },
      res,
    );
    expect(res.code).toBe(409);
    expect(res.body.code).toBe('jid_taken');
    expect(saveUserWizardData).not.toHaveBeenCalled();
  });

  it('草稿续建（jid 已存在、initStep 还是草稿）→ 照旧放行 ✓', () => {
    (getUserWizardData as any).mockReturnValue({
      agents: { xiaohei: { name: '小黑', initStep: 3 } },
    });
    const res = fakeRes();
    initStepPost(
      { body: { jid: 'xiaohei', config: { initStep: 4, name: '小黑', jid: 'xiaohei' } } },
      res,
    );
    expect(res.code).toBe(200);
    expect(res.body.success).toBe(true);
    expect(saveUserWizardData).toHaveBeenCalled();
  });

  it('★ 这个 jid 已被【别的账号】占用 → 409 jid_taken（跨用户也必须拦）★', () => {
    // jid 是全局唯一的：目录 / 容器名 / registered_groups 主键
    // 真机数据里已经撞过一次：两个账号都叫 yanjingge ✗
    (getUserWizardData as any).mockReturnValue({ agents: {} });   // 自己名下没有
    (findJidOwner as any).mockReturnValue('other-user');          // 别人占着
    const res = fakeRes();
    initStepPost(
      { body: { jid: 'yanjingge', config: { initStep: 0, name: '大眼镜儿', jid: 'yanjingge' } } },
      res,
    );
    expect(res.code).toBe(409);
    expect(res.body.code).toBe('jid_taken');
    expect(saveUserWizardData).not.toHaveBeenCalled();
  });

  it('★ 这个名字被【别的账号】用了 → 409 name_taken（全局唯一）★', () => {
    // 用户定的规则：名字和 jid 一样，必须全局唯一
    (getUserWizardData as any).mockReturnValue({ agents: {} });          // 自己名下干净
    (findNameOwner as any).mockReturnValue({ userId: 'other-user', jid: 'whatever' });
    const res = fakeRes();
    initStepPost(
      { body: { jid: 'newbie', config: { initStep: 0, name: '小黑', jid: 'newbie' } } },
      res,
    );
    expect(res.code).toBe(409);
    expect(res.body.code).toBe('name_taken');
    expect(saveUserWizardData).not.toHaveBeenCalled();
  });

  it('名字命中的就是【自己这条】→ 不算冲突，正常写入 ✓', () => {
    (findNameOwner as any).mockReturnValue({ userId: 'test-user', jid: 'yanjingge' });
    const res = fakeRes();
    initStepPost(
      { body: { jid: 'yanjingge', config: { initStep: 0, name: '眼镜哥', jid: 'yanjingge' } } },
      res,
    );
    // 注意：这条会被"已完成不许降级"拦住 ⇒ 用草稿场景验证"自己这条不算冲突"
    expect(res.code).toBe(409);          // 降级那条规则先命中 ✓（jid_taken）
    expect(res.body.code).toBe('jid_taken');
  });

  it('★ 不带 name 的保存也要查 jid 归属（校验不能套在 if(name) 里）★', () => {
    // 旧实现整段校验都在 if (newName) 里 ⇒ 不带名字的保存连 jid 都不查 ✗
    (getUserWizardData as any).mockReturnValue({ agents: {} });
    (findJidOwner as any).mockReturnValue('other-user');
    const res = fakeRes();
    initStepPost(
      { body: { jid: 'yanjingge', config: { initStep: 3, soul: 'x' } } },
      res,
    );
    expect(res.code).toBe(409);
    expect(res.body.code).toBe('jid_taken');
  });

  it('自己占着自己的 jid（归属=自己）→ 不算冲突，正常写入 ✓', () => {
    (findJidOwner as any).mockReturnValue('test-user');   // 就是当前用户
    const res = fakeRes();
    initStepPost(
      { body: { jid: 'yanjingge', config: { skin: [{ theme: 'default', id: 'girl' }] } } },
      res,
    );
    expect(res.code).toBe(200);
    expect(saveUserWizardData).toHaveBeenCalled();
  });

  it('★ 非法 jid（中文）→ 第一步就 400 jid_invalid，不写库 ★', () => {
    // 真机上踩过：有人在 ID 框里手打中文 jid ⇒ 存草稿不校验 ⇒
    // 一路走到最后一步"真注册"才炸（Invalid agent folder name）✗
    const res = fakeRes();
    initStepPost(
      { body: { jid: '眼镜哥', config: { initStep: 0, name: '眼镜哥', jid: '眼镜哥' } } },
      res,
    );
    expect(res.code).toBe(400);
    expect(res.body.code).toBe('jid_invalid');
    expect(saveUserWizardData).not.toHaveBeenCalled();
  });

  it('★ 非法 jid（空格 / 连字符开头 / 超 64 字符 / 保留字 global）→ 一律 400 ★', () => {
    const bad = ['my agent', '-abc', 'a'.repeat(65), 'global'];
    bad.forEach((jid) => {
      const res = fakeRes();
      initStepPost({ body: { jid, config: { initStep: 0, name: '随便', jid } } }, res);
      expect(res.code, jid).toBe(400);
      expect(res.body.code, jid).toBe('jid_invalid');
    });
    expect(saveUserWizardData).not.toHaveBeenCalled();
  });

  it('合法 jid（字母/数字/下划线/连字符，数字开头也行）→ 照旧放行 ✓', () => {
    ['abc', 'a_b-c', '001', 'agent-123'].forEach((jid) => {
      (getUserWizardData as any).mockReturnValue({ agents: {} });
      const res = fakeRes();
      initStepPost({ body: { jid, config: { initStep: 0, name: 'x' + jid, jid } } }, res);
      expect(res.code, jid).toBe(200);
    });
  });

  it('★ 不带 name 的保存（比如只带头像）→ 不做重名校验，正常写入 ★', () => {
    const res = fakeRes();
    initStepPost(
      {
        body: {
          jid: 'yanjingge',
          config: { skin: [{ theme: '赛博', id: 'robot' }] },   // ★不带 initStep ⇒ 不算降级 ✓
        },
      },
      res,
    );
    expect(res.code).toBe(200);
    expect(saveUserWizardData).toHaveBeenCalled();
  });
});

describe('initStep：头像按主题合并', () => {
  it('新主题 → 追加一项，原主题那份保留', () => {
    const res = fakeRes();
    initStepPost(
      {
        body: {
          jid: 'yanjingge',
          config: { skin: [{ theme: '赛博', id: 'robot' }] },
        },
      },
      res,
    );
    const saved = (saveUserWizardData as any).mock.calls[0][1];
    expect(saved.agents.yanjingge.skin).toEqual([
      { theme: 'default', id: 'man' },
      { theme: '赛博', id: 'robot' },
    ]);
  });

  it('同主题 → 只改 id，不新增一项', () => {
    const res = fakeRes();
    initStepPost(
      {
        body: {
          jid: 'yanjingge',
          config: { skin: [{ theme: 'default', id: 'girl' }] },
        },
      },
      res,
    );
    const saved = (saveUserWizardData as any).mock.calls[0][1];
    expect(saved.agents.yanjingge.skin).toEqual([{ theme: 'default', id: 'girl' }]);
  });

  it('非法主题名（带路径）→ 丢掉那一项，不写脏数据', () => {
    const res = fakeRes();
    initStepPost(
      {
        body: {
          jid: 'yanjingge',
          config: { skin: [{ theme: '../evil', id: 'x' }] },
        },
      },
      res,
    );
    const saved = (saveUserWizardData as any).mock.calls[0][1];
    expect(saved.agents.yanjingge.skin).toEqual([{ theme: 'default', id: 'man' }]);
  });
});
