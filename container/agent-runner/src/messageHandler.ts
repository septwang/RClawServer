/**
 * ============================================================
 * messageHandler.ts - 消息处理模块（v3.1 结构化消息 + items 数组）
 * ============================================================
 * 
 * 职责：
 *   - 处理用户消息
 *   - 调用 LLM 生成回复（纯 Function Calling）
 *   - 解析 LLM 返回的 tool_calls 并执行
 *   - process / thinking / message 三类消息实时推送
 *   - 管理对话上下文（messages 数组）
 *   - 记录所有工具调用到审计日志
 * 
 * ============================================================
 * 消息推送体系（v3.1 items 数组）
 * ============================================================
 * 
 * 面向用户的消息统一通过三个工具发送：send_progress（中途汇报）/ send_media（媒体卡片）/ send_final_reply（最终回复）✓
 *   { msgType, items: [{ content, caption, text }, ...] }
 * 
 * msgType 取值：
 *   'process'  → 工具调用进度（实时推送，不存储）
 *   'thinking' → LLM 思考过程（实时推送，不存储）
 *   'message'  → 最终文本回复（推送 + 存储）
 *   'image' / 'file' / 'video' / 'voice' / 'link' / 'location' / 'payment' / 'order' → 媒体/卡片消息
 * 
 * 消息 ID 统一由发送工具生成（crypto.randomUUID()），
 * sendFinalReply 拿到 messageid 后传入 sessionManager.appendMessage 存储，
 * 确保推送（IPC）和存储（会话文件）使用同一个 id。
 * 
 * ============================================================
 * Function Calling 流程（唯一路径）
 * ============================================================
 * 
 *   1. buildToolDefinitions()
 *      - 从 MCP 获取工具列表
 *      - ≤ 50 个 → 构建 OpenAI 格式 tools 数组传给 API
 *      - > 50 个 → 取前 50 个，其余靠 search_tools 发现
 * 
 *   2. modelManager.generate(messages, tools)
 *      - tools 透传给 adapter
 *      - adapter 根据模型协议转换格式（Claude/Gemini 内部转换）
 * 
 *   3. LLM 返回 response.tool_calls
 *      - 统一格式: [{ id, type: "function", function: { name, arguments } }]
 * 
 *   4. 系统解析并执行工具
 *      - process 实时推送进度
 *      - 结果以 tool 角色消息回传
 * 
 *   5. 循环，直到 LLM 调用 send_final_reply
 *      - 最终回复通过 sendFinalReply 推送 + 存储（id 一致）
 * 
 * ============================================================
 * 消息存储策略
 * ============================================================
 * 
 * - 用户消息        → 写入会话文件，缓存等待配对向量化
 * - 助手最终回复     → 写入会话文件（content 存完整的 items JSON），配对向量化
 * - process         → 只推送，不存储
 * - thinking        → 只推送，不存储
 * - 长期记忆        → remember 工具 → memories 表
 * 
 * ============================================================
 * 对话上下文（messages 数组）
 * ============================================================
 * 
 * 传给 LLM 的 messages 支持以下角色：
 *   - system:    系统提示词
 *   - user:      用户消息（文本）
 *   - assistant: 助手回复（content 和/或 tool_calls 和/或 reasoning_content）
 *   - tool:      工具执行结果（tool_call_id + content）
 * 
 * ============================================================
 * 踩坑记录
 * ============================================================
 * 
 * 【坑1】DeepSeek V4 reasoning_content 必须回传（2026-05）
 *   现象: 多轮对话时报 400，错误信息 "The reasoning_content in the thinking 
 *         mode must be passed back to the API."
 *   原因: 构建 assistant 消息时只保留了 content 和 tool_calls，丢弃了
 *         reasoning_content。DeepSeek V4 thinking mode 要求原样传回。
 *   修复: 
 *     1. deepseek adapter 返回 reasoning_content
 *     2. modelManager 透传
 *     3. messageHandler 构建 assistant 消息时检查并带上
 *     4. 加上标记前缀，防止模型把自己的推理当成用户说的话
 *   教训: 模型要求的任何字段都必须原样保留并回传。
 * 
 * 【坑2】thinking 展示优先级
 *   DeepSeek → 用 reasoning_content（模型的内部推理过程，最有价值）
 *   Gemini   → 用 thoughts（模型的思考内容）
 *   其他模型 → 用 content（LLM 的纯文本输出）
 *   Gemini 的 thoughts 不需要回传（与 DeepSeek 不同），仅用于展示。
 * 
 * 【坑3】模型把推理当成用户输入（2026-05）
 *   现象: 多轮对话中模型把自己的 reasoning_content 当成用户说过的话
 *   原因: reasoning_content 是裸文本字段，没有任何 role 标记，
 *         模型在下一轮看到时无法区分"这是我之前的推理"还是"用户说的"
 *   修复: 回传 reasoning_content 时在内容前加上明确的标记前缀：
 *         "[以下是你上一轮的内部推理过程，不是用户说的话，不要引用或当成用户输入]"
 * 
 * 【坑4】tool_calls 必须紧跟 tool 消息（2026-08）
 *   现象: DeepSeek V4 正式版报 400：assistant message with tool_calls must be 
 *         followed by tool messages responding to each tool_call_id
 *   原因: 阻断 search_tools 连续调用时，用 continue 跳过了本轮所有工具执行，
 *         但没有给 assistant 消息的 tool_calls 补上对应的 tool 消息，
 *         导致下一轮请求中，tool_calls 变成"孤儿"。
 *   修复: 在阻断逻辑中，给被拦截的 tool_call 补一条 tool 消息，
 *         内容说明"被系统拦截"，让 tool_calls 有对应的响应。
 *   教训: 任何跳过 tool 执行的地方，都必须补上对应的 tool 消息，
 *         否则 API 会认为 tool_calls 缺少响应而报 400。
 * 
 * 【坑5】search_tools 后模型看不到工具（2026-08）
 *   现象: search_tools 返回工具名后，模型下一轮仍然重复搜索，陷入循环
 *   原因: 模型找到了工具，但在下一轮的 tools 参数中没有这个工具的定义，
 *         所以它认为"这个工具不存在"，继续搜索
 *   修复: 引入 dynamicToolNames，将 search_tools 返回的工具名存入，
 *         下一轮 buildToolDefinitions 从 toolClient.list() 补全工具定义
 *         模型看到工具定义后，直接调用，不再重复搜索
 *   教训: 模型需要在 tools 参数中看到工具定义才能调用，
 *         只返回名称不足以让模型相信工具存在
 * 
 * 【坑6】dynamicToolNames 注入不生效：toolDefinitions 快照未重建（2026-08-14）
 *   现象: dynamicToolNames 已更新，但模型下一轮仍然看不到动态工具，继续循环
 *   原因: buildToolDefinitions() 只在 while 循环外调用一次（const 快照），
 *         循环内每一轮 generate() 使用的都是循环开始前的旧 schema，
 *         dynamicToolNames 更新后没有任何代码重新构建 toolDefinitions，
 *         动态工具注入形同虚设
 *   修复: toolDefinitions 改为 let，在 dynamicToolNames 变化后立即重建
 *         （重建点收敛在 search_tools 分支内，见 2026-08-14 优化记录）
 *   教训: 涉及"下一轮生效"的状态（dynamicToolNames），必须确认 schema 的
 *         构建时机在状态更新之后，而不是在循环外定格
 * 
 * ============================================================
 * 审计日志
 * ============================================================
 * 
 * 位置: /workspace/group/audit/tool_calls.jsonl
 * 每行一条 JSON，字段:
 *   - session_id, tool_name, arguments, result_preview,
 *     elapsed_ms, timestamp, user_query, success
 * 
 * ============================================================
 * 改动记录
 * ============================================================
 * v3.1 (2026-05-12):
 *   - 消息参数改为 items 数组结构，支持一次发送多条同类型消息
 *   - sendFinalReply 存储完整 items JSON 到会话文件
 * 
 * v3.0 (2026-05-11):
 *   - 去掉所有 [TOUSER]/[PROCESS]/[THINKING] 前缀
 *   - sendMessage 拆为 sendProcess / sendThinking / sendFinalReply
 *   - 推送和存储使用同一个 messageid
 *   - 过程/思考 ⇒ sendProcessAndThinking()（内部 ✓）；面向用户 ⇒ send_progress / send_media / send_final_reply ✓
 *   - 前端根据 type 字段分发渲染，不再解析文本前缀
 * 
 * 【2026-08-14 新增】search_tools 连续调用阻断（允许连续2次，第3次阻断）
 *   - 原因：DeepSeek V4 正式版在夜间高负载下 search_tools 循环问题频发
 *   - 规则：允许连续2次 search_tools（语义搜索换query是合理行为），第3次阻断
 *   - 实现：维护 searchToolsStreak 计数器，连续调用时累加，中断后重置为0
 *   - 阻断行为：本轮 search_tools 不执行，将上次原始搜索结果完整注入系统消息
 *   - 系统消息格式：使用 --- 分隔线 + 大写标题，与现有提示词风格一致
 *   - 目标：保留语义搜索灵活性，同时阻断真正的无限循环
 * 
 * 【2026-08-14 修复】阻断 search_tools 时补 tool 消息
 *   - 原因：continue 跳过执行后，tool_calls 变成孤儿，导致 API 报 400
 *   - 修复：在阻断时给被拦截的 tool_call 补一条 tool 消息，
 *         内容包含拦截原因和上一次搜索结果
 *   - 效果：tool_calls 始终有对应的 tool 响应，API 校验通过
 * 
 * 【2026-08-14 新增】动态工具注入（dynamicToolNames）
 *   - 原因：search_tools 返回工具名后，模型在下一轮看不到工具定义，
 *         导致重复搜索
 *   - 机制：将 search_tools 返回的工具名存入 dynamicToolNames，
 *         下一轮 buildToolDefinitions 自动从 toolClient.list() 补全定义
 *   - 效果：模型在下一轮直接看到工具定义，不再重复搜索
 *   - 生命周期：每次 handleUserMessage 开始时重置为 []，
 *         每次 search_tools 正常执行时更新，会话结束时清空
 *   - 附带：动态工具过滤核心工具（已在 schema 中，避免重复定义）
 * 
 * 【2026-08-14 修复】动态工具注入失效（toolDefinitions 快照 bug）
 *   - 原因：toolDefinitions 只在循环外构建一次（const 快照），
 *         dynamicToolNames 更新后 schema 不刷新，注入完全不生效
 *   - 修复：toolDefinitions 改为 let，循环内每轮 generate() 前重建一次
 *   - 效果：search_tools 注入的工具定义在下一轮真正进入 API schema
 *   - 附带：阻断消息中连续次数改为动态显示（不再硬编码 3）
 * 
 * 【2026-08-14 优化】动态工具重建时机：从"每轮重建"改为"仅变化时重建"
 *   - 原因：每轮 generate() 前都调 toolClient.list() 是浪费——
 *         核心 11 个工具是静态的，只有 dynamicToolNames 变化 schema 才需要变，
 *         而 dynamicToolNames 只在 search_tools 执行后可能变化
 *   - 方案：重建点收敛到 search_tools 分支内：
 *         1. search_tools 执行后先计算新工具名列表（去重 + 过滤核心工具）
 *         2. 用 sameToolNames 与当前 dynamicToolNames 比较（无视顺序）
 *         3. 有变化（增/删/清空）→ 更新 dynamicToolNames + 立即重建 toolDefinitions
 *         4. 无变化 → 跳过重建，省掉一次 toolClient.list() 调用
 *   - 关键：任何变化都重建，包括清空（搜索结果为空时要把已注入工具移除，
 *         同样是 schema 变化，必须重建让模型看到工具已被移除）
 *   - 效果：未调用 search_tools 的轮次零 MCP list 调用；
 *         调用了但结果与上次一致也零调用；只有真正变化才重建
 * 
 * 【2026-10-04 修复】取消 / 报错后心跳不停 → 容器永不回收
 *   - 现象：点停止后容器仍每 5 分钟打一次 status:'busy' 心跳。
 *     实测（真机日志）：22:04:59 取消，22:09:47 / 22:14:47 心跳仍在。
 *   - 原因：stopHeartbeat() 只挂在三个"特定出口"上（sendFinalReply 的 finally、
 *     sendFinalReply 的取消丢弃分支、catch 里的取消分支）。而"工具执行中取消"
 *     走的是 while 的 !isCancelled() 变假 → 正常退出，这三个出口一个都走不到；
 *     错误路径的 return 同样没人停。起心跳在 handleUserMessage 开头、停心跳散在
 *     中间，两者不配对 → 出口一多就漏。
 *   - 后果：心跳间隔 5 分钟 < 服务端 idleTimer 的 6 分钟阈值 →
 *     空闲回收永远到不了点 → 容器永不回收（每个会话一个，持续累积）。
 *   - 修复：
 *     1) handleUserMessage 用 try/finally 与 startHeartbeat() 配对：try 从函数
 *        第一行开始，整个回合无论怎么结束（正常 / 取消两条路 / 报错 / 到最大轮次 /
 *        将来新增的 return）都由 finally 无条件停心跳。正文抽到 runTurn()，一行未改
 *        （内部 return 只返回 runTurn，外层 finally 依然执行）。
 *     2) requestCancel() 里即时停心跳：它是所有取消的唯一入口（cancelled = true
 *        全文件只此一处），取消一到就停 —— 即使 agent 正卡在长工具调用里，
 *        也不等它退到收尾。
 *     3) 删掉 sendFinalReply 的 finally 与 catch 取消分支里的 stopHeartbeat()：
 *        已由上面两处覆盖，避免"多个出口各自记得停"这种漏法。
 *     4) 停心跳的日志收敛到 stopHeartbeat() 内部、并放在 if 里面：
 *        只在真的停掉一个活动心跳时才打 —— 日志不说谎。
 *        排查「心跳漏停」时：看到这行 = 当时确实有心跳被停掉；
 *        没看到 = 当时没有活动心跳。不再依赖各调用点自己记得打日志。
 *   - 效果：心跳生命周期收敛为【1 起 + 2 停（1 即时 + 1 兜底）】，架构上不可能再漏。
 * 
 * 【2026-10-04 调优】心跳间隔 5 分钟 → 30 秒（配合服务端 空闲 6 分钟 → 1 分钟）
 *   - 目的：空闲容器少占内存。原来回合结束后要等 6 分钟才回收，
 *     现在 1 分钟就通知容器自己关（服务端 IDLE_TIMEOUT，见 server 侧 src/config.ts）。
 *   - 为什么 30 秒够：心跳只用于覆盖"静默的长工具调用"——喂服务端硬超时的
 *     resetTimeout，以及 idleTimer.reset()。30 秒覆盖更细，代价是日志更密。
 *   - 约束：busy 心跳也会调 idleTimer.reset()，所以【心跳间隔必须 < 空闲阈值】——
 *     30 秒 < 1 分钟 ✓ 成立。反过来说，间隔越小，"心跳漏停"的后果来得越快，
 *     所以上面那条【1 起 + 2 停】的配对修复是这次调优的前提。
 *   - 硬超时不受影响：timeoutMs = max(CONTAINER_TIMEOUT, IDLE_TIMEOUT + 30s)，
 *     服务端 CONTAINER_TIMEOUT 为 2 分钟 → 通知后仍留 1 分钟宽限才强杀。
 * ============================================================
 */

