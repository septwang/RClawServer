/**
 * ============================================================
 * sessionManager 会话管理模块测试
 * ============================================================
 * 
 * 测试会话文件的创建、追加和查询。
 * 
 * 存储机制：
 *   - 会话文件：/workspace/group/sessions/{date}_{seq}.json
 *   - 自动创建新会话当文件超过大小限制
 *   - 每次追加消息同时存入 conversations 表
 * ============================================================
 */

// mock 掉向量化，避免卡住
vi.mock("../../dist/builtin/utils/conversation.js", () => ({
  saveConversation: vi.fn().mockResolvedValue(true),
}));

import fs from 'fs';
import path from 'path';
import * as sessionManager from '../../dist/src/sessionManager.js';

// ============================================================
// 会话目录路径
// ============================================================

const SESSIONS_DIR = '/workspace/group/sessions';

// ============================================================
// 辅助函数：清空 sessions 目录
// ============================================================

function cleanSessions() {
  if (fs.existsSync(SESSIONS_DIR)) {
    fs.rmSync(SESSIONS_DIR, { recursive: true, force: true });
  }
}

function ensureSessionsDir() {
  if (!fs.existsSync(SESSIONS_DIR)) {
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  }
}

// ============================================================
// getCurrentSessionFile - 获取当前会话
// ============================================================

describe('getCurrentSessionFile', () => {
  beforeEach(() => { cleanSessions(); });
  afterEach(() => { cleanSessions(); });

  it('should return null when no sessions exist', async () => {
    const result = await sessionManager.getCurrentSessionFile();
    expect(result).toBeNull();
  });

  it('should return the only session when one exists', async () => {
    ensureSessionsDir();
    const sessionData = {
      session_id: '20260426_1',
      created_at: Date.now(),
      last_updated: Date.now(),
      message_count: 1,
      messages: [{ role: 'user', content: 'Hello', timestamp: Date.now() }],
    };
    fs.writeFileSync(
      path.join(SESSIONS_DIR, '20260426_1.json'),
      JSON.stringify(sessionData)
    );

    const result = await sessionManager.getCurrentSessionFile();
    expect(result).not.toBeNull();
    expect(result!.data.session_id).toBe('20260426_1');
  });
});

// ============================================================
// createNewSessionFile - 创建新会话
// ============================================================

describe('createNewSessionFile', () => {
  beforeEach(() => { cleanSessions(); });
  afterEach(() => { cleanSessions(); });

  it('should create a new session file with initial message', async () => {
    const filePath = await sessionManager.createNewSessionFile({
      role: 'user',
      content: 'First message',
      timestamp: Date.now(),
    });

    expect(fs.existsSync(filePath)).toBe(true);

    const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    expect(data.session_id).toBeDefined();
    expect(data.message_count).toBe(1);
    expect(data.messages[0].role).toBe('user');
    expect(data.messages[0].content).toBe('First message');
  });

  it('should create session without initial message', async () => {
    const filePath = await sessionManager.createNewSessionFile(undefined);

    expect(fs.existsSync(filePath)).toBe(true);

    const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    expect(data.message_count).toBe(0);
    expect(data.messages).toEqual([]);
  });

  it('should increment sequence number for same date', async () => {
    await sessionManager.createNewSessionFile({
      role: 'user',
      content: 'First',
      timestamp: Date.now(),
    });
    await sessionManager.createNewSessionFile({
      role: 'user',
      content: 'Second',
      timestamp: Date.now(),
    });

    const files = fs.readdirSync(SESSIONS_DIR).filter(f => f.endsWith('.json')).sort();
    expect(files.length).toBeGreaterThanOrEqual(2);
  });
});

// ============================================================
// appendMessage - 追加消息
// ============================================================

