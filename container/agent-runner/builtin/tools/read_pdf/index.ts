/**
 * ============================================================
 * read_pdf 工具 - 解析 PDF 并自动脱敏（v3 - 正则先行 + 模型兜底）
 * ============================================================
 * 
 * 职责：
 *   安全地读取 Agent 工作区 media 目录下的 PDF 文件，
 *   通过 OpenDataLoader 规则引擎提取结构化文字内容，
 *   两级脱敏后返回干净文字给 Agent。
 * 
 * 脱敏策略（v3 改动）：
 *   第一级：正则兜底（先执行）
 *     - 格式规整的敏感信息（手机号、邮箱、身份证、IP、公司名后缀）先用正则替换
 *     - 这些信息正则可以精准匹配，不需要模型来识别
 *     - 正则先跑一轮，把确定性高的敏感信息清掉，减轻模型负担
 * 
 *   第二级：语义脱敏（后执行）
 *     - 正则跑完后，文本里的公司名、手机号等已经被替换为占位符
 *     - 模型只需要专注处理剩余的模糊语义（人名、无后缀的公司名等）
 *     - 模型负担更轻，准确率更高
 * 
 * 为什么从 pdfjs+OCR 换成 OpenDataLoader：
 *   数字 PDF 的文字本就以文本形式存在，OCR 是绕路。
 *   规则引擎直接从 PDF 内部结构提取，准确率 0.9+，毫秒级出结果。
 *   表格、标题、列表等结构完整保留，不会被 OCR 破坏。
 *   模型从"每页 OCR + 脱敏"变成"全篇一次脱敏"，GPU 负担大幅降低。
 * 
 * 安全机制：
 *   - 限制在 /workspace/group/media 目录内
 *   - 路径规范化，防止路径遍历攻击
 *   - 只允许 .pdf 格式
 *   - 临时文件写入 /tmp，用完即删，容器重启自动清空
 *   - 原始 PDF 和提取过程中的中间文件不出容器
 *   - 两级脱敏：正则（规则兜底）+ 小模型（语义理解）
 * 
 * 使用场景：
 *   - 用户丢一份合同进来："帮我看看有没有问题"
 *   - 分析报告、论文等长篇文档
 *   - 提取 PDF 中的结构化内容供 LLM 分析
 * 
 * 依赖：
 *   - @opendataloader/pdf：PDF 规则引擎（底层需要 Java 11+）
 *   - fs-extra：文件操作
 *   - vision：本地小模型（Qwen3.5）做语义脱敏
 * 
 * ============================================================
 * 改动记录
 * ============================================================
 * v3 (2026-05-25):
 *   - 脱敏顺序调整：正则先执行，模型后执行（正则先行 + 模型兜底）
 *   - 正则新增公司名匹配：有限公司、有限责任公司、集团等后缀
 *   - 语义脱敏 prompt 优化：增加中英文示例、WHEN IN DOUBT REDACT IT 策略
 *   - extractPdfText 优化：outputDir 用临时目录（避免中文路径问题）
 * 
 * v2 (2026-05):
 *   - 用 OpenDataLoader 规则引擎替换 pdfjs + vision OCR
 *   - 模型从"每页 OCR + 脱敏"简化为"全篇一次脱敏"
 *   - 新增 extractPdfText() 封装临时文件读写
 *   - convert() 输出到临时目录，读文件内容返回
 *   - 去掉 pages 参数
 *   - 去掉 @napi-rs/canvas 和 pdfjs-dist 依赖
 * ============================================================
 */

import fs from 'fs-extra';
import path from 'path';
import os from 'os';
import { convert } from '@opendataloader/pdf';
import { vision } from '../../utils/modelService.js';
import { VISION_SYSTEM_INSTRUCTION, VISION_PROMPT, REDACTION_PROMPT, REDACTION_SYSTEM_INSTRUCTION, regexRedact } from '../../utils/constants.js';
import { resolveScopedMediaBase } from '../../utils/projectPath.js';
import { info, error } from '../../utils/logger.js';

// ============================================================
// 类型定义
// ============================================================

/**
 * read_pdf 工具的输入参数
 */
interface ReadPdfParams {
    /** PDF 文件名（相对于 /workspace/group/media 目录） */
    filename: string;
    /** 可选：Project id；传了从 /workspace/project/<id> 读 */
    project_id?: string;
    /** 是否进行深度语义脱敏（仅当 mask=true 时生效） */
    semantic_deep?: boolean;
    /** 是否脱敏（两级：正则 + 语义）。默认 false 不脱敏，原文返回给 Agent（否则订单号等会被掩掉） */
    mask?: boolean;
}

/**
 * read_pdf 工具的执行结果
 */
