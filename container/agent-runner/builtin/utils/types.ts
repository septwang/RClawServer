/**
 * ============================================================
 * 类型定义模块
 * ============================================================
 * 
 * 本模块定义了 RClaw Agent 使用的所有核心数据类型。
 * 
 * ============================================================
 */

// ============================================================
// 会话相关类型
// ============================================================

/**
 * 会话消息
 * 
 * 表示对话中的一条消息，存储在会话 JSON 文件中。
 */
/**
 * 一轮里的【过程 / 思考】条目（2026-10-14 起跟着那条 user 消息一起存 ✓）
 *   · 为什么放会话文件里：id 天生一对（跟 user 消息同一条记录 ✓），
 *     写路径就是一直被验证可靠的那条（普通文件写 ✓），不再碰跨系统的 SQLite ✗
 *   · ★绝不进上下文★：加载历史时只取 role/content ✓（见 loadConversationHistory）
 */
export interface TraceItem {
  content: string;
  ts: number;
  msgType: 'process' | 'thinking';
}

export interface SessionMessage {
  /** 消息唯一 ID（由 send_message 工具的 messageid 传入） */
  id: string;
  /** 消息角色 */
  role: 'user' | 'assistant' | 'system' | 'tool';
  /** 消息内容 */
  content: string;
  /** 消息时间戳（毫秒） */
  timestamp: number;
  /** 消息类型 */
  type?: string;
  /** 媒体来自共享 Project 时带（send_media 的 project_id）：前端按它取 project 文件 */
  project_id?: string;
  /** 用户是否取消了这条消息（点了停止）—— 取消要落盘：前端永久显示"已停止"、模型忽略 */
  cancelled?: boolean;
  /** 本轮处理是否失败（LLM 报错 / 空回复）—— 失败要落盘：前端刷新后永久显示失败标记 */
  failed?: boolean;
  /**
   * ★这一轮的过程 / 思考★（一条一条 append 进来 ✓）
   *   · 只有 role=user 的那条会有 ✓（这就是"轮的锚点"= 消息 id 本身 ✓）
   *   · 一条一条写、每条都原子落盘 ⇒ 即使这一轮被打断/容器被杀，已经写下的都在 ✓
   *   · ★不进模型上下文★（历史加载只取 role/content ✓）
   */
  processing?: TraceItem[];
  /** 失败码（与主程序 classifyLlmError 的 code 对齐，如 NETWORK_ERROR / NO_CONTENT） */
  failureCode?: string;
  /** 原始错误文本（错误分支为原始异常文本，空回复为中文提示） */
  failureText?: string;
  /**
   * 这条消息【发出时】用户所在位置（来自 prompt 头部的 User_Current_Location）
   *
   * 只有用户消息才有；主程序只在 header 里带【这一批最后一条】的值，
   * 所以同一批的多条会共享同一个位置（粒度就是"这一批"）。
   */
  userLocation?: string;
  /** 这条消息【发出时】用户的设备（来自 header 的 User_Current_Device；同上，仅用户消息有） */
  userDevice?: string;
  /** 这条消息【发出时】用户的时区（来自 header 的 User_Current_Timezone；同上） */
  userTimezone?: string;
  /** 媒体附带说明（选填） */
  caption?: string;
  /** 伴随文字（选填） */
  text?: string;
}


/**
 * 一条消息内容 —— ★所有"发送类"工具共用★（只在这里定义 ✓ 工具文件里不要再抄 ✗）
 */
export interface MessageItem {
  /** 主内容（文字正文；媒体是 media/ 里的文件名；卡片是 URL / 地点 / 订单号 …） */
  content: string;
  /** 附带说明（选填） */
  caption?: string;
  /** 伴随文字（选填） */
  text?: string;
}

/**
 * ★消息类型★（面向用户的都在这 ✓；process / thinking 是容器内部推送 ✓）
 *   message  = 最终回复（send_final_reply ✓）
 *   report   = 中途汇报（send_progress ✓）
 */
