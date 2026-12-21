/**
 * ============================================================
 * index_documents 工具 - 文档向量化索引（v3 - 全格式支持）
 * ============================================================
 * 
 * 职责：
 *   将文档分块并向量化，存入文档库供后续语义检索。
 *   支持 PDF、Word、Excel、PowerPoint、纯文本等常见文档格式。
 *   PDF 使用 OpenDataLoader 规则引擎提取结构化文字。
 *   Office 文档复用 parse_office 的文字提取逻辑（不含脱敏）。
 *   分块策略：按段落切分（优先保持语义完整性），
 *   短段落合并、长段落二次拆分，块大小根据文档长度动态调整。
 * 
 * 支持的文件类型：
 *   - PDF (.pdf)：OpenDataLoader 规则引擎提取文字（输出到临时文件再读取）
 *   - Word (.docx)：officeparser 提取文字
 *   - Excel (.xlsx)：exceljs 提取文字
 *   - PowerPoint (.pptx)：officeparser 提取文字
 *   - 文本文件 (.txt, .md, .json, .csv 等)：直接读取
 * 
 * 为什么从 pdfjs+OCR 换成 OpenDataLoader：
 *   和 read_pdf 工具一样的理由：
 *   1. 数字 PDF 的文字本就以文本形式存在，OCR 是绕路
 *   2. 规则引擎直接从 PDF 内部结构提取，准确率 0.9+，毫秒级
 *   3. 不再需要区分"文本型"和"扫描型"，一套逻辑全搞定
 *   4. 删掉 pdfjs-dist 和 @napi-rs/canvas 的动态加载逻辑，代码更简洁
 *   5. 不再需要 force_ocr 参数
 * 
 * 为什么索引不做脱敏：
 *   索引的目的是语义检索，用户搜索"张三的合同"时应该能匹配到。
 *   脱敏会破坏语义——"[姓名]的合同"无法匹配用户的搜索意图。
 *   脱敏只在 read_pdf / parse_office 等面向 LLM 的读取工具中执行。
 * 
 * 分块策略（段落感知）：
 *   1. 先按空行（\n\n）把文档拆成段落
 *   2. 短段落（小于 chunk_size 的）合并，直到接近但不超过 chunk_size
 *   3. 超长段落（大于 chunk_size 的）按自然断点（句号、换行）二次拆分
 *   4. 块之间保留 overlap 字符重叠，确保语义连续性
 *   5. chunk_size 和 overlap 根据文档总长度动态计算
 * 
 *   这样做的好处：
 *   - 每个 chunk 是一个或多个完整段落，语义单元完整
 *   - 不会出现"上一段的结尾 + 下一段的开头"这种硬切
 *   - 短文档的每个段落都是独立 chunk，检索精度高
 *   - 长文档的块大小可控，不会出现块数爆炸
 * 
 * ============================================================
 * 改动记录
 * ============================================================
 * v3 (2026-05-24):
 *   - 新增 Office 文档支持：.docx、.xlsx、.pptx
 *   - 复用 parse_office 的文字提取逻辑（officeparser + exceljs）
 *   - 索引不做脱敏，保留原始语义用于检索
 * 
 * v2 (2026-05-23):
 *   - 用 OpenDataLoader 规则引擎替换 pdfjs + vision OCR
 *   - 删除 extractPdfTextSmart() / renderPdfToImages() 等 OCR 相关函数
 *   - 删除 SCAN_TEXT_THRESHOLD / RENDER_DPI / VISION_SYSTEM_INSTRUCTION 等 OCR 配置
 *   - 删除 force_ocr 参数：不再需要
 *   - convert() 输出到临时目录，读文件内容返回，用完即删
 *   - 新增 calcChunkParams()：根据文档长度动态调整分块大小
 *   - 新增 chunkByParagraphs()：按段落切分，替换原来的 chunkContent()
 *   - 保留向量化、去重检查逻辑不变
 * ============================================================
 * 踩坑记录
 * ============================================================
 * 
 * 【坑1】pdfjs-dist 和 @napi-rs/canvas 静态导入导致 OOM（2026-05-08）
 *   → v2 已删除这两个依赖，不再有此问题。
 * 
 * 【坑2】chunkContent 对短文本的死循环导致 OOM（2026-05-08）
 *   → v2 已替换为 chunkByParagraphs()，按段落切分天然不存在此问题。
 * 
 * 【坑3】重复索引同一文件
 *   → 已修复，向量化前检查文件名是否已存在。
 * 
 * 【坑4】向量可能为空
 *   → 已修复，embed 之后检查 vector 是否有效数组。
 * 
 * 【坑5】convert() 不指定 outputDir 时返回空字符串（2026-05-23）
 *   → 已修复，显式指定 outputDir 到临时目录，读文件内容返回。
 * 
 * ============================================================
 * 工作流程
 * ============================================================
 * 
 *   1. 参数校验（文件名、路径安全）
 *   2. 提取文档内容：
 *      - PDF → OpenDataLoader 输出到临时文件再读取
 *      - Office → officeparser / exceljs 提取文字
 *      - 文本 → 直接读取
 *   3. 智能计算分块参数（根据文档长度动态调整）
 *   4. 按段落切分 + 合并/拆分 → 得到语义完整的块
 *   5. 连接 LanceDB → 检查是否已索引
 *   6. 逐块向量化并存入 documents 表
 *   7. 返回索引结果
 * 
 * 安全机制：
 *   - 文件名防止路径遍历攻击
 *   - 临时文件写入 /tmp，用完即删
 *   - 所有异常统一捕获并返回错误
 * ============================================================
 */