import fs from 'fs-extra';
import * as modelManager from './modelManager.js';
import * as sessionManager from './sessionManager.js';
import * as traceManager from './traceManager.js';
import { config } from '../builtin/utils/config.js';
import { sendProcessAndThinking } from '../builtin/utils/internalPush.js';
import { info, error } from '../builtin/utils/logger.js';
import { OUTPUT_START_MARKER, OUTPUT_END_MARKER, AUDIT_DIR, getAuditFile, initSystemPrompt, CORE_TOOLS, CORE_SKILLS, MEDIA_DIR} from '../builtin/utils/constants.js';
import { formatLocalDateTime, getCurrentTimezone } from '../builtin/utils/timezone.js';
import { setUserLocation, getUserLocation } from '../builtin/utils/userLocation.js';
import { setUserDevice, getUserDevice } from '../builtin/utils/userDevice.js';
import { SendMessageParams } from '../builtin/utils/types.js';

// ============================================================
// 回合取消状态（原来单独放在 cancelState.ts，只有这里和 index.ts 两处用，
// 而 index.ts 本来就 import 本模块 → 直接并进来，少一个文件、少一层跳转）
//
// 分工：
//   - index.ts 的 IPC 轮询读到 { type:'stop' } → requestCancel() 置位
//     （轮询与回合处理已解耦，所以回合运行期间也能读到）
//   - 本模块的回合循环每轮检查 isCancelled()
//   - 新回合开始前 index.ts 调 resetCancel() 清零
//
// 说明：只是一个内存标志，不杀进程（容器常驻）；取消是"尽力而为"，
//       若取消时已经产出了回复，以回复为准。
//
// 【cancel 优化】取消从"下一个检查点才生效"升级为"到达即掐断"：
//   requestCancel() 会立刻 abort 在飞的模型 HTTP 请求，并把取消映射成
//   专用错误 LlmCancelledError（不重试、不写 retrying 标记、不报 error）。
// ============================================================

/** 当前回合是否已被请求取消 */
let cancelled = false;

/**
 * 当前在飞的模型请求控制器（空闲时为 null）。
 *
 * 每次尝试开始前新建，尝试结束后清空；清空时只在"还是自己"时才清，
 * 避免并发场景下误清掉别的请求。
 */
let currentModelAbort: AbortController | null = null;

/**
 * 用户取消专用错误
 *
 * 它不是"LLM 错误"：不重试、不写 retrying 标记、不走错误兜底，
 * 只用来把"取消"从普通异常里区分出来，让回合安静结束。
 */
export class LlmCancelledError extends Error {
    constructor() {
        super('LLM request cancelled by user');
        this.name = 'LlmCancelledError';
    }
}

/**
 * 立刻掐断在飞的模型请求（若存在）
 *
 * 永不抛异常：取消路径在任何状态下都必须能安全走完。
 */
function abortInflightModelCall(): void {
    try {
        const controller = currentModelAbort;
        currentModelAbort = null;
        if (controller && !controller.signal.aborted) {
            controller.abort();
        }
    } catch {
        // Never throw from the cancel path
    }
}

/** 清空在飞请求标记（成功/失败/取消三种正常结束都要调用，避免泄漏） */
function clearInflightModelCall(): void {
    currentModelAbort = null;
}

/**
 * 判断异常是否代表"用户取消"
 *
 * 命中顺序：本模块的取消错误 → axios CanceledError（code/name）→ 文本关键词。
 * 必须在 classifyLlmError() 之前判定，否则取消会被归类成 NETWORK_ERROR 之类。
 */
function isLlmCancelledError(err: unknown): boolean {
    if (err instanceof LlmCancelledError) return true;
    const e: any = err;
    if (e?.code === 'ERR_CANCELED') return true;
    if (e?.name === 'CanceledError') return true;
    // 【刻意不做 message 关键词匹配】
    //   requestCancel() 是"先置标志、后 abort"，所以用户取消时 isCancelled() 必然为真，
    //   这里只需识别 axios 的取消错误即可。若再加 "canceled/aborted" 文案匹配，
    //   真实网络中断（Node ECONNRESET 的 message 就是 "aborted"）会被误判成用户取消
    //   → 不重试、还上报 cancelled，用户会莫名其妙看到"已停止"。
    return false;
}

/** 请求取消当前回合：置位标志 + 立刻掐断在飞的模型请求 */
export function requestCancel(): void {
    cancelled = true;
    // 【修复】取消一到就停心跳。
    //   requestCancel() 是所有取消的唯一入口 —— cancelled = true 全文件只在这里，
    //   所以"模型在飞 → abort 抛异常"与"工具执行中取消 → 循环条件变假正常退出"
    //   两条路都必然经过这里，放这一处即可全覆盖。
    //   原来只有 catch 里那条会停：另一条正常退出走不到 →
    //   setInterval 按固定间隔一直响 → 服务端 idleTimer 被续命 → 容器永不回收。
    stopHeartbeat();
    abortInflightModelCall();
    // 工具正在 await（如邀请码授权无限等）时也立刻解掉：结果会丢弃，不送模型。
    try {
        if (toolClient && typeof toolClient.cancelPending === 'function') toolClient.cancelPending();
    } catch (err) {
        error('Failed to cancel pending tool calls:', err);
    }
    info('🛑 Cancel requested: in-flight model call aborted');
}

/** 当前回合是否已被取消 */
export function isCancelled(): boolean {
    return cancelled;
}

/** 清除取消标志（新回合开始前调用） */
export function resetCancel(): void {
    cancelled = false;
}

const IMG_MAX_COUNT = 600;
const IMG_MAX_BYTES = 32 * 1024 * 1024;
const IMG_BODY_MAX_BYTES = 48 * 1024 * 1024;

function buildImageBlocks(allItems: any[]): any[] {
    const text = allItems.map((it: any) => String(it?.text ?? '')).filter(Boolean).join('\n');
    const blocks: any[] = [];
    let bytes = 0;

    if (text) {
        blocks.push({ type: 'text', text });
        bytes += Buffer.byteLength(text, 'utf8');
    }

    let taken = 0, skipped = 0;
    for (const it of allItems) {
        const name = String((it as any)?.content ?? '');
        if (!/\.(jpe?g|png|gif|webp)$/i.test(name)) continue;            // 格式
        if (taken >= IMG_MAX_COUNT) { skipped++; continue; }              // 张数 600
        let buf: Buffer;
        try { buf = fs.readFileSync(MEDIA_DIR + '/' + name); } catch { skipped++; continue; }
        if (buf.length > IMG_MAX_BYTES) { skipped++; continue; }          // 单图 32MiB
        const b64 = buf.toString('base64');
        if (bytes + b64.length > IMG_BODY_MAX_BYTES) { skipped++; break; } // 请求体 48MiB
        bytes += b64.length;
        const mt = /\.png$/i.test(name) ? 'image/png'
                 : /\.gif$/i.test(name) ? 'image/gif'
                 : /\.webp$/i.test(name) ? 'image/webp'
                 : 'image/jpeg';
        blocks.push({ type: 'image', source: { type: 'base64', media_type: mt, data: b64 } });
        taken++;
    }

    info(`image turn: built ${taken} image(s), skipped ${skipped}, body ${bytes} bytes`);
    return blocks;
}

// ============================================================
// 常量
// ============================================================

/** 单次对话最大工具调用轮次，防止无限循环 */
const MAX_TURNS = config.maxTurns;

/** 工具数量阈值：超过此数量不列完整列表，引导使用 search_tools 工具 */
//const TOOL_THRESHOLD = 50;

