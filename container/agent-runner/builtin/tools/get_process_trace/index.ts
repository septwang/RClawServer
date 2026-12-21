/**
 * ============================================================
 * get_process_trace - 查"我刚才做到哪了"
 * ============================================================
 *
 * 数据就是会话文件里【那条 user 消息自己的 processing 字段】，一条 user 消息 = 一轮：
 *   user   { content, ts }            用户当时说的话（原文）
 *   trace  [ { content, ts }, ... ]   那一轮的过程与思考（原样，内容里带标签）
 *   done   0 / 1                      那一轮有没有走完
 *
 * 参数就两个：
 *   n      返回最近几轮（上一次、上上一次…），1..3，默认 1
 *   query  按【用户原话】找某一轮（配 get_conversation_context 用：
 *          先用那个工具拿到原文，再拿原文来这里查）
 *
 * 规则：
 *   · 都不给        → 上一次那一轮（成功、失败都返回，不挑）
 *   · "上一次" = 除【正在跑的这轮】之外最近的一轮
 *     （行是轮开始时建的 ⇒ 最新那一行就是当前轮，排掉它）
 *   · 最多 3 轮
 *
 * ★ query 会先归一化 ★
 *   从别处复制来的原文可能带壳（历史里的 JSON、上下文标记、向量库的"用户:…助手:"配对串），
 *   归一化就是把这些壳剥回【库里 user_text 的样子】（纯文本、多段用 \n 连接），
 *   这样复制粘贴过来也能精准命中。
 *
 * 返回：库里那行原样（不加派生字段）——每条元素是 content + ts + msgType
 *   （msgType = 'process' | 'thinking'）——
 *   内容里的标签（[TOOL] / [PARAM] / [RESULT] / 无标签=思考）自己说明了类型；
 *   最后一条 [TOOL] 没有对应的 [RESULT]，就是"没做完"的断点。
 * ============================================================
 */

import { loadAllMessages } from '../../../src/sessionManager.js';
import type { TraceItem } from '../../utils/types.js';

export interface GetProcessTraceParams {
  /** 返回最近几轮（上一次、上上一次…），1..3，默认 1 */
  n?: number;
  /** 按用户原话找某一轮 */
  query?: string;
}

/** 最多几轮 */
const MAX_TURNS = 3;

/**
 * 把"复制来的原文"归一化成【库里 user_text 的样子】
 *
 * 库里 user_text = 用户消息里各段 content 用 \n 连接、首尾 trim（纯文本）
 * 所以这里要剥掉外面可能裹着的壳：
 *   ① 上下文标记：  [2026/10/12 16:06:48] [User Msg ID: xxx] [CANCELLED…] [FAILED…] [AT THAT TIME: …]
 *   ② 配对壳：      '用户: xxx\n助手: yyy'  → 只取 xxx（向量库 get_conversation_context 返回的形状）
 *   ③ JSON 壳：     [{"content":"A"},{"content":"B"}] → A\nB（JSON.parse 顺便把 \n 转义还原）
 *   ④ 首尾引号：    "A" → A
 * 都不是 → 原样返回（本来就是纯原文）
 */
function normalizeQuery(raw: string): string {
  const original = String(raw ?? '').trim();
  let s = original;

  // ① 上下文标记（可能连着好几个，循环剥）
  const MARKER =
    /^\[(?:\d{4}\/\d{2}\/\d{2}[^\]]*|User Msg ID:[^\]]*|CANCELLED[^\]]*|FAILED[^\]]*|AT THAT TIME:[^\]]*)\]\s*/i;
  let guard = 0;
  while (MARKER.test(s) && guard++ < 10) s = s.replace(MARKER, '');

  // ② 向量库的配对串：只取"用户:"到"助手:"之间
  const pair = s.match(/^\s*(?:用户|user)[:：]\s*([\s\S]*?)(?:\s*\n\s*(?:助手|assistant)[:：]|$)/i);
  if (pair) s = pair[1].trim();

  // ③ JSON 壳（[{"content":"…"}] 或 {"content":"…"}）→ 取出 content 拼成纯文本
  if (/^[[{]/.test(s)) {
    try {
      const parsed = JSON.parse(s);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const texts = list
        .map((it: any) => (typeof it === 'string' ? it : String(it?.content ?? '')))
        .filter(Boolean);
      if (texts.length) s = texts.join('\n').trim();
    } catch {
      /* 不是合法 JSON：保持原样 */
    }
  }

  // ④ 首尾成对的引号
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith('“') && s.endsWith('”')))) {
    s = s.slice(1, -1).trim();
  }

  // 剥没了就退回原样（别让调用方以为"没给 query"而换模式）
  return s || original;
}

