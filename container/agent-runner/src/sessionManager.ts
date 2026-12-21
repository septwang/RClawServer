/**
 * ============================================================
 * sessionManager.ts - 会话管理模块
 * ============================================================
 * 
 * 本模块负责管理对话会话的持久化存储。
 * 
 * 存储机制：
 *   - 文件存储：/workspace/group/sessions/{date}_{seq}.json
 *   - 向量存储：通过 saveConversation() 存入 LanceDB conversations 表
 * 
 * 会话文件格式：
 *   {
 *     "session_id": "20260119_1",
 *     "created_at": 1734567890000,
 *     "last_updated": 1734567890000,
 *     "message_count": 2,
 *     "messages": [
 *       { "id": "uuid", "role": "user", "content": "...", "timestamp": 1734567890000 },
 *       { "id": "uuid", "role": "assistant", "content": "...", "timestamp": 1734567890000 }
 *     ]
 *   }
 * 
 * 每条消息的 id 由 send_message 工具在推送时生成（crypto.randomUUID()），
 * sendFinalReply 拿到 messageid 后传入 appendMessage 存储。
 * 推送和存储使用同一个 id，确保前端去重准确。
 * 
 * ============================================================
 * 向量化策略（★配对向量化★）
 * ============================================================
 *
 * 一轮里可能出现多条要发出去的东西：中途汇报（send_progress）、
 * 媒体 / 卡片（send_media）、最后再来一条最终回复（send_final_reply）✓
 *
 * 策略：
 *   · 用户消息到达时（★含定时任务 / 内部 agent 消息 / 改名通知 —— 它们都是 role='user' ✓）：
 *       只写会话文件，★不向量化★，缓存进 pendingUserMessages（数组：累加不覆盖 ✓）
 *   · 中途的助手消息（send_progress / send_media）：
 *       写会话文件 + 缓存进 pendingAssistantParts ✓（★不单独向量化★）
 *   · 最终回复到达时：
 *       写会话文件，然后把【用户消息们 + 中途内容 + 最终回复】拼成一条配对内容向量化 ✓
 *       （"用户: …\n助手: …" ⇒ get_conversation_context 能召回完整上下文 ✓）
 *   · ★向量化成功之后才清空两个缓存★ ✓
 *       失败 / 被打断 / agent 没回复 ⇒ 内容留着，★下一次配对时一并带上★（绝不丢 ✓）
 *
 * ============================================================
 * 时区说明
 * ============================================================
 * 
 * 会话文件名使用本地日期（而非 UTC）。
 * 主程序通过 Docker -e TZ=... 传递时区，容器内的 new Date() 会自动使用。
 * 
 * ============================================================
 */

import fs from 'fs-extra';
import path from 'path';
import { SESSIONS_DIR } from '../builtin/utils/constants.js';
import { config } from '../builtin/utils/config.js';
import { info, error } from '../builtin/utils/logger.js';
import { FAILED_REASON_TEXT, CANCELLED_REASON_TEXT, FAILED_FALLBACK_TEXT } from '../builtin/utils/constants.js';
import { saveConversation } from '../builtin/utils/conversation.js';
import type { SessionMessage, SessionFile, TraceItem } from '../builtin/utils/types.js';

// ============================================================
// 模块级缓存
// ============================================================

/** 
 * 暂存的用户消息，等待 assistant 消息到达后配对向量化
 * 
 * 容器一次只处理一条用户消息（前端发送锁 + 阻塞处理），
 * 因此不需要队列，一个变量就够了。
 */
let pendingUserMessages: SessionMessage[] = [];

/**
 * ★中途的助手消息★（send_progress / send_media）
 *   跟 pendingUserMessages 对称：落盘 ✓ + 攒着 ✓；等最终回复到了再一起配对向量化 ✓
 *   ★被打断 / agent 没回复也不清空★ ⇒ 留到下一次配对时一并向量化 ✓
 */
let pendingAssistantParts: string[] = [];

/**
 * ★配对缓存的版本号★
 *
 * 为什么需要：saveConversation 挪到锁外做之后，"取配对快照"和"清空缓存"
 * 之间存在时间差；如果这期间别的写者又往缓存里 push（新一轮的用户消息 /
 * 中途汇报），清空就会把它的内容连带抹掉（丢内容 ✗）。
 * 版本号没变 = 缓存还是我快照时那一份 ⇒ 才允许清空 ✓
 */
let pendingVersion = 0;

// ============================================================
// ★写串行锁★（2026-10-15）
// ============================================================
//
// 为什么需要：
//   7 个写者都是【读整份 JSON 快照 → 改内存 → 整份写回】。
//   并发时两个写者读到同一份快照、各自改、各自整份写回
//   ⇒ 后写的把先写的整份覆盖 ⇒ 丢更新 ✗
//   （实测：一轮里连发 3 个文件，会话文件里只活下来 1 条 ✗）
//   writeSessionFileAtomic（tmp→fsync→rename）只保证"读者读不到半截"，
//   ★挡不住丢更新★ —— 那是两个问题，得用锁解决 ✓
//
// ★为什么这样写（上一版踩过的坑）★：
//   上一版把 7 个导出函数整体包一层 withSessionLock，
//   而锁里又 await 一个"预刷"函数、预刷也要拿同一把锁
//   ⇒ 第一次调用 appendMessage 就永久挂住（所有测试超时 rc=124）✗
//   所以这里的规矩是：
//     ① 只有一个取锁入口 runExclusive(fn) ✓
//     ② 放锁时把锁【直接转交给队首】（不是建一条无限长的 promise 链 ✓）
//     ③ 名字带 Locked 的函数 = "调用者已持锁"，内部★绝不★再取锁 ✓
//     ④ 持锁时严禁调用会自己取锁的【导出版】函数 ✓
//     ⑤ "预刷过程条目"一律放在★取锁之前★（见 flushPendingProcessing）✓
//
// ============================================================

