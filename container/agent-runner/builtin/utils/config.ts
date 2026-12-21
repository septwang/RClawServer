/**
 * ============================================================
 * 配置管理模块
 * ============================================================
 * 
 * 本模块负责读取和管理 Agent 的所有配置项。
 * 
 * 配置来源：
 *   1. 默认值（硬编码）
 *   2. .env 文件（/workspace/group/.env）
 *   3. 运行时输入（通过 updateConfig() 动态更新）
 * 
 * 优先级：运行时输入 > .env 文件 > 默认值
 * 
 * ============================================================
 * 配置项说明
 * ============================================================
 * 
 * 运行时配置：
 *   - maxTurns: 单次对话最大工具调用轮次
 *   - sessionMaxSize: 会话文件最大大小（字节）
 *   - recallMinSimilarity: 向量检索最小相似度阈值
 * 
 * 
 * 模型配置：
 *   - modelProvider: 模型提供商
 *   - modelApiKey: API 密钥
 *   - modelName: 模型名称
 *   - modelBaseUrl: API 基础 URL
 *   - modelTemperature: 温度参数
 *   - modelMaxTokens: 最大输出 Token 数
 * 
 * 专业版配置：
 *   - isPro: 是否为专业版
 * 
 * 运行时标识：
 *   - jid: 当前对话的 JID
 *   - groupFolder: Agent 工作目录
 *   - sessionId: 当前会话 ID
 *   - isMain: 是否为主 Agent
 * 
 * ============================================================
 */

import fs from 'fs';
import {
  DEFAULT_MAX_TURNS,
  DEFAULT_SESSION_MAX_SIZE,
  DEFAULT_MODEL_TEMPERATURE,
  DEFAULT_MODEL_MAX_TOKENS,
  LANCE_DB_PATH,
} from './constants.js';

// ============================================================
// 配置接口定义
// ============================================================

export interface AgentConfig {
  // ============================================================
  // 运行时配置
  // ============================================================

  /** 单次对话最大工具调用轮次，防止无限循环 */
  maxTurns: number;

  /** 会话文件最大大小（字节），超过则创建新文件 */
  sessionMaxSize: number;

  /** 向量检索最小相似度阈值（0.0-1.0），用于 recall 工具 */
  recallMinSimilarity: number;

  // ============================================================
  // 向量数据库配置
  // ============================================================

  /** LanceDB 数据文件路径 */
  vectorDbPath: string;

  // ============================================================
  // 模型配置
  // ============================================================

  /** 模型提供商（如 openai、deepseek、claude） */
  modelProvider: string;

  /** API 密钥 */
  modelApiKey: string;

  /** 模型名称（如 gpt-4、deepseek-chat） */
  modelName: string;

  /** API 基础 URL（可选，用于代理或私有部署） */
  modelBaseUrl: string;

  /** 温度参数（0-2），控制输出随机性 */
  modelTemperature: number;

  /** 最大输出 Token 数 */
  modelMaxTokens: number;

  // ============================================================
  // 专业版配置
  // ============================================================

  /** 是否为专业版（启用插件签名验证） */
  isPro: boolean;

  // ============================================================
  // 运行时标识（由主程序通过 updateConfig 传入）
  // ============================================================

  /** 当前对话的 JID */
  jid: string;

  /** Agent 工作目录 */
  groupFolder: string;

  /** 当前会话 ID */
  sessionId: string;

  /** 是否为主 Agent */
  isMain: boolean;
}

// ============================================================
// 默认配置
// ============================================================

const defaultConfig: AgentConfig = {
  // 运行时配置
  maxTurns: DEFAULT_MAX_TURNS,
  sessionMaxSize: DEFAULT_SESSION_MAX_SIZE,
  recallMinSimilarity: 0.7,

  // 向量数据库配置
  vectorDbPath: LANCE_DB_PATH,

  // 模型配置
  modelProvider: '',
  modelApiKey: '',
  modelName: '',
  modelBaseUrl: '',
  modelTemperature: DEFAULT_MODEL_TEMPERATURE,
  modelMaxTokens: DEFAULT_MODEL_MAX_TOKENS,

  // 专业版配置
  isPro: false,

  // 运行时标识
  jid: '',
  groupFolder: '',
  sessionId: '',
  isMain: false,
};

// ============================================================
// 缓存
// ============================================================

/** 缓存的配置对象，避免频繁读取文件 */
let cachedConfig: AgentConfig | null = null;

/** 缓存时间戳，用于判断是否需要刷新 */
let cacheTimestamp = 0;

/** 缓存有效期（毫秒），0 表示每次都重新读取 */
const CACHE_TTL_MS = 0; // 设为 0 禁用缓存，确保配置变更实时生效

// ============================================================
// .env 文件解析
// ============================================================

/**
 * 解析 .env 文件内容
 * 
 * 格式：
 *   KEY=VALUE
 *   # 这是注释
 * 
 * @param content - .env 文件的完整内容
 * @returns 键值对映射
 */
function parseEnv(content: string): Record<string, string> {
  const env: Record<string, string> = {};
  const lines = content.split('\n');

  for (const line of lines) {
    const trimmed = line.trim();

    // 跳过空行和注释行
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }

    // 查找第一个 = 的位置
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex > 0) {
      const key = trimmed.slice(0, eqIndex).trim();
      const value = trimmed.slice(eqIndex + 1).trim();
      env[key] = value;
    }
  }

  return env;
}