/** 会话文件里那条 user 消息 → 给模型的形状（跟以前一模一样：user / trace / done ✓） */
interface TurnRow {
  id: string;
  user: { content: string; ts: number };
  trace: TraceItem[];
  done: 0 | 1;
  /** ★这一轮最后怎么了★：done / cancelled（用户打断）/ failed（报错）/ running（还没完） */
  status: 'done' | 'cancelled' | 'failed' | 'running';
  /** 为什么没完成（人话，给模型读；完成了就不给） */
  note?: string;
}

/** 会话文件里存的 user 正文可能是 JSON 串（[{"content":"…"}]）⇒ 还原成纯文本 */
function plainText(raw: string): string {
  const t = String(raw ?? '').trim();
  if (t.charAt(0) !== '[') return t;
  try {
    const arr = JSON.parse(t);
    if (Array.isArray(arr)) {
      return arr.map((it: any) => String(it?.content ?? '')).filter(Boolean).join('\n').trim();
    }
  } catch {
    /* 不是 JSON 就原样返回 */
  }
  return t;
}

/**
 * 所有轮（从旧到新）= 会话文件里 role=user 的消息
 *   ★数据源换了：processing 就挂在那条 user 消息自己身上★（trace.db 退休 ✓）
 *   done = 这条 user 消息之后、下一条 user 之前有没有 assistant 回复 ✓
 *          （没有 = 这一轮还在跑 / 被打断 ✓ —— 跟原来 done 的语义一致 ✓）
 */
async function allTurns(): Promise<TurnRow[]> {
  const msgs = await loadAllMessages();
  const users = msgs.filter((m) => m.role === 'user');
  return users.map((m, idx) => {
    const next = users[idx + 1];
    const hasReply = msgs.some(
      (x) =>
        x.role === 'assistant' &&
        Number(x.timestamp) > Number(m.timestamp) &&
        (!next || Number(x.timestamp) < Number(next.timestamp))
    );
    // ★结局（字段本来就是会话文件里现成的 ✓ 不是新造概念）★
    //   cancelled = 用户点了停止（cancel_reason 通常是 USER_STOPPED）
    //   failed    = 模型/提供方报错（failure_code + failure_text 里有原因与原话）
    //   都没标 + 没有回复 = 还在跑（或被硬杀）
    const cancelled = !!(m as any).cancelled;
    const failed = !!(m as any).failed;
    const cancelReason = String((m as any).cancel_reason || (m as any).cancelReason || '').trim();
    const failCode = String((m as any).failure_code || (m as any).failureCode || '').trim();
    const failText = String((m as any).failure_text || (m as any).failureText || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160);
    const status: TurnRow['status'] = cancelled
      ? 'cancelled'
      : failed
        ? 'failed'
        : hasReply
          ? 'done'
          : 'running';
    let note: string | undefined;
    if (status === 'cancelled') {
      note = `the user pressed stop${cancelReason ? ` (${cancelReason})` : ''}`;
    } else if (status === 'failed') {
      note = `${failCode || 'FAILED'}${failText ? ` — ${failText}` : ''}`;
    }
    return {
      id: String(m.id),
      user: { content: plainText(String(m.content ?? '')), ts: Number(m.timestamp) || 0 },
      trace: Array.isArray((m as any).processing) ? ((m as any).processing as TraceItem[]) : [],
      done: (hasReply ? 1 : 0) as 0 | 1,
      status,
      ...(note ? { note } : {}),
    };
  });
}

/** 给模型的形状（跟以前完全一样：user / trace / done —— 不外泄 id ✓） */
function shapeTurn(t: TurnRow) {
  return {
    user: { content: t.user.content, ts: t.user.ts },
    trace: t.trace.map((i) => ({ content: i.content, ts: i.ts, msgType: i.msgType })),
    done: t.done,
    status: t.status,                          // ★新★ done / cancelled / failed / running
    ...(t.note ? { note: t.note } : {}),        // ★新★ 为什么没完成（完成了就不给）
  };
}