/** 有没有人正握着写锁 */
let writeLockBusy = false;

/**
 * 排队等锁的"交接回调"（不是 promise 链 ✓）
 *   放锁时直接 resolve 队首 ⇒ 锁原地转交，队列长度 = 真实等待者数 ✓
 */
const writeLockQueue: Array<() => void> = [];

/** 取锁（没有别人就直接拿，否则排到队尾等交接） */
function acquireWriteLock(): Promise<void> {
  if (!writeLockBusy) {
    writeLockBusy = true;
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    writeLockQueue.push(resolve);
  });
}

/** 放锁：★直接把锁交给队首★（队列空才真的释放） */
function releaseWriteLock(): void {
  const next = writeLockQueue.shift();
  if (next) {
    // next() 只是 resolve 一个 promise，它的 continuation 在微任务里跑，
    // ★不会在这里递归取锁★；writeLockBusy 保持 true = 锁已经转交 ✓
    next();
  } else {
    writeLockBusy = false;
  }
}

/**
 * ★唯一的取锁入口★：fn 全程独占（读快照 → 改 → 写回 是一条原子链 ✓）
 *
 * ★fn 里面绝不能再调 runExclusive / 任何导出的写函数★
 *   （内部调"…Locked"版本 ✓，见文件里所有 *Locked 函数）
 */
async function runExclusive<T>(fn: () => Promise<T> | T): Promise<T> {
  await acquireWriteLock();
  try {
    return await fn();
  } finally {
    releaseWriteLock();
  }
}

// ============================================================
// ★过程条目合批（appendProcessing）★
// ============================================================
//
// 为什么要合批：
//   appendProcessing 一轮几十条，原来每条都"读整份 + 写整份 + fsync"
//   —— fsync 跨 VM 5~50ms ⇒ 一轮累积 1~3 秒尾延迟 ✗
//   合批之后：同一 tick / 同一小窗口冲进来的条目
//   ★合成一次"读一次 → 全推一遍 → 写一次"★ ✓
//
// 怎么保证"绝不丢"：
//   · 每条 appendProcessing 都返回一个 promise，★落盘之后才 resolve★ ✓
//   · 攒批有两条触发路径：攒够 BATCH_SIZE 立刻冲 / 小延迟到点必冲 ✓
//     ⇒ 即使调用方不调 flushSessionWrites()，条目也一定会落盘 ✓
//   · 写失败：重试；重试也失败就 resolve(false) 并 error 日志
//     ★绝不把调用方永远挂在那里★ ✓（宁可它知道"没写成"）
//
// 幂等（★别在锁上排一堆空转任务★）：
//   所有触发点都走 requestFlush()，它靠一个 flushPromise 去重 ⇒
//   同一时刻最多只有一次 flush 在跑；跑的那次用 while 循环把
//   等待期间新进来的条目一并带走 ✓
// ============================================================

/** 一批最多攒多少条就立刻冲 */
const PROCESSING_BATCH_SIZE = 20;

/** 没攒够一批时，最多等这么久（ms）就冲 —— 保证不会无限期攒着 */
const PROCESSING_FLUSH_DELAY_MS = 3;

/** 攒着等待落盘的过程条目（★调用顺序 = 数组顺序 = 落盘顺序★ FIFO ✓） */
interface PendingProcessingWrite {
  userMessageId: string;
  item: TraceItem;
  resolve: (ok: boolean) => void;
}
let pendingProcessing: PendingProcessingWrite[] = [];

/** 正在跑（或将要跑）的那一次 flush */
let flushPromise: Promise<void> | null = null;

/** 定时器（攒批窗口 / 攒够立刻冲） */
let flushTimer: ReturnType<typeof setTimeout> | null = null;
/** 当前定时器是不是"攒够一批、立刻冲"那种 */
let flushTimerImmediate = false;

/** 安排一次 flush（幂等：已经有定时器 / 已经在跑就不重复排 ✓） */
function scheduleFlush(): void {
  const immediate = pendingProcessing.length >= PROCESSING_BATCH_SIZE;
  if (flushTimer !== null) {
    // 已经排了"延迟冲"，现在攒够一批 ⇒ 升级成"立刻冲"
    if (!(immediate && !flushTimerImmediate)) return;
    clearTimeout(flushTimer);
  }
  flushTimerImmediate = immediate;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushTimerImmediate = false;
    void requestFlush();
  }, immediate ? 0 : PROCESSING_FLUSH_DELAY_MS);
}

/**
 * ★请求一次 flush（幂等）★
 *   已经在跑 ⇒ 直接返回那一次的 promise（不新排队、不空转 ✓）
 */
function requestFlush(): Promise<void> {
  if (!flushPromise) {
    flushPromise = runFlushLoop().then(
      () => { flushPromise = null; },
      (e) => { flushPromise = null; error('flushSessionWrites failed:', e); }
    );
  }
  return flushPromise;
}

/**
 * ★flush 主体★：把当前攒着的条目一次取走 → 落盘 → resolve 调用方
 *
 * 循环的用处：await 落盘期间可能又攒进来新条目（别的写者被锁挡住时也会攒），
 * 这一轮顺带把它们一起带走 ⇒ 不丢、也不用再排一次队 ✓
 * ★绝不在持锁状态下调这个函数★ —— 它自己取锁（见 flushProcessingBatchLocked）✓
 */
