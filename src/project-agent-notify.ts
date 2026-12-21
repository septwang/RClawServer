/**
 * 接受方 Agent 自动给发起方 Agent 发一条 agent-to-agent 消息。
 * 完全走 send_to_agent 的消息格式与落库/推送路径：
 *   [INTERNAL AGENT MESSAGE from 显示名 (jid)]: 内容
 * sender 是接受方 Agent，chat_jid 是接收的发起方 Agent，is_bot_message=false，
 * 这样发起方会像收到普通 Agent 消息一样被消息循环处理。
 */

import { randomUUID } from 'node:crypto';
import { getDatabase, storeChatMetadata, storeMessage } from './db.js';
import { pushUserMessage } from './channels/internalUtils/pushUserMessage.js';
import { resolveAgentName } from './agent-name.js';
import { logger } from './logger.js';

export function sendProjectAuthorizationAgentMessage(
  fromAgentId: string,
  toAgentId: string,
  content: string,
): void {
  try {
    const db = getDatabase();
    const lastRow = db
      .prepare('SELECT MAX(CAST(timestamp AS INTEGER)) AS ts FROM messages WHERE chat_jid = ?')
      .get(toAgentId) as { ts: number | null } | undefined;
    const timestamp = String(Math.max(Date.now(), Number(lastRow?.ts || 0) + 1));
    const noticeId = `project-auth-${randomUUID()}`;
    const senderName = resolveAgentName(fromAgentId);
    const senderLabel = senderName ? `${senderName} (${fromAgentId})` : fromAgentId;
    const markedItems = [{
      content: `[INTERNAL AGENT MESSAGE from ${senderLabel}]: ${content}`,
      caption: '',
      text: '',
    }];
    // 与 send_to_agent 在 host 的落库路径一致：目标 chat 的 metadata 需存在。
    storeChatMetadata(toAgentId, timestamp, resolveAgentName(toAgentId), 'internal_agent', true);
    storeMessage({
      id: noticeId,
      chat_jid: toAgentId,
      sender: fromAgentId,
      sender_name: senderName,
      content: JSON.stringify(markedItems),
      type: 'message',
      agent_status: 'pending',
      timestamp,
      is_from_me: false,
      is_bot_message: false,
    });
    // 与 send_to_agent 一样：实时推给发起方 Agent 所属账号的聊天前端。
    void pushUserMessage({
      chatJid: toAgentId,
      id: noticeId,
      items: markedItems,
      timestamp: Number(timestamp),
    }).catch(() => { /* pushUserMessage 内部已经 catch + warn */ });
    logger.info({ fromAgentId, toAgentId, noticeId }, 'Project authorization message sent between Agents');
  } catch (err) {
    // 通知发起 Agent 是尽力而为，不能回滚已经生效的授权结果。
    logger.warn({ err, fromAgentId, toAgentId }, 'Failed to send Project authorization message between Agents');
  }
}
