/**
 * ============================================================
 * RClaw 类型定义模块
 *
 * 本模块定义了 RClaw 系统中使用的所有核心数据类型和接口。
 * 包括消息、群组、任务、容器配置等。
 * ============================================================
 */

// ============================================================
// 挂载相关类型
// ============================================================

/**
 * 额外的卷挂载配置
 * 用于将主机目录挂载到容器中
 */
export interface AdditionalMount {
  /** 主机上的绝对路径（支持 ~ 表示主目录） */
  hostPath: string;

  /** 容器内的挂载路径（可选，默认为 hostPath 的基础名称）
   * 将挂载到 /workspace/extra/{value}
   */
  containerPath?: string;

  /** 是否只读挂载（默认 true，更安全） */
  readonly?: boolean;
}

/**
 * 挂载白名单配置 - 容器额外挂载的安全配置
 * 此文件应存储在 ~/.config/rclaw/mount-allowlist.json
 * 不挂载到任何容器中，确保代理无法篡改安全配置
 */
export interface MountAllowlist {
  /** 允许挂载的根目录列表 */
  allowedRoots: AllowedRoot[];

  /** 禁止挂载的路径模式列表（如 ".ssh", ".gnupg"）
   * 使用 glob 模式匹配
   */
  blockedPatterns: string[];
}

/**
 * 允许的根目录配置
 */
export interface AllowedRoot {
  /** 绝对路径或 ~ 表示主目录
   * 例如："~/projects", "/var/repos"
   */
  path: string;

  /** 此根目录下是否允许读写挂载 */
  allowReadWrite: boolean;

  /** 可选的描述信息，用于文档目的 */
  description?: string;
}

/**
 * 容器配置
 * 用于自定义特定群组的容器行为
 */
export interface ContainerConfig {
  /** 额外的卷挂载配置 */
  additionalMounts?: AdditionalMount[];

  /** 超时时间（毫秒），默认 300000（5分钟） */
  timeout?: number;
}

// ============================================================
// 群组相关类型
// ============================================================

/**
 * 已注册的群组信息
 * 表示一个已配置为使用 RClaw 的聊天群组/对话
 */
export interface RegisteredGroup {
  /** 群组显示名称 */
  name: string;

  /** 群组文件夹名称（用于存储群组特定的数据） */
  folder: string;

  /** 触发模式正则表达式字符串 */
  trigger: string;

  /** 群组添加时间（ISO 格式时间戳） */
  added_at: string;

  /** 容器配置（包括额外挂载、超时等） */
  containerConfig?: ContainerConfig;

  /**
   * 是否需要触发词才能激活助手
   * 默认值：群组需要触发词，私聊不需要
   */
  requiresTrigger?: boolean;

  /**
   * 头像（皮肤）：JSON 字符串，内容是【数组】
   *   [{"theme":"default","id":"man"},{"theme":"赛博","id":"robot"}]
   *
   * ★ 为什么是数组 ★：头像是主题提供的资源（主题里是 skins/<id>/avatar.png），
   *   而 id 只在自己那个主题里才有意义 —— 所以每个主题各记一份：
   *     同一个主题再选 = 改那一项的 id（换头像）
   *     换个主题再选   = 追加一项（切回旧主题时旧形象还在）
   *   加载头像只认【当前主题那一项】，没有就让用户去换（客户端弹窗提示）。
   *   向导注册时写入；建好之后用 POST /api/agents/avatar 改（按主题合并）。
   *   不传 = 不改这一列（见 db.ts 的 UPSERT）。
   */
  skin?: string;

  /** 是否为主群组（主群组拥有更高权限，可以管理其他群组） */
  isMain?: boolean;
}

// ============================================================
// 消息相关类型
// ============================================================

/**
 * 新消息的数据结构
 * 表示从聊天平台接收到的消息
 */
export interface NewMessage {
  /** 消息唯一标识符 */
  id: string;

  /** 所属聊天/群组的 JID（唯一标识） */
  chat_jid: string;

  /** 发送者 JID */
  sender: string;

  /** 发送者显示名称 */
  sender_name: string;

  /** 消息内容 */
  content: string;
  
 /** 消息类型 */
  type?: string;  
  
  /** 用户时区 */
  user_timezone?: string;
  /** 用户当前位置（设备定位；拿不到时为 cannot locate user position） */
  user_location?: string;
  /** 用户设备信息（如 MEIZU 20 Pro · Android 16） */
  user_device?: string;

  /** 消息时间戳（ISO 格式） */
  timestamp: string;

  /** 消息是否由自己发送 */
  is_from_me?: boolean;

  /** 消息是否由机器人发送 */
  is_bot_message?: boolean;

