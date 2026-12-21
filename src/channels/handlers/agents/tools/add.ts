/**
 * ============================================================
 * add.ts - 为 Agent 添加工具
 * ============================================================
 * 
 * 路由：POST /api/agents/tools/add
 * 
 * 请求体：{ "jid": "001", "toolId": "browser" }
 * 
 * 流程：
 *   1. 从本地仓库（优先 plugins/tools/，其次 builtin/tools/）复制工具到 Agent 目录
 *   2. 读取 tool.json，向量化写入 tools 表
 *   3. parameters 以结构化数组存入（与 metadata.parameters 格式一致）
 *   4. example 以 JSON 字符串存入（不参与向量化）
 * 
 * ============================================================
 * 向量化策略
 * ============================================================
 * 
 * 向量化字段: name + description + usage + parameters
 * 全量存储: name, description, usage, parameters, scenarios, notes, example, tags, vector, timestamp
 * scenarios / notes / example 只存储不参与向量化
 * 
 * ============================================================
 * 踩坑记录
 * ============================================================
 * 
 * 【坑1】parameters 从字符串改成结构化数组后入库报错（2026-05）
 *   现象: "Invalid input, cannot cast field 'parameters' from List(Struct(...)) to Utf8"
 *   原因: tool.json 的 parameters 已改为结构化数组，但 tools 表的 parameters
 *         字段仍是 Utf8 类型，类型不匹配。
 *   修复: 表结构改为 pa.list_(pa.struct([...]))，入库时直接传数组。
 * 
 * 【坑2】example 不参与向量化
 *   example 是给人看的调用示例，与语义搜索无关，只存储不拼入向量化文本。
 *   因为各工具 example 结构不固定（有的无参数 {}，有的有多个参数），
 *   所以保持 pa.string() 类型，dict 自动序列化为 JSON 字符串。
 */

import fs from 'fs';
import path from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';
import { logger } from '../../../../logger.js';
import { getUserWizardData } from '../shared/utils.js';
import { getEmbedding } from '../shared/embedding.js';
import { getUserIdFromRequest } from '../shared/init.js';
import { queue } from '../../../../index.js';
import { stopContainer } from '../../../../container-runtime.js';

const execAsync = promisify(exec);


const GROUPS_DIR = process.env.GROUPS_DIR || path.join(process.cwd(), 'groups');
const BUILTIN_TOOLS_DIR = path.join(process.cwd(), 'container', 'agent-runner', 'builtin', 'tools');
const PLUGINS_TOOLS_DIR = path.join(process.cwd(), 'plugins', 'tools');

export async function addTool(req: any, res: any) {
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

  // 确定工具来源（优先从用户下载的仓库找，其次从内置找）
  let src = path.join(PLUGINS_TOOLS_DIR, toolId);
  if (!fs.existsSync(src)) {
    src = path.join(BUILTIN_TOOLS_DIR, toolId);
  }
  
  if (!fs.existsSync(src)) {
    return res.status(404).json({ error: 'Tool not found' });
  }

  // 复制到 Agent 目录
  const dst = path.join(groupPath, 'plugins', 'tools', toolId);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, { recursive: true });

  // 读取 tool.json
  const toolJsonPath = path.join(src, 'tool.json');
  if (!fs.existsSync(toolJsonPath)) {
    return res.status(400).json({ error: 'Invalid tool: missing tool.json' });
  }

  const toolJson = JSON.parse(fs.readFileSync(toolJsonPath, 'utf-8'));
  const toolName = toolJson.name || toolId;

  // ============================================================
  // 向量化写入 tools 表
  // ============================================================
  try {
    const vectorDbPath = path.join(groupPath, 'memory.lance');
    const { default: lancedb } = await import('@lancedb/lancedb');
    const conn = await lancedb.connect(vectorDbPath);
    const toolsTable = await conn.openTable('tools');
    
    // ----------------------------------------------------------
    // 构建向量化文本（只包含核心检索字段）
    // name + description + usage + parameters
    // scenarios / notes / example 只存储不参与向量化
    // ----------------------------------------------------------
    const paramsStr = JSON.stringify(toolJson.parameters || []);
    const toolText = `${toolName}: ${toolJson.description || ''} ${toolJson.usage || ''} ${paramsStr}`;
    const vector = await getEmbedding(toolText, "用于 Agent 工具的语义存储和检索");

    // 先删除同名工具（如果已存在）
    try {
      await toolsTable.delete(`name = '${toolName}'`);
    } catch {}

    // ----------------------------------------------------------
    // 入库
    // - parameters: 结构化数组，与 metadata.parameters 格式一致
    // - example: dict 自动序列化为 JSON 字符串
    // - notes: 可为空
    // ----------------------------------------------------------
    const parameters = toolJson.parameters || [];
    
    let example = toolJson.example || '';
    if (typeof example === 'object') {
      example = JSON.stringify(example);
    }

    await toolsTable.add([{
      name: toolName,
      description: toolJson.description || '',
      usage: toolJson.usage || '',
      parameters: parameters,
      scenarios: toolJson.scenarios || '',
      notes: toolJson.notes || '',
      example: example,
      vector: vector,
      tags: toolJson.tags || [],
      timestamp: Date.now()
    }]);

    await conn.close();
  } catch (err) {
    logger.error({ err, jid, toolId }, 'Failed to vectorize tool');
  }
     // 添加完工具后，如果有活跃容器，优雅关闭让它重启
    const containerName = queue.getContainerName(jid);
    if (containerName) {
        queue.closeStdin(jid);
        await new Promise(resolve => setTimeout(resolve, 5000));
        if (queue.getContainerName(jid)) {
            await execAsync(stopContainer(containerName));
        }
    }
  logger.info({ userId, jid, toolId, toolName }, 'Tool added to agent');
  res.json({ success: true, name: toolName });
}