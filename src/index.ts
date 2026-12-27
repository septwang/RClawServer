/**
 * ============================================================
 * RClaw 主入口模块
 *
 * 这是 RClaw 应用程序的主入口点，负责：
 * 1. 初始化容器运行时和数据库
 * 2. 注册和管理所有聊天通道（WhatsApp、Discord、Telegram等）
 * 3. 启动消息轮询循环，处理来自各群组的消息
 * 4. 管理定时任务的调度和执行
 * 5. 处理 IPC（进程间通信）消息
 *
 * 整体架构：
 * - Channel 层：与不同聊天平台交互的适配器
 * - Router 层：消息路由和格式化
 * - Database 层：消息存储和状态持久化
 * - Container 层：在容器中运行 AI 代理
 * - Scheduler 层：定时任务管理
 * - Queue 层：并发控制和消息队列
 * ============================================================
 */

import fs from 'fs';
import path from 'path';

import {
  ASSISTANT_NAME,
  DATA_DIR,
  GLOBAL_DIR,
  GROUPS_DIR,
  IDLE_TIMEOUT,
  POLL_INTERVAL,
  TRIGGER_PATTERN,
} from './config.js';
import './channels/index.js';
import {
  getChannelFactory,
  getRegisteredChannelNames,
} from './channels/registry.js';
import {
  AGENT_ERROR_RAW_MAX,
  classifyAgentError,
  ContainerOutput,
  runContainerAgent,
  writeGroupsSnapshot,
  writeTasksSnapshot,
} from './container-runner.js';
import {
  cleanupOrphans,
  ensureContainerRuntimeRunning,
} from './container-runtime.js';
import {
  getAllChats,
  getAllRegisteredGroups,
  getAllSessions,
  getAllTasks,
  getMessagesSince,
  getNewMessages,
  getPendingUserQuestion,
  getRegisteredGroup,
  getRouterState,
  initDatabase,
  normalizeChatTimestamp,
  setRegisteredGroup,
  setRouterState,
  setSession,
  storeChatMetadata,
  storeMessage,
} from './db.js';
import { GroupQueue } from './group-queue.js';
import { resolveGroupFolderPath } from './group-folder.js';
import { ContainerIdleTimer } from './idle-timer.js';
import { startIpcWatcher, cancelPendingUserQuestion, sweepExpiredQuestions } from './ipc.js';
import { findChannel, formatMessages, formatOutbound } from './router.js';
import {
  isSenderAllowed,
  isTriggerAllowed,
  loadSenderAllowlist,
  shouldDropMessage,
} from './sender-allowlist.js';
import { startSchedulerLoop } from './task-scheduler.js';
import { Channel, NewMessage, RegisteredGroup } from './types.js';
import { logger } from './logger.js';
import { setUserTimezone, getUserTimezone } from './timezone.js';
import { buildAgentState } from './channels/handlers/agents/session/status.js';
import { markMessagesFailedSince, markMessagesProcessingSince, markMessagesAnsweredSince, markBatchProcessing, markBatchAnswered, markBatchFailed, markBatchCancelled, markBatchRetrying, markBatchResumed, hasRetryingMessages, markRetryingMessagesFailed, markPendingMessagesCancelled, listStuckChatJids, markChatStuckFailed, markChatStuckCancelled } from './db.js';
import net from 'net';
import { resolveAgentName } from './agent-name.js';
import { getAgentOwnerDirectory, getUserWizardData } from './channels/handlers/agents/shared/utils.js';
import { cancelPendingInviteAuthorizationsForChat } from './accountInviteAuthorizations.js';
/**
 * 向后兼容的导出
 * 允许其他模块直接导入这些常用函数
 */
export { escapeXml, formatMessages } from './router.js';

// ============================================================
// 模块级状态变量
// 这些变量在整个应用生命周期内保持状态
// ============================================================

/**
 * 上次处理消息的时间戳
 * 用于跟踪已处理的最新消息，避免重复处理
 */
let lastTimestamp = '';

/**
 * 会话映射表
 * 键：群组文件夹名称
 * 值：会话 ID（用于 AI 代理的上下文连续性）
 */
let sessions: Record<string, string> = {};

/**
 * 已注册的群组映射表
 * 键：群组 JID
 * 值：群组配置信息
 */
let registeredGroups: Record<string, RegisteredGroup> = {};

/**
 * ★从数据库【原地】重载内存注册表★（2026-10-16）
 *
 * 修的现象：删掉某个 Agent 后，别的 Agent 调 list_available_agents 仍能看到它 ——
 *          表现为 name 为空、isRegistered=true 的幽灵条目 ✗
 *
 * 根因：registeredGroups 只在【进程启动】时载入一次（下面的 init）；
 *       IP 的 refresh_groups 里调的是 syncGroups()，那是【各渠道(WhatsApp 等)同步】，
 *       并不会从数据库重载它 ✗ ⇒ 删掉的 Agent 会一直留在内存注册表里，
 *       直到后端重启为止。
 *
 * 为什么必须【原地】清空再拷贝：
 *       registeredGroups 的引用被多处持有 ——
 *         · ipc.ts 里 const registeredGroups = deps.registeredGroups()（抓的是引用）
 *         · 快照写入处的 Object.keys(registeredGroups)
 *         · getAvailableGroups() 内部读的也是这个模块变量
 *       直接 `registeredGroups = getAllRegisteredGroups()` 只是换掉模块变量，
 *       别人手里的旧引用仍然是旧数据 ✗
 *       原地清 + 原地补 ⇒ 所有持有者立刻看到最新 ✓
 */
export function reloadRegisteredGroups(): void {
  const fresh = getAllRegisteredGroups();
  for (const k of Object.keys(registeredGroups)) {
    if (!(k in fresh)) delete registeredGroups[k];
  }
  Object.assign(registeredGroups, fresh);
}

/**
 * 每个群组的最后代理时间戳
 * 键：群组 JID
 * 值：最后发送给代理处理的消息时间戳
 * 用于跟踪哪些消息已被代理处理
 */
let lastAgentTimestamp: Record<string, string> = {};
// 每个会话当前正在处理的批次号（用于按 batch_id 精确更新消息状态）
const currentBatchId: Record<string, string> = {};
// 已被取消、但仍可能收到回复的批次号
// "回复优先"：用户点了停止，但容器可能随后仍产出回复，
// 这种情况下仍要把这批从 cancelled 覆盖成 answered / absorbed。
const cancelledBatchId: Record<string, string> = {};

// 等待“这一轮真正结束”的 waiter：停止/停用/删除时用。
// 只有 host 收到终态输出或 runAgent 返回（容器结束）才 resolve；不是 DB 标记。
const turnEndWaiters: Map<string, Set<() => void>> = new Map();

// ============================================================
// 回合卡死看门狗
//
// 重试循环在容器里（和 DSH 一样，重试属于请求执行方），主程序不重发用户消息。
// 但容器一旦死掉（OOM / 崩溃 / 被杀），就不会再有 retrying 标记，也没有终态，
// 库里那一行会永远停在 processing / retrying —— 手机上就是"正在重试（第 1 次）"。
//
// 这里的职责只有一件事：**没有执行者了，就判失败**（重试仍由容器做）。
// 判据：库里有 processing/retrying 行，且该会话在本进程里超过阈值没有任何活动。
//   活动 = 容器任何输出（心跳 busy / retrying / resume / 最终结果）
//   本进程启动后从未见过该会话有活动 ⇒ 上一轮遗留，直接判失败。
// 阈值必须大于「单次请求超时 + 最大退避」，否则会误杀正在重试的容器。
// ============================================================
const lastAgentActivity = new Map<string, number>();
/** 多久没有活动就判卡死（默认 4 分钟：120s 单次超时 + 20s 退避 + 心跳余量） */
const AGENT_STALL_THRESHOLD_MS = Number(process.env.AGENT_STALL_THRESHOLD_MS || 4 * 60_000);
/** 看门狗扫描间隔 */
const AGENT_STALL_SWEEP_MS = Number(process.env.AGENT_STALL_SWEEP_MS || 30_000);

/** 记录一次"该会话的容器还活着"的活动时间 */
function touchAgentActivity(chatJid: string): void {
  if (chatJid) lastAgentActivity.set(chatJid, Date.now());
}

/**
 * 扫描并收尾卡死的回合（只判失败，不重试、不重发用户消息）
 */
