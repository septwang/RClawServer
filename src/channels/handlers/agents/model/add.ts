/**
 * ============================================================
 * add.ts - 为 Agent 安装模型
 * ============================================================
 * 
 * 路由：POST /api/agents/model/add
 * 
 * 请求体：{ "jid": "001", "modelId": "deepseek" }
 * 
 * 流程：
 *   1. 从本地仓库（优先 plugins/models/，其次 builtin/models/）复制模型到 Agent 目录
 *   2. 读取 config.json，写入 Agent 的 models 表（如果有）
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { logger } from '../../../../logger.js';
import { getUserWizardData } from '../shared/utils.js';
import { getUserIdFromRequest } from '../shared/init.js';

const GROUPS_DIR = process.env.GROUPS_DIR || path.join(process.cwd(), 'groups');
const PLUGINS_MODELS_DIR = path.join(process.cwd(), 'plugins', 'models');

export async function addModel(req: any, res: any) {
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

  // 确定模型来源（从用户下载的仓库找）
  let src = path.join(PLUGINS_MODELS_DIR, modelId);
  
  if (!fs.existsSync(src)) {
    return res.status(404).json({ error: 'Model not found' });
  }

  // 复制到 Agent 目录
  const dst = path.join(groupPath, 'plugins', 'models', modelId);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, { recursive: true });

  // 读取 config.json 获取显示名称
  let modelName = modelId;
  const configPath = path.join(src, 'config.json');
  if (fs.existsSync(configPath)) {
    try {
      const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      modelName = config.name || modelId;
    } catch (err) {
      logger.warn({ modelId, err }, 'Failed to parse model config.json');
    }
  }

  logger.info({ userId, jid, modelId, modelName }, 'Model added to agent');
  res.json({ success: true, name: modelName });
}
