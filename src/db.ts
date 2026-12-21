/**
 * ============================================================
 * SQLite 数据库模块
 *
 * 本模块负责管理 RClaw 的所有持久化数据存储。
 * 使用 better-sqlite3 作为 SQLite 绑定，提供同步 API。
 *
 * 数据库架构：
 * - chats: 聊天元数据（名称、时间戳、渠道等）
 * - messages: 消息内容存储
 * - scheduled_tasks: 定时任务配置
 * - task_run_logs: 任务执行日志
 * - router_state: 路由状态（时间戳、光标位置等）
 * - sessions: 群组会话 ID
 * - registered_groups: 已注册群组配置
 *
 * 迁移策略：
 * - 使用 ALTER TABLE 添加新列（带回填逻辑）
 * - 旧数据从 JSON 文件迁移到 SQLite
 * ============================================================
 */

import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';

import { ASSISTANT_NAME, DATA_DIR, STORE_DIR } from './config.js';
import { isValidGroupFolder } from './group-folder.js';
import { logger } from './logger.js';
import {
  NewMessage,
  RegisteredGroup,
  ScheduledTask,
  TaskRunLog,
} from './types.js';

/**
 * 数据库连接实例
 * 模块级变量，在整个应用生命周期内保持连接
 */
let db: Database.Database;

/** 供独立的业务存储模块（projects.ts 等）复用主库连接。 */
export function getDatabase(): Database.Database {
  if (!db) throw new Error('Database not initialized');
  return db;
}

/**
 * 创建数据库表结构
 *
 * 执行的操作：
 * 1. 创建所有必需的表
 * 2. 创建必要的索引
 * 3. 运行数据库迁移（添加新列到现有数据库）
 *
 * @param database - 数据库连接实例
 */
function createSchema(database: Database.Database): void {
  database.exec(`
    -- 聊天元数据表
    -- 存储所有已知聊天的基本信息（不包含消息内容）
    CREATE TABLE IF NOT EXISTS chats (
      jid TEXT PRIMARY KEY,
      name TEXT,
      last_message_time TEXT,
      channel TEXT,
      is_group INTEGER DEFAULT 0
    );

    -- 消息表
    -- 存储所有消息的完整内容
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT,
      chat_jid TEXT,
      sender TEXT,
      sender_name TEXT,
      content TEXT,
      type TEXT,
      timestamp TEXT,
      is_from_me INTEGER,
      is_bot_message INTEGER DEFAULT 0,
      user_timezone TEXT,
      user_location TEXT,
      user_device TEXT,
      seq INTEGER,                -- 单调递增序号：排序 / 游标 / 增量同步的锚点
      client_msg_id TEXT,         -- 客户端幂等键（唯一索引）
      agent_status TEXT DEFAULT 'pending',   -- pending/processing/answered/failed/cancelled/absorbed
      failure_code TEXT,          -- 机器可读失败码
      failure_text TEXT,          -- 人话失败原因
      retry_count INTEGER DEFAULT 0,
      batch_id TEXT,              -- 同批处理的批次号
      PRIMARY KEY (id, chat_jid),
      FOREIGN KEY (chat_jid) REFERENCES chats(jid)
    );

    -- 消息时间戳索引（加速按时间排序查询）
    CREATE INDEX IF NOT EXISTS idx_timestamp ON messages(timestamp);


    -- 定时任务表
    CREATE TABLE IF NOT EXISTS scheduled_tasks (
      id TEXT PRIMARY KEY,
      group_folder TEXT NOT NULL,
      chat_jid TEXT NOT NULL,
      prompt TEXT NOT NULL,
      schedule_type TEXT NOT NULL,
      schedule_value TEXT NOT NULL,
      next_run TEXT,
      last_run TEXT,
      last_result TEXT,
      status TEXT DEFAULT 'active',
      created_at TEXT NOT NULL
    );

    -- 定时任务索引（加速查找到期任务）
    CREATE INDEX IF NOT EXISTS idx_next_run ON scheduled_tasks(next_run);
    CREATE INDEX IF NOT EXISTS idx_status ON scheduled_tasks(status);

    -- 任务执行日志表
    -- 记录每次任务执行的详细信息
    CREATE TABLE IF NOT EXISTS task_run_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      run_at TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      status TEXT NOT NULL,
      result TEXT,
      error TEXT,
      FOREIGN KEY (task_id) REFERENCES scheduled_tasks(id)
    );

    -- 任务日志索引
    CREATE INDEX IF NOT EXISTS idx_task_run_logs ON task_run_logs(task_id, run_at);

    -- 路由状态表
    -- 存储各类运行时状态（时间戳、光标等）
    CREATE TABLE IF NOT EXISTS router_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    -- 会话表
    -- 存储每个群组的会话 ID（用于 AI 代理的上下文连续性��
    CREATE TABLE IF NOT EXISTS sessions (
      group_folder TEXT PRIMARY KEY,
      session_id TEXT NOT NULL
    );

    -- 已注册群组表
    -- 存储所有配置为使用 RClaw 的群组
    CREATE TABLE IF NOT EXISTS registered_groups (
      jid TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      folder TEXT NOT NULL UNIQUE,
      trigger_pattern TEXT NOT NULL,
      added_at TEXT NOT NULL,
      container_config TEXT,
      requires_trigger INTEGER DEFAULT 1,
      -- ★ 头像（皮肤）：JSON 数组 [{"theme":"default","id":"man"}, …] ★
      --   头像是主题提供的资源，id 只在自己那个主题里才有意义 → 每个主题各记一份
      --   （is_main 不在这里：它由下面那段已有的迁移负责，不重复加）
      skin TEXT
    );

    -- 用户问答表（ask_user 工具）
    -- 一行 = 一批题目；status=pending 期间该 chat 的 Agent 状态派生为 asking
    CREATE TABLE IF NOT EXISTS user_questions (
      call_id TEXT PRIMARY KEY,
      chat_jid TEXT NOT NULL,
      status TEXT NOT NULL,                -- pending | done
      done_reason TEXT,                    -- submitted | timeout | cancelled | NULL
      total INTEGER NOT NULL,
      current_index INTEGER NOT NULL DEFAULT 1,
      questions TEXT NOT NULL,             -- JSON
      answers TEXT NOT NULL DEFAULT '[]',  -- JSON
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL          -- created_at + 30*60*1000
    );

    -- 问答索引（加速"该 chat 是否有未结算题目"与过期扫描）
    CREATE INDEX IF NOT EXISTS idx_user_questions_jid ON user_questions(chat_jid, status);
    CREATE INDEX IF NOT EXISTS idx_user_questions_expires ON user_questions(status, expires_at);

    -- ============================================================
    -- Project 协作（owner 永远是 Agent，不是账号；账号只用于授权同意）
    -- ============================================================
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL CHECK(length(trim(description)) > 0),
      owner_agent_id TEXT NOT NULL,
      created_by_agent_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      folder TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_projects_owner ON projects(owner_agent_id);
    CREATE INDEX IF NOT EXISTS idx_projects_status ON projects(status);

    CREATE TABLE IF NOT EXISTS project_members (
      project_id TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      role TEXT NOT NULL,
      added_by_type TEXT NOT NULL,
      added_by_id TEXT,
      added_at TEXT NOT NULL,
      PRIMARY KEY (project_id, agent_id)
    );
    CREATE INDEX IF NOT EXISTS idx_project_members_agent ON project_members(agent_id);

    CREATE TABLE IF NOT EXISTS project_invitations (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      invitee_agent_id TEXT NOT NULL,
      role TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      invited_by_type TEXT NOT NULL,
      invited_by_id TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT,
      decided_at TEXT,
      decided_by_user_id TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_project_invitations_invitee ON project_invitations(invitee_agent_id, status);
    CREATE INDEX IF NOT EXISTS idx_project_invitations_project ON project_invitations(project_id, status);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_project_invitations_one_pending
      ON project_invitations(project_id, invitee_agent_id) WHERE status = 'pending';

    CREATE TABLE IF NOT EXISTS project_milestones (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_project_milestones_project ON project_milestones(project_id, sort_order);

    CREATE TABLE IF NOT EXISTS project_assignments (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      milestone_id TEXT,
      parent_assignment_id TEXT,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      assignee_agent_id TEXT,
      created_by_agent_id TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_project_assignments_project ON project_assignments(project_id);
    CREATE INDEX IF NOT EXISTS idx_project_assignments_milestone ON project_assignments(milestone_id);
    CREATE INDEX IF NOT EXISTS idx_project_assignments_assignee ON project_assignments(assignee_agent_id);
    CREATE INDEX IF NOT EXISTS idx_project_assignments_parent ON project_assignments(parent_assignment_id);

    CREATE TABLE IF NOT EXISTS project_transfer_requests (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      from_owner_agent_id TEXT NOT NULL,
      to_agent_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL,
      expires_at TEXT,
      decided_at TEXT,
      decided_by_user_id TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_project_transfers_project ON project_transfer_requests(project_id, status);
    CREATE INDEX IF NOT EXISTS idx_project_transfers_to ON project_transfer_requests(to_agent_id, status);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_project_transfers_one_pending
      ON project_transfer_requests(project_id) WHERE status = 'pending';

    CREATE TABLE IF NOT EXISTS project_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project_id TEXT NOT NULL,
      at TEXT NOT NULL,
      actor_type TEXT NOT NULL,
      actor_id TEXT,
      action TEXT NOT NULL,
      target_type TEXT,
      target_id TEXT,
      changes TEXT,
      note TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_project_events_project ON project_events(project_id, id);
  `);

  // 兼容旧库：补充缺失的列（PRAGMA 判断，安全且幂等）
  try {
    const cols = (db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>).map((c) => c.name);
    for (const col of ['user_timezone', 'user_location', 'user_device',
                          'seq', 'client_msg_id', 'agent_status', 'failure_code',
                          'failure_text', 'retry_count', 'batch_id']) {
      if (!cols.includes(col)) db.exec(`ALTER TABLE messages ADD COLUMN ${col} TEXT;`);
    }
  } catch (e) {
    console.warn('[DB] failed to migrate messages column:', e);
  }

  // 幂等键唯一索引：同一 client_msg_id 只能入库一次（重发去重的前提）
  try {
    db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_client_msg_id ON messages(client_msg_id) WHERE client_msg_id IS NOT NULL;");
  } catch (e) {
    console.warn('[DB] failed to create client_msg_id unique index:', e);
  }

  // ============================================================
  // 数据库迁移：添加 context_mode 列
  // ============================================================
  try {
    database.exec(
      `ALTER TABLE scheduled_tasks ADD COLUMN context_mode TEXT DEFAULT 'isolated'`,
    );
  } catch {
    /* 列已存在，忽略 */
  }

  // ============================================================
  // 数据库迁移：添加 is_bot_message 列
  // ============================================================
  try {
    database.exec(
      `ALTER TABLE messages ADD COLUMN is_bot_message INTEGER DEFAULT 0`,
    );
    // 回填：标记使用助手前缀的历史消息为机器人消息
    database
      .prepare(`UPDATE messages SET is_bot_message = 1 WHERE content LIKE ?`)
      .run(`${ASSISTANT_NAME}:%`);
  } catch {
    /* 列已存在，忽略 */
  }

  // ============================================================
  // 数据库迁移：添加 is_main 列
  // ============================================================
  try {
    database.exec(
      `ALTER TABLE registered_groups ADD COLUMN is_main INTEGER DEFAULT 0`,
    );
    // 回填：folder='main' 的行设为主群组
    database.exec(
      `UPDATE registered_groups SET is_main = 1 WHERE folder = 'main'`,
    );
  } catch {
    /* 列已存在，忽略 */
  }
  try {
    database.exec(`ALTER TABLE messages ADD COLUMN type TEXT DEFAULT 'message'`);
  } catch {
      /* 列已存在，忽略 */
  }

  // ============================================================
  // 数据库迁移：添加 channel 和 is_group 列
  // ============================================================
  try {
    database.exec(`ALTER TABLE chats ADD COLUMN channel TEXT`);
    database.exec(`ALTER TABLE chats ADD COLUMN is_group INTEGER DEFAULT 0`);
    // 根据 JID 模式回填渠道和群组类型
    database.exec(
      `UPDATE chats SET channel = 'whatsapp', is_group = 1 WHERE jid LIKE '%@g.us'`,
    );
    database.exec(
      `UPDATE chats SET channel = 'whatsapp', is_group = 0 WHERE jid LIKE '%@s.whatsapp.net'`,
    );
    database.exec(
      `UPDATE chats SET channel = 'discord', is_group = 1 WHERE jid LIKE 'dc:%'`,
    );
    database.exec(
      `UPDATE chats SET channel = 'telegram', is_group = 1 WHERE jid LIKE 'tg:%'`,
    );
  } catch {
    /* 列已存在，忽略 */
  }
}

