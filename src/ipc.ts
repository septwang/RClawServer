/**
 * ============================================================
 * IPC（进程间通信）监视器模块
 *
 * 本模块实现 RClaw 的 IPC 机制，允许 AI 代理通过文件系统与主机进程通信。
 *
 * 工作原理：
 * - 每个群组有独立的 IPC 目录（data/ipc/{groupFolder}/）
 * - 代理在容器内写入 JSON 文件到指定目录
 * - 主机进程轮询这些目录并处理文件
 *
 * 安全性：
 * - 每个群组只能操作自己的 IPC 命名空间（由目录路径决定身份）
 * - 非主群组不能操作其他群组的任务或发送消息
 * - 敏感操作（如注册群组）仅主群组可用
 *
 * 支持的 IPC 操作：
 * - 发送消息到其他群组
 * - 创建、更新、暂停、恢复、取消定时任务
 * - 刷新任务快照（实时写入 current_tasks.json）
 * - 刷新群组元数据
 * - 注册新群组（仅主群组）
 *
 * ============================================================
 * 任务快照实时刷新机制
 * ============================================================
 *
 * 问题背景：
 *   容器内的 Agent 通过 list_tasks 工具读取 /workspace/ipc/current_tasks.json
 *   来获取任务列表。这个文件由主程序在容器启动时写入一次（writeTasksSnapshot），
 *   之后不会自动更新。当 Agent 通过 schedule_task 创建新任务后，
 *   list_tasks 读到的仍然是旧快照，导致 Agent 认为任务不存在，重复创建。
 *
 * 解决方案：
 *   新增 refresh_tasks IPC 请求类型。Agent 在创建/修改任务后，
 *   调用 refresh_tasks 工具 → 主程序收到 IPC 请求 →
 *   实时查询 messages.db 并重写 current_tasks.json →
 *   Agent 再次 list_tasks 就能看到最新数据。
 *
 *   同时，schedule_task / pause_task / resume_task / cancel_task / update_task
 *   处理完成后也会自动调用 refreshTasksSnapshot 刷新快照，
 *   确保即使 Agent 忘记调 refresh_tasks，快照也能保持更新。
 *
 *   这与 refresh_groups 的设计保持一致：
 *   - refresh_groups: Agent 主动刷新群组快照（available_groups.json）
 *   - refresh_tasks:  Agent 主动刷新任务快照（current_tasks.json）
 *
 * ============================================================
 * 踩坑记录
 * ============================================================
 *
 * 【坑1】任务快照不实时导致重复创建任务（2026-05）
 *   现象: setup skill 执行后，下一轮对话 Agent 又创建了一遍定时任务
 *   原因: list_tasks 读的是容器启动时写入的快照，不实时更新
 *   修复: 新增 refresh_tasks IPC 请求 + 任务变更后自动刷新快照
 *   教训: IPC 快照文件需要在数据变更后立即刷新，不能依赖容器重启
 *
 * ============================================================
 * 改动记录
 * ============================================================
 *
 * v3.0 (2026-05-11):
 *   - IpcDeps.sendMessage 签名改为接收结构化消息对象
 *     旧: (jid: string, text: string) => Promise<void>
 *     新: (data: { type, id, to, content, caption, text, timestamp, groupFolder }) => Promise<void>
 *   - 消息处理从只处理 type='message' 改为处理所有消息类型
 *   - 不再从 IPC 文件中取 data.text 拼字符串，改为原样透传结构化数据
 *   - 权限校验保持不变（agentid 对应 chatJid，归属验证逻辑不变）
 *   - 任务处理部分不变
 * ============================================================
 */

import fs from 'fs';
import path from 'path';

import { CronExpressionParser } from 'cron-parser';

import { DATA_DIR, GROUPS_DIR, IPC_POLL_INTERVAL, PROJECTS_DIR } from './config.js';
import { AvailableGroup, writeTasksSnapshot } from './container-runner.js';
import { createTask, deleteTask, getAllTasks, getTaskById, updateTask, storeMessage, storeChatMetadata } from './db.js';
import {
  buildUserQuestionView,
  createUserQuestion,
  getPendingUserQuestion,
  getRegisteredGroup,
  getUserQuestion,
  listExpiredPendingQuestions,
  saveUserQuestionProgress,
  setUserQuestionDone,
  UserQuestionAnswer,
  UserQuestionItem,
  UserQuestionRecord,
  UserQuestionView,
} from './db.js';
import { isValidGroupFolder } from './group-folder.js';
import { logger } from './logger.js';
import { RegisteredGroup } from './types.js';
import { getUserTimezone } from './timezone.js';
import { getProject, getProjectRole } from './projects.js';
import { handleProjectIpcRequest } from './projectIpc.js';
import { handleAccountInviteIpcRequest } from './accountInviteIpc.js';

import { resolveAgentName } from './agent-name.js';
import { pushUserMessage } from './channels/internalUtils/pushUserMessage.js';
/**
 * ★ 重写 agent→agent 消息的前缀：名字 + jid 都带上 ★
 *   容器里的 send_to_agent 只知道自己 jid，会写成 [INTERNAL AGENT MESSAGE from <jid>]:
 *   这里在落库前换成 [INTERNAL AGENT MESSAGE from <显示名> (<jid>)]:（名字取不到就只留 jid）
 */
function rewriteAgentPrefix(items: any, senderName: string, senderJid: string): any {
  const label = senderName ? `${senderName} (${senderJid})` : senderJid;
  const re = /^\[INTERNAL AGENT MESSAGE from [^\]]+\](:\s*|\s*-\s*)/;
  try {
    const arr = Array.isArray(items) ? items : JSON.parse(String(items || '[]'));
    return arr.map((it: any) => (it && typeof it.content === 'string' && re.test(it.content))
      ? { ...it, content: `[INTERNAL AGENT MESSAGE from ${label}]: ` + it.content.replace(re, '') }
      : it);
  } catch { return items; }
}

/**
 * IPC 依赖项接口
 * 定义 IPC 监视器需要的回调函数
 */
export interface IpcDeps {
  /**
   * 发送消息回调（v3.0 结构化）
   * 
   * 接收从 IPC 文件透传的结构化消息对象，
   * 由 websocketHandler.sendToAgent 实现。
   * 
   * @param data - 结构化消息对象
   *   - type:        消息类型（message/process/thinking/image/file 等）
   *   - id:          消息唯一 ID（messageid）
   *   - to:          Agent JID（agentid）
   *   - content:     消息主内容
   *   - caption:     媒体附带说明
   *   - text:        伴随文字说明
   *   - timestamp:   毫秒时间戳
   *   - groupFolder: 群组文件夹
   */
  sendMessage: (data: {
    type: string;
    id: string;
    to: string;
    items: Array<{
      content: string;
      caption?: string;
      text?: string;
    }>
    timestamp: number;
    groupFolder: string;
    /** 来自共享 Project 的媒体消息 */
    project_id?: string;
  }) => Promise<void>;

  /** 获取已注册群组的回调 */
  /**
   * ★推一条 {type:'state'} 给客户端★（可选）
   *   为什么需要：asking 是"有未结算题目"派生出来的 ✓
   *   ⇒ 建题之后如果不推 state，客户端的列表点点还停在 processing，不会变 asking ✗
   *   由 index.ts 注入（内部就是 pushAgentState ✓）
   */
  pushState?: (chatJid: string) => void;

  registeredGroups: () => Record<string, RegisteredGroup>;

  /** 注册群组的回调 */
  registerGroup: (jid: string, group: RegisteredGroup) => void;

  /** 同步群组回调 */
  syncGroups: (force: boolean) => Promise<void>;

  /**
   * ★从数据库原地重载内存注册表★（必填）
   *
   * 为什么是必填而不是可选：这是"删掉 Agent 后不留幽灵条目"的关键一步 ——
   * 写成可选的话，将来谁重构 deps 忘了挂它，就会【静默失效】✗
   * （类型上强制提供 ⇒ 忘挂会直接编译报错 ✓）
   */
  reloadRegisteredGroups: () => void;

