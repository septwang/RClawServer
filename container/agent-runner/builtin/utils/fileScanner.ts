/**
 * ============================================================
 * fileScanner.ts - 文件扫描公共模块
 * ============================================================
 * 
 * 职责：
 *   - 递归扫描目录，返回文件元数据
 *   - 生成文件快照（SHA256 内容哈希）
 *   - 比较快照，找出新增/修改/删除的文件
 * 
 * 用于：
 *   - scan_files 工具：定时任务扫描工作区文件变更
 * 
 * ============================================================
 * 踩坑记录
 * ============================================================
 * 
 * 【坑1】用文件修改时间戳（mtime）判断变更不准确（2026-05-09）
 *   现象: 文件被 cp、git checkout 等操作后，内容没变但时间戳变了，
 *         scan_files 会误判为"修改"，导致重复索引。
 *   原因: mtime 只反映文件元数据变化，不反映内容变化。
 *   修复: 改用 SHA256 内容哈希作为快照值。
 *         内容完全相同的文件，哈希相同 → 不视为修改。
 *         只有内容真正变化时，哈希才会不同 → 正确标记为修改。
 * 
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

// ============================================================
// 类型定义
// ============================================================

/** 文件元数据 */
export interface FileMetadata {
  /** 文件名 */
  name: string;
  /** 相对于根目录的完整路径 */
  path: string;
  /** 文件大小（字节） */
  size: number;
  /** 修改时间戳（毫秒） */
  modified: number;
  /** 创建时间戳（毫秒） */
  created: number;
  /** 是否为目录 */
  isDirectory: boolean;
}

/** 扫描选项 */
export interface ScanOptions {
  /** 是否递归扫描子目录，默认 true */
  recursive?: boolean;
  /** 是否包含隐藏文件（.开头），默认 false */
  includeHidden?: boolean;
  /** 要排除的目录名列表 */
  excludeDirs?: string[];
  /** 要排除的文件扩展名列表 */
  excludeExtensions?: string[];
}

/**
 * 文件快照
 * key: 文件相对路径, value: SHA256 内容哈希
 * 
 * 【坑1修复】使用 SHA256 哈希代替 mtime，
 * 确保只有内容真正变化时才标记为修改。
 */
export interface Snapshot {
  [filePath: string]: string;
}

/** 快照对比结果 */
export interface SnapshotChanges {
  added: string[];      // 新增的文件
  modified: string[];   // 修改的文件（内容哈希不同）
  deleted: string[];    // 删除的文件
}

/**
 * 递归扫描目录，返回文件元数据
 * 
 * 扫描规则（按优先级排序）：
 *   1. 目录不存在 → 返回空数组
 *   2. 隐藏文件/目录（.开头）→ 跳过（除非 includeHidden=true）
 *   3. 隐藏目录（.开头）→ 跳过
 *   4. excludeDirs 中的目录 → 跳过
 *   5. 非白名单文件类型 → 跳过
 *   6. excludeExtensions 中的扩展名 → 跳过
 *   7. 其余文件 → 记录元数据
 * 
 * 文件类型白名单：
 *   - PDF: .pdf
 *   - Office: .docx, .xlsx, .pptx
 *   - 图片: .png, .jpg, .jpeg, .gif, .webp, .bmp
 *   - 特殊文件: CLAUDE.md, MEMORY.md, RULES.md, SOUL.md
 * 
 * @param rootDir - 要扫描的根目录
 * @param options - 扫描选项
 * @param options.recursive - 是否递归扫描子目录，默认 true
 * @param options.includeHidden - 是否包含隐藏文件（.开头），默认 false
 * @param options.excludeDirs - 要排除的目录名列表
 * @param options.excludeExtensions - 要排除的文件扩展名列表（在白名单基础上进一步过滤）
 * @returns 文件元数据数组
 */
