import { describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';

const owners = vi.hoisted(() => ({
  a1: { accountId: 'accountA', accountName: 'A', accountEmail: 'a@example.com' },
  a2: { accountId: 'accountA', accountName: 'A', accountEmail: 'a@example.com' },
  b1: { accountId: 'accountB', accountName: 'B', accountEmail: 'b@example.com' },
}));

vi.mock('../handlers/agents/shared/utils.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, getAgentOwnerDirectory: () => owners };
});

import router from '../handlers/projects.js';
import { _initTestDatabase, setRegisteredGroup } from '../../db.js';
import { createProject, inviteProjectMember } from '../../projects.js';

function addAgent(jid: string): void {
  setRegisteredGroup(jid, {
    name: jid,
    folder: jid,
    trigger: '',
    added_at: '2026-12-01T00:00:00.000Z',
  });
}

describe('project read endpoints enforce server-side Agent scoping', () => {
  it('requires agent_id and uses the requested Agent role for list, detail and file reads', async () => {
    _initTestDatabase();
    for (const id of ['a1', 'a2', 'b1']) addAgent(id);

    const shared = createProject({
      name: 'Agent 视角测试共享项目',
      description: 'a1 owner，a2 manager',
      ownerAgentId: 'a1',
    });
    inviteProjectMember(shared.id, 'a2', 'manager', 'a1', owners);
    const other = createProject({
      name: 'Agent 视角测试另一项目',
      description: 'a2 owner，a1 不是成员',
      ownerAgentId: 'a2',
    });

    const app = express();
    app.use(express.json());
    app.use((req: any, _res: any, next: any) => {
      const userId = req.headers['x-test-user'];
      req.user = typeof userId === 'string' ? { id: userId } : undefined;
      next();
    });
    app.use('/api/projects', router);

    const server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    const get = (userId: string, path: string) => fetch(base + path, {
      headers: { 'x-test-user': userId },
    });

    try {
      // list：只返回指定 Agent 能看到的项目，并明确标记为 Agent 视角。
      let res = await get('accountA', '/api/projects/list?agent_id=a1');
      expect(res.status).toBe(200);
      let data = await res.json() as any;
      expect(data.agent_scoped).toBe(true);
      expect(data.agent_id).toBe('a1');
      expect(data.projects.map((p: any) => p.id)).toEqual([shared.id]);
      expect(data.projects[0].role).toBe('owner');

      res = await get('accountA', '/api/projects/list?agent_id=a2');
      data = await res.json() as any;
      expect(data.projects.map((p: any) => p.id).sort()).toEqual([shared.id, other.id].sort());
      expect(data.projects.find((p: any) => p.id === shared.id)?.role).toBe('manager');

      // 请求不属于当前账号的 Agent，服务端直接拒绝。
      res = await get('accountA', '/api/projects/list?agent_id=b1');
      expect(res.status).toBe(403);

      // agent_id 必填，不传直接 400，不允许回退到账号级。
      res = await get('accountA', '/api/projects/list');
      expect(res.status).toBe(400);
      data = await res.json() as any;
      expect(data.code).toBe('PROJECT_BAD_ARGUMENT');

      // a1 不是 other 的成员：即使同账号的 a2 是 owner，也不能以 a1 视角读取。
      res = await get('accountA', `/api/projects/detail?project_id=${other.id}&agent_id=a1`);
      expect(res.status).toBe(403);
      res = await get('accountA', `/api/projects/detail?project_id=${other.id}&agent_id=a2`);
      expect(res.status).toBe(200);
      data = await res.json() as any;
      expect(data.role).toBe('owner');

      res = await get('accountA', `/api/projects/detail?project_id=${other.id}`);
      expect(res.status).toBe(400);

      // 不属于当前账号的 Agent 既不能看详情，也不能看文件。
      res = await get('accountA', `/api/projects/detail?project_id=${other.id}&agent_id=b1`);
      expect(res.status).toBe(403);
      res = await get('accountA', `/api/projects/files?project_id=${other.id}&agent_id=b1&subpath=`);
      expect(res.status).toBe(403);

      // 文件列表和内容预览使用同一套服务端 Agent 鉴权。
      res = await get('accountA', `/api/projects/files?project_id=${other.id}&agent_id=a1&subpath=`);
      expect(res.status).toBe(403);
      res = await get('accountA', `/api/projects/files/content?project_id=${other.id}&filename=readme.md&agent_id=a1`);
      expect(res.status).toBe(403);
      res = await get('accountA', `/api/projects/files?project_id=${other.id}&subpath=`);
      expect(res.status).toBe(400);
      res = await get('accountA', `/api/projects/files/content?project_id=${other.id}&filename=readme.md`);
      expect(res.status).toBe(400);

      // a2 是成员，能通过鉴权；不存在的文件返回 404 而不是 403。
      res = await get('accountA', `/api/projects/files?project_id=${other.id}&agent_id=a2&subpath=`);
      expect(res.status).toBe(200);
      res = await get('accountA', `/api/projects/files/content?project_id=${other.id}&filename=readme.md&agent_id=a2`);
      expect(res.status).toBe(404);

      res = await get('accountA', `/api/projects/files?project_id=${shared.id}&agent_id=a1&subpath=`);
      expect(res.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