export function sweepStalledTurns(): void {
  let chats: string[] = [];
  try {
    chats = listStuckChatJids();
  } catch (err) {
    logger.warn({ err }, 'sweepStalledTurns: listStuckChatJids failed');
    return;
  }
  const now = Date.now();
  for (const jid of chats) {
    // ask_user 等待作答时，消息行仍是 processing（asking 是派生的），
    // 这一轮是活的 —— 绝不能判死，否则用户还在填答案就被清掉。
    try {
      if (getPendingUserQuestion(jid)) {
        logger.debug({ chatJid: jid }, 'sweepStalledTurns: pending question, skipped');
        continue;
      }
    } catch (e) {
      logger.warn({ chatJid: jid, err: e }, 'sweepStalledTurns: getPendingUserQuestion failed');
    }
    const last = lastAgentActivity.get(jid);
    if (last !== undefined && now - last < AGENT_STALL_THRESHOLD_MS) continue;
    try {
      // 用 SDK 字典里已有的码（AGENT_RETRY_FAILED → 中英文都有文案）；
      // failure_text 留空，避免英文界面把中文原始错误拼进去。
      const changed = markChatStuckFailed(jid, 'AGENT_RETRY_FAILED', '');
      if (changed > 0) {
        delete currentBatchId[jid];
        pushAgentState(jid);
        logger.warn(
          { chatJid: jid, markedFailed: changed, lastActivity: last ?? null },
          'Stalled agent turn marked failed (no activity, container gone)',
        );
      }
    } catch (err) {
      logger.warn({ chatJid: jid, err }, 'sweepStalledTurns: markChatStuckFailed failed');
    }
  }
}

/**
 * 消息循环运行状态标志
 * 防止重复启动多个消息轮询循环
 */
let messageLoopRunning = false;

/**
 * 已连接的通道列表
 * 每个通道对应一个聊天平台（WhatsApp、Discord等）
 */
const channels: Channel[] = [];

/**
 * 群组消息队列实例
 * 管理并发控制和消息排队
 */
export const queue = new GroupQueue();

/**
 * 容器空闲关停计时器（每个 chat 一份）
 *
 * 为什么是模块级而不是 processGroupMessages 的局部变量：
 * 容器常驻，后续消息是写 ipc/input/ 喂进去的（startMessageLoop →
 * queue.sendToActiveContainer），不会再走一次 processGroupMessages。局部计时器
 * 于是带着上一轮的时间戳继续倒计时，在下一轮干到一半时把容器关掉。
 * 详见 src/idle-timer.ts 顶部的事故时间线。
 *
 * 重置它的三个位置：
 *   1. src/index.ts startMessageLoop：消息成功派发给活跃容器
 *   2. src/index.ts processGroupMessages：一轮开始（runAgent 之前）
 *   3. src/index.ts processGroupMessages 的 onOutput 回调开头：容器任何输出
 */
export const idleTimer = new ContainerIdleTimer({
  idleTimeoutMs: IDLE_TIMEOUT,
  isQuestionPending: (chatJid) => getPendingUserQuestion(chatJid) !== null,
  closeStdin: (chatJid) => queue.closeStdin(chatJid),
  log: (message, fields) => logger.info({ ...fields }, message),
});




// ============================================================
// 状态加载与保存
// ============================================================

/**
 * 从数据库加载持久化的运行时状态
 *
 * 加载的内容包括：
 * - 上次消息处理时间戳
 * - 每个群组的最后代理时间戳
 * - 所有会话信息
 * - 所有已注册的群组
 */
function loadState(): void {
  // 加载上次消息时间戳
  lastTimestamp = getRouterState('last_timestamp') || '';

  // 加载每个群组的最后代理时间戳（JSON 格式存储）
  const agentTs = getRouterState('last_agent_timestamp');
  try {
    lastAgentTimestamp = agentTs ? JSON.parse(agentTs) : {};
  } catch {
    logger.warn('Corrupted last_agent_timestamp in DB, resetting');
    lastAgentTimestamp = {};
  }

  // 加载会话信息和已注册群组
  sessions = getAllSessions();
  registeredGroups = getAllRegisteredGroups();
  logger.info(
    { groupCount: Object.keys(registeredGroups).length },
    'State loaded',
  );
}

/**
 * 将当前运行时状态保存到数据库
 * 在状态变更后调用以确保持久化
 */
function saveState(): void {
  setRouterState('last_timestamp', lastTimestamp);
  setRouterState('last_agent_timestamp', JSON.stringify(lastAgentTimestamp));
}

// ============================================================
// 群组注册管理
// ============================================================

/**
 * 注册一个新群组到 RClaw 系统
 *
 * 执行的操作：
 * 1. 验证群组文件夹路径的有效性
 * 2. 将群组添加到内存中的注册表
 * 3. 持久化到数据库
 * 4. 创建群组所需的目录结构
 *
 * @param jid - 群组的唯一标识符（Jabber ID）
 * @param group - 群组的配置信息
 */
function registerGroup(jid: string, group: RegisteredGroup): void {
  let groupDir: string;
  try {
    // 解析并验证群组文件夹路径
    groupDir = resolveGroupFolderPath(group.folder);
  } catch (err) {
    logger.warn(
      { jid, folder: group.folder, err },
      'Rejecting group registration with invalid folder',
    );
    return;
  }

  // 添加到内存注册表
  registeredGroups[jid] = group;

  // 持久化到数据库
  setRegisteredGroup(jid, group);

  // 创建群组日志目录
  fs.mkdirSync(path.join(groupDir, 'logs'), { recursive: true });

  logger.info(
    { jid, name: resolveAgentName(jid), folder: group.folder },
    'Group registered',
  );
}

/**
 * 获取可供代理使用的可用群组列表
 *
 * 返回所有已知群组的信息，包括：
 * - JID 和名称
 * - 最后活动时间
 * - 是否已注册到 RClaw
 *
 * 列表按最后活动时间排序，最活跃的群组排在前面
 *
 * @returns 可用群组数组
 */
export function getAvailableGroups(): import('./container-runner.js').AvailableGroup[] {
  const chats = getAllChats();
  const registeredJids = new Set(Object.keys(registeredGroups));
  const owners = getAgentOwnerDirectory();

  // 1. 从 chats 表获取有聊天记录的群组
  const fromChats = chats
    // Web 客户端里的 Agent 私聊在 chats.is_group 是 0，但它们同样是已注册的
    // 可用 Agent，必须走这条（按 last_message_time），不能掉进下面的 added_at 回退。
    .filter((c) => c.jid !== '__group_sync__' && (c.is_group || registeredJids.has(c.jid)))
    .map((c) => ({
      jid: c.jid,
      // ★ 唯一口径：resolveAgentName（① 用户侧 → ② message 表），
      //   它会拒掉"name 恰好是 jid"的脏数据 ✗ —— 快照里绝不出现 jid ★
      name: resolveAgentName(c.jid),
      lastActivity: normalizeChatTimestamp(c.last_message_time),
      isRegistered: registeredJids.has(c.jid),
      isMain: registeredGroups[c.jid]?.isMain || false,
      owner: owners[c.jid],
    }));

  // 2. 补充 registered_groups 里有但 chats 里没有的 Agent
  const chatJids = new Set(fromChats.map((g) => g.jid));
  for (const [jid, group] of Object.entries(registeredGroups)) {
    if (!chatJids.has(jid)) {
      fromChats.push({
        jid: jid,
        name: resolveAgentName(jid),
        lastActivity: normalizeChatTimestamp(group.added_at),
        isRegistered: true,
        isMain: group.isMain || false,
        owner: owners[jid],
      });
    }
  }

  // 按最后活动时间排序
  fromChats.sort((a, b) => b.lastActivity.localeCompare(a.lastActivity));
  return fromChats;
}

/**
 * 设置已注册群组的内部方法（用于测试）
 * @internal - 仅供测试使用
 */
export function _setRegisteredGroups(
  groups: Record<string, RegisteredGroup>,
): void {
  registeredGroups = groups;
}

// ============================================================
// 消息处理核心逻辑
// ============================================================

/**
 * 处理群组的所有待处理消息
 *
 * 当轮到某个群组处理消息时调用此函数。
 * 函数会：
 * 1. 获取该群组自上次处理后的所有新消息
 * 2. 检查是否需要触发词（对于非主群组）
 * 3. 在容器中启动 AI 代理处理消息
 * 4. 将代理的响应发送回聊天通道
 *
 * @param chatJid - 群组的 JID
 * @returns 是否处理成功（失败时可能需要重试）
 */
