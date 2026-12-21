/**
 * ============================================================
 * write_office 工具 - 生成 Office 文件（Word、Excel、PPT）【方案 C v2.0】
 * ============================================================
 * 
 * 设计哲学（方案 C —— agent 直接产出脚本，工具只做执行与检查）：
 *   - agent 用 JS 脚本描述整个文档（内容、布局、样式全部在脚本里）
 *   - 脚本是"唯一的真相源"——不做任何模板/JSON 中间层，忠实度 100%
 *   - 工具只负责：写临时脚本 → node 执行 → 删除脚本 → 内置结构检查
 * 
 * 功能：
 *   1. 接收 agent 传入的【完整 JS 脚本字符串】（非文件，是参数）
 *   2. 把脚本存档到 .officescript/<office文件名>.mjs，用 node 执行
 *      （脚本内库的 import 用绝对路径指向容器 node_modules，见技能文档）
 *   3. 脚本【永不删除】：作为该 office 文件的源文件，用户后续要修改时
 *      agent 找到原脚本做局部微调，而不是从零重写（同名 filename 覆盖旧脚本）
 *   4. 执行成功 → 内置检查产物结构（解包 zip 精确统计），返回 scriptPath
 *   5. 执行失败 → 脚本已存档，返回错误信息供 agent 修改重试
 * 
 * 使用场景：
 *   - Agent 生成报告、合同、文档（Word，docx 库）
 *   - Agent 生成数据表格、报表（Excel，exceljs 库）
 *   - Agent 生成演示文稿、汇报材料（PPT，pptxgenjs 库）
 *   - Agent 修改之前生成的文件（读 .officescript/ 里的原脚本微调重跑）
 * 
 * 脚本约定（写入 create_and_edit_office_document 技能文档，agent 必须遵守）：
 *   - 脚本为 ESM 模块，import 三个库（用绝对路径，见技能文档）：
 *     pptxgenjs / docx / exceljs
 *   - 主输出路径 = process.argv[2]（工具传入，绝对路径，指向 media 目录）
 *   - 脚本内用 await xxx.writeFile({ fileName: process.argv[2] }) 写出
 *   - 不得依赖脚本所在目录之外的任何外部文件（图片等资源用绝对路径引用）
 * 
 * 内置检查（structure 返回）：
 *   - 工具执行完脚本后，解包产物 zip，按格式精确统计结构信息
 *   - PPTX：页数 / 每页形状数 / 图片数 / 媒体文件名
 *   - XLSX：sheet 数 / sheet 名 / 每 sheet 行数 / 合并单元格 / 公式数
 *   - DOCX：标题层级数 / 表格数 / 段落数 / 图片数 / 脚注数 / 是否有目录
 *   - 这些是纯元数据（不含文本内容），零泄露；agent 据此核对是否符合
 *     用户要求（页数对不对、图片嵌没嵌进去），不对就改脚本重跑
 * 
 * 依赖：
 *   - node: 执行 agent 脚本（spawn）
 *   - jszip: 解包产物 zip 做结构统计（docx/exceljs 的传递依赖，已存在）
 *   - pptxgenjs / docx / exceljs: agent 脚本自己 import，工具不直接使用
 * 
 * ============================================================
 * 踩坑记录
 * ============================================================
 * 
 * 【坑1】pptxgenjs 1.1.5 是坏的
 *   原因：1.1.5 导出的是静态对象（module.exports = { PptxGenJS: {...} }），
 *         new PptxGenJS() 不是构造函数，没有 addSlide 方法
 *   解决：容器 node_modules 已升级到 4.0.1（CJS require 可直接用）
 * 
 * 【坑2】pptxgenjs 4.0.1 多行文本数组元素必须 options.breakLine
 *   原因：数组元素 { text } 若 breakLine 放在外层 options 不生效，
 *         多行会被合并成一段
 *   解决：每个元素 options: { breakLine: true }
 * 
 * 【坑3】pptxgenjs addImage 只给 w 不给 h 默认高 1.0
 *   原因：不读图片原始尺寸就保持不了比例
 *   解决：脚本内读 PNG IHDR（第 16/20 字节）算比例，h = w * ih / iw
 * 
 * 【坑4】exceljs pageSetup 默认 DPI 溢出值
 *   原因：4.4.0 设置 pageSetup 时默认 horizontalDpi/verticalDpi 写成
 *         4294967295（0xFFFFFFFF），超出 Excel 合法范围 → "内容有问题"
 *   解决：显式 horizontalDpi: 96, verticalDpi: 96（所有 sheet，含无
 *         pageSetup 的 sheet，exceljs 也会写入默认值）
 * 
 * 【坑5】exceljs 循环赋值 dataValidation 生成重叠区间
 *   原因：合并算法按字符串排序（H10 < H4），循环逐 cell 赋值会输出
 *         H10:H11 + H4:H11 两个重叠项
 *   解决：直接用区域键 ws.dataValidations.add('H4:H11', {...})
 * 
 * 【坑6】exceljs dataBar + 注释同 sheet → 元素顺序违规
 *   原因：4.4.0 的 worksheet-xform 把 extLst（dataBar 的 x14 扩展）渲染在
 *         legacyDrawing（注释）之前，违反 ECMA-376 元素顺序（legacyDrawing
 *         第 30 位必须在 extLst 第 37 位之前），Excel 报"内容有问题"
 *   解决：同一 sheet 避免同时用 dataBar 和注释；dataBar 换 colorScale
 *         （colorScale 不产生 x14 extLst）
 * 
 * 【坑7】docx 8.5.0 脚注 API 与旧版不同
 *   原因：不是 new Footnote({...})；是 Document 级 footnotes 选项 +
 *         正文 FootnoteReferenceRun(id)
 *   解决：footnotes: { '1': { children: [...] } }，
 *         正文 new FootnoteReferenceRun(1)
 * 
 * 【坑8】脚本内不能有外层模板字符串 ${} 冲突
 *   原因：生成脚本若用模板字符串拼接，内部的 ${field} 会被外层插值
 *   解决：用数组 lines.push() 拼接，或直接写字符串（agent 脚本是完整
 *         字符串，本身无外层插值问题；此坑针对工具内部生成逻辑）
 * 
 * ============================================================
 */

