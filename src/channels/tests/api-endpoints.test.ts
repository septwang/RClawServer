import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';

/**
 * ============================================================
 * api-endpoints.test.ts - 真接口 e2e（起真服务、真 HTTP、真 SQLite）
 * ============================================================
 *
 * ★ 为什么需要它 ★
 *   原来那个 api-integration.test.ts 用的是 mockApiRequest（假请求），
 *   而且只列了 3 个端点 —— 等于没有测接口。
 *   这里起一个【真的 HTTP 服务】（真路由、真中间件、真 SQLite），
 *   用 fetch 打真请求，验 Agent 相关的核心接口：
 *     · init-step 写头像（按主题合并）
 *     · /api/agents/list 返回数组
 *     · /api/agents/avatar 换头像 + 落库 registered_groups.skin
 *     · /api/agents/rename 改名 + 写一条"模拟人类"的消息
 *     · 负例：401 未登录 / 400 坏参数 / 403 不存在的 agent / 409 重名
 *
 * ★ 隔离 ★
 *   store/ groups/ data/ 由 vitest.config.ts 指到 os.tmpdir() 下的独立目录，
 *   端口也用测试端口 —— 不会碰真实数据，也不会跟正在跑的服务抢端口。
 *
 * ★ 只起 HTTP 层 ★
 *   connect() 里会拉起 Python 的 model/browser 子服务，那跟本测试无关，
 *   这里把两个 init 模块 mock 掉（本测试要验的是 HTTP 层）。
 * ============================================================
 */

vi.mock('../internalUtils/initModelService.js', () => ({
  initModelService: vi.fn(),
  stopModelService: vi.fn(),
}));
vi.mock('../internalUtils/initBrowserService.js', () => ({
  initBrowserService: vi.fn(),
  stopBrowserService: vi.fn(),
}));

import { getChannelFactory } from '../registry.js';
// ★ 必须自己初始化 db.ts 的共享连接 ★
//   平时是 src/index.ts 启动时调 initDatabase()；本测试只起 HTTP 层，
//   不调它的话，凡是走共享 db 的接口（rename 的 storeMessage 等）都会 500。
import { initDatabase } from '../../db.js';

const PORT = Number(process.env.HTTP_INTERNAL_PORT) || 3001;
const BASE = `http://127.0.0.1:${PORT}`;
const STORE_DIR = process.env.STORE_DIR as string;
const MESSAGES_DB = path.join(STORE_DIR, 'messages.db');

let channel: any;
let token = '';
let db: Database.Database;

