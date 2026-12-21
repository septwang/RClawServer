/**
 * ============================================================
 * askUserService.ts - 用户问答服务客户端（纯 IPC 版本）
 * ============================================================
 *
 * 完全对标 browserService.ts 的协议：容器写请求、主程序写响应。
 *
 * 目录约定（与 embedding / vision / browser 同构）：
 *   /workspace/ipc/ask_user/
 *   ├── requests/     # 本服务写入 <requestId>.json
 *   └── responses/    # 主程序写入 <requestId>.json
 *
 * 请求：{ id, type: "ask_user", session_id, chatJid, groupFolder, questions, ts }
 * 响应：{ id, status: "submitted" | "timeout" | "cancelled", answers: [...] }
 *
 * 与其它服务的差异（仅两点）：
 *   1. 响应是**异步**产生的：主程序在"用户提交 / 30 分钟超时 / 用户掐断"时
 *      才写响应；所以等待上限不是默认的 60 秒，而是 30 分钟（+ 本地余量）。
 *   2. 请求文件由主程序在写出响应时删除（容器侧拿到响应后也会兜底删一次），
 *      也就是说请求文件会一直留在 requests/ 里 —— 主程序侧因此能一眼看出
 *      "哪个会话还在等问题"。
 * ============================================================
 */

import fs from 'fs-extra';
import path from 'path';

import { info, error } from './logger.js';
// ============================================================
// 路径配置
// ============================================================
import {
  IPC_ASK_USER_REQUESTS_DIR,
  IPC_ASK_USER_RESPONSES_DIR,
} from './constants.js';
import { config } from './config.js';

// ============================================================
// 类型定义
// ============================================================

/** 单题答案（selected / custom / skipped 互斥，至多一个非空） */
export interface AskUserAnswer {
  id: string;
  /** 已勾选的选项 */
  selected: string[];
  /** 自由文本（与 selected 互斥） */
  custom?: string;
  /** 用户【明确跳过】该题（与 selected / custom 互斥） */
  skipped?: boolean;
}

/** 请求文件内容（容器 → 主程序） */
interface AskUserRequestFile {
  id: string;
  type: 'ask_user';
  /** 发起请求的 Agent（与 browserService 一致，取 config.jid） */
  session_id: string;
  chatJid: string;
  groupFolder: string;
  questions: unknown[];
  ts: number;
}

/** 响应文件内容（主程序 → 容器） */
export interface AskUserResponseFile {
  id: string;
  status: 'submitted' | 'timeout' | 'cancelled';
  answers: AskUserAnswer[];
}

/** sendAskRequest 的返回值 */
export interface AskUserResult {
  status: 'submitted' | 'timeout' | 'cancelled';
  answers: AskUserAnswer[];
}

/**
 * 等待失败（超时 / 本地取消）
 *
 * 工具据此把结果收敛成 { cancelled: true }，与旧实现语义一致。
 */
export class AskUserWaitError extends Error {
  constructor(
    message: string,
    public readonly kind: 'timeout' | 'cancelled',
  ) {
    super(message);
    this.name = 'AskUserWaitError';
  }
}

/** 可注入项（仅单测 / 联调用：隔离 IPC 目录、压缩等待时间、模拟本地取消） */
export interface AskUserServiceOptions {
  /** 隔离 IPC 根目录（指向临时目录，等价于把 /workspace/ipc 换掉） */
  ipcRootDir?: string;
  /** 响应轮询间隔（默认 100ms，与 browserService 一致） */
  pollIntervalMs?: number;
  /** 等待上限（默认 30 分钟 + 余量） */
  timeoutMs?: number;
  /** 本地取消探测（默认读进程信号 + messageHandler.isCancelled） */
  isCancelled?: () => boolean;
}

// ============================================================
// 常量
// ============================================================

/** 单批题目数量上限（与主程序 MAX_ASK_QUESTIONS 一致） */
export const MAX_ASK_QUESTIONS = 10;

/** 响应轮询间隔（契约要求 ≤500ms；与 browserService 一致取 100ms） */
const DEFAULT_POLL_INTERVAL_MS = 100;