async function processGroupMessages(chatJid: string): Promise<boolean> {
  const group = registeredGroups[chatJid];
  if (!group) return true;

  // 新一轮开始 → 解除该 agent 的"拒接"状态（取消时置上的）
  notifyAgentState('resume', chatJid);
  

  // 查找负责该群组的消息通道
  const channel = findChannel(channels, chatJid);
  if (!channel) {
    logger.warn({ chatJid }, 'No channel owns JID, skipping messages');
    return true;
  }

  // 判断是否为主群组（主群组拥有更高权限）
  const isMainGroup = group.isMain === true;

  // 获取上次代理处理后的所有消息
  const sinceTimestamp = lastAgentTimestamp[chatJid] || '';
  const missedMessages = getMessagesSince(
    chatJid,
    sinceTimestamp,
    ASSISTANT_NAME,
  );

  // 如果没有新消息，直接返回
  if (missedMessages.length === 0) return true;
   // 设置时区（冷启动）
  const lastMsg = missedMessages[missedMessages.length - 1];
   if (lastMsg?.user_timezone) {
       setUserTimezone(lastMsg.user_timezone);
   }
   //logger.info( {lastMsg}, 'Last message' );
  // 对于非主群组，检查是否需要触发词
  if (!isMainGroup && group.requiresTrigger !== false) {
    const allowlistCfg = loadSenderAllowlist();
    const hasTrigger = missedMessages.some(
      (m) =>
        TRIGGER_PATTERN.test(m.content.trim()) &&
        (m.is_from_me || isTriggerAllowed(chatJid, m.sender, allowlistCfg)),
    );
    // 如果没有有效触发词，不处理消息
    if (!hasTrigger) return true;
  }

  // 格式化消息供代理使用
  const lastMissed = missedMessages[missedMessages.length - 1];
  const prompt = formatMessages(missedMessages, getUserTimezone(),
    lastMissed?.user_location, lastMissed?.user_device);

  // ★这一（批）消息的 id：取这批里【最新那条】的 id★（用户 2026-10-14 定）
  //   容器会把整批合成【一条】user 消息写进会话文件 ⇒ 给它一个身份：
  //     · 客户端自己发的那条（id = clientMsgId）通常正是最新那条 ⇒ 客户端按 id 对账 ✓
  //     · 服务端注入的消息（task / 内部 / 改名）⇒ 与实时推送同一个 id ⇒ 按 id 去重 ✓
  //   为什么取最新而不是最早：客户端"我刚发的那条"永远是最新的 ⇒ 能对上 ✓
  const batchMessageId = String(lastMissed?.id || '');

  // 保存当前光标位置，以便在错误时回滚
  const previousCursor = lastAgentTimestamp[chatJid] || '';

  // 更新光标到最新消息
  lastAgentTimestamp[chatJid] =
    missedMessages[missedMessages.length - 1].timestamp;
  saveState();
  // 交给 Agent：生成批次号并标记这一批（按 batch_id 精确更新，不靠时间范围推断）
  currentBatchId[chatJid] = `b-${chatJid}-${Date.now()}`;
  touchAgentActivity(chatJid);
  markBatchProcessing(chatJid, previousCursor, currentBatchId[chatJid]);
  pushAgentState(chatJid);   // ★状态推送：开始处理 ✓

  logger.info(
    { group: group.name, messageCount: missedMessages.length },
    'Processing messages',
  );

  // 空闲关停计时器已经改成模块级的 idleTimer（每个 chat 一份），
  // 因为"容器常驻 + 后续消息走 ipc/input/ 喂进去"这条路径不会重新进入本函数：
  // 局部计时器会带着上一轮的时间戳继续倒计时，把正在干活的容器关掉。
  // 语义（重置时机 / pending 题目推迟 / 到点回收）见 src/idle-timer.ts。

  // 显示打字状态指示器
  await channel.setTyping?.(chatJid, true);
  let hadError = false;
  // 容器是否已经给出终态结果（handleAgentResult 已用容器给的 failureCode 落库）
  let agentResultHandled = false;
  let outputSentToUser = false;

  // ============================================================
  // 重试状态上报：容器正在退避重试（还没出结果）
  //
  //   1. 落库：这一批 → agent_status='retrying'，retry_count=当前重试序号
  //   2. 推送：给手机推一条 type:'retrying' 的瞬时状态消息
  //      （沿用 process 消息那条推送通道，不走会话文件、不进聊天记录）
  // 注意：retrying 不是本轮结果，绝不能触发 onAgentResult。
  // ============================================================
  const onAgentRetry = (
    retryChatJid: string,
    retry: { attempt: number; max: number; delayMs: number; failureCode: string },
  ) => {
    const targetJid = retryChatJid || chatJid;
    touchAgentActivity(targetJid);
    const batchId = currentBatchId[targetJid] || currentBatchId[chatJid];
    // 没有活跃批次 = 这一批已经有结论（已取消 / 已回复 / 已失败）：
    // 不再落库、也不再推"重试中"，否则用户点了停止之后还会看到重试态。
    if (!batchId) {
      logger.debug({ chatJid: targetJid }, 'Agent retry received but no active batch, skipped');
      return;
    }
    // 兜底：容器没带 failureCode / delayMs 时也不能推成 "undefined"/NaN
    const retryFailureCode = retry.failureCode || 'AGENT_ERROR';
    const retryDelayMs = retry.delayMs > 0 ? retry.delayMs : 0;
    try {
      markBatchRetrying(targetJid, batchId, retry.attempt, retry.max, retry.failureCode);
    } catch (err) {
      logger.warn({ chatJid: targetJid, batchId, err }, 'markBatchRetrying failed, ignored');
    }
    logger.info(
      {
        chatJid: targetJid,
        attempt: retry.attempt,
        max: retry.max,
        delayMs: retry.delayMs,
        failureCode: retry.failureCode,
      },
      'Agent retrying',
    );
    try {
      channel
        .sendMessage({
          type: 'retrying',
          id: '',
          to: targetJid,
          // 保留 `retrying A/B` 前缀：主题按这个格式解析出原因和等待时间
          items: [{ content: `retrying ${retry.attempt}/${retry.max} ${retryFailureCode} ${retryDelayMs}` }],
          timestamp: Date.now(),
          groupFolder: group.folder,
        })
        .catch((err) => {
          logger.warn({ chatJid: targetJid, err }, 'Failed to push retry status, ignored');
        });
    } catch (err) {
      logger.warn({ chatJid: targetJid, err }, 'Failed to push retry status, ignored');
    }
  };

  // ============================================================
  // 重试恢复上报：容器明确说"我重试成功了、恢复正常"
  //
  //   → 把这一批的 agent_status 从 'retrying' 改回 'processing'
  //   → 前端每 ~3 秒轮询会话状态，看到 processing 后"重试中"提示自动消失
  //     （不需要再推一条消息：主题的状态来自轮询，不来自推送）
  //   → 没有活跃批次就跳过（说明这批已经有结论了，不能再改）
  // ============================================================
  const onAgentResume = (resumeChatJid: string) => {
    const targetJid = resumeChatJid || chatJid;
    touchAgentActivity(targetJid);
    const batchId = currentBatchId[targetJid] || currentBatchId[chatJid];
    if (!batchId) {
      logger.debug({ chatJid: targetJid }, 'Agent resume received but no active batch, skipped');
      return;
    }
    try {
      const changed = markBatchResumed(batchId);
      pushAgentState(targetJid);   // ★状态推送：重试成功 ⇒ processing ✓
      logger.info(
        { chatJid: targetJid, batchId, changed },
        'Agent resumed after retry, status back to processing',
      );
    } catch (err) {
      logger.warn({ chatJid: targetJid, batchId, err }, 'markBatchResumed failed, ignored');
    }
  };

  // 在容器中运行 AI 代理
  const msgType = lastMsg?.type || 'message';

  // ============================================================
  // 【修复】一轮开始就重置空闲计时器
  //
  // 真机故障（callId=9ecb87dc-e886-4557-8429-b1ec71508204）：
  // 上一回合最后一次结果 11:51:49 起算 6 分钟 → 11:57:49 到点关停；
  // 而 ask_user 那一轮 11:57:19 才开始。计时器带着上一轮的时间戳继续倒计时，
  // 把正在干活的容器关了，后端随后落盘的答案没人读。
  // 所以"新一轮开始"必须重置计时器：容器在干活，就绝不能因空闲被杀。
  // ============================================================
  idleTimer.reset(chatJid);

  const output = await runAgent(group, prompt, chatJid, msgType, async (result) => {
    // ============================================================
    // 【修复】容器的【任何】输出都算"还在干活" → 一律重置空闲计时器
    //
    // 原来只在 result.result 非空（真实回复）时才重置，于是：
    //   - busy 心跳（result 恒为 null）喂不饱这条空闲关停路径，
    //     只喂饱了 container-runner.ts 的硬超时 resetTimeout；
    //   - error / no_content / cancelled 这些同样是"容器有反应"的信号也被忽略。
    // 结果就是长工具调用（典型：阻塞 30 分钟的 ask_user）跑在中途被关掉 stdin，
    // 容器直接 process.exit(0)，答案文件永远没人读。
    // 现在把重置提到回调最前面，不看 status、不看 result。
    // ============================================================
    idleTimer.reset(chatJid);

    // 终态输出（success/error/cancelled/no_content）才是这一轮真正结束；
    // busy / retrying 只是中间心跳，不能叫醒等待停止的人。
    if (result.status !== 'busy' && result.status !== 'retrying') {
      resolveTurnEndWaiters(chatJid);
    }

    // 流式输出回调 - 每个代理结果都会调用
    if (result.result) {
      const raw =
        typeof result.result === 'string'
          ? result.result
          : JSON.stringify(result.result);

      // // 剥离 <internal>...</internal> 内部推理标签
      // const text = raw.replace(/<internal>[\s\S]*?<\/internal>/g, '').trim();

      logger.info({ group: group.name }, `Agent output: ${raw.slice(0, 200)}`);

      // 发送响应给用户
    //   if (text) {
    //     await channel.sendMessage({
    //         type: 'message',
    //         id: '',
    //         to: chatJid,
    //         items: [{ content: text }],
    //         timestamp: Date.now(),
    //         groupFolder: group.folder
    //     });
    //     outputSentToUser = true;
    // }
    }

    // 代理完成时通知队列
    if (result.status === 'success') {
      queue.notifyIdle(chatJid);
    }

    // 代理出错时记录错误
    if (result.status === 'error') {
      hadError = true;
      // 终态已由 handleAgentResult 处理（带容器算好的 failureCode + 中文人话），
      // 下面不能再覆盖、更不能触发整批重试。
      agentResultHandled = true;
    }
  }, onAgentRetry, onAgentResume, batchMessageId);

  // 容器退出 / runAgent 返回也算这一轮已经结束（防终态输出丢失）。
  resolveTurnEndWaiters(chatJid);

  // 隐藏打字状态指示器
  await channel.setTyping?.(chatJid, false);
  // 容器已经跑完（runAgent 返回）→ 撤掉该 chat 的计时器，避免给死容器排定关停
  idleTimer.clear(chatJid);

  // ============================================================
  // 兜底：容器没了，库里却还挂着 retrying
  //
  //   正常情况：容器会给出终态（success→answered / error→failed），
  //             或者用户取消（→cancelled）—— 三种终态都会把状态改掉。
  //   异常情况：容器在重试途中【半死】（事件循环被占住 → 心跳停 → 2 分钟后被硬超时杀），
  //             它没机会报任何终态；而后端对"输出后超时"的判定是 success（idle cleanup），
  //             那条路【不写数据库】—— 于是这批就永远停在 retrying。
  //   判据：此刻容器已经退出，任何 agent_status='retrying' 都不可能再有人收尾 → 判失败。
  //   为什么不看 currentBatchId：客户端看到的就是库（状态接口读库）；
  //             而且后端重启后内存是空的，只有查库才知道真相。
  //
  //   与下面 error 分支互斥：容器报了 error 的话，handleAgentResult 早就把状态改成 failed 了，
  //   这里查不到 retrying → 不会触发。
  // ============================================================
  if (hasRetryingMessages(chatJid)) {
    const abandoned = markRetryingMessagesFailed(
      chatJid,
      'AGENT_RETRY_FAILED',
      'container exited while retrying (no terminal status)',
    );
    if (abandoned > 0) {
      logger.warn(
        { group: group.name, chatJid, markedFailed: abandoned },
        'Abandoned retrying messages marked failed',
      );
      pushAgentState(chatJid);   // ★状态推送：重试耗尽 ⇒ failed ✓
    }
    delete currentBatchId[chatJid];
  }

  // 处理错误情况
  if (output === 'error' || hadError) {
    // 如果已经向用户发送了输出，不回滚光标以避免重复消息
    if (outputSentToUser) {
      logger.warn(
        { group: group.name },
        'Agent error after output was sent, skipping cursor rollback to prevent duplicates',
      );
      return true;
    }

    // 关键：**不再回滚游标**，并且**返回 true**。
    //
    // 历史坑（真机复现）：这里原来 return false —— runForGroup 会把它当成
    // "这批没处理成功"，于是 scheduleRetry 再整批重跑（5/10/20/40/80 秒，最多 5 次）。
    // 结果就是"容器内已经在重试（单次调用 5 次）+ 后端又整批重试 5 次"叠加：
    //   · 同一个失败被重复上报，标记了 failed 的消息又被重新派发、状态被打回；
    //   · 前端刚显示的失败原因（! + 人话）过几秒就消失，用户以为"标记丢了"。
    // 现在语义明确：容器**已经给出终态**（成功或失败）就算这一批处理完毕，
    // 整批重试只留给"容器根本没跑起来/抛异常"那种情况（runForGroup 的 catch 分支）。
    if (agentResultHandled) {
      logger.warn(
        { group: group.name },
        'Agent error already reported with failure code, skipping fallback mark and batch retry',
      );
      return true;
    }

    // 兜底：容器报了 error 但没有终态回调（例如缺 chatJid），这里补一次通用失败标记，
    // 依然**不触发整批重试**。
    const failed = currentBatchId[chatJid]
      ? markBatchFailed(currentBatchId[chatJid], 'AGENT_ERROR', 'agent error (no terminal callback; see container logs)')
      : markMessagesFailedSince(chatJid, previousCursor, 'AGENT_ERROR', 'agent error (no terminal callback; see container logs)');
    logger.warn(
      { group: group.name, markedFailed: failed },
      'Agent error: messages marked as failed (fallback), no batch retry',
    );
    return true;
  }

  // 成功：批次最后一条 = answered，同批其余 = absorbed
  try {
    const r = currentBatchId[chatJid]
      ? markBatchAnswered(currentBatchId[chatJid])
      : markMessagesAnsweredSince(chatJid, previousCursor);
    pushAgentState(chatJid);   // ★状态推送：处理完成 ✓
    delete currentBatchId[chatJid];
    logger.debug({ chatJid, ...r }, 'messages marked: answered / absorbed');
  } catch (_e) { /* ignore */ }

  return true;
}

