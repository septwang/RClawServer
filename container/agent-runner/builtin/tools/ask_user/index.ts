/**
 * ============================================================
 * ask_user 工具 - 向用户提问并阻塞等待作答
 * ============================================================
 *
 * 职责：
 *   把一组选择题交给用户（手机端渲染成题目卡片），阻塞等待用户作答，
 *   把用户最终的答案作为工具返回值交回模型。
 *
 * 工作流程：
 *   1. LLM 通过 Function Calling 调用本工具，传入 questions 数组（1..10 题）
 *   2. 工具生成 callId，调用 askUserService.sendAskRequest()：
 *      写 /workspace/ipc/ask_user/requests/<requestId>.json（与 browser 服务同构）
 *   3. 主程序 IPC 监视器轮询到请求 → 建库记录 → 推送 type:'ask' 给手机
 *   4. 手机端作答（选选项 / 自由文本 / 跳过），改动实时上报，整批一次性提交
 *   5. 主程序把最终答案原子写成 /workspace/ipc/ask_user/responses/<requestId>.json
 *      并删掉请求文件
 *   6. sendAskRequest 轮询到响应（读到即删）→ 本工具返回 { answers } 给模型
 *
 * 退出条件（三者取先到）：
 *   a. 拿到响应文件：
 *        status = submitted | timeout → { answers: [...] }
 *        status = cancelled          → { cancelled: true }
 *   b. 本地检测到取消 → { cancelled: true }
 *   c. 本地兜底到点（30 分钟 + 2 分钟余量，见 ASK_USER_TIMEOUT_GRACE_MS）→ { cancelled: true }
 *      正常情况后端定时器（写死 30 分钟）会先结算并写响应文件，这里是逃生舱
 *
 * 注意：
 *   - 用户可见的超时写死 30 分钟（后端定时器），不暴露 timeout 参数给模型
 *   - 本工具不发送用户消息，也不写会话文件（问答不落在会话历史里）
 *   - 通信协议完全复用既有服务约定（见 builtin/utils/askUserService.ts），
 *     不再自己写 messages/ + 轮询循环
 *
 * ============================================================
 * IPC 请求格式（写往 /workspace/ipc/ask_user/requests/<requestId>.json）
 * ============================================================
 * {
 *   id:          'ask_user_<ts>_<rand>',
 *   type:        'ask_user',
 *   session_id:  config.jid,
 *   chatJid:     config.jid,
 *   groupFolder: config.groupFolder,
 *   questions:   [{ id, header, question, options:[{label,description}], multi_select }],
 *   ts:          Date.now()
 * }
 *
 * ============================================================
 * IPC 响应格式（读自 /workspace/ipc/ask_user/responses/<requestId>.json）
 * ============================================================
 * {
 *   id:      'ask_user_<ts>_<rand>',
 *   status:  'submitted' | 'timeout' | 'cancelled',
 *   answers: [{ id, selected:[...], custom?: '...', skipped?: true }]
 * }
 *
 * ============================================================
 */

import {
    sendAskRequest,
    AskUserWaitError,
    MAX_ASK_QUESTIONS,
} from '../../utils/askUserService.js';

/** 单题答案（与主程序契约一致；类型定义在 askUserService 里） */
export type { AskUserAnswer } from '../../utils/askUserService.js';
import type {
    AskUserAnswer,
    AskUserServiceOptions,
} from '../../utils/askUserService.js';

// ============================================================
// 参数 / 数据结构
// ============================================================

/** 单个选项 */
export interface AskUserOption {
    /** 选项文字（必填） */
    label: string;
    /** 选项补充说明（选填） */
    description?: string;
}

/** 单道题目 */
export interface AskUserQuestion {
    /** 题目 ID（必填，同批内唯一） */
    id: string;
    /** 题目分组标题（选填） */
    header?: string;
    /** 题干（必填） */
    question: string;
    /** 选项列表（选填） */
    options?: AskUserOption[];
    /** 是否多选（选填，默认单选） */
    multi_select?: boolean;
}

/** 工具入参 */
export interface AskUserParams {
    /** 题目数组（必填，1..10 题） */
    questions: AskUserQuestion[];
}

/**
 * 内部可注入项（仅供单测 / 联调：隔离 IPC 目录 / 压缩等待时间 / 模拟本地取消）
 */
export type AskUserOptions = AskUserServiceOptions;

// ============================================================
// 参数校验 / 归一化
// ============================================================

/**
 * 归一化题目数组（只保留契约字段），校验失败返回错误文案
 *
 * @param questions - 原始入参
 * @returns { questions } 或 { error }
 */
