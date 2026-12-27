import { describe, it, expect, vi, beforeEach } from 'vitest';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';

const mockDb = {
  prepare: vi.fn().mockReturnValue({
    all: vi.fn().mockReturnValue([]),
    get: vi.fn().mockReturnValue(undefined),
    run: vi.fn().mockReturnValue({ changes: 0 }),
  }),
  // ★ exec 也要有 ★：userDatabase 初始化时会 db.exec('CREATE TABLE ...') →
  //   少了它报 "userDb.exec is not a function"
  exec: vi.fn(),
  close: vi.fn(),
};

vi.mock('../../../logger.js', () => ({
  logger: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn()
  }
}));

vi.mock('better-sqlite3', () => {
  return {
    __esModule: true,
    default: function(this: typeof mockDb) {
      return mockDb;
    }
  };
});

vi.mock('../../internalUtils/websocketCrypto.js', () => ({
  decryptAuthMessage: vi.fn().mockReturnValue({ success: false }),
  decryptMessage: vi.fn().mockReturnValue({ success: false }),
  encryptMessage: vi.fn().mockReturnValue(null),
  isReady: vi.fn().mockReturnValue(false),
  setSessionWs: vi.fn(),
  setSessionUserId: vi.fn(),
  removeSession: vi.fn()
}));

// ★ 状态的"数据来源"固定成一个可重试失败的行 ★
//   为什么要 mock 这两个查询：
//     ① 本文件把 better-sqlite3 整个 mock 掉了 ⇒ db.ts 的连接句柄没初始化，
//        buildAgentState 会走 catch 兜底（日志里刷 [DB] failed to query ✗ 噪声）
//     ② 固定成 retrying 才能断言"原因码 / 退避秒数"这些【预览要用的字段】真的在里面 ✓
//        （SDK 靠 failureCode 写中英文、靠 retryDelayMs 说"约 10 秒后"）
//   其余导出保持原样（importOriginal）✓ 不影响本文件其它用例 ✓
vi.mock('../../../db.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../db.js')>()),
  getPendingUserQuestion: vi.fn().mockReturnValue(undefined),
  getLatestMessageStatus: vi.fn().mockReturnValue({
    id: 'msg-1',
    client_msg_id: 'cm-1',
    agent_status: 'retrying',
    failure_code: 'TIMEOUT',
    failure_text: 'raw error',
    retry_count: 2,
    timestamp: '111',
    seq: 1,
  }),
}));

const {
  handleMessage,
  handleClose,
  handleError,
  initHandlers,
  sendToAgent,
  kickUserSessions,
} = await import('../../handlers/websocketHandler.js');

const wsCrypto = await import('../../internalUtils/websocketCrypto.js');

const { logger } = await import('../../../logger.js');

