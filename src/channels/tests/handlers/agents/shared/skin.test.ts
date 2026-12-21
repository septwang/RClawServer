import { describe, it, expect } from 'vitest';
import {
  sanitizeSkin,
  mergeSkin,
  normalizeSkinItem,
  isValidSkinSegment,
} from '../../../../handlers/agents/shared/utils.js';

/**
 * ============================================================
 * skin.test.ts - 头像（皮肤）数据的清洗与合并规则
 * ============================================================
 *
 * 位置约定：handler 的测试都放在 src/channels/tests/handlers/… 下，
 *           目录结构与 src/channels/handlers/… 一一对应。
 *
 * 被谁用：
 *   - POST /api/agents/init-step  向导创建 agent 时把 skin 一起带上来
 *   - POST /api/agents/avatar     建好之后单独换头像
 *
 * 规则（产品定的）：
 *   头像是一个【数组】，每个主题各记一份 [{ theme, id }, …]
 *     · 传进来的主题已经有一项 → 改那一项的 id   （= 换头像）
 *     · 传进来的主题是新的     → 追加一项         （= 又给一个主题配了形象）
 *     · 顶到上限（30）        → 挤掉【最老】的一条，不拒绝新的
 *   于是"换主题"不会丢形象：切回旧主题时旧的那份还在。
 *
 *   为什么必须带 theme：头像是主题提供的资源（主题里是 skins/<id>/avatar.png），
 *   id 只在自己那个主题里才有意义。
 * ============================================================
 */

describe('normalizeSkinItem', () => {
  it('认 { theme, id }', () => {
    expect(normalizeSkinItem({ theme: 'default', id: 'man' })).toEqual({ theme: 'default', id: 'man' });
  });

  it('裸字符串 / { skin } 都当成 default 主题', () => {
    expect(normalizeSkinItem('man')).toEqual({ theme: 'default', id: 'man' });
    expect(normalizeSkinItem({ skin: 'man' })).toEqual({ theme: 'default', id: 'man' });
  });

  it('没有 id 的是无效项', () => {
    expect(normalizeSkinItem({ theme: 'default' })).toBeNull();
    expect(normalizeSkinItem(null)).toBeNull();
  });
});

describe('isValidSkinSegment', () => {
  it('挡掉路径分隔符 / . / .. / 控制字符 / 超长', () => {
    expect(isValidSkinSegment('default')).toBe(true);
    expect(isValidSkinSegment('a/b')).toBe(false);
    expect(isValidSkinSegment('a\\b')).toBe(false);
    expect(isValidSkinSegment('..')).toBe(false);
    expect(isValidSkinSegment('.')).toBe(false);
    expect(isValidSkinSegment('')).toBe(false);
    expect(isValidSkinSegment('x'.repeat(65))).toBe(false);
    expect(isValidSkinSegment('a\u0000b')).toBe(false);
  });
});

