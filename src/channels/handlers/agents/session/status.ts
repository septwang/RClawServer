/**
 * ============================================================
 * status.ts - Agent「当前状态」的唯一形状（API 与 WS 推送共用）
 * ============================================================
 *
 * ★ 这个文件管两件事，但状态的形状只有一份 ★
 *   ① 一次性（同步）：GET /api/agents/session/status?jid=xxx
 *        手机端重新进 webview 时拉一次 ⇒ 马上就能看到真实状态 ✓
 *   ② 实时（推送）：连上 WS 后，状态一变后端推一条 { type:'state', state: <同一份> }
 *        推送在 index.ts 里发，但它拿的就是本文件的 buildAgentState() ✓
 *   ⇒ 两条路【同一个函数、同一个时刻、同一个对象】⇒ 天然一致 ✓
 *     将来加字段只改 buildAgentState 一处 ✓ 谁都不可能只改一边 ✓
 *
 * ---------------------------------------------------------------------------
 * 状态词表（★9 个，穷举★ —— 与 SDK 的 AGENT_STATUSES 一字不差 ✓）
 * ---------------------------------------------------------------------------
 *   值           来源              什么时候
 *   idle        派生（不落库）      没有消息 / agent_status 为空
 *   asking      派生（优先级最高）  有人在等作答（user_questions 里有 pending 行）
 *   pending     DB（列默认值）      刚入库、还没派发给容器（很短，一闪而过）
 *   processing  DB                 已派发给容器、正在干活（重试成功也回到它）
 *   retrying    DB                 可重试的失败 ⇒ 退避重试中（带 retry_count）
 *   answered    DB                 这一批干完了
 *   absorbed    DB                 被后来的批次合并吸收了
 *   cancelled   DB                 用户取消
 *   failed      DB                 终态失败（带 failure_code / failure_text）
 *
 *   ★ asking 是【派生 + 优先级最高】★
 *     只要 user_questions 里还有该 chat 的 pending 行就返回 asking
 *     ⇒ 与 processing / retrying 天然不冲突（有人在等作答时就是 asking ✓）
 *     它不写 messages 表、也不额外维护开关 ✓
 *
 * ---------------------------------------------------------------------------
 * 响应 / 推送的 state（★逐字段相同★，前端一套代码吃两条路 ✓）
 * ---------------------------------------------------------------------------
 *   {
 *     "status": "processing",          // 上面 9 个之一
 *     "failureCode": "TIMEOUT",        // 失败码（failed / retrying 时有意义）
 *     "failureText": "原始错误文本",     // ★诊断用★：容器报上来的原始报错（后端已截断）
 *                                      //   ★不是给用户看的文案★ —— 用户看的中文由【主题按
 *                                      //   failureCode 取词典】渲染（为了中英文 ✓ 后端不下发 UI 文案）
 *     "retryCount": 2,                 // 已重试次数（retrying 时有意义）
 *     "clientMsgId": "d8396fcd-…",     // 这条状态说的是【哪一条消息】
 *     "timestamp": "1790776772584",    // 那条消息的时间
 *     "seq": 1
 *   }
 *
 *   asking 额外带一个 ask（形状和以前完全一样 ✓）：
 *   {
 *     "status": "asking",
 *     "ask": { "callId": "…", "status": "pending", "currentIndex": 2, "total": 5,
 *              "questions": [...], "answers": [...], "doneReason": null }
 *   }
 *
 *   idle 只有 status 一个字段（前端据此不做任何 UI 变更 ✓）：
 *   { "status": "idle" }
 *
 *   有 todo 文件时，每个形态都多带一个 todo 字段（.todo.json 的原样快照；没有文件时不带）：
 *   { "todos": [{ "content": "…", "status": "pending|in_progress|completed" }], "updatedAt": 1730000000000 }
 *
 * ---------------------------------------------------------------------------
 * 用途
 * ---------------------------------------------------------------------------
 *   手机端连接器用它对账 + 实时更新：
 *     · 重新进 webview ⇒ GET 一次，恢复真实的等待态 / 失败原因（避免"永远转圈"✓）
 *       ask 字段还让问答卡片能扛住刷新 ✓
 *     · 已经连上 WS ⇒ 状态一变就推过来，前端不用轮询 ✓
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { logger } from '../../../../logger.js';
import { getLatestMessageStatus, getPendingUserQuestion, buildUserQuestionView, getRegisteredGroup } from '../../../../db.js';
import { retryDelayMsFor } from '../../../../group-queue.js';
import { GROUPS_DIR } from '../../../../config.js';
import { getUserIdFromRequest } from '../shared/init.js';

// ============================================================================
// ★ 状态的唯一形状 ★（API 与 WS 推送都从这一个函数拿 ✓）
// ============================================================================

/**
 * 读该 Agent 的 todo 快照（groups/<folder>/.todo.json，todo_write 写的）
 *
 * 没有文件 / 解析失败 / 结构不对 → undefined（state 里就不带 todo 这个字段）
 * 结构：{ todos: [{ content, status }], updatedAt }
 *
 * @param jid - Agent JID（用注册表里的 folder 定位组目录，兼容 jid ≠ folder 的老数据）
 * @returns 原样的 .todo.json 对象，或 undefined
 */
function readTodoSnapshot(jid: string): Record<string, any> | undefined {
  try {
    const group = getRegisteredGroup(jid);
    const folder = group?.folder || jid;
    const todoFile = path.join(GROUPS_DIR, folder, '.todo.json');
    if (!fs.existsSync(todoFile)) return undefined;
    const data = JSON.parse(fs.readFileSync(todoFile, 'utf-8'));
    if (!data || !Array.isArray(data.todos)) return undefined;
    // ★空清单 / 旧版遗留的全 completed 清单 → 当作没有 todo（新写入已自动清空）★
    if (data.todos.length === 0) return undefined;
    if (data.todos.every((item: any) => item && item.status === 'completed')) return undefined;
    return data;
  } catch (err) {
    logger.warn({ jid, err }, 'Failed to read .todo.json for agent state');
    return undefined;
  }
}