  /** 获取可用群组回调 */
  getAvailableGroups: () => AvailableGroup[];

  /** 写入群组快照回调 */
  writeGroupsSnapshot: (
    groupFolder: string,
    isMain: boolean,
    availableGroups: AvailableGroup[],
    registeredJids: Set<string>,
  ) => void;
}

/**
 * IPC 监视器运行状态标志
 * 防止重复启动多个轮询循环
 */
let ipcWatcherRunning = false;

// ============================================================
// 任务快照刷新（内部辅助函数）
// ============================================================

/**
 * 刷新指定群组的任务快照文件
 * 
 * 从 messages.db 实时查询所有任务，写入 current_tasks.json。
 * 在每次任务变更（创建/暂停/恢复/取消/更新）后自动调用，
 * 确保容器内的 list_tasks 工具能读到最新数据。
 * 
 * @param groupFolder - 群组文件夹名称
 * @param isMain - 是否为主群组（主群组可查看所有任务）
 */
function refreshTasksSnapshot(groupFolder: string, isMain: boolean) {
  const tasks = getAllTasks();
  writeTasksSnapshot(
    groupFolder,
    isMain,
    tasks.map(t => ({
      id: t.id,
      groupFolder: t.group_folder,
      chat_jid: t.chat_jid,
      prompt: t.prompt,
      schedule_type: t.schedule_type,
      schedule_value: t.schedule_value,
      context_mode: t.context_mode,
      next_run: t.next_run,
      last_run: t.last_run,
      last_result: t.last_result,
      status: t.status,
      created_at: t.created_at,
    }))
  );
}   

// ============================================================
// IPC 监视器启动
// ============================================================

/**
 * 启动 IPC 文件轮询监视器
 *
 * 监视 data/ipc/ 目录下的所有群组 IPC 目录。
 * 对每个目录：
 * 1. 扫描 messages/ 子目录处理消息文件
 * 2. 扫描 tasks/ 子目录处理任务文件
 *
 * 文件格式为 JSON，处理后自动删除。
 * 处理失败的文件会移动到 errors/ 子目录。
 *
 * @param deps - IPC 依赖项回调
 */