interface ReadPdfResult {
    /** 脱敏后的结构化文本内容（Markdown 格式） */
    text: string;
    /** 提取的文本长度（字符数） */
    textLength: number;
}


// ============================================================
// PDF 文本提取（OpenDataLoader 规则引擎 + 图片处理）
// ============================================================

/**
 * 使用 OpenDataLoader 规则引擎提取 PDF 的结构化文本，
 * 并将所有图片标签替换为文字描述。
 * 
 * 完整流程（5 步）：
 * 
 *   第 1 步：创建临时目录，确定输出路径
 *   第 2 步：调用 OpenDataLoader 规则引擎提取结构化 Markdown
 *   第 3 步：读取生成的 Markdown 文件
 *   第 4 步：查找所有图片标签，逐张调 vision 替换为文字描述
 *   第 5 步：返回处理后的 Markdown 文本，清理临时目录
 * 
 * 【关键】outputDir 用绝对路径传入临时目录，避免中文路径问题。
 * 
 * @param filePath - PDF 文件的绝对路径
 * @returns Markdown 格式的结构化文本，图片已被替换为文字描述
 */
async function extractPdfText(filePath: string): Promise<string> {
    // ============================================================
    // 第 1 步：确定路径
    // ============================================================
    const baseName = path.basename(filePath, '.pdf').trim();   // 不含扩展名，如 入境许可证
    const tempDir = os.tmpdir();                         // 获取临时目录
    const outputDir = `${baseName}_output`;              // 输出目录名
    const outputPath = path.join(tempDir, outputDir);    // 输出目录绝对路径
    
    try {
        // ============================================================
        // 第 2 步：调用 OpenDataLoader 规则引擎
        // ============================================================
        await convert(filePath, {
            outputDir: outputPath,
            format: 'markdown',
            quiet: true
        });
        
        // ============================================================
        // 第 3 步：读取生成的 Markdown 文件
        // ============================================================
        const mdPath = path.join(outputPath, `${baseName}.md`);
        let text = fs.readFileSync(mdPath, 'utf-8');
        
        // ============================================================
        // 第 4 步：查找所有图片标签并替换为文字描述
        // ============================================================
        const imageRegex = /!\[([^\]]*)\]\((?:<([^>]+)>|([^)]+))\)/g;
        const matches = [...text.matchAll(imageRegex)];
        
        if (matches.length > 0) {   
            for (const match of matches) {
                const fullMatch = match[0];        // 完整标签：![image 3](<test_images/xxx.png>)
                const imageAlt = match[1];         // alt 文本：image 3
                const imageRelPath = match[2] || match[3];   // 图片相对路径
                const imageAbsPath = path.join(outputPath, imageRelPath);
                
                try {
                    if (!fs.existsSync(imageAbsPath)) continue;
                    
                    // 读图片 → 转 base64
                    const imageBuffer = fs.readFileSync(imageAbsPath);
                    const imageBase64 = imageBuffer.toString('base64');
                    
                    // 调本地视觉模型提取/描述图片内容
                    const result = await vision({
                        prompt: VISION_PROMPT,
                        systemInstruction: VISION_SYSTEM_INSTRUCTION,
                        images: [imageBase64]
                    });
                    
                    if (result && result.trim()) {
                        // 保留 alt 文本和尖括号，只把路径换成文字描述
                        text = text.replace(fullMatch, `![${imageAlt}](<${result.trim()}>)`);
                    }
                } catch (err) {
                    error(`[read_pdf] image processing failed: ${imageAlt}, ${err}`);
                }
            }
        }
        
        // ============================================================
        // 第 5 步：返回结果
        // ============================================================
        info(`[read_pdf] OpenDataLoader extraction success, text length: ${text.length} characters`);
        return text;
    } finally {
        // 清理输出目录
        fs.removeSync(outputPath);
    }
}



// ============================================================
// 第二级脱敏：语义脱敏（后执行）
// ============================================================

