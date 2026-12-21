/**
 * ============================================================
 * ipc-mcp-stdio.ts - MCP 服务器（Stdio 传输）
 * ============================================================
 * 
 * 本模块是 RClaw 的 MCP（Model Context Protocol）服务器。
 * 通过 stdio 与 Agent 主进程通信，提供工具调用能力。
 * 
 * 功能：
 *   1. 扫描内置工具目录（builtin/tools/）加载工具
 *   2. 扫描用户插件目录（/workspace/group/plugins/tools/）加载工具
 *   3. 专业版验证用户插件的签名，失败时通过 IPC 通知用户
 *   4. 通过 stdio 与主进程通信
 * 
 * ============================================================
 * 工具加载流程
 * ============================================================
 * 
 * 1. 服务器启动时扫描所有工具目录
 * 2. 动态导入 index.js，读取 metadata 导出
 * 3. 将 parameters 转换为 Zod schema（MCP 协议要求）
 * 4. 注册到 MCP 服务器
 * 
 * 数据分工：
 *   - metadata：MCP 服务器注册工具（轻量，token 少）
 *   - tool.json：向量数据库语义检索（完整，信息丰富）
 * 
 * ============================================================
 * 签名验证
 * ============================================================
 * 
 * - 内置工具（builtin/tools/）：启动时已整体验证签名，无需再验
 * - 用户插件（/workspace/group/plugins/tools/）：需要单独验证 .license
 * - 验证失败时通过 IPC 通知用户，并跳过加载该工具
 * 
 * ============================================================
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import fs from 'fs';
import path from 'path';
import { z } from 'zod';
import { validatePluginLicense } from '../builtin/utils/validator.js';
import { writeIpcFile } from '../builtin/utils/ipctool.js';
import { config } from '../builtin/utils/config.js';

// ============================================================
// 工具目录路径
// ============================================================

/**
 * 内置工具目录
 * 
 * 随 RClaw Docker 镜像发布，只读。
 * 启动时已通过 validateBuiltinSignature() 整体验证签名，
 * 因此加载时无需再单独验证。
 */
/**
 * 用户安装的工具插件目录
 * 
 * 用户通过插件市场安装的工具存放在此目录。
 * 每个工具需要单独验证 .license 签名。
 */
/**
 * IPC 消息输出目录
 * 
 * 用于通知用户工具加载失败等信息。
 * 主程序轮询此目录并发送消息给用户。
 */

import { BUILTIN_TOOLS_DIR, AGENT_TOOLS_DIR, IPC_MESSAGES_DIR } from '../builtin/utils/constants.js';

// ============================================================
// 运行时配置
// ============================================================

/**
 * 版本类型
 * 
 * - community：社区版，跳过所有签名验证
 * - pro：专业版，需要验证插件签名
 */
const EDITION = process.env.EDITION || 'community';



// ============================================================
// 工具加载
// ============================================================

/**
 * 将 metadata.parameters 转换为 Zod schema
 * 
 * @param parameters - metadata 中的 parameters 数组
 * @returns Zod schema 对象
 */
function parametersToZodSchema(parameters: any): Record<string, z.ZodType> {
  const schema: Record<string, z.ZodType> = {};

  // ★ 校验 1：parameters 必须是【数组】★
  //   曾经有工具把 metadata.parameters 写成字符串（如 "No parameters"）→
  //   for...of 会按【字符】迭代 → schema[undefined] → inputSchema 里出现
  //   名为 "undefined" 的假参数（模型会看到一个叫这个名字的入参）。
  //   非数组一律当作"无参数"，并留一条告警。
  if (!Array.isArray(parameters)) {
    if (parameters !== undefined && parameters !== null) {
      console.error(
        `[MCP] metadata.parameters must be an array, got ${typeof parameters}; treating as no parameters`,
      );
    }
    return schema;
  }

  for (const param of parameters) {
    // ★ 校验 2：参数必须有【非空字符串 name】★
    //   否则 schema[param.name] 会把 undefined 强转成字符串 "undefined"。
    if (!param || typeof param.name !== 'string' || param.name.trim() === '') {
      console.error('[MCP] skipping parameter without a valid name:', JSON.stringify(param));
      continue;
    }

    let zodType: z.ZodType;
    
    // 根据类型创建对应的 Zod 验证器
    switch (param.type) {
      case 'string':
        zodType = z.string();
        break;
      case 'number':
        zodType = z.number();
        break;
      case 'boolean':
        zodType = z.boolean();
        break;
      case 'array':
        zodType = z.array(z.any());
        break;
      case 'object':
        zodType = z.record(z.string(), z.any());
        break;
      default:
        zodType = z.any();
    }
    
    // 添加描述
    if (param.description) {
      zodType = zodType.describe(param.description);
    }
    
    // 可选参数
    if (!param.required) {
      zodType = zodType.optional();
    }
    
    schema[param.name] = zodType;
  }
  
  return schema;
}

/**
 * 加载单个工具
 * 
 * @param toolDir - 工具目录的绝对路径
 * @param toolName - 工具名称（目录名）
 * @param isBuiltin - 是否为内置工具（内置工具跳过签名验证）
 * @returns 工具对象，失败返回 null
 */
