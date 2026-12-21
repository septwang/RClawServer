/**
 * ============================================================
 * todo_write 工具 - 维护当前 Agent 的任务清单
 * ============================================================
 *
 * 职责：
 *   让 Agent 把多步任务拆成一份 todo 清单，并在执行过程中更新状态。
 *   ★每次调用传【完整清单】★ —— 整表替换，不是局部修改
 *   （与 DSH 的 todo_write 同一语义）；清空清单传 todos: []。
 *
 * 数据文件（唯一真相）：
 *   /workspace/group/.todo.json   （host 侧：groups/<jid>/.todo.json）
 *   {
 *     "todos": [{ "content": "...", "status": "pending|in_progress|completed" }],
 *     "updatedAt": 1730000000000
 *   }
 *   · 原子写入：先写 .todo.json.tmp，再 rename
 *   · agent 级：一个 agent 永远一份（不放 sessions/，不随会话文件轮转）
 *
 * 变更通知（单向、不阻塞）：
 *   writeIpcFile(IPC_MESSAGES_DIR, { type:'todo', id, to,
 *     items:[{ content: "<JSON>" }], timestamp, groupFolder })
 *   → host 的 ipc 轮询转发 → WS 推给前端 → SDK 更新任务面板
 *   （不写聊天历史；host 的 buildAgentState 也会读这份 .todo.json）
 *
 * 注意：
 *   · 推送失败只记日志、不影响工具成功 —— 文件已经写成功了
 *   · 不返回整张清单，只返回三态计数（模型手上本来就有这张表）
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { TODO_FILE, IPC_MESSAGES_DIR } from '../../utils/constants.js';
import { writeIpcFile } from '../../utils/ipctool.js';
import { config } from '../../utils/config.js';
import { info, error } from '../../utils/logger.js';

/** 任务状态：未开始 / 进行中 / 已完成 */
type TodoStatus = 'pending' | 'in_progress' | 'completed';

/** 一条任务 */
interface TodoItem {
  content: string;
  status: TodoStatus;
}

/** todo_write 工具输入参数 */
interface TodoWriteParams {
  todos: TodoItem[];
}

/** 状态文件的完整数据结构 */
interface TodoFileData {
  todos: TodoItem[];
  updatedAt: number;
}

/** 全部合法状态（校验用） */
const TODO_STATUSES: TodoStatus[] = ['pending', 'in_progress', 'completed'];

/**
 * 校验并规范化输入的 todo 列表
 *
 * 规则（与 DSH 的 todo_write 一致）：
 *   1. todos 必须是数组（允许空数组 = 清空清单）
 *   2. 每一项只能有 content / status 两个字段
 *   3. content 必须是非空字符串，整表内不允许重复
 *   4. status 必须是 pending / in_progress / completed 之一
 *   5. 允许多个 in_progress（与 DSH standard 的 allowParallelInProgress: true 一致）
 *
 * @param todos - 模型传入的原始数组（类型不可信，必须逐项校验）
 * @returns { ok: true, todos } 或 { ok: false, error }
 */
function validateTodos(todos: unknown):
    | { ok: true; todos: TodoItem[] }
    | { ok: false; error: string } {
    if (!Array.isArray(todos)) {
        return { ok: false, error: 'todos is required and must be an array' };
    }

    const normalized: TodoItem[] = [];
    const seen = new Set<string>();

    for (let i = 0; i < todos.length; i++) {
        const raw = todos[i];

        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
            return { ok: false, error: `todos[${i}] must be an object with content and status` };
        }

        const item = raw as Record<string, unknown>;
        const extra = Object.keys(item).filter(key => key !== 'content' && key !== 'status');
        if (extra.length > 0) {
            return { ok: false, error: `todos[${i}] has unexpected field(s): ${extra.join(', ')}` };
        }

        if (typeof item.content !== 'string' || item.content.trim() === '') {
            return { ok: false, error: `todos[${i}].content must be a non-empty string` };
        }
        const content = item.content.trim();
        if (seen.has(content)) {
            return { ok: false, error: `todos[${i}].content duplicates "${content}"` };
        }
        seen.add(content);

        if (typeof item.status !== 'string' || !TODO_STATUSES.includes(item.status as TodoStatus)) {
            return {
                ok: false,
                error: `todos[${i}].status must be one of: pending, in_progress, completed`,
            };
        }
        const status = item.status as TodoStatus;
        normalized.push({ content, status });
    }

    return { ok: true, todos: normalized };
}

/**
 * 原子写 .todo.json
 *
 * 同目录 .todo.json.tmp → rename；rename 在同一文件系统内是原子的，
 * host / 前端永远读不到写了一半的 JSON。
 *
 * @param data - 完整快照
 * @throws 写失败时抛错（由 execute 统一转成 { error }）
 */