/**
 * 调用本地小模型进行语义脱敏（第二级，后执行）
 * 
 * 正则已经清掉了格式规整的敏感信息（公司名后缀、手机号等）。
 * 模型只需要专注处理剩余的模糊语义：
 *   - 人名（张三、李四、John Smith 等，没有固定格式）
 *   - 无后缀的公司名简称（"腾讯"而不是"腾讯科技有限公司"）
 *   - 地址（格式多样，正则难以穷举）
 * 
 * 使用示例引导 + WHEN IN DOUBT REDACT IT 策略，
 * 告诉模型"拿不准就脱敏"，宁可多脱不要漏。
 * 
 * @param regexCleanedText - 已经过正则清洗的文本
 * @returns 语义脱敏后的文本。如果模型调用失败，返回正则清洗后的文本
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
        
        // 如果返回内容和原文几乎一样（>90%），脱敏可能未生效
        if (result && result.trim().length >= regexCleanedText.trim().length * 0.9) {
            error(`[read_pdf] redaction may not have taken effect, output length close to original: ${result.length} vs ${regexCleanedText.length}`);
        }
        
        return result || regexCleanedText;
    } catch (err) {
        // 模型调用失败，返回正则清洗后的文本（至少格式规整的敏感信息已被正则清除）
        error(`[read_pdf] Semantic redaction failed: ${err}`);
        return regexCleanedText;
    }
}

// ============================================================
// 主执行函数
// ============================================================

/**
 * read_pdf 工具的执行函数（v3 - 正则先行 + 模型兜底）
 * 
 * 完整流程（6 步）：
 *   1. 参数校验 + 路径安全检查
 *   2. 文件存在性和格式检查
 *   3. OpenDataLoader 规则引擎提取结构化文本（含图片文字替换）
 *   4. 第一级脱敏：正则兜底（先执行，清掉格式规整的敏感信息）
 *   5. 第二级脱敏：语义脱敏（后执行，处理剩余模糊语义）
 *   6. 返回脱敏后的干净文本
 * 
 * @param params - 包含 filename 的参数对象
 * @returns 脱敏后的结构化文本和元数据，失败时返回错误信息
 */
export async function execute(params: ReadPdfParams): Promise<ReadPdfResult | { error: string }> {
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
    if (ext !== '.pdf') {
        return { error: `Unsupported file format: ${ext}, only .pdf files are supported` };
    }
    
    // ============================================================
    // 3. OpenDataLoader 规则引擎提取结构化文本
    // ============================================================
    let rawText: string;
    
    try {
        info(`[read_pdf] Starting OpenDataLoader extraction: ${filename}`);
        rawText = await extractPdfText(filePath);
        info(`[read_pdf] OpenDataLoader extraction completed, text length: ${rawText.length} characters`);
    } catch (err) {
        error(`[read_pdf] OpenDataLoader extraction failed: ${err}`);
        return { error: `PDF parsing failed: ${err instanceof Error ? err.message : String(err)}` };
    }
    
    if (!rawText || rawText.trim().length === 0) {
        return { error: 'PDF content is empty or could not be extracted' };
    }
    
    // ============================================================
    // 4+5. 两级脱敏（正则 + 语义），默认关闭：mask=false 不脱敏，原文返回给 Agent
    // ============================================================
    let finalText = rawText;
    if (mask) {
        // 4. 第一级脱敏：正则兜底（先执行）
        const regexCleanedText = regexRedact(rawText);
        info(`[read_pdf] Regex redaction completed, text length: ${regexCleanedText.length} characters`);

        // 5. 第二级脱敏：语义脱敏（后执行）
        try {
            if (semantic_deep) {
                info(`[read_pdf] Starting semantic redaction, text length: ${regexCleanedText.length} characters`);
                finalText = await semanticRedact(regexCleanedText);
                info(`[read_pdf] Semantic redaction completed, redacted text length: ${finalText.length} characters`);
            } else {
                finalText = regexCleanedText;
            }
        } catch (err) {
            error(`[read_pdf] Semantic redaction failed, using regex-cleaned text as fallback: ${err}`);
            finalText = regexCleanedText;
        }
    }
    info(`[read_pdf] Processing completed: ${filename}, final text length: ${finalText.length}`);
    // ============================================================
    // 6. 返回结果
    // ============================================================
    return {
        text: finalText,
        textLength: finalText.length
    };
}

// ============================================================
// 工具元数据
// ============================================================

export const metadata = {
    name: 'read_pdf',
    description: 'Extract and redact text from a PDF file in the workspace. Uses a high-accuracy rule engine (not OCR) to extract structured text, preserving headings, tables, and lists. Sensitive information like names, phones, and IDs are automatically replaced with placeholders via two-stage redaction (regex + AI). The original PDF never leaves the container.',
    parameters: [
        {
            name: 'filename',
            type: 'string',
            required: true,
            description: 'PDF file name (relative to /workspace/group/media directory). Only PDF file name will be fine'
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
            description: 'Whether to redact (two-level: regex + semantic). Default false = do NOT redact, return original text to Agent (otherwise order numbers etc. get masked and unreadable)'
        },
        {
            name: 'project_id',
            type: 'string',
            required: false,
            description: 'Optional Project id. When provided, filename is relative to /workspace/project/<project_id>/ instead of /workspace/group/media.'
        }
    ],
    returns: {
        text: 'string - Redacted structured text content in Markdown format',
        textLength: 'number - Length of the extracted text in characters'
    },
    tags: ['pdf', 'parse', 'redact', 'document', 'privacy', 'read']
};