import fs from 'fs-extra';
import path from 'path';
import { spawn } from 'child_process';
import JSZip from 'jszip';
import { AGENT_WORKSPACE, MEDIA_DIR } from '../../utils/constants.js';
import { resolveMountedProjectDir } from '../../utils/projectPath.js';
import { info, error } from '../../utils/logger.js';

// ============================================================
// 类型定义
// ============================================================

/**
 * write_office 工具的输入参数（方案 C）
 * 
 * 相比旧版（filename/type/content/title），新版大幅简化：
 *   - 去掉 type：由 filename 扩展名推断（.docx / .xlsx / .pptx）
 *   - 去掉 content/title：全部内容都在 script 里
 *   - 新增 script：agent 生成的完整 JS 脚本字符串（ESM）
 */
interface WriteOfficeParams {
    /** 输出文件名（保存到 media 目录，扩展名决定格式） */
    filename: string;
    /** 完整的 JS 脚本字符串（ESM，import pptxgenjs/docx/exceljs） */
    script: string;
    /** 可选：node 可执行文件路径（默认 'node'，走 PATH） */
    nodePath?: string;
    /** 可选：执行超时毫秒数（默认 120000） */
    timeout?: number;
    /** 可选：Project id；传了则输出到 /workspace/project/<id>/，不传是私有 media */
    project_id?: string;
}

/**
 * PPTX 结构检查结果
 * 
 * 纯元数据，不含文本内容：
 *   - pages: 总页数（slideN.xml 数量）
 *   - shapesPerPage: 每页形状数（<p:sp> 元素数）
 *   - imagesPerPage: 每页图片数（<p:pic> 元素数）
 *   - mediaFiles: 嵌入的媒体文件名列表（ppt/media/ 目录）
 */
interface PptxStructure {
    type: 'pptx';
    pages: number;
    shapesPerPage: number[];
    imagesPerPage: number[];
    mediaFiles: string[];
}

/**
 * XLSX 结构检查结果
 * 
 * 纯元数据，不含文本内容：
 *   - sheets: sheet 总数
 *   - sheetNames: sheet 名称列表
 *   - rowsPerSheet: 每个 sheet 的数据行数
 *   - mergeCells: 合并单元格总数
 *   - formulas: 公式 cell 总数
 *   - validations: 数据验证数
 *   - conditionalFormattings: 条件格式组数
 */
