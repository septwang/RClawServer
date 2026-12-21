/**
 * ============================================================
 * parse_office 工具 - 解析 Office 文件并自动脱敏（v4 - 支持图片提取）
 * ============================================================
 * 
 * 功能：
 *   1. 支持 .docx、.xlsx、.pptx 三种格式
 *   2. 提取文件中的文本内容
 *   3. 提取文档内嵌图片，逐张调视觉模型生成文字描述（与 read_pdf 同逻辑）
 *   4. 两级脱敏：正则（规则兜底）+ 小模型（语义理解）
 *   5. 返回脱敏后的纯文本供 Agent 使用
 * 
 * 脱敏策略（v3 改动）：
 *   第一级：正则兜底（先执行）
 *     - 公司名后缀、手机号、邮箱、身份证、IP 等固定格式先用正则替换
 *   第二级：语义脱敏（后执行）
 *     - 正则清掉确定性高的敏感信息后，模型专注处理人名等模糊语义
 * 
 * 图片处理（v4 新增）：
 *   - Word/PPT：officeparser 的 extractAttachments 提取附件，
 *     递归渲染 content 树，图片节点（type === 'image'）在文档原始位置
 *     按 attachmentName 关联附件 → 调 vision 看图 → 原位输出 [图片: 描述]
 *   - Excel：exceljs 的 workbook.model.media 提取嵌入图片，
 *     buffer 转 base64 → 调 vision 看图 → 描述追加到文本末尾
 *     （exceljs 的 media 是全局数组，锚点定位到单元格过复杂，故追加）
 *   - 图片描述与文本一起走正则 + 语义脱敏
 *   - 未使用 officeparser 内置 OCR（tesseract）：识别烂且需语言包，
 *     统一走 vision 通道（模型看图 = OCR + 理解，且未来可接联网/本地分流）
 * 
 * 使用场景：
 *   - 用户上传 Word 文档，Agent 需要理解内容但不能看到敏感信息
 *   - 分析 Excel 表格数据，但需要保护用户隐私
 *   - 读取 PPT 内容后做总结或问答
 * 
 * 安全机制：
 *   - 文件路径校验，防止路径遍历攻击
 *   - 只允许访问 /workspace/group/media 目录
 *   - 仅支持 .docx、.xlsx、.pptx 三种格式
 *   - 两级脱敏：正则（规则兜底）+ 小模型（语义理解）
 *   - 脱敏后的内容才返回给 Agent，原始数据不出容器
 * 
 * 依赖：
 *   - officeparser: 解析 Word 和 PPT（v6+ 支持 extractAttachments 提取图片）
 *   - exceljs: 解析 Excel（比 xlsx 更安全，维护活跃；嵌入图片在 workbook.model.media）
 *   - vision: 视觉模型（本地 Qwen3.5 或外部多模态 API）
 * 
 * ============================================================
 * 踩坑记录
 * ============================================================
 * 
 * 【坑1】officeparser 需要传文件路径，不能传 Buffer
 *   原因：底层调用的 libreoffice 或 catdoc 需要文件路径
 *   解决：先用 fs-extra 确保文件存在，再传路径
 * 
 * 【坑2】xlsx 库有安全漏洞且不再维护
 *   解决：改用 exceljs 替代 xlsx
 * 
 * 【坑3】PPTX 的文本顺序可能不是预期顺序
 *   原因：PPTX 按幻灯片位置排列，不是按阅读顺序
 *   解决：按幻灯片顺序提取，每张幻灯片的内容用分隔符隔开
 * 
 * 【坑4】officeparser 的 toText() 会跳过图片节点
 *   原因：toText() 递归只输出 text 字段，image 节点的 text 为空被忽略
 *   解决：v4 不再用 toText()，自写 renderContentTree 递归渲染 content 树，
 *         图片节点在原始位置调 vision 看图后原位输出描述（与 read_pdf 一致）
 * 
 * 【坑5】officeparser 内置 OCR（tesseract）不可用
 *   原因：tesseract 识别复杂版面（表格/多栏）效果差，中文需语言包
 *   解决：不开启 ocr: true，图片统一走 vision 通道（模型看图 = OCR + 理解）
 * 
 * ============================================================
 * 改动记录
 * ============================================================
 * v3 (2026-05-25):
 *   - 脱敏顺序调整：正则先执行，模型后执行
 *   - 正则新增公司名匹配
 *   - 语义脱敏 prompt 优化：增加中英文示例、WHEN IN DOUBT REDACT IT 策略
 * 
 * v4 (2026-08-21):
 *   - 新增图片提取：Word/PPT 开 extractAttachments，Excel 用 workbook.model.media
 *   - 新增 renderContentTree/renderContentNode：递归渲染 content 树，
 *     图片节点在原始位置调 vision 看图，原位输出 [图片: 描述]（与 read_pdf 同逻辑）
 *   - Excel 嵌入图片 buffer 转 base64 走 vision，描述追加末尾
 *   - 图片描述与文本一起走正则 + 语义脱敏
 *   - 不启用 officeparser 内置 OCR（tesseract），统一走 vision 通道
 * ============================================================
 */

