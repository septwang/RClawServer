/**
 * ============================================================
 * IPC 工具模块
 * ============================================================
 * 
 * 本模块提供原子写入 IPC 文件的功能。
 * 
 * 使用方式：
 *   import { writeIpcFile } from './ipctool.js';
 *   
 *   writeIpcFile('/workspace/ipc/messages', {
 *     type: 'message',
 *     chatJid: 'xxx@g.us',
 *     text: 'Hello'
 *   });
 * 
 * ============================================================
 */

import fs from 'fs';
import path from 'path';

/**
 * 原子写入 IPC 文件
 * 
 * 先写入临时文件，成功后再重命名，确保主程序不会读到不完整的文件。
 * 
 * @param dir - 目标目录
 * @param data - 要写入的数据对象
 * @returns 生成的文件名
 */
export function writeIpcFile(dir: string, data: Record<string, unknown>): string {
  // 确保目录存在
  fs.mkdirSync(dir, { recursive: true });

  // 生成唯一文件名
  const timestamp = Date.now();
  const random = Math.random().toString(36).slice(2, 8);
  const filename = `${timestamp}-${random}.json`;
  const filepath = path.join(dir, filename);
  const tempPath = `${filepath}.tmp`;

  // 原子写入
  fs.writeFileSync(tempPath, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tempPath, filepath);

  return filename;
}