/** Skills 数量阈值：超过此数量不列完整列表，引导使用 search_skills 工具 */
//const SKILL_THRESHOLD = 50;

/**连续思考提醒 */
const THINKING_TURNS = 3;

/**最大返回聊天记录（注入模型的历史条数上限；2026-10 从 200 调到 100）*/
const MAX_RETURN_CHAT_RECORDS = 100;

// ============================================================
// 全局状态
// ============================================================

/** MCP 工具客户端，用于调用 Agent 工具 */
let toolClient: any = null;

/** 当前轮次的用户原始查询，用于审计日志 */
let currentUserQuery = '';

// ============================================================
// 工具客户端注入
// ============================================================

/**
 * 注入 MCP 工具客户端
 * 在 index.ts 中初始化 MCP 后调用
 */
export function setToolClient(client: any) {
    toolClient = client;
}

/**
 * 设置当前用户查询（用于审计日志记录）
 */
function setCurrentUserQuery(query: string) {
    currentUserQuery = query;
}

// ============================================================
// 工具调用（带审计日志）
// ============================================================

/**
 * 调用 MCP 工具并记录审计日志
 * 
 * @param toolName - 工具名称
 * @param args - 工具参数
 * @returns 工具执行结果
 */
async function callTool(toolName: string, args: any) {
    if (!toolClient) {
        error('Tool client not initialized');
        return null;
    }

    const startTime = Date.now();
    let success = true;
    let result: any = null;

    try {
        result = await toolClient.call(toolName, args);
         // 解包 MCP 协议格式 { content: [{ type: 'text', text: '...' }] }
         if (result?.content?.[0]?.text) {
            try {
                result = JSON.parse(result.content[0].text);
            } catch {}
        }
        return result;
    } catch (err) {
        success = false;
        result = { error: err instanceof Error ? err.message : String(err) };
        throw err;
    } finally {
        // ============================================================
        // 无论成功或失败，都写入审计日志
        // ============================================================
        try {
            fs.ensureDirSync(AUDIT_DIR);

            const sessionId = await sessionManager.getCurrentSessionId();
            const elapsedMs = Date.now() - startTime;

            // 截断结果预览，防止日志过大
            let resultPreview = '';
            if (result) {
                const resultStr = typeof result === 'string' ? result : JSON.stringify(result);
                resultPreview = resultStr.slice(0, 1000);
                if (resultStr.length > 1000) resultPreview += '...';
            }

            const auditEntry = {
                session_id: sessionId || 'unknown',
                tool_name: toolName,
                arguments: args,
                result_preview: resultPreview,
                elapsed_ms: elapsedMs,
                timestamp: Date.now(),
                user_query: currentUserQuery?.slice(0, 200) || '',
                success: success && result?.error === undefined
            };

            fs.appendFileSync(getAuditFile(), JSON.stringify(auditEntry) + '\n');
        } catch (auditErr) {
            error('Failed to write audit log:', auditErr);
        }
    }
}

// ============================================================
// 工具定义构建（Function Calling）
// ============================================================

/**
 * 动态工具名称列表
 * 
 * 【2026-08-14 新增】用于存储 search_tools 返回的工具名，
 * 这些工具名会在下一轮被 buildToolDefinitions 自动补全为完整定义。
 * 
 * 生命周期：
 *   - 每次 handleUserMessage 开始时重置为 []
 *   - 每次 search_tools 正常执行时，将结果中的工具名存入
 *   - handleUserMessage 结束时自动清空
 */
let dynamicToolNames: string[] = [];

/**
 * 比较两个工具名数组是否一致（无视顺序）
 * 
 * 【2026-08-14 优化】用于判断 search_tools 执行后 dynamicToolNames 是否有变化。
 * dynamicToolNames 来自 Set 去重，顺序不保证稳定，因此用集合语义比较：
 *   1. 长度不同 → 一定变化
 *   2. 长度相同 → 逐元素校验是否都在对方集合中
 * 
 * 注意：这里是"任何变化都算变化"（增、删、清空都算），
 * 不是"只要非空就重建"——即使搜索结果为空（清空 dynamicToolNames），
 * 只要与当前值不同，也必须重建 schema，让模型看到动态工具已被移除。
 * 
 * @param a - 当前 dynamicToolNames
 * @param b - search_tools 返回的新工具名列表
 * @returns true = 两者内容一致（无需重建）；false = 有变化（需要重建）
 */
function sameToolNames(a: string[], b: string[]): boolean {
    if (a.length !== b.length) return false;
    const setB = new Set(b);
    return a.every((name) => setB.has(name));
}

/**
 * 从 MCP 服务器获取工具列表，构建 OpenAI Function Calling 格式的工具定义
 * 
 * 超过 TOOL_THRESHOLD（50个）时只传前 50 个给 API，
 * 其余工具通过 search_tools 语义搜索发现。
 */
// async function buildToolDefinitions(): Promise<any[]> {
//     if (!toolClient) return [];

//     try {
//         const tools = await toolClient.list();
//         if (!tools || tools.length === 0) return [];

//         // 超过阈值只传前 50 个，其余靠 search_tools 发现
//         const limitedTools = tools.slice(0, TOOL_THRESHOLD);

//         return limitedTools.map((tool: any) => ({
//             type: 'function',
//             function: {
//                 name: tool.name,
//                 description: tool.description || '',
//                 parameters: tool.inputSchema || {
//                     type: 'object',
//                     properties: {}
//                 }
//             }
//         }));
//     } catch {
//         error('Failed to build tool definitions');
//         return [];
//     }
// }

async function buildToolDefinitions(): Promise<any[]> {
    if (!toolClient) return [];
    try {
        const tools = await toolClient.list();
        if (!tools || tools.length === 0) return [];

        // ============================================================
        // 1. coreTools：固定工具，始终存在
        // ============================================================
        const coreToolDefs = tools
            .filter((t : any) => CORE_TOOLS.includes(t.name))
            .map((tool: any) => ({
                type: 'function',
                function: {
                    name: tool.name,
                    description: tool.description || '',
                    parameters: tool.inputSchema || { type: 'object', properties: {} }
                }
            }));

        // ============================================================
        // 2. dynamicTools：由 search_tools 触发的动态工具
        //    从 toolClient.list() 中补全完整定义
        //    过滤核心工具（已在 schema 中，避免重复定义）
        // ============================================================
        const dynamicToolDefs = tools
            .filter((t: any) => dynamicToolNames.includes(t.name) && !CORE_TOOLS.includes(t.name))
            .map((tool: any) => ({
                type: 'function',
                function: {
                    name: tool.name,
                    description: tool.description || '',
                    parameters: tool.inputSchema || { type: 'object', properties: {} }
                }
            }));

        const result = [...coreToolDefs, ...dynamicToolDefs];
        info(`[buildToolDefinitions] core: ${coreToolDefs.length}, dynamic: ${dynamicToolDefs.length}, total: ${result.length}`);
        return result;
    } catch {
        error('Failed to build tool definitions');
        return [];
    }
}


// ============================================================
// 系统提示词
// ============================================================

/**
 * 构建完整的系统提示词
 * 
 * 包含：
 *   - 当前时间（本地时区）
 *   - 可用 Skills 列表
 *   - 核心规则（来自 initSystemPrompt）
 */
async function getSystemPrompt(): Promise<string> {
    // 获取 Skills 列表
    let skills: any[] = [];
    try {
        const { getAllSkillsMetadata } = await import('./skillManager.js');
        skills = getAllSkillsMetadata();
    } catch (err) {
        error('Failed to load skills:', err);
    }

    // 构建 Skills 列表
    let skillsSection = '';

    if (skills.length > 0) {
        const coreSkills = skills.filter((s: any) => CORE_SKILLS.includes(s.name));
        skillsSection = `\n## AVAILABLE SKILLS ##\n\n${skills.length} skills total, ${coreSkills.length} core skills list below. Call tool: search_skills to find other skills if you need.\n\n`;
        for (const skill of coreSkills) {
            skillsSection += `- **${skill.name}**: ${skill.description || 'No description'}\n`;
        }
        skillsSection += `\nFor all other skills, use search_skills with a description of what you need.\n`;
    }

    // 获取 tools 数量
    let toolsSection = '';

    try {
        const tools = await toolClient.list();
        toolsSection = `\n## AVAILABLE TOOLS ##\n\n${tools.length} tools total, ${CORE_TOOLS.length} core tools have already been listed above. For all other tools, use search_tools with a description of what you need.\n`;
    } catch {
        // fail silently, non-critical
    }

    // 获取当前本地时间
    const now = formatLocalDateTime();
    const tz = getCurrentTimezone();
    const offset = -new Date().getTimezoneOffset() / 60;
    const sign = offset >= 0 ? '+' : '';
    const systemPrompt = `[SYSTEM PROMPT]: You are the Agent running on RClaw.
  THE CURRENT TIME IS ${now} (${tz} ${sign}${offset}).
  THE CURRENT LOCATION OF USER IS ${getUserLocation()}.
  THE CURRENT DEVICE OF USER IS ${getUserDevice()}.
  ${skillsSection}${toolsSection}${initSystemPrompt}`
    // 拼接完整的系统提示词
    return systemPrompt;
}

let heartbeat: ReturnType<typeof setInterval> | null = null;

/** 开始心跳：每 30 秒通知主程序容器仍在工作 */
function startHeartbeat() {
    // 立即发一次心跳，让主程序知道容器已启动
    process.stdout.write(`${OUTPUT_START_MARKER}{"status":"busy"}${OUTPUT_END_MARKER}\n`);
    // 然后每 30 秒发一次（必须 < 服务端硬超时，用于覆盖「静默的长工具调用」）
    heartbeat = setInterval(() => {
        process.stdout.write(`${OUTPUT_START_MARKER}{"status":"busy"}${OUTPUT_END_MARKER}\n`);
    }, 30 * 1000);
}

function stopHeartbeat() {
    if (heartbeat) {
        clearInterval(heartbeat);
        heartbeat = null;
        // 【日志位置】放在 if 里面：只在【真的停掉一个活动心跳】时才打 —— 日志不说谎。
        //   排查「心跳漏停」时：看到这行 = 当时确实有心跳被停掉；
        //   没看到 = 当时没有活动心跳（而不是"停了一次空转"）。
        //   放在外面会打出假的「Heartbeat stopped」，反而误导排查。
        info('📨 Heartbeat stopped');
    }
}

// ============================================================
// 消息发送（v3.1 结构化 + items 数组）
// ============================================================

/**
 * 推送 process 消息（工具调用进度）
 * 
 * 只写入 IPC 文件用于实时展示，不存储到会话文件。
 * 
 * @param content - 进度描述文本
 */
async function sendProcess(content: string) {
    try {
        await sendProcessAndThinking('process', content, traceManager.getTurnId() || undefined);
        info(`[PROCESS] ${content.substring(0, 100)}...`);
    } catch (err) {
        error('❌ sendProcess failed:', err);
    }
}

/**
 * 推送 thinking 消息（LLM 思考过程）
 * 
 * 只写入 IPC 文件用于实时展示，不存储到会话文件。
 * 
 * @param content - 思考内容文本
 */
async function sendThinking(content: string) {
    try {
        // ★ 推送什么就记什么（原样入库）★
        traceManager.record(content, 'thinking');
        await sendProcessAndThinking('thinking', content, traceManager.getTurnId() || undefined);
        info(`[THINKING] ${content.substring(0, 100)}...`);
    } catch (err) {
        error('❌ sendThinking failed:', err);
    }
}

