/**
 * pushUserMessage.ts - 把【服务端自己投给 agent 的消息】实时推给前端
 *
 * ★ 背景（用户 2026-10-14 定）★
 *   有三类消息【只有 agent 能看到】，前端要等下次进聊天页拉历史才出现 ✗：
 *     ① task 提醒        [TASK REMINDER]: …             （定时任务触发时当 prompt 投进去）
 *     ② 内部 agent 消息  [INTERNAL AGENT MESSAGE from …] （send_to_agent 发给另一个 agent）
 *     ③ 改名通知         我刚刚把你的名字改成了「…」
 *   这三类【本来就已经写进会话文件】了（所以拉历史一定看得到 ✓），缺的只是"实时那一下" ✓
 *
 * ★ 两个必须带对的字段 ★
 *   · role: 'user'
 *       这三类在会话文件里都是 role=user（画在右侧）；而 ws 的 'message' 推送
 *       默认被客户端当成 agent 说的（画左侧）✗ ⇒ 必须明说 role ✓
 *       （客户端侧配合：ChatTimeline 认 msg.role —— SDK 下一轮改）
 *   · id
 *       ★必须与"容器写会话文件时用的那个 id"完全一致★
 *       否则客户端会看到两条（实时一条 + 之后拉历史一条）✗
 *       做法：id 由【发起方】生成，再一路带下去
 *         · 内部 agent 消息 / 改名通知：id 本来就在后端手里（DB 行的 id）
 *           ⇒ 投递给容器时带下去（ContainerInput.messageId / ipc/input 里那份 id）
 *         · task 提醒：后端现生成一个，同样带下去
 *       容器侧：有给就用给的，没给才自己现编 ✓
 *       （见 container/agent-runner/src/messageHandler.ts 的 userMessageId）
 *
 * ★ 推不出去绝不影响主流程 ★（跟 pushAsk 一个规矩：catch 住只记 warn ✓）
 */
import { logger } from '../../logger.js';
import { getRegisteredGroup } from '../../db.js';
// ★sendToAgent 必须【动态引入】★（跟 ipc.ts 的 pushAsk 一个规矩）
//   静态引入会把 websocketHandler 及其更重的依赖（userDatabase / better-sqlite3 …）
//   拉进【模块加载期】⇒ 单测里只 mock 了 db 的用例会直接炸（实测：rename.test.ts
//   "userDb.exec is not a function" ✗）。动态引入把这段留在"真推送的那一刻" ✓

export async function pushUserMessage(params: {
    /** 目标：这个 agent 自己的 chat（推给它的所有者 ✓） */
    chatJid: string;
    /** ★与"容器写会话文件时用的 id"必须一致★（见文件头注释） */
    id: string;
    /** 与写库/写会话同一份 items（数组，不是字符串 ✓） */
    items: Array<{ content: string; caption?: string; text?: string }>;
    timestamp?: number;
    /** 有就省一次查库；没有就按 chatJid 查 ✓ */
    groupFolder?: string;
}): Promise<boolean> {
    const { chatJid, id, items } = params;
    if (!chatJid || !id || !items || !items.length) return false;

    let folder = params.groupFolder || '';
    if (!folder) {
        try {
            folder = getRegisteredGroup(chatJid)?.folder || '';
        } catch (err) {
            logger.warn({ chatJid, err }, 'pushUserMessage: resolve group folder failed');
        }
    }

    try {
        const { sendToAgent } = await import('../handlers/websocketHandler.js');
        return await sendToAgent({
            type: 'message',
            id,
            to: chatJid,
            items,
            timestamp: params.timestamp || Date.now(),
            groupFolder: folder,
            role: 'user',                 // ★这是"用户侧"的消息★（客户端画右侧 ✓）
        });
    } catch (err) {
        logger.warn({ chatJid, id, err }, 'pushUserMessage: push failed, ignored');
        return false;
    }
}