interface XlsxStructure {
    type: 'xlsx';
    sheets: number;
    sheetNames: string[];
    rowsPerSheet: number[];
    mergeCells: number;
    formulas: number;
    validations: number;
    conditionalFormattings: number;
}

/**
 * DOCX 结构检查结果
 * 
 * 纯元数据，不含文本内容：
 *   - headings: 各标题层级数量（{ h1, h2, h3, ... }）
 *   - paragraphs: 段落总数
 *   - tables: 表格数
 *   - images: 图片数
 *   - footnotes: 脚注数
 *   - hasToc: 是否有目录域（TOC）
 */
interface DocxStructure {
    type: 'docx';
    headings: Record<string, number>;
    paragraphs: number;
    tables: number;
    images: number;
    footnotes: number;
    hasToc: boolean;
}

/**
 * 结构检查结果联合类型
 */
type OfficeStructure = PptxStructure | XlsxStructure | DocxStructure;

/**
 * write_office 工具的执行结果（方案 C）
 * 
 * 成功时：
 *   - success: true
 *   - filepath: 文件相对工作区路径（如 media/xxx.pptx，相对 AGENT_WORKSPACE）
 *   - structure: 内置检查的结构统计（agent 据此核对是否符合用户要求）
 *   - output: 脚本 stdout（通常只有 "DONE"）
 *   - scriptPath: 脚本存档路径（.officescript/<filename>.mjs，永不删除，
 *     后续修改文件时 agent 可读回原脚本微调）
 * 
 * 失败时：
 *   - success: false
 *   - error: 错误信息（stderr 或执行错误）
 *   - scriptPath: 脚本存档路径（脚本已写入 .officescript/，供调试修改）
 *   - stdout: 脚本 stdout（可能部分输出）
 */
interface WriteOfficeResult {
    success: boolean;
    filename?: string;
    filepath?: string;
    structure?: OfficeStructure;
    output?: string;
    error?: string;
    scriptPath?: string;
    stdout?: string;
}

// ============================================================
// 常量定义
// ============================================================

/** 脚本存放目录（media 下的隐藏文件夹：/workspace/group/media/.officescript） */
const SCRIPT_DIR = '.officescript';
/** 脚本文件扩展名（ESM） */
const SCRIPT_EXT = '.mjs';
/** 默认执行超时（毫秒） */
const DEFAULT_TIMEOUT = 120000;
/** 支持的格式（扩展名 → 类型） */
const SUPPORTED_TYPES: Record<string, 'pptx' | 'xlsx' | 'docx'> = {
    '.pptx': 'pptx',
    '.xlsx': 'xlsx',
    '.docx': 'docx',
};

// ============================================================
// 辅助函数：参数校验
// ============================================================

/**
 * 校验文件名是否合法
 * 
 * 规则：
 *   - 不能为空
 *   - 不能包含路径分隔符（防路径遍历攻击）
 *   - 不能包含 ".."
 *   - 必须是以 .docx / .xlsx / .pptx 结尾
 * 
 * @param filename - 输出文件名
 * @returns 校验通过返回 null，否则返回错误信息
 */
function validateFilename(filename: string): string | null {
    // 文件名不能为空
    if (!filename || filename.trim() === '') {
        return 'filename is required and cannot be empty';
    }
    
    // 安全检查：防止路径遍历攻击
    if (filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
        return 'Invalid filename: path traversal not allowed';
    }
    
    // 检查扩展名是否为支持的格式
    const ext = path.extname(filename).toLowerCase();
    if (!SUPPORTED_TYPES[ext]) {
        return `Invalid filename: extension must be one of ${Object.keys(SUPPORTED_TYPES).join(', ')}`;
    }
    
    return null;
}

/**
 * 校验脚本内容是否合法
 * 
 * 规则：
 *   - 不能为空
 *   - 必须包含 import 语句（确保是 ESM 模块）
 *   - 必须包含 process.argv[2]（输出路径约定）
 * 
 * @param script - agent 传入的 JS 脚本字符串
 * @returns 校验通过返回 null，否则返回错误信息
 */