describe('appendMessage', () => {
  beforeEach(() => { cleanSessions(); });
  afterEach(() => { cleanSessions(); });

  it('should create new session if none exists', async () => {
    // ⚠️ 生产要求 message.id（dist/src/sessionManager.js:100-103）：
    //    没有 id 会直接 log error 并 return，什么都不写。
    //    老测试不给 id，于是连 sessions 目录都没被创建 → 后面 readdir 直接 ENOENT。
    await sessionManager.appendMessage({
      id: 'test-msg-create-' + Date.now(),
      role: 'user',
      content: 'Auto-created session message',
      timestamp: Date.now(),
    });

    const files = fs.readdirSync(SESSIONS_DIR).filter(f => f.endsWith('.json'));
    expect(files.length).toBe(1);
  });

  it('should append to existing session', async () => {
    // 先创建会话
    await sessionManager.createNewSessionFile({
      role: 'user',
      content: 'Initial message',
      timestamp: Date.now(),
    });

    // 获取当前会话
    const current = await sessionManager.getCurrentSessionFile();
    const initialCount = current!.data.message_count;

    // 追加消息（必须有 id，否则 appendMessage 会拒绝写入）
    await sessionManager.appendMessage({
      id: 'test-msg-append-' + Date.now(),
      role: 'assistant',
      content: 'Reply message',
      timestamp: Date.now(),
    });

    // 重新读取
    const updated = await sessionManager.getCurrentSessionFile();
    expect(updated!.data.message_count).toBe(initialCount + 1);
    expect(updated!.data.messages[updated!.data.messages.length - 1].content).toBe('Reply message');
  });
});

// ============================================================
// getCurrentSessionId - 获取当前会话 ID
// ============================================================

describe('getCurrentSessionId', () => {
  beforeEach(() => { cleanSessions(); });
  afterEach(() => { cleanSessions(); });

  it('should return null when no session', async () => {
    const id = await sessionManager.getCurrentSessionId();
    expect(id).toBeNull();
  });

  it('should return session ID after creating session', async () => {
    await sessionManager.createNewSessionFile({
      role: 'user',
      content: 'Get ID test',
      timestamp: Date.now(),
    });

    const id = await sessionManager.getCurrentSessionId();
    expect(id).toBeDefined();
    expect(typeof id).toBe('string');
    expect(id!.length).toBeGreaterThan(0);
  });
});

// ============================================================
// loadAllMessages - 加载所有消息
// ============================================================

describe('loadAllMessages', () => {
  beforeEach(() => { cleanSessions(); });
  afterEach(() => { cleanSessions(); });

  it('should return empty array when no sessions', async () => {
    const messages = await sessionManager.loadAllMessages();
    expect(Array.isArray(messages)).toBe(true);
    expect(messages.length).toBe(0);
  });

  it('should return previously stored messages', async () => {
    await sessionManager.appendMessage({
      id: 'test-msg-load-' + Date.now(),
      role: 'user',
      content: 'Load test message',
      timestamp: Date.now(),
    });

    const messages = await sessionManager.loadAllMessages();
    expect(messages.length).toBeGreaterThan(0);
    expect(messages[0].content).toBe('Load test message');
  });
});
// ============================================================
// 历史进上下文时的【原因标记】
//
// 为什么重要：模型回放历史时，如果只看到"CANCELLED / FAILED"这种笼统字眼，
//   它不知道该怎么办（是让用户去充值？等会儿重试？还是这条不用管了？）。
//   所以标记里要带【机器可读的原因码】：
//     [FAILED — reason: INSUFFICIENT_BALANCE — …]
//     [CANCELLED — reason: USER_STOPPED — …]
// ============================================================

