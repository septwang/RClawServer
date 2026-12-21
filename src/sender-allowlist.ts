/**
 * ============================================================
 * 发送者白名单模块
 *
 * 本模块控制哪些发送者可以触发助手响应。
 * 基于配置文件实现精细化的权限控制。
 *
 * 配置位置：~/.config/rclaw/sender-allowlist.json
 * ============================================================
 */

import fs from 'fs';

import { SENDER_ALLOWLIST_PATH } from './config.js';
import { logger } from './logger.js';

/**
 * 单个聊天的白名单条目
 * 定义该聊天的发送者权限
 */
export interface ChatAllowlistEntry {
  /**
   * 允许的发送者
   * - '*': 允许所有发送者
   * - string[]: 只允许列表中的发送者
   */
  allow: '*' | string[];

  /**
   * 匹配模式
   * - 'trigger': 允许的发送者可以触发助手（其他发送者被忽略）
   * - 'drop': 丢弃不允许发送者的消息
   */
  mode: 'trigger' | 'drop';
}

/**
 * 发送者白名单配置
 */
export interface SenderAllowlistConfig {
  /** 默认配置（用于未在 chats 中配置的聊天） */
  default: ChatAllowlistEntry;

  /** 各聊天的特定配置（键为 JID） */
  chats: Record<string, ChatAllowlistEntry>;

  /** 是否记录被拒绝的发送者 */
  logDenied: boolean;
}

// ============================================================
// 默认配置
// ============================================================

/**
 * 默认配置：允许所有发送者，仅在检测到触发词时响应
 */
const DEFAULT_CONFIG: SenderAllowlistConfig = {
  default: { allow: '*', mode: 'trigger' },
  chats: {},
  logDenied: true,
};

/**
 * 验证条目是否有效
 *
 * @param entry - 要验证的条目
 * @returns 是否有效
 */
function isValidEntry(entry: unknown): entry is ChatAllowlistEntry {
  if (!entry || typeof entry !== 'object') return false;
  const e = entry as Record<string, unknown>;
  const validAllow =
    e.allow === '*' ||
    (Array.isArray(e.allow) && e.allow.every((v) => typeof v === 'string'));
  const validMode = e.mode === 'trigger' || e.mode === 'drop';
  return validAllow && validMode;
}

/**
 * 加载发送者白名单配置
 *
 * 从指定的 JSON 文件加载配置。
 * 如果文件不存在或格式错误，返回默认配置。
 *
 * @param pathOverride - 可选的路径覆盖（用于测试）
 * @returns 发送者白名单配置
 */
export function loadSenderAllowlist(
  pathOverride?: string,
): SenderAllowlistConfig {
  const filePath = pathOverride ?? SENDER_ALLOWLIST_PATH;

  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return DEFAULT_CONFIG;
    logger.warn({ err, path: filePath }, 'sender-allowlist: cannot read config');
    return DEFAULT_CONFIG;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    logger.warn({ path: filePath }, 'sender-allowlist: invalid JSON');
    return DEFAULT_CONFIG;
  }

  const obj = parsed as Record<string, unknown>;

  if (!isValidEntry(obj.default)) {
    logger.warn(
      { path: filePath },
      'sender-allowlist: invalid or missing default entry',
    );
    return DEFAULT_CONFIG;
  }

  const chats: Record<string, ChatAllowlistEntry> = {};
  if (obj.chats && typeof obj.chats === 'object') {
    for (const [jid, entry] of Object.entries(
      obj.chats as Record<string, unknown>,
    )) {
      if (isValidEntry(entry)) {
        chats[jid] = entry;
      } else {
        logger.warn(
          { jid, path: filePath },
          'sender-allowlist: skipping invalid chat entry',
        );
      }
    }
  }

  return {
    default: obj.default as ChatAllowlistEntry,
    chats,
    logDenied: obj.logDenied !== false,
  };
}

/**
 * 获取聊天的白名单条目
 * 优先使用聊天的特定配置，否则使用默认配置
 *
 * @param chatJid - 聊天 JID
 * @param cfg - 发送者白名单配置
 * @returns 该聊天的白名单条目
 */
function getEntry(
  chatJid: string,
  cfg: SenderAllowlistConfig,
): ChatAllowlistEntry {
  return cfg.chats[chatJid] ?? cfg.default;
}

/**
 * 检查发送者是否被允许
 *
 * @param chatJid - 聊天 JID
 * @param sender - 发送者标识
 * @param cfg - 发送者白名单配置
 * @returns 是否允许
 *
 * @example
 * // 允许所有人
 * isSenderAllowed('chat1', 'user1', config); // true
 *
 * // 只允许特定用户
 * config.chats['chat1'] = { allow: ['user1', 'user2'], mode: 'trigger' };
 * isSenderAllowed('chat1', 'user1', config); // true
 * isSenderAllowed('chat1', 'user3', config); // false
 */
export function isSenderAllowed(
  chatJid: string,
  sender: string,
  cfg: SenderAllowlistConfig,
): boolean {
  const entry = getEntry(chatJid, cfg);
  if (entry.allow === '*') return true;
  return entry.allow.includes(sender);
}

/**
 * 检查消息是否应该被丢弃
 *
 * 在 'drop' 模式下，不允许的发送者发送的消息会被丢弃。
 *
 * @param chatJid - 聊天 JID
 * @param cfg - 发送者白名单配置
 * @returns 是否应该丢弃消息
 */
export function shouldDropMessage(
  chatJid: string,
  cfg: SenderAllowlistConfig,
): boolean {
  return getEntry(chatJid, cfg).mode === 'drop';
}

/**
 * 检查触发词是否被允许
 *
 * 在 'trigger' 模式下，只有允许的发送者的触发词才会激活助手。
 * 记录被拒绝的发送者（如果启用了日志）。
 *
 * @param chatJid - 聊天 JID
 * @param sender - 发送者标识
 * @param cfg - 发送者白名单配置
 * @returns 是否允许触发
 */
export function isTriggerAllowed(
  chatJid: string,
  sender: string,
  cfg: SenderAllowlistConfig,
): boolean {
  const allowed = isSenderAllowed(chatJid, sender, cfg);
  if (!allowed && cfg.logDenied) {
    logger.debug(
      { chatJid, sender },
      'sender-allowlist: trigger denied for sender',
    );
  }
  return allowed;
}