/**
 * 发送最终回复（所有面向用户的消息类型）
 * 
 * 流程：
 *   1. 调用 send_final_reply 工具写入 IPC 文件，拿到工具生成的唯一 messageid
 *   2. 用同一个 messageid 调用 sessionManager.appendMessage 存储到会话文件
 *   3. 推送（IPC）和存储（会话文件）的 id 一致，前端去重只需要用 id 字段
 * 
 * @param args - { msgType, items: [{ content, caption?, text? }] }
 */
/** 上一次发送失败的原因（推给 agent 用 ✓） */
let lastSendError = '';

async function sendFinalReply(args: { msgType: string; items: Array<{ content: string; caption?: string; text?: string }> }): Promise<boolean> {
    // 【修复】模型调用期间用户点了停止 → 这一轮的回复已经没意义，丢弃不发送。
    // 以前只在回合边界检查取消，导致"点了停止，过一会儿仍然收到一条回复"
    // （实测 22:45:24 的回合在 22:45:26 被取消，22:46:17 还是把回复发了出去）。
    if (isCancelled()) {
        info('⏹ Turn cancelled: dropping this reply (not sent, not stored)');
        // 心跳不在这里停：取消由 requestCancel() 即时停，回合出口由 handleUserMessage
        // 的 finally 统一兜底。这里只是"丢掉这条已经没意义的回复"。
        return false;
    }
    try {
        // 1. 写入 IPC 文件，拿到消息唯一 ID
        // ★最终回复走 send_final_reply★（只传 items ✓ 类型内部固定 message ✓）
        const result = await callTool('send_final_reply', { items: args.items });
        const msgId = result?.messageid;

        // 工具没写 IPC（参数/路径检查没过 ✓）或没返回 id ⇒ 发送失败 ✓
        if (!msgId) {
            error('❌ sendFinalReply: messageid not found', result);
            lastSendError = result?.error || result?.message || 'send_final_reply failed';
            return false;
        }

        // 2. 用同一个 ID 存储到会话文件（content 存完整的 items JSON 数组）
        const content = JSON.stringify(args.items);
        await sessionManager.appendMessage({
            id: msgId,
            role: 'assistant',
            content: content,
            type: args.msgType,
            timestamp: Date.now()
        });

        info(`✅ Final reply sent: ${content.substring(0, 100)}...`);
        lastSendError = '';

        // ★ 最终回复（推送 + 落会话文件）成功了 → 这一轮完成 ★
        //   对应 runTurn 里的 hasSentMessage；被打断时这里根本不会走到
        traceManager.markDone();
        return true;
    } catch (err) {
        error('❌ sendFinalReply unsuccessful:', err);
        lastSendError = String((err as any)?.message || err);
        return false;
    }
    // 心跳不在这里停：回合出口统一由 handleUserMessage 的 finally 兜底
}

// ============================================================
// LLM 调用重试（按错误文本分类）
// ============================================================
//
// 适配器抛出的错误文本里带状态码，形如：
//   DeepSeek API 错误 [402]: Insufficient Balance
//   DeepSeek 请求超时: ...
//   DeepSeek 网络错误: ...
//   DeepSeek API 返回格式异常，未找到 choices
//
// 这里只做两件事：
//   1. classifyLlmError()：把错误文本归类成「失败码 + 重试计划」
//   2. generateWithRetry()：值得重试的按退避表重试；每次重试前先向 stdout
//      打一条 status:'retrying' 状态标记（主程序据此落库并推给手机），打完再 sleep
//
// 不可重试的错误（额度不足 / 鉴权失败 / 上下文超长 / 400 / 404 / 422 / 未知）
// 一次都不试，直接把原始异常抛给调用方去透传。
// ============================================================

/** 失败码 + 重试计划 */
interface LlmRetryPlan {
    /** 失败码（随错误一起透传给主程序/前端） */
    code: string;
    /** 最多尝试次数（含第一次调用） */
    maxAttempts: number;
    /** 退避表：delays[i] = 第 i+1 次重试前的等待毫秒数 */
    delays: number[];
}

/**
 * 从错误文本里解析 Retry-After 秒数（RATE_LIMITED 优先使用）
 *
 * 适配器把响应体塞进错误文本里，服务端若带了 Retry-After 就能被这里抓到。
 * 上限 60s：避免异常大的 Retry-After 把一整个回合卡住。
 *
 * @param text - 原始错误文本
 * @returns 毫秒数；解析不到返回 null
 */
