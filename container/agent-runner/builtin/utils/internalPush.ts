/**
 * ============================================================
 * internalPush.ts —— ★容器内部推送（过程 / 思考）★
 * ============================================================
 *
 * 为什么单独一个方法：
 *   · 过程（process）/ 思考（thinking）是【容器自己】推给前端的流，
 *     不是模型发起的工具调用 ⇒ 不该借模型的工具（也不占工具的 schema ✓）
 *   · ★IPC 格式一字不改★：和原来 send_message 写出去的那份完全一样
 *       { type: 'process' | 'thinking', id, to, items: [{ content }], timestamp, groupFolder, turnId }
 *
 * 用法：
 *   await sendProcessAndThinking('process',  '[TOOL] read_file，[PARAM]：{…}');
 *   await sendProcessAndThinking('thinking', '用户的意图是…');
 */
import fs from 'fs-extra';
import crypto from 'crypto';
import path from 'path';
import { config } from './config.js';

/** 与 send_message 里同一个目录 ✓ */
const MESSAGES_DIR = '/workspace/ipc/messages';

export type InternalPushType = 'process' | 'thinking';

/**
 * 推送一条过程 / 思考
 * @param type    'process'（工具调用/返回/失败）或 'thinking'（思考原文）
 * @param content 原样推给前端的那句话（拼格式的事不在这里 ✓）
 * @param turnId  轮次 id（= 那条 user 消息的 id ✓ 客户端据此精确锚定 ✓）
 */
export async function sendProcessAndThinking(
  type: InternalPushType,
  content: string,
  turnId?: string
): Promise<void> {
  const chatJid = config.jid;
  const groupFolder = config.groupFolder;
  if (!chatJid) return;                       // 没配 JID 就静默跳过（不打断回合 ✓）

  const data: Record<string, unknown> = {
    type,
    id: crypto.randomUUID(),
    to: chatJid,
    items: [{ content: String(content ?? '').trim(), caption: '', text: '' }],
    timestamp: Date.now(),
    groupFolder,
  };
  if (turnId) data.turnId = turnId;           // ★有就带上（与原来的行为一致 ✓）★

  await fs.ensureDir(MESSAGES_DIR);
  const file = path.join(MESSAGES_DIR, `${Date.now()}-${crypto.randomUUID()}.json`);
  await fs.writeJson(file, data, { spaces: 2 });
}