/** 当前这一轮 = 最新那条 user 消息 */
function currentTurnId(rows: TurnRow[]): string | undefined {
  return rows[rows.length - 1]?.id;
}

/**
 * 排掉当前轮，剩下的按【从近到远】返回（上一次、上上一次…）
 *   ★currentId 必须从【全量】算出来★（2026-10-14 修）
 *     之前写成 currentTurnId(rows) ⇒ 按原话查时 rows 是"搜索结果"，
 *     唯一那条匹配会被当成"当前轮"滤掉 ⇒ 什么都返回不了 ✗（测试抓到的真 bug ✓）
 */
function history(rows: TurnRow[], limit: number, currentId: string | undefined): TurnRow[] {
  return rows
    .filter((t) => t.id !== currentId)
    .slice(-limit)
    .reverse();
}

/** 按用户原话查（不区分大小写） */
function searchTurnsByUserText(rows: TurnRow[], query: string, limit: number): TurnRow[] {
  const q = query.toLowerCase();
  return rows.filter((t) => t.user.content.toLowerCase().includes(q)).slice(-limit);
}

export async function execute(args: GetProcessTraceParams = {}) {
  const query = normalizeQuery(String(args?.query ?? ''));

  // ① 按用户原话查
  if (query) {
    const all = await allTurns();
    const rows = history(searchTurnsByUserText(all, query, MAX_TURNS + 1), MAX_TURNS, currentTurnId(all));
    if (!rows.length) return { turns: [], hint: `No earlier turn matched "${query}".` };
    return { turns: rows.map(shapeTurn) };
  }

  // ② 最近 n 轮（默认 1 = 上一次）
  const n = Math.max(1, Math.min(Number(args?.n) || 1, MAX_TURNS));
  const all = await allTurns();
  const rows = history(all, n, currentTurnId(all));
  if (!rows.length) {
    return { turns: [], hint: 'No earlier turn yet — this is the first one you are running.' };
  }
  return { turns: rows.map(shapeTurn) };
}

/** 工具元数据（MCP 注册用）。parameters 必须是数组：name/type/required/description */
export const metadata = {
  name: 'get_process_trace',
  description:
    'Look up what you ACTUALLY did in earlier turns — the tools you called, their arguments, their FULL results, and your own thinking — from your own process log. Results are stored in full, so you can resume exactly where you stopped instead of starting over.',
  usage:
    'Call it with no arguments to see your previous turn. Pass n (1-3) to see that many previous turns. Pass query with the user\'s own words to find an earlier turn.',
  parameters: [
    {
      name: 'n',
      type: 'number',
      required: false,
      description: 'How many previous turns to return: 1 (default) to 3',
    },
    {
      name: 'query',
      type: 'string',
      required: false,
      description: 'The user\'s own words to find an earlier turn. Paste them as-is — the JSON wrapper, context markers and the "用户: … 助手: …" pairing are stripped automatically',
    },
  ],
  scenarios:
    'You were interrupted and the user says "carry on" / asks what you were doing. You need the exact arguments or the full result of a tool you already called. You want to check whether an earlier turn actually finished.',
  notes:
    '1. Process/thinking live on the user message itself (session file); this tool only reads, never writes\n' +
    '2. Each item has content + ts + msgType (\'process\' | \'thinking\'; absent in older data). process items are tagged: [TOOL] name，[PARAM]：{...} / [TOOL] name [RESULT] : <full text> / [TOOL] name [PROCESS FAILED] : <error>; thinking has no tag\n' +
    '3. query is normalised first: JSON wrapper, context markers and the "用户: … 助手: …" pairing are stripped, so you can paste the text exactly as you received it\n' +
    '4. A [TOOL] line with no matching [RESULT] after it means that call never finished — that is the breakpoint to resume from\n' +
    '5. done = 0 means that turn did not complete (interrupted or failed); done = 1 means it finished\n' +
    '6. The turn you are running RIGHT NOW is never returned (it is not "earlier")',
  example: { n: 1 },
  tags: ['process', 'trace', 'resume', 'interrupted', 'history', 'tool log'],
};