import fs from 'fs-extra';
import path from 'path';
import os from 'os';
import * as lancedb from '@lancedb/lancedb';
import { convert } from '@opendataloader/pdf';
import { parseOffice } from 'officeparser';
import ExcelJS from 'exceljs';
import { embed } from '../../utils/modelService.js';
import { info, error } from '../../utils/logger.js';
import { LANCE_DB_PATH } from '../../utils/constants.js';
import { resolveScopedMediaBase } from '../../utils/projectPath.js';
import {
    ensureProjectIdColumn,
    projectScopeClause,
} from '../../utils/projectVectorScope.js';

/**
 * 使用 OpenDataLoader 规则引擎提取 PDF 的结构化文本（索引版本，不含图片处理）。
 * 
 * 与 read_pdf 版本的区别：
 *   - 不处理图片：索引的目的是语义检索，图片文字描述对搜索帮助不大
 *   - 不做脱敏：保留原始语义，确保用户搜索"张三"能匹配到原文
 * 
 * 完整流程（3 步）：
 * 
 *   第 1 步：确定路径
 *     - 提取 PDF 所在目录、文件名、不含扩展名的基名
 *     - 输出目录直接放在 PDF 同级目录下，命名为 {基名}_output
 *     - 例如：/workspace/group/media/WSL2.pdf → 输出到 /workspace/group/media/WSL2_output/
 * 
 *   第 2 步：调用 OpenDataLoader 规则引擎
 *     - 因为当前工作目录和 PDF 所在目录一致，可以直接用文件名调用
 *     - outputDir 传入相对路径 {基名}_output
 *     - 生成的 .md 文件在 {基名}_output/{基名}.md
 *     - 规则引擎直接从 PDF 内部结构提取文字，不是 OCR，准确率 0.9+
 *     - 输出 Markdown 格式，保留标题、表格、列表等结构
 * 
 *   第 3 步：读取生成的 Markdown 文件并返回，清理临时输出目录
 * 
 * 【关键】outputDir 必须是相对于 PDF 源文件目录的路径，不能是绝对路径。
 * 
 * @param filePath - PDF 文件的绝对路径
 * @returns Markdown 格式的结构化文本
 */