// ============================================================
// AI 代理执行
// ============================================================

/**
 * 在容器中运行 AI 代理
 *
 * 此函数负责：
 * 1. 准备任务快照（任务列表、可用群组等）
 * 2. 创建容器并启动代理
 * 3. 处理流式输出
 * 4. 管理会话状态
 *
 * @param group - 要运行代理的群组配置
 * @param prompt - 格式化后的消息提示词
 * @param chatJid - 聊天 JID
 * @param onOutput - 可选的输出回调函数
 * @param onAgentRetry - 可选的重试状态回调（容器退避重试时落库 + 推送）
 * @returns 执行结果状态
 */
async function runAgent(
  group: RegisteredGroup,
  prompt: string,
  chatJid: string,
  msgType: string,
  onOutput?: (output: ContainerOutput) => Promise<void>,
  onAgentRetry?: (
    chatJid: string,
    retry: { attempt: number; max: number; delayMs: number; failureCode: string },
  ) => void,
  onAgentResume?: (chatJid: string) => void,
  /** ★这一（批）消息的 id★（带进容器 ⇒ 容器写会话就用它 ✓ 见 pushUserMessage.ts） */
  messageId?: string,
): Promise<'success' | 'error'> {
  const isMain = group.isMain === true;
  const sessionId = sessions[group.folder];

  // 更新任务快照供容器读取（按群组过滤）
  const tasks = getAllTasks();
  writeTasksSnapshot(
    group.folder,
    isMain,
    tasks.map((t) => ({
      id: t.id,
      groupFolder: t.group_folder,
      prompt: t.prompt,
      schedule_type: t.schedule_type,
      schedule_value: t.schedule_value,
      status: t.status,
      next_run: t.next_run,
    })),
  );

  // 更新可用群组快照（仅主群组可查看所有群组）
  const availableGroups = getAvailableGroups();
  writeGroupsSnapshot(
    group.folder,
    isMain,
    availableGroups,
    new Set(Object.keys(registeredGroups)),
  );

  // 包装输出回调以跟踪会话 ID
  const wrappedOnOutput = onOutput
    ? async (output: ContainerOutput) => {
        touchAgentActivity(chatJid);
        if (output.newSessionId) {
          sessions[group.folder] = output.newSessionId;
          setSession(group.folder, output.newSessionId);
        }
        await onOutput(output);
      }
    : undefined;

  try {
    // 启动容器中的代理
    const output = await runContainerAgent(
      group,
      {
        prompt,
        sessionId,
        groupFolder: group.folder,
        chatJid,
        isMain,
        msgType,
        // ★这条（批）消息的 id★：容器写会话文件时【有给就用给的】✓
        messageId,
        //assistantName: ASSISTANT_NAME,
      },
      (proc, containerName) =>
        queue.registerProcess(chatJid, proc, containerName, group.folder),
      wrappedOnOutput,
      // A. 回复落地时上报结果（容器常驻，函数返回值不会及时到达）
      (resultChatJid, status, errorText, failureCode) =>
        handleAgentResult(resultChatJid || chatJid, status, errorText, failureCode),
      // B. 重试进度上报（容器退避重试，不当作本轮结果）
      onAgentRetry
        ? (resultChatJid, retry) => onAgentRetry(resultChatJid || chatJid, retry)
        : undefined,
      // C. 重试恢复上报（容器说"重试成功了"，把 agent 状态改回 processing）
      onAgentResume
        ? (resultChatJid) => onAgentResume(resultChatJid || chatJid)
        : undefined,
    );

    // 更新会话 ID
    if (output.newSessionId) {
      sessions[group.folder] = output.newSessionId;
      setSession(group.folder, output.newSessionId);
    }

    // 处理错误状态
    if (output.status === 'error') {
      logger.error(
        { group: group.name, error: output.error },
        'Container agent error',
      );
      return 'error';
    }

    return 'success';
  } catch (err) {
    logger.error({ group: group.name, err }, 'Agent error');
    return 'error';
  }
}