export type MessageType =
  | 'message'
  | 'report'
  | 'file'
  | 'image'
  | 'video'
  | 'voice'
  | 'link'
  | 'location'
  | 'payment'
  | 'order'
  | 'process'
  | 'thinking';

/** send_message（★原工具，保留作参考★） */
export interface SendMessageParams {
  msgType: string;
  items: MessageItem[];
}

/** send_media：媒体 + 卡片（msgType 必填 ✓） */
export interface SendMediaParams {
  msgType: MessageType;
  items: MessageItem[];
  /** 可选：Project id；媒体项的文件名从该 Project 目录解析 */
  project_id?: string;
}

/** send_progress：中途汇报（纯文字；类型固定 'report' ✓） */
export interface SendProgressParams {
  items: MessageItem[];
}

/** send_final_reply：最终回复（纯文字；类型固定 'message' ✓） */
export interface SendFinalReplyParams {
  items: MessageItem[];
}


/**
 * 工具调用记录
 */
export interface ToolCallRecord {
  /** 工具名称 */
  name: string;

  /** 调用参数 */
  arguments: Record<string, unknown>;

  /** 调用结果 */
  result?: unknown;

  /** 是否成功 */
  success: boolean;
}

/**
 * 会话文件
 * 
 * 存储在 /workspace/group/sessions/ 目录下的 JSON 文件格式。
 */
export interface SessionFile {
  /** 会话唯一标识 */
  session_id: string;

  /** 创建时间戳（毫秒） */
  created_at: number;

  /** 最后更新时间戳（毫秒） */
  last_updated: number;

  /** 消息数量 */
  message_count: number;

  /** 消息列表 */
  messages: SessionMessage[];
}

// ============================================================
// 容器输入输出类型
// ============================================================

/**
 * 容器输入
 * 
 * 主程序通过 stdin 传递给容器的 JSON 格式。
 */
export interface ContainerInput {
  /** 用户消息提示词 */
  prompt: string;

  /** 会话 ID（用于上下文连续性） */
  sessionId?: string;

  /** 群组文件夹名称 */
  groupFolder: string;

  /** 聊天 JID */
  chatJid: string;

  /** 是否为主群组 */
  isMain: boolean;

  /** 是否为定时任务 */
  isScheduledTask?: boolean;

  /** 助手名称 */
  assistantName?: string;

  /** 消息类型 */
  msgType?: string;

  /** 敏感信息（通过 secrets 传递） */
  secrets?: Record<string, string>;
}

/**
 * 容器输出
 * 
 * Agent 通过 stdout 返回给主程序的 JSON 格式。
 */
export interface ContainerOutput {
  /** 执行状态 */
  status: 'success' | 'error' | 'no_content';

  /** 响应内容 */
  result: string | null;

  /** 新会话 ID（会话变更时） */
  newSessionId?: string;

  /** 错误信息 */
  error?: string;
}

// ============================================================
// 模型相关类型
// ============================================================

/**
 * LLM 消息格式
 * 
 * 发送给模型适配器的消息格式。
 */
export interface LlmMessage {
  /** 消息角色 */
  role: 'system' | 'user' | 'assistant' | 'tool';

  /** 消息内容 */
  content: string;

  /** 工具调用 ID（tool 角色时使用） */
  tool_call_id?: string;

  /** 工具调用列表（assistant 角色时使用） */
  tool_calls?: LlmToolCall[];
}

/**
 * LLM 工具调用
 */
export interface LlmToolCall {
  /** 调用 ID */
  id: string;

  /** 工具名称 */
  name: string;

  /** 调用参数 */
  arguments: Record<string, unknown>;
}

/**
 * 模型配置
 * 
 * 传递给模型适配器的配置。
 */
export interface ModelConfig {
  /** 模型提供商 */
  provider: string;

  /** API 密钥 */
  apiKey: string;

  /** 模型名称 */
  model: string;

  /** API 基础 URL（可选） */
  baseUrl?: string;

  /** 温度参数（0-2） */
  temperature?: number;

  /** 最大输出 Token 数 */
  maxTokens?: number;

  /** Top P 采样参数 */
  topP?: number;

  /** 频率惩罚 */
  frequencyPenalty?: number;