/**
 * 生成某个 Agent 的「当前状态」对象
 *
 * ★ 为什么要有它（统一管理）★
 *   · 一次性：手机端重新进 webview 时 GET /status 拉一次 ✓
 *   · 实时：  连上 WS 后，状态一变后端就推一条，推的 state 字段就是这个函数的返回值 ✓
 *   ⇒ 两边【同一个函数、同一个时刻、同一个对象】⇒ 天然一致 ✓
 *     将来加字段只改这里一处 ✓ 谁都不可能只改一边 ✓
 *
 * 三种形态（和以前一模一样 ✓ 这次只是把它抽出来，没有加/改任何字段 ✓）：
 *   ① 有人在等作答 ⇒ { status:'asking', ask:{…} }   （派生，优先级最高）
 *   ② 没消息 / 状态空 ⇒ { status:'idle' }            （前端据此不做任何 UI 变更）
 *   ③ 其余         ⇒ { status, failureCode, failureText, retryCount, clientMsgId, timestamp, seq }
 *
 * @param jid - Agent ID
 * @returns 状态对象（永远返回对象 ✓ 内部异常由调用方决定怎么处理 ✓）
 */
export function buildAgentState(jid: string): Record<string, any> {
  // todo 快照先读出来：下面三个 return 分支都要带上（没有文件时就不带这个字段）
  const todo = readTodoSnapshot(jid);

  // 问答优先：有未结算的题目 → asking（派生，不落 messages 表）
  // 优先级最高：有人在等作答时，其它处理态都不该盖过它
  const pendingQuestion = getPendingUserQuestion(jid);
  if (pendingQuestion) {
    return {
      status: 'asking',
      ask: buildUserQuestionView(pendingQuestion),
      ...(todo ? { todo } : {}),
    };
  }

  const row = getLatestMessageStatus(jid);

  // 没有任何消息，或状态为空 → idle（前端据此不做任何 UI 变更）
  if (!row || !row.agent_status) {
    return { status: 'idle', ...(todo ? { todo } : {}) };
  }

  const state: Record<string, any> = {
    status: row.agent_status,
    failureCode: row.failure_code,     // ★失败/重试的原因码★（SDK 按码渲染中英文 ✓ 不下发文案 ✓）
    failureText: row.failure_text,
    retryCount: row.retry_count,
    clientMsgId: row.client_msg_id,
    timestamp: row.timestamp,
    seq: row.seq,
    ...(todo ? { todo } : {}),
  };

  // ★ retrying 时多给一个"这一次退避多久"（数字 ✓ 不带字 ✓）★
  //   用户看到的"约 8 秒后"是 SDK 按【原因码 + 秒数】渲染中英文的 ✓
  //   ★它是"这一次要退避多久"、不是"还剩几秒" ✗ —— 剩余时间由客户端收到后自己倒计时 ✓
  if (row.agent_status === 'retrying') {
    state.retryDelayMs = retryDelayMsFor(row.retry_count);
  }
  return state;
}

/**
 * ★ 最小状态（state_snapshot 里每个 agent 用的就是这个）★
 *
 * 为什么不能只给 status ✗：
 *   · 预览里"正在重试 / 处理失败"的原因文字是【SDK 按原因码渲染中英文】的 ✓
 *     ⇒ 没有 failureCode，SDK 就写不出字 ✗（这条对 retrying 和 failed 都成立 ✓）
 *   · retrying 还多给一个 retryDelayMs（数字 ✓）⇒ 客户端才能说"约 8 秒后" ✓
 *
 * 为什么【不给 ask】✗：问答全量包可能有 1~2KB，snapshot 要发给所有 agent ✓
 *   ⇒ 只在用户【点进那个聊天框】时用 state_query 单独取 ✓（见 websocketHandler ✓）
 * 为什么【不给 retryCount / failureText / clientMsgId / seq】✗：
 *   预览用不上 ✓；进聊天框时 state_query 会把 buildAgentState 的【完整对象】拿回去 ✓
 *
 * ⇒ 和 buildAgentState 同源 ✓（都从它派生）⇒ 不可能只改一边 ✓
 */
export function buildAgentStateBrief(jid: string): Record<string, any> {
  const full = buildAgentState(jid);
  const brief: Record<string, any> = { status: full.status };
  // 失败 / 重试要带原因码（SDK 按码写中英文 ✓）
  if (full.failureCode) brief.failureCode = full.failureCode;
  // retrying 才有：这一次要退避多久（客户端收到后自己倒计时 ✓）
  if (typeof full.retryDelayMs === 'number') brief.retryDelayMs = full.retryDelayMs;
  return brief;
}

// ============================================================================
// 主处理函数
// ============================================================================

export function getSessionStatus(req: any, res: any) {
  // 1. 身份验证
  const userId = getUserIdFromRequest(req);
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  // 2. 参数解析
  const { jid } = req.query;

  if (!jid || typeof jid !== 'string') {
    return res.status(400).json({ error: 'jid is required' });
  }

  // 3. 取状态 —— ★和 WS 推送用的是同一个函数★（buildAgentState 内部吞异常并给 idle ✓）
  try {
    return res.json(buildAgentState(jid));
  } catch (err) {
    logger.error({ jid, err }, 'Failed to get session status');
    return res.status(500).json({ error: 'Internal error' });
  }
}
