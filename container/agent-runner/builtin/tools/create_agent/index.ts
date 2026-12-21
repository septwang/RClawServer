/**
 * ============================================================
 * create_agent 工具 - 创建副 Agent
 * ============================================================
 * 
 * 职责：
 *   主 Agent 通过此工具创建新的副 Agent。
 *   只有主 Agent 可以调用此工具。
 * 
 * 工作流程（纯 IPC 版本）：
 *   1. 参数校验
 *   2. 写入 IPC 请求文件到 embedding/requests/（type: 'create_agent'）
 *   3. 模型服务处理请求（创建目录、配置文件、初始化向量库）
 *   4. 轮询等待 IPC 响应
 *   5. 模型服务成功后，写入主程序 IPC 注册群组
 *   6. 返回成功结果
 * 
 * 权限控制：
 *   - 只有主 Agent 可以调用（模型服务会校验 caller_jid）
 *   - 普通 Agent 调用会返回错误
 * 
 * 使用场景：
 *   - 用户要求创建专门的副 Agent（如财务助手、客服助手）
 *   - 搭建多 Agent 协作系统
 * 
 * 注意事项：
 *   - jid 必须唯一
 *   - model 配置必填，用于副 Agent 的大模型调用
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { info, error } from '../../utils/logger.js';
import { config } from '../../utils/config.js';
import { IPC_EMBEDDING_REQUESTS_DIR, IPC_EMBEDDING_RESPONSES_DIR, IPC_TASKS_DIR } from '../../utils/constants.js';

// 当前 Agent 的 JID
const chatJid = config.jid;

// ============================================================
// 工具函数
// ============================================================

/**
 * 生成唯一的请求 ID
 */
function generateRequestId(): string {
  return `create_agent-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 原子写入 JSON 文件
 */
function atomicWriteJson(filepath: string, data: any): void {
  const tempPath = `${filepath}.tmp`;
  fs.mkdirSync(path.dirname(filepath), { recursive: true });
  fs.writeFileSync(tempPath, JSON.stringify(data, null, 2));
  fs.renameSync(tempPath, filepath);
}

/**
 * 写入主程序 IPC 注册群组请求
 * 通知主程序有新 Agent 需要注册
 */
function writeRegisterGroupIpc(jid: string, name: string): void {
  const data = {
    type: 'register_group',
    jid: jid,
    name: name,
    folder: jid,
    trigger: jid,
    requiresTrigger: false,
    timestamp: new Date().toISOString(),
  };
  
  const filename = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`;
  const filepath = path.join(IPC_TASKS_DIR, filename);
  atomicWriteJson(filepath, data);
  
  info(`[create_agent] Main program IPC registration request written: ${filename}`);
}

/**
 * 等待 IPC 响应
 * 每隔 100ms 检查一次，直到响应文件出现
 */