async function extractPdfText(filePath: string): Promise<string> {
    // ============================================================
    // 第 1 步：确定路径
    // ============================================================
    const pdfDir = path.dirname(filePath);           // PDF 所在目录
    const baseName = path.basename(filePath, '.pdf'); // 不含扩展名，如 WSL2
    const tempDir = os.tmpdir();                      //获取临时目录
    const outputDir = `${baseName}_output`;           // 输出目录名
    const outputPath = path.join(tempDir, outputDir); // 输出目录路径
    try {
        // ============================================================
        // 第 2 步：调用 OpenDataLoader 规则引擎
        // ============================================================
        await convert(filePath, {
            outputDir: outputPath,
            format: 'markdown',
            quiet: false
        });
        
        // ============================================================
        // 第 3 步：读取生成的 Markdown 文件并返回
        // ============================================================
        const mdPath = path.join(outputPath, `${baseName}.md`);
        const text = fs.readFileSync(mdPath, 'utf-8');
        
        info(`[index_documents] OpenDataLoader extraction succeeded, text length: ${text.length} chars`);
        return text;
    } finally {
        // 清理输出目录
        fs.removeSync(outputPath);
    }
}

// ============================================================
// Office 文字提取（复用 parse_office 的文字提取逻辑）
// ============================================================

/**
 * 从 Excel 文件中提取所有文本内容
 * 
 * 遍历所有工作表的所有单元格，提取非空值。
 * 使用 exceljs，安全且维护活跃。
 * 
 * 注意：索引时不做脱敏，保留原始文字以保证语义检索的准确性。
 * 脱敏只在 read_pdf / parse_office 等面向 LLM 的读取工具中执行。
 * 
 * @param filePath - Excel 文件路径
 * @returns 提取的文本内容
 */
