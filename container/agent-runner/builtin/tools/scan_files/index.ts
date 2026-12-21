/**
 * ============================================================
 * scan_files 工具 - 扫描工作区文件变更
 * ============================================================
 * 
 * 职责：
 *   扫描 Agent 工作区所有文件（含 media 目录），
 *   对比上次快照（SHA256 内容哈希），返回新增/修改/删除的文件列表。
 *   排除 .git、memory.lance、plugins、logs、audit、sessions 等系统目录。
 *   隐藏文件（. 开头）不会被扫描。
 * 
 * 工作流程：
 *   1. 递归扫描工作区所有文件
 *   2. 生成新快照（SHA256 哈希）
 *   3. 与上次快照对比差异
 *   4. 保存本次快照供下次使用
 *   5. 返回新增、修改、删除的文件列表
 * 
 * 使用场景：
 *   - 定时任务自动检测文档变更
 *   - 增量索引新文档
 *   - 清理已删除文档的向量记录
 * 
 * 快照存储：/workspace/group/.files_snapshot.json
 * 
 * ============================================================
 * 变更检测原理（SHA256 内容哈希）
 * ============================================================
 * 
 * 不使用文件修改时间戳（mtime），因为：
 *   - 文件被 cp、git checkout 等操作后，mtime 会变但内容不变
 *   - 这会导致误判为"修改"，触发不必要的重复索引
 * 
 * 使用 SHA256 内容哈希：
 *   - 内容完全相同的文件，哈希相同 → 不视为修改
 *   - 只有内容真正变化时，哈希才会不同 → 正确标记为修改
 * 
 * 注意事项：
 *   - 不涉及向量化，纯文件扫描
 *   - 快照文件每次扫描后自动更新
 *   - 首次扫描时所有文件视为"新增"
 *   - 该工具无需参数，直接调用即可
 * ============================================================
 */

import path from 'path';
import { scanDirectory, createSnapshot, compareSnapshots, readState, writeState } from '../../utils/fileScanner.js';
import { AGENT_WORKSPACE } from '../../utils/constants.js';
import { resolveScopedMediaBase } from '../../utils/projectPath.js';

/** 快照文件路径（隐藏文件，以 . 开头，不会被自己扫描到） */
const STATE_FILE = path.join(AGENT_WORKSPACE, '.files_snapshot.json');
const PROJECT_STATE_DIR = path.join(AGENT_WORKSPACE, '.files_snapshot_projects');

interface ScanFilesParams {
  /** 可选：Project id；传了扫描 /workspace/project/<id> 而不是整个私有工作区 */
  project_id?: string;
}

/**
 * scan_files 工具的执行函数
 * 
 * 扫描工作区所有文件，与上次快照对比，返回变更列表。
 * 该工具无需参数，Agent 直接调用即可。
 * 
 * @returns 文件变更结果，包含 added、modified、deleted 三个数组
 */
export async function execute(args: ScanFilesParams = {}) {
  try {
    const scope = resolveScopedMediaBase(args.project_id);
    if (!scope.ok) return { error: scope.error };
    const rootDir = scope.projectId ? scope.baseDir : AGENT_WORKSPACE;
    const stateFile = scope.projectId
      ? path.join(PROJECT_STATE_DIR, `${scope.projectId}.json`)
      : STATE_FILE;

    // ============================================================
    // 1. 扫描工作区所有文件
    //    排除系统目录和隐藏文件
    // ============================================================
    const files = scanDirectory(rootDir, {
      recursive: true,
      excludeDirs: ['memory.lance', 'plugins', 'logs', 'audit', 'sessions'],
      includeHidden: false
    });

    // ============================================================
    // 2. 生成新快照（SHA256 内容哈希）
    //    传入 rootDir 用于拼接完整文件路径
    // ============================================================
    const newSnapshot = createSnapshot(files, rootDir);

    // ============================================================
    // 3. 读取旧快照并对比差异
    // ============================================================
    const oldState = readState(stateFile);
    const changes = compareSnapshots(oldState.files, newSnapshot);

    // ============================================================
    // 4. 保存本次快照（下次扫描时作为"旧快照"进行对比）
    // ============================================================
    writeState(stateFile, { last_sync: Date.now(), files: newSnapshot });

    // ============================================================
    // 5. 返回结果
    // ============================================================
    return {
      success: true,
      added: changes.added,
      modified: changes.modified,
      deleted: changes.deleted,
      total_files: files.length,
      message: `Added ${changes.added.length}, modified ${changes.modified.length}, deleted ${changes.deleted.length} files`
    };
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 工具的元数据（用于 MCP 注册和向量检索）
 * 该工具无需参数，直接调用即可。
 */
export const metadata = {
  name: 'scan_files',
  description: 'Scan all file changes in the Agent workspace (including the media directory), accurately detect新增/修改/删除 using SHA256 content hash. This tool does not require parameters, and can be called directly.',
  parameters: [
    {
      name: 'project_id',
      type: 'string',
      required: false,
      description: 'Optional Project id. When provided, scan the shared /workspace/project/<project_id>/ directory instead of the private Agent workspace.'
    }
  ],   // ★ 必须是数组（同上）★
  returns: {
    success: 'boolean - Whether the scan was successful',
    added: 'array - The list of new file paths',
    modified: 'array - The list of files that have been modified (based on SHA256 hash comparison, not timestamp)',
    deleted: 'array - The list of deleted file paths',
    total_files: 'number - The total number of files in the current workspace',
    message: 'string - The result summary'
  },
  tags: ['file', 'scan', 'sync', 'document', 'media', 'maintenance']
};