/** 用户可见的超时：30 分钟，契约写死，不暴露给模型 */
export const ASK_USER_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * 本地兜底相对后端定时器的余量。
 *
 * 后端 30 分钟到期后靠"每分钟一次"的扫描结算（最多晚 60 秒），
 * 再加上最长 1 秒的 IPC 轮询延迟 —— 本地兜底若也卡在 30 分钟整，
 * 就会永远抢在后端前面返回，后端那条 done(timeout) 永远发不出去。
 * 所以本地兜底必须比 30 分钟宽一点，保证"后端定时器先到，本地只是逃生舱"。
 * 用户可见的超时仍然是后端那条 30 分钟，这里只影响本地最坏情况的阻塞时长。
 */
export const ASK_USER_TIMEOUT_GRACE_MS = 2 * 60 * 1000;

/** 本地等待上限 = 30 分钟 + 余量 */
export const ASK_USER_WAIT_LIMIT_MS = ASK_USER_TIMEOUT_MS + ASK_USER_TIMEOUT_GRACE_MS;

// ============================================================
// 本地取消探测
// ============================================================

/**
 * 进程收到 SIGTERM/SIGINT 时置位。
 *
 * 工具跑在 MCP 子进程里，而用户点"停止"置的是 Agent 主进程的取消标志，
 * 子进程只能通过"被父进程杀掉"感知到这一层，这里做一个兜底标记。
 */
let signalledCancel = false;
process.on('SIGTERM', () => { signalledCancel = true; });
process.on('SIGINT', () => { signalledCancel = true; });

/**
 * 读取 messageHandler 的 isCancelled()（尽力而为）。
 *
 * 同进程部署时它就是权威标志；当前架构下工具在独立子进程里，
 * 因此正常情况下恒为 false，真正的解除阻塞靠响应文件 / 后端定时器。
 * 动态导入 + try/catch：拿不到就当作未取消，绝不影响等待本身。
 */
let cancelProbe: (() => boolean) | null = null;
let cancelProbeLoaded = false;

async function probeCancelled(): Promise<boolean> {
  if (signalledCancel) return true;
  if (!cancelProbeLoaded) {
    cancelProbeLoaded = true;
    try {
      const mod: any = await import('../../src/messageHandler.js');
      if (typeof mod?.isCancelled === 'function') cancelProbe = () => !!mod.isCancelled();
    } catch (err) {
      error(`[ask_user] cancel probe unavailable: ${err}`);
    }
  }
  try {
    return !!(cancelProbe && cancelProbe());
  } catch {
    return false;
  }
}

// ============================================================
// 工具函数
// ============================================================

/** 解析实际使用的请求 / 响应目录（单测可注入 ipcRootDir 覆盖） */
function resolveDirs(options: AskUserServiceOptions = {}): {
  requestsDir: string;
  responsesDir: string;
} {
  if (options.ipcRootDir) {
    return {
      requestsDir: path.join(options.ipcRootDir, 'ask_user', 'requests'),
      responsesDir: path.join(options.ipcRootDir, 'ask_user', 'responses'),
    };
  }
  return {
    requestsDir: IPC_ASK_USER_REQUESTS_DIR,
    responsesDir: IPC_ASK_USER_RESPONSES_DIR,
  };
}

function generateRequestId(type: string): string {
  const timestamp = Date.now();
  const random = Math.random().toString(36).slice(2, 8);
  return `${type}_${timestamp}_${random}`;
}

async function atomicWriteJson(filepath: string, data: any): Promise<void> {
  const tempPath = `${filepath}.tmp`;
  await fs.writeFile(tempPath, JSON.stringify(data, null, 2), 'utf-8');
  await fs.rename(tempPath, filepath);
}

/**
 * 阻塞轮询响应文件（读到即删）
 *
 * 健壮性要求（真机踩过坑，逐条守住）：
 *   - 文件不存在（ENOENT）是**正常等待状态**，继续轮询，绝不提前退出
 *   - 读到半截文件（不该出现，主程序是 .tmp + rename 原子写）→ 下一轮再读
 *   - 本地取消 / 等待上限到点才允许抛出
 */