async function extractExcelText(filePath: string): Promise<string> {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.readFile(filePath);
    
    const allTextParts: string[] = [];
    
    workbook.eachSheet((sheet) => {
        // 添加工作表名称作为分隔标记
        allTextParts.push(`[Sheet: ${sheet.name}]`);
        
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
                        // 处理富文本、公式等复杂类型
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
    
    return allTextParts.join('\n');
}

/**
 * 从 Office 文件中提取文字内容
 * 
 * 复用 parse_office 的文字提取逻辑（不含脱敏）。
 * Word 和 PPT 使用 officeparser，Excel 使用 exceljs。
 * 索引不做脱敏，保留原始语义用于检索。
 * 
 * @param filePath - Office 文件的绝对路径
 * @param ext - 文件扩展名（如 '.docx'）
 * @returns 提取的文字内容
 */
async function extractOfficeText(filePath: string, ext: string): Promise<string> {
    if (ext === '.xlsx') {
        return await extractExcelText(filePath);
    }
    
    // Word (.docx) 和 PPT (.pptx) 使用 officeparser
    const result = await parseOffice(filePath) as any;
    return result.toText();
}

// ============================================================
// 智能分块参数计算
// ============================================================

/**
 * 根据文档长度动态计算最优的分块参数
 * 
 * 设计思路：
 *   - 短文档用小块：保留更多语义细节，检索时更精准
 *   - 长文档用大块：控制总块数，避免块数爆炸影响检索速度和存储
 *   - overlap 固定为 chunk_size 的 10%，保证块之间有一定的语义重叠
 * 
 * 阈值设计依据：
 *   - 2000字 ≈ 一篇短文/备忘录/简短的合同条款
 *   - 10000字 ≈ 一篇长文/报告/论文
 *   - 50000字 ≈ 一本小册子/大型报告/完整的合同
 * 
 * @param contentLength - 文档总字符数
 * @returns { chunkSize, overlap } 最优的分块参数
 */
function calcChunkParams(contentLength: number): { chunkSize: number; overlap: number } {
    if (contentLength < 2000) {
        // 短文档：小块 300，重叠 30（10%）
        return { chunkSize: 300, overlap: 30 };
    } else if (contentLength < 10000) {
        // 中等文档：中块 500，重叠 50（10%）
        return { chunkSize: 500, overlap: 50 };
    } else if (contentLength < 50000) {
        // 长文档：大块 800，重叠 80（10%）
        return { chunkSize: 800, overlap: 80 };
    } else {
        // 超长文档：超大块 1200，重叠 100（约 8.3%）
        return { chunkSize: 1200, overlap: 100 };
    }
}

// ============================================================
// 文档分块（段落感知）
// ============================================================

/**
 * 将文档按段落切分成语义完整的块
 * 
 * 分三步：
 *   1. 按空行（\n\n）拆成段落，过滤掉空白段落
 *   2. 遍历段落，短段落合并到当前块，超长段落二次拆分
 *   3. 块之间保留 overlap 字符重叠（取下一块的开头拼到当前块末尾）
 * 
 * 为什么按段落切比按固定字符数切更好：
 *   - 段落是文档的自然语义单元，作者在写的时候就分了段
 *   - 不会出现"上一段的结尾 + 下一段的开头"这种硬切
 *   - 短文档的每个段落独立成块，检索精度更高
 *   - 长文档的块也保持段落完整性，不会把一句话劈成两半
 * 
 * @param content - 文档内容
 * @param chunkSize - 目标块大小（字符数）
 * @param overlap - 块之间重叠的字符数
 * @returns 文本块数组
 */
function chunkByParagraphs(content: string, chunkSize: number, overlap: number): string[] {
    // 1. 按空行拆成段落
    const rawParagraphs = content.split(/\n\s*\n/);
    const paragraphs = rawParagraphs
        .map(p => p.trim())
        .filter(p => p.length > 0);

    if (paragraphs.length === 0) {
        return [];
    }

    // 2. 遍历段落，合并短段落，拆分超长段落
    const chunks: string[] = [];
    let currentChunk = '';

    for (const paragraph of paragraphs) {
        // 情况 A：当前块为空 → 直接开始新块
        if (currentChunk.length === 0) {
            if (paragraph.length > chunkSize) {
                const subChunks = splitLongParagraph(paragraph, chunkSize);
                for (let i = 0; i < subChunks.length - 1; i++) {
                    chunks.push(subChunks[i]);
                }
                currentChunk = subChunks[subChunks.length - 1];
            } else {
                currentChunk = paragraph;
            }
            continue;
        }

        // 情况 B：当前块 + 新段落 不超过 chunkSize → 合并
        const merged = currentChunk + '\n\n' + paragraph;
        if (merged.length <= chunkSize) {
            currentChunk = merged;
            continue;
        }

        // 情况 C：超过 chunkSize → 保存当前块，新段落作为下一块的起点
        chunks.push(currentChunk);

        if (paragraph.length > chunkSize) {
            const subChunks = splitLongParagraph(paragraph, chunkSize);
            for (let i = 0; i < subChunks.length - 1; i++) {
                chunks.push(subChunks[i]);
            }
            currentChunk = subChunks[subChunks.length - 1];
        } else {
            currentChunk = paragraph;
        }
    }

    // 最后一个块
    if (currentChunk.length > 0) {
        chunks.push(currentChunk);
    }

    // 3. 添加 overlap：每块末尾加上下一块开头的内容
    if (overlap > 0 && chunks.length > 1) {
        const chunksWithOverlap: string[] = [];

        for (let i = 0; i < chunks.length; i++) {
            let chunk = chunks[i];

            if (i < chunks.length - 1) {
                const nextChunkStart = chunks[i + 1].slice(0, overlap);
                chunk = chunk + '\n\n' + nextChunkStart;
            }

            chunksWithOverlap.push(chunk);
        }

        return chunksWithOverlap;
    }

    return chunks;
}

/**
 * 将超长段落按自然断点拆分成多个子块
 * 
 * 超长段落（如一个超长的代码块、没有空行的长文）无法按段落边界切分。
 * 此时在自然断点（句号、换行）处拆分，保证每个子块接近 chunkSize。
 * 
 * @param paragraph - 超长段落文本
 * @param chunkSize - 目标块大小
 * @returns 子块数组
 */
function splitLongParagraph(paragraph: string, chunkSize: number): string[] {
    const subChunks: string[] = [];
    let i = 0;

    while (i < paragraph.length) {
        let end = Math.min(i + chunkSize, paragraph.length);

        // 尝试在自然断点处切割
        if (end < paragraph.length) {
            const searchEnd = Math.min(end + 100, paragraph.length);
            const slice = paragraph.slice(end, searchEnd);
            const breakPoints = ['. ', '。', '\n', '? ', '！'];

            for (const bp of breakPoints) {
                const idx = slice.indexOf(bp);
                if (idx !== -1 && idx < 100) {
                    end = end + idx + (bp === '\n' ? 1 : bp.length);
                    break;
                }
            }
        }

        const chunk = paragraph.slice(i, end).trim();
        if (chunk.length > 0) {
            subChunks.push(chunk);
        }

        if (end >= paragraph.length) break;
        i = end;
    }

    return subChunks;
}

// ============================================================
// 主函数
// ============================================================

/**
 * index_documents 工具的输入参数
 */
interface IndexDocumentsParams {
    /** 文档文件名（相对于 /workspace/group/media） */
    filename: string;
    /** 可选：Project id；传了从 /workspace/project/<id> 读并写入该 Project 的索引作用域 */
    project_id?: string;
    /** 每块最大字符数（可选，不传则根据文档长度自动计算） */
    chunk_size?: number;
    /** 块之间重叠的字符数（可选，不传则根据 chunk_size 自动计算 10%） */
    overlap?: number;
}

/**
 * index_documents 工具的执行函数（v3 - 全格式支持 + 段落感知分块）
 * 
 * 完整流程：
 *   1. 参数校验（文件名、路径安全）
 *   2. 提取文档内容：
 *      - PDF → OpenDataLoader 输出到临时文件再读取
 *      - Office → officeparser / exceljs 提取文字
 *      - 文本 → 直接读取
 *   3. 智能计算分块参数（用户指定优先，否则根据文档长度动态调整）
 *   4. 按段落切分 + 合并/拆分 → 得到语义完整的块
 *   5. 连接 LanceDB → 检查是否已索引 → 避免重复索引
 *   6. 逐块向量化并存入 documents 表
 *   7. 返回索引结果
 * 
 * 注意：索引不做脱敏。脱敏会破坏语义，影响检索准确性。
 * 例如"张三的合同"脱敏成"[姓名]的合同"后，用户搜索"张三"就匹配不到了。
 * 脱敏只在 read_pdf / parse_office 等面向 LLM 的读取工具中执行。
 * 
 * @param args - 索引参数
 * @returns 索引结果
 * 
 * @example
 * // PDF 自动分块
 * await execute({ filename: 'report.pdf' });
 * // 2000 字 → 每个段落独立成块
 * // 8000 字 → 短段落合并，每块约 500 字
 * 
 * @example
 * // Office 文档
 * await execute({ filename: '财务数据.xlsx' });
 * await execute({ filename: '汇报.pptx' });
 * 
 * @example
 * // 手动指定分块参数
 * await execute({ filename: 'report.pdf', chunk_size: 800, overlap: 100 });
 */
export async function execute(args: IndexDocumentsParams) {
    const { filename, chunk_size, overlap } = args;
    const scope = resolveScopedMediaBase(args.project_id);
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

    try {
        const safeName = path.basename(filename.trim());
        const filePath = path.join(scope.baseDir, safeName);

        if (!fs.existsSync(filePath)) {
            return { error: `File not found: ${filename}` };
        }

        const ext = path.extname(filePath).toLowerCase();

        // ============================================================
        // 2. 提取文档内容
        // ============================================================
        let content: string;

        if (ext === '.pdf') {
            // PDF：OpenDataLoader 规则引擎提取结构化文字
            info(`[index_documents] Use OpenDataLoader to extract PDF: ${filename}`);
            content = await extractPdfText(filePath);
        } else if (['.docx', '.xlsx', '.pptx'].includes(ext)) {
            // Office 文档：复用 parse_office 的文字提取逻辑
            info(`[index_documents] Extract Office document: ${filename} (${ext})`);
            content = await extractOfficeText(filePath, ext);
        } else {
            // 文本文件：直接读取
            info(`[index_documents] Read text file: ${filename}`);
            content = fs.readFileSync(filePath, 'utf-8');
        }

        if (!content || content.trim().length === 0) {
            return { error: 'No text content can be extracted from the document' };
        }

        info(`[index_documents] Extracted ${content.length} characters`);

        // ============================================================
        // 3. 智能计算分块参数
        // 
        // 优先级：
        //   1. 用户手动指定了 chunk_size → 用用户的
        //   2. 用户没指定 → 根据文档长度自动计算
        // 
        // overlap 逻辑：
        //   1. 用户手动指定了 overlap → 用用户的
        //   2. 用户只指定了 chunk_size → overlap = chunk_size * 10%
        //   3. 都没指定 → 和 chunk_size 一起自动计算
        // ============================================================
        const autoParams = calcChunkParams(content.length);
        const effectiveChunkSize = chunk_size || autoParams.chunkSize;
        const effectiveOverlap = overlap 
            || (chunk_size ? Math.floor(chunk_size * 0.1) : autoParams.overlap);

        info(`[index_documents] Chunk parameters: chunkSize=${effectiveChunkSize}, overlap=${effectiveOverlap} (document length: ${content.length} characters, ${chunk_size ? 'user specified' : 'auto calculated'})`);

        // ============================================================
        // 4. 按段落切分 → 得到语义完整的块
        // ============================================================
        const chunks = chunkByParagraphs(content, effectiveChunkSize, effectiveOverlap);
        info(`[index_documents] Split into ${chunks.length} chunks (by paragraph)`);

        if (chunks.length === 0) {
            return { error: 'Chunking result is empty, cannot index' };
        }

        // ============================================================
        // 5. 连接数据库并读取表
        // ============================================================
        const db = await lancedb.connect(LANCE_DB_PATH);

        const tableNames = await db.tableNames();
        if (!tableNames.includes('documents')) {
            return { error: 'documents table not found. Please initialize the database first.' };
        }

        const table = await db.openTable('documents');
        await ensureProjectIdColumn(table);
        const scopeClause = projectScopeClause(scope.projectId);

        // ============================================================
        // 6. 检查是否已索引（【坑3修复】避免重复索引同一文件）
        // ============================================================
        const safeFilename = filename.trim().replace(/'/g, "''");
        try {
            const existingResults = await table.query()
                .where(`filename = '${safeFilename}' AND ${scopeClause}`)
                .limit(1)
                .toArray();

            if (existingResults.length > 0) {
                return {
                    success: true,
                    filename: filename.trim(),
                    file_type: ext,
                    chunk_size: effectiveChunkSize,
                    overlap: effectiveOverlap,
                    message: `Document "${filename}" has been indexed, no need to index again.`
                };
            }
        } catch {
            // 查询失败不影响后续流程
        }

        // ============================================================
        // 7. 逐块向量化并存入
        // ============================================================
        const timestamp = Date.now();
        let indexedCount = 0;

        for (let idx = 0; idx < chunks.length; idx++) {
            const chunk = chunks[idx];
            if (chunk.trim().length === 0) continue;

            // 调用向量服务将文本块转为向量
            const vector = await embed({
                contents: [{ type: 'text', value: chunk }],
                instruction: 'For document semantic retrieval'
            });

            // 【坑4修复】检查向量有效性，防止空向量导致 table.add() 报错
            if (!vector || !Array.isArray(vector) || vector.length === 0) {
                error(`[index_documents] Vectorization failed for chunk ${idx}, skipping`);
                continue;
            }

            // 检查该块是否已索引且内容相同
            const existing = await table.query()
                .where(`filename = '${safeFilename}' AND ${scopeClause} AND chunkIndex = ${idx}`)
                .limit(1)
                .toArray();

            if (existing.length > 0 && existing[0].text === chunk) {
                info(`[index_documents] Chunk ${idx} content unchanged, skipping`);
                continue;
            }

            await table.mergeInsert(['filename', 'chunkIndex', 'project_id'])
                .whenMatchedUpdateAll()
                .whenNotMatchedInsertAll()
                .execute([{
                    filename: filename.trim(),
                    chunkIndex: idx,
                    text: chunk,
                    vector: vector,
                    timestamp: timestamp,
                    project_id: scope.projectId
                }]);

            indexedCount++;

            if ((idx + 1) % 10 === 0) {
                info(`[index_documents] Progress: ${idx + 1}/${chunks.length}`);
            }
        }

        info(`[index_documents] Indexing completed: ${filename}, total ${indexedCount} chunks`);

        return {
            success: true,
            filename: filename.trim(),
            ...(scope.projectId ? { project_id: scope.projectId } : {}),
            file_type: ext,
            content_length: content.length,
            chunk_size: effectiveChunkSize,
            overlap: effectiveOverlap,
            chunks_total: chunks.length,
            chunks_indexed: indexedCount,
            message: `Document "${filename}" has been indexed, total ${indexedCount} chunks (chunk_size: ${effectiveChunkSize}, overlap: ${effectiveOverlap}, method: paragraph-based).`
        };

    } catch (err) {
        error(`[index_documents] Indexing failed: ${err}`);
        return { error: err instanceof Error ? err.message : String(err) };
    }
}

// ============================================================
// 工具元数据（供 Agent 理解工具用途 + 向量数据库存储）
// ============================================================

export const metadata = {
    name: 'index_documents',
    description: 'Split documents into chunks and vectorize them, store in the document library for subsequent semantic retrieval. Supports PDF, Word, Excel, PowerPoint, and text files. PDF uses OpenDataLoader rule engine for fast text extraction. Chunks are created by paragraph boundaries for semantic integrity, with size automatically adjusted based on document length. Note: indexing does NOT redact sensitive info — this preserves search accuracy.',
    parameters: [
        { name: 'filename', type: 'string', required: true, description: 'Document file name (relative to /workspace/group/media directory). Supports .pdf, .docx, .xlsx, .pptx, and text files. Only Document file name will be fine' },
        { name: 'chunk_size', type: 'number', required: false, description: 'Maximum characters per chunk (optional). If not provided, automatically calculated based on document length: 300 for short docs, 500 for medium, 800 for long, 1200 for very long.' },
        { name: 'overlap', type: 'number', required: false, description: 'Overlap characters between chunks (optional). If not provided, defaults to 10% of chunk_size.' }
        ,{ name: 'project_id', type: 'string', required: false, description: 'Optional Project id. When provided, read /workspace/project/<project_id>/<filename> and index it in that Project scope (not the private media scope).' }
    ],
    returns: {
        success: 'boolean',
        filename: 'string',
        file_type: 'string',
        content_length: 'number',
        chunk_size: 'number',
        overlap: 'number',
        chunks_total: 'number',
        chunks_indexed: 'number',
        message: 'string'
    },
    tags: ['document', 'index', 'vector', 'pdf', 'office', 'embedding']
};
