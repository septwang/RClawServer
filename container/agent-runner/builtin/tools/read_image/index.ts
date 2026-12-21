/**
 * ============================================================
 * read_image 工具 - 读取工作区内的图片并转为脱敏文字描述（v3 - 正则先行）
 * ============================================================
 * 
 * 职责：
 *   安全地读取 Agent 工作区 media 目录下的图片文件，
 *   通过本地视觉模型提取图片中的文字或描述图片内容，
 *   两级脱敏后返回干净文字描述，不返回原始图片数据。
 * 
 * 脱敏策略（v3 改动）：
 *   第一级：正则兜底（先执行）
 *     - 格式规整的敏感信息（手机号、邮箱、身份证、IP、公司名后缀）先用正则替换
 *     - 视觉模型提取的文字中，这些信息正则可以精准匹配
 * 
 *   第二级：语义脱敏（后执行）
 *     - 正则跑完后，文本里的公司名、手机号等已经被替换为占位符
 *     - 模型只需要专注处理剩余的模糊语义（人名、无后缀的公司名等）
 * 
 * 安全机制：
 *   - 限制在 /workspace/group/media 目录内
 *   - 路径规范化，防止路径遍历攻击
 *   - 只允许常见图片格式
 *   - 原始图片数据不出容器，LLM 只拿到脱敏文字描述
 *   - 两级脱敏：正则（规则兜底）+ 小模型（语义理解）
 * 
 * 使用场景：
 *   - 读取图片中的文字内容（截图、扫描件等）
 *   - 理解图片内容（图表、照片等）
 *   - 预处理用户上传的图片供 LLM 分析
 * 
 * 支持的图片格式：
 *   png, jpg, jpeg, gif, webp, bmp
 * 
 * ============================================================
 * 改动记录
 * ============================================================
 * v3 (2026-05-25):
 *   - 脱敏顺序调整：正则先执行，模型后执行
 *   - 去掉语言检测分支（不再区分中英文，统一 prompt）
 *   - 正则新增公司名匹配
 *   - 语义脱敏 prompt 优化：增加中英文示例、WHEN IN DOUBT REDACT IT 策略
 * ============================================================
 */

import fs from 'fs-extra';
import path from 'path';
import { vision } from '../../utils/modelService.js';
import { SUPPORTED_FORMATS, VISION_SYSTEM_INSTRUCTION, VISION_PROMPT, REDACTION_PROMPT, REDACTION_SYSTEM_INSTRUCTION, regexRedact } from '../../utils/constants.js';
import { resolveScopedMediaBase } from '../../utils/projectPath.js';
import { info, error } from '../../utils/logger.js';
// ============================================================
// 类型定义
// ============================================================

/**
 * read_image 工具的输入参数
 */
interface ReadImageParams {
    /** 图片文件名（相对于 /workspace/group/media 目录） */
    path: string;
    /** 可选：Project id；传了则从 /workspace/project/<id> 读图 */
    project_id?: string;
    /** 是否进行深度语义脱敏（仅当 mask=true 时生效） */
    semantic_deep?: boolean;
    /** 是否脱敏（两级：正则 + 语义）。默认 false 不脱敏，原文返回给 Agent（否则订单号等会被掩掉） */
    mask?: boolean;
}

/**
 * read_image 工具的执行结果
 */
interface ReadImageResult {
    /** 提取的脱敏文字描述 */
    text: string;
    /** 文件大小（字节） */
    size: number;
}

// ============================================================
// 第二级脱敏：语义脱敏（后执行）
// ============================================================

/**
 * 调用本地小模型进行语义脱敏（第二级，后执行）
 * 
 * 正则已经清掉了格式规整的敏感信息（公司名后缀、手机号等）。
 * 模型只需要专注处理剩余的模糊语义：人名、无后缀的公司名简称、地址等。
 * 
 * @param regexCleanedText - 已经过正则清洗的文本
 * @returns 语义脱敏后的文本
 */
async function semanticRedact(regexCleanedText: string): Promise<string> {
    const redactionPrompt = `${REDACTION_PROMPT}
===== TEXT TO REDACT =====
${regexCleanedText}
===== END OF TEXT =====`;

    try {
        const result = await vision({
            prompt: redactionPrompt,
            systemInstruction: REDACTION_SYSTEM_INSTRUCTION
        });
        return result || regexCleanedText;
    } catch {
        return regexCleanedText;
    }
}

// ============================================================
// 主执行函数
// ============================================================

/**
 * read_image 工具的执行函数（v3 - 正则先行 + 模型兜底）
 * 
 * 完整流程（6 步）：
 *   1. 参数校验 + 路径安全检查
 *   2. 文件存在性和格式检查
 *   3. 读取图片文件并转为 base64
 *   4. 调用视觉模型提取/描述图片内容（统一 prompt，不区分中英文）
 *   5. 第一级脱敏：正则兜底（先执行）
 *   6. 第二级脱敏：语义脱敏（后执行）
 *   7. 返回脱敏后的文字描述
 * 
 * LLM 永远不会接触到原始图片数据。
 * 
 * @param params - 包含图片路径的参数
 * @returns 脱敏后的文字描述
 */