function validateScript(script: string): string | null {
    // 脚本不能为空
    if (!script || script.trim() === '') {
        return 'script is required and cannot be empty';
    }
    
    // 脚本必须包含 import 语句（防止 agent 传入无关字符串）
    if (!/import\s/.test(script)) {
        return 'script must be an ESM module with import statements';
    }
    
    // 脚本必须使用 process.argv[2] 作为输出路径
    if (!script.includes('process.argv[2]')) {
        return 'script must use process.argv[2] as the output file path';
    }
    
    return null;
}

// ============================================================
// 辅助函数：脚本存档管理
// ============================================================

/**
 * 确保脚本存档目录就绪（.officescript 隐藏目录）
 * 
 * 脚本位置定死：/workspace/group/media/.officescript/
 * （media 目录下的隐藏文件夹，用户指定，不可更改）
 * 
 * @param scriptDir - 脚本存档目录
 */
async function ensureScriptDir(scriptDir: string): Promise<void> {
    // 确保 .officescript 隐藏目录存在
    await fs.ensureDir(scriptDir);
}

/**
 * 生成脚本存档文件路径
 * 
 * 脚本位置定死：/workspace/group/media/.officescript/
 * （media 目录下的隐藏文件夹，用户指定，不可更改）。
 * 
 * 命名规则：<office文件名>.mjs —— 与输出文件一一对应
 *   例如输出 report.pptx → 脚本 report.pptx.mjs
 * 
 * 保留策略：
 *   - 脚本【永不删除】（执行成功也不删），作为该 office 文件的"源文件"
 *   - 同名 filename 重新生成 → 覆盖同名脚本（同名覆盖原则）
 *   - 这样用户后续要修改文件时，agent 可找到原脚本做局部微调，
 *     而不是从零重写整个脚本
 * 
 * 注意：脚本内的库 import 必须使用【绝对路径】指向容器 node_modules
 * （如 /app/node_modules/pptxgenjs/dist/pptxgen.es.js），因为 node 的
 * ESM import 解析基于脚本文件位置向上查找 node_modules，而脚本在
 * /workspace/group/media/.officescript/ 下永远到不了 /app/node_modules。
 * 三个库的绝对 import 写法见 create_and_edit_office_document 技能文档。
 * 
 * @param filename - office 输出文件名（如 report.pptx）
 * @returns 脚本存档的绝对路径
 */
function getScriptPath(filename: string, baseDir: string = MEDIA_DIR): string {
    // 脚本名 = office 文件名 + .mjs（一一对应）
    return path.join(baseDir, SCRIPT_DIR, `${filename}${SCRIPT_EXT}`);
}

// ============================================================
// 内置检查：PPTX 结构统计
// ============================================================

/**
 * 统计 PPTX 文件的结构信息
 * 
 * 解包 pptx（本质是 zip），精确统计：
 *   - 页数：ppt/slides/slideN.xml 数量
 *   - 每页形状数：slide XML 中 <p:sp> 元素数
 *   - 每页图片数：slide XML 中 <p:pic> 元素数
 *   - 媒体文件：ppt/media/ 目录文件名
 * 
 * 注意：这是纯元数据统计，不解码任何文本内容，零泄露。
 * 
 * @param zip - 已解包的 JSZip 实例
 * @returns PPTX 结构信息
 */
async function inspectPptx(zip: JSZip): Promise<PptxStructure> {
    // 1. 找出所有 slide 文件并按编号排序（slide1.xml, slide2.xml, ...）
    const slideFiles = Object.keys(zip.files)
        .filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name))
        .sort((a, b) => {
            const na = parseInt(a.match(/slide(\d+)\.xml/)![1], 10);
            const nb = parseInt(b.match(/slide(\d+)\.xml/)![1], 10);
            return na - nb;
        });
    
    // 2. 逐页统计形状数和图片数
    const shapesPerPage: number[] = [];
    const imagesPerPage: number[] = [];
    
    for (const slideFile of slideFiles) {
        const xml = await zip.file(slideFile)!.async('string');
        // 形状：<p:sp> 元素；图片：<p:pic> 元素
        const shapeCount = (xml.match(/<p:sp[ >]/g) || []).length;
        const picCount = (xml.match(/<p:pic[ >]/g) || []).length;
        shapesPerPage.push(shapeCount);
        imagesPerPage.push(picCount);
    }
    
    // 3. 收集媒体文件名
    const mediaFiles = Object.keys(zip.files)
        .filter(name => name.startsWith('ppt/media/'))
        .map(name => path.basename(name))
        .sort();
    
    return {
        type: 'pptx',
        pages: slideFiles.length,
        shapesPerPage,
        imagesPerPage,
        mediaFiles,
    };
}