async function waitForResponse<T>(
  requestId: string,
  responsesDir: string,
  timeoutMs: number,
  pollIntervalMs: number,
  isCancelled?: () => boolean,
): Promise<T> {
  const responsePath = path.join(responsesDir, `${requestId}.json`);
  const startTime = Date.now();

  while (true) {
    // 1. 尝试读响应：一次 readFile 判定"有没有"，避免 existsSync + read 的 TOCTOU 竞态
    try {
      const content = await fs.readFile(responsePath, 'utf-8');
      const response = JSON.parse(content) as T;
      try {
        await fs.remove(responsePath);
      } catch (err) {
        error(`[ask_user] failed to remove response file: ${err}`);
      }
      return response;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        error(`[ask_user] failed to read response file, will retry: ${err}`);
      }
    }

    // 2. 本地取消兜底
    const cancelled = isCancelled ? !!isCancelled() : await probeCancelled();
    if (cancelled) {
      throw new AskUserWaitError(`ask_user locally cancelled: ${requestId}`, 'cancelled');
    }

    // 3. 本地兜底超时（后端 30 分钟定时器正常情况下会先写响应）
    if (Date.now() - startTime > timeoutMs) {
      throw new AskUserWaitError(`ask_user request timed out (${timeoutMs}ms): ${requestId}`, 'timeout');
    }

    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
}

// ============================================================
// 公开 API
// ============================================================

/**
 * 发起一次用户问答请求并等待结果
 *
 * 流程与 browserService.sendIpcRequest 完全一致：
 *   1. 两侧 ensureDir（requests / responses）
 *   2. 生成 requestId，原子写 requests/<requestId>.json
 *   3. 阻塞轮询 responses/<requestId>.json（读到即删）
 *   4. 清理请求文件（主程序在写响应时通常已删，这里兜底）
 *
 * @param questions - 题目数组（1..MAX_ASK_QUESTIONS 题，已归一化）
 * @param options - 可注入项（仅单测 / 联调）
 * @returns { status, answers }；等待超时 / 本地取消抛 AskUserWaitError
 */
export async function sendAskRequest(
  questions: unknown[],
  options: AskUserServiceOptions = {},
): Promise<AskUserResult> {
  const { requestsDir, responsesDir } = resolveDirs(options);
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const timeoutMs = options.timeoutMs ?? ASK_USER_WAIT_LIMIT_MS;

  const chatJid = config.jid;
  const groupFolder = config.groupFolder;
  if (!chatJid) {
    throw new Error('JID not configured');
  }

  // 目录由两侧都 ensureDir（主程序侧见 container-runner.ts 的 mkdir）
  await fs.ensureDir(requestsDir);
  await fs.ensureDir(responsesDir);

  const requestId = generateRequestId('ask_user');
  const request: AskUserRequestFile = {
    id: requestId,
    type: 'ask_user',
    session_id: chatJid,
    chatJid,
    groupFolder,
    questions,
    ts: Date.now(),
  };

  const requestPath = path.join(requestsDir, `${requestId}.json`);
  await atomicWriteJson(requestPath, request);

  // 打印实际用的【绝对】目录与 requestId：真机排查时一眼能看出谁在等谁，
  // 不用再猜 cwd / 挂载是否一致（常量派生自 IPC_ROOT，不依赖 cwd）。
  info(
    `[ask_user] request sent, id=${requestId}, questions=${questions.length}, ` +
    `requestDir=${requestsDir}, waitDir=${responsesDir}, ` +
    `requestFile=${requestPath}, poll=${pollIntervalMs}ms, timeout=${timeoutMs}ms`,
  );

  let response: AskUserResponseFile;
  try {
    response = await waitForResponse<AskUserResponseFile>(
      requestId,
      responsesDir,
      timeoutMs,
      pollIntervalMs,
      options.isCancelled,
    );
  } finally {
    // 兜底清理请求文件（主程序写出响应时通常已经删掉；删失败只记日志）
    try {
      if (await fs.pathExists(requestPath)) await fs.remove(requestPath);
    } catch (err) {
      error(`[ask_user] failed to clean up request file: ${err}`);
    }
  }

  const status = String(response?.status || '');
  const answers = Array.isArray(response?.answers) ? response.answers : [];
  info(
    `[ask_user] response received, id=${requestId}, status=${status}, answers=${answers.length}`,
  );
  return {
    status: status === 'submitted' || status === 'timeout' ? status : 'cancelled',
    answers: status === 'submitted' || status === 'timeout' ? answers : [],
  };
}

// ============================================================
// 默认导出
// ============================================================

export default {
  sendAskRequest,
};