export function startIpcWatcher(deps: IpcDeps): void {
  if (ipcWatcherRunning) {
    logger.debug('IPC watcher already running, skipping duplicate start');
    return;
  }
  ipcWatcherRunning = true;

  const ipcBaseDir = path.join(DATA_DIR, 'ipc');
  fs.mkdirSync(ipcBaseDir, { recursive: true });

  /**
   * 主轮询函数
   * 定期扫描并处理 IPC 文件
   */
  const processIpcFiles = async () => {
    let groupFolders: string[];
    try {
      groupFolders = fs.readdirSync(ipcBaseDir).filter((f) => {
        const stat = fs.statSync(path.join(ipcBaseDir, f));
        return stat.isDirectory() && f !== 'errors';
      });
    } catch (err) {
      logger.error({ err }, 'Error reading IPC base directory');
      setTimeout(processIpcFiles, IPC_POLL_INTERVAL);
      return;
    }

    // 构建文件夹→是否为主群组的映射
    const registeredGroups = deps.registeredGroups();
    const folderIsMain = new Map<string, boolean>();
    for (const group of Object.values(registeredGroups)) {
      if (group.isMain) folderIsMain.set(group.folder, true);
    }

    for (const sourceGroup of groupFolders) {
      const isMain = folderIsMain.get(sourceGroup) === true;
      const messagesDir = path.join(ipcBaseDir, sourceGroup, 'messages');
      const tasksDir = path.join(ipcBaseDir, sourceGroup, 'tasks');

      // ============================================================
      // 处理消息文件（v3.0 结构化透传）
      // ============================================================
      try {
        if (fs.existsSync(messagesDir)) {
          const messageFiles = fs
            .readdirSync(messagesDir)
            .filter((f) => f.endsWith('.json'));

          for (const file of messageFiles) {
            const filePath = path.join(messagesDir, file);
            try {
              const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));

              // v3.0 结构化消息：{ type, messageid, agentid, content, caption, text, timestamp, groupFolder }
              // 只需校验 agentid 归属权限，内容原样透传给 sendMessage
              if (data.type && data.to && data.items) {
                const targetGroup = registeredGroups[data.to];
                const sourceGroupFolder = sourceGroup;
                
                if (!targetGroup) {
                    logger.warn({ agentid: data.to, sourceGroup }, 'Target agent not found');
                    continue;
                }

                // 文件/媒体消息可能来自共享 Project 目录。先验证发送 Agent 的成员身份，
                // 再用 Project 的 folder（不是 id 字面量拼路径）定位源文件。
                let sourceProject: ReturnType<typeof getProject> = null;
                if (typeof data.project_id === 'string' && data.project_id.trim()) {
                    const projectId = data.project_id.trim();
                    sourceProject = getProject(projectId);
                    if (!sourceProject || !getProjectRole(projectId, sourceGroupFolder)) {
                        logger.warn({ projectId, sourceGroupFolder }, 'Sender has no access to project; message ignored');
                        continue;
                    }
                }
                
                // 判断：发给自己的 → 推 WebSocket；发给别人的 → 写数据库
                if (data.to === sourceGroupFolder) {
                    // 发给自己：推送给用户
                    await deps.sendMessage({
                        type: data.type,
                        id: data.id,
                        to: data.to,
                        items: data.items,
                        timestamp: data.timestamp,
                        groupFolder: data.groupFolder,
                        // ★过程/思考推送带的轮次 id（= 那条 user 消息的 id）★
                        //   原样透传 ⇒ 客户端能把每条过程精确落到它那一轮 ✓
                        ...(data.turnId ? { turnId: data.turnId } : {}),
                        ...(sourceProject ? { project_id: sourceProject.id } : {}),
                    });
                    logger.info({ to: data.to, from: sourceGroup }, 'Message sent to user');
                } else {
                    // 发给其他 Agent：先复制文件（如有），再写入数据库
                    // 检查 items 中是否有文件/图片需要复制
                      if (data.items && Array.isArray(data.items)) {
                        for (const item of data.items) {
                            if (data.type === 'file' || data.type === 'image') {
                                // 剥离来源前缀得到真实文件名
                                // （send_to_agent 会在 content 前加 [INTERNAL AGENT MESSAGE from xxx]: 标记）
                                const realName = item.content.replace(/^\[INTERNAL AGENT MESSAGE from [^\]]+\](:\s*|\s*-\s*)/, '');
                                const srcPath = sourceProject
                                    ? path.join(PROJECTS_DIR, sourceProject.folder, realName)
                                    : path.join(GROUPS_DIR, sourceGroupFolder, 'media', realName);
                                const dstDir = path.join(GROUPS_DIR, data.to, 'media');
                                if (fs.existsSync(srcPath)) {
                                    fs.mkdirSync(dstDir, { recursive: true });
                                    fs.copyFileSync(srcPath, path.join(dstDir, realName));
                                    logger.info({ from: sourceGroupFolder, to: data.to, file: realName }, 'Agent file copied');
                                }
                            }
                        }
                    }
                    // 发给其他 Agent：存储聊天元数据和消息
                    const now = Date.now().toString();  // 字符串形式的毫秒时间戳
                    storeChatMetadata(data.to, now, resolveAgentName(data.to), 'internal_agent', true);
                    // 前缀改写（[INTERNAL AGENT MESSAGE from <jid>] → 显示名）：
                    // ★存库与推送必须用同一份★，否则客户端按正文对不上 ✗
                    const internalItems: Array<{ content: string; caption?: string; text?: string }> =
                        rewriteAgentPrefix(
                            data.items,
                            resolveAgentName(sourceGroupFolder),
                            sourceGroupFolder,
                        );
                    storeMessage({
                        id: data.id,
                        chat_jid: data.to,
                        sender: sourceGroupFolder,
                        sender_name: resolveAgentName(sourceGroupFolder),
                        content: JSON.stringify(internalItems),
                        timestamp: now,  // 毫秒时间戳字符串
                        is_from_me: false,
                        is_bot_message: false
                    });
                    logger.info({ from: sourceGroupFolder, to: data.to }, 'Agent message stored');

                    // ★实时推给前端★（用户 2026-10-14 定：这三类消息也要保持实时）
                    //   id = 上面那行的 data.id：
                    //   投递时它会被带进容器（ContainerInput.messageId / ipc/input 那份）
                    //   ⇒ 容器写会话文件用的也是它 ⇒ 推送 id == 会话 id
                    //   ⇒ 客户端先看到实时这条，之后拉历史那条按 id 去重 ✓ 不会变成两条 ✓
                    await pushUserMessage({
                        chatJid: data.to,
                        id: String(data.id),
                        items: internalItems,
                        timestamp: Number(now),
                    });
                }
            }


              fs.unlinkSync(filePath);
            } catch (err) {
              logger.error(
                { file, sourceGroup, err },
                'Error processing IPC message',
              );
              const errorDir = path.join(ipcBaseDir, 'errors');
              fs.mkdirSync(errorDir, { recursive: true });
              fs.renameSync(
                filePath,
                path.join(errorDir, `${sourceGroup}-${file}`),
              );
            }
          }
        }
      } catch (err) {
        logger.error(
          { err, sourceGroup },
          'Error reading IPC messages directory',
        );
      }

      // ============================================================
      // 处理任务文件
      // ============================================================
      try {
        if (fs.existsSync(tasksDir)) {
          const taskFiles = fs
            .readdirSync(tasksDir)
            .filter((f) => f.endsWith('.json'));

          for (const file of taskFiles) {
            const filePath = path.join(tasksDir, file);
            try {
              const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
              await processTaskIpc(data, sourceGroup, isMain, deps);
              fs.unlinkSync(filePath);
            } catch (err) {
              logger.error(
                { file, sourceGroup, err },
                'Error processing IPC task',
              );
              const errorDir = path.join(ipcBaseDir, 'errors');
              fs.mkdirSync(errorDir, { recursive: true });
              fs.renameSync(
                filePath,
                path.join(errorDir, `${sourceGroup}-${file}`),
              );
            }
          }
        }
      } catch (err) {
        logger.error({ err, sourceGroup }, 'Error reading IPC tasks directory');
      }

      // ============================================================
      // 处理 ask_user 服务请求（与 embedding / vision / browser 同构）
      //
      // 容器侧 askUserService 写 requests/<requestId>.json；
      // 结算时（用户提交 / 超时 / 掐断）本进程写 responses/<requestId>.json
      // 并删除请求文件 —— 见 writeAskResponseFile / removeAskRequestFile。
      //
      // 与其它服务不同：这里【刻意不删】已处理的请求文件。因为 ask_user 的
      // 响应要等用户作答（最长 30 分钟），删了就没法在主程序侧看出"谁在等"。
      // 重复读到是安全的：processAskUserIpc 自带幂等（记录已存在就跳过）。
      // ============================================================
      const askRequestsDirectory = path.join(ipcBaseDir, sourceGroup, 'ask_user', 'requests');
      try {
        if (fs.existsSync(askRequestsDirectory)) {
          const askFiles = fs
            .readdirSync(askRequestsDirectory)
            .filter((f) => f.endsWith('.json'))
            .sort();

          for (const file of askFiles) {
            const filePath = path.join(askRequestsDirectory, file);
            try {
              const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
              // 与其它服务的 handler 分发一致：只认自己这一种 type
              if (data?.type !== 'ask_user') {
                throw new Error(`unexpected ask_user request type: ${String(data?.type)}`);
              }
              await processAskUserIpc(data, sourceGroup, deps);
            } catch (err) {
              logger.error(
                { file, sourceGroup, err },
                'Error processing ask_user service request',
              );
              const errorDir = path.join(ipcBaseDir, 'errors');
              fs.mkdirSync(errorDir, { recursive: true });
              fs.renameSync(
                filePath,
                path.join(errorDir, `${sourceGroup}-${file}`),
              );
            }
          }
        }
      } catch (err) {
        logger.error({ err, sourceGroup }, 'Error reading ask_user requests directory');
      }

      // ============================================================
      // Project Agent 工具请求（/workspace/ipc/project/{requests,responses}）
      // 容器写 requests/<id>.json；host 处理完写 responses/<id>.json。
      // 调用方身份只来自这个 IPC 目录的 sourceGroup，不能信请求里的自报身份。
      // ============================================================
      const projectRequestsDirectory = path.join(ipcBaseDir, sourceGroup, 'project', 'requests');
      try {
        if (fs.existsSync(projectRequestsDirectory)) {
          const projectFiles = fs
            .readdirSync(projectRequestsDirectory)
            .filter((f) => f.endsWith('.json'))
            .sort();
          const ownerEntry = Object.entries(registeredGroups).find(
            ([, group]) => group.folder === sourceGroup,
          );
          const actorAgentId = ownerEntry ? ownerEntry[0] : sourceGroup;
          const responsesDirectory = path.join(ipcBaseDir, sourceGroup, 'project', 'responses');
          fs.mkdirSync(responsesDirectory, { recursive: true });

          for (const file of projectFiles) {
            const filePath = path.join(projectRequestsDirectory, file);
            let requestId = '';
            try {
              const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
              requestId = typeof data?.id === 'string' ? data.id : '';
              if (!requestId) throw new Error('Project IPC request is missing id');
              if (!/^[A-Za-z0-9_-]+$/.test(requestId)) {
                throw new Error('Project IPC request id is invalid');
              }
              const response = await handleProjectIpcRequest(data, actorAgentId);
              const responsePath = path.join(responsesDirectory, `${requestId}.json`);
              const tmpPath = `${responsePath}.tmp`;
              fs.writeFileSync(tmpPath, JSON.stringify({ id: requestId, ...response }, null, 2), 'utf-8');
              fs.renameSync(tmpPath, responsePath);
              fs.unlinkSync(filePath);
            } catch (err) {
              logger.error({ file, sourceGroup, err }, 'Error processing Project IPC request');
              // 能拿到 id 就回一个 error 响应，让容器工具立即失败而不是等超时。
              try {
                if (requestId) {
                  const responsePath = path.join(responsesDirectory, `${requestId}.json`);
                  const tmpPath = `${responsePath}.tmp`;
                  fs.writeFileSync(tmpPath, JSON.stringify({
                    id: requestId,
                    ok: false,
                    error: { code: 'PROJECT_IPC_ERROR', message: err instanceof Error ? err.message : String(err) },
                  }, null, 2), 'utf-8');
                  fs.renameSync(tmpPath, responsePath);
                }
                if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
              } catch (cleanupErr) {
                logger.error({ cleanupErr, file }, 'Failed to write Project IPC error response');
              }
            }
          }
        }
      } catch (err) {
        logger.error({ err, sourceGroup }, 'Error reading Project requests directory');
      }

      // ============================================================
      // 注册邀请码工具请求（account_invite/{requests,responses}）
      // 容器写 requests/<id>.json；宿主写 responses/<id>.json。
      // 跨账号请求在主人点击授权前没有 response —— 容器工具会一直 await。
      // ============================================================
      const accountInviteRequestsDirectory = path.join(ipcBaseDir, sourceGroup, 'account_invite', 'requests');
      try {
        if (fs.existsSync(accountInviteRequestsDirectory)) {
          const inviteFiles = fs.readdirSync(accountInviteRequestsDirectory)
            .filter((f) => f.endsWith('.json'))
            .sort();
          const inviteOwnerEntry = Object.entries(registeredGroups).find(([, group]) => group.folder === sourceGroup);
          const inviteActorAgentId = inviteOwnerEntry ? inviteOwnerEntry[0] : sourceGroup;
          const inviteResponsesDirectory = path.join(ipcBaseDir, sourceGroup, 'account_invite', 'responses');
          fs.mkdirSync(inviteResponsesDirectory, { recursive: true });

          for (const file of inviteFiles) {
            const filePath = path.join(accountInviteRequestsDirectory, file);
            let requestId = '';
            try {
              const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
              requestId = typeof data?.id === 'string' ? data.id : '';
              if (!requestId) throw new Error('Account invite IPC request is missing id');
              if (!/^[A-Za-z0-9_-]+$/.test(requestId)) throw new Error('Account invite IPC request id is invalid');
              const outcome = handleAccountInviteIpcRequest(data, {
                actorAgentId: inviteActorAgentId,
                sourceGroup,
                isMain,
                registeredGroups,
              });
              if (outcome.pending) {
                // 授权已入库、等待主人点击。删 request 防止重复创建；此时不发 response。
                fs.unlinkSync(filePath);
                continue;
              }
              const responsePath = path.join(inviteResponsesDirectory, `${requestId}.json`);
              const tmpPath = `${responsePath}.tmp`;
              fs.writeFileSync(tmpPath, JSON.stringify({ id: requestId, ...outcome.response }, null, 2), 'utf-8');
              fs.renameSync(tmpPath, responsePath);
              fs.unlinkSync(filePath);
            } catch (err) {
              logger.error({ file, sourceGroup, err }, 'Error processing Account invite IPC request');
              try {
                if (requestId) {
                  const responsePath = path.join(inviteResponsesDirectory, `${requestId}.json`);
                  const tmpPath = `${responsePath}.tmp`;
                  fs.writeFileSync(tmpPath, JSON.stringify({
                    id: requestId,
                    ok: false,
                    error: { code: 'ACCOUNT_INVITE_IPC_ERROR', message: err instanceof Error ? err.message : String(err) },
                  }, null, 2), 'utf-8');
                  fs.renameSync(tmpPath, responsePath);
                }
                if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
              } catch (cleanupErr) {
                logger.error({ cleanupErr, file }, 'Failed to write Account invite IPC error response');
              }
            }
          }
        }
      } catch (err) {
        logger.error({ err, sourceGroup }, 'Error reading Account invite requests directory');
      }
    }

    setTimeout(processIpcFiles, IPC_POLL_INTERVAL);
  };

  processIpcFiles();
  logger.info('IPC watcher started (per-group namespaces)');
}

