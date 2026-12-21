/**
 * ============================================================
 * send_to_agent 工具 - Agent 间通信（内部协作）
 * ============================================================
 * 
 * 职责：
 *   向其他 Agent 发送消息（文本、文件、图片），用于 Agent 间协作、任务派发、结果汇报。
 *   与 原send_message 参数结构完全一致，唯一的区别是：
 *   - send_message.to 是系统自动填入当前对话的群组 JID
 *   - send_to_agent.targetJid 由 Agent 自己指定目标 Agent 的 JID
 * 
 * ============================================================
 * 参数说明（LLM 通过 Function Calling 传递）
 * ============================================================
 * 
 * targetJid（必填）：目标 Agent 的 JID
 * 
 * msgType（必填）：消息类型，决定接收方如何处理消息
 *   - message: 纯文本消息
 *   - file:    文件消息（发送前需将文件保存在 media 目录）
 *   - image:   图片消息（发送前需将图片保存在 media 目录）
 * 
 * items（必填）：消息内容数组，每条消息包含以下字段：
 *   - content（必填）：消息主内容
 *     * message: 纯文本消息内容
 *     * file/image: 文件名（文件必须存在于 media 目录）
 *   - caption（选填）：媒体附带说明
 *     * file/image: 文件的描述文字
 *   - text（选填）：伴随消息的附加说明
 * 
 * ============================================================
 * 消息格式
 * ============================================================
 * 
 * 发送前会自动在 content 前加上标记：
 *   【INTERNAL_AGENT_MESSAGE from {senderJid}】{content}
 * 
 * ============================================================
 * IPC 写入格式
 * ============================================================
 * {
 *   type:        msgType,            // 消息类型
 *   id:          crypto.randomUUID(), // 消息唯一 ID
 *   to:          targetJid,          // 目标 Agent JID
 *   items:       [{ content, caption, text }, ...],  // 消息内容数组
 *   timestamp:   Date.now(),         // 毫秒时间戳
 *   groupFolder: config.groupFolder  // 发送方群组文件夹
 * }
 * 
 * ============================================================
 * 使用示例
 * ============================================================
 * 
 * 纯文本消息：
 *   { targetJid: "main_agent", msgType: "message", items: [{ content: "数据库备份已完成" }] }
 * 
 * 发送文件：
 *   { targetJid: "finance_agent", msgType: "file", items: [{ content: "财务报表.xlsx", caption: "本月财务报表" }] }
 * 
 * 发送图片：
 *   { targetJid: "design_agent", msgType: "image", items: [{ content: "poster_draft.png", caption: "海报初稿" }] }
 * ============================================================
 */

import { writeIpcFile } from '../../utils/ipctool.js';
import { config } from '../../utils/config.js';
import { resolveScopedMediaBase } from '../../utils/projectPath.js';
import crypto from 'crypto';

/** IPC 消息目录 */
const MESSAGES_DIR = '/workspace/ipc/messages';

/** 支持的消息类型 */
const VALID_TYPES = ['message', 'file', 'image'];

/**
 * send_to_agent 工具输入参数
 */
interface SendToAgentParams {
    /** 目标 Agent 的 JID（必填） */
    targetJid: string;
    /** 消息类型（必填） */
    msgType: string;
    /** 消息内容数组（必填） */
    items: Array<{
        /** 主内容（必填）：message 为文本，file/image 为文件名 */
        content: string;
        /** 媒体附带说明（选填）：file/image 时的描述文字 */
        caption?: string;
        /** 附加说明（选填） */
        text?: string;
    }>;
    /** 可选：Project id；file/image 的 content 从 /workspace/project/<id> 找 */
    project_id?: string;
}

/**
 * send_to_agent 工具执行函数
 * 
 * @param args - { targetJid, msgType, items }
 * @returns { success: boolean, message: string, messageid: string }
 */