  /**
   * 幂等键：同一个 client_msg_id 只入库一次（重发/重复投递时直接跳过，不覆盖原行）
   * 见 db.ts 的 storeMessage —— 平台自己写消息时也用它防重复
   */
  client_msg_id?: string;

  /**
   * 处理状态：pending / processing / answered / absorbed / cancelled / failed
   * 不传时 storeMessage 默认填 'pending'；投递链路按它领批（IFNULL 兜底成 pending）
   */
  agent_status?: string;
}

// ============================================================
// 任务相关类型
// ============================================================

/**
 * 定时任务的数据结构
 */
export interface ScheduledTask {
  /** 任务唯一标识符 */
  id: string;

  /** 任务所属的群组文件夹 */
  group_folder: string;

  /** 任务关联的聊天 JID */
  chat_jid: string;

  /** 任务执行时要使用的提示词 */
  prompt: string;

  /** 调度类型：cron 表达式、间隔时间、一次性 */
  schedule_type: 'cron' | 'interval' | 'once';

  /** 调度值（取决于 schedule_type） */
  schedule_value: string;

  /** 上下文模式：group（使用群组上下文）或 isolated（隔离模式） */
  context_mode: 'group' | 'isolated';

  /** 下次执行时间（ISO 格式），null 表示不会再次执行 */
  next_run: string | null;

  /** 上次执行时间（ISO 格式） */
  last_run: string | null;

  /** 上次执行结果（截断版） */
  last_result: string | null;

  /** 任务状态 */
  status: 'active' | 'paused' | 'completed';

  /** 任务创建时间 */
  created_at: string;
}

/**
 * 任务执行日志
 * 用于记录任务执行的详细信息
 */
export interface TaskRunLog {
  /** 关联的任务 ID */
  task_id: string;

  /** 执行时间（ISO 格式） */
  run_at: string;

  /** 执行时长（毫秒） */
  duration_ms: number;

  /** 执行状态 */
  status: 'success' | 'error';

  /** 执行结果（成功时） */
  result: string | null;

  /** 错误信息（失败时） */
  error: string | null;
}

// ============================================================
// 通道（Channel）抽象层
// ============================================================

/**
 * 聊天通道接口
 * 定义与不同聊天平台（如 WhatsApp、Discord、Telegram）交互的统一接口
 */
export interface Channel {
  /** 通道名称（如 "whatsapp", "discord", "telegram"） */
  name: string;

  /** 建立与平台的连接 */
  connect(): Promise<void>;

  /** 发送消息到指定 JID */
  sendMessage(data: {
    type: string;
    id: string;
    to: string;
    items: Array<{
        content: string;
        caption?: string;
        text?: string;
    }>;
    timestamp: number;
    groupFolder: string;
    /** 来自共享 Project 的媒体消息：文件在 project/<id>/ 下，不是私有 media */
    project_id?: string;
    /**
     * ★ type:'state' 时带的状态本体★
     *   = buildAgentState(jid) 的返回值 ✓（和 GET /status 的响应体逐字段相同 ✓）
     *   其余 type（message / process / thinking / ask …）不带它 ✓
     */
    state?: Record<string, any>;
  }): Promise<void>;

  /** 检查通道是否已连接 */
  isConnected(): boolean;

  /** 检查此通道是否拥有指定的 JID */
  ownsJid(jid: string): boolean;

  /** 断开与平台的连接 */
  disconnect(): Promise<void>;

  /** 可选：设置打字状态指示器（仅支持的平台实现） */
  setTyping?(jid: string, isTyping: boolean): Promise<void>;

  /** 可选：从平台同步群组/聊天名称（仅支持的平台实现） */
  syncGroups?(force: boolean): Promise<void>;
}

/**
 * 入站消息回调类型
 * 当收到新消息时调用
 *
 * @param chatJid - 消息所属的聊天 JID
 * @param message - 消息内容
 */
export type OnInboundMessage = (chatJid: string, message: NewMessage) => void;

/**
 * 聊天元数据回调类型
 * 用于发现聊天元数据
 *
 * 注意：
 * - Telegram 等平台在消息中直接提供名称，此回调会提供名称
 * - 其他平台通过 syncGroups 单独同步名称，此回调可能不提供名称
 *
 * @param chatJid - 聊天 JID
 * @param timestamp - 最后消息时间
 * @param name - 聊天名称（可选）
 * @param channel - 所属通道名称（可选）
 * @param isGroup - 是否为群组（可选）
 */
export type OnChatMetadata = (
  chatJid: string,
  timestamp: string,
  name?: string,
  channel?: string,
  isGroup?: boolean,
) => void;