// ============================================================
// 用户问答（ask_user）
// ============================================================
//
// 全链路（IPC 走既有服务协议，与 embedding / vision / browser 完全同构）：
//   ① 容器 → 后端：服务请求 data/ipc/<folder>/ask_user/requests/<requestId>.json
//      （容器侧 builtin/utils/askUserService.ts 原子写）
//   ② 后端 → 容器：服务响应 data/ipc/<folder>/ask_user/responses/<requestId>.json
//      （本文件 writeAskResponseFile 原子写，写完删掉 ① 的请求文件）
//   ③ 后端 → 手机：WS 推送 type:'ask'，items[0].content = 题目 JSON 字符串
//   ④ 手机 → 后端：WS 入站 type:'ask-answer'（save / submit / cancel）
//   ⑤ 状态接口：status==='asking' 时多返回一个 ask 字段
//
// 与其它服务的差异（只有两点）：
//   - 响应是【异步】产生的：要等用户提交 / 30 分钟超时 / 用户掐断，
//     所以请求文件会一直留在 requests/ 里，直到结算时才随响应一起清理
//     —— 主程序侧因此能一眼看出"哪个会话还在等问题"
//   - 目录同样由两侧都建：容器侧 askUserService.ensureDir，
//     主程序侧 container-runner.ts 预先 mkdir（与 embedding/vision/browser 同款）
//
// 状态是两层、且解耦的：
//   - Agent 状态（粗）：asking ⇄ busy —— 只看"该 chat 有没有 pending 行"，派生
//   - 题目状态（细）：pending(k/n) → done(submitted|timeout|cancelled)
// ============================================================

/** 单批题目数量上限（超出直接拒绝） */
export const MAX_ASK_QUESTIONS = 10;

/** 推送给手机的 ask 数据的字段形状（与 sendMessage 的入参一致） */
interface AskPushData {
  type: string;
  id: string;
  to: string;
  items: Array<{ content: string; caption?: string; text?: string }>;
  timestamp: number;
  groupFolder: string;
}

/** 推送函数（可注入：单测用桩 channel） */
export type AskSendMessageFn = (data: AskPushData) => Promise<void> | void;

/** 服务响应文件内容（契约 ②） */
interface AskResponseFile {
  /** 服务请求 id（= 请求文件名 = user_questions.call_id） */
  id: string;
  status: 'submitted' | 'timeout' | 'cancelled';
  answers: UserQuestionAnswer[];
}

/**
 * 解析 JSON 数组（坏数据退化成空数组，绝不抛）
 */
function parseJsonArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

/**
 * 把入站答案归一化成契约形状：{ id, selected, custom?, skipped? }
 *
 * - selected 必须是字符串数组，非字符串项丢弃
 * - custom 先 trim()，trim 后为空 ⇒ 视为"没有自由文本"
 * - skipped === true ⇒ 用户【明确跳过】该题
 * - 认不出 id 的答案原样保留（后端不做业务裁剪，交给容器侧返回给模型）
 */
function normalizeAnswers(raw: unknown): UserQuestionAnswer[] {
  if (!Array.isArray(raw)) return [];
  const out: UserQuestionAnswer[] = [];
  for (const item of raw) {
    const entry: any = item || {};
    const id = typeof entry.id === 'string' ? entry.id : '';
    if (!id) continue;
    const answer: UserQuestionAnswer = {
      id,
      selected: Array.isArray(entry.selected)
        ? entry.selected.filter((s: unknown) => typeof s === 'string')
        : [],
    };
    if (typeof entry.custom === 'string' && entry.custom.trim()) {
      answer.custom = entry.custom.trim();
    }
    if (entry.skipped === true) answer.skipped = true;
    out.push(answer);
  }
  return out;
}

/** 入站答案被拒的原因（回给客户端的 ask-ack.reason） */
export type AskRejectReason =
  | 'empty_answer'
  | 'both_selected_and_custom'
  | 'incomplete_batch'
  | 'unknown_item';

/** 校验结果 */
export interface AskValidation {
  ok: boolean;
  reason?: AskRejectReason;
  /** 出问题的题目 id（定位用，可能为空） */
  questionId?: string;
  /** 出问题的原始 item（日志定位用） */
  raw?: unknown;
  /** 校验通过后的契约答案（submit 时按题目顺序补齐） */
  answers?: UserQuestionAnswer[];
}

/**
 * 校验入站答案（save / submit 共用）
 *
 * 合法性（每条 answer 三选一，**互斥**）：
 *   ① selected.length > 0
 *   ② custom trim() 后非空
 *   ③ skipped === true
 * 三者皆无 = "空的答案" ⇒ 拒绝整条请求（empty_answer）；
 * selected 与 custom 同时非空 ⇒ 拒绝（both_selected_and_custom）。
 *
 * @param raw - 入站 answers
 * @param opts.requireComplete - true（submit）：必须覆盖全部题目，缺题/多题都拒绝
 * @param opts.questions - 该 callId 的题目（requireComplete 时用来比对 id 集合）
 */
