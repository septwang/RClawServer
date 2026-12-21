import { beforeEach, describe, expect, it } from 'vitest';

import { _initTestDatabase, getDatabase, setRegisteredGroup } from './db.js';
import { sendProjectAuthorizationAgentMessage } from './project-agent-notify.js';

beforeEach(() => {
  _initTestDatabase();
  setRegisteredGroup('a1', {
    name: 'Alpha', folder: 'a1', trigger: '', added_at: '2026-12-01T00:00:00.000Z',
  });
  setRegisteredGroup('b1', {
    name: 'Bravo', folder: 'b1', trigger: '', added_at: '2026-12-01T00:00:00.000Z',
  });
});

describe('Project authorization Agent notification', () => {
  it('stores an Agent-to-Agent message from the accepting Agent to the initiating Agent', () => {
    sendProjectAuthorizationAgentMessage('b1', 'a1', '我已接受邀请');
    const row = getDatabase()
      .prepare('SELECT chat_jid, sender, content, is_from_me, is_bot_message, agent_status FROM messages WHERE chat_jid = ? ORDER BY timestamp DESC LIMIT 1')
      .get('a1') as any;
    expect(row.chat_jid).toBe('a1');
    expect(row.sender).toBe('b1');
    // 有显示名时是 "显示名 (jid)"，测试环境取不到用户侧显示名时按 jid 兜底。
    expect(row.content).toMatch(/\[INTERNAL AGENT MESSAGE from (Bravo \(b1\)|b1)\]: 我已接受邀请/);
    expect(row.content).not.toContain('[Project 通知]');
    expect(row.is_from_me).toBe(0);
    expect(row.is_bot_message).toBe(0);
    expect(row.agent_status).toBe('pending');
  });
});