// ============================================================
// 内置检查：XLSX 结构统计
// ============================================================

/**
 * 统计 XLSX 文件的结构信息
 * 
 * 解包 xlsx（本质是 zip），精确统计：
 *   - sheet 数：xl/worksheets/sheetN.xml 数量
 *   - sheet 名：从 xl/workbook.xml 的 <sheet name="..."> 读取
 *   - 每 sheet 行数：sheet XML 中 <row> 元素数
 *   - 合并单元格：所有 sheet 的 <mergeCell> 总数
 *   - 公式数：所有 sheet 的 <f> 元素总数
 *   - 数据验证数：所有 sheet 的 <dataValidation> 总数
 *   - 条件格式组数：所有 sheet 的 <conditionalFormatting> 总数
 * 
 * 注意：这是纯元数据统计，不解码任何文本内容，零泄露。
 * 
 * @param zip - 已解包的 JSZip 实例
 * @returns XLSX 结构信息
 */
async function inspectXlsx(zip: JSZip): Promise<XlsxStructure> {
    // 1. 从 workbook.xml 读取 sheet 名（按 rId 顺序）
    const workbookXml = await zip.file('xl/workbook.xml')!.async('string');
    const sheetNameMatches = [...workbookXml.matchAll(/<sheet[^>]*name="([^"]*)"/g)];
    const sheetNames = sheetNameMatches.map(m => m[1]);
    
    // 2. 找出所有 sheet 文件
    const sheetFiles = Object.keys(zip.files)
        .filter(name => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
        .sort((a, b) => {
            const na = parseInt(a.match(/sheet(\d+)\.xml/)![1], 10);
            const nb = parseInt(b.match(/sheet(\d+)\.xml/)![1], 10);
            return na - nb;
        });
    
    // 3. 逐 sheet 统计
    const rowsPerSheet: number[] = [];
    let mergeCells = 0;
    let formulas = 0;
    let validations = 0;
    let conditionalFormattings = 0;
    
    for (const sheetFile of sheetFiles) {
        const xml = await zip.file(sheetFile)!.async('string');
        rowsPerSheet.push((xml.match(/<row[ >]/g) || []).length);
        mergeCells += (xml.match(/<mergeCell /g) || []).length;
        formulas += (xml.match(/<f[ >]/g) || []).length;
        validations += (xml.match(/<dataValidation /g) || []).length;
        conditionalFormattings += (xml.match(/<conditionalFormatting /g) || []).length;
    }
    
    return {
        type: 'xlsx',
        sheets: sheetFiles.length,
        sheetNames,
        rowsPerSheet,
        mergeCells,
        formulas,
        validations,
        conditionalFormattings,
    };
}

// ============================================================
// 内置检查：DOCX 结构统计
// ============================================================

/**
 * 统计 DOCX 文件的结构信息
 * 
 * 解包 docx（本质是 zip），精确统计：
 *   - 标题层级：document.xml 中 pStyle w:val="HeadingN" 的数量
 *   - 段落数：<w:p> 元素数（含表格内段落，粗略统计）
 *   - 表格数：<w:tbl> 元素数
 *   - 图片数：word/media/ 目录文件数
 *   - 脚注数：word/footnotes.xml 中 <w:footnote> 数（减 2 个内置分隔符）
 *   - 是否有目录：document.xml 中是否含 TOC 域（instrText 含 TOC）
 * 
 * 注意：这是纯元数据统计，不解码任何文本内容，零泄露。
 * 
 * @param zip - 已解包的 JSZip 实例
 * @returns DOCX 结构信息
 */
async function inspectDocx(zip: JSZip): Promise<DocxStructure> {
    // 1. 解析 document.xml
    const docXml = await zip.file('word/document.xml')!.async('string');
    
    // 2. 统计各标题层级数量（Heading1/Heading2/Heading3/...）
    const headings: Record<string, number> = {};
    const headingMatches = [...docXml.matchAll(/w:pStyle w:val="Heading(\d+)"/g)];
    for (const m of headingMatches) {
        const level = `h${m[1]}`;
        headings[level] = (headings[level] || 0) + 1;
    }
    
    // 3. 统计段落数（<w:p> 元素，粗略统计）
    const paragraphs = (docXml.match(/<w:p[ >]/g) || []).length;
    
    // 4. 统计表格数
    const tables = (docXml.match(/<w:tbl>/g) || []).length;
    
    // 5. 统计图片数（word/media/ 目录）
    const images = Object.keys(zip.files)
        .filter(name => name.startsWith('word/media/'))
        .length;
    
    // 6. 统计脚注数（减 2：内置 separator / continuationSeparator）
    let footnotes = 0;
    if (zip.file('word/footnotes.xml')) {
        const footXml = await zip.file('word/footnotes.xml')!.async('string');
        footnotes = Math.max(0, (footXml.match(/<w:footnote /g) || []).length - 2);
    }
    
    // 7. 检查是否有 TOC 目录域
    const hasToc = /w:instrText[^>]*>\s*TOC\s*</.test(docXml);
    
    return {
        type: 'docx',
        headings,
        paragraphs,
        tables,
        images,
        footnotes,
        hasToc,
    };
}

// ============================================================
// 内置检查：统一入口
// ============================================================

/**
 * 检查 Office 文件结构（统一入口）
 * 
 * 根据文件扩展名分发到对应的检查函数：
 *   - .pptx → inspectPptx
 *   - .xlsx → inspectXlsx
 *   - .docx → inspectDocx
 * 
 * 实现方式：文件本质是 zip，用 JSZip 解包后按格式解析 XML。
 * 与 md-test 阶段命令行检查逻辑一致（解包 zip + 解析 XML 精确统计）。
 * 
 * 安全性：
 *   - 只统计结构元数据（数量、层级、文件名），不解码任何文本内容
 *   - 纯 JS 解析，不调用外部命令，无注入风险
 *   - 不涉及脱敏（没有文本内容可泄露）
 * 
 * @param filePath - 生成的 Office 文件绝对路径
 * @param type - 文件类型（由扩展名推断）
 * @returns 结构信息，检查失败时返回 null（不影响主流程）
 */
async function inspectOffice(filePath: string, type: 'pptx' | 'xlsx' | 'docx'): Promise<OfficeStructure | null> {
    try {
        // 1. 读取文件为 Buffer
        const buffer = await fs.readFile(filePath);
        
        // 2. 解包 zip
        const zip = await JSZip.loadAsync(buffer);
        
        // 3. 按类型分发
        switch (type) {
            case 'pptx':
                return await inspectPptx(zip);
            case 'xlsx':
                return await inspectXlsx(zip);
            case 'docx':
                return await inspectDocx(zip);
        }
    } catch (err) {
        // 检查失败不影响主流程（文件已生成成功），记录日志即可
        error(`[write_office] Structure inspection failed: ${err}`);
        return null;
    }
}

// ============================================================
// 辅助函数：脚本执行
// ============================================================

/**
 * 执行 agent 脚本并等待结果
 * 
 * 用 node spawn 执行临时脚本：
 *   - cwd = AGENT_WORKSPACE（相对路径/资源引用的基准；库 import 不依赖 cwd，
 *     脚本内用绝对路径 import 容器 node_modules，见技能文档）
 *   - 第二个参数 = 输出文件绝对路径（脚本内 process.argv[2] 读取）
 *   - 成功时 stdout 应有 "DONE"（脚本自己打印）
 * 
 * @param scriptPath - 临时脚本绝对路径
 * @param outFilePath - 输出文件绝对路径（传给脚本 argv[2]）
 * @param nodePath - node 可执行文件路径
 * @param timeout - 超时毫秒数
 * @returns { code, stdout, stderr } 执行结果
 */
function runScript(
    scriptPath: string,
    outFilePath: string,
    nodePath: string,
    timeout: number
): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve) => {
        // 1. 启动 node 执行脚本
        // 注意：spawn 选项没有 encoding 字段（TS 类型限制），
        //       stdout/stderr 默认是 Buffer 流，手动 toString 转 UTF-8
        const child = spawn(nodePath, [scriptPath, outFilePath], {
            cwd: AGENT_WORKSPACE,
        });
        
        let stdout = '';
        let stderr = '';
        
        // 2. 收集 stdout
        child.stdout.on('data', (chunk: Buffer) => {
            stdout += chunk.toString('utf-8');
        });
        
        // 3. 收集 stderr
        child.stderr.on('data', (chunk: Buffer) => {
            stderr += chunk.toString('utf-8');
        });
        
        // 4. 超时处理：杀掉进程
        const timer = setTimeout(() => {
            error(`[write_office] Script execution timed out after ${timeout}ms, killing process`);
            child.kill('SIGKILL');
        }, timeout);
        
        // 5. 进程结束回调
        child.on('close', (code) => {
            clearTimeout(timer);
            resolve({ code, stdout, stderr });
        });
        
        // 6. 进程异常（如 spawn 本身失败）
        child.on('error', (err) => {
            clearTimeout(timer);
            resolve({ code: null, stdout, stderr: `Failed to spawn node: ${err.message}` });
        });
    });
}

