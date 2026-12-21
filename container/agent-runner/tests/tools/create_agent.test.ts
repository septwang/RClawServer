/**
 * ============================================================
 * create_agent 工具测试（原 register_group.test.ts，工具已改名）
 * ============================================================
 *
 * 工具职责（生产代码，本测试不改它）：
 *   1. 参数校验（jid / name / model 必填）
 *   2. 把 create_agent 请求写到 IPC 请求目录
 *   3. 等模型服务写回响应文件（真实设计就是一直等，不带超时）
 *   4. 服务返回成功后，再写一条 register_group 任务给主程序
 *
 * 所以测试这样配合它：
 *   · 参数校验：不触发 IPC，直接断言错误信息
 *   · 成功/失败路径：测试自己扮演"模型服务" —— 监听到请求后写响应文件
 *     （这不是在改工具，是在模拟它等待的那一端）
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { execute, metadata } from '../../dist/builtin/tools/create_agent/index.js';
import { IPC_DIR } from '../helpers/setup';

// 工具在模块加载时读取 config.jid（process.env.JID）
const CALLER_JID = 'main-agent-test';
vi.hoisted(() => {
  process.env.JID = 'main-agent-test';
});

const REQUESTS_DIR = path.join(IPC_DIR, 'embedding', 'requests');
const RESPONSES_DIR = path.join(IPC_DIR, 'embedding', 'responses');
const TASKS_DIR = path.join(IPC_DIR, 'tasks');

const VALID = {
  jid: 'finance_agent',
  name: '财务助手',
  model: { provider: 'openai', apiKey: 'sk-test', model: 'gpt-4' },
};

/** 轮询等待某个目录里出现匹配的文件 */
async function waitForFile(dir: string, match: (name: string) => boolean, timeoutMs = 10000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(dir)) {
      const hit = fs.readdirSync(dir).find(match);
      if (hit) return path.join(dir, hit);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`等待文件超时：${dir}`);
}

/** 扮演模型服务：收到请求后写回响应 */
async function respondToNextRequest(response: any): Promise<any> {
  const requestPath = await waitForFile(
    REQUESTS_DIR,
    (n) => n.startsWith('create_agent-') && n.endsWith('.json'),
  );
  const request = JSON.parse(fs.readFileSync(requestPath, 'utf-8'));
  fs.mkdirSync(RESPONSES_DIR, { recursive: true });
  fs.writeFileSync(path.join(RESPONSES_DIR, `${request.id}.json`), JSON.stringify(response));
  fs.rmSync(requestPath, { force: true });
  return request;
}

function listTasks(): string[] {
  return fs.existsSync(TASKS_DIR) ? fs.readdirSync(TASKS_DIR) : [];
}

// ============================================================
// 参数校验（不涉及 IPC）
// ============================================================

describe('create_agent - parameter validation', () => {
  it('should reject empty jid', async () => {
    const result: any = await execute({ ...VALID, jid: '' });
    expect(result.error).toBeTruthy();
    expect(result.success).toBeUndefined();
  });

  it('should reject jid with illegal characters', async () => {
    const result: any = await execute({ ...VALID, jid: 'bad jid/中文' });
    expect(result.error).toContain('Invalid jid name');
  });

  it('should reject empty name', async () => {
    const result: any = await execute({ ...VALID, name: '   ' });
    expect(result.error).toContain('name is required');
  });

  it('should reject missing model', async () => {
    const result: any = await execute({ jid: 'a', name: 'b' } as any);
    expect(result.error).toContain('model configuration is required');
  });

  it('should reject missing model.provider', async () => {
    const result: any = await execute({ ...VALID, model: { apiKey: 'k', model: 'm' } });
    expect(result.error).toContain('model.provider is required');
  });

  it('should reject missing model.apiKey', async () => {
    const result: any = await execute({ ...VALID, model: { provider: 'p', model: 'm' } });
    expect(result.error).toContain('model.apiKey is required');
  });

  it('should reject missing model.model', async () => {
    const result: any = await execute({ ...VALID, model: { provider: 'p', apiKey: 'k' } });
    expect(result.error).toContain('model.model is required');
  });

  it('校验失败时不应该往 IPC 写请求', async () => {
    const before = fs.existsSync(REQUESTS_DIR) ? fs.readdirSync(REQUESTS_DIR).length : 0;
    await execute({ ...VALID, name: '' });
    const after = fs.existsSync(REQUESTS_DIR) ? fs.readdirSync(REQUESTS_DIR).length : 0;
    expect(after).toBe(before);
  });
});

// ============================================================
// IPC 请求写入 + 模型服务响应后的行为
// ============================================================

describe('create_agent - IPC request', () => {
  it('应该把 create_agent 请求写进请求目录（含 caller_jid 与模型配置）', async () => {
    const pending = execute({ ...VALID, claude: '你是财务助手', soul: '严谨' });
    const request = await respondToNextRequest({ success: true, jid: VALID.jid });

    expect(request.type).toBe('create_agent');
    expect(request.caller_jid).toBe(CALLER_JID);
    expect(request.jid).toBe(VALID.jid);
    expect(request.name).toBe(VALID.name);
    expect(request.claude).toBe('你是财务助手');
    expect(request.soul).toBe('严谨');
    expect(request.model.provider).toBe('openai');
    expect(request.model.model).toBe('gpt-4');

    await pending;
  });

  it('服务返回成功 → 返回 success，并写一条 register_group 任务给主程序', async () => {
    const before = listTasks().length;
    const pending = execute(VALID);
    await respondToNextRequest({ success: true });
    const result: any = await pending;

    expect(result.success).toBe(true);
    expect(result.jid).toBe(VALID.jid);
    expect(result.name).toBe(VALID.name);

    const tasks = listTasks();
    expect(tasks.length).toBe(before + 1);

    const taskFile = tasks.find((n) => !listTasks().slice(0, before).includes(n))!;
    const task = JSON.parse(fs.readFileSync(path.join(TASKS_DIR, taskFile), 'utf-8'));
    expect(task.type).toBe('register_group');
    expect(task.jid).toBe(VALID.jid);
    expect(task.name).toBe(VALID.name);
    expect(task.folder).toBe(VALID.jid);
  });

  it('服务返回失败 → 把服务的错误原样带出来，且不写任务', async () => {
    const before = listTasks().length;
    const pending = execute(VALID);
    await respondToNextRequest({ success: false, error: 'caller 不是主 Agent，拒绝' });
    const result: any = await pending;

    expect(result.error).toContain('caller 不是主 Agent');
    expect(result.success).toBeUndefined();
    expect(listTasks().length).toBe(before);
  });
});

// ============================================================
// 工具元数据
// ============================================================

describe('create_agent - metadata', () => {
  it('应该导出 metadata（名字 + 描述）', () => {
    expect(metadata).toBeTruthy();
    expect(metadata.name).toBe('create_agent');
    expect(typeof metadata.description).toBe('string');
  });
});