describe('websocketHandler', () => {
  let mockWs: any;

  beforeEach(() => {
    vi.clearAllMocks();
    mockDb.prepare.mockReturnValue({
      all: vi.fn().mockReturnValue([])
    });

    mockWs = {
      send: vi.fn(),
      close: vi.fn(),
      readyState: 1
    };
  });

  describe('handleMessage', () => {
    it('应该拒绝无效的JSON格式', async () => {
      await handleMessage(mockWs, Buffer.from('invalid-json'));
      expect(mockWs.send).toHaveBeenCalledWith(
        JSON.stringify({ type: 'error', error: '无效的 JSON' })
      );
    });

    it('应该处理ping消息', async () => {
      await handleMessage(mockWs, Buffer.from(JSON.stringify({ type: 'ping' })));
      expect(mockWs.send).toHaveBeenCalledWith(
        JSON.stringify({ type: 'pong' })
      );
    });

    it('应该拒绝未知的消息类型', async () => {
      await handleMessage(mockWs, Buffer.from(JSON.stringify({ type: 'unknown' })));
      expect(mockWs.send).toHaveBeenCalledWith(
        JSON.stringify({ type: 'error', error: '未知类型: unknown' })
      );
    });

    it('应该处理认证消息', async () => {
      (wsCrypto.decryptAuthMessage as any).mockReturnValue({
        success: true,
        userId: 'test-user',
        token: 'test-token'
      });

      await handleMessage(mockWs, Buffer.from(JSON.stringify({
        type: 'auth_encrypted',
        device_id: 'test-device',
        encrypted_key: 'test-key',
        encrypted_data: 'test-data',
        signature: 'test-signature'
      })));

      expect(wsCrypto.decryptAuthMessage).toHaveBeenCalled();
    });

    it('应该拒绝格式错误的认证消息', async () => {
      await handleMessage(mockWs, Buffer.from(JSON.stringify({
        type: 'auth_encrypted'
      })));

      expect(mockWs.close).toHaveBeenCalled();
    });

    it('应该拒绝认证失败的消息', async () => {
      (wsCrypto.decryptAuthMessage as any).mockReturnValue({
        success: false,
        error: '认证失败'
      });

      await handleMessage(mockWs, Buffer.from(JSON.stringify({
        type: 'auth_encrypted',
        device_id: 'test-device',
        encrypted_key: 'test-key',
        encrypted_data: 'test-data',
        signature: 'test-signature'
      })));

      expect(mockWs.send).toHaveBeenCalledWith(
        JSON.stringify({ type: 'auth_failed', error: '认证失败' })
      );
      expect(mockWs.close).toHaveBeenCalled();
    });
  });

  describe('handleClose', () => {
    it('应该清理会话映射', () => {
      mockWs.sessionId = 'test-session';
      mockWs.userId = 'test-user';
      mockWs.deviceId = 'test-device';

      handleClose(mockWs);

      expect(wsCrypto.removeSession).toHaveBeenCalledWith('test-device');
    });

    it('应该处理没有会话信息的连接', () => {
      handleClose(mockWs);
      expect(wsCrypto.removeSession).not.toHaveBeenCalled();
    });
  });

  describe('handleError', () => {
    it('应该记录错误日志', () => {
      const testError = new Error('Test error');
      mockWs.deviceId = 'test-device';

      handleError(mockWs, testError);

      expect(logger.error).toHaveBeenCalled();
    });
  });

  describe('initHandlers', () => {
    it('应该初始化业务处理器', () => {
      const testChannel = { name: 'test-channel', opts: {} };
      initHandlers(testChannel);

      expect(logger.info).toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // ★ Agent 状态（state）联调回归 ★
  //
  //   守的是三处"单测看起来没事、一联调就是空的 / 就是漏的"的地方：
  //     ① 鉴权后的 state_snapshot 必须【只含这个用户名下】的 agent
  //        （曾经发的是整个实例的 registered_groups ⇒ 会串到别人的 agent ✗）
  //     ② sendToAgent 必须把 state 本体带出去
  //        （它内部【重新拼】了一个对象，曾经漏了 state ⇒ 手机收到 state: undefined ✗）
  //     ③ state_query 的 jid / id 必须从 msg.data 读
  //        （客户端走 Rust 的 send_encrypted，明文是 { type, data, client_msg_id }；
  //          顶层读 msg.jid 永远是 undefined ⇒ 静默不回 ✗）
  //
  //   ★★ 鉴权之后【没有明文业务载荷】★★（这一条是硬规格，前面两处就是在这上面栽的）：
  //     线上每一帧只能是 { type:'encrypted_message', data:<AES> } 信封；
  //     业务对象（type:'state' / 'state_snapshot' / ack / message …）全部在【加密前】的明文里，
  //     由客户端 Rust 解密后交给 SDK ✓
  //     ⇒ 所以下面每个用例都【两头都断言】：
  //          · 线上：有 encrypted_message 信封、且【不存在】同类型的明文帧 ✗
  //          · 加密前明文：业务字段真的在里面（这才是 SDK 会看到的东西 ✓）
  //     （只有 ping / pong / auth_success / auth_failed / kicked 这些连接层控制帧是明文 ✓）
  // ==========================================================================
  describe('agent 状态（state）', () => {
    // 一个"假 local-users.db"：两个用户，各一个 agent（归属关系就在 wizard_data.agents 里）
    const USER_A = { id: 'user-a', wizard_data: JSON.stringify({ agents: { 'agent-a': { name: 'A' } } }) };
    const USER_B = { id: 'user-b', wizard_data: JSON.stringify({ agents: { 'agent-b': { name: 'B' } } }) };
    const USERS = [USER_A, USER_B];

    /** 让本次用例的用户库查询落到上面那两个假用户 */
    function mockUserDb() {
      mockDb.prepare.mockImplementation(((sql: string) => ({
        // getUserIdByAgentJid: 'SELECT id, wizard_data FROM users' → .all()
        // getUserWizardData : 'SELECT wizard_data FROM users WHERE id = ?' → .get(userId)
        all: () => (/FROM users\b/.test(sql) ? USERS : []),
        get: (id?: any) => (/FROM users\b/.test(sql) ? USERS.find(u => u.id === id) : undefined),
        run: () => ({ changes: 0 }),
      })) as any);
    }

    /** 走一遍【真实】鉴权流程：把 userId / deviceId 登记进模块内的映射表（不 mock 这一步） */
    async function authAs(ws: any, userId: string, deviceId: string) {
      (wsCrypto.decryptAuthMessage as any).mockReturnValue({ success: true, userId });
      (wsCrypto.isReady as any).mockReturnValue(true);
      (wsCrypto.encryptMessage as any).mockReturnValue('ENC');   // 加密可用（默认可用 ✓）
      await handleMessage(ws, Buffer.from(JSON.stringify({
        type: 'auth_encrypted',
        device_id: deviceId,
        encrypted_key: 'k',
        encrypted_data: 'd',
        signature: 's',
      })));
    }

    /** 线上真正发出去的每一帧（都应是 encrypted_message 信封，业务帧在 data 里） */
    function wire(ws: any): any[] {
      return ws.send.mock.calls.map((c: any[]) => JSON.parse(c[0]));
    }

    /** 线上同类型的【明文业务帧】有几条（规格要求：永远 0 条 ✗） */
    function plaintextFrames(ws: any, type: string): any[] {
      return wire(ws).filter(f => f.type === type);
    }

    /** 交给 encryptMessage 的每一段明文 = 客户端解密后会看到的东西 */
    function plains(): any[] {
      return (wsCrypto.encryptMessage as any).mock.calls
        .map((c: any[]) => { try { return JSON.parse(c[1]); } catch { return null; } })
        .filter(Boolean);
    }

    /** 其中某一种业务类型的那一段明文 */
    function plainOf(type: string): any {
      return plains().find(p => p && p.type === type) || {};
    }

    it('① 鉴权后推的 state_snapshot 只含【这个用户名下】的 agent（且是最小集 · 加密外发）', async () => {
      mockUserDb();
      await authAs(mockWs, 'user-a', 'dev-a');

      // ---- 加密前明文：业务内容 ----
      const snap = plainOf('state_snapshot');
      expect(snap.type).toBe('state_snapshot');

      // ★自己的在、别人的不在★ —— 这条就是防"发整个实例"✗
      expect(Object.keys(snap.states)).toEqual(['agent-a']);
      expect(snap.states['agent-b']).toBeUndefined();

      // ★最小集 = status + 失败/重试的原因码 + 退避秒数★
      //   failureCode 必须有：预览里"正在重试 / 处理失败"的中英文是 SDK 按码写的 ✓
      //   retryDelayMs 必须有：才能说"约 10 秒后"✓（= retryDelayMsFor(2) = 5000 * 2^1）
      expect(snap.states['agent-a']).toEqual({
        status: 'retrying',
        failureCode: 'TIMEOUT',
        retryDelayMs: 10000,
      });
      // 其余一律不给（点进聊天框才用 state_query 取全量 ✓）
      ['ask', 'retryCount', 'failureText', 'clientMsgId', 'seq'].forEach(k => {
        expect(snap.states['agent-a'][k]).toBeUndefined();
      });

      // ---- 线上：必须是加密信封，且绝不能有明文快照 ✗ ----
      expect(plaintextFrames(mockWs, 'state_snapshot')).toEqual([]);
      const envs = wire(mockWs).filter(f => f.type === 'encrypted_message');
      expect(envs.length).toBe(1);
      expect(envs[0].data).toBe('ENC');       // 发的是密文（encryptMessage 的产物）✓

      handleClose(mockWs);
    });

    it('② sendToAgent 必须把 state 本体带出去（不能只发一个 type · 加密外发）', async () => {
      mockUserDb();
      await authAs(mockWs, 'user-a', 'dev-a');

      const state = { status: 'retrying', failureCode: 'TIMEOUT', retryCount: 2, retryDelayMs: 10000 };
      const ok = await sendToAgent({
        type: 'state',
        id: 's-1',
        to: 'agent-a',
        items: [],
        timestamp: 123,
        groupFolder: 'agent-a',
        state,
      });

      expect(ok).toBe(true);
      // ---- 加密前明文：state 本体必须原样在里面（修之前这里是 undefined ✗）----
      const sent = plainOf('state');
      expect(sent.to).toBe('agent-a');
      expect(sent.state).toEqual(state);
      // 和 HTTP 接口同一份形状（SDK 两条路共用一个处理函数，字段名不能改）
      expect(Object.keys(sent.state).sort()).toEqual(
        ['failureCode', 'retryCount', 'retryDelayMs', 'status'],
      );
      // ---- 线上：加密信封，且没有明文 state 帧 ✗ ----
      expect(plaintextFrames(mockWs, 'state')).toEqual([]);
      expect(wire(mockWs).some(f => f.type === 'encrypted_message' && f.data === 'ENC')).toBe(true);

      handleClose(mockWs);
    });

    it('②-b 非 state 的推送不会凭空多出一个 state 字段', async () => {
      mockUserDb();
      await authAs(mockWs, 'user-a', 'dev-a');

      const ok = await sendToAgent({
        type: 'message',
        id: 'm-1',
        to: 'agent-a',
        items: [{ content: 'hi' }],
        timestamp: 1,
        groupFolder: 'agent-a',
      });

      expect(ok).toBe(true);
      // state 是 undefined ⇒ JSON.stringify 连键都不写 ✓（老客户端 / 其它 type 零影响）
      expect('state' in plainOf('message')).toBe(false);

      handleClose(mockWs);
    });

    it('③ state_query 从 msg.data 读 jid/id，并用同形状的 state 回（id 原样带回 · 加密外发）', async () => {
      mockUserDb();
      await authAs(mockWs, 'user-a', 'dev-a');
      // 客户端上行：Rust 加密明文 { type, data, client_msg_id } ⇒ 业务字段在 data 里
      (wsCrypto.decryptMessage as any).mockReturnValue(JSON.stringify({
        type: 'state_query',
        data: { jid: 'agent-a', id: 'q-1' },
      }));
      mockWs.send.mockClear();
      (wsCrypto.encryptMessage as any).mockClear();

      await handleMessage(mockWs, Buffer.from(JSON.stringify({ type: 'encrypted_message', data: 'ENC' })));

      // ---- 加密前明文：答复就是完整 state（和 HTTP 接口逐字段相同）----
      const reply = plainOf('state');
      expect(reply.to).toBe('agent-a');
      expect(reply.id).toBe('q-1');          // ★相关 id 原样带回 ⇒ SDK 才能配对 ✓
      expect(reply.state).toEqual({
        status: 'retrying',
        failureCode: 'TIMEOUT',
        failureText: 'raw error',
        retryCount: 2,
        clientMsgId: 'cm-1',
        timestamp: '111',
        seq: 1,
        retryDelayMs: 10000,
      });
      // ---- 线上：加密信封，且【绝不能】明文回一条 state ✗ ----
      expect(plaintextFrames(mockWs, 'state')).toEqual([]);
      expect(wire(mockWs)).toEqual([{ type: 'encrypted_message', data: 'ENC' }]);

      handleClose(mockWs);
    });

    it('③-b state_query 问【别人的】agent 一律不回（越权守门）', async () => {
      mockUserDb();
      await authAs(mockWs, 'user-a', 'dev-a');
      (wsCrypto.decryptMessage as any).mockReturnValue(JSON.stringify({
        type: 'state_query',
        data: { jid: 'agent-b', id: 'q-2' },   // agent-b 属于 user-b ✗
      }));
      mockWs.send.mockClear();

      await handleMessage(mockWs, Buffer.from(JSON.stringify({ type: 'encrypted_message', data: 'ENC' })));

      expect(wire(mockWs)).toEqual([]);      // 一个字都不回 ✓

      handleClose(mockWs);
    });

    it('③-c 加密不可用时宁可不发，也绝不降级成明文', async () => {
      mockUserDb();
      (wsCrypto.encryptMessage as any).mockReturnValue(null);   // 加密不可用 ✗
      (wsCrypto.decryptAuthMessage as any).mockReturnValue({ success: true, userId: 'user-a' });
      (wsCrypto.isReady as any).mockReturnValue(true);
      await handleMessage(mockWs, Buffer.from(JSON.stringify({
        type: 'auth_encrypted', device_id: 'dev-a', encrypted_key: 'k', encrypted_data: 'd', signature: 's',
      })));

      // 快照：加不出来就不发（线上只有 auth_success 这一条控制帧 ✓）
      expect(wire(mockWs)).toEqual([{ type: 'auth_success' }]);

      // state_query：同样不发
      (wsCrypto.decryptMessage as any).mockReturnValue(JSON.stringify({
        type: 'state_query',
        data: { jid: 'agent-a', id: 'q-9' },
      }));
      mockWs.send.mockClear();
      await handleMessage(mockWs, Buffer.from(JSON.stringify({ type: 'encrypted_message', data: 'ENC' })));
      expect(wire(mockWs)).toEqual([]);

      handleClose(mockWs);
    });
  });

  describe('sendToAgent', () => {
    it('应该返回false当找不到agent所属用户', async () => {
      const result = await sendToAgent({
        type: 'message',
        id: 'm-1',
        to: 'test-jid',
        items: [{ content: 'test message' }],
        timestamp: Date.now(),
        groupFolder: 'test-jid',
      });
      expect(result).toBe(false);
    });
  });

  describe('account session revocation', () => {
    function mockAccount(row: any) {
      mockDb.prepare.mockImplementation(((sql: string) => ({
        all: () => [],
        get: () => row,
        run: () => ({ changes: 0 }),
      })) as any);
    }

    function authFrame() {
      return Buffer.from(JSON.stringify({
        type: 'auth_encrypted', device_id: 'revoke-device', encrypted_key: 'k', encrypted_data: 'd', signature: 's',
      }));
    }

    it('rejects a disabled account at WS handshake with kicked auth_lost', async () => {
      mockAccount({ id: 'revoke-disabled', status: 'disabled', password_changed_at: null, wizard_data: '{}' });
      (wsCrypto.decryptAuthMessage as any).mockReturnValue({ success: true, userId: 'revoke-disabled' });
      await handleMessage(mockWs, authFrame());
      expect(mockWs.send).toHaveBeenCalledWith(JSON.stringify({ type: 'kicked', reason: 'auth_lost' }));
      expect(mockWs.send).not.toHaveBeenCalledWith(JSON.stringify({ type: 'auth_success' }));
      expect(mockWs.close).toHaveBeenCalled();
    });

    it('rejects an old iat after password changed', async () => {
      const passwordChangedAt = Math.floor(Date.now() / 1000) + 60;
      mockAccount({ id: 'revoke-pw', status: 'active', password_changed_at: passwordChangedAt, wizard_data: '{}' });
      const token = jwt.sign({ id: 'revoke-pw' }, 'any-test-secret');
      (wsCrypto.decryptAuthMessage as any).mockReturnValue({ success: true, userId: 'revoke-pw', token });
      await handleMessage(mockWs, authFrame());
      expect(mockWs.send).toHaveBeenCalledWith(JSON.stringify({ type: 'kicked', reason: 'auth_lost' }));
      expect(mockWs.send).not.toHaveBeenCalledWith(JSON.stringify({ type: 'auth_success' }));
      expect(mockWs.close).toHaveBeenCalled();
    });

    it('rejects a deleted account at WS handshake', async () => {
      mockAccount(undefined);
      (wsCrypto.decryptAuthMessage as any).mockReturnValue({ success: true, userId: 'revoke-gone' });
      await handleMessage(mockWs, authFrame());
      expect(mockWs.send).toHaveBeenCalledWith(JSON.stringify({ type: 'kicked', reason: 'auth_lost' }));
      expect(mockWs.send).not.toHaveBeenCalledWith(JSON.stringify({ type: 'auth_success' }));
      expect(mockWs.close).toHaveBeenCalled();
    });

    it('kickUserSessions sends auth_lost to an active session and closes it', async () => {
      mockAccount({ id: 'revoke-live', status: 'active', password_changed_at: null, wizard_data: '{}' });
      (wsCrypto.decryptAuthMessage as any).mockReturnValue({ success: true, userId: 'revoke-live', token: jwt.sign({ id: 'revoke-live' }, 'any-test-secret') });
      (wsCrypto.encryptMessage as any).mockReturnValue(null);
      await handleMessage(mockWs, authFrame());
      mockWs.send.mockClear();
      const kicked = kickUserSessions('revoke-live');
      expect(kicked).toBeGreaterThan(0);
      expect(mockWs.send).toHaveBeenCalledWith(JSON.stringify({ type: 'kicked', reason: 'auth_lost' }));
      expect(mockWs.close).toHaveBeenCalled();
      handleClose(mockWs);
    });
  });
 });