// ============================================================
// 主执行函数
// ============================================================

/**
 * write_office 工具的执行函数（方案 C）
 * 
 * 完整流程：
 *   1. 参数校验（文件名、脚本）
 *   2. 确保 media 目录存在
 *   3. 写临时脚本 → node 执行 → 删除脚本
 *   4. 成功 → 内置检查产物结构 → 返回 structure
 *   5. 失败 → 保留脚本 → 返回错误信息
 * 
 * @param params - 包含 filename、script 的参数对象
 * @returns 执行结果，成功时含 structure（agent 检查用），失败时含错误信息
 * 
 * @example
 * // 生成 PPT
 * await write_office({
 *   filename: '汇报.pptx',
 *   script: "import PptxGenJS from 'pptxgenjs';\n...await pptx.writeFile({ fileName: process.argv[2] });"
 * });
 * 
 * @example
 * // 生成 Excel
 * await write_office({
 *   filename: '数据.xlsx',
 *   script: "import ExcelJS from 'exceljs';\n...await wb.xlsx.writeFile(process.argv[2]);"
 * });
 * 
 * @example
 * // 生成 Word
 * await write_office({
 *   filename: '报告.docx',
 *   script: "import { Document, Packer } from 'docx';\nimport { writeFileSync } from 'node:fs';\n...await Packer.toBuffer(doc).then(b => writeFileSync(process.argv[2], b));"
 * });
 */