function validateAskAnswers(
  raw: unknown,
  opts: { requireComplete?: boolean; questions?: UserQuestionItem[] } = {},
): AskValidation {
  const items = Array.isArray(raw) ? raw : [];

  for (const item of items) {
    const entry: any = item || {};
    const id = typeof entry.id === 'string' ? entry.id : '';
    const selected = Array.isArray(entry.selected)
      ? entry.selected.filter((s: unknown) => typeof s === 'string')
      : [];
    const custom = typeof entry.custom === 'string' ? entry.custom.trim() : '';
    const skipped = entry.skipped === true;

    if (!id) return { ok: false, reason: 'unknown_item', questionId: '', raw: entry };
    if (selected.length > 0 && custom) {
      return { ok: false, reason: 'both_selected_and_custom', questionId: id, raw: entry };
    }
    if (selected.length === 0 && !custom && !skipped) {
      return { ok: false, reason: 'empty_answer', questionId: id, raw: entry };
    }
  }

  const normalized = normalizeAnswers(raw);

  if (!opts.requireComplete) return { ok: true, answers: normalized };

  // 提交完整性：数量 + id 集合必须与该 callId 的 questions 完全一致
  const questions = opts.questions || [];
  const byId = new Map<string, UserQuestionAnswer>();
  for (const a of normalized) byId.set(a.id, a);

  if (normalized.length !== questions.length || byId.size !== questions.length) {
    const missing = questions.filter((q) => !byId.has(q.id)).map((q) => q.id);
    return {
      ok: false,
      reason: 'incomplete_batch',
      questionId: missing[0] || '',
      raw: { received: normalized.length, expected: questions.length, missing },
    };
  }

  const ordered: UserQuestionAnswer[] = [];
  for (const q of questions) {
    const a = byId.get(q.id);
    if (!a) {
      return { ok: false, reason: 'incomplete_batch', questionId: q.id, raw: { missing: q.id } };
    }
    ordered.push(a);
  }

  // 多出来的、不属于本批题目的答案也算不完整
  if (ordered.length !== normalized.length) {
    return { ok: false, reason: 'incomplete_batch', raw: { extra: normalized.length - ordered.length } };
  }

  return { ok: true, answers: ordered };
}

/**
 * 未作答的题按"跳过"补齐（selected: [] 且没有 custom）
 *
 * 超时结算时用：已答的保留，没答的补成显式跳过，保证 n 道题有 n 条答案。
 */
function fillSkippedAnswers(
  questions: UserQuestionItem[],
  answers: UserQuestionAnswer[],
): UserQuestionAnswer[] {
  const byId = new Map<string, UserQuestionAnswer>();
  for (const a of answers) byId.set(a.id, a);
  return questions.map((q) => {
    const existing = byId.get(q.id);
    if (!existing) return { id: q.id, selected: [] };
    const answer: UserQuestionAnswer = {
      id: q.id,
      selected: Array.isArray(existing.selected) ? existing.selected : [],
    };
    if (typeof existing.custom === 'string' && existing.custom.trim()) {
      answer.custom = existing.custom;
    }
    return answer;
  });
}

/**
 * 根据 chat_jid 找 Agent 的 groupFolder（服务请求/响应文件的落盘目录）
 *
 * 容器把 data/ipc/<folder> 挂成 /workspace/ipc，
 * 所以读写文件必须落在"这个 chat 自己的 folder"下。
 */
function resolveAskGroupFolder(chatJid: string): string {
  try {
    return getRegisteredGroup(chatJid)?.folder || '';
  } catch (err) {
    logger.warn({ chatJid, err }, 'Failed to resolve group folder for ask_user');
    return '';
  }
}

/** ask_user 服务请求目录（容器写、后端读）：<ipc>/ask_user/requests */
function askRequestsDir(groupFolder: string): string {
  return path.join(DATA_DIR, 'ipc', groupFolder, 'ask_user', 'requests');
}

/** ask_user 服务响应目录（后端写、容器读）：<ipc>/ask_user/responses */
function askResponsesDir(groupFolder: string): string {
  return path.join(DATA_DIR, 'ipc', groupFolder, 'ask_user', 'responses');
}

/**
 * 原子写服务响应文件（先写 .tmp 再 rename，容器不会读到半个文件）
 *
 * 路径约定：<ipc 目录>/ask_user/responses/<requestId>.json
 * 与 browser/vision/embedding 服务的响应写法保持一致。
 */