// ============================================================
// 消息状态闭环 + 取消（停止）
// ============================================================

/**
 * 推送一条【状态】给手机端（状态一变就推 ✓）
 *
 * ★ 分工（用户定稿）★
 *   · HTTP API        = 进 webview / 兜底时同步一次 ✓（也可以不调，见 state_snapshot ✓）
 *   · WS 推送（这里）  = 在线时的实时更新 ✓（和 message / trace 一个路子 ✓）
 *   · state_snapshot  = 鉴权通过后主动发一次【所有 agent 的最小状态】✓（在 websocketHandler 里 ✓）
 *
 * ★ 载荷（和 GET /status 的响应体【逐字段相同】）★
 *   { type:'state', to: jid, id:'', items:[], timestamp, groupFolder,
 *     state: buildAgentState(jid) }      ← 同一个函数 ⇒ 天然一致 ✓
 *
 * 解析不到 group folder 或通道时直接跳过；任何异常只记日志，绝不影响主流程 ✓
 *
 * @param chatJid - 聊天 JID
 */
function pushAgentState(chatJid: string): void {
  try {
    const groupFolder = registeredGroups[chatJid]?.folder;
    if (!groupFolder) {
      logger.warn({ chatJid }, 'pushAgentState: group folder not found, skipped');
      return;
    }
    const channel = findChannel(channels, chatJid);
    if (!channel) {
      logger.warn({ chatJid }, 'pushAgentState: no channel owns JID, skipped');
      return;
    }
    channel
      .sendMessage({
        type: 'state',                       // ★统一：所有状态都走 'state' ✓（不再各自占一个 type ✗）
        id: '',
        to: chatJid,
        items: [],
        timestamp: Date.now(),
        groupFolder,
        state: buildAgentState(chatJid),     // ★和 API 同一个函数、同一个对象 ✓
      })
      .catch((err) => {
        logger.warn({ chatJid, err }, 'Failed to push agent state, ignored');
      });
  } catch (err) {
    logger.warn({ chatJid, err }, 'Failed to push agent state, ignored');
  }
}

/**
 * ask_user 题目推送（type:'ask'）
 *
 * 与 pushAgentState 走同一条通道：items[0].content 就是题目/答案的 JSON 字符串。
 * 推送失败只记日志 —— 手机端还有状态接口对账兜底。
 */
async function pushAsk(data: {
  type: string;
  id: string;
  to: string;
  items: Array<{ content: string; caption?: string; text?: string }>;
  timestamp: number;
  groupFolder: string;
}): Promise<void> {
  const channel = findChannel(channels, data.to);
  if (!channel) {
    logger.warn({ jid: data.to }, 'ask_user push: no channel owns JID, pushed skipped');
    return;
  }
  await channel.sendMessage(data);
}

/**
 * 容器的回合结果上报入口
 *
 * 容器是常驻的（回复后不退出），runAgent 的返回值不会及时到达，
 * 所以 `runContainerAgent` 在解析到容器输出时回调这里，由它写库：
 *   - success → 当前批次 answered（最后一条）/ absorbed（其余）
 *   - error   → 当前批次 failed（失败码走 classifyAgentError 归类）
 *
 * 写库后清掉批次号；找不到批次时只打日志，绝不抛异常。
 *
 * @param chatJid - 聊天 JID
 * @param status - 容器上报的结果
 * @param errorText - 容器给的原始错误文本（仅 error 时有）
 * @param failureCode - 容器算好的失败码（仅 error 时有；老的容器可能不传，
 *   此时 classifyAgentError 落回关键词兜底，行为与改动前一致）
 */
function handleAgentResult(
  chatJid: string,
  status: 'success' | 'error',
  errorText?: string,
  failureCode?: string,
): void {
  try {
    // "回复优先"：被取消过的批次仍然保留在这里，
    // 只要容器随后真的产出了回复，就把 cancelled 覆盖成 answered / absorbed。
    const cancelled = cancelledBatchId[chatJid];
    const batchId = currentBatchId[chatJid] || (status === 'success' ? cancelled : undefined);

    if (!batchId) {
      logger.debug({ chatJid, status }, 'Agent result received but no active batch, skipped');
      return;
    }

    if (status === 'success') {
      const r = markBatchAnswered(batchId);
      pushAgentState(chatJid);   // ★状态推送：处理完成 ✓
      logger.info({ chatJid, batchId, ...r }, 'Agent result: messages marked answered / absorbed');
    } else {
      const cls = classifyAgentError(errorText || '', failureCode);
      // failure_text 是【原始错误文本】（诊断用，前端当"原始错误"附在末尾）；
      // 给用户看的中文由主题按 cls.code 自己渲染 —— 后端不下发 UI 文案。
      // 原始错误按上限截断后再落库（超长报错不整段塞进 DB / 不下发前端）
      const failed = markBatchFailed(batchId, cls.code, (errorText || '').trim().slice(0, AGENT_ERROR_RAW_MAX));
      logger.warn({ chatJid, batchId, code: cls.code, failed }, 'Agent result: messages marked failed');
      // 终态推送：重试跑完后容器不会再推任何消息，
      // 主动推一条 failed 让手机端立刻显示失败原因（轮询兜底）
      pushAgentState(chatJid);   // ★状态推送：终态 failed ✓
    }

    delete currentBatchId[chatJid];
    if (cancelled === batchId) delete cancelledBatchId[chatJid];
  } catch (err) {
    // 状态更新失败不能影响主流程
    logger.warn({ chatJid, status, err }, 'handleAgentResult failed, ignored');
  }
}

/**
 * 取消（停止）某个会话当前正在处理的回合
 *
 * 流程：
 *   1. 没有当前批次 → 直接返回 false（没有正在处理的回合）
 *   2. 通过 IPC 输入目录写一个 { type: 'stop', chatJid } 文件通知容器
 *      （与 group-queue.sendToActiveContainer 用同一套目录约定和原子写入方式）
 *   3. 把这批还没有结论的消息标记为 cancelled
 *   4. 释放当前批次（记入 cancelledBatchId，保证"回复优先"仍能生效）
 *
 * @param chatJid - 聊天 JID
 * @param clientMsgId - 可选。触发这次取消的那条消息的幂等键。
 *                     用于覆盖"消息还在上传、尚未入库"这个窗口（见下方登记表）。
 * @returns 是否真的发出了取消（含"已登记待作废"）
 */

// ============================================================
// 「待作废」的 clientMsgId 登记表
// ============================================================
//
// 场景：用户发了一张 10 MB 的图，图还在上传（消息**尚未入库**），此时点停止。
//
// 那一刻 markPendingMessagesCancelled() 改到 0 行 —— 因为库里根本没有这条消息，
// 于是取消被静默丢弃；几十秒后图传完、消息照常入库、Agent 照常回复。
//
// 所以这里把"还没到的那条消息"的 client_msg_id 先记下来。它随后入库时
// （websocketHandler 的消息分支）会被直接标成 cancelled，而
// getMessagesSince / markBatchProcessing 都已排除 cancelled → 永不派发。
//
// 为什么用 client_msg_id 而不是 chatJid：
//   1. 精确 —— 不会误伤"点了停止之后又新发的那条"
//   2. 阶段 3 起 client_msg_id 在重发时复用，所以即使重传也仍然命中
const pendingCancelMsgIds = new Map<string, number>();

/** TTL：够覆盖一个大文件的上传窗口即可，过期即清（防内存泄漏） */
const PENDING_CANCEL_TTL_MS = 10 * 60 * 1000;

/** 登记一个"还没到就已经被取消"的 clientMsgId */
export function rememberCancelledClientMsgId(clientMsgId: string): void {
  const now = Date.now();
  pendingCancelMsgIds.set(clientMsgId, now);
  for (const [id, ts] of pendingCancelMsgIds) {
    if (now - ts > PENDING_CANCEL_TTL_MS) pendingCancelMsgIds.delete(id);
  }
}

/**
 * 该 clientMsgId 是否已被取消。**命中即消费** —— 同一条只会被作废一次。
 */
export function consumeCancelledClientMsgId(clientMsgId: string): boolean {
  if (!pendingCancelMsgIds.has(clientMsgId)) return false;
  pendingCancelMsgIds.delete(clientMsgId);
  return true;
}

