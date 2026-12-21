/**
 * ============================================================
 * restart.ts - 重启 Agent 容器
 * ============================================================
 * 
 * 路由：POST /api/agents/restart
 * 
 * 请求体：{ "jid": "001" }
 * 
 * 响应：
 *   成功：{ "success": true, "message": "Container restarted" }
 *   失败：{ "error": "错误信息" }
 * ============================================================
 */

import { exec } from 'child_process';
import { promisify } from 'util';
import { logger } from '../../../../logger.js';
import { getUserIdFromRequest } from '../shared/init.js';
import { queue } from '../../../../index.js';
import { stopContainer, startContainer } from '../../../../container-runtime.js';

const execAsync = promisify(exec);

export async function restartAgent(req: any, res: any) {
  const userId = getUserIdFromRequest(req);
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { jid } = req.body;
  if (!jid) {
    return res.status(400).json({ error: 'jid is required' });
  }

  try {
    const containerName = queue.getContainerName(jid);

    if (!containerName) {
      return res.status(404).json({ error: 'Container not found' });
    }

    await execAsync(stopContainer(containerName));
    await execAsync(startContainer(containerName));
    logger.info({ jid, containerName }, 'Container restarted');
    res.json({ success: true, message: 'Container restarted' });
  } catch (err: any) {
    logger.error({ err, jid }, 'Failed to restart container');
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
}