export function writeAskResponseFile(
  groupFolder: string,
  requestId: string,
  payload: AskResponseFile,
): void {
  if (!groupFolder) throw new Error('group folder is required to write ask_user response');
  const dir = askResponsesDir(groupFolder);
  fs.mkdirSync(dir, { recursive: true });
  const filepath = path.join(dir, `${requestId}.json`);
  const tempPath = `${filepath}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(payload, null, 2), 'utf-8');
  fs.renameSync(tempPath, filepath);
}

/**
 * 删除已结算的服务请求文件
 *
 * 请求文件在 requests/ 里一直留到响应写出，主程序侧据此能看到"谁在等"；
 * 响应写好之后就必须删掉，否则 IPC 监视器每轮都会重复读到同一个请求。
 */
export function removeAskRequestFile(groupFolder: string, requestId: string): void {
  if (!groupFolder || !requestId) return;
  try {
    fs.rmSync(path.join(askRequestsDir(groupFolder), `${requestId}.json`), { force: true });
  } catch (err) {
    logger.warn({ groupFolder, requestId, err }, 'Failed to remove ask_user request file');
  }
}

/**
 * 推送一条 type:'ask' 给手机（契约 ③）
 *
 * 复用现有 sendMessage 通道 + type 透传：items[0].content 就是题目 JSON 字符串。
 * 不传 sendMessage 时退回 websocketHandler.sendToAgent（WS 入站路径用）。
 */
async function pushAsk(
  chatJid: string,
  view: UserQuestionView,
  sendMessage?: AskSendMessageFn,
): Promise<void> {
  const data: AskPushData = {
    type: 'ask',
    id: `ask-${view.callId}-${view.status}`,
    to: chatJid,
    items: [{ content: JSON.stringify(view) }],
    timestamp: Date.now(),
    groupFolder: resolveAskGroupFolder(chatJid),
  };
  try {
    if (sendMessage) {
      await sendMessage(data);
      return;
    }
    const { sendToAgent } = await import('./channels/handlers/websocketHandler.js');
    await sendToAgent(data);
  } catch (err) {
    logger.warn({ chatJid, callId: view.callId, err }, 'Failed to push ask card, ignored');
  }
}

/**
 * 结算一批问答：落库 done → 写服务响应文件 + 删请求文件 → 推 done 给手机
 *
 * 只允许从 pending 迁移（重复结算不会覆盖第一次结论）。
 *
 * @param rec - 题目记录（必须是当前快照）
 * @param reason - submitted | timeout | cancelled
 * @param answers - 最终答案（原样写库、写文件、推送，三者一致）
 * @param sendMessage - 可注入的推送函数（单测用）
 * @returns 结算成功返回要推送的 done 视图；已是 done / 记录不存在返回 null
 */
async function finalizeUserQuestion(
  rec: UserQuestionRecord,
  reason: 'submitted' | 'timeout' | 'cancelled',
  answers: UserQuestionAnswer[],
  sendMessage?: AskSendMessageFn,
): Promise<UserQuestionView | null> {
  let changed = 0;
  try {
    changed = setUserQuestionDone(rec.call_id, reason, JSON.stringify(answers));
  } catch (err) {
    logger.error({ callId: rec.call_id, reason, err }, 'Failed to settle user question');
    return null;
  }
  if (changed <= 0) return null;

  const bookkeeping = {
    ...rec,
    status: 'done',
    done_reason: reason,
    answers: JSON.stringify(answers),
  };

  // ② 服务响应：容器阻塞轮询它，写完就解除阻塞；随后删掉请求文件
  const groupFolder = resolveAskGroupFolder(rec.chat_jid);
  try {
    writeAskResponseFile(groupFolder, rec.call_id, {
      id: rec.call_id,
      status: reason,
      answers,
    });
  } catch (err) {
    logger.error({ callId: rec.call_id, reason, err }, 'Failed to write ask_user response file');
  }
  removeAskRequestFile(groupFolder, rec.call_id);

  const view = buildUserQuestionView(bookkeeping);
  await pushAsk(rec.chat_jid, view, sendMessage);
  logger.info(
    { callId: rec.call_id, chatJid: rec.chat_jid, reason, answers: answers.length },
    'User question batch settled',
  );
  return view;
}

/**
 * 处理容器发来的 ask_user 服务请求（契约 ①）
 *
 * 请求来自 <ipc>/<groupFolder>/ask_user/requests/<requestId>.json，
 * requestId 同时就是 user_questions.call_id（也是回给手机的 callId）。
 *
 * 1. 幂等：记录已存在（说明这批已在处理）→ 安静跳过。
 *    请求文件会一直留在 requests/ 里直到结算，所以每次轮询都会重新读到它。
 * 2. 校验 1..10 题
 * 3. 同一 chat 已有 pending 批次 → 直接拒绝（不覆盖已有记录）
 * 4. 建库记录（status=pending）→ 推 type:'ask'
 *
 * 注意：本函数【不删】请求文件 —— 它要留到响应写出时由
 * finalizeUserQuestion / cancelPendingUserQuestion 负责删除；
 * 上面两条拒绝路径因为不会产生 pending 记录，所以当场写响应并删请求。
 */
export async function processAskUserIpc(
  data: any,
  sourceGroup: string,
  deps: IpcDeps,
): Promise<void> {
  const callId = typeof data?.id === 'string' ? data.id : '';
  const chatJid = typeof data?.chatJid === 'string' ? data.chatJid : '';
  const questions = Array.isArray(data?.questions) ? data.questions : [];

  if (!callId || !chatJid) {
    logger.warn({ sourceGroup, callId, chatJid }, 'Invalid ask_user service request, ignored');
    return;
  }

  // 幂等：请求文件在响应写出前一直留在 requests/，每轮都会重新读到
  const already = getUserQuestion(callId);
  if (already) {
    logger.debug(
      { sourceGroup, callId, status: already.status },
      'ask_user service request already tracked, skipped',
    );
    return;
  }

  /** 直接拒绝（不建 pending 记录）：写 cancelled 响应并删掉请求文件 */
  const reject = (reason: string, extra: Record<string, unknown> = {}) => {
    logger.warn({ sourceGroup, chatJid, callId, reason, ...extra }, 'ask_user request rejected');
    try {
      // 选 cancelled：tool 侧返回 { cancelled: true }，语义诚实（没有拿到用户答案），
      // 也不会让模型把"空 answers"误读成"用户全部跳过"
      writeAskResponseFile(sourceGroup, callId, { id: callId, status: 'cancelled', answers: [] });
    } catch (err) {
      logger.error({ sourceGroup, callId, err }, 'Failed to write ask_user rejection response');
    }
    removeAskRequestFile(sourceGroup, callId);
  };

  // 题目数量校验：超出上限（或 0 题）→ 立刻回一条 cancelled，避免容器白等 30 分钟
  if (questions.length < 1 || questions.length > MAX_ASK_QUESTIONS) {
    reject('question count out of range', { count: questions.length });
    return;
  }

  // 并发：同一 chat 只允许一批未结算题目
  const existing = getPendingUserQuestion(chatJid);
  if (existing) {
    reject('another question batch is still pending', { pendingCallId: existing.call_id });
    return;
  }

  const createdAt = Date.now();
  const created = createUserQuestion({
    call_id: callId,
    chat_jid: chatJid,
    total: questions.length,
    questions: JSON.stringify(questions),
    created_at: createdAt,
  });
  if (!created) {
    logger.warn({ chatJid, callId }, 'ask_user record already exists, ignored');
    return;
  }

  logger.info(
    { chatJid, callId, total: questions.length, sourceGroup },
    'ask_user batch created, pushing questions to user',
  );

  const rec = getUserQuestion(callId);
  if (!rec) return;
  await pushAsk(chatJid, buildUserQuestionView(rec), deps.sendMessage);
  // ★题目已落库 ⇒ 派生状态变成 asking ⇒ 推一条 state 让列表/等待条同步★（用户 2026-10-18）
  try { deps.pushState?.(chatJid); } catch (_) { /* 推送失败不影响建题 ✓ */ }
}

/** 入站作答被拒时回给客户端的信息（websocketHandler 据此回 ask-ack） */
export interface AskRejectInfo {
  callId: string;
  action: string;
  reason: AskRejectReason;
  questionId?: string;
  /** 原始 item（已被拒绝的那一条） */
  rawItem?: unknown;
}

/** 被拒回调（可注入：单测用桩；不传就只记日志） */
export type AskRejectFn = (info: AskRejectInfo) => void;

/**
 * 处理手机入站的作答消息（契约 ④）
 *
 * - save  ：整批覆盖 answers + current_index（**实时落库**）→ 回推 'ask' 让多设备同步
 * - submit：先落库再结算 done(submitted) → 写响应 IPC → Agent 回落 busy → 推 done
 * - cancel：done(cancelled) → 写响应 IPC（status=cancelled）→ Agent 回落 busy → 推 done
 *
 * **入站校验**（save / submit 都做）：空答案（selected 空 + 无 custom + 未 skipped）
 * 与"选项+自由文本共存"一律拒绝：不写库、不结算、记 warn、回 ask-ack(ok:false)。
 * submit 还要求覆盖全部题目（数量 + id 集合都一致），否则拒绝（incomplete_batch）——
 * 绝不允许"只带了一部分答案就把整批结算成空/残缺"。
 *
 * @param sendMessage - 推送函数（可注入）
 * @param onReject - 被拒回调（可注入；用来回明确错误 ack）
 * @returns true = 已处理并生效（不代表一定结算成功）
 */
export async function handleAskAnswer(
  data: any,
  sendMessage?: AskSendMessageFn,
  onReject?: AskRejectFn,
  /** ★题目整批结算后回调（submit / cancel）★
   *  用途：让调用方推一条 {type:'state'} —— 结算后派生状态就从 asking 变成 pending ✓
   *  不传也可以（单测 / 老调用方 ✓）*/
  onSettled?: (chatJid: string) => void,
): Promise<boolean> {
  const callId = typeof data?.callId === 'string' ? data.callId : '';
  const action = typeof data?.action === 'string' ? data.action : '';
  if (!callId || !action) {
    logger.warn({ action, callId }, 'ask-answer missing callId or action, ignored');
    return false;
  }

  const rec = getUserQuestion(callId);
  if (!rec) {
    logger.warn({ callId, action }, 'ask-answer for unknown question batch, ignored');
    return false;
  }

  const total = Number(rec.total) || 1;
  const rawIndex = Number(data?.currentIndex);
  const currentIndex = Number.isFinite(rawIndex) && rawIndex >= 1
    ? Math.min(Math.floor(rawIndex), total)
    : Number(rec.current_index) || 1;

  /** 拒绝一条入站作答：warn + 回 ask-ack(ok:false)，绝不写库/结算 */
  const reject = (reason: AskRejectReason, questionId?: string, rawItem?: unknown): false => {
    logger.warn(
      { callId, chatJid: rec.chat_jid, action, reason, questionId, rawItem },
      'ask-answer rejected: invalid payload, nothing written',
    );
    try {
      onReject?.({ callId, action, reason, questionId, rawItem });
    } catch (err) {
      logger.warn({ callId, err }, 'ask-answer reject callback failed');
    }
    return false;
  };

  if (action === 'save') {
    if (rec.status !== 'pending') {
      logger.warn({ callId, status: rec.status }, 'ask-answer save after settlement, ignored');
      return false;
    }
    // save 是草稿：只校验"传进来的那些 item"，不要求覆盖全部题目
    const check = validateAskAnswers(data?.answers, { requireComplete: false });
    if (!check.ok || !check.answers) {
      return reject(check.reason || 'empty_answer', check.questionId, check.raw);
    }
    const changed = saveUserQuestionProgress(callId, JSON.stringify(check.answers), currentIndex);
    if (changed <= 0) {
      // 记录存在、状态是 pending，却改不动 → 一定是哪里不对，别假装成功
      logger.warn(
        { callId, chatJid: rec.chat_jid, currentIndex, answers: check.answers.length },
        'ask-answer save updated 0 rows (record vanished or no longer pending)',
      );
      return false;
    }
    logger.info(
      { callId, chatJid: rec.chat_jid, changed, currentIndex, answers: check.answers.length },
      'ask-answer progress saved',
    );
    // 回推一条，让其它设备看到同一份草稿
    const updated = getUserQuestion(callId) || rec;
    await pushAsk(updated.chat_jid, buildUserQuestionView(updated), sendMessage);
    return true;
  }

  if (action === 'submit') {
    if (rec.status !== 'pending') {
      logger.warn({ callId, status: rec.status }, 'ask-answer submit after settlement, ignored');
      return false;
    }
    const questions = parseJsonArray<UserQuestionItem>(rec.questions);
    // 入站没带 answers（旧客户端 / 丢字段）→ 退回库里累计的草稿，绝不静默结算成空
    const fromPayload = data?.answers !== undefined;
    const candidate = fromPayload
      ? data?.answers
      : parseJsonArray<UserQuestionAnswer>(rec.answers);
    if (!fromPayload) {
      logger.warn(
        { callId, chatJid: rec.chat_jid, stored: parseJsonArray<UserQuestionAnswer>(rec.answers).length },
        'ask-answer submit carried no answers, falling back to the stored draft',
      );
    }
    const check = validateAskAnswers(candidate, { requireComplete: true, questions });
    if (!check.ok || !check.answers) {
      return reject(check.reason || 'incomplete_batch', check.questionId, check.raw);
    }
    // 先落库（含 current_index + answers）再结算：两条路都必须对
    const changed = saveUserQuestionProgress(callId, JSON.stringify(check.answers), currentIndex);
    if (changed <= 0) {
      logger.warn(
        { callId, chatJid: rec.chat_jid, currentIndex, answers: check.answers.length },
        'ask-answer submit could not persist the final answers (0 rows updated)',
      );
      return false;
    }
    const view = await finalizeUserQuestion(rec, 'submitted', check.answers, sendMessage);
    if (view && onSettled) { try { onSettled(rec.chat_jid); } catch (_) { /* 推送失败不影响结算 ✓ */ } }
    return view !== null;
  }

  if (action === 'cancel') {
    const view = await finalizeUserQuestion(rec, 'cancelled', [], sendMessage);
    if (view && onSettled) { try { onSettled(rec.chat_jid); } catch (_) { /* 同上 */ } }
    return view !== null;
  }

  logger.warn({ callId, action }, 'unknown ask-answer action, ignored');
  return false;
}

/**
 * 把某个 chat 未结算的题目整批掐掉（用户取消整轮时调用）
 *
 * 同步完成"落库 done(cancelled) + 写响应 IPC"（都在同一 tick 内），
 * 推送是异步的，失败只记日志。取消 = 题目不存在了。
 *
 * @returns true = 确实掐掉了一批 pending 题目
 */
export function cancelPendingUserQuestion(
  chatJid: string,
  sendMessage?: AskSendMessageFn,
): boolean {
  const rec = getPendingUserQuestion(chatJid);
  if (!rec) return false;

  let changed = 0;
  try {
    changed = setUserQuestionDone(rec.call_id, 'cancelled', '[]');
  } catch (err) {
    logger.warn({ chatJid, callId: rec.call_id, err }, 'Failed to cancel user question');
    return false;
  }
  if (changed <= 0) return false;

  const cancelled: UserQuestionRecord = { ...rec, status: 'done', done_reason: 'cancelled', answers: '[]' };

  try {
    writeAskResponseFile(resolveAskGroupFolder(chatJid), rec.call_id, {
      id: rec.call_id,
      status: 'cancelled',
      answers: [],
    });
  } catch (err) {
    logger.warn({ chatJid, callId: rec.call_id, err }, 'Failed to write cancelled ask_user response file');
  }
  removeAskRequestFile(resolveAskGroupFolder(chatJid), rec.call_id);

  void pushAsk(chatJid, buildUserQuestionView(cancelled), sendMessage);
  logger.info({ chatJid, callId: rec.call_id }, 'Pending user question cancelled with the turn');
  return true;
}

/**
 * 30 分钟超时兜底：扫描所有到期未结算的题目并结算为 timeout
 *
 * 后台定时器每分钟调一次。**必须由后端做**：App 关着、容器还在阻塞等待时，
 * 超时也要能写响应 IPC 把容器放出来。
 *
 * @param now - 当前毫秒时间戳（单测可注入）
 * @param sendMessage - 可注入的推送函数（单测用）
 * @returns 实际结算的批次数
 */
export async function sweepExpiredQuestions(
  now: number = Date.now(),
  sendMessage?: AskSendMessageFn,
): Promise<number> {
  let expired: UserQuestionRecord[] = [];
  try {
    expired = listExpiredPendingQuestions(now);
  } catch (err) {
    logger.error({ err }, 'Failed to list expired user questions');
    return 0;
  }

  let settled = 0;
  for (const rec of expired) {
    try {
      const questions = parseJsonArray<UserQuestionItem>(rec.questions);
      const existing = parseJsonArray<UserQuestionAnswer>(rec.answers);
      const answers = fillSkippedAnswers(questions, existing);
      const view = await finalizeUserQuestion(rec, 'timeout', answers, sendMessage);
      if (view) settled++;
    } catch (err) {
      logger.error({ callId: rec.call_id, err }, 'Failed to settle expired user question');
    }
  }

  if (settled > 0) {
    logger.info({ count: settled, now }, 'Expired ask_user batches settled as timeout');
  }
  return settled;
}

// ============================================================
// IPC 任务请求处理
// ============================================================

/**
 * 处理 IPC 任务请求
 *
 * 支持的任务类型：
 * - schedule_task: 创建定时任务 → 自动刷新任务快照
 * - pause_task: 暂停任务 → 自动刷新任务快照
 * - resume_task: 恢复任务 → 自动刷新任务快照
 * - cancel_task: 取消任务 → 自动刷新任务快照
 * - update_task: 更新任务配置 → 自动刷新任务快照
 * - refresh_tasks: 刷新任务快照（Agent 主动调用）
 * - refresh_groups: 刷新群组元数据
 * - register_group: 注册新群组（仅主群组）
 *
 * @param data - IPC 数据负载
 * @param sourceGroup - 源群组文件夹名称（从目录路径验证）
 * @param isMain - 是否为主群组（从目录路径验证）
 * @param deps - IPC 依赖项回调
 */
export async function processTaskIpc(
  data: {
    type: string;
    taskId?: string;
    prompt?: string;
    schedule_type?: string;
    schedule_value?: string;
    context_mode?: string;
    groupFolder?: string;
    chatJid?: string;
    targetJid?: string;
    // register_group 相关字段
    jid?: string;
    name?: string;
    folder?: string;
    trigger?: string;
    requiresTrigger?: boolean;
    containerConfig?: RegisteredGroup['containerConfig'];
  },
  sourceGroup: string,
  isMain: boolean,
  deps: IpcDeps,
): Promise<void> {
  const registeredGroups = deps.registeredGroups();

  switch (data.type) {
    // ============================================================
    // 创建定时任务
    // ============================================================
    case 'schedule_task':
      if (
        data.prompt &&
        data.schedule_type &&
        data.schedule_value &&
        data.targetJid
      ) {
        const targetJid = data.targetJid as string;
        const targetGroupEntry = registeredGroups[targetJid];

        if (!targetGroupEntry) {
          logger.warn(
            { targetJid },
            'Cannot schedule task: target group not registered',
          );
          break;
        }

        const targetFolder = targetGroupEntry.folder;

        // 授权检查：非主群组只能为自己调度任务
        if (!isMain && targetFolder !== sourceGroup) {
          logger.warn(
            { sourceGroup, targetFolder },
            'Unauthorized schedule_task attempt blocked',
          );
          break;
        }

        const scheduleType = data.schedule_type as 'cron' | 'interval' | 'once';

        // 计算下次运行时间
        let nextRun: string | null = null;
        if (scheduleType === 'cron') {
          try {
            const interval = CronExpressionParser.parse(data.schedule_value, {
              tz: getUserTimezone(),
            });
            nextRun = interval.next().toISOString();
          } catch {
            logger.warn(
              { scheduleValue: data.schedule_value },
              'Invalid cron expression',
            );
            break;
          }
        } else if (scheduleType === 'interval') {
          const ms = parseInt(data.schedule_value, 10);
          if (isNaN(ms) || ms <= 0) {
            logger.warn(
              { scheduleValue: data.schedule_value },
              'Invalid interval',
            );
            break;
          }
          nextRun = new Date(Date.now() + ms).toISOString();
        } else if (scheduleType === 'once') {
          const date = new Date(data.schedule_value);
          if (isNaN(date.getTime())) {
            logger.warn(
              { scheduleValue: data.schedule_value },
              'Invalid timestamp',
            );
            break;
          }
          nextRun = date.toISOString();
        }

        const taskId =
          data.taskId ||
          `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

        const contextMode =
          data.context_mode === 'group' || data.context_mode === 'isolated'
            ? data.context_mode
            : 'isolated';

        createTask({
          id: taskId,
          group_folder: targetFolder,
          chat_jid: targetJid,
          prompt: data.prompt,
          schedule_type: scheduleType,
          schedule_value: data.schedule_value,
          context_mode: contextMode,
          next_run: nextRun,
          status: 'active',
          created_at: new Date().toISOString(),
        });

        logger.info(
          { taskId, sourceGroup, targetFolder, contextMode },
          'Task created via IPC',
        );

        // 【坑1修复】任务创建后立即刷新快照，确保容器内 list_tasks 能读到
        refreshTasksSnapshot(sourceGroup, isMain);
      }
      break;

    // ============================================================
    // 暂停任务
    // ============================================================
    case 'pause_task':
      if (data.taskId) {
        const task = getTaskById(data.taskId);

        if (task && (isMain || task.group_folder === sourceGroup)) {
          updateTask(data.taskId, { status: 'paused' });
          logger.info(
            { taskId: data.taskId, sourceGroup },
            'Task paused via IPC',
          );

          // 任务状态变更后刷新快照
          refreshTasksSnapshot(sourceGroup, isMain);
        } else {
          logger.warn(
            { taskId: data.taskId, sourceGroup },
            'Unauthorized task pause attempt',
          );
        }
      }
      break;

    // ============================================================
    // 恢复任务
    // ============================================================
    case 'resume_task':
      if (data.taskId) {
        const task = getTaskById(data.taskId);

        if (task && (isMain || task.group_folder === sourceGroup)) {
          updateTask(data.taskId, { status: 'active' });
          logger.info(
            { taskId: data.taskId, sourceGroup },
            'Task resumed via IPC',
          );

          // 任务状态变更后刷新快照
          refreshTasksSnapshot(sourceGroup, isMain);
        } else {
          logger.warn(
            { taskId: data.taskId, sourceGroup },
            'Unauthorized task resume attempt',
          );
        }
      }
      break;

    // ============================================================
    // 取消任务
    // ============================================================
    case 'cancel_task':
      if (data.taskId) {
        const task = getTaskById(data.taskId);

        if (task && (isMain || task.group_folder === sourceGroup)) {
          deleteTask(data.taskId);
          logger.info(
            { taskId: data.taskId, sourceGroup },
            'Task cancelled via IPC',
          );

          // 任务删除后刷新快照
          refreshTasksSnapshot(sourceGroup, isMain);
        } else {
          logger.warn(
            { taskId: data.taskId, sourceGroup },
            'Unauthorized task cancel attempt',
          );
        }
      }
      break;

    // ============================================================
    // 更新任务
    // ============================================================
    case 'update_task':
      if (data.taskId) {
        const task = getTaskById(data.taskId);

        if (!task) {
          logger.warn(
            { taskId: data.taskId, sourceGroup },
            'Task not found for update',
          );
          break;
        }

        if (!isMain && task.group_folder !== sourceGroup) {
          logger.warn(
            { taskId: data.taskId, sourceGroup },
            'Unauthorized task update attempt',
          );
          break;
        }

        const updates: Parameters<typeof updateTask>[1] = {};
        if (data.prompt !== undefined) updates.prompt = data.prompt;
        if (data.schedule_type !== undefined)
          updates.schedule_type = data.schedule_type as
            | 'cron'
            | 'interval'
            | 'once';
        if (data.schedule_value !== undefined)
          updates.schedule_value = data.schedule_value;

        if (data.schedule_type || data.schedule_value) {
          const updatedTask = {
            ...task,
            ...updates,
          };

          if (updatedTask.schedule_type === 'cron') {
            try {
              const interval = CronExpressionParser.parse(
                updatedTask.schedule_value,
                { tz: getUserTimezone() },
              );
              updates.next_run = interval.next().toISOString();
            } catch {
              logger.warn(
                { taskId: data.taskId, value: updatedTask.schedule_value },
                'Invalid cron in task update',
              );
              break;
            }
          } else if (updatedTask.schedule_type === 'interval') {
            const ms = parseInt(updatedTask.schedule_value, 10);
            if (!isNaN(ms) && ms > 0) {
              updates.next_run = new Date(Date.now() + ms).toISOString();
            }
          }
        }

        updateTask(data.taskId, updates);
        logger.info(
          { taskId: data.taskId, sourceGroup, updates },
          'Task updated via IPC',
        );

        // 任务更新后刷新快照
        refreshTasksSnapshot(sourceGroup, isMain);
      }
      break;
    // ============================================================
    // 刷新群组元数据
    // ============================================================
    case 'refresh_groups':
    // 任何 Agent 都可以刷新自己的群组快照
    logger.info({ sourceGroup, isMain }, 'Refreshing group snapshot via IPC');
    await deps.syncGroups(true);
    // ★★ 关键一行：先从数据库原地重载内存注册表 ★★（2026-10-16）
    //   不重载的话：删掉的 Agent 还在 registeredGroups 里 ⇒
    //   getAvailableGroups() 会吐出一个 name 为空、isRegistered=true 的幽灵条目 ✗
    //   （实测：删完 Agent 后快照里 jid 还在、名字已经空掉）
    deps.reloadRegisteredGroups();
    const availableGroups = deps.getAvailableGroups();
    deps.writeGroupsSnapshot(
      sourceGroup,
      isMain,
      availableGroups,
      new Set(Object.keys(registeredGroups)),
    );
    break;

    // ============================================================
    // 注册新群组
    // ============================================================
    case 'register_group':
      if (!isMain) {
        logger.warn(
          { sourceGroup },
          'Unauthorized register_group attempt blocked',
        );
        break;
      }

      if (data.jid && data.name && data.folder && data.trigger) {
        if (!isValidGroupFolder(data.folder)) {
          logger.warn(
            { sourceGroup, folder: data.folder },
            'Invalid register_group request - unsafe folder name',
          );
          break;
        }

        deps.registerGroup(data.jid, {
          name: data.name,
          folder: data.folder,
          trigger: data.trigger,
          added_at: new Date().toISOString(),
          containerConfig: data.containerConfig,
          requiresTrigger: data.requiresTrigger,
        });
      } else {
        logger.warn(
          { data },
          'Invalid register_group request - missing required fields',
        );
      }
      break;

    // ============================================================
    // 未知类型处理
    // ============================================================
    default:
      logger.warn({ type: data.type }, 'Unknown IPC task type');
  }
}