  /** 存在惩罚 */
  presencePenalty?: number;

  /** 停止词 */
  stop?: string[];

  /** 是否流式输出 */
  stream?: boolean;
}

/**
 * 模型响应
 */
export interface ModelResponse {
  /** 响应内容 */
  content: string;

  /** Token 使用统计 */
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

// ============================================================
// 工具相关类型
// ============================================================

/**
 * 工具定义
 * 
 * MCP 服务器加载的工具格式。
 */
export interface Tool {
  /** 工具名称 */
  name: string;

  /** 工具描述 */
  description: string;

  /** 参数 Schema */
  parameters: Record<string, unknown>;

  /** 执行函数 */
  execute: (args: Record<string, unknown>) => Promise<unknown>;
}

/**
 * 工具元数据（tool.json 格式）
 */
export interface ToolMetadata {
  /** 工具名称 */
  name: string;

  /** 工具描述 */
  description: string;

  /** 使用方法说明 */
  usage: string;

  /** 参数说明 */
  parameters: string;

  /** 适用场景 */
  scenarios: string;

  /** 注意事项 */
  notes?: string;

  /** 使用示例 */
  example?: string;

  /** 标签 */
  tags?: string[];

  /** 输入参数 Schema（JSON Schema 格式） */
  inputSchema?: {
    type: 'object';
    properties: Record<string, {
      type: string;
      description?: string;
    }>;
    required?: string[];
  };
}

// ============================================================
// 向量服务相关类型
// ============================================================

/**
 * 向量化模式
 */
export type EmbeddingMode = 'text' | 'image' | 'multimodal';

/**
 * 向量化请求参数
 */
export interface EmbeddingOptions {
  /** 文本内容 */
  text?: string;

  /** Base64 编码的图片 */
  image?: string;

  /** 向量化模式（不传则自动推断） */
  mode?: EmbeddingMode;
}

/**
 * IPC 向量请求格式
 */
export interface VectorIpcRequest {
  /** 请求唯一标识 */
  id: string;

  /** 请求类型 */
  type: 'embed' | 'ocr' | 'caption' | 'create_agent' | 'health';

  /** 向量化模式（embed 专用） */
  mode?: string;

  /** 文本内容 */
  text?: string;

  /** Base64 编码的图片 */
  image?: string;

  /** 图像描述提示词（caption 专用） */
  prompt?: string;
}

/**
 * IPC 向量响应格式
 */
export interface VectorIpcResponse {
  /** 请求唯一标识 */
  id: string;

  /** 请求类型 */
  type: string;

  /** 向量数组（embed 专用） */
  vector?: number[];

  /** 向量维度（embed 专用） */
  dimension?: number;

  /** 向量化模式（embed 专用） */
  mode?: string;

  /** 文字内容（ocr / caption 专用） */
  text?: string;

  /** 处理耗时（毫秒） */
  elapsed_ms: number;

  /** 错误信息，为 null 表示成功 */
  error: string | null;
}

// ============================================================
// 审计日志相关类型
// ============================================================

/**
 * 审计日志条目
 * 
 * 记录每次工具调用的详细信息。
 */
export interface AuditEntry {
  /** 会话 ID */
  session_id: string;

  /** 工具名称 */
  tool_name: string;

  /** 调用参数 */
  arguments: Record<string, unknown>;

  /** 结果预览（截断） */
  result_preview: string;

  /** 耗时（毫秒） */
  elapsed_ms: number;

  /** 时间戳（毫秒） */
  timestamp: number;

  /** 触发的用户消息（截断） */
  user_query: string;

  /** 是否成功 */
  success: boolean;
}

// ============================================================
// MCP 客户端类型
// ============================================================

/**
 * MCP 客户端接口
 * 
 * Agent 通过此接口调用 MCP 工具。
 */
export interface McpClient {
  /**
   * 调用工具
   * 
   * @param name - 工具名称
   * @param args - 调用参数
   * @returns 工具执行结果
   */
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;

  /**
   * 列出所有可用工具
   * 
   * @returns 工具列表
   */
  listTools(): Promise<Tool[]>;
}
