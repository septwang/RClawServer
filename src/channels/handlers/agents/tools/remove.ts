/**
 * ============================================================
 * remove.ts - 从 Agent 移除工具
 * ============================================================
 * 
 * 路由：POST /api/agents/tools/remove
 * 
 * 请求体：{ "jid": "001", "toolId": "browser" }
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { logger } from '../../../../logger.js';
import { getUserWizardData } from '../shared/utils.js';
import { getUserIdFromRequest } from '../shared/init.js';

const GROUPS_DIR = process.env.GROUPS_DIR || path.join(process.cwd(), 'groups');

export async function removeTool(req: any, res: any) {
  const userId = getUserIdFromRequest(req);
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { jid, toolId } = req.body;
  if (!jid || !toolId) {
    return res.status(400).json({ error: 'jid and toolId are required' });
  }

  const groupPath = path.join(GROUPS_DIR, jid);
  if (!fs.existsSync(groupPath)) {
    return res.status(404).json({ error: 'Agent not found' });
  }

  const wizardData = getUserWizardData(userId);
  if (!wizardData.agents?.[jid]) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  // 获取工具名称（用于删除向量记录）
  let toolName = toolId;
  const toolJsonPath = path.join(groupPath, 'plugins', 'tools', toolId, 'tool.json');
  if (fs.existsSync(toolJsonPath)) {
    try {
      const toolJson = JSON.parse(fs.readFileSync(toolJsonPath, 'utf-8'));
      toolName = toolJson.name || toolId;
    } catch {}
  }

  // 删除文件
  const dst = path.join(groupPath, 'plugins', 'tools', toolId);
  if (fs.existsSync(dst)) {
    fs.rmSync(dst, { recursive: true, force: true });
  }

  // 从向量库删除
  try {
    const vectorDbPath = path.join(groupPath, 'memory.lance');
    const { default: lancedb } = await import('@lancedb/lancedb');
    const conn = await lancedb.connect(vectorDbPath);
    const toolsTable = await conn.openTable('tools');
    await toolsTable.delete(`name = '${toolName}'`);
    await conn.close();
  } catch (err) {
    logger.error({ err, jid, toolId }, 'Failed to remove tool from vector db');
  }

  logger.info({ userId, jid, toolId, toolName }, 'Tool removed from agent');
  res.json({ success: true });
}