async function runFlushLoop(): Promise<void> {
  // guard 只是"兜底不自旋"：正常情况下 pendingProcessing 很快被清空
  for (let guard = 0; guard < 1000000; guard++) {
    if (pendingProcessing.length === 0) return;
    const batch = pendingProcessing;
    pendingProcessing = [];
    try {
      await runExclusive(() => flushProcessingBatchLocked(batch));
    } catch (e) {
      // flushProcessingBatchLocked 内部已经把这一批 resolve(false) 了，
      // 这里只是兜底日志（绝不把异常抛给 setTimeout / 未处理的 rejection ✓）
      error('flush processing batch failed:', e);
    }
  }
}

/**
 * ★把一批过程条目落盘（持锁版）★
 *   · 读一次 → 全部 push → 写一次 ✓
 *   · 找不到那条 user 消息 ⇒ 这一条 resolve(false)（★保持原有行为★：
 *     调用方（traceManager）拿到 false 会留在自己的缓冲里稍后重试 ✓）
 *   · ★落盘成功之后才 resolve(true)★ —— 先 resolve 再写的话，
 *     写失败会骗调用方"成了"（它会把自己的缓冲丢掉 ⇒ 真丢 ✗）
 *   · 写失败 ⇒ 重试 3 次；仍失败 ⇒ ★resolve(false)★ + error
 *     ★绝不永久挂住调用方★ ✓（宁可它知道"没落盘"，也不让它等到天荒地老 ✗）
 */
async function flushProcessingBatchLocked(batch: PendingProcessingWrite[]): Promise<void> {
  const current = await readCurrentSessionFile();
  if (!current) {
    // 会话文件确实不存在 ⇒ 保持原有"不写、返回 false"行为 ✓
    for (const p of batch) p.resolve(false);
    return;
  }

  // 找到并推进去了的（写完才 resolve ✓）
  const applied: PendingProcessingWrite[] = [];
  for (const p of batch) {
    const msg = current.data.messages.find((m) => m.id === p.userMessageId);
    if (!msg) {
      p.resolve(false);            // 找不到那条消息：保持原有 false 行为 ✓
      continue;
    }
    if (!Array.isArray(msg.processing)) msg.processing = [];
    msg.processing.push(p.item);
    applied.push(p);
  }

  if (applied.length === 0) return;

  current.data.last_updated = Date.now();
  try {
    await writeSessionFileAtomicWithRetry(current.path, current.data);
    for (const p of applied) p.resolve(true);     // ★写成了才说成了★
  } catch (e) {
    error('appendProcessing: write failed after retries:', e);
    for (const p of applied) p.resolve(false);    // ★不挂住调用方★
  }
}

/** 原子写 + 有限次重试（写失败不能把调用方永久挂住 ✓） */
async function writeSessionFileAtomicWithRetry(filePath: string, data: unknown): Promise<void> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await writeSessionFileAtomic(filePath, data);
      return;
    } catch (e) {
      lastErr = e;
      await new Promise((r) => setTimeout(r, 10 * (attempt + 1)));
    }
  }
  throw lastErr;
}

/**
 * ★"预刷"：把攒着的过程条目先落盘★ —— 在【取锁之前】调用 ✓
 *
 * 谁要调：任何非 appendProcessing 的写者（appendMessage / appendAssistantPart /
 *         markXxx / createNewSessionFile），保证文件里顺序是「过程 → 消息」✓
 * ★绝不在持锁时调用★（它自己会取锁 ⇒ 自己等自己 ⇒ 永久挂住 ✗）
 *
 * 为什么是循环而不是"等一次就完"：
 *   requestFlush() 返回的可能是"已经快跑完的那一次"（它的 while 正好判定为空、
 *   但 flushPromise 还没在微任务里置空）⇒ 单次 await 之后可能还留着没刷的条目，
 *   而它的定时器刚被我们清掉 ✗
 *   ⇒ 循环到"没有在跑的 flush 且缓冲区为空"为止，★这条缝隙就没有了★ ✓
 */
async function flushPendingProcessing(): Promise<void> {
  for (let i = 0; i < 100000; i++) {
    if (!flushPromise && pendingProcessing.length === 0) return;
    // 有定时器就取消，改成"现在冲"（不重复排、不空转 ✓）
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
      flushTimerImmediate = false;
    }
    await requestFlush();
  }
}

/**
 * ★对外导出：把攒着的过程条目立刻落盘★（测试 / 收尾用 ✓）
 *   导出签名是新增的，不影响任何已有调用方 ✓
 */
export async function flushSessionWrites(): Promise<void> {
  await flushPendingProcessing();
}

// ============================================================
// 工具函数
// ============================================================

/**
 * 确保会话目录存在
 */
async function ensureSessionsDir(): Promise<void> {
  await fs.ensureDir(SESSIONS_DIR);
}

/**
 * 获取本地日期字符串（用于会话文件名）
 * 
 * 格式：YYYYMMDD
 * 使用本地时区，而非 UTC
 * 
 * @returns 本地日期字符串，如 "20260119"
 */