async function loadTool(
  toolDir: string,
  toolName: string,
  isBuiltin: boolean
): Promise<any> {
  
  // ============================================================
  // 1. 专业版签名验证（仅用户插件需要）
  // ============================================================
  // 内置工具已在启动时通过 validateBuiltinSignature() 整体验证，
  // 无需再单独验证每个工具的签名。
  if (EDITION === 'pro' && !isBuiltin) {
    const valid = await validatePluginLicense(toolDir, toolName);
    if (!valid) {
      // 验证失败，通过 IPC 通知用户
      if (config.jid) {
        writeIpcFile(IPC_MESSAGES_DIR, {
          type: 'message',
          chatJid: config.jid,
          text: `⚠️ Tool "${toolName}" signature validation failed, cannot load`,
          timestamp: new Date().toISOString()
        });
      }
      console.error(`[MCP] Tool ${toolName} signature invalid, skipping`);
      return null;
    }
  }
  
  // ============================================================
  // 2. 检查必需文件
  // ============================================================
  const indexPath = path.join(toolDir, 'index.js');
  
  if (!fs.existsSync(indexPath)) {
    console.error(`[MCP] Tool ${toolName} missing index.js`);
    return null;
  }
  
  // ============================================================
  // 3. 动态导入，读取 metadata
  // ============================================================
  try {
    const toolModule = await import(indexPath);
    const metadata = toolModule.metadata;
    const execute = toolModule.execute;
    
    if (!metadata) {
      console.error(`[MCP] Tool ${toolName} missing metadata export`);
      return null;
    }
    
    if (!execute) {
      console.error(`[MCP] Tool ${toolName} missing execute export`);
      return null;
    }
    
    // ============================================================
    // 4. 将 parameters 转换为 Zod schema
    // ============================================================
    const schema = parametersToZodSchema(metadata.parameters || []);
    
    // ============================================================
    // 5. 返回工具对象
    // ============================================================
    return {
      name: metadata.name,
      description: metadata.description,
      schema,
      execute
    };
    
  } catch (err) {
    console.error(`[MCP] Failed to load tool ${toolName}:`, err);
    return null;
  }
}

/**
 * 扫描目录，加载所有工具
 * 
 * @param dir - 目录路径
 * @param isBuiltin - 是否为内置目录
 * @returns 工具对象数组
 */
async function scanToolsFromDir(dir: string, isBuiltin: boolean): Promise<any[]> {
  const tools: any[] = [];
  
  // 目录不存在则返回空数组
  if (!fs.existsSync(dir)) {
    return tools;
  }
  
  // 遍历目录下的所有子目录
  const items = fs.readdirSync(dir);
  for (const item of items) {
    const itemPath = path.join(dir, item);
    
    // 只处理目录
    if (fs.statSync(itemPath).isDirectory()) {
      const tool = await loadTool(itemPath, item, isBuiltin);
      if (tool) {
        tools.push(tool);
        console.error(`[MCP] Loaded tool: ${tool.name} (${isBuiltin ? 'builtin' : 'agent'}:${item})`);
      }
    }
  }
  
  return tools;
}

/**
 * 加载所有工具
 * 
 * 优先级：
 *   1. 内置工具（builtin/tools/）
 *   2. 用户安装的工具插件
 * 
 * @returns 所有已加载的工具数组
 */
async function loadAllTools(): Promise<any[]> {
  const tools: any[] = [];
  
  // 1. 加载内置工具
  console.error('[MCP] Scanning builtin tools...');
  const builtinTools = await scanToolsFromDir(BUILTIN_TOOLS_DIR, true);
  tools.push(...builtinTools);
  
  // 2. 加载用户安装的工具插件
  console.error('[MCP] Scanning agent tools...');
  const agentTools = await scanToolsFromDir(AGENT_TOOLS_DIR, false);
  tools.push(...agentTools);
  
  console.error(`[MCP] Total tools loaded: ${tools.length}`);
  return tools;
}

// ============================================================
// 服务器启动
// ============================================================

/**
 * 启动 MCP 服务器
 * 
 * 流程：
 *   1. 创建 McpServer 实例
 *   2. 加载所有工具
 *   3. 将工具注册到服务器
 *   4. 通过 StdioServerTransport 与主进程通信
 */
async function startMcpServer(): Promise<void> {
  // 创建 MCP 服务器
  const server = new McpServer({
    name: 'rclaw',
    version: '1.0.0'
  });
  
  // 加载所有工具
  const tools = await loadAllTools();
  
  // 注册工具到服务器
  for (const tool of tools) {
    server.tool(
      tool.name,
      tool.description,
      tool.schema,
      async (args: any) => {
        // 执行工具并返回结果
        const result = await tool.execute(args);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(result) }]
        };
      }
    );
  }
  
  // 使用 Stdio 传输层与主进程通信
  const transport = new StdioServerTransport();
  await server.connect(transport);
  
  console.error(`[MCP] Server started with ${tools.length} tools`);
}

// ============================================================
// 入口
// ============================================================

startMcpServer().catch(err => {
  console.error('[MCP] Failed to start server:', err);
  process.exit(1);
});