/**
 * 从 .env 文件加载配置
 * 
 * @param config - 当前配置对象（会被修改）
 */
function loadFromEnvFile(config: AgentConfig): void {
  const envPath = '/workspace/group/.env';

  if (!fs.existsSync(envPath)) {
    return;
  }

  try {
    const content = fs.readFileSync(envPath, 'utf8');
    const env = parseEnv(content);

    // 运行时配置
    if (env.MAX_TURNS) {
      const value = parseInt(env.MAX_TURNS, 10);
      if (!isNaN(value) && value > 0) {
        config.maxTurns = value;
      }
    }
    if (env.SESSION_MAX_SIZE) {
      const value = parseInt(env.SESSION_MAX_SIZE, 10);
      if (!isNaN(value) && value > 0) {
        config.sessionMaxSize = value;
      }
    }
    if (env.RECALL_MIN_SIMILARITY) {
      const value = parseFloat(env.RECALL_MIN_SIMILARITY);
      if (!isNaN(value) && value >= 0 && value <= 1) {
        config.recallMinSimilarity = value;
      }
    }

    // 向量数据库配置
    if (env.VECTOR_DB_PATH) {
      config.vectorDbPath = env.VECTOR_DB_PATH;
    }

    // 模型配置
    if (env.MODEL_PROVIDER) {
      config.modelProvider = env.MODEL_PROVIDER;
    }
    if (env.MODEL_API_KEY) {
      config.modelApiKey = env.MODEL_API_KEY;
    }
    if (env.MODEL_NAME) {
      config.modelName = env.MODEL_NAME;
    }
    if (env.MODEL_BASE_URL) {
      config.modelBaseUrl = env.MODEL_BASE_URL;
    }
    if (env.MODEL_TEMPERATURE) {
      const value = parseFloat(env.MODEL_TEMPERATURE);
      if (!isNaN(value) && value >= 0 && value <= 2) {
        config.modelTemperature = value;
      }
    }
    if (env.MODEL_MAX_TOKENS) {
      const value = parseInt(env.MODEL_MAX_TOKENS, 10);
      if (!isNaN(value) && value > 0) {
        config.modelMaxTokens = value;
      }
    }

    // 专业版配置
    if (env.IS_PRO === 'true') {
      config.isPro = true;
    }
  } catch (err) {
    console.error('[Config] Failed to read .env:', err);
  }
}

/**
 * 从 process.env 加载运行时标识
 * 
 * 这些值由 updateConfig() 设置。
 * 
 * @param config - 当前配置对象（会被修改）
 */
function loadFromProcessEnv(config: AgentConfig): void {
  if (process.env.JID) {
    config.jid = process.env.JID;
  }
  if (process.env.GROUP_FOLDER) {
    config.groupFolder = process.env.GROUP_FOLDER;
  }
  if (process.env.SESSION_ID) {
    config.sessionId = process.env.SESSION_ID;
  }
  if (process.env.IS_MAIN === 'true') {
    config.isMain = true;
  }
  if (process.env.IS_PRO === 'true') {
    config.isPro = true;
  }
}

// ============================================================
// 公开 API
// ============================================================

/**
 * 获取当前完整配置
 * 
 * @returns 完整的配置对象
 */
export function getConfig(): AgentConfig {
  // 检查缓存是否有效
  const now = Date.now();
  if (cachedConfig && (now - cacheTimestamp) < CACHE_TTL_MS) {
    return cachedConfig;
  }

  // 从默认配置开始
  const config = { ...defaultConfig };

  // 加载 .env 文件
  loadFromEnvFile(config);

  // 加载 process.env（运行时标识）
  loadFromProcessEnv(config);

  // 更新缓存
  cachedConfig = config;
  cacheTimestamp = now;

  return config;
}

/**
 * 更新运行时配置
 * 
 * 用于接收主程序通过 stdin 传来的输入参数。
 * 这些参数优先级高于 .env 文件。
 * 
 * @param input - 主程序传来的输入对象
 */
export function updateConfig(input: {
  chatJid?: string;
  groupFolder?: string;
  sessionId?: string;
  isMain?: boolean;
  secrets?: Record<string, string>;
}): void {
  // 更新 process.env
  if (input.chatJid) {
    process.env.JID = input.chatJid;
  }
  if (input.groupFolder) {
    process.env.GROUP_FOLDER = input.groupFolder;
  }
  if (input.sessionId) {
    process.env.SESSION_ID = input.sessionId;
  }
  if (input.isMain !== undefined) {
    process.env.IS_MAIN = String(input.isMain);
  }
  if (input.secrets) {
    Object.assign(process.env, input.secrets);
  }

  // 清除缓存，下次 getConfig() 会重新加载
  cachedConfig = null;
}

/**
 * 重置配置缓存（主要用于测试）
 */
export function resetConfigCache(): void {
  cachedConfig = null;
  cacheTimestamp = 0;
}

// ============================================================
// 导出配置代理对象
// ============================================================
// 
// 通过 Proxy 代理，使得访问 config.maxTurns 时，
// 实际上是调用 getConfig().maxTurns。
// 
// 好处：
//   1. 使用体验像普通对象：config.maxTurns
//   2. 每次访问都获取最新配置
//   3. 不需要在代码中到处调用 getConfig()
// 

export const config: AgentConfig = new Proxy({} as AgentConfig, {
  get(_target, prop: string) {
    const cfg = getConfig();
    return cfg[prop as keyof AgentConfig];
  },
});