/**
 * 通知宿主侧服务某个 agent 的取消/恢复状态
 *
 * 覆盖三个控制口：浏览器 / 模型 vision / 模型 embedding
 *
 * · 为什么走本地 Unix socket 而不是请求文件：这些服务的 worker 都是【单线程串行】的，
 *   卡在一次调用上时读不到任何请求文件，写文件只会排在后面（等于没生效）。
 *   控制口是独立线程，worker 阻塞时照样能收。
 * · agent = chatJid（容器侧 config.jid，见 builtin/utils/browserService.ts:100）
 * · 纯 best-effort：异步 + 200ms 兜底 + unref，失败只记日志，绝不影响取消本身
 */
function notifyAgentState(action: 'cancel' | 'resume', chatJid: string): void {
  const socks = ['browser.sock', 'model-vision.sock', 'model-embedding.sock'];
  for (const name of socks) {
    try {
      const sockPath = path.join(DATA_DIR, 'run', name);
      if (!fs.existsSync(sockPath)) {
        logger.debug({ chatJid, name, action }, 'notifyAgentState: ctrl socket not running, skip');
        continue;
      }
      const sock = net.connect(sockPath);
      sock.unref();
      sock.setTimeout(200);
      sock.on('connect', () => sock.write(JSON.stringify({ action, agent: chatJid })));
      sock.on('data', () => {
        logger.info({ chatJid, name, action }, 'notifyAgentState: sent');
        sock.end();
      });
      sock.on('timeout', () => { logger.warn({ chatJid, name }, 'notifyAgentState: timeout'); sock.destroy(); });
      sock.on('error', (err) => { logger.warn({ chatJid, name, err }, 'notifyAgentState: unavailable'); sock.destroy(); });
    } catch (err) {
      logger.warn({ chatJid, name, err }, 'notifyAgentState: failed');
    }
  }
}

export function cancelAgentTurn(chatJid: string, clientMsgId?: string): boolean {
  // 守卫：该会话还有未结算的题目（agent 状态 = asking）→ 拒绝取消整轮（0 变更）。
  // 题目只能由用户显式作答/掐断（ask-answer 的 action:'cancel'），
  // 不能被"停止"连带作废；返回 false 与既有"没能取消"的语义一致。
  if (getPendingUserQuestion(chatJid)) {
    logger.warn({ chatJid }, 'cancelAgentTurn refused: a question batch is pending (asking)');
    return false;
  }

  // ★ 用户点停止：该聊天 pending 的邀请码授权直接撤掉，弹窗随之消失。
  //   不写工具响应文件：这一轮被停止，等于这次工具调用没有返回值。
  try {
    const cancelledInviteAuth = cancelPendingInviteAuthorizationsForChat(chatJid);
    if (cancelledInviteAuth.count > 0) {
      logger.info({ chatJid, count: cancelledInviteAuth.count }, 'Pending invite authorizations withdrawn by stop');
      for (const ownerAccountId of cancelledInviteAuth.ownerAccountIds) {
        void import('./channels/handlers/websocketHandler.js')
          .then((m) => m.notifyAccountInviteAuthorizationsChanged(ownerAccountId))
          .catch(() => { /* best effort */ });
      }
    }
  } catch (err) {
    logger.warn({ chatJid, err }, 'Failed to withdraw pending invite authorizations on stop');
  }

  // 0. 有未结算的题目 → 整批掐掉（用户口径：取消 = 题目不存在了）
  //    settle 逻辑在同一 tick 内完成"落库 done(cancelled) + 写响应 IPC"，
  //    推送是异步的（失败只记日志），所以这里不用 await。
  let questionCancelled = false;
  try {
    questionCancelled = cancelPendingUserQuestion(chatJid, pushAsk);
  } catch (err) {
    logger.warn({ chatJid, err }, 'cancelAgentTurn: cancelPendingUserQuestion failed');
  }

  const batchId = currentBatchId[chatJid];
  if (!batchId) {
    // 没有活动批次 = 消息还在队列里等 message loop 派发（"发完立刻按停止"就是这个窗口）。
    // 此时必须把这批【还没派发】的消息直接作废；否则取消会被静默丢弃，
    // 几秒后消息照常派发、Agent 照常回复 —— 实测就是这个现象。
    try {
      const changed = markPendingMessagesCancelled(chatJid);
      // 容器可能已经死了：processing/retrying 也一并清掉，否则点取消毫无反应
      let stuck = 0;
      try {
        stuck = markChatStuckCancelled(chatJid);
      } catch (err) {
        logger.warn({ chatJid, err }, 'cancelAgentTurn: markChatStuckCancelled failed');
      }
      // 【阶段 5.1】changed === 0 有两种情况：
      //   a) 本来就没有待派发的消息（正常）
      //   b) 消息**还在上传**，库里还没有这一行 —— 大图/大文件点停止就是这种
      // 对 b) 必须把它的 clientMsgId 登记下来，等它入库时直接作废，
      // 否则取消会被静默丢弃、几十秒后 Agent 照常回复。
      const lateRegistered = !!clientMsgId;
      if (clientMsgId) rememberCancelledClientMsgId(clientMsgId);
      logger.info(
        { chatJid, changed, questionCancelled, lateRegistered, clientMsgId },
        'cancelAgentTurn: no active batch, pending messages marked cancelled',
      );
      // 取消成功（含"已登记待作废"）：推一条终态，手机端立刻收起等待态
      if (changed > 0 || lateRegistered || stuck > 0) pushAgentState(chatJid);   // ★状态推送：cancelled ✓
      return changed > 0 || questionCancelled || lateRegistered || stuck > 0;
    } catch (err) {
      logger.warn({ chatJid, err }, 'cancelAgentTurn: markPendingMessagesCancelled failed');
      return questionCancelled;
    }
  }

  // 1. 写 stop 信号给容器（复用 group-queue 的 IPC 输入目录约定）
  const groupFolder = registeredGroups[chatJid]?.folder;
  if (!groupFolder) {
    logger.warn({ chatJid }, 'cancelAgentTurn: group folder not found, stop signal skipped');
  } else {
    try {
      const inputDir = path.join(DATA_DIR, 'ipc', groupFolder, 'input');
      fs.mkdirSync(inputDir, { recursive: true });
      const filepath = path.join(
        inputDir,
        `${Date.now()}-${Math.random().toString(36).slice(2, 6)}.json`,
      );
      const tempPath = `${filepath}.tmp`;
      // 先写临时文件再重命名（原子写入，避免容器读到半个文件）
      fs.writeFileSync(tempPath, JSON.stringify({ type: 'stop', chatJid }));
      fs.renameSync(tempPath, filepath);
      logger.info({ chatJid, groupFolder }, 'cancelAgentTurn: stop signal written');
    } catch (err) {
      logger.warn({ chatJid, err }, 'cancelAgentTurn: failed to write stop signal');
    }

    // 1.5 通知宿主侧服务：该 agent 已取消（浏览器关会话 + 模型/浏览器拒接后续请求）
    notifyAgentState('cancel', chatJid);
  }

  // 2. 数据库：这批还没有结论的消息 → cancelled
  try {
    const changed = markBatchCancelled(batchId);
    logger.info({ chatJid, batchId, changed }, 'Agent turn cancelled (batch marked cancelled)');
    // 取消成功：推一条终态，手机端立刻收起等待态并显示“已停止”
    //（推送失败不影响主流程，手机端轮询兜底）
    if (changed > 0) pushAgentState(chatJid);   // ★状态推送：cancelled ✓
  } catch (err) {
    logger.warn({ chatJid, batchId, err }, 'cancelAgentTurn: markBatchCancelled failed');
  }

  // 3. 释放当前批次，但记住它——回复优先（容器可能仍然吐出回复）
  cancelledBatchId[chatJid] = batchId;
  delete currentBatchId[chatJid];
  return true;
}


// ============================================================
// 停止按钮的“真正结束”等待 + 停用/删除账号的批量停止
// ============================================================

function createTurnEndWaiter(chatJid: string): { promise: Promise<void>; cancel: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => { resolve = res; });
  let set = turnEndWaiters.get(chatJid);
  if (!set) { set = new Set(); turnEndWaiters.set(chatJid, set); }
  const onEnd = () => {
    set!.delete(onEnd);
    if (set!.size === 0) turnEndWaiters.delete(chatJid);
    resolve();
  };
  set.add(onEnd);
  return {
    promise,
    cancel: () => {
      set!.delete(onEnd);
      if (set!.size === 0) turnEndWaiters.delete(chatJid);
    },
  };
}

function resolveTurnEndWaiters(chatJid: string): void {
  const set = turnEndWaiters.get(chatJid);
  if (!set) return;
  for (const fn of [...set]) {
    try { fn(); } catch { /* ignore */ }
  }
}

