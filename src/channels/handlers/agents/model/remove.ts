/**
 * ============================================================
 * remove.ts - 从 Agent 卸载模型
 * ============================================================
 * 
 * 路由：POST /api/agents/model/remove
 * 
 * 请求体：{ "jid": "001", "modelId": "deepseek" }
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { logger } from '../../../../logger.js';
import { getUserWizardData } from '../shared/utils.js';
import { getUserIdFromRequest } from '../shared/init.js';

const GROUPS_DIR = process.env.GROUPS_DIR || path.join(process.cwd(), 'groups');

export async function removeModel(req: any, res: any) {
  const userId = getUserIdFromRequest(req);
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { jid, modelId } = req.body;
  if (!jid || !modelId) {
    return res.status(400).json({ error: 'jid and modelId are required' });
  }

  const groupPath = path.join(GROUPS_DIR, jid);
  if (!fs.existsSync(groupPath)) {
    return res.status(404).json({ error: 'Agent not found' });
  }

  const wizardData = getUserWizardData(userId);
  if (!wizardData.agents?.[jid]) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  // 删除文件
  const dst = path.join(groupPath, 'plugins', 'models', modelId);
  if (fs.existsSync(dst)) {
    fs.rmSync(dst, { recursive: true, force: true });
  }

  logger.info({ userId, jid, modelId }, 'Model removed from agent');
  res.json({ success: true });
}