export async function execute(params: WriteOfficeParams): Promise<WriteOfficeResult> {
    const { filename, script } = params;
    const nodePath = params.nodePath || 'node';
    const timeout = params.timeout || DEFAULT_TIMEOUT;
    const projectId = typeof params.project_id === 'string' ? params.project_id.trim() : '';
    let baseDir = MEDIA_DIR;
    if (projectId) {
        const resolved = resolveMountedProjectDir(projectId);
        if (!resolved.ok) {
            return { success: false, error: resolved.error };
        }
        baseDir = resolved.dir;
    }
    
    // ============================================================
    // 1. 参数校验
    // ============================================================
    
    // 1.1 校验文件名
    const filenameError = validateFilename(filename);
    if (filenameError) {
        return { success: false, error: filenameError };
    }
    
    // 1.2 校验脚本
    const scriptError = validateScript(script);
    if (scriptError) {
        return { success: false, error: scriptError };
    }
    
    // 1.3 由扩展名推断文件类型
    const type = SUPPORTED_TYPES[path.extname(filename).toLowerCase()];
    
    // ============================================================
    // 2. 确保 media 目录存在
    // ============================================================
    // 私有 media 沿用旧逻辑自动建；Project 目录必须已由宿主机按成员权限挂载，
    // 这里绝不能 ensureDir 出一个假的项目目录。
    if (!projectId) await fs.ensureDir(MEDIA_DIR);
    
    // ============================================================
    // 3. 写脚本存档 → 执行 → 保留脚本
    // ============================================================
    
    // 输出文件绝对路径（/workspace/group/media/<filename>）
    const outFilePath = path.join(baseDir, filename.trim());
    // 脚本存档路径（/workspace/group/media/.officescript/<filename>.mjs）
    const scriptPath = getScriptPath(filename.trim(), baseDir);
    
    try {
        info(`[write_office] Start generating file: ${filename} (${type})`);
        
        // 3.0 确保 .officescript 隐藏目录存在
        await ensureScriptDir(path.dirname(scriptPath));
        
        // 3.1 写入脚本存档（同名 filename 会覆盖旧脚本）
        await fs.writeFile(scriptPath, script, 'utf-8');
        info(`[write_office] Script saved: ${scriptPath}`);
        
        // 3.2 执行脚本
        const { code, stdout, stderr } = await runScript(scriptPath, outFilePath, nodePath, timeout);
        
        // 3.3 检查执行结果（脚本永不删除，失败时保留供调试）
        if (code !== 0) {
            error(`[write_office] Script execution failed (exit ${code}): ${stderr}`);
            return {
                success: false,
                error: stderr || `Script execution failed with exit code ${code}`,
                stdout,
                scriptPath,
            };
        }
        
        // 3.4 确认输出文件已生成
        if (!await fs.pathExists(outFilePath)) {
            return {
                success: false,
                error: `Script executed successfully but output file was not created: ${filename}`,
                stdout,
                scriptPath,
            };
        }
        
        // ============================================================
        // 4. 内置检查：统计产物结构
        // ============================================================
        const structure = await inspectOffice(outFilePath, type);
        
        // ============================================================
        // 5. 返回结果
        // ============================================================
        
        const relativePath = projectId
            ? `project/${projectId}/${filename.trim()}`
            : path.relative(AGENT_WORKSPACE, outFilePath);
        
        info(`[write_office] File generation successful: ${relativePath}`);
        
        return {
            success: true,
            filename: filename.trim(),
            filepath: relativePath,
            structure: structure || undefined,
            output: stdout,
            // 成功也返回脚本路径：脚本已存档在 .officescript/，后续修改可复用
            scriptPath,
        };
        
    } catch (err) {
        // 整体异常兜底
        error(`[write_office] Generation failed: ${err}`);
        return {
            success: false,
            error: `Failed to generate file: ${err instanceof Error ? err.message : String(err)}`,
            scriptPath,
        };
    }
}