/**
 * 对单个 Agent 模拟“停止按钮”，并等这一轮真正结束。
 *   - 有待回答的 ask_user：先走现有 cancelPendingUserQuestion（掐断题目，写 cancelled 响应）
 *   - 然后走现有 cancelAgentTurn（写 stop 信号 + 标 cancelled）
 *   - await 终态输出 / 容器结束；绝不直接 stopContainer
 * 返回值：'stopped' = 确实有活跃回合并等到终态；'idle' = 没在跑；'failed' = 有活跃但停止失败。
 */
export async function stopAgentLikeButton(chatJid: string): Promise<'stopped' | 'idle' | 'failed'> {
  const hadActiveTurn = Boolean(currentBatchId[chatJid]);
  const waiter = hadActiveTurn ? createTurnEndWaiter(chatJid) : null;

  if (getPendingUserQuestion(chatJid)) {
    try { cancelPendingUserQuestion(chatJid, pushAsk); }
    catch (err) { logger.warn({ chatJid, err }, 'stopAgentLikeButton: cancelPendingUserQuestion failed'); }
  }

  let ok = false;
  try { ok = cancelAgentTurn(chatJid); }
  catch (err) { logger.warn({ chatJid, err }, 'stopAgentLikeButton: cancelAgentTurn failed'); }

  if (!hadActiveTurn) return ok ? 'stopped' : 'idle';
  if (!ok) { waiter?.cancel(); return 'failed'; }

  await waiter!.promise;
  return 'stopped';
}

/**
 * 停用 / 删除账号时：对名下所有已注册 Agent 并行走停止按钮，等全部结束。
 * 删除流程必须在拿到本函数结果后才继续 stopContainer / 归档。
 */
export async function stopAccountAgents(userId: string): Promise<{ total: number; stopped: number; failed: string[] }> {
  let jids: string[] = [];
  try {
    const wizard: any = getUserWizardData(userId) || {};
    jids = Object.keys(wizard.agents || {}).filter((jid) => Boolean(registeredGroups[jid]));
  } catch (err) {
    logger.warn({ err, userId }, 'stopAccountAgents: failed to read user agents');
  }

  let stopped = 0;
  const failed: string[] = [];
  await Promise.all(jids.map(async (jid) => {
    try {
      const outcome = await stopAgentLikeButton(jid);
      if (outcome === 'stopped') stopped++;
      if (outcome === 'failed') failed.push(jid);
    } catch (err) {
      logger.warn({ err, userId, jid }, 'stopAccountAgents: stop failed');
      failed.push(jid);
    }
  }));

  logger.info({ userId, total: jids.length, stopped, failed }, 'stopAccountAgents completed');
  return { total: jids.length, stopped, failed };
}

// ============================================================
// 消息轮询循环
// ============================================================

/**
 * 启动消息轮询循环
 *
 * 这是一个无限循环，持续检查各通道的新消息。
 * 循环的核心逻辑：
 * 1. 从数据库获取所有已注册群组的新消息
 * 2. 按群组分组消息
 * 3. 对于每个有消息的群组，要么：
 *    - 将消息传递给已运行的容器（通过 IPC）
 *    - 启动新容器处理消息（如果没有运行中的容器）
 *
 * 关键特性：
 * - 使用轮询而非推送（简单可靠）
 * - 按群组调度并发控制
 * - 支持触发词机制过滤消息
 */
async function startMessageLoop(): Promise<void> {
  // 防止重复启动
  if (messageLoopRunning) {
    logger.debug('Message loop already running, skipping duplicate start');
    return;
  }
  messageLoopRunning = true;

  logger.info(`RClaw running (trigger: @${ASSISTANT_NAME})`);

  // 主轮询循环
  while (true) {
    try {
      const jids = Object.keys(registeredGroups);
      const { messages, newTimestamp } = getNewMessages(
        jids,
        lastTimestamp,
        ASSISTANT_NAME,
      );

      if (messages.length > 0) {
        logger.info({ count: messages.length }, 'New messages');

        // 立即推进"已查看"光标
        lastTimestamp = newTimestamp;
        saveState();

        // 按群组去重
        const messagesByGroup = new Map<string, NewMessage[]>();
        for (const msg of messages) {
          const existing = messagesByGroup.get(msg.chat_jid);
          if (existing) {
            existing.push(msg);
          } else {
            messagesByGroup.set(msg.chat_jid, [msg]);
          }
        }

        // 处理每个群组的消息
        for (const [chatJid, groupMessages] of messagesByGroup) {
          const group = registeredGroups[chatJid];
          if (!group) continue;

          const channel = findChannel(channels, chatJid);
          if (!channel) {
            logger.warn({ chatJid }, 'No channel owns JID, skipping messages');
            continue;
          }

          const isMainGroup = group.isMain === true;
          const needsTrigger = !isMainGroup && group.requiresTrigger !== false;

          // 对于非主群组，仅在检测到触发词时响应
          // 非触发消息累积在数据库中，当触发词到达时作为上下文
          if (needsTrigger) {
            const allowlistCfg = loadSenderAllowlist();
            const hasTrigger = groupMessages.some(
              (m) =>
                TRIGGER_PATTERN.test(m.content.trim()) &&
                (m.is_from_me ||
                  isTriggerAllowed(chatJid, m.sender, allowlistCfg)),
            );
            if (!hasTrigger) continue;
          }

          // 获取自上次代理时间戳以来的所有待处理消息
          const allPending = getMessagesSince(
            chatJid,
            lastAgentTimestamp[chatJid] || '',
            ASSISTANT_NAME,
          );
          // 记下这批消息的起点游标（用于标记 processing / answered / absorbed）
          const batchStartCursor = lastAgentTimestamp[chatJid] || '';
          // 被取消（还没派发就被用户停止）的消息一律不再喂给 Agent
          const messagesToSend = (
            allPending.length > 0 ? allPending : groupMessages
          ).filter((m) => (m as any).agent_status !== 'cancelled');
          if (messagesToSend.length === 0) continue;
          const lastMeta = messagesToSend[messagesToSend.length - 1];
          const formatted = formatMessages(messagesToSend, getUserTimezone(),
            lastMeta?.user_location, lastMeta?.user_device);

          const lastMsg = groupMessages[groupMessages.length - 1];
          if (lastMsg?.user_timezone) {
              setUserTimezone(lastMsg.user_timezone);
          }

          // 尝试通过 IPC 管道消息给已运行的容器
          const msgType = lastMsg?.type || 'message';
          // ★这一（批）消息的 id★：与冷启动同一个口径 —— 取这批里最新那条的 id ✓
          //   （它会被写进 ipc/input 的那个 json ⇒ 容器写会话文件时就用它 ✓）
          const hotBatchMessageId = String(
            (messagesToSend[messagesToSend.length - 1] as any)?.id || '',
          );
          if (queue.sendToActiveContainer(chatJid, formatted, msgType, hotBatchMessageId)) {
            // 热启动：消息成功交给活跃容器 → 在这里解除"拒接"状态
            // 冷启动走下面的 else → 由 processGroupMessages 开头那次负责
            // —— 两条路各自只喊一次，不会重复
            notifyAgentState('resume', chatJid);


            // ============================================================
            // 【修复】消息成功派发给【活跃容器】= 容器马上要干活了 → 重置空闲计时器
            //
            // 这条路径不进入 processGroupMessages（容器是常驻的，消息写 ipc/input/
            // 喂进去继续跑），所以它原来既不新建、也不重置那个局部计时器 ——
            // 真机故障就是发生在这里：11:51:49 的结果起算 6 分钟，
            // 11:57:19 这条消息喂进去让容器开始下一轮，11:57:49 计时器到点把容器关了。
            // ============================================================
            idleTimer.reset(chatJid);

            // 设置用户时区
            if (lastMsg?.user_timezone) {
              setUserTimezone(lastMsg.user_timezone);
            }

            logger.debug(
              { chatJid, count: messagesToSend.length },
              'Piped messages to active container',
            );
            lastAgentTimestamp[chatJid] =
              messagesToSend[messagesToSend.length - 1].timestamp;
            saveState();
            // 补上"送入运行中容器"这条路径的状态标记（之前缺的一处）
            try {
              currentBatchId[chatJid] = `b-${chatJid}-${Date.now()}`;
              markBatchProcessing(chatJid, batchStartCursor, currentBatchId[chatJid]);
              pushAgentState(chatJid);   // ★状态推送：开始处理 ✓
            } catch (_e) { /* ignore */ }

            // 显示打字指示器
            channel
              .setTyping?.(chatJid, true)
              ?.catch((err) =>
                logger.warn({ chatJid, err }, 'Failed to set typing indicator'),
              );
          } else {
            // 没有活跃容器 - 入队等待新容器
            queue.enqueueMessageCheck(chatJid);
          }
        }
      }
    } catch (err) {
      logger.error({ err }, 'Error in message loop');
    }

    // 等待下一次轮询
    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL));
  }
}

