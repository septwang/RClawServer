/**
 * ============================================================
 * list.ts - 获取 Agent 已安装的模型列表
 * ============================================================
 * 
 * 路由：GET /api/agents/model/list?jid=001
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { logger } from '../../../../logger.js';
import { getUserWizardData } from '../shared/utils.js';
import { getUserIdFromRequest } from '../shared/init.js';

const GROUPS_DIR = process.env.GROUPS_DIR || path.join(process.cwd(), 'groups');

export function listModels(req: any, res: any) {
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

  const modelsDir = path.join(GROUPS_DIR, jid, 'plugins', 'models');
  const models = [];

  if (fs.existsSync(modelsDir)) {
    const items = fs.readdirSync(modelsDir);
    for (const item of items) {
      const modelPath = path.join(modelsDir, item);
      if (fs.statSync(modelPath).isDirectory()) {
        const configPath = path.join(modelPath, 'config.json');
        let modelName = item;
        let description = '';
        if (fs.existsSync(configPath)) {
          try {
            const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
            modelName = config.name || item;
            description = config.description || '';
          } catch (err) {
            logger.warn({ item, err }, 'Failed to parse model config.json');
          }
        }
        models.push({ id: item, name: modelName, description });
      }
    }
  }

  res.json({ models });
}
