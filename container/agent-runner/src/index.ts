/**
 * ============================================================
 * index.ts - RClaw Agent 主入口
 * ============================================================
 * 
 * 功能：
 *   1. 接收主程序通过 stdin 传递的输入
 *   2. 自建 MCP 客户端（spawn + JSON-RPC），不依赖 SDK
 *   3. 初始化向量数据库（LanceDB，自动向量化）
 *   4. 初始化浏览器服务
 *   5. 加载大模型适配器
 *   6. 处理用户消息（支持多轮对话）
 *   7. 轮询 IPC 输入
 * 
 * ============================================================
 * 输入协议
 * ============================================================
 * 
 * Stdin：完整的 ContainerInput JSON（读取直到 EOF）
 * IPC：后续消息以 JSON 文件形式写入 /workspace/ipc/input/
 *      文件格式：{ type: "message", text: "..." }
 *      哨兵文件：/workspace/ipc/input/_close 表示会话结束
 * 
 * ============================================================
 * 输出协议
 * ============================================================
 * 
 * 每个结果用 OUTPUT_START_MARKER / OUTPUT_END_MARKER 包裹
 * 多轮对话可能产生多个输出
 * 
 * ============================================================
 * MCP 通信架构（自建，不依赖 SDK Client）
 * ============================================================
 * 
 * Agent 主进程 spawn ipc-mcp-stdio.js 作为子进程
 * 通过 stdin/stdout 发送 JSON-RPC 2.0 请求
 * 
 * 请求格式（tools/call）：
 *   { "jsonrpc": "2.0", "id": "xxx", "method": "tools/call",
 *     "params": { "name": "recall", "arguments": { "query": "..." } } }
 * 
 * 响应格式：
 *   成功：{ "jsonrpc": "2.0", "id": "xxx", "result": { "content": [...] } }
 *   失败：{ "jsonrpc": "2.0", "id": "xxx", "error": { "code": -32000, "message": "..." } }
 * 
 * 为什么不直接用 SDK 的 Client？
 *   SDK Client 有硬编码的 60 秒超时，且无法关闭。
 *   自建通信层完全控制超时行为——工具执行多久就等多久。
 * 
 * ============================================================
 */

import fs from 'fs-extra';
import path from 'path';
import { spawn } from 'child_process';
import * as modelManager from './modelManager.js';
import { handleUserMessage, setToolClient, requestCancel, resetCancel, classifyLlmError } from './messageHandler.js';
import { updateConfig } from '../builtin/utils/config.js';
import { info, error } from '../builtin/utils/logger.js';
import { 
  OUTPUT_START_MARKER, 
  OUTPUT_END_MARKER, 
  IPC_INPUT_DIR, 
  IPC_INPUT_CLOSE_SENTINEL, 
  IPC_POLL_MS,
  MCP_SERVER_PATH
} from '../builtin/utils/constants.js';
import { validateBuiltinSignature } from '../builtin/utils/validator.js';

// ============================================================
// 全局状态
// ============================================================

/** stdin 累积输入 */
let inputData = '';

/** MCP 子进程引用（用于清理） */
let mcpProcess: ReturnType<typeof spawn> | null = null;

// ============================================================
// MCP 客户端（自建，不依赖 SDK）
// ============================================================

/**
 * 工具客户端接口
 */
interface ToolClient {
  /** 调用 MCP 工具（不设超时，一直等） */
  call(toolName: string, args: Record<string, any>): Promise<any>;
  /** 列出所有工具 */
  list(): Promise<any[]>;
  /** 用户停止当前回合：解掉在等的 tools/call（结果不再送给模型） */
  cancelPending(): void;
  /** 关闭客户端（杀子进程） */
  close(): void;
}