// ============================================================
// 工具元数据（供 Agent 理解工具用途）
// ============================================================

export const metadata = {
    name: 'write_office',
    description: 'Generate or regenerate Office files (Word, Excel, PowerPoint) by executing an agent-written JS script. The agent writes the complete script (content + layout + styles), the tool archives it to .officescript/<filename>.mjs (never deleted, reusable for later edits), executes it, and returns structural stats (pages/shapes/images for pptx, sheets/rows/formulas for xlsx, headings/tables for docx) for verification.',
    parameters: [
        {
            name: 'filename',
            type: 'string',
            required: true,
            description: 'Output file name (must end with .docx, .xlsx, or .pptx). Will be saved to media directory. The script is archived to .officescript/<filename>.mjs.'
        },
        {
            name: 'script',
            type: 'string',
            required: true,
            description: 'Complete JS script string (ESM). Import libraries with absolute paths into /app/node_modules (see create_and_edit_office_document skill): pptxgenjs for pptx, docx for Word, exceljs for Excel. Write output to process.argv[2]. The tool archives the script to .officescript and executes it.'
        },
        {
            name: 'project_id',
            type: 'string',
            required: false,
            description: 'Optional Project id. When provided, output goes to the shared /workspace/project/<project_id>/<filename> and the script archive to /workspace/project/<project_id>/.officescript/. Must be a mounted Project the Agent belongs to; viewer is read-only.'
        }
    ],
    returns: {
        success: 'boolean - Whether generation succeeded',
        filepath: 'string - Project path (e.g. project/<id>/xxx.pptx) or, without project_id, path relative to workspace (e.g. media/xxx.pptx)',
        structure: 'object - Structural stats for verification: pptx {pages, shapesPerPage, imagesPerPage, mediaFiles} | xlsx {sheets, sheetNames, rowsPerSheet, mergeCells, formulas, validations, conditionalFormattings} | docx {headings, paragraphs, tables, images, footnotes, hasToc}',
        output: 'string - Script stdout',
        error: 'string - Error message (on failure)',
        scriptPath: 'string - Archived script path (.officescript/<filename>.mjs, always returned, never deleted). Read it back to modify an existing file.'
    },
    tags: ['office', 'write', 'generate', 'document', 'excel', 'powerpoint', 'word', 'script']
};