/**
 * 初始化数据库
 *
 * 执行的初始化步骤：
 * 1. 确保存储目录存在
 * 2. 打开或创建 SQLite 数据库文件
 * 3. 创建表结构
 * 4. 迁移旧数据（从 JSON 文件）
 */
export function initDatabase(): void {
  const dbPath = path.join(STORE_DIR, 'messages.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  // 打开数据库连接（如果不存在则自动创建）
  db = new Database(dbPath);

  // 创建表结构
  createSchema(db);

  // 从 JSON 文件迁移旧数据
  migrateJsonState();
}

/**
 * 初始化测试数据库
 *
 * 创建一个内存中的临时数据库，用于单元测试。
 * @internal - 仅供测试使用
 */
export function _initTestDatabase(): void {
  db = new Database(':memory:');
  createSchema(db);
}

// ============================================================
// 聊天元数据管理
// ============================================================

/**
 * 统一 chats.last_message_time 的格式。
 *
 * 旧代码有毫秒时间戳字符串（"1797806809201"）和 ISO 字符串两种写法；
 * MAX(last_message_time, excluded.last_message_time) 在 SQLite 里是文本比较，
 * ISO 的 "2026-..." 永远大于毫秒的 "179..."，会让新消息时间写不进去。
 * 写库前统一成 ISO，读取旧数据时也用它兜底。
 */
export function normalizeChatTimestamp(value: string): string {
  if (!/^\d+$/.test(value)) return value;
  const date = new Date(Number(value));
  return Number.isNaN(date.getTime()) ? value : date.toISOString();
}

/**
 * 存储聊天元数据（不包含消息内容）
 *
 * 用于群组发现功能，在不存储敏感消息内容的情况下跟踪聊天信息。
 *
 * @param chatJid - 聊天 JID
 * @param timestamp - 最后消息时间戳
 * @param name - 聊天名称（可选）
 * @param channel - 所属渠道名称（可选）
 * @param isGroup - 是否为群组（可选）
 */
export function storeChatMetadata(
  chatJid: string,
  timestamp: string,
  name?: string,
  channel?: string,
  isGroup?: boolean,
): void {
  timestamp = normalizeChatTimestamp(timestamp);
  const ch = channel ?? null;
  const group = isGroup === undefined ? null : isGroup ? 1 : 0;

  if (name) {
    // 有名称时，更新并保留较新时间戳
    db.prepare(
      `
      INSERT INTO chats (jid, name, last_message_time, channel, is_group) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(jid) DO UPDATE SET
        name = excluded.name,
        last_message_time = MAX(last_message_time, excluded.last_message_time),
        channel = COALESCE(excluded.channel, channel),
        is_group = COALESCE(excluded.is_group, is_group)
    `,
    ).run(chatJid, name, timestamp, ch, group);
  } else {
    // 无名称时，仅更新时间戳
    db.prepare(
      `
      INSERT INTO chats (jid, name, last_message_time, channel, is_group) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(jid) DO UPDATE SET
        last_message_time = MAX(last_message_time, excluded.last_message_time),
        channel = COALESCE(excluded.channel, channel),
        is_group = COALESCE(excluded.is_group, is_group)
    `,
    ).run(chatJid, null, timestamp, ch, group);
  }
}

/**
 * 更新聊天名称
 *
 * 用于群组元数据同步时更新名称。
 * 已存在的聊天只更新名称；新聊天使用当前时间戳作为初始值。
 *
 * @param chatJid - 聊天 JID
 * @param name - 新的聊天名称
 */
export function updateChatName(chatJid: string, name: string): void {
  db.prepare(
    `
    INSERT INTO chats (jid, name, last_message_time) VALUES (?, ?, ?)
    ON CONFLICT(jid) DO UPDATE SET name = excluded.name
  `,
  ).run(chatJid, name, new Date().toISOString());
}

/**
 * 聊天信息接口
 */
export interface ChatInfo {
  jid: string;
  name: string;
  last_message_time: string;
  channel: string;
  is_group: number;
}

/**
 * 获取所有已知聊天
 *
 * 按最后活动时间倒序排列，用于：
 * - 群组发现
 * - 代理可用群组列表
 *
 * @returns 所有聊天信息数组
 */
export function getAllChats(): ChatInfo[] {
  return db
    .prepare(
      `
    SELECT jid, name, last_message_time, channel, is_group
    FROM chats
    ORDER BY last_message_time DESC
  `,
    )
    .all() as ChatInfo[];
}

/**
 * 获取上次群组元数据同步时间戳
 *
 * @returns ISO 格式的时间戳，如果从未同步则返回 null
 */
export function getLastGroupSync(): string | null {
  // 使用特殊聊天条目存储同步时间
  const row = db
    .prepare(`SELECT last_message_time FROM chats WHERE jid = '__group_sync__'`)
    .get() as { last_message_time: string } | undefined;
  return row?.last_message_time || null;
}

/**
 * 记录群组元数据同步时间
 */
export function setLastGroupSync(): void {
  const now = new Date().toISOString();
  db.prepare(
    `INSERT OR REPLACE INTO chats (jid, name, last_message_time) VALUES ('__group_sync__', '__group_sync__', ?)`,
  ).run(now);
}

// ============================================================
// 消息存储
// ============================================================

/**
 * 存储消息
 *
 * 仅对已注册群组调用此函数，存储消息内容。
 *
 * @param msg - 消息对象
 */
/**
 * 按 client_msg_id 查一条消息（幂等键查询，用于去重）
 */
export function getMessageByClientMsgId(clientMsgId: string): any | null {
  try {
    const row = db
      .prepare(`SELECT * FROM messages WHERE client_msg_id = ? ORDER BY CAST(seq AS INTEGER) DESC, rowid DESC LIMIT 1`)
      .get(clientMsgId);
    return row ?? null;
  } catch (_e) {
    return null;
  }
}

/**
 * 查询某个会话最新一条消息的处理状态
 * @param chatJid - 会话（agent）标识
 * @returns 最新一条消息的状态行；没有任何消息时返回 null
 */
export function getLatestMessageStatus(chatJid: string): {
  id: string;
  client_msg_id: string | null;
  agent_status: string | null;
  failure_code: string | null;
  failure_text: string | null;
  retry_count: number | null;
  timestamp: string | null;
  seq: number | null;
} | null {
  try {
    const row = db
      .prepare(
        `SELECT id, client_msg_id, agent_status, failure_code, failure_text, retry_count, timestamp, seq
           FROM messages WHERE chat_jid = ? ORDER BY CAST(seq AS INTEGER) DESC, rowid DESC LIMIT 1`,
      )
      .get(chatJid) as
      | {
          id: string;
          client_msg_id: string | null;
          agent_status: string | null;
          failure_code: string | null;
          failure_text: string | null;
          retry_count: number | null;
          timestamp: string | null;
          seq: number | null;
        }
      | undefined;
    if (!row) return null;
    // seq 列在“迁移过的旧库”里是 TEXT 亲和性，运行时会返回字符串；这里统一成数字
    return {
      ...row,
      seq: row.seq == null ? null : Number(row.seq),
      retry_count: row.retry_count == null ? null : Number(row.retry_count),
    };
  } catch (e) {
    console.warn('[DB] failed to query the latest message status:', e);
    return null;
  }
}

/**
 * 更新某条消息的 Agent 处理状态（走独立函数，避免被"去重跳过"影响）
 *
 * @param clientMsgId - 幂等键
 * @param patch - 要更新的字段（agent_status / failure_code / failure_text / retry_count / batch_id）
 */
export function updateMessageStatus(
  clientMsgId: string,
  patch: {
    agent_status?: string;
    failure_code?: string | null;
    failure_text?: string | null;
    retry_count?: number;
    batch_id?: string | null;
  },
): void {
  try {
    const fields: string[] = [];
    const values: any[] = [];
    for (const [k, v] of Object.entries(patch)) {
      fields.push(`${k} = ?`);
      values.push(v ?? null);
    }
    if (fields.length === 0) return;
    values.push(clientMsgId);
    db.prepare(`UPDATE messages SET ${fields.join(', ')} WHERE client_msg_id = ?`).run(...values);
  } catch (e) {
    console.warn('[DB] failed to update message status:', e);
  }
}

/**
 * 把某个会话在 sinceTimestamp 之后、仍未回复的消息标记为失败
 *
 * 用于 Agent 处理失败时：**不再回滚游标**（避免同一批消息被无限重复处理），
 * 而是把这批消息如实标记为 failed，让前端能显示失败原因、由用户决定是否重试。
 */
/**
 * 把这批消息标记为"正在处理"（交给 Agent 之后）
 */
export function markMessagesProcessingSince(chatJid: string, sinceTimestamp: string): number {
  try {
    const r = db
      .prepare(
        `UPDATE messages SET agent_status = 'processing'
          WHERE chat_jid = ? AND timestamp > ?
            AND IFNULL(agent_status, 'pending') NOT IN ('answered', 'absorbed', 'cancelled', 'failed')`,
      )
      .run(chatJid, sinceTimestamp);
    return r.changes ?? 0;
  } catch (e) {
    console.warn('[DB] error while marking message as processing:', e);
    return 0;
  }
}

/**
 * 这一批处理成功：
 *  - 批次里【最后一条】= answered（回复锚定它）
 *  - 同批其余 = absorbed（内容已随该回复一起被处理，不需要单独回复、也不该再喂）
 */
/**
 * 把这一批消息标记为"正在处理"，并打上 batch_id
 *
 * 用 batch_id 精确定位"这一批"，避免用时间范围推断时误伤运行期间新到的消息。
 */
export function markBatchProcessing(chatJid: string, sinceTimestamp: string, batchId: string): number {
  try {
    const r = db
      .prepare(
        `UPDATE messages SET agent_status = 'processing', batch_id = ?
          WHERE chat_jid = ? AND timestamp > ?
            AND IFNULL(agent_status, 'pending') NOT IN ('answered', 'absorbed', 'cancelled', 'failed')`,
      )
      .run(batchId, chatJid, sinceTimestamp);
    return r.changes ?? 0;
  } catch (e) {
    console.warn('[DB] error while marking batch as processing:', e);
    return 0;
  }
}

/**
 * 这一批正在重试（按 batch_id 精确更新）
 *
 * 容器里模型调用失败但还在退避重试时调用：把这一批标成 retrying 并记下
 * 当前重试序号 + 失败原因，前端据此显示"重试中 N/M（原因）"，不再无限转圈。
 *
 * 只跳过"已经有结论"的状态；retrying 可以被后续的 answered / failed 覆盖。
 *
 * @param chatJid - 聊天 JID（批次归属，便于排查）
 * @param batchId - 批次号
 * @param attempt - 当前重试序号（1-based）
 * @param max - 最多尝试次数
 * @param failureCode - 可选：容器给出的失败码（如 NETWORK_ERROR），刷新页面后状态接口据此带出原因
 * @returns 受影响的行数
 */
/**
 * 该 chat 现在还有没有挂在 'retrying' 的消息
 *
 * 只在【容器已经退出】时调用才安全：那时不可能再有人来收尾这批了，
 * 任何 retrying 行都一定是被遗弃的。
 *
 * 为什么不看内存里的 currentBatchId：客户端看到的就是库（状态接口读库），
 * 而且后端重启后内存是空的 —— 只有查库才知道真相。
 */
export function hasRetryingMessages(chatJid: string): boolean {
  try {
    const row = db
      .prepare(`SELECT COUNT(*) AS n FROM messages WHERE chat_jid = ? AND agent_status = 'retrying'`)
      .get(chatJid) as { n: number } | undefined;
    return !!row && row.n > 0;
  } catch (e) {
    console.warn('[DB] hasRetryingMessages failed:', e);
    return false; // 查不动就当没有，绝不误伤
  }
}

/**
 * 把该 chat 所有还挂在 'retrying' 的消息判为失败（被遗弃的重试）
 *
 * 场景：容器在重试途中【半死】（事件循环卡住 → 心跳停 → 2 分钟后被硬超时杀），
 * 它没机会报任何终态；而后端对"输出后超时"的判定是 success（idle cleanup），
 * 那条路不写数据库 —— 于是这批永远停在 retrying，前端一直显示"重试中"。
 */
export function markRetryingMessagesFailed(chatJid: string, failureCode: string, failureText: string): number {
  try {
    const r = db
      .prepare(
        `UPDATE messages SET agent_status = 'failed', failure_code = ?, failure_text = ?
          WHERE chat_jid = ? AND agent_status = 'retrying'`,
      )
      .run(failureCode, failureText, chatJid);
    return r.changes ?? 0;
  } catch (e) {
    console.warn('[DB] markRetryingMessagesFailed failed:', e);
    return 0;
  }
}

/**
 * 把一批消息从 'retrying' 改回 'processing'（容器重试成功、恢复正常时调用）
 *
 * 为什么按 batch_id 而不是时间范围：只有"正在重试的那一批"该被改回来，
 * 用 batch_id 精确定位，绝不会碰到别的批次或运行期间新到的消息。
 * 条件里写死 agent_status = 'retrying'，所以它是幂等的、也不会误伤别的状态。
 */
export function markBatchResumed(batchId: string): number {
  try {
    const r = db
      .prepare(
        `UPDATE messages SET agent_status = 'processing', failure_code = NULL, retry_count = 0
          WHERE batch_id = ? AND agent_status = 'retrying'`,
      )
      .run(batchId);
    return r.changes ?? 0;
  } catch (e) {
    console.warn('[DB] error while marking batch as resumed:', e);
    return 0;
  }
}

export function markBatchRetrying(
  chatJid: string,
  batchId: string,
  attempt: number,
  max: number,
  failureCode?: string,
): number {
  try {
    // 有失败码才写入；没传时保持原值，不把已有的 failure_code 覆盖成 NULL。
    // failure_text 不在这里动：它只在最终失败时才有意义。
    const code = typeof failureCode === 'string' && failureCode.length > 0 ? failureCode : null;
    const r = db
      .prepare(
        `UPDATE messages SET agent_status = 'retrying', retry_count = ?, failure_code = COALESCE(?, failure_code)
          WHERE batch_id = ? AND IFNULL(agent_status, 'pending') NOT IN ('answered', 'absorbed', 'cancelled', 'failed')`,
      )
      .run(attempt, code, batchId);
    return r.changes ?? 0;
  } catch (e) {
    console.warn('[DB] error while marking batch as retrying:', e);
    return 0;
  }
}

/**
 * 这一批处理成功（按 batch_id 精确更新）：
 *  - 批次里【最后一条】= answered（回复锚定它）
 *  - 同批其余 = absorbed（内容已随该回复处理，无需单独回复，也不该再喂）
 */
export function markBatchAnswered(batchId: string): { answered: number; absorbed: number } {
  let answered = 0;
  let absorbed = 0;
  try {
    const last = db
      .prepare(`SELECT id, chat_jid FROM messages WHERE batch_id = ? ORDER BY timestamp DESC, CAST(seq AS INTEGER) DESC, rowid DESC LIMIT 1`)
      .get(batchId) as { id?: string; chat_jid?: string } | undefined;
    if (last?.id && last.chat_jid) {
      const r1 = db
        .prepare(`UPDATE messages SET agent_status = 'answered', failure_code = NULL, failure_text = NULL
                  WHERE chat_jid = ? AND id = ?`)
        .run(last.chat_jid, last.id);
      answered = r1.changes ?? 0;
    }
    // "回复优先"：即使这批已经被用户取消（cancelled），只要容器最终真的产出了回复，
    // 仍然按 answered / absorbed 覆盖 —— 取消只是尽力而为，回复为准。
    const r2 = db
      .prepare(`UPDATE messages SET agent_status = 'absorbed' WHERE batch_id = ? AND agent_status IN ('processing', 'cancelled')`)
      .run(batchId);
    absorbed = r2.changes ?? 0;
  } catch (e) {
    console.warn('[DB] error while marking batch as completed:', e);
  }
  return { answered, absorbed };
}

/**
 * 这一批处理失败（按 batch_id 精确更新）
 */
export function markBatchFailed(batchId: string, failureCode: string, failureText: string): number {
  try {
    const r = db
      .prepare(
        `UPDATE messages SET agent_status = 'failed', failure_code = ?, failure_text = ?,
                             retry_count = IFNULL(retry_count, 0) + 1
          WHERE batch_id = ? AND IFNULL(agent_status, 'pending') NOT IN ('answered', 'absorbed', 'cancelled')`,
      )
      .run(failureCode, failureText, batchId);
    return r.changes ?? 0;
  } catch (e) {
    console.warn('[DB] error while marking batch as failed:', e);
    return 0;
  }
}

/**
 * 用户主动取消（停止）这一批（按 batch_id 精确更新）
 *
 * 只跳过"已经有结论且不该被覆盖"的状态：answered / absorbed / cancelled。
 * pending / processing / failed 都会被改成 cancelled —— 用户明确放弃了这一批。
 */
export function markBatchCancelled(batchId: string): number {
  try {
    const r = db
      .prepare(
        `UPDATE messages SET agent_status = 'cancelled'
          WHERE batch_id = ?
            AND IFNULL(agent_status, 'pending') NOT IN ('answered', 'absorbed', 'cancelled')`,
      )
      .run(batchId);
    return r.changes ?? 0;
  } catch (e) {
    console.warn('[DB] error while marking batch as canceled:', e);
    return 0;
  }
}

/**
 * 把某个会话里「还没派发给 Agent」的消息直接标记为已取消
 *
 * 用在：用户在消息派发【之前】点了停止 —— 这时 currentBatchId 还没有值，
 * 光给容器写 stop 文件没用（容器还不知道有这批消息），必须把这批消息作废，
 * 否则 message loop 稍后照常把它们喂给 Agent（实测就是这个现象：
 * 手机点了停止、界面显示"已停止"，agent 过几秒照样回复）。
 *
 * 只动 pending（含历史 NULL）的行，不动 processing/answered/absorbed/cancelled。
 *
 * @param chatJid - 聊天 JID
 * @returns 受影响的行数
 */
export function markPendingMessagesCancelled(chatJid: string): number {
  try {
    const r = db
      .prepare(
        `UPDATE messages SET agent_status = 'cancelled'
          WHERE chat_jid = ? AND IFNULL(agent_status, 'pending') = 'pending'`,
      )
      .run(chatJid);
    return r.changes ?? 0;
  } catch (e) {
    console.warn('[DB] failed to cancel a pending dispatch message:', e);
    return 0;
  }
}

export function markMessagesAnsweredSince(chatJid: string, sinceTimestamp: string): { answered: number; absorbed: number } {
  let answered = 0;
  let absorbed = 0;
  try {
    // 先找出这批里最后一条（回复锚定它）
    const last = db
      .prepare(`SELECT id FROM messages WHERE chat_jid = ? AND timestamp > ?
                AND IFNULL(agent_status, 'pending') NOT IN ('cancelled')
                ORDER BY timestamp DESC, CAST(seq AS INTEGER) DESC, rowid DESC LIMIT 1`)
      .get(chatJid, sinceTimestamp) as { id?: string } | undefined;
    if (last?.id) {
      const r1 = db
        .prepare(`UPDATE messages SET agent_status = 'answered', failure_code = NULL, failure_text = NULL
                  WHERE chat_jid = ? AND id = ?`)
        .run(chatJid, last.id);
      answered = r1.changes ?? 0;
    }
    // 其余标 absorbed
    const r2 = db
      .prepare(`UPDATE messages SET agent_status = 'absorbed'
                WHERE chat_jid = ? AND timestamp > ?
                  AND IFNULL(agent_status, 'pending') = 'processing'`)
      .run(chatJid, sinceTimestamp);
    absorbed = r2.changes ?? 0;
  } catch (e) {
    console.warn('[DB] error while marking message as completed:', e);
  }
  return { answered, absorbed };
}

export function markMessagesFailedSince(
  chatJid: string,
  sinceTimestamp: string,
  failureCode: string,
  failureText: string,
): number {
  try {
    const r = db
      .prepare(
        `UPDATE messages
            SET agent_status = 'failed',
                failure_code = ?,
                failure_text = ?,
                retry_count = IFNULL(retry_count, 0) + 1
          WHERE chat_jid = ? AND timestamp > ?
            AND IFNULL(agent_status, 'pending') NOT IN ('answered', 'absorbed', 'cancelled')`,
      )
      .run(failureCode, failureText, chatJid, sinceTimestamp);
    return r.changes ?? 0;
  } catch (e) {
    console.warn('[DB] error while marking message as failed:', e);
    return 0;
  }
}

export function storeMessage(msg: NewMessage): void {
  // 幂等：同一个 client_msg_id 只入库一次（重发到达时直接跳过，不覆盖原行）
  const cid = (msg as any).client_msg_id;
  if (cid) {
    const existing = getMessageByClientMsgId(cid);
    if (existing) return;
  }
  db.prepare(
    `INSERT OR REPLACE INTO messages (id, chat_jid, sender, sender_name, content, type, timestamp, is_from_me, is_bot_message, user_timezone, user_location, user_device, seq, client_msg_id, agent_status, failure_code, failure_text, retry_count, batch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT IFNULL(MAX(CAST(m2.seq AS INTEGER)), 0) + 1 FROM messages m2), ?, ?, ?, ?, ?, ?)`
  ).run(
      msg.id,
      msg.chat_jid,
      msg.sender,
      msg.sender_name,
      msg.content,
      msg.type || 'message',
      msg.timestamp,
      msg.is_from_me ? 1 : 0,
      msg.is_bot_message ? 1 : 0,
      (msg as any).user_timezone ?? null,
      (msg as any).user_location ?? null,
      (msg as any).user_device ?? null,
      (msg as any).client_msg_id ?? null,
      (msg as any).agent_status ?? 'pending',
      (msg as any).failure_code ?? null,
      (msg as any).failure_text ?? null,
      (msg as any).retry_count ?? 0,
      (msg as any).batch_id ?? null,
  );
}

/**
 * 直接存储消息
 *
 * 允许直接传入消息字段，无需构造 NewMessage 对象。
 *
 * @param msg - 消息字段对象
 */
export function storeMessageDirect(msg: {
  id: string;
  chat_jid: string;
  sender: string;
  sender_name: string;
  content: string;
  type?: string | 'message';
  timestamp: string;
  is_from_me: boolean;
  is_bot_message?: boolean;
}): void {
  db.prepare(
    `INSERT OR REPLACE INTO messages (id, chat_jid, sender, sender_name, content, type, timestamp, is_from_me, is_bot_message, user_timezone, user_location, user_device, seq, client_msg_id, agent_status, failure_code, failure_text, retry_count, batch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, (SELECT IFNULL(MAX(CAST(m2.seq AS INTEGER)), 0) + 1 FROM messages m2), ?, ?, ?, ?, ?, ?)`,
  ).run(
    msg.id,
    msg.chat_jid,
    msg.sender,
    msg.sender_name,
    msg.content,
    msg.type || 'message',
    msg.timestamp,
    msg.is_from_me ? 1 : 0,
    msg.is_bot_message ? 1 : 0,
    // ★ 下面这些是这条 SQL 剩下的占位符 ★
    //   之前它们没传 → better-sqlite3 直接抛 "Too few parameter values were provided"
    //   （所以这个函数一直没被调用过、也从来没跑通）。现在补齐，跟 storeMessage 同样的默认值。
    null,                        // user_timezone
    null,                        // user_location
    null,                        // user_device
    null,                        // client_msg_id（要幂等去重用 storeMessage，它才查重）
    'pending',                   // agent_status
    null,                        // failure_code
    null,                        // failure_text
    0,                           // retry_count
    null,                        // batch_id
  );
}

/**
 * 获取新消息
 *
 * 获取指定群组在给定时间戳之后的所有新消息。
 * 自动过滤：
 * - 机器人发送的消息
 * - 使用助手前缀的内容（兼容性过滤）
 *
 * @param jids - 要查询的群组 JID 列表
 * @param lastTimestamp - 上次处理的时间戳
 * @param botPrefix - 机器人前缀（用于过滤）
 * @param limit - 最大返回消息数（默认 200）
 * @returns 新消息数组和新时间戳
 */
export function getNewMessages(
  jids: string[],
  lastTimestamp: string,
  botPrefix: string,
  limit: number = 200,
): { messages: NewMessage[]; newTimestamp: string } {
  if (jids.length === 0) return { messages: [], newTimestamp: lastTimestamp };

  const placeholders = jids.map(() => '?').join(',');

  // 使用子查询获取最近的 N 条，外层查询重新按时间排序
  const sql = `
    SELECT * FROM (
      SELECT id, chat_jid, sender, sender_name, content, type, timestamp, is_from_me,
             user_timezone, user_location, user_device,
             seq, client_msg_id, agent_status, failure_code, failure_text, retry_count, batch_id
      FROM messages
      WHERE timestamp > ? AND chat_jid IN (${placeholders})
        AND is_bot_message = 0 AND content NOT LIKE ?
        AND content != '' AND content IS NOT NULL
      ORDER BY timestamp DESC
      LIMIT ?
    ) ORDER BY timestamp
  `;

  const rows = db
    .prepare(sql)
    .all(lastTimestamp, ...jids, `${botPrefix}:%`, limit) as NewMessage[];

  // 计算新的时间戳边界
  let newTimestamp = lastTimestamp;
  for (const row of rows) {
    if (row.timestamp > newTimestamp) newTimestamp = row.timestamp;
  }

  return { messages: rows, newTimestamp };
}

/**
 * 获取自指定时间戳以来的消息
 *
 * 用于获取群组的待处理消息（自上次代理处理后）。
 *
 * @param chatJid - 群组 JID
 * @param sinceTimestamp - 起始时间戳
 * @param botPrefix - 机器人前缀
 * @param limit - 最大返回数
 * @returns 消息数组
 */
export function getMessagesSince(
  chatJid: string,
  sinceTimestamp: string,
  botPrefix: string,
  limit: number = 200,
): NewMessage[] {
  const sql = `
    SELECT * FROM (
      SELECT id, chat_jid, sender, sender_name, content, type, timestamp, is_from_me,
             user_timezone, user_location, user_device,
             seq, client_msg_id, agent_status, failure_code, failure_text, retry_count, batch_id
      FROM messages
      WHERE chat_jid = ? AND timestamp > ?
        AND is_bot_message = 0 AND content NOT LIKE ?
        AND content != '' AND content IS NOT NULL
        -- 用户点停止时还没派发出去的消息已标成 cancelled：绝不再喂给 Agent
        AND IFNULL(agent_status, 'pending') != 'cancelled'
      ORDER BY timestamp DESC
      LIMIT ?
    ) ORDER BY timestamp
  `;
  return db
    .prepare(sql)
    .all(chatJid, sinceTimestamp, `${botPrefix}:%`, limit) as NewMessage[];
}

// ============================================================
// 定时任务管理
// ============================================================

/**
 * 创建定时任务
 *
 * @param task - 任务数据（不含 last_run 和 last_result）
 */
export function createTask(
  task: Omit<ScheduledTask, 'last_run' | 'last_result'>,
): void {
  db.prepare(
    `
    INSERT INTO scheduled_tasks (id, group_folder, chat_jid, prompt, schedule_type, schedule_value, context_mode, next_run, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
  ).run(
    task.id,
    task.group_folder,
    task.chat_jid,
    task.prompt,
    task.schedule_type,
    task.schedule_value,
    task.context_mode || 'isolated',
    task.next_run,
    task.status,
    task.created_at,
  );
}

/**
 * 根据 ID 获取任务
 *
 * @param id - 任务 ID
 * @returns 任务对象，如果不存在则返回 undefined
 */
export function getTaskById(id: string): ScheduledTask | undefined {
  return db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(id) as
    | ScheduledTask
    | undefined;
}

/**
 * 获取指定群组的所有任务
 *
 * @param groupFolder - 群组文件夹名称
 * @returns 任务数组（按创建时间倒序）
 */
export function getTasksForGroup(groupFolder: string): ScheduledTask[] {
  return db
    .prepare(
      'SELECT * FROM scheduled_tasks WHERE group_folder = ? ORDER BY created_at DESC',
    )
    .all(groupFolder) as ScheduledTask[];
}

/**
 * 获取所有任务
 *
 * @returns 所有任务数组
 */
export function getAllTasks(): ScheduledTask[] {
  return db
    .prepare('SELECT * FROM scheduled_tasks ORDER BY created_at DESC')
    .all() as ScheduledTask[];
}

/**
 * 更新任务
 *
 * 支持更新的字段：prompt、schedule_type、schedule_value、next_run、status
 *
 * @param id - 任务 ID
 * @param updates - 要更新的字段
 */
export function updateTask(
  id: string,
  updates: Partial<
    Pick<
      ScheduledTask,
      'prompt' | 'schedule_type' | 'schedule_value' | 'next_run' | 'status'
    >
  >,
): void {
  const fields: string[] = [];
  const values: unknown[] = [];

  // 动态构建 UPDATE 语句
  if (updates.prompt !== undefined) {
    fields.push('prompt = ?');
    values.push(updates.prompt);
  }
  if (updates.schedule_type !== undefined) {
    fields.push('schedule_type = ?');
    values.push(updates.schedule_type);
  }
  if (updates.schedule_value !== undefined) {
    fields.push('schedule_value = ?');
    values.push(updates.schedule_value);
  }
  if (updates.next_run !== undefined) {
    fields.push('next_run = ?');
    values.push(updates.next_run);
  }
  if (updates.status !== undefined) {
    fields.push('status = ?');
    values.push(updates.status);
  }

  if (fields.length === 0) return;

  values.push(id);
  db.prepare(
    `UPDATE scheduled_tasks SET ${fields.join(', ')} WHERE id = ?`,
  ).run(...values);
}

/**
 * 删除任务
 *
 * 执行的操作：
 * 1. 删除子记录（任务执行日志）
 * 2. 删除任务本身
 *
 * @param id - 任务 ID
 */
export function deleteTask(id: string): void {
  // 先删除子记录（外键约束）
  db.prepare('DELETE FROM task_run_logs WHERE task_id = ?').run(id);
  db.prepare('DELETE FROM scheduled_tasks WHERE id = ?').run(id);
}

/**
 * 获取到期的定时任务
 *
 * 查找状态为 'active' 且下次运行时间已到的任务。
 *
 * @returns 到期任务数组（按下次运行时间排序）
 */
export function getDueTasks(): ScheduledTask[] {
  const now = new Date().toISOString();
  return db
    .prepare(
      `
    SELECT * FROM scheduled_tasks
    WHERE status = 'active' AND next_run IS NOT NULL AND next_run <= ?
    ORDER BY next_run
  `,
    )
    .all(now) as ScheduledTask[];
}

/**
 * 更新任务执行结果
 *
 * 在任务运行完成后调用，更新：
 * - 下次运行时间
 * - 上次运行时间
 * - 执行结果摘要
 * - 状态（如果是单次任务则标记为已完成）
 *
 * @param id - 任务 ID
 * @param nextRun - 下次运行时间（null 表示不再运行）
 * @param lastResult - 执行结果摘要
 */
export function updateTaskAfterRun(
  id: string,
  nextRun: string | null,
  lastResult: string,
): void {
  const now = new Date().toISOString();
  db.prepare(
    `
    UPDATE scheduled_tasks
    SET next_run = ?, last_run = ?, last_result = ?, status = CASE WHEN ? IS NULL THEN 'completed' ELSE status END
    WHERE id = ?
  `,
  ).run(nextRun, now, lastResult, nextRun, id);
}

/**
 * 记录任务执行日志
 *
 * @param log - 任务执行日志
 */
export function logTaskRun(log: TaskRunLog): void {
  db.prepare(
    `
    INSERT INTO task_run_logs (task_id, run_at, duration_ms, status, result, error)
    VALUES (?, ?, ?, ?, ?, ?)
  `,
  ).run(
    log.task_id,
    log.run_at,
    log.duration_ms,
    log.status,
    log.result,
    log.error,
  );
}

// ============================================================
// 路由状态管理
// ============================================================

/**
 * 获取路由状态值
 *
 * @param key - 状态键名
 * @returns 状态值，如果不存在则返回 undefined
 */
export function getRouterState(key: string): string | undefined {
  const row = db
    .prepare('SELECT value FROM router_state WHERE key = ?')
    .get(key) as { value: string } | undefined;
  return row?.value;
}

/**
 * 设置路由状态值
 *
 * @param key - 状态键名
 * @param value - 状态值
 */
export function setRouterState(key: string, value: string): void {
  db.prepare(
    'INSERT OR REPLACE INTO router_state (key, value) VALUES (?, ?)',
  ).run(key, value);
}

// ============================================================
// 会话管理
// ============================================================

/**
 * 获取群组的会话 ID
 *
 * @param groupFolder - 群组文件夹名称
 * @returns 会话 ID，如果不存在则返回 undefined
 */
export function getSession(groupFolder: string): string | undefined {
  const row = db
    .prepare('SELECT session_id FROM sessions WHERE group_folder = ?')
    .get(groupFolder) as { session_id: string } | undefined;
  return row?.session_id;
}

/**
 * 设置群组的会话 ID
 *
 * @param groupFolder - 群组文件夹名称
 * @param sessionId - 会话 ID
 */
export function setSession(groupFolder: string, sessionId: string): void {
  db.prepare(
    'INSERT OR REPLACE INTO sessions (group_folder, session_id) VALUES (?, ?)',
  ).run(groupFolder, sessionId);
}

/**
 * 获取所有会话映射
 *
 * @returns 群组文件夹→会话 ID 的映射表
 */
export function getAllSessions(): Record<string, string> {
  const rows = db
    .prepare('SELECT group_folder, session_id FROM sessions')
    .all() as Array<{ group_folder: string; session_id: string }>;
  const result: Record<string, string> = {};
  for (const row of rows) {
    result[row.group_folder] = row.session_id;
  }
  return result;
}

// ============================================================
// 已注册群组管理
// ============================================================

/**
 * 获取单个已注册群组
 *
 * @param jid - 群组 JID
 * @returns 群组配置（包含 jid 字段），如果不存在则返回 undefined
 */
export function getRegisteredGroup(
  jid: string,
): (RegisteredGroup & { jid: string }) | undefined {
  const row = db
    .prepare('SELECT * FROM registered_groups WHERE jid = ?')
    .get(jid) as
    | {
        jid: string;
        name: string;
        folder: string;
        trigger_pattern: string;
        added_at: string;
        container_config: string | null;
        requires_trigger: number | null;
        is_main: number | null;
        skin: string | null;
      }
    | undefined;

  if (!row) return undefined;

  // 验证文件夹名称安全性
  if (!isValidGroupFolder(row.folder)) {
    logger.warn(
      { jid: row.jid, folder: row.folder },
      'Skipping registered group with invalid folder',
    );
    return undefined;
  }

  // 转换为 RegisteredGroup 类型
  return {
    jid: row.jid,
    name: row.name,
    folder: row.folder,
    trigger: row.trigger_pattern,
    added_at: row.added_at,
    containerConfig: row.container_config
      ? JSON.parse(row.container_config)
      : undefined,
    requiresTrigger:
      row.requires_trigger === null ? undefined : row.requires_trigger === 1,
    isMain: row.is_main === 1 ? true : undefined,
    // ★ 头像：{"theme":"default","id":"man"} 的 JSON（没设置就是 undefined）★
    skin: row.skin ?? undefined,
  };
}

/**
 * 设置（创建或更新）已注册群组
 *
 * @param jid - 群组 JID
 * @param group - 群组配置
 * @throws 如果文件夹名称不合法
 */
export function setRegisteredGroup(jid: string, group: RegisteredGroup): void {
  if (!isValidGroupFolder(group.folder)) {
    throw new Error(`Invalid group folder "${group.folder}" for JID ${jid}`);
  }
  // ★ 用 UPSERT 而不是 INSERT OR REPLACE ★
  //   REPLACE 是"删掉整行再插"：没写在列名里的字段（skin）会被清成 NULL ✗
  //   —— 而 registerGroup 有两个调用点（向导注册、IPC），后者不传 skin，
  //   一 REPLACE 就把用户设好的头像抹掉了。
  //   现在：列出来的字段全部按新值更新，skin 走 COALESCE（不传就保留原值）✓
  db.prepare(
    `INSERT INTO registered_groups (jid, name, folder, trigger_pattern, added_at, container_config, requires_trigger, is_main, skin)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(jid) DO UPDATE SET
       name = excluded.name,
       folder = excluded.folder,
       trigger_pattern = excluded.trigger_pattern,
       added_at = excluded.added_at,
       container_config = excluded.container_config,
       requires_trigger = excluded.requires_trigger,
       is_main = excluded.is_main,
       skin = COALESCE(excluded.skin, registered_groups.skin)`,
  ).run(
    jid,
    group.name,
    group.folder,
    group.trigger,
    group.added_at,
    group.containerConfig ? JSON.stringify(group.containerConfig) : null,
    group.requiresTrigger === undefined ? 1 : group.requiresTrigger ? 1 : 0,
    group.isMain ? 1 : 0,
    group.skin ?? null,
  );
}

/**
 * 获取所有已注册群组
 *
 * @returns 群组 JID → 群组配置的映射表
 */
export function getAllRegisteredGroups(): Record<string, RegisteredGroup> {
  const rows = db.prepare('SELECT * FROM registered_groups').all() as Array<{
    jid: string;
    name: string;
    folder: string;
    trigger_pattern: string;
    added_at: string;
    container_config: string | null;
    requires_trigger: number | null;
    is_main: number | null;
    skin: string | null;
  }>;

  const result: Record<string, RegisteredGroup> = {};
  for (const row of rows) {
    // 跳过无效文件夹名称
    if (!isValidGroupFolder(row.folder)) {
      logger.warn(
        { jid: row.jid, folder: row.folder },
        'Skipping registered group with invalid folder',
      );
      continue;
    }
    result[row.jid] = {
      name: row.name,
      folder: row.folder,
      trigger: row.trigger_pattern,
      added_at: row.added_at,
      containerConfig: row.container_config
        ? JSON.parse(row.container_config)
        : undefined,
      requiresTrigger:
        row.requires_trigger === null ? undefined : row.requires_trigger === 1,
      isMain: row.is_main === 1 ? true : undefined,
      // ★ 头像：读的时候也要带出来，否则"写进库"等于白写 ★
      skin: row.skin ?? undefined,
    };
  }
  return result;
}

// ============================================================
// JSON 数据迁移
// ============================================================

/**
 * 从 JSON 文件迁移旧数据到 SQLite
 *
 * 迁移的文件：
 * - router_state.json → router_state 表
 * - sessions.json → sessions 表
 * - registered_groups.json → registered_groups 表
 *
 * 迁移后，原始文件会被重命名为 *.migrated
 */
function migrateJsonState(): void {
  /**
   * 迁移单个文件
   *
   * @param filename - 文件名（不含路径）
   * @returns 解析后的数据，失败时返回 null
   */
  const migrateFile = (filename: string) => {
    const filePath = path.join(DATA_DIR, filename);
    if (!fs.existsSync(filePath)) return null;
    try {
      const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      // 重命名为 .migrated，防止重复迁移
      fs.renameSync(filePath, `${filePath}.migrated`);
      return data;
    } catch {
      return null;
    }
  };

  // 迁移路由状态
  const routerState = migrateFile('router_state.json') as {
    last_timestamp?: string;
    last_agent_timestamp?: Record<string, string>;
  } | null;
  if (routerState) {
    if (routerState.last_timestamp) {
      setRouterState('last_timestamp', routerState.last_timestamp);
    }
    if (routerState.last_agent_timestamp) {
      setRouterState(
        'last_agent_timestamp',
        JSON.stringify(routerState.last_agent_timestamp),
      );
    }
  }

  // 迁移会话数据
  const sessions = migrateFile('sessions.json') as Record<
    string,
    string
  > | null;
  if (sessions) {
    for (const [folder, sessionId] of Object.entries(sessions)) {
      setSession(folder, sessionId);
    }
  }

  // 迁移已注册群组
  const groups = migrateFile('registered_groups.json') as Record<
    string,
    RegisteredGroup
  > | null;
  if (groups) {
    for (const [jid, group] of Object.entries(groups)) {
      try {
        setRegisteredGroup(jid, group);
      } catch (err) {
        logger.warn(
          { jid, folder: group.folder, err },
          'Skipping migrated registered group with invalid folder',
        );
      }
    }
  }
}

// ============================================================
// 用户问答（ask_user 工具）
// ============================================================
//
// 两层状态刻意解耦：
//   - Agent 状态（粗）：asking ⇄ busy，由"该 chat 有没有 pending 行"派生，
//     不落 messages 表、也没有第二个开关需要同步
//   - 题目状态（细）：pending(k/n) → done(submitted|timeout|cancelled)
//
// 超时写死 30 分钟，不给 Agent 传参
// ============================================================

/** 单批问答的超时时间：30 分钟（写死） */
export const USER_QUESTION_TIMEOUT_MS = 30 * 60 * 1000;

/** user_questions 表的一行 */
export interface UserQuestionRecord {
  call_id: string;
  chat_jid: string;
  /** pending | done */
  status: string;
  /** submitted | timeout | cancelled | null */
  done_reason: string | null;
  /** 本批题目总数 n */
  total: number;
  /** 当前题目序号 k（1-based） */
  current_index: number;
  /** 题目数组（JSON 字符串） */
  questions: string;
  /** 已答累计答案（JSON 字符串） */
  answers: string;
  created_at: number;
  expires_at: number;
}

/** 单个选项 */
export interface UserQuestionOption {
  label: string;
  description?: string;
}

/** 单道题目 */
export interface UserQuestionItem {
  id: string;
  header?: string;
  question: string;
  options?: UserQuestionOption[];
  multi_select?: boolean;
}

/** 单题答案 */
export interface UserQuestionAnswer {
  id: string;
  /** 已勾选的选项（与 custom / skipped 互斥，一条 answer 至多一个非空） */
  selected: string[];
  /** 自由文本（与 selected / skipped 互斥） */
  custom?: string;
  /** 用户【明确跳过】该题（与 selected / custom 互斥） */
  skipped?: boolean;
}

/**
 * 题目记录 → 给前端的视图对象
 *
 * 推送（type:'ask' 的 items[].content）与状态接口（GET /api/agents/session/status
 * 的 ask 字段）共用同一个形状，保证两条路径说的是同一件事。
 */
export interface UserQuestionView {
  callId: string;
  status: string;
  currentIndex: number;
  total: number;
  questions: UserQuestionItem[];
  answers: UserQuestionAnswer[];
  doneReason: string | null;
}

/**
 * 安全解析 JSON 数组（坏数据一律退化成空数组，绝不抛）
 */
function parseJsonArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

/**
 * 题目记录 → 视图对象
 */
export function buildUserQuestionView(rec: UserQuestionRecord): UserQuestionView {
  return {
    callId: rec.call_id,
    status: rec.status,
    currentIndex: Number(rec.current_index) || 1,
    total: Number(rec.total) || 0,
    questions: parseJsonArray<UserQuestionItem>(rec.questions),
    answers: parseJsonArray<UserQuestionAnswer>(rec.answers),
    doneReason: rec.done_reason ?? null,
  };
}

/**
 * 新建一批问答记录
 *
 * 默认 status=pending、current_index=1、answers='[]'，
 * expires_at 默认 = created_at + 30 分钟。
 *
 * @returns true = 新建成功；false = callId 已存在（不覆盖已有记录）
 */
export function createUserQuestion(params: {
  call_id: string;
  chat_jid: string;
  total: number;
  questions: string;
  answers?: string;
  current_index?: number;
  created_at?: number;
  expires_at?: number;
}): boolean {
  const createdAt = params.created_at ?? Date.now();
  const expiresAt = params.expires_at ?? createdAt + USER_QUESTION_TIMEOUT_MS;
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO user_questions
         (call_id, chat_jid, status, done_reason, total, current_index, questions, answers, created_at, expires_at)
       VALUES (?, ?, 'pending', NULL, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      params.call_id,
      params.chat_jid,
      params.total,
      params.current_index ?? 1,
      params.questions,
      params.answers ?? '[]',
      createdAt,
      expiresAt,
    );
  return result.changes > 0;
}

/**
 * 保存作答进度（save：整批覆盖 answers + current_index）
 *
 * **只允许改 pending 的记录**：已结算（done）的批次不接受任何后续改动。
 *
 * @returns 实际改动的行数（0 = 记录不存在或已结算）
 */
export function saveUserQuestionProgress(
  callId: string,
  answers: string,
  currentIndex: number,
): number {
  const result = db
    .prepare(
      `UPDATE user_questions SET answers = ?, current_index = ?
        WHERE call_id = ? AND status = 'pending'`,
    )
    .run(answers, currentIndex, callId);
  return result.changes;
}

/**
 * 结算一批问答（submit / timeout / cancel）
 *
 * 同样**只允许从 pending 迁移**，重复结算不会覆盖第一次的结论。
 *
 * @param callId - 批次 ID
 * @param reason - submitted | timeout | cancelled
 * @param answers - 最终答案（JSON 字符串）；不传则保留库里的已答累计
 * @returns 实际改动的行数（0 = 记录不存在或已结算）
 */
export function setUserQuestionDone(
  callId: string,
  reason: string,
  answers?: string,
): number {
  if (answers === undefined) {
    const result = db
      .prepare(
        `UPDATE user_questions SET status = 'done', done_reason = ?
          WHERE call_id = ? AND status = 'pending'`,
      )
      .run(reason, callId);
    return result.changes;
  }
  const result = db
    .prepare(
      `UPDATE user_questions SET status = 'done', done_reason = ?, answers = ?
        WHERE call_id = ? AND status = 'pending'`,
    )
    .run(reason, answers, callId);
  return result.changes;
}

/**
 * 查某个 chat 当前未结算的题目（有且最多一条）
 *
 * Agent 状态 asking 就是这个查询的派生结果。
 */
export function getPendingUserQuestion(chatJid: string): UserQuestionRecord | null {
  try {
    const row = db
      .prepare(
        `SELECT * FROM user_questions
          WHERE chat_jid = ? AND status = 'pending'
          ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(chatJid) as UserQuestionRecord | undefined;
    return row ?? null;
  } catch (e) {
    console.warn('[DB] failed to query pending user question:', e);
    return null;
  }
}

/**
 * 按 callId 查一条题目记录（含已结算的）
 */
export function getUserQuestion(callId: string): UserQuestionRecord | null {
  try {
    const row = db
      .prepare(`SELECT * FROM user_questions WHERE call_id = ?`)
      .get(callId) as UserQuestionRecord | undefined;
    return row ?? null;
  } catch (e) {
    console.warn('[DB] failed to query user question:', e);
    return null;
  }
}

/**
 * 列出所有已到期但仍未结算的题目（后端定时器兜底用）
 *
 * @param now - 当前毫秒时间戳
 */
export function listExpiredPendingQuestions(now: number): UserQuestionRecord[] {
  try {
    return db
      .prepare(
        `SELECT * FROM user_questions
          WHERE status = 'pending' AND expires_at <= ?
          ORDER BY created_at ASC`,
      )
      .all(now) as UserQuestionRecord[];
  } catch (e) {
    console.warn('[DB] failed to list expired user questions:', e);
    return [];
  }
}

// ============================================================
// 回合卡死清理（看门狗 / 取消 / 启动兜底共用）
//
// 背景：重试循环在容器里，容器一死（OOM/崩溃/被杀）就没人再更新
//       agent_status='retrying'，也没有终态。主程序不能重发用户消息，
//       但必须把这种"没有执行者"的行收尾，否则手机永远停在"正在重试"。
// ============================================================

/** 列出还有 processing / retrying 行的会话（看门狗扫描用） */
export function listStuckChatJids(): string[] {
  try {
    const rows = db
      .prepare(
        `SELECT DISTINCT chat_jid FROM messages
          WHERE IFNULL(agent_status, 'pending') IN ('processing', 'retrying')`,
      )
      .all() as Array<{ chat_jid: string }>;
    return rows.map((r) => r.chat_jid);
  } catch (e) {
    console.warn('[DB] failed to list stuck chat jids:', e);
    return [];
  }
}

/**
 * 把某会话的 processing / retrying 行判为失败
 *
 * 用于看门狗：容器已经不在、状态长时间没有更新 —— 这一轮不可能再有终态。
 *
 * @returns 受影响行数
 */
export function markChatStuckFailed(chatJid: string, code: string, text: string): number {
  try {
    const r = db
      .prepare(
        `UPDATE messages
            SET agent_status = 'failed',
                failure_code = ?,
                failure_text = ?,
                retry_count = 0
          WHERE chat_jid = ?
            AND IFNULL(agent_status, 'pending') IN ('processing', 'retrying')`,
      )
      .run(code, text, chatJid);
    return r.changes ?? 0;
  } catch (e) {
    console.warn('[DB] failed to mark stuck messages failed:', e);
    return 0;
  }
}

/**
 * 把某会话的 processing / retrying 行改成 cancelled
 *
 * 用于用户点取消：此时容器可能已经死了，stop 文件没人读，
 * 主程序直接清库，手机立刻能看到"已停止"。
 *
 * @returns 受影响行数
 */
export function markChatStuckCancelled(chatJid: string): number {
  try {
    const r = db
      .prepare(
        `UPDATE messages
            SET agent_status = 'cancelled',
                failure_code = NULL,
                failure_text = NULL,
                retry_count = 0
          WHERE chat_jid = ?
            AND IFNULL(agent_status, 'pending') IN ('processing', 'retrying')`,
      )
      .run(chatJid);
    return r.changes ?? 0;
  } catch (e) {
    console.warn('[DB] failed to mark stuck messages cancelled:', e);
    return 0;
  }
}