/**
 * 创建 MCP 工具客户端
 * 
 * spawn ipc-mcp-stdio.js 子进程，通过 stdin/stdout 发送 JSON-RPC 2.0 请求。
 * 不设超时，工具执行多久就等多久。
 * 
 * @param serverPath - ipc-mcp-stdio.js 的路径
 * @param env - 传递给子进程的环境变量（含 Agent 上下文）
 * @returns ToolClient 实例
 */
function createToolClient(serverPath: string, env: Record<string, string>): ToolClient {
  info(`[MCP] Starting subprocess: ${serverPath}`);
  
  // spawn 子进程
  const proc = spawn('node', [serverPath], {
    stdio: ['pipe', 'pipe', 'pipe'],  // stdin, stdout, stderr 全部管道
    env: { ...process.env, ...env }
  });
  
  mcpProcess = proc;

  // 待处理请求映射：id → resolve 函数
  const pending = new Map<string, (value: any) => void>();
  
  // stdout 缓冲区（JSON-RPC 响应可能分多次到达）
  let buffer = '';

  // 监听 stdout：解析 JSON-RPC 响应
  proc.stdout.on('data', (data: Buffer) => {
    buffer += data.toString();
    // 按换行分割 JSON-RPC 消息
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';  // 最后一个可能不完整，留着下次拼接

    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        const resolve = pending.get(String(msg.id));
        if (resolve) {
          pending.delete(String(msg.id));
          if (msg.error) {
            // MCP 返回了错误
            resolve({ 
              error: true, 
              message: msg.error.message || JSON.stringify(msg.error) 
            });
          } else {
            resolve(msg.result);
          }
        }
      } catch {
        // 非 JSON 行（比如工具里的 console.log 误写到了 stdout），忽略
      }
    }
  });

  // 监听 stderr：转发到 Agent 日志（不影响通信）
  proc.stderr.on('data', (data: Buffer) => {
    // 直接写到 stderr，由 Docker 收集
    process.stderr.write(data);
  });

  // 子进程退出时的清理
  proc.on('exit', (code) => {
    info(`[MCP] Subprocess exited, code=${code}`);
    // 所有未完成的请求 resolve 为错误
    for (const [id, resolve] of pending) {
      pending.delete(id);
      resolve({ error: true, message: 'MCP server exited unexpectedly' });
    }
  });

  return {
    /**
     * 调用 MCP 工具
     * 
     * 发送 JSON-RPC tools/call 请求，返回 Promise。
     * 不设超时——工具执行多久就等多久。
     * 
     * @param toolName - 工具名称
     * @param args - 工具参数
     * @returns MCP 响应结果（content 数组或错误对象）
     */
    call(toolName: string, args: Record<string, any>): Promise<any> {
      return new Promise((resolve) => {
        const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        pending.set(id, resolve);

        const request = {
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: {
            name: toolName,
            arguments: args
          }
        };

        proc.stdin.write(JSON.stringify(request) + '\n');
      });
    },

    /**
     * 列出所有可用工具
     * 
     * 发送 JSON-RPC tools/list 请求。
     * 
     * @returns 工具列表数组
     */
    list(): Promise<any[]> {
      return new Promise((resolve) => {
        const id = `list-${Date.now()}`;
        pending.set(id, (result) => {
          // MCP 返回 { tools: [...] }
          resolve(result?.tools || []);
        });

        const request = {
          jsonrpc: '2.0',
          id,
          method: 'tools/list',
          params: {}
        };

        proc.stdin.write(JSON.stringify(request) + '\n');
      });
    },

    /**
     * 关闭客户端（杀死子进程）
     */
    close(): void {
      if (!proc.killed) {
        proc.kill();
      }
    },

    /** 用户点停止：未完成的 tools/call 立即 resolve 为取消哨兵；结果会被回合循环丢弃。 */
    cancelPending(): void {
      for (const [id, resolve] of pending) {
        pending.delete(id);
        resolve({ error: true, message: 'Tool call cancelled by user' });
      }
    }
  };
}

// ============================================================
// stdin 处理
// ============================================================

/**
 * 监听 stdin 数据
 */
