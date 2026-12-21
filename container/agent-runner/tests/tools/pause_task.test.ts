/**
 * ============================================================
 * pause_task 工具测试
 * ============================================================
 *
 * 职责：
 *   暂停指定的定时任务。
 *
 * 测试覆盖：
 *   1. 参数校验（空 task_id）
 *   2. IPC 文件写入（写入暂停请求）
 *   3. 请求格式验证
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { execute, metadata } from '../../dist/builtin/tools/pause_task/index.js';
import { IPC_DIR } from '../helpers/setup';

const TASKS_DIR = path.join(IPC_DIR, 'tasks');

// ============================================================
// 参数校验
// ============================================================

describe('pause_task - parameter validation', () => {
  it('should reject empty task_id', async () => {
    const result: any = await execute({ task_id: '' });
    expect(result.error).toContain('task_id is required');
  });

  it('should reject whitespace-only task_id', async () => {
    const result: any = await execute({ task_id: '   ' });
    expect(result.error).toContain('task_id is required');
  });
});

// ============================================================
// IPC 文件写入
// ============================================================

describe('pause_task - IPC file writing', () => {
  it('should write pause request to IPC directory', async () => {
    const beforeCount = fs.readdirSync(TASKS_DIR).length;

    const result: any = await execute({ task_id: 'task-test-pause-001' });

    expect(result.success).toBe(true);

    const afterCount = fs.readdirSync(TASKS_DIR).length;
    expect(afterCount).toBeGreaterThan(beforeCount);
  });

  it('should write valid pause request JSON', async () => {
    const beforeFiles = new Set(fs.readdirSync(TASKS_DIR));

    await execute({ task_id: 'task-test-pause-002' });

    const afterFiles = fs.readdirSync(TASKS_DIR);
    const newFile = afterFiles.find(f => !beforeFiles.has(f));

    expect(newFile).toBeDefined();

    if (newFile) {
      const filePath = path.join(TASKS_DIR, newFile);
      const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));

      expect(data.type).toBe('pause_task');
      expect(data.taskId).toBe('task-test-pause-002');
      expect(data.timestamp).toBeDefined();
    }
  });

  it('should trim task_id', async () => {
    const beforeFiles = new Set(fs.readdirSync(TASKS_DIR));

    await execute({ task_id: '  task-trim-test  ' });

    const afterFiles = fs.readdirSync(TASKS_DIR);
    const newFile = afterFiles.find(f => !beforeFiles.has(f));

    if (newFile) {
      const filePath = path.join(TASKS_DIR, newFile);
      const data = JSON.parse(fs.readFileSync(filePath, 'utf-8'));

      expect(data.taskId).toBe('task-trim-test');
    }
  });
});

// ============================================================
// 元数据验证
// ============================================================

describe('pause_task - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('pause_task');
  });

  it('should have task_id as required parameter', () => {
    const param = metadata.parameters[0];
    expect(param.name).toBe('task_id');
    expect(param.required).toBe(true);
  });
});