/**
 * ============================================================
 * send_progress 工具 —— ★中途汇报（纯文字）★
 * ============================================================
 *
 * 职责：
 *   干活途中给用户报进度（纯文字 ✓）。
 *   ★不结束本轮★ —— 发完继续干，最后用 send_final_reply 收尾 ✓
 *   媒体 / 卡片走 send_media ✓
 *
 * 参数（模型传）：
 *   items（必填）：[{ content: "文字内容" }]
 *     · msgType 由工具内部固定为 'report' ✓（中途汇报专用类型 ✓）模型不用传 ✓
 *
 * IPC 写入格式（★与原来的 send_message 一字不差★）：
 *   { type: 'report', id, to, items: [{ content, caption, text }], timestamp, groupFolder }
 *
 * 改动记录：
 *   v1.0 (2026-10-14) 从 send_message 拆出：专管中途汇报（send_message 保留作参考 ✓）
 * ============================================================
 */

import { writeIpcFile } from '../../utils/ipctool.js';
import { config } from '../../utils/config.js';
import crypto from 'crypto';
import type { SendProgressParams } from '../../utils/types.js';

/** IPC 消息目录 */
const MESSAGES_DIR = '/workspace/ipc/messages';

/** 所有支持的消息类型 */

/**
 * send_progress 工具输入参数
 */

/**
 * send_progress 工具执行函数
 * 
 * @param args - { msgType, items }
 * @returns { success: boolean, message: string, messageid: string }
 */
export async function execute(args: SendProgressParams) {
    const msgType = 'report';   // ★中途汇报的类型★（模型不用传 ✓）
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
    name: 'send_progress',
    description: 
        'Send a PROGRESS UPDATE in text to the user while you keep working. This is not the end of the turn — keep going and finish with send_final_reply. Prefer Markdown for any text you write — the app renders it (bold, lists, links, code blocks, tables).',  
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