process.stdin.on('data', (chunk) => { 
  inputData += chunk; 
});

/**
 * stdin 结束时处理输入
 */
process.stdin.on('end', async () => {
  try {
    // 解析输入
    const input = JSON.parse(inputData);
    info(`Received input: ${JSON.stringify(input)}`);
    
    // 更新配置（从输入中读取环境变量）
    updateConfig(input);


    // ============================================================
    // 0. 专业版：验证 builtin 目录签名
    // ============================================================
    if (!await validateBuiltinSignature()) {
      error('Builtin signature validation failed. Agent cannot start.');
      process.exit(1);
    }
    
    // ============================================================
    // 1. 启动 MCP 服务器子进程并创建工具客户端
    // ============================================================
    // 传递 Agent 上下文给 MCP 服务器
    const mcpEnv = {
      RCLAW_CHAT_JID: input.chatJid || '',
      RCLAW_GROUP_FOLDER: input.groupFolder || '',
      RCLAW_IS_MAIN: input.isMain ? '1' : '0',
    };
    
    const toolClient = createToolClient(MCP_SERVER_PATH, mcpEnv);
    setToolClient(toolClient);
    
    // 列出所有工具（验证 MCP 服务器正常启动）
    const tools = await toolClient.list();
    info(`[init] MCP client ready, loaded ${tools.length} tools`);

    // ============================================================
    // 2. 加载大模型适配器
    // ============================================================
    await modelManager.loadModelOnce(input.groupFolder, input.secrets);
    info('[init] Model loaded successfully');

    // ============================================================
    // 3. 处理用户消息
    // ============================================================
    resetCancel();
    // 【修复】stdin 进来的首条消息也必须走同一条串行队列。
    // 以前它直接 await handleUserMessage，而 IPC 消息走 pendingMessages 队列，
    // 两条入口互不认识 → 回合运行期间再来消息就会【并发跑两个回合】，
    // 实测表现为"同一条消息收到两条回复"（22:45:24 与 22:45:59 两个回合同时在跑）。
    // ★id 一路带下来★（可选）：给了 ⇒ 写会话文件时就用它（见 messageHandler 的 userMessageId）
    //   没给 ⇒ 容器自己现编（老行为 ✓ 向后兼容）
    //   为什么：服务端注入的消息（task 提醒 / 内部 agent 消息 / 改名通知）要
    //   "实时推送的 id == 会话文件里的 id"，客户端才按 id 去得掉重 ✓
    pendingMessages.push({
      text: input.prompt,
      msgType: input.msgType,
      id: input.messageId,
    });
    await drainPendingMessages();
    
  } catch (err) {
    error('Failed to process input:', err);
    const output = {
      status: 'error',
      result: null,
      error: err instanceof Error ? err.message : String(err),
    };
    process.stdout.write(`${OUTPUT_START_MARKER}${JSON.stringify(output)}${OUTPUT_END_MARKER}\n`);
    process.exit(1);
  }
});

// ============================================================
// IPC 输入轮询
// ============================================================

/**
 * 待处理的 IPC 用户消息队列
 *
 * 为什么需要队列：
 *   轮询循环必须"读完就走"，不能在回合里 await —— 否则回合运行期间
 *   写进来的 stop 文件要等回合结束才会被读到，取消就形同虚设。
 *   队列保证：用户消息仍然一条一条串行处理，而 stop 能随到随读。
 */
const pendingMessages: Array<{ text: string; msgType?: string; id?: string }> = [];

/** 是否正在消费 pendingMessages（避免并发跑多个回合） */
let drainingMessages = false;

/**
 * 串行消费待处理消息（后台执行，不阻塞 IPC 轮询）
 */
