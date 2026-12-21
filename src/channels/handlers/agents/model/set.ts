/**
 * ============================================================
 * set.ts - 切换 Agent 当前使用的模型
 * ============================================================
 * 
 * 路由：POST /api/agents/model/set
 * 
 * 请求体：
 *   {
 *     "jid": "001",
 *     "modelId": "deepseek",
 *     "apiKey": "sk-xxx",        // 可选，不传则保留原值
 *     "temperature": 0.7,        // 可选
 *     "maxTokens": 4096          // 可选
 *   }
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';
import { logger } from '../../../../logger.js';
import { getUserWizardData, saveUserWizardData } from '../shared/utils.js';
import { updateAgentConfig } from '../shared/agentConfig.js';
import { getUserIdFromRequest } from '../shared/init.js';
import { queue } from '../../../../index.js';
import { stopContainer } from '../../../../container-runtime.js';

const execAsync = promisify(exec);

const GROUPS_DIR = process.env.GROUPS_DIR || path.join(process.cwd(), 'groups');
const BUILTIN_DIR = path.join(process.cwd(), 'container', 'agent-runner', 'dist', 'builtin');

export async function setModel (req: any, res: any) {
  const userId = getUserIdFromRequest(req);
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { jid, modelId, apiKey, modelName, modelBaseUrl, temperature, maxTokens } = req.body;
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

  // ============================================================
  // 1. 检查模型来源（内置 或 全局插件）
  // ============================================================
  const builtinModelPath = path.join(BUILTIN_DIR, 'models', modelId);
  const globalModelPath = path.join(process.cwd(), 'plugins', 'models', modelId);

  const isBuiltin = fs.existsSync(builtinModelPath);
  const isGlobalPlugin = fs.existsSync(globalModelPath);

  if (!isBuiltin && !isGlobalPlugin) {
    return res.status(404).json({ error: 'Model not found' });
  }

  // ============================================================
  // 2. 非内置模型：首次切换时复制到 Agent 目录
  // ============================================================
  if (!isBuiltin) {
    const agentModelPath = path.join(groupPath, 'plugins', 'models', modelId);
    if (!fs.existsSync(agentModelPath)) {
      fs.cpSync(globalModelPath, agentModelPath, { recursive: true });
      logger.info({ jid, modelId }, 'Copied plugin model to agent');
    }
  }

  // ============================================================
  // 3. 读取 config.json（优先 Agent 目录，其次内置目录）
  // ============================================================
  let configPath = path.join(groupPath, 'plugins', 'models', modelId, 'config.json');
  if (!fs.existsSync(configPath)) {
    configPath = path.join(builtinModelPath, 'config.json');
  }

  let provider = modelId;
  let defaultModel = '';
  let defaultBaseUrl = '';

  if (fs.existsSync(configPath)) {
    try {
      const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      provider = config.name || modelId;
      defaultModel = config.defaultModel || '';
      defaultBaseUrl = config.defaultBaseUrl || '';
    } catch (err) {
      logger.warn({ modelId, err }, 'Failed to parse model config.json');
    }
  }

  // ============================================================
  // 4. 读取当前 .env 配置（用于保留未传入的参数）
  // ============================================================
  const envPath = path.join(groupPath, '.env');
  let currentApiKey = '';
  let currentTemperature = '0.7';
  let currentMaxTokens = '4096';
  
  if (fs.existsSync(envPath)) {
    const envContent = fs.readFileSync(envPath, 'utf-8');
    const matchApiKey = envContent.match(/MODEL_API_KEY=(.+)/);
    const matchTemp = envContent.match(/MODEL_TEMPERATURE=(.+)/);
    const matchMaxTokens = envContent.match(/MODEL_MAX_TOKENS=(.+)/);
    if (matchApiKey) currentApiKey = matchApiKey[1].trim();
    if (matchTemp) currentTemperature = matchTemp[1].trim();
    if (matchMaxTokens) currentMaxTokens = matchMaxTokens[1].trim();
  }

  // 检查该 Agent 是否有活跃容器
  const containerName = queue.getContainerName(jid);
  if (containerName) {
      queue.closeStdin(jid);
      await new Promise(resolve => setTimeout(resolve, 5000));
      // 5秒后还没退就强制关闭
      if (queue.getContainerName(jid)) {
          await execAsync(stopContainer(containerName));
      }
  }

  // ============================================================
  // 5. 更新 Agent 的 .env 配置
  // ============================================================
  const modelProvider = modelId;
  const configUpdates: Record<string, string> = {
    MODEL_PROVIDER: modelProvider,
    MODEL_NAME: modelName !== undefined ? modelName : defaultModel,
    MODEL_BASE_URL: modelBaseUrl !== undefined ? modelBaseUrl : defaultBaseUrl,
    MODEL_API_KEY: apiKey !== undefined ? apiKey : currentApiKey,
    MODEL_TEMPERATURE: temperature !== undefined ? String(temperature) : currentTemperature,
    MODEL_MAX_TOKENS: maxTokens !== undefined ? String(maxTokens) : currentMaxTokens,
  };

  updateAgentConfig(jid, configUpdates);

  // ============================================================
  // 6. 更新 wizard_data
  // ============================================================
  if (!wizardData.agents[jid].config) {
    wizardData.agents[jid].config = {};
  }
  if (!wizardData.agents[jid].config.model) {
    wizardData.agents[jid].config.model = {};
  }
  wizardData.agents[jid].config.model.provider = provider;
  wizardData.agents[jid].config.model.modelId = modelId;
  wizardData.agents[jid].config.model.model = modelName || defaultModel;
  wizardData.agents[jid].config.model.baseUrl = modelBaseUrl || defaultBaseUrl;
  if (apiKey !== undefined) wizardData.agents[jid].config.model.apiKey = apiKey;
  if (temperature !== undefined) wizardData.agents[jid].config.model.temperature = temperature;
  if (maxTokens !== undefined) wizardData.agents[jid].config.model.maxTokens = maxTokens;
  saveUserWizardData(userId, wizardData);

  logger.info({ userId, jid, modelId, provider, modelName }, 'Model set for agent');
  res.json({ success: true, provider, modelName });
}