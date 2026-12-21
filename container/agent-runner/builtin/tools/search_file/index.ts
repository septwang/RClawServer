/**
 * ============================================================
 * search_file 工具 - 按文件名模糊搜索 media 目录
 * ============================================================
 * 
 * 职责：
 *   按文件名（去掉扩展名后）模糊搜索 Agent 的 media 目录，
 *   返回匹配文件列表（基于 media 的相对路径）。
 * 
 * 与 scan_files 的区别：
 *   - scan_files：变更检测（对比快照，返回新增/修改/删除），用于增量索引
 *   - search_file：文件名搜索（静态查找），用于找文件/确认存在/管理 media
 * 
 * 搜索范围：
 *   - media 目录递归遍历（含 .officescript 脚本目录——修改 office 文档需要）
 *   - 排除隐藏文件（.DS_Store 等）
 * 
 * 匹配规则：
 *   - 文件名去掉扩展名后，包含 keyword（不区分大小写）
 *   - 例：keyword="智能体数字分身" → 匹配 "智能体数字分身...docx"
 *     和 ".officescript/智能体数字分身...docx.mjs"（同名不同扩展）
 * 
 * 返回：
 *   - 基于 media 的相对路径（可直接用于 read_file / read_office / 修改流程）
 *   - 文件大小、修改时间
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { resolveScopedMediaBase } from '../../utils/projectPath.js';

/**
 * search_file 工具输入参数
 */
interface SearchFileParams {
    /** 文件名模糊匹配词（必填），匹配去掉扩展名后的文件名 */
    keyword: string;
    /** 返回数量上限（可选），默认 20 */
    limit?: number;
    /** 可选：Project id；传了在 /workspace/project/<id> 下搜索 */
    project_id?: string;
}

/**
 * 匹配的文件条目
 */
interface FileMatch {
    /** 基于 media 目录的相对路径（含子目录如 .officescript/xxx.mjs） */
    path: string;
    /** 文件大小（字节） */
    size: number;
    /** 修改时间戳（毫秒） */
    modified_at: number;
}

/**
 * 递归遍历 media 目录，按文件名模糊匹配
 * 
 * @param dir - 当前遍历目录
 * @param keyword - 小写化的关键词
 * @param results - 收集结果的数组
 */
function walkMedia(dir: string, rootDir: string, keyword: string, results: FileMatch[]): void {
    let items: fs.Dirent[];
    try {
        items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return;
    }

    for (const item of items) {
        // .officescript 是 office 脚本目录（修改文档必须用），保留遍历；
        // 其他隐藏文件/目录跳过
        if (item.name.startsWith('.')) {
            if (!(item.isDirectory() && item.name === '.officescript')) continue;
        }

        const fullPath = path.join(dir, item.name);

        if (item.isDirectory()) {
            walkMedia(fullPath, rootDir, keyword, results);
        } else if (item.isFile()) {
            // 文件名去掉扩展名后包含 keyword（不区分大小写）
            const base = path.basename(item.name, path.extname(item.name)).toLowerCase();
            if (base.includes(keyword)) {
                try {
                    const stat = fs.statSync(fullPath);
                    results.push({
                        path: path.relative(rootDir, fullPath),
                        size: stat.size,
                        modified_at: stat.mtimeMs,
                    });
                } catch {
                    // 文件可能被并发删除，忽略
                }
            }
        }
    }
}

/**
 * search_file 工具执行函数
 * 
 * @param args - { keyword, limit }
 * @returns 匹配的文件列表（基于 media 的相对路径）
 */
export async function execute(args: SearchFileParams) {
    const { keyword, limit = 20 } = args;
    const scope = resolveScopedMediaBase(args.project_id);
    if (!scope.ok) return { error: scope.error };

    // ============================================================
    // 1. 参数校验
    // ============================================================
    if (!keyword || keyword.trim() === '') {
        return { error: 'keyword is required and cannot be empty' };
    }

    const kw = keyword.trim().toLowerCase();
    const maxResults = Math.max(1, Math.min(100, limit || 20));

    // ============================================================
    // 2. 递归搜索 media 目录
    // ============================================================
    const results: FileMatch[] = [];

    if (fs.existsSync(scope.baseDir)) {
        walkMedia(scope.baseDir, scope.baseDir, kw, results);
    }

    // ============================================================
    // 3. 排序：修改时间倒序（最近修改的在前），截取上限
    // ============================================================
    results.sort((a, b) => b.modified_at - a.modified_at);
    const limited = results.slice(0, maxResults);

    return {
        success: true,
        keyword,
        total: results.length,
        count: limited.length,
        files: limited,
    };
}

/**
 * 工具的元数据（用于 LLM Function Calling）
 */
export const metadata = {
    name: 'search_file',
    description: 'Search files in the media directory by filename (fuzzy match, case-insensitive, matching the filename without extension). Returns paths relative to media. Use this to find files, confirm a file exists, or locate the office script (.officescript/*.mjs) for modifying a document. For detecting file changes, use scan_files instead.',
    parameters: [
        {
            name: 'keyword',
            type: 'string',
            required: true,
            description: 'Fuzzy match keyword for filename (without extension). e.g. "智能体数字分身" matches 智能体数字分身...docx and .officescript/智能体数字分身...docx.mjs'
        },
        {
            name: 'limit',
            type: 'number',
            required: false,
            description: 'Maximum number of results to return, default 20, max 100'
        },
        {
            name: 'project_id',
            type: 'string',
            required: false,
            description: 'Optional Project id. When provided, search the shared /workspace/project/<project_id>/ directory instead of private media.'
        }
    ],
    returns: {
        success: 'boolean - Whether the search was successful',
        keyword: 'string - The search keyword',
        total: 'number - Total number of matches',
        count: 'number - Number of results returned',
        files: 'array - Matched files: [{ path: relative to media, size, modified_at }]'
    },
    tags: ['file', 'search', 'media', 'find']
};