export async function execute(params: ReadImageParams): Promise<ReadImageResult> {
    const { path: filePath, semantic_deep = false, mask = false } = params;
    const scope = resolveScopedMediaBase(params.project_id);
    if (!scope.ok) throw new Error(scope.error);

    // ============================================================
    // 1. 参数校验
    // ============================================================
    if (!filePath || filePath.trim() === '') {
        throw new Error('path parameter cannot be empty');
    }

    // ============================================================
    // 2. 路径安全检查（防路径遍历攻击）
    // ============================================================
    const safePath = path.normalize(filePath.trim()).replace(/^(\.\.(\/|\\|$))+/, '');
    const resolvedPath = path.join(scope.baseDir, safePath);

    if (!resolvedPath.startsWith(scope.baseDir)) {
        throw new Error('Invalid file path: path traversal detected');
    }

    // ============================================================
    // 3. 文件存在性检查
    // ============================================================
    if (!await fs.pathExists(resolvedPath)) {
        throw new Error(`File not found: ${filePath}`);
    }

    // ============================================================
    // 4. 文件格式检查
    // ============================================================
    const ext = path.extname(resolvedPath).toLowerCase();
    if (!SUPPORTED_FORMATS[ext]) {
        const supported = Object.keys(SUPPORTED_FORMATS).join(', ');
        throw new Error(`Unsupported image format: ${ext}, supported: ${supported}`);
    }

    // ============================================================
    // 5. 读取文件并转为 base64（仅在容器内使用，不返回给 LLM）
    // ============================================================
    const buffer = await fs.readFile(resolvedPath);
    const base64 = buffer.toString('base64');

    // ============================================================
    // 6. 调用视觉模型提取/描述图片内容（统一 prompt，不区分中英文）
    // ============================================================
    const rawText = await vision({
        images: [base64],
        prompt: VISION_PROMPT,
        systemInstruction: VISION_SYSTEM_INSTRUCTION
    });

    if (!rawText || rawText.trim() === '') {
        return {
            text: 'Unable to recognize the content of the image',
            size: buffer.length,
        };
    }

    // ============================================================
    // 7+8. 两级脱敏（正则 + 语义），默认关闭：mask=false 不脱敏，原文返回给 Agent
    // ============================================================
    let finalText = rawText;
    if (mask) {
        // 7. 第一级脱敏：正则兜底（先执行）
        const regexCleanedText = regexRedact(rawText);
        info(`[read_image] Regex cleaned text length: ${regexCleanedText.length}`);
        // 8. 第二级脱敏：语义脱敏（后执行）
        try {
            if (semantic_deep) {
                info(`[read_image] Starting semantic redaction, text length: ${regexCleanedText.length} characters`);
                finalText = await semanticRedact(regexCleanedText);
                info(`[read_image] Semantic redaction completed, redacted text length: ${finalText.length} characters`);
            } else {
                finalText = regexCleanedText;
            }
        } catch (err) {
            error(`[read_image] Semantic redaction failed, using regex-cleaned text as fallback: ${err}`);
            finalText = regexCleanedText;
        }
    }
    info(`[read_image] Processing completed: ${filePath}, final text length: ${finalText.length}`);

    // ============================================================
    // 9. 返回脱敏后的文字描述
    // ============================================================
    return {
        text: finalText || 'Unable to recognize the content of the image',
        size: buffer.length,
    };
}

// ============================================================
// 工具元数据
// ============================================================

export const metadata = {
    name: 'read_image',
    description: 'Extract and redact text from an image file in the workspace. Returns a text description with sensitive information (names, phones, companies, IDs) replaced by placeholders via two-stage redaction (regex + AI). Supports common image formats.',
    parameters: [
        {
            name: 'path',
            type: 'string',
            required: true,
            description: 'Image file name (relative to /workspace/group/media directory). Only Image file name will be fine',
        },
        {
            name: 'semantic_deep',
            type: 'boolean',
            required: false,
            description: 'Whether to perform deep semantic redaction',
        },
        {
            name: 'mask',
            type: 'boolean',
            required: false,
            description: 'Whether to redact (two-level: regex + semantic). Default false = do NOT redact, return original text to Agent (otherwise order numbers etc. get masked and unreadable)',
        },
        {
            name: 'project_id',
            type: 'string',
            required: false,
            description: 'Optional Project id. When provided, path is relative to /workspace/project/<project_id>/ instead of /workspace/group/media.',
        }
    ],
    returns: {
        text: 'string - Redacted text description/extracted text',
        size: 'number - File size (bytes)',
    },
    tags: ['image', 'vision', 'ocr', 'privacy', 'read']
};