function parseRetryAfterMs(text: string): number | null {
    const m = /retry[-_ ]?after["'\s:=]*(\d+(?:\.\d+)?)/i.exec(text || '');
    if (!m) return null;
    const seconds = Number(m[1]);
    if (!isFinite(seconds) || seconds <= 0) return null;
    return Math.min(Math.round(seconds * 1000), 60_000);
}

/**
 * 把 LLM 错误文本归类成失败码 + 重试计划
 *
 * 判定全部基于错误文本关键词（不区分大小写），命中即返回。
 * 不可重试的类别先判（它们带的状态码不会被后面的关键词误伤）。
 *
 * @param text - 原始错误文本
 * @returns 失败码 + 最多尝试次数 + 退避表
 */
export function classifyLlmError(text: string): LlmRetryPlan {
    const raw = text || '';
    const lower = raw.toLowerCase();
    const has = (...keys: string[]) =>
        keys.some((k) => lower.includes(k.toLowerCase()));

    // ---------------- 不可重试：一次都不试，直接失败 ----------------
    if (has('[402]', 'insufficient balance', 'quota', 'billing', '欠费', '额度')) {
        return { code: 'INSUFFICIENT_BALANCE', maxAttempts: 1, delays: [] };
    }
    if (has('[401]', '[403]', 'invalid api key', '鉴权')) {
        return { code: 'AUTH_FAILED', maxAttempts: 1, delays: [] };
    }
    if (has('context length', 'too many tokens', '上下文')) {
        return { code: 'CONTEXT_OVERFLOW', maxAttempts: 1, delays: [] };
    }
    if (has('[400]', '[422]', '[404]', 'model not found')) {
        return { code: 'AGENT_ERROR', maxAttempts: 1, delays: [] };
    }

    // ---------------- 可重试 ----------------
    // 限流：错误文本里能解析出 Retry-After 秒数时优先用它
    if (has('[429]', 'rate limit', 'too many requests')) {
        const hinted = parseRetryAfterMs(raw);
        return {
            code: 'RATE_LIMITED',
            maxAttempts: 4,
            delays: hinted != null ? [hinted, hinted, hinted] : [2000, 5000, 10000, 20000],
        };
    }

    // 服务端 5xx：认【所有】5xx（含 Cloudflare 520-527、Anthropic 529 overloaded），
    // 专属失败码 SERVER_ERROR —— 这样用户看到的是人话，而不是原始英文报错。
    // 位置在 4xx 那几档之后：402/401/400 等客户端错误先判定，绝不被抢走。
    if (/\[5\d{2}\]/.test(lower) || has('service unavailable', 'bad gateway', 'gateway timeout', 'overloaded')) {
        return { code: 'SERVER_ERROR', maxAttempts: 4, delays: [1000, 2000, 4000, 8000] };
    }

    if (has('网络错误', 'econnrefused', 'econnreset', 'enotfound', 'eai_again', 'socket')) {
        return { code: 'NETWORK_ERROR', maxAttempts: 5, delays: [1000, 2000, 4000, 8000, 16000] };
    }

    if (has('请求超时', 'econnaborted', 'etimedout', 'timeout')) {
        return { code: 'TIMEOUT', maxAttempts: 3, delays: [2000, 5000, 10000] };
    }

    // ---------------- 其余未知：不重试 ----------------
    return { code: 'AGENT_ERROR', maxAttempts: 1, delays: [] };
}

/**
 * Sleep in slices so a cancel request can interrupt the backoff wait.
 *
 * Checks isCancelled() before every slice and after the last one; throws
 * LlmCancelledError immediately instead of waiting out the whole delay.
 */
const CANCEL_POLL_SLICE_MS = 200;

async function sleepWithCancel(delayMs: number): Promise<void> {
    let remaining = delayMs;

    while (remaining > 0) {
        if (isCancelled()) {
            throw new LlmCancelledError();
        }
        const slice = Math.min(CANCEL_POLL_SLICE_MS, remaining);
        await new Promise((resolve) => setTimeout(resolve, slice));
        remaining -= slice;
    }

    if (isCancelled()) {
        throw new LlmCancelledError();
    }
}

/** 空响应（soft failure）最多重试次数：只给 1 次机会 */
const EMPTY_RESPONSE_RETRY_MAX = 1;

/** 空响应重试前的等待毫秒数（走 sleepWithCancel，取消可立刻打断） */
const EMPTY_RESPONSE_RETRY_DELAY_MS = 500;

/**
 * 判断是否"空响应"（软失败）：既没有正文，也没有 tool_calls
 *
 * 这不是异常，但回合循环拿到它之后无事可做，最终只会以 no_content 收场，
 * 所以按软失败处理：重试一次（见 generateWithRetry）。
 */
function isEmptyResponse(result: any): boolean {
    return (
        String(result?.content || '').trim() === '' &&
        (!result?.tool_calls || result.tool_calls.length === 0)
    );
}

/**
 * 带重试的模型调用
 *
 * 每次重试前先打 status:'retrying' 状态标记（attempt 从 1 开始，
 * 表示即将进行的重试序号 = 第 attempt 次重试），打完再 sleep 退避。
 * 全部尝试失败后抛出【原始异常】，由调用方负责透传（不要在这里吞掉）。
 *
 * 【空响应重试】模型返回"没有正文也没有 tool_calls"时算软失败：
 * 最多重试 EMPTY_RESPONSE_RETRY_MAX 次（failureCode: EMPTY_RESPONSE）。
 * 重试后仍为空则【原样返回】，不抛异常 —— 让上层照旧走 no_content。
 *
 * 【cancel 优化】每次尝试都会 new 一个 AbortController 并登记为"在飞的请求"，
 * signal 一路透传给适配器；requestCancel() 到达时立刻 abort，
 * 取消被识别为 LlmCancelledError（在 classifyLlmError 之前判定，绝不重试），
 * 空响应重试与异常重试共用这套登记/清理逻辑，且取消优先。
 *
 * @param messages - 对话消息数组
 * @param tools - 工具定义数组
 * @returns 模型返回结果
 */
async function generateWithRetry(messages: any[], tools?: any[]): Promise<any> {
    let retryIndex = 0;
    let emptyResponseRetries = 0;

    while (true) {
        // Cancel wins: never start a new model request after a stop was requested
        if (isCancelled()) {
            throw new LlmCancelledError();
        }

        // Register this attempt as "the in-flight request" so requestCancel()
        // can abort it the moment the stop signal arrives.
        const controller = new AbortController();
        currentModelAbort = controller;

        let result: any;
        try {
            result = await modelManager.generate(messages, tools, controller.signal);
        } catch (err) {
            // Attempt finished (failed): clear the registration only if it is still ours
            if (currentModelAbort === controller) {
                currentModelAbort = null;
            }

            // Cancellation check MUST come before classifyLlmError(): a cancel is
            // not an LLM failure, so it must not be classified, retried or reported.
            if (isCancelled() || isLlmCancelledError(err)) {
                throw new LlmCancelledError();
            }

            const rawError = err instanceof Error ? err.message : String(err);
            const plan = classifyLlmError(rawError);
            const attempt = retryIndex + 1;   // 即将进行的重试序号（1-based）

            // 不可重试 / 已用完全部尝试 → 抛出原始异常
            if (plan.maxAttempts <= 1 || attempt >= plan.maxAttempts) {
                throw err;
            }

            let delayMs = plan.delays[retryIndex] ?? plan.delays[plan.delays.length - 1] ?? 0;
            // 网络错误退避封顶 20s，并加 0~300ms 抖动（避免多条重试同时打上来）
            if (plan.code === 'NETWORK_ERROR') {
                delayMs = Math.min(delayMs, 20000) + Math.floor(Math.random() * 300);
            }

            process.stdout.write(
                `${OUTPUT_START_MARKER}${JSON.stringify({
                    status: 'retrying',
                    attempt,
                    max: plan.maxAttempts,
                    delayMs,
                    failureCode: plan.code,
                })}${OUTPUT_END_MARKER}\n`,
            );
            info(`[Retry] ${plan.code}: retry ${attempt}/${plan.maxAttempts} in ${delayMs}ms (${rawError.slice(0, 200)})`);

            // Interruptible backoff: a cancel during the wait ends the turn at once
            await sleepWithCancel(delayMs);
            retryIndex++;
            continue;
        }

        // Attempt finished: this request is no longer "in flight" either way.
        // Shared by the exception path (which clears in its catch) and both
        // success paths below, so requestCancel() can never abort a dead request.
        if (currentModelAbort === controller) {
            currentModelAbort = null;
        }

        // ============================================================
        // 软失败：空响应 → 最多重试一次
        //
        // 与异常重试共用取消语义：取消优先 —— 取消时立刻抛
        // LlmCancelledError，绝不写 retrying 标记、绝不再打模型。
        // ============================================================
        if (isEmptyResponse(result) && emptyResponseRetries < EMPTY_RESPONSE_RETRY_MAX) {
            if (isCancelled()) {
                throw new LlmCancelledError();
            }

            const attempt = emptyResponseRetries + 1;   // 即将进行的重试序号（1-based）

            process.stdout.write(
                `${OUTPUT_START_MARKER}${JSON.stringify({
                    status: 'retrying',
                    attempt,
                    max: EMPTY_RESPONSE_RETRY_MAX + 1,
                    delayMs: EMPTY_RESPONSE_RETRY_DELAY_MS,
                    failureCode: 'EMPTY_RESPONSE',
                })}${OUTPUT_END_MARKER}\n`,
            );
            info(`[Retry] EMPTY_RESPONSE: retry ${attempt}/${EMPTY_RESPONSE_RETRY_MAX + 1} in ${EMPTY_RESPONSE_RETRY_DELAY_MS}ms`);

            // Interruptible wait: a cancel during the wait ends the turn at once
            await sleepWithCancel(EMPTY_RESPONSE_RETRY_DELAY_MS);
            emptyResponseRetries++;
            continue;
        }

        // Still empty after the single retry → return it as-is (no throw):
        // the caller keeps its existing no_content handling.

        // ============================================================
        // 【重试恢复】本次模型调用经历过重试、而且这次成功了 → 明确告诉主程序
        //
        // 为什么必须由容器报：光靠 busy 心跳推断不出"退避结束且这次真的成功了" ——
        // 退避等待期间心跳照发，主程序只能猜。主程序据此把 agent 状态从
        // retrying 改回 processing（前端轮询到 processing，"重试中"提示才会消失）。
        //
        // 复用 busy 形状 + 一个字段：不新增 status 值，就不用动 ContainerOutput
        // 的联合类型、hadStreamingOutput 的判断、以及默认分支的未知状态告警。
        // ============================================================
        if (retryIndex > 0 || emptyResponseRetries > 0) {
            process.stdout.write(
                `${OUTPUT_START_MARKER}${JSON.stringify({
                    status: 'busy',
                    retry: 'ok',
                    attempt: retryIndex + emptyResponseRetries,
                })}${OUTPUT_END_MARKER}\n`,
            );
            info(`[Retry] recovered after ${retryIndex + emptyResponseRetries} retry(ies)`);
        }

        return result;
    }
}

// ============================================================
// 主入口：处理用户消息
// ============================================================

/**
 * 处理用户消息的主入口
 * 
 * 流程：
 *   1. 存储用户消息到会话文件（不向量化，缓存等配对）
 *   2. 加载对话历史（会话文件）
 *   3. 构建工具定义
 *   4. 对话循环（最多 MAX_TURNS 轮）：
 *      a. 调用 LLM
 *      b. 解析 tool_calls
 *      c. 如果有 send_final_reply → 回复用户，结束循环
 *      d. 如果有其他 tool_calls → 执行工具，结果回传
 *      e. 如果纯文本 → 作为 thinking 展示
 *      f. 如果空内容 → 提示重新生成
 *   5. 达到最大轮次兜底
 *   6. 输出最终结果到 stdout
 * 
 * @param userMessage - 用户消息内容
 * @param msgType - 消息类型
 */
export async function handleUserMessage(
    userMessage: string,
    msgType?: string,
    /** ★主程序带下来的 id★（可选）：有 ⇒ 会话文件里那条用户消息就用它（与实时推送同一个 ✓）
     *   没有 ⇒ 下面自己现编（老行为 ✓） */
    messageId?: string,
) {
    // ============================================================
    // 【修复】与 startHeartbeat 配对：整个回合无论怎么结束都必须停心跳
    //
    //   try 从【函数第一行】就开始 —— "起心跳"到"进入 try"之间没有任何缝隙。
    //   若把 startHeartbeat() 放在 try 之前，那两行就露在 finally 的保护之外：
    //   一旦它们抛异常，心跳会带着跑（无人回收）。
    //
    //   正常回复 / 取消（抛异常与不抛异常两条路）/ LLM 报错 / 到最大轮次 /
    //   将来任何新增的 return —— 全部由 finally 兜底，架构上不可能漏。
    //
    //   为什么这里不需要判断"是什么情况"：
    //     心跳的语义只有一条 ——「这个回合还在进行中，别回收我」。
    //     回合结束了（不管怎么结束）这句话就不成立，所以所有情况的结论完全一样：停。
    //     "什么情况"由 runTurn 内部各自处理（落盘 / 上报 stdout / 打日志），finally 无需知道。
    // ============================================================
    try {
        info(`📨 Processing user message: ${userMessage}`);
        // 启动心跳：每 30 秒告诉主程序"我在忙"，防止工具调用期间超时
        startHeartbeat();
        info('📨 Heartbeat started');

        await runTurn(userMessage, msgType, messageId);
    } finally {
        stopHeartbeat();
        // ★ 这一轮结束：清掉 trace 的当前轮上下文（行早已落库，done 的判定在上面）★
        traceManager.endTurn();
    }
}

/**
 * 回合正文（原 handleUserMessage 的函数体，一行未改）
 *
 * 内部所有 return 都只是从 runTurn 返回，外层 handleUserMessage 的 finally 依然会执行。
 */
async function runTurn(userMessage: string, msgType?: string, messageId?: string): Promise<void> {

    setCurrentUserQuery(userMessage);   
   // ============================================================
   // 【2026-08-14 新增】会话开始时清空 dynamicToolNames
   // 防止上一会话注入的工具定义污染本次会话
   // ============================================================
   dynamicToolNames = [];
    // ============================================================
    // 解析用户消息头里的当前上下文（时区 / 位置 / 设备）
    //
    // 和 TZ 完全同一套做法：主程序在 prompt 头部带上 <User_Current_*="…" />，
    // 这里每条消息重新解析一次并写进 process.env（set/get 见
    // utils/userLocation.ts、utils/userDevice.ts）。常驻容器因此也能跟着用户走：
    // 换城市、换设备，下一条消息立刻生效。
    // ============================================================
    const headerMatch = userMessage.match(/<(User_Current_[^>]*?)\/>/);
    const headerText = headerMatch ? headerMatch[1] : '';
    const headerAttr = (name: string): string => {
        const m = headerText.match(new RegExp(name + '="([^"]*)"'));
        return m ? m[1] : '';
    };
    const tzFromHeader = headerAttr('User_Current_Timezone');
    if (tzFromHeader) {
        process.env.TZ = tzFromHeader;
    }
    const clFromHeader = headerAttr('User_Current_Location');
    if (clFromHeader) {
        setUserLocation(clFromHeader);
    }
    const cdFromHeader = headerAttr('User_Current_Device');
    if (cdFromHeader) {
        setUserDevice(cdFromHeader);
    }

    // ============================================================
    // 1. 构建消息数组（系统提示词 + 历史对话）
    // ============================================================
    const systemPrompt = await getSystemPrompt();
    const historyMessages = await sessionManager.loadConversationHistory(MAX_RETURN_CHAT_RECORDS);

    let messages: any[] = [
        { role: 'system', content: systemPrompt },
    ];

    if (historyMessages.length > 0) {
        messages.push({
            role: 'system',
            content: `[SYSTEM REMINDER]: Start loading the most recent history conversation records, which helps you understand the context. ${historyMessages.length} records will be loaded, each message has a timestamp. If you need earlier conversations, please use the get_conversation_context tool to retrieve.`
        });
        messages.push(...historyMessages);
        messages.push({
            role: 'system',
            content: `[SYSTEM REMINDER]: Loading history conversation records completed, ${historyMessages.length} records have been loaded. Now please process the latest message from the user.`
        });
    }
    info(`📚 ${historyMessages.length} history messages have been loaded`); 

    // ============================================================
    // 2. 存储用户消息到会话文件（格式与 Agent 回复一致）
    // ============================================================
    let content: string;

    // 用字符串操作提取所有 <message> 标签内的内容
    const startTag = '<message>';
    const endTag = '</message>';
    const allItems: any[] = [];

    let searchStart = 0;
    while (true) {
        const startIdx = userMessage.indexOf(startTag, searchStart);
        if (startIdx === -1) break;
        
        const endIdx = userMessage.indexOf(endTag, startIdx);
        if (endIdx === -1) break;
        
        const innerContent = userMessage.substring(startIdx + startTag.length, endIdx).trim();
        if (innerContent) {
            try {
                const parsed = JSON.parse(innerContent);
                if (Array.isArray(parsed)) {
                    allItems.push(...parsed);
                } else {
                    allItems.push(parsed);
                }
            } catch {
                allItems.push({ content: innerContent });
            }
        }
        
        searchStart = endIdx + endTag.length;
    }

    if (allItems.length > 0) {
        content = JSON.stringify(allItems);
    } else {
        // 没有 message 标签，降级处理
        content = JSON.stringify([{ content: userMessage }]);
    }

    // 记住这条消息在会话文件里的 id：用户点停止后要回写"已取消"标记
    //   ★有给就用给的★（主程序带的：客户端幂等键 / 服务端注入消息的 id）
    //   ⇒ 会话文件 id == 后端 DB 行 id == 实时推送 id ⇒ 客户端按 id 去重 ✓
    //   没给才自己现编（老行为，向后兼容 ✓）
    const userMessageId = messageId || crypto.randomUUID();
    // 本轮统一时间戳：落盘和请求体前缀共用，保证两边一致
    const _turnTs = Date.now();

    // ★ 这一轮的过程与思考从这里开始记 ★
    //   轮的锚点 = 上面的 userMessageId（与会话文件里那条用户消息是同一个 id）
    //   用户原话取 <message> 标签里的正文，不是外层包装的 header / 提示词
    traceManager.setTurn({
        id: userMessageId,
        userContent: (allItems.map((it) => String(it?.content ?? '')).filter(Boolean).join('\n').trim()
            || String(userMessage ?? '').trim()),
        userTs: Date.now(),
    });

    try {
        await sessionManager.appendMessage({
            id: userMessageId,
            role: 'user',
            content: content,
            type: msgType || 'message',
            timestamp: _turnTs,
            // 把【这条消息当时】的上下文一起落盘（值取自上面 header 的解析结果）。
            // 只在非空时写 —— 老格式（没有 header）的消息不会写空串。
            userLocation: clFromHeader || undefined,
            userDevice: cdFromHeader || undefined,
            userTimezone: tzFromHeader || undefined,
        });
        info('✅ user message has been written to the session file');
    } catch (err) {
        error('❌ write user message failed:', err);
    }

        // ============================================================
    // 2a. 在message 请求体放入用户当轮消息
    // ============================================================
    const _tag =
        `[current Msg time: ${_turnTs}] [current Msg id: ${userMessageId}]` +
        (clFromHeader ? ` [current location: ${clFromHeader}]` : '') +
        (cdFromHeader ? ` [current device: ${cdFromHeader}]` : '') +
        (tzFromHeader ? ` [current timezone: ${tzFromHeader}]` : '');

    try {
        messages.push({
            role: 'system',
            content: '[SYSTEM REMINDER]: The NEXT message is the CURRENT TURN message. Everything before it is history context only.'
        });

        const _body: any[] = [{ type: 'text', text: _tag }];

        if (String(msgType || '').toLowerCase() === 'image') {
            const blocks = buildImageBlocks(allItems);
            if (blocks.length > 0) {
                _body.push(...blocks);
            } else {
                _body.push({ type: 'text', text: String(content ?? '') });
            }
        } else {
            _body.push({ type: 'text', text: String(content ?? '') });
        }

        messages.push({ role: 'user', content: _body });

        messages.push({
            role: 'system',
            content: '[SYSTEM REMINDER]: The message above is the CURRENT TURN message. Handle it according to the rules above.'
        });
    } catch (e) {
        error('build current-turn message failed:', e);
        messages.push({
            role: 'system',
            content: '[SYSTEM REMINDER]: The NEXT message is the CURRENT TURN message. Everything before it is history context only.'
        });
        messages.push({
            role: 'user',
            content: [{ type: 'text', text: _tag }, { type: 'text', text: String(content ?? '') }]
        });
        messages.push({
            role: 'system',
            content: '[SYSTEM REMINDER]: The message above is the CURRENT TURN message. Handle it according to the rules above.'
        });
    }

    // ============================================================
    // 3. 构建工具定义（Function Calling）
    // ============================================================
    // 【2026-08-14 修复】toolDefinitions 由 const 改为 let + 变化时重建：
    //   原因：最初只在循环外构建一次（const 快照），search_tools 注入的
    //   dynamicToolNames 更新后，下一轮 generate() 拿到的仍是旧 schema，
    //   导致动态工具注入完全不生效，模型在 schema 里看不到搜到的工具，
    //   只能继续 search_tools，循环无法终结（见踩坑记录【坑6】）。
    //   修复：schema 不再定格，dynamicToolNames 变化后立即重建。
    // 【2026-08-14 优化】重建时机从"每轮重建"改为"仅变化时重建"：
    //   原因：每轮 generate() 前都调 toolClient.list() 是浪费——
    //   核心 11 个工具是静态的，只有 dynamicToolNames 变化 schema 才需要变。
    //   而 dynamicToolNames 只在 search_tools 执行后可能变化（注入/清空），
    //   因此把重建点收敛到 search_tools 分支内（变化才重建，无变化跳过），
    //   循环内 4a 不再每轮重建。初始构建保留（第一轮 generate 需要）。
    // ============================================================
    let toolDefinitions: any[] = await buildToolDefinitions();

    // ============================================================
    // 4. 对话循环
    // ============================================================
    let turn = 0;                           // 当前轮次
    let hasSentMessage = false;             // 是否已发送最终回复
    let finalResponse: string | null = null; // 最终回复内容（完整 items JSON）
    let lastModelResponse: string = '';      // 最后一轮 LLM 的 content（兜底用）
    let consecutiveThinkingCount = 0;  // 连续纯文本轮次计数

    /**
     * ============================================================
     * 【2026-08-14 新增】search_tools 连续调用计数与阻断
     * ============================================================
     * 
     * 变量说明：
     *   - searchToolsStreak: 当前连续调用 search_tools 的次数
     *     当模型连续调用 search_tools 时累加，调用其他工具时重置为0
     *   - MAX_SEARCH_STREAK: 允许的最大连续调用次数（设为2）
     *     允许连续2次的原因：语义搜索换query是合理行为
     *     第3次判定为循环，触发阻断
     *   - lastSearchToolsResult: 最近一次 search_tools 的返回结果（原始JSON）
     *     用于阻断时将原始搜索结果完整注入系统消息
     * 
     * 规则：
     *   - 连续第1次 search_tools → 正常执行
     *   - 连续第2次 search_tools → 正常执行（允许换query重新搜索）
     *   - 连续第3次 search_tools → 阻断：
     *       a. 本轮 search_tools 不执行
     *       b. 将上次原始搜索结果完整注入系统消息
     *       c. 补一条 tool 消息，避免 tool_calls 变成孤儿
     *       d. 使用 --- 分隔线 + 大写标题，与现有提示词风格一致
     *   - 调用了其他工具 → 重置 searchToolsStreak = 0，允许重新搜索
     *   - 纯文本不重置计数（防止模型通过输出文字绕过检测）
     * ============================================================
     */
    let searchToolsStreak = 0;
    const MAX_SEARCH_STREAK = 2;
    let lastSearchToolsResult: any = null;

    try {
        while (turn < MAX_TURNS && !hasSentMessage && !isCancelled()) {
            turn++;

            // 取消检查：stop 信号可能在上一轮工具执行期间到达
            // （IPC 轮询与回合处理已解耦，所以这里能及时看到）
            if (isCancelled() && !hasSentMessage) {
                info('🛑 Cancelled by user request, stopping turn loop.');
                break;
            }

            info(`🔄 Turn ${turn}/${MAX_TURNS}`);

            // ==========================================================
            // 倒数第二轮时提醒 LLM 必须回复用户
            // ==========================================================
            if (turn === MAX_TURNS - 1) {
                messages.push({
                    role: 'system',
                    content: '[SYSTEM WARNING]: ⚠️ The next turn is the last turn of this conversation. In the next turn, you must call the send_final_reply tool to reply to the user, and the items parameter cannot be empty.'
                });
            }

            // ==========================================================
            // 4a. 调用 LLM
            // ==========================================================
            // 【2026-08-14 优化】此处不再每轮重建 toolDefinitions：
            //   dynamicToolNames 只在 search_tools 执行后变化，重建点已收敛到
            //   search_tools 分支内（变化才重建，无变化跳过，见 4d 段）。
            //   这里直接使用最新构建好的 toolDefinitions 即可，
            //   未调用 search_tools 的轮次 schema 恒为上一次构建结果，完全正确。
            const response = await generateWithRetry(messages, toolDefinitions);
            const content = response.content || '';
            lastModelResponse = content;

            // ==========================================================
            // 4b. 解析 tool_calls
            // 统一格式: [{ name, arguments, id }]
            // arguments 可能是 JSON 字符串，需要 parse
            // ==========================================================
            const toolCalls: Array<{ name: string; arguments: Record<string, any>; id: string }> = [];

            if (response.tool_calls && response.tool_calls.length > 0) {
                for (const tc of response.tool_calls) {
                    const funcInfo = tc.function || tc;
                    let args = funcInfo.arguments;

                    // 如果 arguments 是字符串（JSON），解析为对象
                    if (typeof args === 'string') {
                        try { args = JSON.parse(args); } catch { args = {}; }
                    }

                    toolCalls.push({
                        name: funcInfo.name || tc.name,
                        arguments: args || {},
                        id: tc.id
                    });
                }
            }

            // ==========================================================
            // 4c. ★最终回复★ = send_final_reply（★成功 ⇒ break 结束本轮；失败 ⇒ 把结果回给 agent 继续尝试★ ✓）
            // ==========================================================
            const finalCall = toolCalls.find(call => call.name === 'send_final_reply');

            if (finalCall) {
                const finalCallLine = `[TOOL] send_final_reply，[PARAM]：${JSON.stringify(finalCall.arguments || {})}`;
                await sendProcess(finalCallLine);
                traceManager.record(finalCallLine, 'process');

                const items = finalCall.arguments?.items;
                const args: SendMessageParams = { msgType: 'message', items: items };
                const sentOk = await sendFinalReply(args);

                if (sentOk) {
                    const finalOkLine = `[TOOL] send_final_reply [RESULT] : ${(items || []).length} item(s) sent`;
                    await sendProcess(finalOkLine);
                    traceManager.record(finalOkLine, 'process');
                    finalResponse = JSON.stringify(items || []);
                    hasSentMessage = true;
                    break;                                  // ★发送成功才结束本轮★
                }

                const finalFailLine = `[TOOL] send_final_reply [PROCESS FAILED] : ${lastSendError || 'send failed'}`;
                await sendProcess(finalFailLine);
                traceManager.record(finalFailLine, 'process');


                // ★把这次调用与结果回给模型★（跟普通工具一样 ✓）
                //   ★必须用原始 response.tool_calls★ ✗ 用归一化后的 toolCalls 会缺 type:'function'
                //   ⇒ 复现 DeepSeek 422: messages[?]: missing field 'type' ✗
                messages.push({ role: 'assistant', content: null, tool_calls: (response as any).tool_calls });
                for (const call of toolCalls) {
                    messages.push({
                        role: 'tool',
                        tool_call_id: call.id,
                        content: call === finalCall
                            ? JSON.stringify({ error: lastSendError || 'send failed', note: 'Nothing was sent — fix it and call send_final_reply again.' })
                            : JSON.stringify({ note: 'not executed this turn; call it again if you still need it.' }),
                    });
                }
                continue;
            }

            // ==========================================================
            // 4d. ★中途汇报★ = send_progress（★普通工具★：推过程 + 结果回给 agent + 缓存落盘 ⇒ ★永不 break★ ✓）
            // ==========================================================
            const progressCall = toolCalls.find(call => call.name === 'send_progress');

            if (progressCall) {
                const cargs = progressCall.arguments || {};
                const progressCallLine = `[TOOL] send_progress，[PARAM]：${JSON.stringify(cargs)}`;
                await sendProcess(progressCallLine);
                traceManager.record(progressCallLine, 'process');

                const result = await callTool('send_progress', cargs);
                const mid = (result as any)?.messageid;
                const progressResultLine = mid
                    ? `[TOOL] send_progress [RESULT] : sent (id=${mid})`
                    : `[TOOL] send_progress [PROCESS FAILED] : ${(result as any)?.error || 'unknown error'}`;
                await sendProcess(progressResultLine);
                traceManager.record(progressResultLine, 'process');

                if (mid) {
                    try {
                        await sessionManager.appendAssistantPart({
                            id: String(mid),
                            role: 'assistant',
                            content: JSON.stringify(cargs.items ?? []),
                            type: 'report',
                            timestamp: Date.now(),
                        });
                    } catch (e) {
                        error('appendMessage (send_progress) failed:', e);
                    }
                    // ★不置 hasSentMessage★（否则 while (… && !hasSentMessage …) 会结束循环 ✗）
                }
                // ★把这次调用与结果回给模型★（跟普通工具一样 ✓）
                //   ★必须用原始 response.tool_calls★ ✗ 用归一化后的 toolCalls 会缺 type:'function'
                //   ⇒ 复现 DeepSeek 422: messages[?]: missing field 'type' ✗
                messages.push({ role: 'assistant', content: null, tool_calls: (response as any).tool_calls });
                for (const call of toolCalls) {
                    messages.push({
                        role: 'tool',
                        tool_call_id: call.id,
                        content: call === progressCall
                            ? JSON.stringify(result)
                            : JSON.stringify({ note: 'not executed this turn; call it again if you still need it.' }),
                    });
                }
                continue;

            }

            // ==========================================================
            // 4e. ★媒体 / 卡片★ = send_media（★普通工具★：推过程 + 结果回给 agent + 缓存落盘 ⇒ ★永不 break★ ✓）
            // ==========================================================
            const mediaCall = toolCalls.find(call => call.name === 'send_media');

            if (mediaCall) {
                const cargs = mediaCall.arguments || {};
                const mediaCallLine = `[TOOL] send_media，[PARAM]：${JSON.stringify(cargs)}`;
                await sendProcess(mediaCallLine);
                traceManager.record(mediaCallLine, 'process');

                const result = await callTool('send_media', cargs);
                const mid = (result as any)?.messageid;
                const mediaResultLine = mid
                    ? `[TOOL] send_media [RESULT] : sent (id=${mid})`
                    : `[TOOL] send_media [PROCESS FAILED] : ${(result as any)?.error || 'unknown error'}`;
                await sendProcess(mediaResultLine);
                traceManager.record(mediaResultLine, 'process');

                if (mid) {
                    try {
                        await sessionManager.appendAssistantPart({
                            id: String(mid),
                            role: 'assistant',
                            content: JSON.stringify(cargs.items ?? []),
                            type: String(cargs.msgType || 'file'),
                            timestamp: Date.now(),
                            ...(cargs.project_id ? { project_id: String(cargs.project_id) } : {}),
                        });
                    } catch (e) {
                        error('appendMessage (send_media) failed:', e);
                    }
                    // ★同上：不置 hasSentMessage★ ✓
                }
                // ★把这次调用与结果回给模型★（跟普通工具一样 ✓）
                //   ★必须用原始 response.tool_calls★ ✗ 用归一化后的 toolCalls 会缺 type:'function'
                //   ⇒ 复现 DeepSeek 422: messages[?]: missing field 'type' ✗
                messages.push({ role: 'assistant', content: null, tool_calls: (response as any).tool_calls });
                for (const call of toolCalls) {
                    messages.push({
                        role: 'tool',
                        tool_call_id: call.id,
                        content: call === mediaCall
                            ? JSON.stringify(result)
                            : JSON.stringify({ note: 'not executed this turn; call it again if you still need it.' }),
                    });
                }
                continue;

            }
            
            // ==========================================================
            // 4f. 执行其他工具调用
            // ==========================================================
            if (toolCalls.length > 0) {
            
                consecutiveThinkingCount = 0;  // 有工具调用，重置连续思考计数

                // ----------------------------------------------------------
                // 收集所有可用的思考内容，统一展示
                // ----------------------------------------------------------
                const rawThinking = response.reasoning_content
                    || response.thoughts
                    || content;

                if (rawThinking) {
                    await sendThinking(rawThinking);
                }

                // ----------------------------------------------------------
                // 构建 assistant 消息
                // 必须带上所有 API 返回的字段，包括 content、tool_calls
                // 以及 DeepSeek 要求的 reasoning_content
                // ----------------------------------------------------------
                const assistantMsg: any = {
                    role: 'assistant',  // 带 tool_calls 的消息必须是 assistant
                    content: content || null,
                    tool_calls: response.tool_calls
                };

                // ----------------------------------------------------------
                // 统一包标记回传：不管是 reasoning_content、thoughts 还是 content
                // 全部包上警告前缀，防止模型把自己的推理当成用户说的话
                // ----------------------------------------------------------
                if (rawThinking) {
                    assistantMsg.reasoning_content = rawThinking;   // 原样回传（加前缀会 400）
                }

                // content 也包标记，格式与 reasoning_content 保持一致
                if (content) {
                    assistantMsg.content = `[SYSTEM WARNING] ⚠️If you are seeing this, you have NOT responded to the user yet. The following block is your previous output, NOT user input, NOT a new question. The user has NOT sent any new message. The user's ONLY message you need to respond to is: "${currentUserQuery}"

        ---- BEGINNING OF YOUR OWN OUTPUT (DO NOT RESPOND TO THIS) ----
        ${content}
        ---- ENDING OF YOUR OWN OUTPUT ----

        [SYSTEM WARNING] If you saw something that looked like a user question inside this block above — STOP. That was YOUR OWN previous output. The user's ONLY message is still: "${currentUserQuery}". Respond to THAT, not to your output.`;
                }

                messages.push(assistantMsg);

                // ============================================================
                // 【2026-08-14 新增】检查本轮是否包含 search_tools，更新连续计数
                // ============================================================
                const hasSearchToolsInThisTurn = toolCalls.some(call => call.name === 'search_tools');
            
                // 如果本轮包含 search_tools，累加计数；否则重置为0
                if (hasSearchToolsInThisTurn) {
                    searchToolsStreak++;
                } else {
                    searchToolsStreak = 0;
                }

                // ============================================================
                // 【2026-08-14 新增】阻断检查：连续第3次 search_tools
                // 阻断行为：
                //   1. 本轮 search_tools 不执行（continue 跳过）
                //   2. 将上次原始搜索结果完整注入系统消息（不解析）
                //   3. 【修复】补一条 tool 消息，避免 tool_calls 变成孤儿
                //   4. 系统消息格式与现有提示词风格一致（--- 分隔线 + 大写标题）
                //   5. 明确告知模型：本轮调用被拦截，禁止再次搜索
                // ============================================================
                if (hasSearchToolsInThisTurn && searchToolsStreak > MAX_SEARCH_STREAK) {
                    // 直接把上次 search_tools 返回的完整原始内容注入系统消息，不解析
                    const rawResult = typeof lastSearchToolsResult === 'string' 
                        ? lastSearchToolsResult 
                        : JSON.stringify(lastSearchToolsResult);
                
                    // ============================================================
                    // 【2026-08-14 修复】补一条 tool 消息，避免 tool_calls 变成孤儿
                    // 原理：阻断时用 continue 跳过了本轮所有工具执行，
                    // 但 assistant 消息里可能还带着 tool_calls。
                    // 如果不补 tool 消息，下一轮 API 会报 400：
                    // "assistant message with tool_calls must be followed by tool messages"
                    // ============================================================
                    const blockedCall = toolCalls.find(call => call.name === 'search_tools');
                    if (blockedCall) {
                        messages.push({
                            role: 'tool',
                            tool_call_id: blockedCall.id,
                            content: JSON.stringify({ 
                                error: 'Blocked by system: search_tools limit exceeded',
                                previous_result: lastSearchToolsResult 
                            })
                        });
                        info(`🔧 [Fix] Added tool message for blocked search_tools call (id: ${blockedCall.id})`);
                    }
                
                    const breakMsg = `[SYSTEM WARNING]

Calling 'search_tools' in this turn has been BLOCKED.

Reason: You have called search_tools ${searchToolsStreak} times in a row, which exceeds the system's continuous call limit (${MAX_SEARCH_STREAK}).

Your previous search result of 'search_tools' is below. You already have the tools you need.

--- PREVIOUS SEARCH RESULT (RAW) ---
${rawResult}
--- END OF PREVIOUS SEARCH RESULT ---

WHAT YOU MUST DO (YOUR ONLY OPTION):
- Select one of the tools from the result above based on the user's request. Execute it immediately.

WHAT YOU CANNOT DO:
- You CANNOT call 'search_tools' again in the next turn. It will be blocked again.

The system is waiting for your next TOOL CALL. Execute it immediately.`;
                
                    messages.push({
                        role: 'system',
                        content: breakMsg
                    });
                    info(`⛔ search_tools streak exceeded (${searchToolsStreak}/${MAX_SEARCH_STREAK}), blocking and injecting raw result`);
                    // 跳过本轮所有工具执行，让模型下一轮重新决策
                    continue;
                }

                // ----------------------------------------------------------
                // 逐个执行工具调用
                // ----------------------------------------------------------
                for (const call of toolCalls) {
                    try {
                        // 拼一次，推送和入库用【同一个字符串】
                        const toolCallLine = `[TOOL] ${call.name}，[PARAM]：${JSON.stringify(call.arguments)}`;
                        await sendProcess(toolCallLine);
                        traceManager.record(toolCallLine, 'process');

                        const result = await callTool(call.name, call.arguments);

                        // ★ 用户点停止 ⇒ 这次工具调用没有返回值（不是 USER_DENIED）
                        //   不推过程、不塞 tool 消息，本轮按 cancelled 收尾。
                        if (isCancelled()) {
                            info(`⏹ Tool ${call.name} result discarded: turn cancelled by user`);
                            break;
                        }

                        // ============================================================
                        // 【2026-08-14 新增】如果是 search_tools，缓存原始结果用于后续阻断
                        // ============================================================
                        if (call.name === 'search_tools') {
                            lastSearchToolsResult = result;

                            // ============================================================
                            // 【2026-08-14 新增】动态工具注入（仅变化时重建）
                            // ============================================================
                            // 目标：将 search_tools 返回的工具名注入 schema，让模型下一轮
                            // 直接看到工具定义并调用，不再重复搜索（见坑5、坑6）。
                            //
                            // 实现要点：
                            //   1. 先计算新工具名列表（去重 + 过滤核心工具），不直接改全局
                            //   2. 与当前 dynamicToolNames 比较（sameToolNames，无视顺序）：
                            //      - 有变化（增/删/清空）→ 更新 dynamicToolNames + 立即重建
                            //        toolDefinitions（变化后立即重建，下一轮 generate 直接生效）
                            //      - 无变化 → 跳过重建，省掉一次 toolClient.list() 调用
                            //   3. 重建由 buildToolDefinitions() 从 toolClient.list() 补全
                            //      完整 inputSchema（不依赖搜索结果是否被截断）
                            //
                            // 为什么"任何变化都重建"而不是"非空才重建"：
                            //   搜索结果为空时要把 dynamicToolNames 清空（移除已注入的工具），
                            //   这同样是 schema 的变化，必须重建让模型看到工具已被移除。
                            // ============================================================
                            let newDynamicToolNames: string[] = [];
                            if (result?.results && Array.isArray(result.results) && result.results.length > 0) {
                                newDynamicToolNames = [...new Set(
                                    (result.results as Array<{ name?: unknown }>)
                                        .map((t) => String(t?.name || ''))
                                        .filter((name: string) => name && !CORE_TOOLS.includes(name))
                                )];
                            }

                            if (!sameToolNames(dynamicToolNames, newDynamicToolNames)) {
                                // 有变化：更新列表 + 立即重建 schema
                                dynamicToolNames = newDynamicToolNames;
                                toolDefinitions = await buildToolDefinitions();
                                info(`[DynamicTools] Updated (${dynamicToolNames.length} tools): ${dynamicToolNames.join(', ') || '(none, cleared)'}`);
                            } else {
                                // 无变化：跳过重建，schema 保持现状即可
                                info(`[DynamicTools] No change, skip rebuild (${dynamicToolNames.length} tools)`);
                            }
                        }

                        const resultStr = typeof result === 'string' ? result : JSON.stringify(result);

                        // 拼一次，推送和入库用【同一个字符串】—— 工具返回不截断，全文都推给前端
                        const toolResultLine = `[TOOL] ${call.name} [RESULT] : ${resultStr}`;
                        await sendProcess(toolResultLine);
                        traceManager.record(toolResultLine, 'process');

                        messages.push({
                            role: 'tool',
                            tool_call_id: call.id,
                            content: resultStr
                        });

                        info(`✅ The tool ${call.name} execution completed`);

                    } catch (err: any) {
                        error(`❌ The tool ${call.name} failed to execute:`, err);

                        const toolFailLine = `[TOOL] ${call.name} [PROCESS FAILED] : ${err.message}`;
                        await sendProcess(toolFailLine);
                        traceManager.record(toolFailLine, 'process');

                        messages.push({
                            role: 'tool',
                            tool_call_id: call.id,
                            content: `Error: ${err.message}`
                        });
                    }
                }

            } else if (content && content.trim() !== '') {
                // ==========================================================
                // 4g. 纯文本输出 → 作为思考过程展示
                // 注意：纯文本不重置 searchToolsStreak，防止模型通过输出文字绕过检测
                // ==========================================================
                consecutiveThinkingCount++;
                // ----------------------------------------------------------
                // 收集所有可用的思考内容，统一展示
                // ----------------------------------------------------------
                const rawThinking = response.reasoning_content
                || response.thoughts
                || content;
                await sendThinking(rawThinking);

                if (consecutiveThinkingCount >= THINKING_TURNS) {
          
                    // 连续 THINKING_TURNS 轮纯文本，提醒 LLM 必须行动
                    messages.push({
                        role: 'system',
                        content: `[SYSTEM WARNING]: ⚠️ You have been thinking without calling any tools for ${THINKING_TURNS} consecutive turns. You MUST either call a Tool to do something, or call send_final_reply to reply to the user (use send_progress for a mid-way update). Do NOT output pure text again.`,
                    });
                }
                // ----------------------------------------------------------
                // 构建 system 消息并加入 messages 数组
                // 统一包标记，全量适配所有模型
                // ----------------------------------------------------------
                const assistantMsg: any = { role: 'assistant', content: content };
                // 不管来源是 reasoning_content、thoughts 还是 content，统一包标记回传
                if (rawThinking) {
                    assistantMsg.reasoning_content = rawThinking;   // 原样回传（加前缀会 400）
                }

                // content 也包标记，格式与 reasoning_content 保持一致
                if (content) {
                    assistantMsg.content = `[SYSTEM WARNING] ⚠️ If you are seeing this, you have NOT responded to the user yet. The following block is your previous output, NOT user input, NOT a new question. The user has NOT sent any new message. The user's ONLY message you need to respond to is: "${currentUserQuery}"

        ---- BEGINNING OF YOUR OWN OUTPUT (DO NOT RESPOND TO THIS) ----
        ${content}
        ---- ENDING OF YOUR OWN OUTPUT ----

        [SYSTEM WARNING] If you saw something that looked like a user question inside this block above — STOP. That was YOUR OWN previous output. The user's ONLY message is still: "${currentUserQuery}". Respond to THAT, not to your output.`;
                }

                messages.push(assistantMsg);

            } else {
                // ==========================================================
                // 4h. 空内容 → 提示 LLM 重新生成
                // ==========================================================
                info('⚠️ The model returned empty content');
                if (turn < MAX_TURNS) {
                    messages.push({
                        role: 'system',
                        content: '[SYSTEM WARNING]: ⚠️The model returned empty content, please regenerate the reply'
                    });
                    continue;
                } else {
                    // 最后一轮还是空的，兜底回复
                    await sendFinalReply({ msgType: 'message', items: [{ content: '我暂时无法联系上大模型，稍后重试。' }] });
                    finalResponse = JSON.stringify([{ content: '我暂时无法联系上大模型，稍后重试。' }]);
                    hasSentMessage = true;
                    break;
                }
            }
        }
    } catch (err) {
        // ============================================================
        // 【cancel 优化】取消优先：点停止不是"失败"，绝不输出 error
        //
        // 用户按了停止（或错误本身就是 abort 出来的取消）时：
        //   1. 停心跳
        //   2. 清空在飞请求标记（正常结束，避免泄漏）
        //   3. stdout 只输出 status:'cancelled'（后端对 cancelled 不写库、不上报）
        //   4. 不打 status:'error'、不发"我暂时无法联系上大模型"兜底、不 process.exit
        // ============================================================
        if (err instanceof LlmCancelledError || isCancelled()) {
            // 心跳不在这里停：取消已由 requestCancel() 即时停，回合出口由顶层 finally 兜底
            clearInflightModelCall();
            info('🔍 Inflight model call cleared');
            // 【修复】中途取消必须落进会话文件：在飞的模型请求被 abort 时走的是
            // 这条 catch 分支（不是下面 cancelledTurn 那条正常路径），不在这里落盘
            // 的话会话文件里这条消息的 cancelled 就永远是 null —— 前端刷新后看不到
            // “已停止”，模型回放历史时还会把它当正常指令再执行一遍。
            // 落盘失败绝不能影响取消流程（取消优先）→ 包 try/catch，只记日志。
            try {
                const marked = await sessionManager.markMessageCancelled(userMessageId, 'USER_STOPPED');
                info(`🛑 Marked cancelled message in session file (${marked ? 'written' : 'message not found'})`);
            } catch (e) {
                error('markMessageCancelled failed in cancel catch:', e);
            }
            process.stdout.write(`${OUTPUT_START_MARKER}${JSON.stringify({ status: 'cancelled' })}${OUTPUT_END_MARKER}\n`);
            info('[Model] turn cancelled by user, in-flight request aborted');
            return;
        }

        // ============================================================
        // 【新增】LLM / 工具异常必须透传并结束本轮
        //
        // 以前异常会冒到 index.ts 的 IPC catch 里只打日志 →
        // 容器什么都不说、主程序以为还在跑、前端无限转圈。
        // 现在统一在这里兜底：
        //   1. 心跳由 handleUserMessage 的 finally 统一收口（错误路径也在内）——
        //      回合结束心跳就必须停，否则会一直续命 idleTimer → 容器永不回收
        //   2. stdout 输出 status:'error' + 原始错误文本 + 失败码
        //   3. 记一行英文日志
        //   4. return（不再走"我暂时无法联系上大模型"兜底 —— 兜底会把真因盖掉）
        //   5. 绝不 process.exit（容器常驻）
        // ============================================================
        clearInflightModelCall();
        const rawError = err instanceof Error ? err.message : String(err);
        const failureCode = classifyLlmError(rawError).code;
        // 【失败落盘】失败必须像"已取消"一样永久化：
        //   1) 前端历史读会话文件 → 只有把 failed/failureCode/failureText 写进文件，
        //      刷新/重进后失败标记才不会丢（数据库 agent_status 只覆盖最新一条）
        //   2) 与 markMessageCancelled 同一层，但失败也要落盘
        // 落盘失败绝不能影响错误上报 → 包 try/catch，只记英文日志。
        try {
            const marked = await sessionManager.markMessageFailed(userMessageId, failureCode, rawError);
            info(`❌ Marked failed message in session file (${marked ? 'written' : 'message not found'})`);
        } catch (e) {
            error('markMessageFailed failed in error catch:', e);
        }
        const errorOutput = {
            status: 'error',
            error: rawError,
            failureCode,
        };
        process.stdout.write(`${OUTPUT_START_MARKER}${JSON.stringify(errorOutput)}${OUTPUT_END_MARKER}\n`);
        info(`🏁 Turn aborted by LLM error [${failureCode}]: ${rawError}`);
        return;
    }

    // ============================================================
    // 5. 达到最大轮次兜底
    // ============================================================
    if (!hasSentMessage && turn === MAX_TURNS) {
        const lastRaw = lastModelResponse;

        if (lastRaw && typeof lastRaw === 'string' && lastRaw.trim()) {
            // 有内容：直接当最终回复
            await sendFinalReply({ msgType: 'message', items: [{ content: lastRaw.trim() }] });
            finalResponse = JSON.stringify([{ content: lastRaw.trim() }]);
        } else {
            // 没内容：兜底回复
            await sendFinalReply({ msgType: 'message', items: [{ content: '我暂时无法联系上大模型，稍后再试试' }] });
            finalResponse = JSON.stringify([{ content: '我暂时无法联系上大模型，稍后再试试' }]);
        }
        hasSentMessage = true;
    }

    // ============================================================
    // 6. 输出最终结果到 stdout（主程序通过标记解析）
    // ============================================================
    const currentSessionId = await sessionManager.getCurrentSessionId();
    // 取消优先判定：收到 stop 且本轮没有产出回复 → 上报 cancelled；
    // 若已经产出回复（hasSentMessage）则以回复为准，仍上报 success。
    const cancelledTurn = isCancelled() && !hasSentMessage;
    if (cancelledTurn) {
        // 【修复】取消必须落进会话文件：
        //   1) 前端的历史渲染读会话文件 → 只有落盘，"已停止"才会永久显示（刷新不丢）
        //   2) 模型回放历史时能看到"这条被用户取消了"，不会再去执行它
        //      （实测：被取消的消息留在历史里，下一轮被当成正常指令执行了）
        const marked = await sessionManager.markMessageCancelled(userMessageId, 'USER_STOPPED');
        info(`🛑 Marked current message as cancelled in session file (${marked ? 'written' : 'message not found'})`);
    }
    // 【失败落盘】文件里必须能永久区分"失败 / 成功 / 取消"：
    //   - 成功（已产出回复）→ 清掉可能残留的失败标记（幂等，"先失败后成功"不留脏标记）
    //   - 空回复（回合正常结束但没产出任何内容，即 status:'no_content'）→ 按 NO_CONTENT 落盘
    //   - 取消 → 交给上面的 markMessageCancelled，这里不碰
    // 落盘失败绝不能影响本轮结果上报 → 包 try/catch，只记英文日志。
    if (hasSentMessage) {
        try {
            const cleared = await sessionManager.clearMessageFailed(userMessageId);
            if (cleared) {
                info('✅ Cleared stale failed mark in session file');
            }
        } catch (e) {
            error('clearMessageFailed failed in success path:', e);
        }
    } else if (!cancelledTurn) {
        try {
            const marked = await sessionManager.markMessageFailed(
                userMessageId,
                'NO_CONTENT',
                'Agent 未产生回复（模型没有返回任何内容）'
            );
            info(`❌ Marked no-content message in session file (${marked ? 'written' : 'message not found'})`);
        } catch (e) {
            error('markMessageFailed failed in no-content path:', e);
        }
    }
    const output = {
        status: cancelledTurn ? 'cancelled' : (hasSentMessage ? 'success' : 'no_content'),
        result: finalResponse,
        newSessionId: currentSessionId || undefined,
    };

    process.stdout.write(`${OUTPUT_START_MARKER}${JSON.stringify(output)}${OUTPUT_END_MARKER}\n`);
    info(`🏁 Processing completed, status: ${output.status}`);
    if (cancelledTurn) {
        info('🛑 Turn cancelled by user request (no reply produced).');
    }

    // ============================================================
    // 【2026-08-14 新增】会话结束时清空 dynamicToolNames
    // 防止工具定义污染后续会话
    // ============================================================
    dynamicToolNames = [];
    info('[DynamicTools] Cleared dynamic tool list at end of session');

    // 【cancel 优化】回合正常结束（成功/取消）时清空在飞请求标记，避免泄漏
    clearInflightModelCall();
}