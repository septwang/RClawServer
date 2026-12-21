/**
 * ============================================================
 * list.ts - 获取 Agent 已安装的工具列表
 * ============================================================
 * 
 * 路由：GET /api/agents/tools/list?jid=001
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { logger } from '../../../../logger.js';
import { getUserWizardData } from '../shared/utils.js';
import { getUserIdFromRequest } from '../shared/init.js';

const GROUPS_DIR = process.env.GROUPS_DIR || path.join(process.cwd(), 'groups');

export function listTools(req: any, res: any) {
  const userId = getUserIdFromRequest(req);
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { jid } = req.query;
  if (!jid || typeof jid !== 'string') {
    return res.status(400).json({ error: 'jid is required' });
  }

  const wizardData = getUserWizardData(userId);
  if (!wizardData.agents?.[jid]) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  const toolsDir = path.join(GROUPS_DIR, jid, 'plugins', 'tools');
  const tools = [];

  if (fs.existsSync(toolsDir)) {
    const items = fs.readdirSync(toolsDir);
    for (const item of items) {
      const toolPath = path.join(toolsDir, item);
      if (fs.statSync(toolPath).isDirectory()) {
        const toolJsonPath = path.join(toolPath, 'tool.json');
        let toolName = item;
        let toolDesc = '';
        if (fs.existsSync(toolJsonPath)) {
          try {
            const toolJson = JSON.parse(fs.readFileSync(toolJsonPath, 'utf-8'));
            toolName = toolJson.name || item;
            toolDesc = toolJson.description || '';
          } catch (err) {
            logger.warn({ item, err }, 'Failed to parse tool.json');
          }
        }
        tools.push({ id: item, name: toolName, description: toolDesc });
      }
    }
  }

  res.json({ tools });
}
