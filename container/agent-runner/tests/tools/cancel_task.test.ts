/**
 * ============================================================
 * cancel_task 工具测试
 * ============================================================
 *
 * 职责：
 *   取消并删除指定的定时任务。
 *
 * 测试覆盖：
 *   1. 参数校验（空 task_id）
 *   2. IPC 文件写入（写入取消请求）
 *   3. 请求格式验证
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { execute, metadata } from '../../dist/builtin/tools/cancel_task/index.js';
import { IPC_DIR } from '../helpers/setup';

const TASKS_DIR = path.join(IPC_DIR, 'tasks');

describe('cancel_task - parameter validation', () => {
  it('should reject empty task_id', async () => {
    const result: any = await execute({ task_id: '' });
    expect(result.error).toContain('task_id is required');
  });
});

describe('cancel_task - IPC file writing', () => {
  it('should write cancel request to IPC directory', async () => {
    const beforeCount = fs.readdirSync(TASKS_DIR).length;

    const result: any = await execute({ task_id: 'task-test-cancel-001' });

    expect(result.success).toBe(true);
    expect(fs.readdirSync(TASKS_DIR).length).toBeGreaterThan(beforeCount);
  });

  it('should write valid cancel request JSON', async () => {
    const beforeFiles = new Set(fs.readdirSync(TASKS_DIR));

    await execute({ task_id: 'task-test-cancel-002' });

    const afterFiles = fs.readdirSync(TASKS_DIR);
    const newFile = afterFiles.find(f => !beforeFiles.has(f));

    if (newFile) {
      const data = JSON.parse(fs.readFileSync(path.join(TASKS_DIR, newFile), 'utf-8'));
      expect(data.type).toBe('cancel_task');
      expect(data.taskId).toBe('task-test-cancel-002');
    }
  });
});

describe('cancel_task - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('cancel_task');
  });
});