async function waitForResponse(requestId: string): Promise<any> {
  const responsePath = path.join(IPC_EMBEDDING_RESPONSES_DIR, `${requestId}.json`);
  
  while (true) {
    if (fs.existsSync(responsePath)) {
      const content = fs.readFileSync(responsePath, 'utf-8');
      const response = JSON.parse(content);
      fs.unlinkSync(responsePath);
      return response;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// ============================================================
// 类型定义
// ============================================================

/**
 * create_agent 工具的输入参数
 */
interface RegisterGroupParams {
  /** 新 Agent 的 JID（唯一标识） */
  jid: string;
  /** Agent 显示名称 */
  name: string;
  /** 大模型配置 */
  model: {
    provider: string;
    apiKey: string;
    model: string;
    baseUrl?: string;
    temperature?: number;
    maxTokens?: number;
  };
  /** 角色描述（CLAUDE.md 内容） */
  claude?: string;
  /** 初始记忆（MEMORY.md 内容） */
  memory?: string;
  /** 规则约束（RULES.md 内容） */
  rules?: string;
  /** 灵魂设定（SOUL.md 内容） */
  soul?: string;
 
}

// ============================================================
// 主函数
// ============================================================

export async function execute(args: RegisterGroupParams): Promise<{
  success?: boolean;
  jid?: string;
  name?: string;
  message?: string;
  error?: string;
}> {
  // ============================================================
  // 1. 环境变量检查
  // ============================================================
  if (!chatJid) {
    return { error: 'JID not configured. Cannot create agent.' };
  }
   // 安全检查：jid 名称只能包含字母、数字、下划线、连字符
  if (!/^[a-zA-Z0-9_-]+$/.test(args.jid.trim())) {
    return { error: 'Invalid jid name: only letters, numbers, underscore, and hyphen allowed' };  
  }
  // ============================================================
  // 2. 参数校验
  // ============================================================
  if (!args.jid || args.jid.trim() === '') {
    return { error: 'jid is required and cannot be empty' };
  }
  if (!args.name || args.name.trim() === '') {
    return { error: 'name is required and cannot be empty' };
  }
  if (!args.model) {
    return { error: 'model configuration is required' };
  }
  if (!args.model.provider) {
    return { error: 'model.provider is required' };
  }
  if (!args.model.apiKey) {
    return { error: 'model.apiKey is required' };
  }
  if (!args.model.model) {
    return { error: 'model.model is required' };
  }
  
 
  
  // ============================================================
  // 3. 确保 IPC 目录存在
  // ============================================================
  try {
    fs.mkdirSync(IPC_EMBEDDING_REQUESTS_DIR, { recursive: true });
    fs.mkdirSync(IPC_EMBEDDING_RESPONSES_DIR, { recursive: true });
    fs.mkdirSync(IPC_TASKS_DIR, { recursive: true });
  } catch (err) {
    error('[create_agent] Failed to create IPC directory:', err);
    // 不返回错误，继续尝试
  }
  
  // ============================================================
  // 4. 构建 IPC 请求
  // ============================================================
  const requestId = generateRequestId();
  const request = {
    id: requestId,
    type: 'create_agent',
    caller_jid: chatJid,
    jid: args.jid.trim(),
    name: args.name.trim(),
    claude: args.claude || `You are ${args.name}`,
    memory: args.memory || '',
    rules: args.rules || '',
    soul: args.soul || '',
    model: {
      provider: args.model.provider,
      apiKey: args.model.apiKey,
      model: args.model.model,
      baseUrl: args.model.baseUrl || '',
      temperature: args.model.temperature ?? 0.7,
      maxTokens: args.model.maxTokens ?? 4096
    }
  };
  
  // ============================================================
  // 5. 发送 IPC 请求到模型服务
  // ============================================================
  const requestPath = path.join(IPC_EMBEDDING_REQUESTS_DIR, `${requestId}.json`);
  atomicWriteJson(requestPath, request);
  info(`[create_agent] IPC request sent: ${requestId} (caller=${chatJid})`);
  
  // ============================================================
  // 6. 等待模型服务响应
  // ============================================================
  try {
    const response = await waitForResponse(requestId);
    
    if (!response.success) {
      return { 
        error: response.error || 'Vector service failed to create agent' 
      };
    }
    
    // ============================================================
    // 7. 模型服务成功后，写入主程序 IPC 注册群组
    // ============================================================
    writeRegisterGroupIpc(args.jid.trim(), args.name.trim());
    
    info(`[create_agent] Agent created successfully: ${args.jid}`);
    
    return {
      success: true,
      jid: args.jid.trim(),
      name: args.name.trim(),
      message: `Agent "${args.name}" (${args.jid}) created successfully. ModelIPCService has initialized the vector library, and the main program will complete the registration.`
    };
    
  } catch (err) {
    error('[create_agent] IPC request failed:', err);
    return { error: err instanceof Error ? err.message : String(err) };
  } finally {
    // 清理请求文件
    try {
      if (fs.existsSync(requestPath)) {
        fs.unlinkSync(requestPath);
      }
    } catch {
      // 忽略清理错误
    }
  }
}

/**
 * 工具的元数据（用于动态加载和文档生成）
 */
export const metadata = {
  name: 'create_agent',
  description: 'Create a new sub-Agent (⚠️ Only the main Agent is available ⚠️)',
  parameters: [
    { name: 'jid', type: 'string', required: true, description: 'The unique identifier of the new Agent' },
    { name: 'name', type: 'string', required: true, description: 'The display name of the Agent' },
    { name: 'model', type: 'object', required: true, description: 'The model configuration (provider, apiKey, model, etc.)' },
    { name: 'claude', type: 'string', required: true, description: 'The role description (CLAUDE.md content)' },
    { name: 'memory', type: 'string', required: false, description: 'The initial memory (MEMORY.md content)' },
    { name: 'rules', type: 'string', required: false, description: 'The rules constraint (RULES.md content)' },
    { name: 'soul', type: 'string', required: false, description: 'The soul setting (SOUL.md content)' }
  ],
  returns: {
    success: 'boolean - Whether the operation was successful',
    jid: 'string - The JID of the new Agent',
    name: 'string - The name of the new Agent',
    message: 'string - The result message',
    error: 'string - The error message (only when failed)'
  },
  tags: ['agent', 'create', 'register', 'multi-agent', 'main-only']
};