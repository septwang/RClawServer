/**
 * ============================================================
 * 容器运行器模块
 *
 * 本模块负责在容器中启动和运行 AI 代理。
 *
 * 核心功能：
 * 1. 构建容器挂载配置（卷、权限）
 * 2. 启动容器并传递输入数据
 * 3. 处理流式输出（实时解析代理响应）
 * 4. 管理容器生命周期（超时、清理）
 * 5. 写入任务/群组快照供容器内代理读取
 *
 * 安全性设计：
 * - 敏感信息（API 密钥）通过 stdin 传递，不写入文件或环境变量
 * - 主群组获得项目根目录只读挂载，防止修改应用代码
 * - 非主群组只能访问自己的文件夹
 * - 额外挂载经过白名单验证
 * ============================================================
 */

import { ChildProcess, exec, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';

import {
  CONTAINER_IMAGE,
  CONTAINER_MAX_OUTPUT_SIZE,
  CONTAINER_TIMEOUT,
  DATA_DIR,
  GLOBAL_DIR,
  IDLE_TIMEOUT,
  PROJECTS_DIR,
} from './config.js';
import { resolveGroupFolderPath, resolveGroupIpcPath } from './group-folder.js';
import { logger } from './logger.js';
import {
  CONTAINER_RUNTIME_BIN,
  readonlyMountArgs,
  readWriteMountArgs,
  stopContainer,
} from './container-runtime.js';
import { validateAdditionalMounts } from './mount-security.js';
import { RegisteredGroup } from './types.js';
import { getUserTimezone } from './timezone.js';
import { listProjectsForAgent } from './projects.js';

// ============================================================
// 输出解析标记
// 用于在流式输出中精确定位 JSON 响应
// 必须与 agent-runner 中的标记保持一致
// ============================================================

/** 输出开始标记 */
const OUTPUT_START_MARKER = '---RCLAW_OUTPUT_START---';
/** 输出结束标记 */
const OUTPUT_END_MARKER = '---RCLAW_OUTPUT_END---';

/**
 * 容器输入接口
 * 定义传递给容器的数据
 */
export interface ContainerInput {
  /** 消息提示词 */
  prompt: string;

  /** 消息类型 */
  msgType?: string;

  /**
   * ★这条消息的 id★（可选）
   *
   *   给了   ⇒ 容器写会话文件时【就用它】（container/agent-runner/src/messageHandler.ts）
   *   没给   ⇒ 容器自己现编（老行为 ✓ 向后兼容）
   *
   * 为什么要带：服务端注入的消息（task 提醒 / 内部 agent 消息 / 改名通知）要
   *   "实时推送的 id" 与 "会话文件里的 id" 一致，客户端才按 id 去得掉重 ✓
   */
  messageId?: string;

  /** 会话 ID（用于 AI 代理的上下文连续性） */
  sessionId?: string;

  /** 群组文件夹名称 */
  groupFolder: string;

  /** 聊天 JID */
  chatJid: string;

  /** 是否为主群组 */
  isMain: boolean;

  /** 是否为定时任务 */
  isScheduledTask?: boolean;

  /** 助手名称 */
  assistantName?: string;

  /** 敏感信息（API 密钥等） */
  secrets?: Record<string, string>;
}

/**
 * 容器输出接口
 * 定义从容器接收的数据
 */
export interface ContainerOutput {
  /** 执行状态 */
  status: 'success' | 'error' | 'busy' | 'cancelled' | 'no_content' | 'retrying';

  /** 仅 busy 帧会带：'ok' = 容器刚从重试中恢复（agent 状态应从 retrying 改回 processing） */
  retry?: string;

  /** 代理响应内容 */
  result: string | null;

  /** 新会话 ID（会话变更时） */
  newSessionId?: string;

  /** 错误信息 */
  error?: string;

  /** 重试：即将进行的重试序号（1-based，retrying 时有） */
  attempt?: number;

  /** 重试：最多尝试次数（retrying 时有） */
  max?: number;

  /** 重试：本次退避毫秒数（retrying 时有） */
  delayMs?: number;

  /** 重试：失败码（retrying 时有） */
  failureCode?: string;
}

/**
 * 卷挂载接口
 */
interface VolumeMount {
  /** 主机路径 */
  hostPath: string;

  /** 容器内路径 */
  containerPath: string;

  /** 是否只读 */
  readonly: boolean;
}

// ============================================================
// 挂载配置构建
// ============================================================

/**
 * 为群组构建卷挂载配置
 *
 * 挂载策略（主/非主群组一致）：
 *
 * - /workspace/group → 自己的群组文件夹（读写）
 * - /workspace/global → 公共全局内存目录（只读）
 * - /workspace/ipc → 群组 IPC 目录（读写）
 * - /app/src → 代理运行器源码（读写，允许自定义）
 * - 额外挂载（白名单验证）
 *
 * @param group - 群组配置
 * @returns 卷挂载配置数组
 */
function buildVolumeMounts(
  group: RegisteredGroup,
  agentId: string,
): VolumeMount[] {
  const mounts: VolumeMount[] = [];
  const projectRoot = process.cwd();
  const groupDir = resolveGroupFolderPath(group.folder);

  // 统一挂载：主/非主群组一致
  // - /workspace/group  → 自己的群组文件夹（读写）
  // - /workspace/global → 公共全局内存目录（只读）
  mounts.push({
    hostPath: groupDir,
    containerPath: '/workspace/group',
    readonly: false,
  });

  if (fs.existsSync(GLOBAL_DIR)) {
    mounts.push({
      hostPath: GLOBAL_DIR,
      containerPath: '/workspace/global',
      readonly: true,
    });
  }

  // ============================================================
  // Project 共享目录（独立外挂，不在私有 /workspace/group 里）
  //   /workspace/project/<projectId> → GROUPS_DIR 同级的 project/<id>
  //   owner/manager/editor 读写；viewer 只读；非成员根本不挂（看不到）。
  // 一次挂每个 Agent 有权限的项目子目录 —— 不把整个 project 根挂进来。
  // ============================================================
  try {
    const projects = listProjectsForAgent(agentId);
    for (const project of projects) {
      const projectHostDir = path.join(PROJECTS_DIR, project.folder);
      if (!fs.existsSync(projectHostDir)) {
        logger.warn(
          { agentId, projectId: project.id, projectHostDir },
          'Project directory missing; skip project mount',
        );
        continue;
      }
      mounts.push({
        hostPath: projectHostDir,
        containerPath: `/workspace/project/${project.folder}`,
        readonly: project.role === 'viewer',
      });
    }
  } catch (err) {
    // 单测/尚未 initDatabase 的调用方没有 Project 表；不因 Project 查询阻断容器启动。
    logger.warn({ err, agentId }, 'Failed to load Project mounts');
  }

  // ============================================================
  // IPC 目录挂载
  // 每个群组有独立的 IPC 命名空间，防止跨群组特权升级
  // ============================================================
  const groupIpcDir = resolveGroupIpcPath(group.folder);
  fs.mkdirSync(path.join(groupIpcDir, 'messages'), { recursive: true });
  fs.mkdirSync(path.join(groupIpcDir, 'tasks'), { recursive: true });
  fs.mkdirSync(path.join(groupIpcDir, 'input'), { recursive: true });
  // 向量服务 IPC 目录（embedding / vision 分离，各服务进程扫各自目录）
  // 浏览器服务 IPC 目录 （还是不好意思改了主程序）
  fs.mkdirSync(path.join(groupIpcDir, 'embedding', 'requests'), { recursive: true });
  fs.mkdirSync(path.join(groupIpcDir, 'embedding', 'responses'), { recursive: true });
  fs.mkdirSync(path.join(groupIpcDir, 'vision', 'requests'), { recursive: true });
  fs.mkdirSync(path.join(groupIpcDir, 'vision', 'responses'), { recursive: true });
  fs.mkdirSync(path.join(groupIpcDir, 'browser', 'requests'), { recursive: true });
  fs.mkdirSync(path.join(groupIpcDir, 'browser', 'responses'), { recursive: true });
  // ask_user 服务 IPC 目录（用户问答：容器写 requests，主程序写 responses）
  fs.mkdirSync(path.join(groupIpcDir, 'ask_user', 'requests'), { recursive: true });
  fs.mkdirSync(path.join(groupIpcDir, 'ask_user', 'responses'), { recursive: true });
  // Project Agent 工具 IPC（容器写 request，主程序写 response）
  fs.mkdirSync(path.join(groupIpcDir, 'project', 'requests'), { recursive: true });
  fs.mkdirSync(path.join(groupIpcDir, 'project', 'responses'), { recursive: true });
  mounts.push({
    hostPath: groupIpcDir,
    containerPath: '/workspace/ipc',
    readonly: false,
  });

  // ============================================================
  // 代理运行器源码
  // 复制到每个群组的可写位置，允许自定义而不影响其他群组
  // ============================================================
  const agentRunnerSrc = path.join(
    projectRoot,
    'container',
    'agent-runner',
    'src',
  );
  const groupAgentRunnerDir = path.join(
    DATA_DIR,
    'sessions',
    group.folder,
    'agent-runner-src',
  );
  if (!fs.existsSync(groupAgentRunnerDir) && fs.existsSync(agentRunnerSrc)) {
    fs.cpSync(agentRunnerSrc, groupAgentRunnerDir, { recursive: true });
  }
  mounts.push({
    hostPath: groupAgentRunnerDir,
    containerPath: '/app/src',
    readonly: false,
  });

  // ============================================================
  // 额外挂载（白名单验证）
  // ============================================================
  if (group.containerConfig?.additionalMounts) {
    const validatedMounts = validateAdditionalMounts(
      group.containerConfig.additionalMounts,
      group.name,
    );
    mounts.push(...validatedMounts);
  }

  return mounts;
}

// ============================================================
// 容器参数构建
// ============================================================

/**
 * 构建容器启动参数
 *
 * @param mounts - 卷挂载配置
 * @param containerName - 容器名称
 * @returns 容器命令参数数组
 */
function buildContainerArgs(
  mounts: VolumeMount[],
  containerName: string,
): string[] {
  const args: string[] = ['run', '-i', '--rm', '--name', containerName];

  // 传递主机时区，使容器内的本地时间与用户一致
  args.push('-e', `TZ=${getUserTimezone()}`);

  // 以主机用户身份运行，使绑定挂载的文件可访问
  // 但在以下情况下跳过：
  // - 以 root 运行（uid 0）
  // - 容器以 node 用户运行（uid 1000）
  // - Windows 原生环境（无 getuid）
  const hostUid = process.getuid?.();
  const hostGid = process.getgid?.();
  if (hostUid != null && hostUid !== 0 && hostUid !== 1000) {
    args.push('--user', `${hostUid}:${hostGid}`);
    args.push('-e', 'HOME=/home/node');
  }

  // 添加卷挂载
  for (const mount of mounts) {
    if (mount.readonly) {
      args.push(...readonlyMountArgs(mount.hostPath, mount.containerPath));
    } else {
      args.push(...readWriteMountArgs(mount.hostPath, mount.containerPath));
    }
  }

  // 指定容器镜像
  args.push(CONTAINER_IMAGE);

  return args;
}

// ============================================================
// Agent 失败原因归类
// 把容器/模型抛出的原始错误文本归类成"机器码 + 人话"
// ============================================================

/** 原始错误文本保留上限（避免超长报错整段塞进数据库、也不让前端显示超长诊断） */
export const AGENT_ERROR_RAW_MAX = 300;

/**
 * 容器失败码【白名单】（只放码，不放文案）
 *
 * 容器（container/agent-runner）已经在异常兜底里用 classifyLlmError()
 * 归类过失败码，后端以它的码为准，并且只接受这张表里认识的码 ——
 * 认不出就落回下面的关键词兜底（老容器 / 其它调用方不传码时同理）。
 *
 * 【为什么这里没有中文】给用户看的文案由【前端主题】按码渲染，
 * 主题里唯一的原因字典是 default/js/app/app-chat.js 的 _FAIL_REASON。
 * 后端一个字都不下发 —— 这样主题做中英文时，后端零改动。
 *
 * 注意：AGENT_ERROR 刻意不在这张表里 —— 它表示"未知"，前端对它有自己的兜底文案。
 */
const KNOWN_CONTAINER_FAILURE_CODES = new Set([
  'INSUFFICIENT_BALANCE',
  'AUTH_FAILED',
  'RATE_LIMITED',
  'TIMEOUT',
  'CONTEXT_OVERFLOW',
  'NETWORK_ERROR',
  'SERVER_ERROR',
]);

/**
 * 把 Agent 失败原因归类成【失败码】（只返回码，不返回文案）
 *
 * 优先采用容器算好的失败码（单一来源）：
 *   1. preferredCode 命中白名单且不是 AGENT_ERROR → 直接采用该码；
 *   2. preferredCode 为 AGENT_ERROR / 未命中 / 没传
 *      → 走下面的关键词匹配（与改动前逐字一致，保证向后兼容）。
 *
 * 关键词匹配不区分大小写，命中第一条即返回；都不命中就是 AGENT_ERROR。
 *
 * 【只返回码】的原因与 KNOWN_CONTAINER_FAILURE_CODES 的说明一致：文案由前端按码渲染。
 * 原始错误文本请调用方按 AGENT_ERROR_RAW_MAX 截断后自行留存（诊断用，
 * 它不是 UI 文案，前端只会把它当"（原始错误：…）"附在末尾）。
 *
 * @param text - 容器/模型返回的原始错误文本
 * @param preferredCode - 容器算好的失败码（可选；不传时行为与改动前一致）
 * @returns 机器码
 */
export function classifyAgentError(text: string, preferredCode?: string): { code: string } {
  const raw = (text || '').trim();

  // 容器给的码优先：只有明确不是 AGENT_ERROR 且在白名单里才采用
  const wanted = String(preferredCode ?? '').trim().toUpperCase();
  if (wanted && wanted !== 'AGENT_ERROR' && KNOWN_CONTAINER_FAILURE_CODES.has(wanted)) {
    return { code: wanted };
  }

  const lower = raw.toLowerCase();
  const hasAny = (...keys: string[]) =>
    keys.some((k) => lower.includes(k.toLowerCase()));

  let code: string;

  if (hasAny('insufficient balance', 'quota', '402', 'billing', '欠费', '额度')) {
    code = 'INSUFFICIENT_BALANCE';
  } else if (hasAny('401', '403', 'unauthorized', 'api key', 'invalid token', '鉴权')) {
    code = 'AUTH_FAILED';
  } else if (hasAny('429', 'rate limit', 'too many requests')) {
    code = 'RATE_LIMITED';
  } else if (
    /\[5\d{2}\]/.test(lower) ||
    hasAny('service unavailable', 'bad gateway', 'gateway timeout', 'overloaded')
  ) {
    // 所有 5xx（含 Cloudflare 520-527、Anthropic 529）都算服务端错误。
    // 放在 timeout 之前：'gateway timeout' 属于 5xx，不该被归成 TIMEOUT。
    code = 'SERVER_ERROR';
  } else if (hasAny('timeout', 'timed out', 'etimedout')) {
    code = 'TIMEOUT';
  } else if (hasAny('context length', 'too many tokens', 'maximum context')) {
    code = 'CONTEXT_OVERFLOW';
  } else if (hasAny('econnrefused', 'enotfound', 'network', 'fetch failed')) {
    code = 'NETWORK_ERROR';
  } else {
    code = 'AGENT_ERROR';
  }

  return { code };
}

// ============================================================
// 容器运行
// ============================================================

/**
 * 在容器中运行 AI 代理
 *
 * 执行流程：
 * 1. 创建群组目录结构
 * 2. 构建挂载配置和容器参数
 * 3. 启动容器进程
 * 4. 通过 stdin 传递输入数据
 * 5. 实时解析 stdout 中的流式输出
 * 6. 处理容器退出（正常、超时、错误）
 *
 * @param group - 群组配置
 * @param input - 容器输入数据
 * @param onProcess - 进程注册回调（用于队列管理）
 * @param onOutput - 输出回调（用于流式响应）
 * @param onAgentResult - 回合结果上报回调（容器常驻，用它做消息状态闭环；
 *   error 时把容器算好的失败码一并带出去，避免后端再猜一遍）
 * @param onAgentRetry - 重试状态上报回调（容器退避重试时用它落库 + 推送）
 * @returns 容器执行结果
 */
export async function runContainerAgent(
  group: RegisteredGroup,
  input: ContainerInput,
  onProcess: (proc: ChildProcess, containerName: string) => void,
  onOutput?: (output: ContainerOutput) => Promise<void>,
  onAgentResult?: (
    chatJid: string,
    status: 'success' | 'error',
    errorText?: string,
    failureCode?: string,
  ) => void,
  onAgentRetry?: (
    chatJid: string,
    retry: { attempt: number; max: number; delayMs: number; failureCode: string },
  ) => void,
  onAgentResume?: (chatJid: string) => void,
): Promise<ContainerOutput> {
  const startTime = Date.now();

  // 确保群组目录存在
  const groupDir = resolveGroupFolderPath(group.folder);
  fs.mkdirSync(groupDir, { recursive: true });

  // 构建挂载配置和容器参数
  const mounts = buildVolumeMounts(group, input.chatJid);
  const safeName = group.folder.replace(/[^a-zA-Z0-9-]/g, '-');
  const containerName = `rclaw-${safeName}-${Date.now()}`;
  const containerArgs = buildContainerArgs(mounts, containerName);

  logger.debug(
    {
      group: group.name,
      containerName,
      mounts: mounts.map(
        (m) =>
          `${m.hostPath} -> ${m.containerPath}${m.readonly ? ' (ro)' : ''}`,
      ),
      containerArgs: containerArgs.join(' '),
    },
    'Container mount configuration',
  );

  logger.info(
    {
      group: group.name,
      containerName,
      mountCount: mounts.length,
      isMain: input.isMain,
    },
    'Spawning container agent',
  );

  // 确保日志目录存在
  const logsDir = path.join(groupDir, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });

  return new Promise((resolve) => {
    // 启动容器
    const container = spawn(CONTAINER_RUNTIME_BIN, containerArgs, {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // 注册进程到队列
    onProcess(container, containerName);

    // stdout/stderr 缓冲区
    let stdout = '';
    let stderr = '';
    let stdoutTruncated = false;
    let stderrTruncated = false;

    // ============================================================
    // 通过 stdin 传递输入数据
    // ============================================================
    container.stdin.write(JSON.stringify(input));
    container.stdin.end();

    // ============================================================
    // 流式输出解析
    // ============================================================
    let parseBuffer = '';
    let newSessionId: string | undefined;
    let outputChain = Promise.resolve();

    container.stdout.on('data', (data) => {
      const chunk = data.toString();

      // 始终累积用于日志记录
      if (!stdoutTruncated) {
        const remaining = CONTAINER_MAX_OUTPUT_SIZE - stdout.length;
        if (chunk.length > remaining) {
          stdout += chunk.slice(0, remaining);
          stdoutTruncated = true;
          logger.warn(
            { group: group.name, size: stdout.length },
            'Container stdout truncated due to size limit',
          );
        } else {
          stdout += chunk;
        }
      }

      // 流式解析输出标记
      if (onOutput) {
        parseBuffer += chunk;
        let startIdx: number;
        while ((startIdx = parseBuffer.indexOf(OUTPUT_START_MARKER)) !== -1) {
          const endIdx = parseBuffer.indexOf(OUTPUT_END_MARKER, startIdx);
          if (endIdx === -1) break; // 不完整的标记对，等待更多数据

          const jsonStr = parseBuffer
            .slice(startIdx + OUTPUT_START_MARKER.length, endIdx)
            .trim();
          parseBuffer = parseBuffer.slice(endIdx + OUTPUT_END_MARKER.length);

          try {
            const parsed: ContainerOutput = JSON.parse(jsonStr);
            if (parsed.status === 'busy') {
              logger.info({ group: group.name }, 'Heartbeat received');

              // 【重试恢复】容器明确报告"重试成功了、我恢复正常了"
              //   → 让主程序把 agent 状态从 retrying 改回 processing
              //   （busy 心跳本身推断不出：退避等待期间心跳照发）
              if (parsed.retry === 'ok' && onAgentResume) {
                try {
                  onAgentResume(input.chatJid);
                } catch (err) {
                  logger.warn({ group: group.name, err }, 'onAgentResume callback threw, ignored');
                }
              }
            }

            // ============================================================
            // 回复落地时上报结果（消息状态闭环）
            //
            // 容器是常驻的（回复后不退出），runContainerAgent 的返回值
            // 要等到容器被回收才到达，所以状态闭环必须挂在这里：
            //   success   → 当前批次 answered / absorbed
            //   error     → 当前批次 failed（失败码由 classifyAgentError 归类）
            //   busy      → 心跳，忽略
            //   cancelled → 用户已取消（cancelAgentTurn 里已写库），忽略
            //   no_content→ 跑完一回合但没产出回复，按 error 上报（否则永远停在 processing）
            // 找不到 chatJid 时只打日志，不抛异常。
            // ============================================================
            const parsedStatus = String(parsed.status);

            // ============================================================
            // 重试状态：容器正在退避重试，本轮还没有结果
            //
            // 只上报重试进度（落库 + 给手机推瞬时状态），
            // 绝不能触发 onAgentResult —— 那不是本轮的最终结果。
            // ============================================================
            if (parsedStatus === 'retrying') {
              const retryChatJid = input.chatJid;
              if (retryChatJid && onAgentRetry) {
                try {
                  onAgentRetry(retryChatJid, {
                    attempt: Number(parsed.attempt ?? 1),
                    max: Number(parsed.max ?? 1),
                    delayMs: Number(parsed.delayMs ?? 0),
                    failureCode: String(parsed.failureCode ?? 'AGENT_ERROR'),
                  });
                } catch (err) {
                  logger.warn(
                    { group: group.name, err },
                    'onAgentRetry callback threw, ignored',
                  );
                }
              } else if (!retryChatJid) {
                logger.warn(
                  { group: group.name },
                  'Agent retry received but chatJid is unknown, retry status not persisted',
                );
              } else {
                logger.debug(
                  { group: group.name },
                  'Agent retry received but no retry callback, skipped',
                );
              }
            }

            const effectiveStatus = parsedStatus === 'no_content' ? 'error' : parsedStatus;
            if (effectiveStatus === 'success' || effectiveStatus === 'error') {
              const resultChatJid = input.chatJid;
              if (resultChatJid) {
                try {
                  onAgentResult?.(
                    resultChatJid,
                    effectiveStatus as 'success' | 'error',
                    effectiveStatus === 'error'
                      ? parsedStatus === 'no_content'
                        ? 'Agent 未产生回复（模型没有返回任何内容）'
                        : String(parsed.error ?? '')
                      : undefined,
                    // 容器算好的失败码（唯一来源）；老容器不返回时留空，
                    // 由 index.ts 落回 classifyAgentError 的关键词兜底
                    effectiveStatus === 'error'
                      ? String(parsed.failureCode ?? '') || undefined
                      : undefined,
                  );
                } catch (err) {
                  logger.warn(
                    { group: group.name, err },
                    'onAgentResult callback threw, ignored',
                  );
                }
              } else {
                logger.warn(
                  { group: group.name, status: parsedStatus },
                  'Agent result received but chatJid is unknown, status not persisted',
                );
              }
            } else if (parsedStatus !== 'busy' && parsedStatus !== 'retrying') {
              logger.debug(
                { group: group.name, status: parsedStatus },
                'Container output status has no message-status mapping',
              );
            }

            if (parsed.newSessionId) {
              newSessionId = parsed.newSessionId;
            }
            hadStreamingOutput = true;

            // 有活动时重置硬超时
            resetTimeout();

            // 对所有标记调用 onOutput（包括 null 结果）
            // 以便即使查询完成后也启动空闲计时器
            outputChain = outputChain.then(() => onOutput(parsed));
          } catch (err) {
            logger.warn(
              { group: group.name, error: err },
              'Failed to parse streamed output chunk',
            );
          }
        }
      }
    });

    container.stderr.on('data', (data) => {
      const chunk = data.toString();
      const lines = chunk.trim().split('\n');
      for (const line of lines) {
        if (line) logger.debug({ container: group.folder }, line);
      }

      // stderr 不重置超时——SDK 持续写入调试日志
      // 超时仅在有实际输出时重置（stdout 中的 OUTPUT_MARKER）
      if (stderrTruncated) return;
      const remaining = CONTAINER_MAX_OUTPUT_SIZE - stderr.length;
      if (chunk.length > remaining) {
        stderr += chunk.slice(0, remaining);
        stderrTruncated = true;
        logger.warn(
          { group: group.name, size: stderr.length },
          'Container stderr truncated due to size limit',
        );
      } else {
        stderr += chunk;
      }
    });

    // ============================================================
    // 超时管理
    // ============================================================
    let timedOut = false;
    let hadStreamingOutput = false;
    const configTimeout = group.containerConfig?.timeout || CONTAINER_TIMEOUT;

    // 宽限期：硬超时至少是 IDLE_TIMEOUT + 30s
    // 这样优雅关闭的 _close 哨兵有时间触发后才执行硬杀。
    // 注意：IDLE_TIMEOUT 调小后，实际下限由 CONTAINER_TIMEOUT 决定 ——
    //       即"通知容器自己关之后，最多再等 (CONTAINER_TIMEOUT − IDLE_TIMEOUT) 才强杀"。
    const timeoutMs = Math.max(configTimeout, IDLE_TIMEOUT + 30_000);

    const killOnTimeout = () => {
      timedOut = true;
      logger.error(
        { group: group.name, containerName },
        'Container timeout, stopping gracefully',
      );
      exec(stopContainer(containerName), { timeout: 15000 }, (err) => {
        if (err) {
          logger.warn(
            { group: group.name, containerName, err },
            'Graceful stop failed, force killing',
          );
          container.kill('SIGKILL');
        }
      });
    };

    let timeout = setTimeout(killOnTimeout, timeoutMs);

    // 有活动（流式输出）时重置超时
    const resetTimeout = () => {
      clearTimeout(timeout);
      timeout = setTimeout(killOnTimeout, timeoutMs);
    };

    // ============================================================
    // 容器退出处理
    // ============================================================
    container.on('close', (code) => {
      clearTimeout(timeout);
      const duration = Date.now() - startTime;

      // 处理超时情况
      if (timedOut) {
        const ts = new Date().toISOString().replace(/[:.]/g, '-');
        const timeoutLog = path.join(logsDir, `container-${ts}.log`);
        fs.writeFileSync(
          timeoutLog,
          [
            `=== Container Run Log (TIMEOUT) ===`,
            `Timestamp: ${new Date().toISOString()}`,
            `Group: ${group.name}`,
            `Container: ${containerName}`,
            `Duration: ${duration}ms`,
            `Exit Code: ${code}`,
            `Had Streaming Output: ${hadStreamingOutput}`,
          ].join('\n'),
        );

        // 输出后超时 = 空闲清理，不是失败
        // 代理已经发送了响应；这只是容器在空闲期过期后被回收
        if (hadStreamingOutput) {
          logger.info(
            { group: group.name, containerName, duration, code },
            'Container timed out after output (idle cleanup)',
          );
          outputChain.then(() => {
            resolve({
              status: 'success',
              result: null,
              newSessionId,
            });
          });
          return;
        }

        logger.error(
          { group: group.name, containerName, duration, code },
          'Container timed out with no output',
        );

        resolve({
          status: 'error',
          result: null,
          error: `Container timed out after ${configTimeout}ms`,
        });
        return;
      }

      // 正常退出，写入日志
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const logFile = path.join(logsDir, `container-${timestamp}.log`);
      const isVerbose = true;
       // process.env.LOG_LEVEL === 'debug' || process.env.LOG_LEVEL === 'trace';

      const logLines = [
        `=== Container Run Log ===`,
        `Timestamp: ${new Date().toISOString()}`,
        `Group: ${group.name}`,
        `IsMain: ${input.isMain}`,
        `Duration: ${duration}ms`,
        `Exit Code: ${code}`,
        `Stdout Truncated: ${stdoutTruncated}`,
        `Stderr Truncated: ${stderrTruncated}`,
        ``,
      ];

      const isError = code !== 0;

      // 详细模式或错误时记录完整信息
      if (isVerbose || isError) {
        logLines.push(
          `=== Input ===`,
          JSON.stringify(input, null, 2),
          ``,
          `=== Container Args ===`,
          containerArgs.join(' '),
          ``,
          `=== Mounts ===`,
          mounts
            .map(
              (m) =>
                `${m.hostPath} -> ${m.containerPath}${m.readonly ? ' (ro)' : ''}`,
            )
            .join('\n'),
          ``,
          `=== Stderr${stderrTruncated ? ' (TRUNCATED)' : ''} ===`,
          stderr,
          ``,
          `=== Stdout${stdoutTruncated ? ' (TRUNCATED)' : ''} ===`,
          stdout,
        );
      } else {
        // 简短模式仅记录摘要
        logLines.push(
          `=== Input Summary ===`,
          `Prompt length: ${input.prompt.length} chars`,
          `Session ID: ${input.sessionId || 'new'}`,
          ``,
          `=== Mounts ===`,
          mounts
            .map((m) => `${m.containerPath}${m.readonly ? ' (ro)' : ''}`)
            .join('\n'),
          ``,
        );
      }

      fs.writeFileSync(logFile, logLines.join('\n'));
      logger.debug({ logFile, verbose: isVerbose }, 'Container log written');

      // 处理错误退出
      if (code !== 0) {
        logger.error(
          {
            group: group.name,
            code,
            duration,
            stderr,
            stdout,
            logFile,
          },
          'Container exited with error',
        );

        resolve({
          status: 'error',
          result: null,
          error: `Container exited with code ${code}: ${stderr.slice(-200)}`,
        });
        return;
      }

      // 流式模式：等待输出链完成
      if (onOutput) {
        outputChain.then(() => {
          logger.info(
            { group: group.name, duration, newSessionId },
            'Container completed (streaming mode)',
          );
          resolve({
            status: 'success',
            result: null,
            newSessionId,
          });
        });
        return;
      }

      // 传统模式：从累积的 stdout 中解析最后的输出标记对
      try {
        // 使用哨兵标记提取 JSON 以便稳健解析
        const startIdx = stdout.indexOf(OUTPUT_START_MARKER);
        const endIdx = stdout.indexOf(OUTPUT_END_MARKER);

        let jsonLine: string;
        if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
          jsonLine = stdout
            .slice(startIdx + OUTPUT_START_MARKER.length, endIdx)
            .trim();
        } else {
          // 后备：最后一个非空行（向后兼容）
          const lines = stdout.trim().split('\n');
          jsonLine = lines[lines.length - 1];
        }

        const output: ContainerOutput = JSON.parse(jsonLine);

        logger.info(
          {
            group: group.name,
            duration,
            status: output.status,
            hasResult: !!output.result,
          },
          'Container completed',
        );

        resolve(output);
      } catch (err) {
        logger.error(
          {
            group: group.name,
            stdout,
            stderr,
            error: err,
          },
          'Failed to parse container output',
        );

        resolve({
          status: 'error',
          result: null,
          error: `Failed to parse container output: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    });

    container.on('error', (err) => {
      clearTimeout(timeout);
      logger.error(
        { group: group.name, containerName, error: err },
        'Container spawn error',
      );
      resolve({
        status: 'error',
        result: null,
        error: `Container spawn error: ${err.message}`,
      });
    });
  });
}

// ============================================================
// 快照写入
// ============================================================

/**
 * 写入任务快照供容器内代理读取
 *
 * @param groupFolder - 群组文件夹名称
 * @param isMain - 是否为主群组
 * @param tasks - 任务数组
 */
export function writeTasksSnapshot(
  groupFolder: string,
  isMain: boolean,
  tasks: Array<{
    id: string;
    groupFolder: string;
    prompt: string;
    schedule_type: string;
    schedule_value: string;
    status: string;
    next_run: string | null;
  }>,
): void {
  const groupIpcDir = resolveGroupIpcPath(groupFolder);
  fs.mkdirSync(groupIpcDir, { recursive: true });

  // 主群组可查看所有任务；其他群组只能查看自己的
  const filteredTasks = isMain
    ? tasks
    : tasks.filter((t) => t.groupFolder === groupFolder);

  const tasksFile = path.join(groupIpcDir, 'current_tasks.json');
  fs.writeFileSync(tasksFile, JSON.stringify(filteredTasks, null, 2));
}

/**
 * 可用群组信息接口
 */
export interface AvailableGroup {
  /** 群组 JID */
  jid: string;

  /** 是否为主 Agent */
  isMain: boolean;

  /** 群组名称 */
  name: string;

  /** 最后活动时间 */
  lastActivity: string;

  /** 是否已注册到 RClaw */
  isRegistered: boolean;

  /** 归属账号（给 list_available_agents 用：Agent 可知道自己和其他 Agent 属于谁） */
  owner?: {
    accountId: string;
    accountName: string;
    accountEmail: string;
  };
}

/**
 * 写入可用群组快照供容器内代理读取
 *
 * 主群组可以看到所有可用群组（用于激活其他群组）。
 * 非主群组看不到任何群组（它们无法激活其他群组）。
 *
 * @param groupFolder - 群组文件夹名称
 * @param isMain - 是否为主群组
 * @param groups - 可用群组数组
 * @param registeredJids - 已注册的 JID 集合
 */
export function writeGroupsSnapshot(
  groupFolder: string,
  isMain: boolean,
  groups: AvailableGroup[],
  registeredJids: Set<string>,
): void {
  const groupIpcDir = resolveGroupIpcPath(groupFolder);
  fs.mkdirSync(groupIpcDir, { recursive: true });

    // 所有 Agent 看到除自己之外的所有已注册群组
// 所有 Agent 看到除自己之外的所有已注册群组，并标记谁是主 Agent
const visibleGroups = groups
  .filter(g => registeredJids.has(g.jid) && g.jid !== groupFolder)
  .map(g => ({
    ...g,
    isMain: g.isMain || false,
  }));

  const groupsFile = path.join(groupIpcDir, 'available_groups.json');
  // 自己不在 visibleGroups 里（它按 jid !== groupFolder 被过滤了）——
  // 单独给一份，让 Agent 通过 list_available_agents 知道自己的归属账号。
  const selfGroup = groups.find(g => g.jid === groupFolder);
  fs.writeFileSync(
    groupsFile,
    JSON.stringify(
      {
        groups: visibleGroups,
        self: selfGroup || null,
        lastSync: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
}
