/**
 * ============================================================
 * get.ts - 获取 Agent 当前使用的模型
 * ============================================================
 * 
 * 路由：GET /api/agents/model/get?jid=001
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { logger } from '../../../../logger.js';
import { getUserWizardData } from '../shared/utils.js';
import { getAgentConfig } from '../shared/agentConfig.js';
import { getUserIdFromRequest } from '../shared/init.js';

const GROUPS_DIR = process.env.GROUPS_DIR || path.join(process.cwd(), 'groups');

export function getModel(req: any, res: any) {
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

  const config = getAgentConfig(jid);
  
  // 从 wizard_data 获取 modelId（因为 .env 里没有存 modelId）
  const modelId = wizardData.agents[jid].config?.model?.modelId || '';

  res.json({
    provider: config.MODEL_PROVIDER || '',
    modelName: config.MODEL_NAME || '',
    baseUrl: config.MODEL_BASE_URL || '',
    modelId
  });
}
