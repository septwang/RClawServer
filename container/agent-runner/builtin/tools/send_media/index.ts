/**
 * ============================================================
 * send_media 工具 —— ★媒体与卡片专用★
 * ============================================================
 *
 * 职责：
 *   把文件 / 图片 / 视频 / 语音，或链接 / 位置 / 支付 / 订单卡片写进 IPC，由主程序推给前端。
 *   ★文字回复不走这里★ —— 用 send_progress（中途汇报）/ send_final_reply（最终回复）✓
 *
 * 参数（模型传）：
 *   msgType（必填）：file | image | video | voice | link | location | payment | order
 *   items（必填）：[{ content, caption?, text? }]
 *     · file / image / video / voice：content = media/ 里★完全一致的文件名★
 *         （不存在 ⇒ ★什么都不发★，直接返回 error ⇒ 模型自己改或用 ask_user 问用户 ✓）
 *     · link     ：content = URL，        caption = 标题
 *     · location ：content = 地点名，      caption = "纬度,经度"
 *     · payment  ：content = 支付链接，    caption = "金额|订单号"
 *     · order    ：content = 订单号，      caption = "金额|状态"
 *
 * IPC 写入格式（★与原来的 send_message 一字不差★）：
 *   { type, id, to, items: [{ content, caption, text }], timestamp, groupFolder }
 *
 * 改动记录：
 *   v1.0 (2026-10-14) 从 send_message 拆出：所有非文字类型都走这里（send_message 保留作参考 ✓）
 * ============================================================
 */

import { writeIpcFile } from '../../utils/ipctool.js';
import { config } from '../../utils/config.js';
import crypto from 'crypto';
import type { SendMediaParams , MessageType } from '../../utils/types.js';
import { resolveScopedMediaBase } from '../../utils/projectPath.js';

/** IPC 消息目录 */
const MESSAGES_DIR = '/workspace/ipc/messages';

/** 所有支持的消息类型 */
const VALID_TYPES = ['file', 'image', 'video', 'voice', 'link', 'location', 'payment', 'order'];

/**
 * send_media 工具输入参数
 */

/**
 * send_media 工具执行函数
 * 
 * @param args - { msgType, items }
 * @returns { success: boolean, message: string, messageid: string }
 */
export async function execute(args: SendMediaParams) {
    const { msgType, items } = args;
    const scope = resolveScopedMediaBase(args.project_id);
    if (!scope.ok) {
        return { error: scope.error };
    }

    // 1. 参数校验
    if (!VALID_TYPES.includes(msgType)) {
        return { error: `Invalid msgType: ${msgType}. Must be one of: ${VALID_TYPES.join(', ')}` };
    }
    if (!items || !Array.isArray(items) || items.length === 0) {
        return { error: 'items is required and must be a non-empty array' };
    }
    // 1.5 发送媒体（file / image / video / voice）时，检查文件是否存在
    if (msgType === 'file' || msgType === 'image' || msgType === 'video' || msgType === 'voice') {
        const fs = await import('fs');
        const path = await import('path'); 
        for (const item of items) {
            if (!item.content || item.content.trim() === '') {
                return { error: 'content (filename) is required for file/image/video/voice messages' };
            }
            const filePath = path.join(scope.baseDir, item.content.trim());
            if (!fs.existsSync(filePath)) {
                return { error: `File not found: ${item.content}. Please ensure the file exists in the media directory before sending.` };
            }
        }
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
        ...(scope.projectId ? { project_id: scope.projectId } : {}),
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
    name: 'send_media',
    description: 
        'Send media or a structured card to the user: file (document), image (picture), video, voice (audio), link (URL card), location (place card), payment (payment card), order (order card). Prefer Markdown for caption / text — the app renders it (content is the exact filename, not Markdown).',  
    parameters: [
        {
            name: 'msgType',
            type: 'string',
            required: true,
            description: `Message type: message (text reply), image (picture), file (document), video, voice (audio), link (URL card), location (place card), payment (payment card), order (order card)`
        },
        {
            name: 'items',
            type: 'array',
            required: true,
            description: 'Array of message items, matched to msgType. ' +
                'image/file/video/voice: [{ content: "EXACT filename in media/", caption: "description", text: "accompanying text" }]. ' +
                'link: [{ content: "URL", caption: "link title", text: "accompanying text" }]. ' +
                'location: [{ content: "place name", caption: "latitude,longitude", text: "accompanying text" }]. ' +
                'payment: [{ content: "payment URL", caption: "amount|orderId", text: "accompanying text" }]. ' +
                'order: [{ content: "orderId", caption: "amount|status", text: "accompanying text" }]. ' +
                'Prefer Markdown for caption / text — the app renders it.',
        },
        {
            name: 'project_id',
            type: 'string',
            required: false,
            description: 'Optional Project id. When provided, file/image/video/voice content names are resolved relative to /workspace/project/<project_id>/ instead of private media.'
        }
    ],
    returns: {
        success: 'boolean',
        message: 'string',
        messageid: 'string'
    },
    tags: ['message', 'communication', 'output', 'multimedia', 'payment', 'location', 'link', 'file', 'video', 'voice']
};
