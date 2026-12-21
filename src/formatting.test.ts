import { describe, it, expect } from 'vitest';

import { ASSISTANT_NAME, TRIGGER_PATTERN } from './config.js';
import {
  escapeXml,
  formatMessages,
  formatOutbound,
  stripInternalTags,
} from './router.js';
import { NewMessage } from './types.js';

function makeMsg(overrides: Partial<NewMessage> = {}): NewMessage {
  return {
    id: '1',
    chat_jid: 'group@g.us',
    sender: '123@s.whatsapp.net',
    sender_name: 'Alice',
    content: 'hello',
    timestamp: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

// --- escapeXml ---

describe('escapeXml', () => {
  it('escapes ampersands', () => {
    expect(escapeXml('a & b')).toBe('a &amp; b');
  });

  it('escapes less-than', () => {
    expect(escapeXml('a < b')).toBe('a &lt; b');
  });

  it('escapes greater-than', () => {
    expect(escapeXml('a > b')).toBe('a &gt; b');
  });

  it('escapes double quotes', () => {
    expect(escapeXml('"hello"')).toBe('&quot;hello&quot;');
  });

  it('handles multiple special characters together', () => {
    expect(escapeXml('a & b < c > d "e"')).toBe(
      'a &amp; b &lt; c &gt; d &quot;e&quot;',
    );
  });

  it('passes through strings with no special chars', () => {
    expect(escapeXml('hello world')).toBe('hello world');
  });

  it('handles empty string', () => {
    expect(escapeXml('')).toBe('');
  });
});

// --- formatMessages ---

describe('formatMessages', () => {
  const TZ = 'UTC';
  // ★ 时间戳用【毫秒字符串】★
  //   formatMessages 里是 parseInt(timestamp)，生产数据就是毫秒串。
  //   原来测试用 ISO 串 → parseInt('2024-01-01…') = 2024 → 时间会算成 1970 年 ✗
  const TS_2024_01_01 = String(Date.UTC(2024, 0, 1, 0, 0, 0));        // 2024-01-01T00:00:00Z
  const TS_2024_01_01_1830 = String(Date.UTC(2024, 0, 1, 18, 30, 0)); // 2024-01-01T18:30:00Z

  it('header 是带属性的自闭合标签：时区 / 时间 / 发送者', () => {
    const result = formatMessages([makeMsg({ timestamp: TS_2024_01_01 })], TZ);
    // ★ 消费方（container/agent-runner/src/messageHandler.ts）就是按
    //   User_Current_Timezone 解析的 —— 契约以它为准，所以这里断言属性形式 ★
    expect(result).toContain('User_Current_Timezone="UTC"');
    expect(result).toContain('User_Current_Time="');
    expect(result).toContain('Sender="User"');
    expect(result).toContain('Jan 1, 2024');
  });

  it('消息体：每条一个 <message>，包在 <messages> 里', () => {
    const msgs = [
      makeMsg({ id: '1', content: 'hi', timestamp: TS_2024_01_01 }),
      makeMsg({ id: '2', content: 'hey', timestamp: TS_2024_01_01 }),
    ];
    const result = formatMessages(msgs, TZ);
    expect(result).toContain('<messages>');
    expect(result).toContain('<message>hi</message>');
    expect(result).toContain('<message>hey</message>');
    expect(result).toContain('</messages>');
  });

  it('位置 / 设备作为属性出现在 header，且排在时区之前', () => {
    const result = formatMessages(
      [makeMsg({ timestamp: TS_2024_01_01 })],
      TZ,
      '上海市 · 31.2,121.4',
      'MEIZU 20 Pro · Android 16',
    );
    expect(result).toContain('User_Current_Location="上海市 · 31.2,121.4"');
    expect(result).toContain('User_Current_Device="MEIZU 20 Pro · Android 16"');
    // agent-runner 的正则要求 Timezone 紧跟 Time → 位置/设备必须在前面
    expect(result.indexOf('User_Current_Location')).toBeLessThan(
      result.indexOf('User_Current_Timezone'),
    );
  });

  it('位置 / 设备里的特殊字符会被转义', () => {
    const result = formatMessages([makeMsg({ timestamp: TS_2024_01_01 })], TZ, 'A & B <Co>', 'D "x"');
    expect(result).toContain('User_Current_Location="A &amp; B &lt;Co&gt;"');
    expect(result).toContain('User_Current_Device="D &quot;x&quot;"');
  });

  it('★ 消息内容不做 XML 转义 ★（content 本身是 JSON，消费方按原文取）', () => {
    const payload = '{"items":[{"content":"<b>hi</b>"}]}';
    const result = formatMessages([makeMsg({ content: payload, timestamp: TS_2024_01_01 })], TZ);
    expect(result).toContain('<message>' + payload + '</message>');
    expect(result).not.toContain('&lt;b&gt;hi&lt;/b&gt;');
  });

  it('空数组 → 返回空串，不抛错', () => {
    expect(formatMessages([], TZ)).toBe('');
  });

  it('按给定时区换算时间', () => {
    // 2024-01-01T18:30:00Z 在 America/New_York 是 1:30 PM
    const result = formatMessages([makeMsg({ timestamp: TS_2024_01_01_1830 })], 'America/New_York');
    expect(result).toContain('1:30');
    expect(result).toContain('PM');
    expect(result).toContain('User_Current_Timezone="America/New_York"');
  });
});
describe('TRIGGER_PATTERN', () => {
  const name = ASSISTANT_NAME;
  const lower = name.toLowerCase();
  const upper = name.toUpperCase();

  it('matches @name at start of message', () => {
    expect(TRIGGER_PATTERN.test(`@${name} hello`)).toBe(true);
  });

  it('matches case-insensitively', () => {
    expect(TRIGGER_PATTERN.test(`@${lower} hello`)).toBe(true);
    expect(TRIGGER_PATTERN.test(`@${upper} hello`)).toBe(true);
  });

  it('does not match when not at start of message', () => {
    expect(TRIGGER_PATTERN.test(`hello @${name}`)).toBe(false);
  });

  it('does not match partial name like @NameExtra (word boundary)', () => {
    expect(TRIGGER_PATTERN.test(`@${name}extra hello`)).toBe(false);
  });

  it('matches with word boundary before apostrophe', () => {
    expect(TRIGGER_PATTERN.test(`@${name}'s thing`)).toBe(true);
  });

  it('matches @name alone (end of string is a word boundary)', () => {
    expect(TRIGGER_PATTERN.test(`@${name}`)).toBe(true);
  });

  it('matches with leading whitespace after trim', () => {
    // The actual usage trims before testing: TRIGGER_PATTERN.test(m.content.trim())
    expect(TRIGGER_PATTERN.test(`@${name} hey`.trim())).toBe(true);
  });
});

// --- Outbound formatting (internal tag stripping + prefix) ---

describe('stripInternalTags', () => {
  it('strips single-line internal tags', () => {
    expect(stripInternalTags('hello <internal>secret</internal> world')).toBe(
      'hello  world',
    );
  });

  it('strips multi-line internal tags', () => {
    expect(
      stripInternalTags('hello <internal>\nsecret\nstuff\n</internal> world'),
    ).toBe('hello  world');
  });

  it('strips multiple internal tag blocks', () => {
    expect(
      stripInternalTags('<internal>a</internal>hello<internal>b</internal>'),
    ).toBe('hello');
  });

  it('returns empty string when text is only internal tags', () => {
    expect(stripInternalTags('<internal>only this</internal>')).toBe('');
  });
});

describe('formatOutbound', () => {
  it('returns text with internal tags stripped', () => {
    expect(formatOutbound('hello world')).toBe('hello world');
  });

  it('returns empty string when all text is internal', () => {
    expect(formatOutbound('<internal>hidden</internal>')).toBe('');
  });

  it('strips internal tags from remaining text', () => {
    expect(
      formatOutbound('<internal>thinking</internal>The answer is 42'),
    ).toBe('The answer is 42');
  });
});

// --- Trigger gating with requiresTrigger flag ---

describe('trigger gating (requiresTrigger interaction)', () => {
  // Replicates the exact logic from processGroupMessages and startMessageLoop:
  //   if (!isMainGroup && group.requiresTrigger !== false) { check trigger }
  function shouldRequireTrigger(
    isMainGroup: boolean,
    requiresTrigger: boolean | undefined,
  ): boolean {
    return !isMainGroup && requiresTrigger !== false;
  }

  function shouldProcess(
    isMainGroup: boolean,
    requiresTrigger: boolean | undefined,
    messages: NewMessage[],
  ): boolean {
    if (!shouldRequireTrigger(isMainGroup, requiresTrigger)) return true;
    return messages.some((m) => TRIGGER_PATTERN.test(m.content.trim()));
  }

  it('main group always processes (no trigger needed)', () => {
    const msgs = [makeMsg({ content: 'hello no trigger' })];
    expect(shouldProcess(true, undefined, msgs)).toBe(true);
  });

  it('main group processes even with requiresTrigger=true', () => {
    const msgs = [makeMsg({ content: 'hello no trigger' })];
    expect(shouldProcess(true, true, msgs)).toBe(true);
  });

  it('non-main group with requiresTrigger=undefined requires trigger (defaults to true)', () => {
    const msgs = [makeMsg({ content: 'hello no trigger' })];
    expect(shouldProcess(false, undefined, msgs)).toBe(false);
  });

  it('non-main group with requiresTrigger=true requires trigger', () => {
    const msgs = [makeMsg({ content: 'hello no trigger' })];
    expect(shouldProcess(false, true, msgs)).toBe(false);
  });

  it('non-main group with requiresTrigger=true processes when trigger present', () => {
    const msgs = [makeMsg({ content: `@${ASSISTANT_NAME} do something` })];
    expect(shouldProcess(false, true, msgs)).toBe(true);
  });

  it('non-main group with requiresTrigger=false always processes (no trigger needed)', () => {
    const msgs = [makeMsg({ content: 'hello no trigger' })];
    expect(shouldProcess(false, false, msgs)).toBe(true);
  });
});