import fs from 'fs-extra';
import path from 'path';
import { parseOffice } from 'officeparser';
import ExcelJS from 'exceljs';
import { vision } from '../../utils/modelService.js';
import { VISION_PROMPT, VISION_SYSTEM_INSTRUCTION, REDACTION_PROMPT, REDACTION_SYSTEM_INSTRUCTION, regexRedact } from '../../utils/constants.js';
import { resolveScopedMediaBase } from '../../utils/projectPath.js';
import { info, error } from '../../utils/logger.js';

// ============================================================
// 类型定义
// ============================================================

/**
 * officeparser 返回类型声明
 */
interface OfficeParseResult {
    toText: () => string;
    text?: string;
    content?: Array<any>;
    metadata?: Record<string, any>;
    /** officeparser 提取的附件（图片/图表，extractAttachments: true 时返回） */
    attachments?: Array<{
        type: 'image' | 'chart';
        mimeType: string;
        data: string;  // base64
    }>;
}

/**
 * parse_office 工具的输入参数
 */
interface ParseOfficeParams {
    /** Office 文件名（必须在 /workspace/group/media 目录下） */
    filename: string;
    /** 可选：Project id；传了从 /workspace/project/<id> 读 */
    project_id?: string;
    /** 是否进行深度语义脱敏（仅当 mask=true 时生效） */
    semantic_deep?: boolean;
    /** 是否脱敏（两级：正则 + 语义）。默认 false 不脱敏，原文返回给 Agent（否则订单号等会被掩掉） */
    mask?: boolean;
}

/**
 * parse_office 工具的执行结果
 */
interface ParseOfficeResult {
    /** 脱敏后的文本内容 */
    text: string;
    /** 文件类型：docx / xlsx / pptx */
    type: string;
    /** 元数据：页码数、文本长度等 */
    metadata: {
        type: string;
        pageCount: number;
        textLength: number;
    };
}

// ============================================================
// Excel 文本提取（使用 exceljs）
// ============================================================

/**
 * 从 Excel 文件中提取所有文本内容
 * 
 * 遍历所有工作表的所有单元格，提取非空值，用空格连接。
 * 使用 exceljs 替代 xlsx，更安全且维护活跃。
 * 
 * @param filePath - Excel 文件路径
 * @returns 提取的文本内容
 */
 async function extractExcelText(filePath: string): Promise<string> {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(filePath);
    
    const allTextParts: string[] = [];
    
    workbook.eachSheet((sheet) => {
        allTextParts.push(`[工作表: ${sheet.name}]`);
        
        sheet.eachRow((row) => {
            const rowValues: string[] = [];
            row.eachCell((cell) => {
                const value = cell.value;
                if (value !== null && value !== undefined) {
                    if (typeof value === 'string') {
                        if (value.trim()) rowValues.push(value.trim());
                    } else if (typeof value === 'number') {
                        rowValues.push(String(value));
                    } else if (value && typeof value === 'object') {
                        if ('text' in value && value.text) {
                            rowValues.push(String(value.text));
                        } else if ('result' in value && value.result) {
                            rowValues.push(String(value.result));
                        }
                    }
                }
            });
            if (rowValues.length > 0) {
                allTextParts.push(rowValues.join(' '));
            }
        });
    });

    // ============================================================
    // 嵌入图片处理（与 Word/PPT 对齐，同 read_pdf 逻辑）
    // exceljs 的嵌入图片在 workbook.model.media，无需额外依赖
    // ============================================================
    const media = (workbook.model as any)?.media || [];
    if (media.length > 0) {
        const parts: string[] = [];
        for (const img of media) {
            if (!img?.buffer) continue;
            try {
                info(`[parse_office] Describing Excel embedded image (${img.extension || 'unknown'})...`);
                const desc = await vision({
                    images: [img.buffer.toString('base64')],
                    prompt: VISION_PROMPT,
                    systemInstruction: VISION_SYSTEM_INSTRUCTION
                });
                if (desc && desc.trim()) {
                    parts.push(`[图片: ${desc.trim()}]`);
                }
            } catch (err) {
                error(`[parse_office] Excel image description failed: ${err}`);
            }
        }
        if (parts.length > 0) {
            allTextParts.push(parts.join('\n'));
        }
    }
    
    return allTextParts.join('\n');
}