/**
 * 启动恢复：处理上次运行遗留的未处理消息
 *
 * 处理场景：
 * - 应用在推进时间戳后但在处理消息前崩溃
 * - 容器在处理过程中异常退出
 *
 * 通过检查每个群组的待处理消息来恢复
 */
function recoverPendingMessages(): void {
  for (const [chatJid, group] of Object.entries(registeredGroups)) {
    const sinceTimestamp = lastAgentTimestamp[chatJid] || '';
    const pending = getMessagesSince(chatJid, sinceTimestamp, ASSISTANT_NAME);
    if (pending.length > 0) {
      logger.info(
        { group: group.name, pendingCount: pending.length },
        'Recovery: found unprocessed messages',
      );
      queue.enqueueMessageCheck(chatJid);
    }
  }
}

/**
 * 确保容器系统正在运行
 *
 * 执行操作：
 * 1. 检查容器运行时是否可用
 * 2. 清理上次运行遗留的孤立容器
 */
function ensureContainerSystemRunning(): void {
  ensureContainerRuntimeRunning();
  cleanupOrphans();
}

/**
 * 旧版本把 global/ 放在 groups/global；现在所有共享目录移到 groups 同级的项目根。
 * 启动时做一次无损搬迁：groups/global → <共享根>/global。
 * 两边都存在时不覆盖任何一边，只打日志让用户决定。
 */
function migrateLegacyGlobalDir(): void {
  const legacy = path.join(GROUPS_DIR, 'global');
  if (!fs.existsSync(legacy)) return;
  if (fs.existsSync(GLOBAL_DIR)) {
    logger.warn({ legacy, GLOBAL_DIR }, 'Both legacy and new global dirs exist; skip migration');
    return;
  }
  fs.mkdirSync(path.dirname(GLOBAL_DIR), { recursive: true });
  try {
    fs.renameSync(legacy, GLOBAL_DIR);
  } catch (err) {
    logger.warn({ err, legacy, GLOBAL_DIR }, 'rename legacy global failed; trying copy');
    fs.cpSync(legacy, GLOBAL_DIR, { recursive: true });
    fs.rmSync(legacy, { recursive: true, force: true });
  }
  logger.info({ legacy, GLOBAL_DIR }, 'Migrated legacy global dir');
}

// ============================================================
// ask_user 超时兜底
// ============================================================

/** 超时扫描间隔：每分钟一次（题目本身的 30 分钟超时写在 db.ts） */
const ASK_USER_SWEEP_INTERVAL = 60 * 1000;

/**
 * 启动 ask_user 超时扫描循环
 *
 * 每分钟查一次到期但仍未结算的题目，按"没答 = 跳过"补齐后结算为 timeout：
 *   落库 done(timeout) → 写响应 IPC（容器不再阻塞）→ 推 type:'ask' done
 *   → 该 chat 没有 pending 行，Agent 状态自动从 asking 回落到 busy。
 *
 * 必须在后端做：手机 App 关着、容器还在等的时候，超时也要能结算。
 */
function startAskUserSweepLoop(): void {
  const loop = async () => {
    try {
      await sweepExpiredQuestions(Date.now(), pushAsk);
    } catch (err) {
      logger.error({ err }, 'Error in ask_user sweep loop');
    }
    setTimeout(loop, ASK_USER_SWEEP_INTERVAL);
  };
  loop();
  logger.info('ask_user sweep loop started');
}

// ============================================================
// 应用主入口
// ============================================================

/**
 * RClaw 应用主函数
 *
 * 启动顺序：
 * 1. 初始化容器运行时
 * 2. 初始化数据库
 * 3. 加载持久化状态
 * 4. 设置优雅关闭处理
 * 5. 创建并连接所有已配置的通道
 * 6. 启动任务调度器
 * 7. 启动 IPC 监视器
 * 8. 恢复待处理消息
 * 9. 启动消息轮询循环
 */
async function main(): Promise<void> {
  // 步骤 1-3: 初始化
  migrateLegacyGlobalDir();
  ensureContainerSystemRunning();
  initDatabase();
  logger.info('Database initialized');
  loadState();

  // 设置优雅关闭处理
  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Shutdown signal received');
    await queue.shutdown(10000);
    for (const ch of channels) await ch.disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  // 通道回调配置（所有通道共享）
  const channelOpts = {
    /**
     * 收到新消息时的回调
     * 负责存储消息到数据库
     */
    onMessage: (chatJid: string, msg: NewMessage) => {
      // 发送者白名单丢弃模式：在存储前丢弃不允许发送者的消息
      if (!msg.is_from_me && !msg.is_bot_message && registeredGroups[chatJid]) {
        const cfg = loadSenderAllowlist();
        if (
          shouldDropMessage(chatJid, cfg) &&
          !isSenderAllowed(chatJid, msg.sender, cfg)
        ) {
          if (cfg.logDenied) {
            logger.debug(
              { chatJid, sender: msg.sender },
              'sender-allowlist: dropping message (drop mode)',
            );
          }
          return;
        }
      }
      storeMessage(msg);
    },

    /**
     * 收到聊天元数据时的回调
     * 用于群组发现（不存储消息内容）
     */
    onChatMetadata: (
      chatJid: string,
      timestamp: string,
      name?: string,
      channel?: string,
      isGroup?: boolean,
    ) => storeChatMetadata(chatJid, timestamp, name, channel, isGroup),

    /**
     * 获取已注册群组的回调
     */
    registeredGroups: () => registeredGroups,
  };

  // 创建并连接所有已注册的通道
  // 每个通道通过 barrel import 自注册
  // 当凭证缺失时，工厂返回 null，因此未配置的通道会被跳过
  for (const channelName of getRegisteredChannelNames()) {
    const factory = getChannelFactory(channelName)!;
    const channel = factory(channelOpts);
    if (!channel) {
      logger.warn(
        { channel: channelName },
        'Channel installed but credentials missing — skipping. Check .env or re-run the channel skill.',
      );
      continue;
    }
    channels.push(channel);
    await channel.connect();
  }

  // 如果没有通道连接，致命错误退出
  if (channels.length === 0) {
    logger.fatal('No channels connected');
    process.exit(1);
  }

  // 启动子系统（独立于连接处理）
  // 任务调度器
  startSchedulerLoop({
    registeredGroups: () => registeredGroups,
    getSessions: () => sessions,
    queue,
    onProcess: (groupJid, proc, containerName, groupFolder) =>
      queue.registerProcess(groupJid, proc, containerName, groupFolder),
    sendMessage: async (data) => {
      const channel = findChannel(channels, data.to);
      if (!channel) {
          logger.warn({ jid: data.to }, 'No channel owns JID, cannot send message');
          return;
      }
      await channel.sendMessage(data);
  },
  });

  // IPC 监视器
startIpcWatcher({
  sendMessage: (data) => {
      const channel = findChannel(channels, data.to);
      if (!channel) throw new Error(`No channel for JID: ${data.to}`);
      return channel.sendMessage(data);
  },
  registeredGroups: () => registeredGroups,
  // ★建题后推状态用★（asking 是派生的，必须主动推一次 ✓）
  pushState: (jid: string) => pushAgentState(jid),
  reloadRegisteredGroups,
  registerGroup,
  syncGroups: async (force: boolean) => {
      await Promise.all(
          channels
              .filter((ch) => ch.syncGroups)
              .map((ch) => ch.syncGroups!(force)),
      );
  },
  getAvailableGroups,
  writeGroupsSnapshot: (gf, im, ag, rj) =>
      writeGroupsSnapshot(gf, im, ag, rj),
});
  // ask_user 超时兜底（30 分钟到期自动结算，App 关着也生效）
  startAskUserSweepLoop();

  // 设置消息处理函数
  queue.setProcessMessagesFn(processGroupMessages);

  // 启动兜底：上一进程遗留的 processing/retrying 没有执行者了 → 判失败
  sweepStalledTurns();
  setInterval(sweepStalledTurns, AGENT_STALL_SWEEP_MS).unref?.();

  // 恢复待处理消息
  recoverPendingMessages();

  // 启动消息轮询循环
  startMessageLoop().catch((err) => {
    logger.fatal({ err }, 'Message loop crashed unexpectedly');
    process.exit(1);
  });
}

/**
 * 运行守卫：仅在直接执行时运行，非导入时运行
 *
 * 这是 TypeScript/ES 模块的标准模式，确保：
 * - 直接运行 node dist/index.js 时执行 main()
 * - 通过 import 导入时不执行（用于测试等场景）
 */
const isDirectRun =
  process.argv[1] &&
  new URL(import.meta.url).pathname ===
    new URL(`file://${process.argv[1]}`).pathname;

if (isDirectRun) {
  main().catch((err) => {
    logger.error({ err }, 'Failed to start RClaw');
    process.exit(1);
  });
}

/**
 * 导出 registerGroup 函数供其他模块使用
 */
export { registerGroup };
