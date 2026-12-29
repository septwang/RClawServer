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
import {
  createProject,
  getProject,
  inviteProjectMember,
  listProjectsForAgent,
  searchProjectsForAgent,
} from '../../projects.js';

function addAgent(jid: string): void {
  setRegisteredGroup(jid, {
    name: jid,
    folder: jid,
    trigger: '',
    added_at: '2026-12-01T00:00:00.000Z',
  });
}

describe('project delete HTTP endpoint', () => {
  it('only allows the account that owns the owner Agent to delete the project', async () => {
    _initTestDatabase();
    for (const id of ['a1', 'a2', 'b1']) addAgent(id);
    const project = createProject({
      name: 'HTTP 删除项目',
      description: '仅项目 owner 的账号主人可以删除',
      ownerAgentId: 'a1',
    });
    inviteProjectMember(project.id, 'a2', 'manager', 'a1', owners);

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
    const call = (userId: string, agentId?: string) => fetch(
      `${base}/api/projects/${encodeURIComponent(project.id)}/delete` +
        (agentId ? `?agent_id=${encodeURIComponent(agentId)}` : ''),
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-test-user': userId },
        body: '{}',
      },
    );

    try {
      // Same account, but a manager Agent cannot delete.
      let res = await call('accountA', 'a2');
      expect(res.status).toBe(403);
      expect(getProject(project.id)).not.toBeNull();

      // Account B has no ownership of the owner Agent.
      res = await call('accountB', 'b1');
      expect(res.status).toBe(403);

      // An Agent id is required.
      res = await call('accountA');
      expect(res.status).toBe(400);

      // The owner's account, acting as the owner Agent, can delete.
      res = await call('accountA', 'a1');
      expect(res.status).toBe(200);
      expect(getProject(project.id)).toBeNull();
      expect(listProjectsForAgent('a1')).toHaveLength(0);
      expect(searchProjectsForAgent('a1', 'HTTP 删除项目')).toHaveLength(0);

      res = await call('accountA', 'a1');
      expect(res.status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