export async function execute(args: SendToAgentParams) {
    const { targetJid, msgType, items } = args;
    const scope = resolveScopedMediaBase(args.project_id);
    if (!scope.ok) {
        return { error: scope.error };
    }

    // 1. 参数校验
    if (!targetJid || targetJid.trim() === '') {
        return { error: 'targetJid is required' };
    }
    if (!VALID_TYPES.includes(msgType)) {
        return { error: `Invalid msgType: ${msgType}. Must be one of: ${VALID_TYPES.join(', ')}` };
    }
    if (!items || !Array.isArray(items) || items.length === 0) {
        return { error: 'items is required and must be a non-empty array' };
    }
    // 1.5 发送文件/图片时，检查文件是否存在
    if (msgType === 'file' || msgType === 'image') {
        const fs = await import('fs');
        const path = await import('path'); 
        for (const item of items) {
            if (!item.content || item.content.trim() === '') {
                return { error: 'content (filename) is required for file/image messages' };
            }
            const filePath = path.join(scope.baseDir, item.content.trim());
            if (!fs.existsSync(filePath)) {
                return { error: `File not found: ${item.content}. Please ensure the file exists in the media directory before sending.` };
            }
        }
    }

    // 2. 获取 Agent 配置
    const senderJid = config.jid;
    const groupFolder = config.groupFolder;
    if (!senderJid) {
        return { error: 'Sender JID not configured' };
    }

    // 3. 在每条消息的 content 前加上来源标记，caption 和 text 原样透传
    const markedItems = items.map(item => ({
        content: `[INTERNAL AGENT MESSAGE from ${senderJid}]: ${item.content}`,
        caption: item.caption || '',
        text: item.text || ''
    }));

    // 4. 写入 IPC
    const data = {
        type: msgType,
        id: crypto.randomUUID(),
        to: targetJid,
        items: markedItems,
        timestamp: Date.now(),
        groupFolder,
        ...(scope.projectId ? { project_id: scope.projectId } : {}),
    };

    writeIpcFile(MESSAGES_DIR, data);

    return {
        success: true,
        message: `Message sent to ${targetJid}`,
        messageid: data.id
    };
}

/**
 * 工具的元数据（用于 LLM Function Calling）
 */
export const metadata = {
    name: 'send_to_agent',
    description: 'Send a message, file, or image to another Agent. Use this for Agent-to-Agent communication and collaboration. The structure is the same as send_message, except targetJid must be explicitly specified.',
    parameters: [
        {
            name: 'targetJid',
            type: 'string',
            required: true,
            description: 'Target Agent JID'
        },
        {
            name: 'msgType',
            type: 'string',
            required: true,
            description: 'Message type: message (text), file (document), image (picture)'
        },
        {
            name: 'items',
            type: 'array',
            required: true,
            description: 'Array of message items. Each item has: content (required), caption (optional), text (optional).\n'+
            '● message: items=[{ content: "your reply text" }]\n' +
            '● file: items=[{ content: "filename", caption: "description", text: "accompanying text" }]\n' +
            '● image: items=[{ content: "filename", caption: "description", text: "accompanying text" }]\n' +
            'Example for text: { targetJid: "main_agent", msgType: "message", items: [{ content: "Task completed" }] }\n' +
            'Example for file: { targetJid: "finance_agent", msgType: "file", items: [{ content: "report.xlsx", caption: "Monthly report" }] }\n' +
            'Example for image: { targetJid: "design_agent", msgType: "image", items: [{ content: "poster.png", caption: "Draft poster" }] }'
        },
        {
            name: 'project_id',
            type: 'string',
            required: false,
            description: 'Optional Project id. When provided, file/image content names are resolved relative to /workspace/project/<project_id>/ instead of private media.'
        }
    ],
    returns: {
        success: 'boolean',
        message: 'string',
        messageid: 'string'
    },
    tags: ['agent', 'communication', 'multi-agent', 'internal']
};
