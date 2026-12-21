/**
 * ============================================================
 * remove.ts - 从 Agent 移除 Skill
 * ============================================================
 * 
 * 路由：POST /api/agents/skills/remove
 * 
 * 请求体：{ "jid": "001", "skillId": "deep-research" }
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { logger } from '../../../../logger.js';
import { getUserWizardData } from '../shared/utils.js';
import { getUserIdFromRequest } from '../shared/init.js';

const GROUPS_DIR = process.env.GROUPS_DIR || path.join(process.cwd(), 'groups');

export async function removeSkill(req: any, res: any) {
  const userId = getUserIdFromRequest(req);
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { jid, skillId } = req.body;
  if (!jid || !skillId) {
    return res.status(400).json({ error: 'jid and skillId are required' });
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
  const dst = path.join(groupPath, 'skills', skillId);
  if (fs.existsSync(dst)) {
    fs.rmSync(dst, { recursive: true, force: true });
  }

  // 从向量库删除
  try {
    const vectorDbPath = path.join(groupPath, 'memory.lance');
    const { default: lancedb } = await import('@lancedb/lancedb');
    const conn = await lancedb.connect(vectorDbPath);
    const skillsTable = await conn.openTable('skills');
    await skillsTable.delete(`name = '${skillId}'`);
    await conn.close();
  } catch (err) {
    logger.error({ err, jid, skillId }, 'Failed to remove skill from vector db');
  }

  logger.info({ userId, jid, skillId }, 'Skill removed from agent');
  res.json({ success: true });
}
