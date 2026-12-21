/**
 * ============================================================
 * send_final_reply 工具 —— ★最终回复（纯文字）★
 * ============================================================
 *
 * 职责：
 *   本轮★最后一条★文字回复；发出去 ⇒ 本轮结束 ✓
 *   （容器侧：只有它发送成功才 break ✓；媒体 / 卡片走 send_media，中途汇报走 send_progress ✓）
 *
 * 参数（模型传）：
 *   items（必填）：[{ content: "文字内容" }]
 *     · msgType 由工具内部固定为 'message' ✓ 模型不用传 ✓
 *
 * IPC 写入格式（★与原来的 send_message 一字不差★）：
 *   { type: 'message', id, to, items: [{ content, caption, text }], timestamp, groupFolder }
 *
 * 改动记录：
 *   v1.0 (2026-10-14) 从 send_message 拆出：专管最终回复（send_message 保留作参考 ✓）
 * ============================================================
 */

import { writeIpcFile } from '../../utils/ipctool.js';
import { config } from '../../utils/config.js';
import crypto from 'crypto';
import type { SendFinalReplyParams } from '../../utils/types.js';


/** IPC 消息目录 */
const MESSAGES_DIR = '/workspace/ipc/messages';

/** 所有支持的消息类型 */
/**
 * send_final_reply 工具输入参数
 */

/**
 * send_final_reply 工具执行函数
 * 
 * @param args - { msgType, items }
 * @returns { success: boolean, message: string, messageid: string }
 */
export async function execute(args: SendFinalReplyParams) {
    const msgType = 'message';   // ★最终回复的类型★
    const items = args.items;

    // 1. 参数校验
    if (!items || !Array.isArray(items) || items.length === 0) {
        return { error: 'items is required and must be a non-empty array' };
    }
    // 2. 获取 Agent 配置
    const chatJid = config.jid;
    const groupFolder = config.groupFolder;
    if (!chatJid) {
        return { error: 'JID not configured' };
    }

    // 3. 生成消息 ID 并写入 IPC
    const data = {
        type: msgType,
        id: crypto.randomUUID(),
        to: chatJid,
        items: items.map(item => ({
            content: item.content.trim(),
            caption: item.caption || '',
            text: item.text || ''
        })),
        timestamp: Date.now(),
        groupFolder,
    };

    writeIpcFile(MESSAGES_DIR, data);

    return {
        success: true,
        message: 'Message sent successfully',
        messageid: data.id
    };
}

/**
 * 工具的元数据（用于 LLM Function Calling）
 */
export const metadata = {
    name: 'send_final_reply',
    description: 
        'Send your FINAL text reply to the user. The turn ends after it is delivered. Prefer Markdown for any text you write — the app renders it (bold, lists, links, code blocks, tables).',  
    parameters: [
        {
            name: 'items',
            type: 'array',
            required: true,
            description: 'Array of message items: [{ content: "your text" }]. Prefer Markdown — the app renders it.\n'+
            'You can send multiple text items in one call (each becomes its own bubble).\n' +
            'Example: { items: [{ content: "First paragraph…" }, { content: "Second paragraph…" }] }',
        }
    ],
    returns: {
        success: 'boolean',
        message: 'string',
        messageid: 'string'
    },
    tags: ['message', 'communication', 'output'],
};