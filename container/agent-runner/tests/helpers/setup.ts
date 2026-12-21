/**
 * ============================================================
 * 测试辅助模块 - Jest setup
 * ============================================================
 *
 * 职责：
 *   - 注入 Jest 全局类型（expect、describe、it 等）
 *   - 提供创建测试文件和图片的工具函数
 *
 * 使用方式：
 *   import { createFile, createImage, WORKSPACE } from '../helpers/setup';
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import os from 'os';

// ============================================================
// 判断运行环境
// ============================================================

const isDocker: boolean = fs.existsSync('/workspace/group');

// ============================================================
// 路径常量
// ============================================================

export const WORKSPACE: string = isDocker
  ? '/workspace/group'
  : path.join(os.tmpdir(), 'agent-test-workspace');

export const IPC_DIR: string = isDocker
  ? '/workspace/ipc'
  : path.join(os.tmpdir(), 'agent-test-ipc');

// ============================================================
// 测试用 PNG 图片（64x64 纯色，135 bytes）
//
// ⚠️ 为什么不是 1x1（原来是 1x1 / 67 bytes）：
//   saas 版的 vision 走阿里云百炼（dashscope）HTTP 接口，服务端对图片尺寸有硬限制：
//     400 InternalError.Algo.InvalidParameter:
//       The image length and width do not meet the model restrictions.
//       [height:1 or width:1 must be larger than 10]
//   1x1 的图会被服务端【拒绝】，于是 modelService.test.ts 的两条 vision 用例
//   （"analyze image" / "pass systemInstruction"）必然失败 —— 不是被测代码的错，
//   是夹具图太小。这里换成 64x64（宽高都 > 10），既满足接口限制又依然很小。
//   生成方式：zlib 压 64 行 (filter 0 + RGB 固定色) 的原始扫描线，手写 IHDR/IDAT/IEND。
// ============================================================

export const MINI_PNG_BASE64: string =
  'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAATklEQVR42u3PQQkAAAgEsGti30ttBN/CYAWWaV+LgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgMBlAaDmMR5YOdA7AAAAAElFTkSuQmCC';

export const MINI_PNG_BUFFER: Buffer = Buffer.from(MINI_PNG_BASE64, 'base64');

// ============================================================
// 文件创建工具
// ============================================================

export function createFile(filename: string, content: string): string {
  const p: string = path.join(WORKSPACE, filename);
  const d: string = path.dirname(p);
  if (!fs.existsSync(d)) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(p, content, 'utf-8');
  return p;
}

export function createImage(filename: string): string {
  const p: string = path.join(WORKSPACE, 'media', filename);
  const d: string = path.dirname(p);
  if (!fs.existsSync(d)) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(p, MINI_PNG_BUFFER);
  return p;
}

/**
 * 把 LanceDB 读回来的列值变成普通 JS 数组。
 *
 * ⚠️ 这点很容易踩：@lancedb/lancedb 读出来的【向量列和列表列】不是 JS 数组，
 * 而是 LanceDB 自己的 `Vector` 包装对象（实测）：
 *     ctor=Vector   Object.prototype.toString=[object FloatVector<Float>] / [object Utf8Vector<Utf8>]
 *     Array.isArray(v) === false
 *     v[0] === undefined          ← 不支持下标访问！（这点让生产里 `vec[k]` 的写法全是 NaN）
 *     v.get(i) / v.toArray() 才是正确读法
 *     v.slice() 存在，但返回的还是包装对象（所以 `.slice().join()` 会炸）
 *
 * 测试断言一律用这个函数转换；生产代码里直接下标访问的地方是 bug，
 * 只记录在报告里，不在测试里替它修。
 */
export function toPlainArray(v: any): any[] {
  if (v === null || v === undefined) return [];
  if (Array.isArray(v)) return v;
  if (typeof v.toArray === 'function') {
    const arr = v.toArray();
    return Array.isArray(arr) ? arr : Array.from(arr);
  }
  if (typeof v.length === 'number') return Array.from(v);
  return [];
}