function getLocalDateString(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}${month}${day}`;
}

/**
 * 检查文件是否超过大小限制
 * 
 * @param filePath - 文件路径
 * @returns true = 已超过限制
 */
async function isFileTooLarge(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.size >= config.sessionMaxSize;
  } catch {
    return false;
  }
}

/**
 * 从用户消息 content 中提取干净文本
 * 
 * 输入格式：
 *   <context timezone="..." />\n<messages>\n<message sender="..." time="...">真实内容</message>\n</messages>
 * 
 * 输出：真实内容。如果不是 XML 格式，直接返回原始 content。
 * 
 * @param content - 原始消息内容
 * @returns 提取后的干净文本
 */
function extractUserContent(content: string): string {
  if (!content) return content;

  // 如果不是 XML 格式，直接返回
  if (!/<message\s/i.test(content)) {
    return content;
  }

  // 匹配所有 <message> 标签内的内容
  const msgRegex = /<message[^>]*>([\s\S]*?)<\/message>/gi;
  const allItems: any[] = [];
  let match;
  while ((match = msgRegex.exec(content)) !== null) {
    const innerContent = match[1].trim();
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
  }

  if (allItems.length > 0) {
    return JSON.stringify(allItems);
  }

  return content;
}

// ============================================================
// 公开 API
// ============================================================

/**
 * 获取当前会话文件
 * 
 * 按文件名排序，取最新的一个 json 文件。
 * 
 * @returns 会话文件信息，如果没有则返回 null
 */
/**
 * ★读当前会话文件的内部实现（★不取锁★）★
 *
 * 读者不需要写锁：写者用的是 tmp→fsync→rename，读者只会看到"旧的"或"新的"✓
 * 而 Locked 写者必须用这个（而不是导出的 getCurrentSessionFile）——
 * 虽然读也不取锁、不会死锁，但一切"持锁时只能调内部函数"的规矩要统一 ✓
 */
async function readCurrentSessionFile(): Promise<{ path: string; data: SessionFile } | null> {
  await ensureSessionsDir();

  const files = await fs.readdir(SESSIONS_DIR);
  const jsonFiles = files.filter(f => f.endsWith('.json')).sort();

  if (jsonFiles.length === 0) {
    return null;
  }

  const latest = jsonFiles[jsonFiles.length - 1];
  const filePath = path.join(SESSIONS_DIR, latest);
  const data = await fs.readJson(filePath);

  return { path: filePath, data };
}

export async function getCurrentSessionFile(): Promise<{ path: string; data: SessionFile } | null> {
  return readCurrentSessionFile();
}

/**
 * 获取当前会话 ID
 * 
 * @returns 会话 ID，如果没有会话则返回 null
 */
export async function getCurrentSessionId(): Promise<string | null> {
  const current = await getCurrentSessionFile();
  return current ? current.data.session_id : null;
}

/**
 * 创建新的会话文件
 * 
 * 文件名格式：{YYYYMMDD}_{当天序号}.json
 * 序号从 1 开始，每天重置。
 * 
 * 注意：此函数只负责创建文件和写消息，不做向量化。
 * 向量化统一由 appendMessage() 处理。
 * 
 * @param initialMessage - 可选的初始消息
 * @returns 新创建的文件路径
 */
export async function createNewSessionFile(initialMessage?: SessionMessage): Promise<string> {
  // ★先把攒着的过程条目刷进"旧的"文件★（那些条目属于旧会话 ✓）
  //   —— 在【取锁之前】做，预刷自己会去取锁，不会互锁 ✓
  await flushPendingProcessing();
  return runExclusive(() => createNewSessionFileLocked(initialMessage));
}

/**
 * ★createNewSessionFile 的持锁版★（调用者必须已持锁；内部绝不再取锁 ✓）
 */
async function createNewSessionFileLocked(initialMessage?: SessionMessage): Promise<string> {
  const now = Date.now();
  const dateStr = getLocalDateString();

  await ensureSessionsDir();

  // 计算当天的会话序号
  const files = await fs.readdir(SESSIONS_DIR);
  const todayFiles = files.filter(f => f.startsWith(dateStr) && f.endsWith('.json'));
  const seq = todayFiles.length + 1;

  const filename = `${dateStr}_${seq}.json`;
  const filePath = path.join(SESSIONS_DIR, filename);

  // 用户消息提取干净文本，agent 消息直接存储
  const savedMessage = initialMessage
    ? (initialMessage.role === 'user'
        ? { ...initialMessage, content: extractUserContent(initialMessage.content) }
        : initialMessage)
    : undefined;

  // 创建新会话
  const newSession: SessionFile = {
    session_id: path.basename(filename, '.json'),
    created_at: now,
    last_updated: now,
    message_count: savedMessage ? 1 : 0,
    messages: savedMessage ? [savedMessage] : []
  };

  await writeSessionFileAtomic(filePath, newSession);
  info(`Created new session file: ${filename}`);

  // 向量化由 appendMessage() 统一处理，此处不做任何向量化操作
  return filePath;
}

/**
 * 追加消息到当前会话
 * 
 * 说明：
 *   - id 字段由 send_message 工具生成（crypto.randomUUID()），
 *     调用方必须传入，不传入则无法存储（直接返回）
 *   - 用户消息提取 XML 中的干净文本后存储
 *   - agent 消息直接存储原始 content
 *   - 用户消息先缓存不向量化，等 assistant 消息到达后配对存入向量数据库
 *   - 定时任务等无用户消息的场景，assistant 消息单独向量化
 *   - 如果文件过大，自动创建新会话文件
 * 
 * @param message - 要追加的消息，必须包含 id 字段
 */
/**
 * ★原子写会话文件（2026-10-14）★
 *
 * 为什么必须这样写：
 *   原来用 fs-extra 的 fs.writeJson → jsonfile.writeFile → fs.writeFile
 *   —— 它是 open(path,'w') 【先截断再写】✗ 没有 tmp、没有 rename、没有 fsync
 *   ⇒ 1) 写到一半进程死 / VM 被回收 ⇒ 整个会话文件半截坏掉（不只坏这一轮）✗
 *      2) 正在写的时候宿主机读 ⇒ 可能读到半截 JSON ⇒ 解析失败 ✗
 *   ⇒ 改成 tmp → fsync → rename：
 *      同目录 rename 是原子替换 ⇒ ★读者只会看到"旧的"或"新的"，绝不会看到半截★ ✓
 *      fsync 保证数据真的落盘（跨 VM ↔ macOS 那道边界）✓
 *
 * （后面 processing 会一条一条写进来 ⇒ 这个窗口会被放大，所以先修这里 ✓）
 */
async function writeSessionFileAtomic(filePath: string, data: unknown): Promise<void> {
  const tmpPath = `${filePath}.tmp`;
  const str = JSON.stringify(data, null, 2);
  // 同步版：文件才 40~150KB ⇒ 1~5ms，够便宜 ✓（而且不踩 fs-extra 的 open 类型坑 ✓）
  fs.writeFileSync(tmpPath, str, 'utf-8');
  const fd = fs.openSync(tmpPath, 'r+');
  try {
    fs.fsyncSync(fd);                 // 落盘（跨 VM ↔ macOS 那道边界）
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);   // ★原子替换：读者只会看到旧的或新的★
}

/**
 * ★追加一条"中途的助手消息"★（send_progress / send_media ✓）
 *   ① 照常落盘（前端 / 历史立刻可见 ✓）
 *   ② ★不单独向量化★ ⇒ 攒进 pendingAssistantParts ✓
 *   ③ 等最终回复（appendMessage）到了 ⇒ 跟用户消息 + 这条一起配对向量化 ✓
 */
export async function appendAssistantPart(message: SessionMessage): Promise<void> {
  if (!message.id) {
    error('appendAssistantPart: id is required, message was not stored');
    return;
  }
  // ★过程条目先落盘★ ⇒ 文件里顺序是「过程 → 中途消息」✓（锁外做 ✓）
  await flushPendingProcessing();
  // ★串行落盘★（读快照 → 改 → 整份写回只能有一个人在做 ✓）
  await runExclusive(() => appendAssistantPartLocked(message));
}

/**
 * ★appendAssistantPart 的持锁版★（调用者必须已持锁；内部绝不再取锁 ✓）
 */
async function appendAssistantPartLocked(message: SessionMessage): Promise<void> {
  const current = await readCurrentSessionFile();
  if (!current) {
    // ★别静默返回★：这一行日志是用来区分"根本没写"和"写了又被整份覆盖"的 ✓
    error('appendAssistantPart: no current session file, id=' + message.id);
    return;
  }
  const saved = {
    ...message,
    content: message.role === 'user' ? extractUserContent(message.content) : message.content,
  };
  current.data.messages.push(saved);
  current.data.message_count++;
  current.data.last_updated = Date.now();
  try {
    await writeSessionFileAtomic(current.path, current.data);
  } catch (e) {
    error('appendAssistantPart: write failed id=' + message.id, e);
    throw e;
  }
  info('appendAssistantPart written id=' + message.id + ' type=' + message.type);
  pendingAssistantParts.push(saved.content);
  pendingVersion++;
}

export async function appendMessage(message: SessionMessage): Promise<void> {
  // id 必须由调用方传入（来自 send_message 工具的 messageid）
  if (!message.id) {
    error('appendMessage: id is required, message was not stored');
    return;
  }

  // 用户消息提取干净文本，agent 消息直接存储
  const savedMessage = {
    ...message,
    content: message.role === 'user' ? extractUserContent(message.content) : message.content
  };

  // ============================================================
  // ★① 先把攒着的过程条目刷进文件★（★锁外★）
  // ============================================================
  // 为什么：文件里的顺序必须是「过程 → 最终消息」。
  //   合批会把过程条目攒在内存里，如果直接写最终消息，
  //   最终消息就会排在那些过程条目【前面】✗
  //   ⇒ 写任何非 appendProcessing 的东西之前，先把这个刷下去 ✓
  // ★必须在取锁之前做★：预刷函数自己会取锁，
  //   如果持着锁等它 ⇒ 自己等自己 ⇒ 永久挂住（上一版就是这么死的 ✗）
  await flushPendingProcessing();

  // ============================================================
  // ★② 落盘：全程串行★（读快照 → 改 → 整份写回，只有一个人在做 ✓）
  // ============================================================
  const outcome = await runExclusive(() => appendMessageLocked(savedMessage));

  // ============================================================
  // ★③ 向量化：★锁外★★
  // ============================================================
  // 为什么放锁外：saveConversation 要写 LanceDB，慢！
  //   握着锁做它 = 这期间所有写者（尤其 appendProcessing）全被堵住 ✗
  //   顺序不用担心：文件已经按「过程 → 消息」落好了 ✓
  if (outcome.pairing) {
    await saveConversation(outcome.sessionId, 'assistant', outcome.pairing.content);
    // ★向量化【成功】之后才清空★（失败就别丢 ⇒ 下次还能再配 ✓）
    // 只有缓存没被别的写者动过（版本号没变）才清 ✓
    if (pendingVersion === outcome.pairing.version) {
      pendingUserMessages = [];
      pendingAssistantParts = [];
    }
  }
}

/**
 * ★appendMessage 的持锁版★（调用者必须已持锁；内部绝不再取锁 ✓）
 *
 * 只做"文件"这件事：读快照 → （必要时新建会话）→ 追加 → 整份原子写回 ✓
 * 向量化需要的材料（配对文本 + 缓存版本号）★只在这里取快照★，
 * 真正 await saveConversation 由调用者在锁外做 ✓
 */
async function appendMessageLocked(savedMessage: SessionMessage): Promise<{
  sessionId: string;
  pairing?: { content: string; version: number };
}> {
  const current = await readCurrentSessionFile();

  // ============================================================
  // 没有当前会话，创建新的
  // ============================================================
  if (!current) {
    const newPath = await createNewSessionFileLocked(savedMessage);
    // 如果是用户消息，缓存起来等 assistant 配对
    if (savedMessage.role === 'user') {
      pendingUserMessages.push(savedMessage);
      pendingVersion++;
    }
    return { sessionId: path.basename(newPath, '.json') };
  }

  // ============================================================
  // 文件过大 ⇒ 新建会话（只写文件，不向量化）
  // ============================================================
  if (await isFileTooLarge(current.path)) {
    const newPath = await createNewSessionFileLocked(savedMessage);
    if (savedMessage.role === 'user') {
      pendingUserMessages.push(savedMessage);
      pendingVersion++;
    }
    return { sessionId: path.basename(newPath, '.json') };
  }

  // ============================================================
  // 正常追加到当前会话文件
  // ============================================================
  current.data.messages.push(savedMessage);
  current.data.message_count++;
  current.data.last_updated = Date.now();
  await writeSessionFileAtomic(current.path, current.data);

  // ============================================================
  // 向量化策略（配对向量化）
  // ============================================================
  // 用户消息：缓存起来，等 assistant 到达后配对
  // assistant 消息：与缓存的用户消息拼接后一起向量化
  // 无缓存的 assistant（定时任务等）：单独向量化
  // ============================================================
  if (savedMessage.role === 'user') {
    // 缓存用户消息，等待 assistant 回复配对
    pendingUserMessages.push(savedMessage);
    pendingVersion++;
    return { sessionId: current.data.session_id };
  }

  if (savedMessage.role === 'assistant' && pendingUserMessages.length > 0) {
    // 有缓存的用户消息，配对拼接后一起向量化
    // 格式："用户: xxx\n助手: xxx"，检索时能召回完整问答上下文
    // ★最终回复★：跟【用户消息 + 中途攒下的助手内容】一起配对向量化 ✓
    const assistantAll = [...pendingAssistantParts, savedMessage.content].join('\n');
    const userAll = pendingUserMessages.map((m) => m.content).join('\n');
    const pairedContent = `用户: ${userAll}\n助手: ${assistantAll}`;
    info(`pairedContent: ${pairedContent}`);
    // ★这里只取快照、先不清空★：清空要等 saveConversation 成功（锁外做 ✓）
    return {
      sessionId: current.data.session_id,
      pairing: { content: pairedContent, version: pendingVersion }
    };
  }

  return { sessionId: current.data.session_id };
}

/**
 * 加载对话历史
 * 
 * 从最新的会话文件开始往前遍历，收集最近的 maxCount 条消息。
 * 
 * 逻辑：
 *   1. 获取 SESSIONS_DIR 下所有 JSON 文件，按文件名升序排序（旧的在前，新的在后）
 *   2. 从最新的文件（数组最后一个）开始往前遍历
 *   3. 读取当前文件的所有消息，按时间顺序添加到 allMessages 前面（用 unshift 保持顺序）
 *   4. 检查 allMessages.length 是否 >= maxCount：
 *      - 如果 >= maxCount，停止读取更早的文件
 *      - 如果 < maxCount，继续读取下一个（更旧的）文件
 *   5. 取最近 maxCount 条消息（slice(-maxCount)）
 *   6. 格式化为带时间戳的 messages 数组返回
 * 
 * @param maxCount - 最大加载条数
 * @returns 格式化后的对话历史消息数组，每条包含 role 和 content（带时间戳前缀）
 */
/**
 * 把某条消息在会话文件里标记为「已取消 / 已停止」
 *
 * 为什么必须落盘（而不是只在数据库里）：
 *   1. 前端的历史消息就是从会话文件读的 —— 只有落进文件，
 *      "已停止"才会永久显示（刷新/重进不丢），而不是内存里的乐观标记一闪就没
 *   2. 模型每次都会回放这段历史 —— 打上标记后它才知道"这条被用户取消了，
 *      不要执行"，否则被取消的消息留在历史里，下一轮会被当成正常指令执行
 *      （实测：取消的那条后来还是被搜了、还回了不相关的内容）
 *
 * @param messageId - 会话文件里那条消息的 id
 * @returns 是否找到并成功标记
 */
/**
 * ★往某条 user 消息上追加一条过程 / 思考★（2026-10-14）
 *
 * ★合批（2026-10-15）★：
 *   · 不是每条都"读+写+fsync"了 —— 先攒进 pendingProcessing ✓
 *   · 触发：攒够 PROCESSING_BATCH_SIZE 条 立刻冲 / 或者 25ms 到点冲 /
 *           或者任何非 appendProcessing 的写者（appendMessage 等）先"预刷" ✓
 *   · 一次 flush = "读一次 → 把这一批全 push → 写一次" ✓
 *     ⇒ 1000 条并发 = 1~2 次落盘，而不是 1000 次 ✓
 *   · 落盘之后才 resolve ⇒ ★绝不丢、FIFO 顺序不变★ ✓
 *
 * 返回值仍然是 Promise<boolean>（签名不变 ✓）：
 *   · true  = 确实 push 进了文件 ✓
 *   · false = 会话文件不存在 / 找不到那条消息（★保持原有行为★）✓
 */
export async function appendProcessing(
  userMessageId: string,
  item: TraceItem
): Promise<boolean> {
  if (!userMessageId || !item) return false;

  // 先入队（同一 tick 里冲进来的都进同一批 ✓），再安排 flush
  return new Promise<boolean>((resolve) => {
    pendingProcessing.push({ userMessageId, item, resolve });
    scheduleFlush();
  });
}

export async function markMessageCancelled(messageId: string, reason: string = 'USER_STOPPED'): Promise<boolean> {
  try {
    await flushPendingProcessing();     // ★过程先落盘★（锁外 ✓）
    return await runExclusive(() => markMessageCancelledLocked(messageId, reason));
  } catch (e) {
    error('markMessageCancelled failed:', e);
    return false;
  }
}

/** ★markMessageCancelled 的持锁版★（调用者必须已持锁；内部绝不再取锁 ✓） */
async function markMessageCancelledLocked(messageId: string, reason: string): Promise<boolean> {
  const current = await readCurrentSessionFile();
  if (!current) return false;
  let changed = false;
  for (const m of (current.data.messages || []) as any[]) {
    if (m.id === messageId) {
      m.cancelled = true;
      // 取消的【原因码】—— 与 failureCode 同一套思路（机器可读，中英文由 SDK 字典翻）
      m.cancelReason = reason;
      changed = true;
    }
  }
  if (changed) {
    current.data.last_updated = Date.now();
    await writeSessionFileAtomic(current.path, current.data);
  }
  return changed;
}

/**
 * 把某条消息在会话文件里标记为「处理失败」
 *
 * 为什么必须落盘（而不是只写在数据库里）：
 *   1. 前端的历史消息就是从会话文件读的 —— 只有落进文件，"本轮处理失败"
 *      才会永久显示（刷新/重进不丢）；数据库里的 agent_status 只覆盖最新一条，
 *      刷新后失败标记就全丢了
 *   2. 与 markMessageCancelled 同一层：失败和"已取消"一样，是会话文件里的终态标记
 *
 * @param messageId - 会话文件里那条消息的 id
 * @param failureCode - 失败码（与主程序 classifyLlmError 的 code 对齐）
 * @param failureText - 原始错误文本（给用户看的原始异常信息）
 * @returns 是否找到并成功标记
 */
export async function markMessageFailed(messageId: string, failureCode: string, failureText: string): Promise<boolean> {
  try {
    await flushPendingProcessing();     // ★过程先落盘★（锁外 ✓）
    return await runExclusive(() => markMessageFailedLocked(messageId, failureCode, failureText));
  } catch (e) {
    error('markMessageFailed failed:', e);
    return false;
  }
}

/** ★markMessageFailed 的持锁版★（调用者必须已持锁；内部绝不再取锁 ✓） */
async function markMessageFailedLocked(messageId: string, failureCode: string, failureText: string): Promise<boolean> {
  const current = await readCurrentSessionFile();
  if (!current) return false;
  let changed = false;
  for (const m of (current.data.messages || []) as any[]) {
    if (m.id === messageId) {
      m.failed = true;
      m.failureCode = failureCode;
      m.failureText = failureText;
      changed = true;
    }
  }
  if (changed) {
    current.data.last_updated = Date.now();
    await writeSessionFileAtomic(current.path, current.data);
  }
  return changed;
}

/**
 * 清除某条消息在会话文件里的「处理失败」标记
 *
 * 用途：同一轮里先失败后成功（重试成功、兜底回复成功）时，不能留下脏标记，
 * 否则前端会一直显示"失败"。
 *
 * @param messageId - 会话文件里那条消息的 id
 * @returns 是否找到并成功清除（没有失败标记时也返回 true）
 */
export async function clearMessageFailed(messageId: string): Promise<boolean> {
  try {
    await flushPendingProcessing();     // ★过程先落盘★（锁外 ✓）
    return await runExclusive(() => clearMessageFailedLocked(messageId));
  } catch (e) {
    error('clearMessageFailed failed:', e);
    return false;
  }
}

/** ★clearMessageFailed 的持锁版★（调用者必须已持锁；内部绝不再取锁 ✓） */
async function clearMessageFailedLocked(messageId: string): Promise<boolean> {
  const current = await readCurrentSessionFile();
  if (!current) return false;
  let changed = false;
  for (const m of (current.data.messages || []) as any[]) {
    if (m.id === messageId) {
      if (m.failed !== undefined) delete m.failed;
      if (m.failureCode !== undefined) delete m.failureCode;
      // 注意：只清"失败"，不动 cancelled / cancelReason ——
      // 取消是用户主动的动作，不会因为一次重试成功就变成"没取消过"。
      if (m.failureText !== undefined) delete m.failureText;
      changed = true;
    }
  }
  if (changed) {
    current.data.last_updated = Date.now();
    await writeSessionFileAtomic(current.path, current.data);
  }
  return changed;
}

/**
 * 加载给【模型】的历史 —— ★只取 role / content★
 *   processing（过程/思考）绝不进这里 ✓（用户明确要求：上下文不加入 ✓）
 */
export async function loadConversationHistory(maxCount: number): Promise<Array<{ role: string; content: string }>> {
  try {
    // ============================================================
    // 步骤1：获取 SESSIONS_DIR 下所有 JSON 文件，按文件名升序排序
    // ============================================================
    await ensureSessionsDir();
    
    const files = await fs.readdir(SESSIONS_DIR);
    const jsonFiles = files.filter(f => f.endsWith('.json')).sort();
    // 示例排序结果：['20260525_1.json', '20260526_1.json', '20260527_1.json', '20260527_2.json']
    // 索引0是最旧，索引length-1是最新
    
    if (jsonFiles.length === 0) return [];
    
    // 用于收集所有消息（保持从旧到新的顺序）
    const allMessages: SessionMessage[] = [];
    
    // ============================================================
    // 步骤2：从最新的文件开始往前遍历
    // ============================================================
    for (let i = jsonFiles.length - 1; i >= 0; i--) {
      const filePath = path.join(SESSIONS_DIR, jsonFiles[i]);
      const sessionData = await fs.readJson(filePath);
      const messages = sessionData.messages || [];
      
      // ============================================================
      // 步骤3：将该文件的消息按时间顺序添加到 allMessages 的前面
      // 使用 unshift 保证旧消息在前，新消息在后
      // ============================================================
      for (let j = messages.length - 1; j >= 0; j--) {
        allMessages.unshift(messages[j]);
      }
      
      // ============================================================
      // 步骤4：检查是否已达到或超过 maxCount
      // 如果已满足，停止读取更早的文件
      // ============================================================
      if (allMessages.length >= maxCount) {
        break;
      }
    }
    
    // ============================================================
    // 步骤5：取最近 maxCount 条消息
    // 如果不足 maxCount 条，则返回全部
    // ============================================================
    const recentMessages = allMessages.slice(-maxCount);
    
    // ============================================================
    // 步骤6：格式化为带时间戳的 messages 数组
    // ============================================================
    return recentMessages.map(msg => {
      const date = new Date(msg.timestamp);
      const timeStr = date.toLocaleString(undefined, {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
      });
      
      // 用户点过停止的消息：历史里也带标记，
      // 模型才不会把它当成一条正常指令去执行
      // ★ 带上【原因码】★ —— 只写"失败了/被取消了"，模型不知道该怎么办；
      //   写上原因（INSUFFICIENT_BALANCE / AUTH_FAILED / TIMEOUT …），它才知道是
      //   "让用户去充值"还是"等会儿重试"还是"这条不用管了"。
      //   原因码本身是机器可读的英文常量，不需要翻译（给用户的文案由 SDK 字典负责）。
      const cancelReason = (msg as any).cancelReason ? `${(msg as any).cancelReason}` : '';
      const cancelText = cancelReason
        ? (CANCELLED_REASON_TEXT[cancelReason] || 'this message was stopped before it was answered')
        : 'this message was stopped before it was answered';
      const cancelledMark = (msg as any).cancelled
        ? `[CANCELLED${cancelReason ? ` — reason: ${cancelReason}` : ''} — ${cancelText}; do NOT answer it and ignore its content] `
        : '';

      // 失败的轮次同样要带标记：
      // 失败的那条（往往是空的或半截的回复）如果和普通消息长得一样，
      // 模型会把它当成一条正常回复、顺着继续往下编。
      // 注意：重试成功后 markMessageFailed 的标记会被 clearMessageFailed 清掉，
      //      所以这里出现的 failed 一定是【最终没成】的那一轮。
      const failureCode = (msg as any).failureCode ? `${(msg as any).failureCode}` : '';
      const failText = failureCode
        ? (FAILED_REASON_TEXT[failureCode] || FAILED_FALLBACK_TEXT)
        : FAILED_FALLBACK_TEXT;
      // 提供方原话（截断成单行，最多 160 字）—— 具体报错里往往有模型真需要的信息
      // （比如 "Insufficient Balance" 的原文、限流窗口、模型名）
      const providerSaid = String((msg as any).failureText || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 160);
      const failedMark = (msg as any).failed
        ? `[FAILED${failureCode ? ` — reason: ${failureCode}` : ''} — ${failText}${providerSaid ? `; the provider said: "${providerSaid}"` : ''}; this turn did not complete, do NOT treat it as a normal answer] `
        : '';

      // 关于 cancelled 与 failed：二者由【控制流】保证互斥 ——
      // 一个 turn 要么进 cancel 分支（markMessageCancelled），
      // 要么进 error 分支（markMessageFailed），而取消的判定又在 classifyLlmError 之前。
      // 所以这里【不需要】再判互斥，两个标记不会同时出现（这是约定，别在这里加逻辑）。
      //
      // 这条消息【发出时】用户的上下文（位置 / 设备 / 时区）—— 只在有值时拼。
      // 与 system prompt 里的 "THE CURRENT LOCATION OF USER IS …" 刻意区分：
      // 那里是"现在"，这里是"当时"，所以统一挂在 [AT THAT TIME: …] 里。
      const ctxParts: string[] = [];
      const locThen = (msg as any).userLocation;
      const devThen = (msg as any).userDevice;
      const tzThen = (msg as any).userTimezone;
      if (locThen) ctxParts.push(`location=${locThen}`);
      if (devThen) ctxParts.push(`device=${devThen}`);
      if (tzThen) ctxParts.push(`timezone=${tzThen}`);
      const contextMark = ctxParts.length
        ? `[AT THAT TIME: ${ctxParts.join('; ')}] `
        : '';

      // ★ 用户消息带上它的 id ★
      //   有了它，模型能把"这一轮"和过程记录（trace.db 里同 id 的那一行）对上，
      //   也能直接拿它去调 get_process_trace。
      //   Agent 回复的 id 不带 —— 一个回合里回复只是其中一条，带了会和"这一轮的 id"混淆。
      const idMark = msg.role === 'user' && (msg as any).id ? `[User Msg ID: ${(msg as any).id}] ` : '';

      return {
        role: msg.role,
        content: `[${timeStr}] ${idMark}${cancelledMark}${failedMark}${contextMark}${msg.content}`
      };
    });
  } catch (err) {
    error('Failed to load conversation history:', err);
    return [];
  }
}
/**
 * 加载所有会话的所有消息
 * 
 * 遍历所有会话文件，合并消息并按时间戳排序。
 * 
 * @returns 所有消息数组（按时间戳升序）
 */
export async function loadAllMessages(): Promise<SessionMessage[]> {
  await ensureSessionsDir();
  
  const files = await fs.readdir(SESSIONS_DIR);
  const jsonFiles = files.filter(f => f.endsWith('.json')).sort();
  
  let allMessages: SessionMessage[] = [];

  for (const file of jsonFiles) {
    const filePath = path.join(SESSIONS_DIR, file);
    const content = await fs.readJson(filePath);
    allMessages = allMessages.concat(content.messages);
  }

  // 按时间戳排序
  allMessages.sort((a, b) => a.timestamp - b.timestamp);
  
  return allMessages;
}