async function drainPendingMessages(): Promise<void> {
  if (drainingMessages) return;
  drainingMessages = true;
  try {
    while (pendingMessages.length > 0) {
      const next = pendingMessages.shift();
      if (!next) continue;
      try {
        // 新回合开始：清掉上一回合遗留的取消标志
        resetCancel();
        await handleUserMessage(next.text, next.msgType, next.id);
      } catch (err) {
        error('Failed to handle IPC message:', err);
        // ============================================================
        // 【新增】兜底：handleUserMessage 里漏网的异常也必须透传
        //
        // 只打日志会让容器静默、主程序以为还在跑、前端无限转圈。
        // 这里补一条 status:'error' 输出（不 process.exit，容器常驻）。
        // 【不改心跳】错误路径不停心跳 —— 心跳是"容器还活着"的信号，
        // 只在"取消整个 turn"与 sendFinalReply 里停。
        // ============================================================
        try {
          const rawError = err instanceof Error ? err.message : String(err);
          const failureCode = classifyLlmError(rawError).code;
          const errorOutput = {
            status: 'error',
            error: rawError,
            failureCode,
          };
          process.stdout.write(`${OUTPUT_START_MARKER}${JSON.stringify(errorOutput)}${OUTPUT_END_MARKER}\n`);
          error(`Turn aborted by unhandled turn error [${failureCode}]: ${rawError}`);
        } catch (_e) {
          // 兜底输出本身失败也不能打断 drain 循环
        }
      }
    }
  } finally {
    drainingMessages = false;
    // 兜底：若在"队列已空、即将复位"的瞬间又有消息入队（那次 drain 调用会被
    // 开头的 return 挡掉），这里再补起一轮，避免消息卡在队列里没人消费。
    if (pendingMessages.length > 0) {
      setImmediate(() => {
        drainPendingMessages().catch(err => error('IPC message drain failed:', err));
      });
    }
  }
}

/**
 * IPC 输入轮询
 * 主程序通过写 IPC 文件来发送后续消息（如用户回复）与停止信号
 */
async function pollIpcInput(): Promise<void> {
  while (true) {
    try {
      // 确保 IPC 目录存在
      await fs.ensureDir(IPC_INPUT_DIR);
      
      // 检查关闭信号
      if (await fs.pathExists(IPC_INPUT_CLOSE_SENTINEL)) {
        await fs.remove(IPC_INPUT_CLOSE_SENTINEL);
        info('Close sentinel received, exiting.');
        // 清理 MCP 子进程
        if (mcpProcess && !mcpProcess.killed) {
          mcpProcess.kill();
        }
        process.exit(0);
      }
      
      // 读取所有 IPC 文件
      const files = await fs.readdir(IPC_INPUT_DIR);
      const jsonFiles = files.filter(f => f.endsWith('.json')).sort();
      
      for (const file of jsonFiles) {
        const filePath = path.join(IPC_INPUT_DIR, file);
        try {
          const data = await fs.readJson(filePath);
          // 处理完就删（同一个文件不会被处理两次）
          await fs.remove(filePath);
          
          if (data.type === 'stop') {
            // 取消信号：只置标志，绝不 await 在回合里
            info('Received IPC stop signal, cancelling current turn.');
            requestCancel();
          } else if (data.type === 'message' && data.text) {
            info(`Received IPC message: ${data.text}`);
            // ★ipc/input 里那份 id 也带下来★（主程序写文件时就带上了 ✓）
            pendingMessages.push({ text: data.text, msgType: data.msgType, id: data.id });
            // 不 await：立刻回到轮询，保证回合进行中也能读到 stop
            drainPendingMessages().catch(err => error('IPC message drain failed:', err));
          }
        } catch (err) {
          error(`Failed to process IPC file ${file}:`, err);
        }
      }
    } catch (err) {
      error('IPC poll error:', err);
    }
    
    // 等待下次轮询
    await new Promise(resolve => setTimeout(resolve, IPC_POLL_MS));
  }
}

// ============================================================
// 启动
// ============================================================

// 启动 IPC 轮询
setImmediate(() => {
  pollIpcInput().catch(err => {
    error('IPC poll failed:', err);
  });
});