function normalizeQuestions(questions: unknown): { questions?: AskUserQuestion[]; error?: string } {
    if (!Array.isArray(questions) || questions.length === 0) {
        return { error: 'questions is required and must be a non-empty array' };
    }
    if (questions.length > MAX_ASK_QUESTIONS) {
        return { error: `Too many questions: ${questions.length}. At most ${MAX_ASK_QUESTIONS} questions are allowed per call.` };
    }

    const seen = new Set<string>();
    const normalized: AskUserQuestion[] = [];

    for (let i = 0; i < questions.length; i++) {
        const raw: any = questions[i] || {};
        const id = typeof raw.id === 'string' ? raw.id.trim() : '';
        const question = typeof raw.question === 'string' ? raw.question.trim() : '';

        if (!id) return { error: `questions[${i}].id is required and must be a non-empty string` };
        if (seen.has(id)) return { error: `Duplicate question id: "${id}". Each question id must be unique.` };
        if (!question) return { error: `questions[${i}].question is required and must be a non-empty string` };
        seen.add(id);

        const item: AskUserQuestion = { id, question };

        if (typeof raw.header === 'string' && raw.header.trim()) item.header = raw.header.trim();

        if (Array.isArray(raw.options) && raw.options.length > 0) {
            const options: AskUserOption[] = [];
            for (const opt of raw.options) {
                const label = typeof opt?.label === 'string' ? opt.label.trim() : '';
                if (!label) continue;
                const option: AskUserOption = { label };
                if (typeof opt?.description === 'string' && opt.description.trim()) {
                    option.description = opt.description.trim();
                }
                options.push(option);
            }
            if (options.length > 0) item.options = options;
        }

        if (typeof raw.multi_select === 'boolean') item.multi_select = raw.multi_select;

        normalized.push(item);
    }

    return { questions: normalized };
}

// ============================================================
// 工具执行
// ============================================================

/**
 * ask_user 工具执行函数
 *
 * @param args - { questions }
 * @param options - 内部可注入项（仅单测 / 联调使用）
 * @returns { answers } | { cancelled: true } | { error }
 */
export async function execute(args: AskUserParams, options: AskUserOptions = {}) {
    // 1. 参数校验
    const checked = normalizeQuestions(args?.questions);
    if (checked.error || !checked.questions) {
        return { error: checked.error || 'invalid questions' };
    }
    const questions = checked.questions;

    // 2. 走 ask_user 服务协议：写 requests/ → 阻塞等 responses/（最长 30 分钟）
    try {
        const result = await sendAskRequest(questions, options);
        if (result.status === 'submitted' || result.status === 'timeout') {
            const answers: AskUserAnswer[] = result.answers;
            return { answers };
        }
        return { cancelled: true };
    } catch (err) {
        // 本地取消 / 本地兜底超时 → 语义与旧实现一致：{ cancelled: true }
        if (err instanceof AskUserWaitError) {
            return { cancelled: true };
        }
        return { error: err instanceof Error ? err.message : String(err) };
    }
}

/**
 * 工具的元数据（用于 LLM Function Calling）
 */
export const metadata = {
    name: 'ask_user',
    description:
        'Ask the user one or more multiple-choice questions and wait for their answers. ' +
        'Use this when you are CONFUSED about how to proceed, when the user must DECIDE, or when you need the user to choose between options (e.g. pick a restaurant, pick a plan, confirm a preference) ' +
        'and you cannot proceed without the answer. The call BLOCKS until the user answers, cancels, or the 30-minute timeout is reached. ' +
        'A settled batch (submitted or timed out) returns { answers: [...] }; a cancelled batch returns { cancelled: true }. ' +
        'Each answer item is exactly one of: { id, selected: ["label", ...] } for picked options (single or multi select), ' +
        '{ id, selected: [], custom: "free text" } for a typed answer, or { id, selected: [], skipped: true } when the user explicitly tapped Skip ' +
        '(selected and custom are mutually exclusive; skipped: true means the user does not want to answer that question). ' +
        'Questions still unanswered when the 30-minute timeout fires come back as { id, selected: [] } (no skipped flag).',
    parameters: [
        {
            name: 'questions',
            type: 'array',
            required: true,
            description:
                'Array of 1 to 10 questions. Each item: ' +
                '{ id (required, unique string), question (required, the question text), ' +
                'header (optional short title), options (optional array of { label (required), description (optional) }), ' +
                'multi_select (optional boolean, default false = single choice) }. ' +
                'Mark a recommended option by appending " (Recommended)" to its label. ' +
                'Example: { questions: [{ id: "q1", question: "今晚吃什么？", ' +
                'options: [{ label: "兰州拉面 (Recommended)", description: "快、稳" }, { label: "火锅" }], ' +
                'multi_select: false }] }',
        }
    ],
    returns: {
        answers: 'Array<{ id: string, selected: string[], custom?: string, skipped?: true }> — settled answers (submitted or timed out). selected (picked option labels) and custom (free text) are mutually exclusive; skipped: true means the user explicitly tapped Skip; a question left unanswered at the 30-minute timeout has selected: [] and no skipped flag',
        cancelled: 'boolean — true when the batch was cancelled (user tapped ✕) or the turn was cancelled',
    },
    tags: ['ask', 'question', 'user', 'interaction', 'choice', 'input', 'questionnaire'],
};