// ============================================================
// 第二级脱敏：语义脱敏（后执行）
// ============================================================

/**
 * 调用本地小模型进行语义脱敏（第二级，后执行）
 * 
 * 正则已经清掉了格式规整的敏感信息。模型只需专注处理人名等模糊语义。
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
    } catch (err) {
        error(`[parse_office] Semantic redaction failed: ${err}`);
        return regexCleanedText;
    }
}

// ============================================================
// 支持的 Office 格式
// ============================================================

/** 支持的文件扩展名列表 */
const SUPPORTED_EXTS = ['.docx', '.xlsx', '.pptx'];

// ============================================================
// 内容树渲染（精准版，与 read_pdf 图片原位处理一致）
// ============================================================

/**
 * 递归渲染 officeparser 的 content 树，图片节点在原始位置看图描述
 * 
 * 与 read_pdf 的图片处理逻辑一致：
 *   - 遇到 type === 'image' 节点 → 按 metadata.attachmentName 找附件
 *     → base64 喂 vision 看图 → 原位输出 [图片: 描述]
 *   - 其他节点按 officeparser toText 相同规则渲染（children 递归 / break 换行）
 * 
 * @param node - content 树节点
 * @param attachments - officeparser 提取的附件数组（按 name 匹配）
 * @returns 渲染后的文本（图片已替换为文字描述）
 */
async function renderContentNode(
    node: any,
    attachments: Array<{ type: string; name?: string; data?: string; mimeType?: string }>
): Promise<string> {
    // 有子节点：递归渲染
    if (node.children && node.children.length > 0) {
        const parts: string[] = [];
        for (const child of node.children) {
            const t = await renderContentNode(child, attachments);
            if (t !== '') parts.push(t);
        }
        return parts.join(node.children[0]?.children ? '\n' : '');
    }

    // 换行节点
    if (node.type === 'break') return '\n';

    // 图片节点：在原始位置看图描述（与 read_pdf 同逻辑）
    if (node.type === 'image') {
        const attachmentName = node.metadata?.attachmentName;
        const att = attachments.find(a => a.name === attachmentName && a.type === 'image');
        if (att && att.data) {
            try {
                info(`[parse_office] Describing image at position (${attachmentName})...`);
                const desc = await vision({
                    images: [att.data],
                    prompt: VISION_PROMPT,
                    systemInstruction: VISION_SYSTEM_INSTRUCTION
                });
                if (desc && desc.trim()) {
                    return `[图片: ${desc.trim()}]`;
                }
            } catch (err) {
                error(`[parse_office] Image description failed (${attachmentName}): ${err}`);
            }
        }
        return '';
    }

    return node.text || '';
}

/**
 * 渲染整个 content 树，图片在原始位置被替换为文字描述
 * 
 * @param content - officeparser 的 content 数组（顶层节点）
 * @param attachments - 附件数组（按 name 关联图片节点）
 * @returns 渲染后的完整文本
 */
async function renderContentTree(
    content: any[],
    attachments: Array<{ type: string; name?: string; data?: string; mimeType?: string }>
): Promise<string> {
    const parts: string[] = [];
    for (const node of content || []) {
        const t = await renderContentNode(node, attachments);
        if (t !== '') parts.push(t);
    }
    return parts.join('\n');
}

// ============================================================
// 主执行函数
// ============================================================

/**
 * parse_office 工具的执行函数（v3 - 正则先行 + 模型兜底）
 * 
 * 完整流程：
 *   1. 参数校验 + 路径安全检查
 *   2. 文件存在性和格式检查
 *   3. 根据文件类型提取文本内容
 *   4. 第一级脱敏：正则兜底（先执行）
 *   5. 第二级脱敏：语义脱敏（后执行）
 *   6. 返回脱敏后的文本和元数据
 * 
 * @param params - 包含 filename 的参数对象
 * @returns 脱敏后的文本内容和元数据，失败时返回错误信息
 */