/** 发一个请求；body 是对象时自动 JSON 化 */
async function api(
  method: string,
  endpoint: string,
  body?: any,
  opts: { auth?: boolean } = {},
): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (opts.auth !== false && token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(BASE + endpoint, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

/** 直接读库里的 wizard_data（不动真库，只有临时库） */
function wizardAgents(): Record<string, any> {
  const users = new Database(path.join(STORE_DIR, 'local-users.db'), { readonly: true });
  try {
    const row = users.prepare('SELECT wizard_data FROM users LIMIT 1').get() as any;
    return JSON.parse(row?.wizard_data || '{}').agents || {};
  } finally {
    users.close();
  }
}

beforeAll(async () => {
  initDatabase();                       // 建表 + 迁移（临时 store 里，安全）
  // 触发 HTTP 通道自注册（模块导入即注册）
  await import('../index.js');
  const factory = getChannelFactory('http');
  expect(factory).toBeTruthy();

  channel = factory!({
    onMessage: () => {},
    onChatMetadata: () => {},
    registeredGroups: () => ({}),
  });
  await channel.connect();

  // 等健康检查就绪
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(BASE + '/health');
      if (r.status === 200) break;
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  // ★ 账号与 token 在这里一次性备好（注册 or 登录）★
  //   原来放在一个 it 里，会让后面的用例依赖"那条先跑过"——
  //   偶发 401（token 还没就绪）就是这么来的。放 beforeAll 里就没有顺序依赖了。
  const creds = { email: 'e2e@rclaw.local', password: 'E2eTest#2026', name: 'E2E User' };
  let inviteCode = '';
  try { inviteCode = fs.readFileSync(path.join(STORE_DIR, 'initial-admin-invite.txt'), 'utf8').trim(); } catch { /* fresh db already had user */ }
  let reg = await api('POST', '/api/auth/register', inviteCode ? { ...creds, inviteCode } : creds, { auth: false });
  if (reg.status !== 200) {
    // 全量测试共享临时库时初始化邀请码可能已被别的测试消费：直接插一条有效测试邀请码。
    const testCode = 'e2e-invite-' + crypto.randomUUID();
    const udb = new Database(path.join(STORE_DIR, 'local-users.db'));
    udb.prepare('INSERT INTO account_invites(id, code_hash, created_by, created_at, expires_at) VALUES(?,?,?,?,?)')
      .run(crypto.randomUUID(), crypto.createHash('sha256').update(testCode).digest('hex'), 'test', Date.now(), Date.now() + 600000);
    udb.close();
    reg = await api('POST', '/api/auth/register', { ...creds, inviteCode: testCode }, { auth: false });
  }
  if (reg.status === 200) {
    token = reg.json?.data?.accessToken || '';
  } else {
    const login = await api('POST', '/api/auth/login', creds, { auth: false });
    token = login.json?.data?.accessToken || '';
  }
  if (!token) {
    throw new Error(
      `e2e 拿不到 token：register=${reg.status} ${JSON.stringify(reg.json)}`,
    );
  }
  const me = await api('GET', '/api/auth/me');
  if (me.status !== 200) {
    throw new Error(`e2e token 不可用：${me.status} ${JSON.stringify(me.json)}`);
  }
}, 30000);

afterAll(async () => {
  try {
    db?.close();
  } catch {
    /* 忽略 */
  }
  if (channel?.disconnect) await channel.disconnect();
}, 30000);

describe('真接口 e2e：健康检查与鉴权', () => {
  it('GET /health → 200', async () => {
    const r = await api('GET', '/health');
    expect(r.status).toBe(200);
    expect(r.json.status).toBe('ok');
  });

  it('未带 token 的接口 → 401', async () => {
    const r = await api('GET', '/api/agents/list', undefined, { auth: false });
    expect(r.status).toBe(401);
  });

  it('账号已就绪：/api/auth/me 可用（注册/登录在 beforeAll 做过）', async () => {
    expect(typeof token).toBe('string');
    expect(token.length).toBeGreaterThan(10);
    const me = await api('GET', '/api/auth/me');
    expect(me.status).toBe(200);
    expect(me.json.data.name).toBe('E2E User');
  });

  it('POST /api/auth/name 修改姓名，/api/auth/me 跟着更新', async () => {
    const r = await api('POST', '/api/auth/name', { name: 'E2E Updated' });
    expect(r.status).toBe(200);
    expect(r.json.data.name).toBe('E2E Updated');

    const me = await api('GET', '/api/auth/me');
    expect(me.json.data.name).toBe('E2E Updated');
  });

  it('POST /api/auth/name 空姓名 → 400', async () => {
    const r = await api('POST', '/api/auth/name', { name: '   ' });
    expect(r.status).toBe(400);
  });
});

describe('真接口 e2e：Agent 头像（按主题成对存）', () => {
  const JID = 'e2eagent';

  it('init-step：名字那一步就把默认形象带上', async () => {
    const r = await api('POST', '/api/agents/init-step', {
      jid: JID,
      config: {
        initStep: 0,
        name: 'e2e 甲',
        jid: JID,
        skin: [{ theme: 'default', id: 'man' }],
      },
    });
    expect(r.status).toBe(200);
    expect(r.json.success).toBe(true);

    const list = await api('GET', '/api/agents/list');
    const agent = list.json.agents.find((a: any) => a.id === JID);
    expect(agent.skin).toEqual([{ theme: 'default', id: 'man' }]);
  });

  it('换个主题再存 → 追加一项（原主题那份保留）', async () => {
    await api('POST', '/api/agents/init-step', {
      jid: JID,
      config: { initStep: 1, skin: [{ theme: '赛博', id: 'robot' }] },
    });
    const list = await api('GET', '/api/agents/list');
    const agent = list.json.agents.find((a: any) => a.id === JID);
    expect(agent.skin).toEqual([
      { theme: 'default', id: 'man' },
      { theme: '赛博', id: 'robot' },
    ]);
  });

  it('同主题再存 → 只改那一项的 id', async () => {
    await api('POST', '/api/agents/init-step', {
      jid: JID,
      config: { initStep: 1, skin: [{ theme: 'default', id: 'girl' }] },
    });
    const list = await api('GET', '/api/agents/list');
    const agent = list.json.agents.find((a: any) => a.id === JID);
    expect(agent.skin).toEqual([
      { theme: 'default', id: 'girl' },
      { theme: '赛博', id: 'robot' },
    ]);
  });

  it('POST /api/agents/avatar → 合并并返回完整数组，且写进 registered_groups.skin', async () => {
    // 建一行 registered_groups（模拟"这个 agent 已经注册完成了"），好验落库那一步
    db = new Database(MESSAGES_DB);
    db.prepare(
      `INSERT OR REPLACE INTO registered_groups
         (jid, name, folder, trigger_pattern, added_at, requires_trigger, is_main)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(JID, 'e2e 甲', JID, '', new Date().toISOString(), 0, 0);

    const r = await api('POST', '/api/agents/avatar', { jid: JID, theme: '赛博', id: 'robot2' });
    expect(r.status).toBe(200);
    expect(r.json.success).toBe(true);
    expect(r.json.skin).toEqual([
      { theme: 'default', id: 'girl' },
      { theme: '赛博', id: 'robot2' },
    ]);

    const row = db.prepare('SELECT skin FROM registered_groups WHERE jid = ?').get(JID) as any;
    expect(JSON.parse(row.skin)).toEqual([
      { theme: 'default', id: 'girl' },
      { theme: '赛博', id: 'robot2' },
    ]);
  });

  it('坏参数 / 不存在的 agent → 400 / 403', async () => {
    const bad = await api('POST', '/api/agents/avatar', { jid: JID, theme: '../evil', id: 'x' });
    expect(bad.status).toBe(400);

    const missing = await api('POST', '/api/agents/avatar', { jid: '__nope__', theme: 'a', id: 'b' });
    expect(missing.status).toBe(403);

    const noField = await api('POST', '/api/agents/avatar', { jid: JID });
    expect(noField.status).toBe(400);
  });
});

describe('真接口 e2e：重名校验（判据不能写死步号）', () => {
  it('名字被别的 jid 占用 → 409（initStep 是 0 也要拦）', async () => {
    const r = await api('POST', '/api/agents/init-step', {
      jid: 'other',
      config: { initStep: 0, name: 'e2e 甲', jid: 'other' },
    });
    expect(r.status).toBe(409);
    expect(r.json.error).toBe('name_taken');
  });

  it('同一个 jid 换名字 → 409 jid_taken', async () => {
    const r = await api('POST', '/api/agents/init-step', {
      jid: 'e2eagent',
      config: { initStep: 0, name: '换个名', jid: 'e2eagent' },
    });
    expect(r.status).toBe(409);
    expect(r.json.error).toBe('jid_taken');
  });

  it('不带 name 的保存（只改头像）不被误伤', async () => {
    const r = await api('POST', '/api/agents/init-step', {
      jid: 'e2eagent',
      config: { initStep: 1, skin: [{ theme: 'default', id: 'man' }] },
    });
    expect(r.status).toBe(200);
  });
});

describe('真接口 e2e：改名会"模拟人类"发一条消息', () => {
  it('rename → 200，并写入一条 items JSON 的 pending 消息', async () => {
    const JID = 'e2eagent';
    const r = await api('POST', '/api/agents/rename', { jid: JID, name: 'e2e 乙' });
    expect(r.status).toBe(200);
    expect(r.json.success).toBe(true);

    // 库里应该出现：chats 一行 + messages 一条（字段按"用户消息"那套）
    const chat = db.prepare('SELECT jid, channel FROM chats WHERE jid = ?').get(JID) as any;
    expect(chat?.jid).toBe(JID);

    const msg = db
      .prepare(
        'SELECT content, type, is_from_me, is_bot_message, agent_status, client_msg_id FROM messages WHERE chat_jid = ?',
      )
      .get(JID) as any;
    expect(msg).toBeTruthy();
    expect(msg.is_from_me).toBe(0);
    expect(msg.is_bot_message).toBe(0);
    expect(msg.agent_status).toBe('pending');
    expect(String(msg.client_msg_id).startsWith('rename-')).toBe(true);
    const items = JSON.parse(msg.content);
    expect(items[0].content).toContain('e2e 乙');

    // wizard_data 里的名字也换了
    expect(wizardAgents()[JID].name).toBe('e2e 乙');
  });
});

describe('真接口 e2e：同时只能有一个未完成的 Agent', () => {
  it('已有未完成时，新建别的 jid → 409 incomplete_agent_exists（并告知该续谁）', async () => {
    // 先确保确实存在一个未完成的（对【同一个 jid】的续建必须永远放行 ✓）
    const prep = await api('POST', '/api/agents/init-step', {
      jid: 'e2eagent',
      config: { initStep: 1, skin: [{ theme: 'default', id: 'man' }] },
    });
    expect(prep.status).toBe(200);

    const uniq = 'e2e-new-' + Date.now();
    const r = await api('POST', '/api/agents/init-step', {
      jid: uniq,
      config: { initStep: 0, name: 'e2e 闸门甲 ' + Date.now(), jid: uniq },
    });
    expect(r.status).toBe(409);
    expect(r.json.error).toBe('incomplete_agent_exists');
    expect(r.json.jid).toBe('e2eagent');   // ★ 前端据此提示"请接着创建"★
  });

  it('续建同一个未完成的 Agent（只推进步、不带 name）→ 200', async () => {
    const r = await api('POST', '/api/agents/init-step', {
      jid: 'e2eagent',
      config: { initStep: 1, skin: [{ theme: 'default', id: 'girl' }] },
    });
    expect(r.status).toBe(200);
  });
});