export function scanDirectory(rootDir: string, options: ScanOptions = {}): FileMetadata[] {
  const {
    recursive = true,
    includeHidden = false,
    excludeDirs = [],
    excludeExtensions = []
  } = options;
  
  const results: FileMetadata[] = [];
  
  // 目录不存在，直接返回空
  if (!fs.existsSync(rootDir)) {
    return results;
  }
  
  // 文件类型白名单：只允许这些格式
  const allowedExtensions = ['.pdf', '.docx', '.xlsx', '.pptx', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'];
  const allowedSpecialFiles = ['CLAUDE.md', 'MEMORY.md', 'RULES.md', 'SOUL.md'];
  
  const walk = (dir: string) => {
    const items = fs.readdirSync(dir);
    
    for (const item of items) {
      const fullPath = path.join(dir, item);
      
      try {
        const stat = fs.statSync(fullPath);
        
        // ----------------------------------------------------------
        // 过滤隐藏文件/目录（. 开头）
        // ----------------------------------------------------------
        if (!includeHidden && item.startsWith('.')) {
          continue;
        }
        
        if (stat.isDirectory()) {
          // ----------------------------------------------------------
          // 处理目录
          // ----------------------------------------------------------
          // 排除隐藏目录（. 开头）
          if (item.startsWith('.')) {
            continue;
          }
          // 检查是否在排除列表中
          if (excludeDirs.includes(item)) {
            continue;
          }
          
          // 递归扫描子目录
          if (recursive) {
            walk(fullPath);
          }
        } else {
          // ----------------------------------------------------------
          // 处理文件：白名单过滤 + 排除扩展名过滤
          // ----------------------------------------------------------
          const ext = path.extname(item).toLowerCase();
          const baseName = path.basename(item);
          
          // 不在白名单中的文件 → 跳过
          if (!allowedExtensions.includes(ext) && !allowedSpecialFiles.includes(baseName)) {
            continue;
          }
          
          // 在排除扩展名列表中 → 跳过（在白名单基础上进一步过滤）
          if (excludeExtensions.includes(ext)) {
            continue;
          }
          
          // 计算相对于根目录的路径
          const relativePath = path.relative(rootDir, fullPath);
          
          results.push({
            name: item,
            path: relativePath,
            size: stat.size,
            modified: stat.mtime.getTime(),
            created: stat.birthtime.getTime(),
            isDirectory: false
          });
        }
      } catch {
        // 跳过无法访问的文件（权限不足、符号链接断开等）
      }
    }
  };
  
  walk(rootDir);
  return results;
}

/**
 * 从文件元数据数组生成快照
 * 
 * 【坑1修复】使用 SHA256 内容哈希代替文件修改时间戳。
 * 内容相同的文件哈希相同，不会误判为修改。
 * 只有文件内容真正变化时，哈希才会不同。
 * 
 * @param files - 文件元数据数组
 * @param rootDir - 根目录的绝对路径（用于拼接完整路径读取文件内容）
 * @returns 快照对象（路径 -> SHA256 哈希）
 */
export function createSnapshot(files: FileMetadata[], rootDir: string): Snapshot {
  const snapshot: Snapshot = {};
  for (const file of files) {
    const fullPath = path.join(rootDir, file.path);
    try {
      const content = fs.readFileSync(fullPath);
      const hash = crypto.createHash('sha256').update(content).digest('hex');
      snapshot[file.path] = hash;
    } catch {
      // 文件读取失败（被删除、权限不足等），跳过
    }
  }
  return snapshot;
}

/**
 * 比较两个快照，找出变化
 * 
 * 比较逻辑：
 *   - newSnapshot 有，oldSnapshot 没有 → 新增
 *   - 两个快照都有，但哈希不同 → 修改（内容变了）
 *   - oldSnapshot 有，newSnapshot 没有 → 删除
 * 
 * @param oldSnapshot - 旧快照
 * @param newSnapshot - 新快照
 * @returns 变化结果（added, modified, deleted）
 */
export function compareSnapshots(oldSnapshot: Snapshot, newSnapshot: Snapshot): SnapshotChanges {
  const added: string[] = [];
  const modified: string[] = [];
  const deleted: string[] = [];
  
  // 找出新增和修改的文件
  for (const [filePath, newHash] of Object.entries(newSnapshot)) {
    const oldHash = oldSnapshot[filePath];
    if (oldHash === undefined) {
      // 旧快照中没有 → 新增
      added.push(filePath);
    } else if (oldHash !== newHash) {
      // 哈希不同 → 内容已修改
      modified.push(filePath);
    }
    // 哈希相同 → 内容没变，跳过
  }
  
  // 找出删除的文件
  for (const filePath of Object.keys(oldSnapshot)) {
    if (newSnapshot[filePath] === undefined) {
      deleted.push(filePath);
    }
  }
  
  return { added, modified, deleted };
}

// ============================================================
// 状态文件读写
// ============================================================

/** 快照状态文件格式 */
export interface SyncState {
  /** 最后同步时间戳（毫秒） */
  last_sync: number;
  /** 文件快照（路径 -> SHA256 哈希） */
  files: Snapshot;
}

/**
 * 读取状态文件
 * 
 * @param statePath - 状态文件路径
 * @returns 状态对象，不存在则返回默认值（空快照）
 */
export function readState(statePath: string): SyncState {
  if (fs.existsSync(statePath)) {
    try {
      return JSON.parse(fs.readFileSync(statePath, 'utf-8'));
    } catch {
      // 解析失败（文件损坏等），返回空快照重新扫描
    }
  }
  return { last_sync: 0, files: {} };
}

/**
 * 写入状态文件
 * 
 * @param statePath - 状态文件路径
 * @param state - 状态对象
 */
export function writeState(statePath: string, state: SyncState): void {
  const dir = path.dirname(statePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf-8');
}