describe('loadConversationHistory - 原因标记', () => {
  beforeEach(() => { cleanSessions(); });
  afterEach(() => { cleanSessions(); });

  it('失败的那轮：带 failureCode（比如没钱）', async () => {
    await sessionManager.appendMessage({
      id: 'm-fail-1', role: 'user', content: '帮我总结一下', timestamp: Date.now(),
    });
    await sessionManager.markMessageFailed('m-fail-1', 'INSUFFICIENT_BALANCE', 'API 402 Insufficient Balance');

    const history = await sessionManager.loadConversationHistory(10);
    const line = history.find((m) => m.content.includes('帮我总结一下'))!.content;
    console.log('MARK_FAILED:', line);
    expect(line).toContain('[FAILED — reason: INSUFFICIENT_BALANCE —');
    // ★ 必须说清【是什么原因】★（不是一句通用话）
    expect(line).toContain('out of credit (HTTP 402)');
    // 提供方原话也带上（截断成单行）
    expect(line).toContain('the provider said: "API 402 Insufficient Balance"');
    // ★ 但不能教模型怎么做 ★（怎么应对由模型自己判断）
    expect(line).not.toContain('top up');
    expect(line).not.toContain('pointless');
    expect(line).not.toContain('you may retry');
    expect(line).not.toContain('tell the user');
  });

  it('每种失败原因的话术都不一样（临时性错误 vs 不可重试）', async () => {
    await sessionManager.appendMessage({ id: 'm-to', role: 'user', content: '超时那条', timestamp: Date.now() });
    await sessionManager.markMessageFailed('m-to', 'TIMEOUT', 'ETIMEDOUT');
    const line = (await sessionManager.loadConversationHistory(10)).find((x) => x.content.includes('超时那条'))!.content;
    console.log('MARK_TIMEOUT:', line);
    expect(line).toContain('reason: TIMEOUT');
    expect(line).toContain('timed out, all retries used up');   // 超时专属描述
    expect(line).not.toContain('you may retry');                 // 不给建议
    expect(line).not.toContain('transient');
  });

  it('被取消的那轮：带 cancelReason', async () => {
    await sessionManager.appendMessage({
      id: 'm-cancel-1', role: 'user', content: '这个先别做了', timestamp: Date.now(),
    });
    await sessionManager.markMessageCancelled('m-cancel-1', 'USER_STOPPED');

    const history = await sessionManager.loadConversationHistory(10);
    const line = history.find((m) => m.content.includes('这个先别做了'))!.content;
    console.log('MARK_CANCELLED:', line);
    expect(line).toContain('[CANCELLED — reason: USER_STOPPED —');
    expect(line).toContain('pressed stop');           // 取消专属说法
    expect(line).toContain('ignore its content');
  });

  it('老数据没有原因码时：标记照常渲染，不出现 "reason: undefined"', async () => {
    await sessionManager.appendMessage({
      id: 'm-old-1', role: 'user', content: '老消息', timestamp: Date.now(),
    });
    // 模拟老格式：只置 failed，没有 failureCode
    const current = await sessionManager.getCurrentSessionFile();
    const m = (current!.data.messages as any[]).find((x) => x.id === 'm-old-1');
    m.failed = true;
    await fs.writeFileSync(current!.path, JSON.stringify(current!.data, null, 2));

    const history = await sessionManager.loadConversationHistory(10);
    const line = history.find((x) => x.content.includes('老消息'))!.content;
    expect(line).toContain('[FAILED —');                 // 标记还在
    expect(line).not.toContain('undefined');             // 但不能出现 undefined
    expect(line).not.toContain('reason:');
    expect(line).toContain('the model call failed or returned nothing');   // 用兜底描述
    expect(line).toContain('did not complete');
  });

  it('重试成功后 clearMessageFailed 清掉失败标记（且不碰取消标记）', async () => {
    await sessionManager.appendMessage({ id: 'm-retry', role: 'user', content: '会重试的消息', timestamp: Date.now() });
    await sessionManager.markMessageFailed('m-retry', 'SERVER_ERROR', '500');
    let line = (await sessionManager.loadConversationHistory(10)).find((x) => x.content.includes('会重试的消息'))!.content;
    expect(line).toContain('reason: SERVER_ERROR');

    await sessionManager.clearMessageFailed('m-retry');
    line = (await sessionManager.loadConversationHistory(10)).find((x) => x.content.includes('会重试的消息'))!.content;
    expect(line).not.toContain('FAILED');
    expect(line).not.toContain('SERVER_ERROR');
  });
});

// ============================================================
// 用户消息的 id 要注入上下文（Agent 回复的 id 不注入，避免歧义）
//
// 目的：模型看到 [User Msg ID: xxx] 就能把"这一轮"和过程记录对上
//       （trace.db 里同 id 的那一行），也能拿它去调 get_process_trace。
// ============================================================

describe('loadConversationHistory - 用户消息 id', () => {
  beforeEach(() => { cleanSessions(); });
  afterEach(() => { cleanSessions(); });

  it('用户消息带 [User Msg ID: …]；Agent 回复不带', async () => {
    await sessionManager.appendMessage({
      id: 'u-abc-123', role: 'user', content: '帮我总结 a.md', timestamp: Date.now(),
    });
    await sessionManager.appendMessage({
      id: 'a-def-456', role: 'assistant', content: '好的，我来总结', timestamp: Date.now(),
    });

    const history = await sessionManager.loadConversationHistory(10);
    const userLine = history.find((m) => m.content.includes('帮我总结 a.md'))!.content;
    const assistantLine = history.find((m) => m.content.includes('好的，我来总结'))!.content;

    console.log('USER_LINE:', userLine);
    console.log('ASSISTANT_LINE:', assistantLine);

    expect(userLine).toContain('[User Msg ID: u-abc-123]');
    expect(userLine).toContain('帮我总结 a.md');           // 原文没被破坏
    expect(assistantLine).not.toContain('[User Msg ID');    // ★回复不带★
  });
});
