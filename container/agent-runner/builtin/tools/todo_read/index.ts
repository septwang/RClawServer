/**
 * ============================================================
 * todo_read 工具 - 读取当前 Agent 的 todo 清单
 * ============================================================
 *
 * 职责：
 *   把 .todo.json 里最新的 todo 清单原样读给模型。
 *   ★用户问「现在还有哪些 todo 没做」「进度到哪了」时调用★
 *
 * 为什么单独要一个读工具：
 *   · 我们的上下文固定只装 user / assistant 的正文（loadConversationHistory）
 *     → 下一轮的模型看不到上一轮 todo_write 传过的参数
 *   · 所以用这个只读工具按需把当前清单读回来（DSH 靠完整 transcript，不需要）
 *
 * 数据文件（与 todo_write 共用，唯一真相）：
 *   /workspace/group/.todo.json
 *   { "todos": [{ "content": "...", "status": "pending|in_progress|completed" }],
 *     "updatedAt": 179... }
 *
 * 行为：
 *   · 无参数
 *   · 文件不存在 → 空清单 + 全 0 计数（不是错误）
 *   · 只读：不写文件、不发 IPC、不推送、不改任何状态
 * ============================================================
 */

import fs from 'fs';
import { TODO_FILE } from '../../utils/constants.js';
import { error } from '../../utils/logger.js';

/** 任务状态：未开始 / 进行中 / 已完成 */
type TodoStatus = 'pending' | 'in_progress' | 'completed';

/** 一条任务 */
interface TodoItem {
  content: string;
  status: TodoStatus;
}

/** .todo.json 的结构（updatedAt 在旧文件里可能没有，所以可选） */
interface TodoFileData {
  todos?: TodoItem[];
  updatedAt?: number;
}

/** 三态计数 */
interface TodoCounts {
  pending: number;
  inProgress: number;
  completed: number;
}

/**
 * 统计三态数量
 *
 * @param todos - todo 列表
 * @returns { pending, inProgress, completed }
 */
function countTodos(todos: TodoItem[]): TodoCounts {
  let pending = 0;
  let inProgress = 0;
  let completed = 0;
  for (const item of todos) {
    if (item.status === 'pending') pending++;
    else if (item.status === 'in_progress') inProgress++;
    else if (item.status === 'completed') completed++;
  }
  return { pending, inProgress, completed };
}

/**
 * todo_read 工具执行函数
 *
 * 无参数。文件不存在时返回空清单（不是错误）。
 *
 * @returns { todos, counts, updatedAt? }；读取/解析失败 → { error }
 */
export async function execute(_args: Record<string, never> = {}) {
  if (!fs.existsSync(TODO_FILE)) {
    return {
      todos: [],
      counts: { pending: 0, inProgress: 0, completed: 0 },
    };
  }

  let raw: string;
  try {
    raw = fs.readFileSync(TODO_FILE, 'utf-8');
  } catch (err) {
    error('[todo_read] Failed to read .todo.json:', err);
    return {
      error: `failed to read .todo.json: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  try {
    const data = JSON.parse(raw) as TodoFileData;
    const stored = Array.isArray(data.todos) ? data.todos : [];
    // ★旧文件兜底：全部 completed 视作空清单（新写入已经会直接清空）★
    const todos = stored.length > 0 && stored.every(item => item && item.status === 'completed') ? [] : stored;
    return {
      todos,
      counts: countTodos(todos),
      ...(typeof data.updatedAt === 'number' ? { updatedAt: data.updatedAt } : {}),
    };
  } catch (err) {
    error('[todo_read] Failed to parse .todo.json:', err);
    return {
      error: `failed to parse .todo.json: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * 工具的元数据（用于 LLM Function Calling）
 */
export const metadata = {
    name: 'todo_read',
    description:
        'Read the current task list (todo list) for this agent. ' +
        'Call this first for every new message to check for an active plan; also use when the user asks what tasks remain, what has been done, or the current plan/progress.',
    parameters: [],
    returns: {
        todos: 'array - the current complete todo list: [{ content, status }] (empty when none)',
        counts: 'object - { pending, inProgress, completed }',
        updatedAt: 'number - timestamp of the last todo_write (absent when none)',
        error: 'string - read/parse error (on failure)',
    },
    tags: ['todo', 'plan', 'task', 'progress', 'state', 'read'],
};
