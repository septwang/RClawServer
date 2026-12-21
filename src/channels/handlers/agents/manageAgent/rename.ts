/**
 * ============================================================
 * rename.ts - 重命名 Agent
 * ============================================================
 * 
 * 路由：POST /api/agents/rename
 * 
 * 请求体：{ "jid": "001", "name": "新名称" }
 * 
 * 响应：
 *   成功：{ "success": true }
 *   失败：{ "error": "错误信息" }
 *
 * ★ 改完名字还要"告诉"这个 Agent ★
 *   只改库里的 name，Agent 自己并不知道（它下次开口还会用旧名字自称）。
 *   所以这里模拟【人类发一条消息】写进它的会话：走的是跟"agent 之间发消息"
 *   完全相同的一条路（storeChatMetadata + storeMessage 往目标 chat 落一行），
 *   投递循环照常轮询 → 下一轮这条消息就进了它的上下文。
 *
 *   字段必须照【用户消息】那套写（不是 agent 那套）：
 *     content  是 items 的 JSON 数组，不是纯文本
 *     timestamp 用毫秒字符串（库里是字符串比较，跟 ISO 混用会排错）
 *     is_bot_message 必须 false（true 会被 getNewMessages 直接过滤掉）
 *     is_from_me 两边都是 false（它表示"我这侧发出的回复"，不是"人 vs agent"）
 *     client_msg_id 给一个幂等键 → 重试不会重复发第二条"我改名了"
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { logger } from '../../../../logger.js';
import { getUserWizardData, saveUserWizardData, findNameOwner } from '../shared/utils.js';
import { getUserIdFromRequest } from '../shared/init.js';
import { storeMessage, storeChatMetadata } from '../../../../db.js';

import { resolveAgentName, warmAgentName } from '../../../../agent-name.js';
import { pushUserMessage } from '../../../internalUtils/pushUserMessage.js';
const STORE_DIR = process.env.STORE_DIR || path.join(process.cwd(), 'store');
const DB_PATH = path.join(STORE_DIR, 'messages.db');
const GROUPS_DIR = process.env.GROUPS_DIR || path.join(process.cwd(), 'groups');

export function renameAgent(req: any, res: any) {
  const userId = getUserIdFromRequest(req);
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { jid, name } = req.body;
  if (!jid || !name) {
    return res.status(400).json({ error: 'jid and name are required' });
  }

  const wizardData = getUserWizardData(userId);
  if (!wizardData.agents || !wizardData.agents[jid]) {
    return res.status(403).json({ error: 'Agent not found or access denied' });
  }

  // ★ 重名校验（与向导 initStep / registerStep 同一口径）★
  //   名字是用户可见的标识，不允许重复；命中返回 name_taken 供前端查中英文。
  //   ⚠️ 这段原来写在上面 403 分支的 return 之后 —— 永远执行不到，
  //      于是"改成别人的名字"也会成功。现在放在【agent 已存在】的正常路径上，
  //      并且必须在任何写入之前返回。
  //   判据用 trim 后的名字，写入也用同一份，避免 " name " 和 "name" 各存一份。
  const wanted = String(name).trim();
  // ★ 全局唯一（跨账号）★：原来只扫自己那份 wizardData.agents ✗
  //   ⇒ A 账号有"小明"，B 账号还能再改出一个"小明" ✗（用户定的规则：名字全局唯一 ✓）
  //   "自己这条"不算冲突 ✓（同一账号里改成自己现在的名字要放行 ✓）
  const nameOwner = findNameOwner(wanted);
  const clash = !!(nameOwner && !(nameOwner.userId === userId && nameOwner.jid === jid));
  if (wanted && clash) {
    // ★ 只发 code（不发中文 message）★
    //   名字唯一性由后端说了算 ✓；中英文由 SDK 字典根据 code 查出来 ✓
    //   （以前带中文 message，英文界面也会弹中文 ✗）
    return res.status(409).json({ code: 'name_taken', error: 'name_taken' });
  }

  try {
    // ★ 改名前先记下旧名 ★（下面要拿它去 CLAUDE.md 里做替换 ✓）
    const oldName = String(wizardData.agents[jid].name || '').trim();

    // 更新 wizard_data 中的 Agent 名称
    wizardData.agents[jid].name = wanted;
    saveUserWizardData(userId, wizardData);
    warmAgentName(jid, wanted); // 新名字已确定 → 直接喂进缓存，本进程立刻正确

    // 更新数据库中的记录
    const db = new Database(DB_PATH);
    let folder = jid;                                  // 本地 Agent 的 folder 就是 jid ✓
    try {
      db.prepare('UPDATE registered_groups SET name = ? WHERE jid = ?').run(wanted, jid);
      // ★ 目录名以库里的 folder 为准（不硬编码 jid）★
      try {
        const row: any = db.prepare('SELECT folder FROM registered_groups WHERE jid = ?').get(jid);
        if (row && typeof row.folder === 'string' && row.folder.trim()) folder = row.folder.trim();
      } catch { /* 读不到就用 jid ✓ */ }
    } finally {
      db.close();
    }

    // ============================================================
    // ★★ 同步改掉这个 Agent 自己四个身份 md 里的自称 ★★（2026-10-16）
    //    CLAUDE.md / MEMORY.md / RULES.md / SOUL.md —— 四个都替换 ✓
    //
    // 现象（本文件顶部注释里就写了）：改名只改了库，Agent 自己并不知道 ——
    //      它下次开口还会用旧名字自称 ✗
    // 做法：把四个 md 里的【旧名】整体替换成【新名】
    //      · 全局替换（split/join）—— 不是只替第一个 ✗
    //      · 文件里没出现旧名 / 文件不存在 ⇒ 跳过（不算错 ✓）
    //      · 旧名为空 / 与新名相同 ⇒ 整段跳过 ✓
    //      · 改文件失败【绝不能让改名失败】✗ —— 名字已经在库里生效了，
    //        文件只是补一刀；失败了记 warn，接口照样返回成功 ✓
    // ============================================================
    const AGENT_MD_FILES = ['CLAUDE.md', 'MEMORY.md', 'RULES.md', 'SOUL.md'];
    try {
      if (oldName && oldName !== wanted) {
        const synced: string[] = [];
        for (const mdName of AGENT_MD_FILES) {
          const mdPath = path.join(GROUPS_DIR, folder, mdName);
          if (!fs.existsSync(mdPath)) continue;          // 没有这个文件：跳过 ✓
          try {
            const src = fs.readFileSync(mdPath, 'utf-8');
            if (!src.includes(oldName)) continue;        // 没提到旧名：不动它 ✓
            fs.writeFileSync(mdPath, src.split(oldName).join(wanted), 'utf-8');
            synced.push(mdName);
          } catch (oneErr) {
            // 单个文件失败不影响其它文件，也不影响改名 ✓
            logger.warn({ jid, mdName, oneErr }, 'Failed to sync one md file, ignored');
          }
        }
        logger.info(
          { jid, folder, oldName, newName: wanted, synced },
          'Agent identity md files name synced',
        );
      }
    } catch (mdErr) {
      logger.warn({ jid, mdErr }, 'Failed to sync agent md file names, ignored');
    }

    // ── 模拟人类发一条消息告诉它新名字（跟 agent→agent 发消息同一条路）──
    //   失败不影响改名本身：名字已经改好了，只是这次没通知到
    try {
      const now = Date.now().toString();          // 毫秒字符串（与入站消息一致）
      const noticeId = `${now}-${Math.random().toString(36).substring(2, 15)}`;
      storeChatMetadata(jid, now, wanted, 'system', false);
      // ★ items 的 JSON 数组（不是纯文本）—— 与客户端发消息的格式一致 ★
      //   存库与推送用同一份 ⇒ 客户端按正文也能对上 ✓
      const noticeItems = [
        { content: `我刚刚把你的名字改成了「${wanted}」，请记住这个名字，忘记原来的名字，以后就用新名字称呼自己。` }
      ];
      storeMessage({
        id: noticeId,
        chat_jid: jid,                             // 目标 = 这个 agent 自己的 chat
        sender: jid,
        sender_name: resolveAgentName(jid),
        content: JSON.stringify(noticeItems),
        type: 'message',
        client_msg_id: `rename-${jid}-${now}`,     // 幂等键：重试不会重复通知
        agent_status: 'pending',
        timestamp: now,
        is_from_me: false,
        is_bot_message: false,                     // ★ 必须 false，否则被投递过滤掉
      });
      logger.info({ userId, jid, name: wanted }, 'Agent rename notice stored as a user message');

      // ★实时推给前端★（用户 2026-10-14 定：改名通知也要保持实时）
      //   id = noticeId（上面那行用的 id；投递时同样会带进容器 ⇒ 会话文件也用它 ✓）
      //   ⇒ 客户端实时看到 + 之后拉历史按 id 去重 ✓ 一条 ✓
      //   ★故意不 await★：改名响应不该等推送（推不出去也不影响改名本身 ✓
      //     pushUserMessage 内部已经 catch 住、只记 warn ✓）
      void pushUserMessage({
        chatJid: jid,
        id: noticeId,
        items: noticeItems,
        timestamp: Number(now),
      }).catch(() => { /* 内部已记 warn ✓ */ });
    } catch (e) {
      logger.warn({ err: e, jid }, 'Failed to store agent rename notice');
    }

    logger.info({ userId, jid, name: wanted }, 'Agent renamed');
    res.json({ success: true });
  } catch (err: any) {
    logger.error({ err, jid }, 'Failed to rename agent');
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
}