function writeTodoFile(data: TodoFileData): void {
    fs.mkdirSync(path.dirname(TODO_FILE), { recursive: true });
    const tmpFile = `${TODO_FILE}.tmp`;
    try {
        fs.writeFileSync(tmpFile, JSON.stringify(data, null, 2), 'utf-8');
        fs.renameSync(tmpFile, TODO_FILE);
    } catch (err) {
        // 失败时清掉临时文件，不要留下半截 .tmp
        try { fs.unlinkSync(tmpFile); } catch { /* 清理失败忽略 */ }
        throw err;
    }
}

/**
 * 通知 host：todo 变了
 *
 * 复用 messages/ 通用 IPC 通道（和 send_progress 同一条通道）：
 *   { type:'todo', id, to, items:[{content: "<JSON>"}], timestamp, groupFolder }
 * host 的 ipc 轮询会读它并转发成 WS 帧；items[0].content 里是
 * { todos, updatedAt } 的 JSON 串。
 *
 * ★推送失败只记日志★：.todo.json 已经写成功，host 的 state_query 还能读到。
 *
 * @param data - 刚写完的完整快照
 */
function notifyTodoChanged(data: TodoFileData): void {
    if (!config.jid) {
        error('[todo_write] JID not configured, todo push skipped');
        return;
    }
    try {
        writeIpcFile(IPC_MESSAGES_DIR, {
            type: 'todo',
            id: crypto.randomUUID(),
            to: config.jid,
            items: [{ content: JSON.stringify(data) }],
            timestamp: Date.now(),
            groupFolder: config.groupFolder,
        });
    } catch (err) {
        error('[todo_write] Failed to push todo change:', err);
    }
}

/**
 * todo_write 工具执行函数
 *
 * @param args - { todos: [{ content, status }] }，必须是完整清单
 * @returns 成功：三态计数 + Updated 文案；失败：{ error }
 */
export async function execute(args: TodoWriteParams) {
    const result = validateTodos(args?.todos);
    if (!result.ok) {
        return { error: result.error };
    }

    let todos = result.todos;
    const allCompleted = todos.length > 0 && todos.every(item => item.status === 'completed');
    if (allCompleted) {
        // ★用户 2026-12-21：所有项都 completed = 任务完成 → 自动清空，不靠模型记得传 []★
        todos = [];
    }

    const data: TodoFileData = { todos, updatedAt: Date.now() };

    try {
        writeTodoFile(data);
    } catch (err) {
        error('[todo_write] Failed to write .todo.json:', err);
        return {
            error: `failed to write .todo.json: ${err instanceof Error ? err.message : String(err)}`,
        };
    }

    notifyTodoChanged(data);

    const pending = data.todos.filter(item => item.status === 'pending').length;
    const inProgress = data.todos.filter(item => item.status === 'in_progress').length;
    const completed = data.todos.filter(item => item.status === 'completed').length;

    info(`[todo_write] ${pending} pending, ${inProgress} in progress, ${completed} completed`);

    return {
        success: true,
        message: allCompleted
            ? 'All todos completed — the todo list has been cleared.'
            : `Updated todo list: ${pending} pending, ${inProgress} in progress, ${completed} completed.`,
        pending,
        inProgress,
        completed,
    };
}

/**
 * 工具的元数据（用于 LLM Function Calling）
 */
export const metadata = {
    name: 'todo_write',
    description:
        'Record and update a task list to plan multi-step work and show progress; skip it for trivial ' +
        'single-step tasks. Add one todo per concrete step before you start. ' +
        'While work remains, keep the todos being worked on `in_progress`, several only when work runs in parallel. ' +
        'Mark each todo `completed` as soon as it is done. When every item is completed, the list is cleared automatically. ' +
        'Pass [] only when the user explicitly cancels or abandons the task.',
    parameters: [
        {
            name: 'todos',
            type: 'array',
            required: true,
            description:
                'The COMPLETE task list, replacing any previous list. ' +
                "Array of items: [{ content: string, status: 'pending' | 'in_progress' | 'completed' }]. " +
                'content is a short imperative line; status is pending (not started), in_progress (now), or completed (done). ' +
                'content must be unique and non-empty. ' +
                'Pass [] ONLY when the user explicitly cancels/abandons the task — completing every item clears the list automatically.',
        },
    ],
    returns: {
        success: 'boolean - true when the list was saved',
        message: 'string - Updated todo list counts',
        pending: 'number - number of pending items',
        inProgress: 'number - number of in_progress items',
        completed: 'number - number of completed items',
        error: 'string - validation or write error (on failure)',
    },
    tags: ['todo', 'plan', 'task', 'progress', 'state'],
};