describe('sanitizeSkin（数组化 + 清洗）', () => {
  it('数组原样规范，同主题只留一项（后面的覆盖前面的）', () => {
    expect(sanitizeSkin([
      { theme: 'default', id: 'man' },
      { theme: 'default', id: 'girl' },
      { theme: '赛博', id: 'robot' },
    ])).toEqual([
      { theme: 'default', id: 'girl' },
      { theme: '赛博', id: 'robot' },
    ]);
  });

  it('单个对象 / 裸字符串也认（包成一项）', () => {
    expect(sanitizeSkin({ theme: 'default', id: 'man' })).toEqual([{ theme: 'default', id: 'man' }]);
    expect(sanitizeSkin('man')).toEqual([{ theme: 'default', id: 'man' }]);
  });

  it('坏项丢掉，不整包失败', () => {
    expect(sanitizeSkin([
      { theme: 'default', id: 'girl' },
      { theme: '../evil', id: 'x' },      // 主题名带路径 → 丢
      { theme: 'ok', id: '../../etc' },   // id 带路径 → 丢
      { theme: 'ok' },                    // 没 id → 丢
    ])).toEqual([{ theme: 'default', id: 'girl' }]);
  });

  it('全非法 / 空 → null', () => {
    expect(sanitizeSkin(null)).toBeNull();
    expect(sanitizeSkin([])).toBeNull();
    expect(sanitizeSkin([{ theme: 'a/b', id: 'c' }])).toBeNull();
  });

  it('★ 顶到上限：挤掉最老的一条，新的照样进得来 ★', () => {
    // 31 个主题，第 1 个（T0）最老 → 应该被顶掉，T30 进来
    const many = Array.from({ length: 31 }, (_, i) => ({ theme: `T${i}`, id: 'x' }));
    const out = sanitizeSkin(many) as Array<{ theme: string; id: string }>;
    expect(out.length).toBe(30);
    expect(out[0].theme).toBe('T1');       // 最老的 T0 已不在
    expect(out[29].theme).toBe('T30');     // 最新的进来了
    expect(out.some((x) => x.theme === 'T0')).toBe(false);
  });

  it('同主题更新不挪位置（"最老"看的是第一次加进来的顺序）', () => {
    const base = Array.from({ length: 30 }, (_, i) => ({ theme: `T${i}`, id: 'x' }));
    const out = sanitizeSkin(
      base.concat([{ theme: 'T0', id: 'changed' }]),   // 更新最老那条，再顶一个新的没用上
    ) as Array<{ theme: string; id: string }>;
    expect(out.length).toBe(30);
    expect(out[0]).toEqual({ theme: 'T0', id: 'changed' });   // 位置没变、值变了
  });
});

describe('mergeSkin（按主题合并）', () => {
  it('第一个主题', () => {
    expect(mergeSkin(null, [{ theme: 'default', id: 'man' }]))
      .toEqual([{ theme: 'default', id: 'man' }]);
  });

  it('同主题再传 = 换头像（改 id，不新增一项）', () => {
    expect(mergeSkin([{ theme: 'default', id: 'man' }], [{ theme: 'default', id: 'girl' }]))
      .toEqual([{ theme: 'default', id: 'girl' }]);
  });

  it('新主题 = 追加一项', () => {
    expect(mergeSkin([{ theme: 'default', id: 'girl' }], [{ theme: '赛博', id: 'robot' }]))
      .toEqual([
        { theme: 'default', id: 'girl' },
        { theme: '赛博', id: 'robot' },
      ]);
  });

  it('★ 切回旧主题换回来：只改旧项，别的主题那项还在 ★', () => {
    const kept = [
      { theme: 'default', id: 'girl' },
      { theme: '赛博', id: 'robot' },
    ];
    expect(mergeSkin(kept, [{ theme: 'default', id: 'man' }]))
      .toEqual([
        { theme: 'default', id: 'man' },
        { theme: '赛博', id: 'robot' },
      ]);
  });

  it('传进来的全是坏值 = 不改动已有数据', () => {
    const kept = [{ theme: 'default', id: 'girl' }];
    expect(mergeSkin(kept, [{ theme: '../x', id: 'y' }])).toEqual(kept);
  });

  it('本来就是空的、传进来也没值 → null', () => {
    expect(mergeSkin(null, null)).toBeNull();
  });

  it('★ 合并也不会超上限：旧的满了就挤掉最老的 ★', () => {
    const full = Array.from({ length: 30 }, (_, i) => ({ theme: `T${i}`, id: 'x' }));
    const out = mergeSkin(full, [{ theme: '新主题', id: 'robot' }]) as Array<{ theme: string; id: string }>;
    expect(out.length).toBe(30);
    expect(out.some((x) => x.theme === 'T0')).toBe(false);       // 最老的被顶掉
    expect(out[out.length - 1]).toEqual({ theme: '新主题', id: 'robot' });
  });
});
