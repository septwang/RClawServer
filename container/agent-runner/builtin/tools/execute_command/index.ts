/**
 * ============================================================
 * execute_command 工具 - 执行 Shell 命令
 * ============================================================
 * 
 * 职责：
 *   在 Agent 容器内执行 Shell 命令，并返回执行结果。
 * 
 * 使用场景：
 *   - 执行 Skill 中的脚本（如加密解密、数据处理）
 *   - 安装依赖（如 npm install）
 *   - 文件操作（如 chmod、mv、cp）
 *   - 调用系统命令（如 curl、wget）
 * 
 * 安全限制：
 *   - 命令在容器内执行，与宿主机隔离
 *   - 默认工作目录为 /workspace/group（Agent 工作区）
 *   - 可配置超时时间，防止命令卡死
 *   - 内置危险命令黑名单，防止误操作
 * ============================================================
 */

import { exec } from 'child_process';
import { promisify } from 'util';
import { info, error } from '../../utils/logger.js';
import { DANGEROUS_PATTERNS } from '../../utils/constants.js';

const execAsync = promisify(exec);

/**
 * execute_command 工具的输入参数
 */
interface ExecuteCommandParams {
  /** 要执行的命令（必填） */
  command: string;
  /** 工作目录（可选，默认 /workspace/group） */
  cwd?: string;
  /** 超时时间（毫秒，可选，默认 30000） */
  timeout?: number;
}

/**
 * execute_command 工具的执行函数
 * 
 * @param args - 包含 command、cwd、timeout 的参数对象
 * @returns 执行结果，包含 stdout、stderr、exitCode
 */
export async function execute(args: ExecuteCommandParams): Promise<{
  success: boolean;
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  error?: string;
}> {
  const { 
    command, 
    cwd = '/workspace/group', 
    timeout = 30000 
  } = args;
  
  // ============================================================
  // 1. 参数校验
  // ============================================================
  if (!command || typeof command !== 'string' || command.trim() === '') {
    return { 
      success: false, 
      error: 'command is required and must be a non-empty string' 
    };
  }
  
  // ============================================================
  // 2. 安全检查
  // ============================================================
  const lowerCommand = command.toLowerCase();

  // ============================================================
  // 安全判断：**按命令名精准匹配**，不做整条命令的子串匹配
  // ============================================================
  //   为什么：
  //     原来对每条 pattern 都做 `command.includes(p)` ⇒ 'su' 会误伤
  //     `grep -n 'summary'`、`head /tmp/result.json`；'apt' 会误伤 `adapt`
  //     ⇒ agent 正常解析 JSON 都被拦。
  //   怎么分：
  //     DANGEROUS_PATTERNS 里**带空格的**是「命令写法」（rm -rf /）→ 子串匹配
  //     **单个词**的是「命令名」（su / sudo / apt / curl…）→ 只比对子命令的第一个词
  //   这样：`su root` 拦、`grep 'summary'` 放行；constants 一个字不用改。
  const segments = command.split(/\s*(?:&&|\|\||;|\|)\s*/);
  const cmdNames = new Set<string>();
  for (const seg of segments) {
    const tokens = seg.trim().split(/\s+/).filter(Boolean);
    let i = 0;
    // 跳过 `FOO=1 cmd` 这种环境变量前缀
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++;
    const raw = tokens[i] || '';
    // 去掉 /usr/bin/ 这类路径，只留可执行名
    cmdNames.add(raw.split(/[\\/]/).pop()!.toLowerCase());
  }

  for (const pattern of DANGEROUS_PATTERNS) {
    const p = String(pattern).toLowerCase();
    const hit = p.includes(' ')
      ? lowerCommand.includes(p)     // 带空格 = 命令写法，按整条匹配
      : cmdNames.has(p);             // 单个词 = 命令名，按首词匹配
    if (hit) {
      error(`[execute_command] Dangerous command intercepted: ${command}`);
      return {
        success: false,
        error: `Command blocked for security reasons: dangerous ${p.includes(' ') ? `pattern "${pattern}"` : `command "${pattern}"`}`
      };
    }
  }

  // ============================================================
  // 3. 执行命令
  // ============================================================
  info(`[execute_command] Execute command: ${command} (cwd: ${cwd}, timeout: ${timeout}ms)`);
  
  try {
    const { stdout, stderr } = await execAsync(command, {
      cwd,
      timeout,
      env: {
        ...process.env,
        // 确保 Agent 的环境变量可用
        JID: process.env.JID,
        GROUP_FOLDER: process.env.GROUP_FOLDER,
      },
      shell: '/bin/bash',  // 使用 bash 确保脚本兼容性
    });
    
    // ============================================================
    // 4. 返回结果
    // ============================================================
    info(`[execute_command] Command executed successfully, stdout length: ${stdout.length}`);
    
    return {
      success: true,
      stdout: stdout.trim(),
      stderr: stderr.trim(),
      exitCode: 0,
    };
    
  } catch (err: any) {
    // ============================================================
    // 5. 错误处理
    // ============================================================
    const errorMsg = err.message || String(err);
    const exitCode = err.code || 1;
    
    error(`[execute_command] Command execution failed (exit ${exitCode}): ${errorMsg}`);
    
    return {
      success: false,
      stdout: err.stdout?.trim() || '',
      stderr: err.stderr?.trim() || errorMsg,
      exitCode,
      error: errorMsg,
    };
  }
}

/**
 * 工具的元数据（用于动态加载和文档生成）
 */
export const metadata = {
  name: 'execute_command',
  description: 'Execute Shell command in Agent container and return execution result',
  parameters: [
    { 
      name: 'command', 
      type: 'string', 
      required: true, 
      description: 'The Shell command to execute' 
    },
    { 
      name: 'cwd', 
      type: 'string', 
      required: false, 
      description: 'Working directory, default: /workspace/group' 
    },
    { 
      name: 'timeout', 
      type: 'number', 
      required: false, 
      description: 'Timeout (milliseconds), default: 30000 (30 seconds)' 
    }
  ],
  returns: {
    success: 'boolean - Whether the execution was successful',
    stdout: 'string - Standard output',
    stderr: 'string - Standard error output',
    exitCode: 'number - Exit code (0 means success)',
    error: 'string - Error message (only exists when failed)'
  },
  tags: ['system', 'shell', 'command', 'execution']
};