export async function execute(params: ParseOfficeParams): Promise<ParseOfficeResult | { error: string }> {
    const { filename, semantic_deep = false, mask = false } = params;
    const scope = resolveScopedMediaBase(params.project_id);
    if (!scope.ok) return { error: scope.error };
    
    // ============================================================
    // 1. 参数校验
    // ============================================================
    if (!filename || filename.trim() === '') {
        return { error: 'filename is required and cannot be empty' };
    }
    
    // 安全检查：防止路径遍历攻击
    if (filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
        return { error: 'Invalid filename: path traversal not allowed' };
    }
    
    // ============================================================
    // 2. 文件存在性和格式检查
    // ============================================================
    const filePath = path.join(scope.baseDir, filename.trim());
    
    if (!await fs.pathExists(filePath)) {
        return { error: `File not found: ${filename}` };
    }
    
    const ext = path.extname(filePath).toLowerCase();
    if (!SUPPORTED_EXTS.includes(ext)) {
        return { error: `Unsupported file type: ${ext}. Supported: .docx, .xlsx, .pptx` };
    }
    
    // ============================================================
    // 3. 根据文件类型提取文本内容
    // ============================================================
    let rawText: string = '';
    let pageCount: number = 0;
    
    try {
        info(`[parse_office] Start parsing file: ${filename} (${ext})`);
        
        if (ext === '.xlsx') {
            rawText = await extractExcelText(filePath);
            pageCount = 1;
            info(`[parse_office] Excel extraction successful, length: ${rawText.length} characters`);
        } else {
            // extractAttachments: 提取文档中的图片/图表（与 read_pdf 图片处理同思路）
            const result = await parseOffice(filePath, { extractAttachments: true }) as unknown as OfficeParseResult;
            // 精准渲染：递归 content 树，图片节点在原始位置看图描述（与 read_pdf 一致）
            rawText = await renderContentTree(result.content || [], result.attachments || []);
            pageCount = result.content?.length || 0;
            info(`[parse_office] Text extraction successful, length: ${rawText.length} characters, page count: ${pageCount}`);
        }
    } catch (err) {
        error(`[parse_office] File parsing failed: ${err}`);
        return { error: `Failed to parse file: ${err instanceof Error ? err.message : String(err)}` };
    }
    
    if (rawText.trim().length === 0) {
        return { error: 'No text content extracted from the file' };
    }
    
    // ============================================================
    // 4+5. 两级脱敏（正则 + 语义），默认关闭：mask=false 不脱敏，原文返回给 Agent
    // ============================================================
    let finalText = rawText;

    if (mask) {
        // 4. 第一级脱敏：正则兜底（先执行）
        const regexCleanedText = regexRedact(rawText);
        info(`[parse_office] Regex redaction completed, text length: ${regexCleanedText.length} characters`);

        // 5. 第二级脱敏：语义脱敏（后执行）
        try {
            if (semantic_deep) {
                info(`[parse_office] Starting semantic redaction, text length: ${regexCleanedText.length} characters`);
                finalText = await semanticRedact(regexCleanedText);
                info(`[parse_office] Semantic redaction completed, redacted text length: ${finalText.length} characters`);
            } else {
                finalText = regexCleanedText;
            }
        } catch (err) {
            error(`[parse_office] Semantic redaction failed, using regex-cleaned text as fallback: ${err}`);
            finalText = regexCleanedText;
        }
    }
    info(`[parse_office] Processing completed: ${filename}, final text length: ${finalText.length}`);
    
    // ============================================================
    // 6. 返回结果
    // ============================================================
    const fileType = ext.slice(1);
    
    info(`[parse_office] Parsing completed: ${filename}, type: ${fileType}, text length: ${finalText.length}`);
    
    return {
        text: finalText,
        type: fileType,
        metadata: {
            type: fileType,
            pageCount: pageCount,
            textLength: finalText.length
        }
    };
}

// ============================================================
// 工具元数据
// ============================================================

export const metadata = {
    name: 'parse_office',
    description: 'Parse and redact Office files (Word, Excel, PowerPoint). Returns redacted text content only. Sensitive information is replaced with placeholders via two-stage redaction (regex + AI). Use this when you need to read the content of .docx, .xlsx, or .pptx files.',
    parameters: [
        {
            name: 'filename',
            type: 'string',
            required: true,
            description: 'Office file name (must be in /workspace/group/media directory). Only Office file name will be fine'
        },
        {
            name: 'semantic_deep',
            type: 'boolean',
            required: false,
            description: 'Whether to perform deep semantic redaction'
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
            description: 'Optional Project id. When provided, filename is relative to /workspace/project/<project_id>/ instead of /workspace/group/media.',
        }
    ],
    returns: {
        text: 'string - Redacted text content',
        type: 'string - File type: docx, xlsx, or pptx',
        metadata: 'object - Contains type, pageCount, textLength'
    },
    tags: ['office', 'parse', 'redact', 'document', 'privacy', 'read']
};
