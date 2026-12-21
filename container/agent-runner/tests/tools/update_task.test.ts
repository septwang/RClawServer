/**
 * ============================================================
 * update_task 工具测试
 * ============================================================
 * 
 * 职责：
 *   更新现有定时任务的配置（prompt、schedule_type、schedule_value）。
 * 
 * 测试覆盖：
 *   1. 参数校验（空 task_id、无字段更新）
 *   2. Cron 表达式验证
 *   3. Interval 间隔验证
 *   4. Once 时间戳验证
 *   5. schedule_value 和 schedule_type 联动校验
 *   6. IPC 文件写入
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { execute, metadata } from '../../dist/builtin/tools/update-task/index.js';
import { IPC_DIR } from '../helpers/setup';

const TASKS_DIR = path.join(IPC_DIR, 'tasks');

/**
 * 找出本次调用【真正写的那一条】IPC 任务文件
 *
 * ⚠️ IPC 任务是共享目录：同一文件的其它用例、别的测试文件都在往里写。
 *    原来取"第一个新文件"（afterFiles.find(f => !beforeFiles.has(f))）✗
 *    → 会捡到别人的文件 → 单独跑这两个文件时实测：
 *       expected 'interval' to be 'cron' / expected 'schedule_task' to be 'update_task'
 *      全量跑只是并行时序碰巧躲开 → 假绿 ✗
 */
function findNewTaskFile(beforeFiles: Set<string>, taskId: string): string | undefined {
  const appeared = fs.readdirSync(TASKS_DIR).filter((f) => !beforeFiles.has(f));
  for (const f of appeared) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(TASKS_DIR, f), 'utf-8'));
      if (data.taskId === taskId) return f;
    } catch {
      /* 正在写入的半成品，忽略 */
    }
  }
  return undefined;
}

// ============================================================
// 参数校验
// ============================================================

describe('update_task - parameter validation', () => {
  it('should reject empty task_id', async () => {
    const result: any = await execute({ task_id: '' });
    expect(result.error).toContain('task_id is required');
  });

  it('should reject when no fields to update', async () => {
    const result: any = await execute({ task_id: 'task-123' });
    // 生产文案（dist/builtin/tools/update-task/index.js:13）现在是英文
    expect(result.error).toContain('At least one field must be provided');
  });

  it('should treat schedule_value without schedule_type as a cron expression', async () => {
    // ⚠️ 生产【没有】"必须同时提供 schedule_type"这条规则。
    //    index.js:15 是 `if (schedule_type === 'cron' || (!schedule_type && schedule_value))`
    //    —— 只给 schedule_value 时会按 cron 校验并接受。老测试期望的是旧规则。
    const ok: any = await execute({
      task_id: 'task-123',
      schedule_value: '0 10 * * *',
    });
    expect(ok.success).toBe(true);

    const bad: any = await execute({
      task_id: 'task-123',
      schedule_value: 'not a cron',
    });
    expect(bad.error).toContain('Invalid cron');
  });
});

// ============================================================
// 计划值验证
// ============================================================

describe('update_task - schedule validation', () => {
  it('should validate cron expression', async () => {
    const result: any = await execute({
      task_id: 'task-cron-update',
      schedule_type: 'cron',
      schedule_value: 'invalid cron',
    });
    expect(result.error).toContain('Invalid cron');
  });

  it('should validate interval is a positive number', async () => {
    // 生产只要求 > 0（index.js:25-30）；1000ms 是合法的，0 才报错。
    const result: any = await execute({
      task_id: 'task-interval-update',
      schedule_type: 'interval',
      schedule_value: '0',
    });
    expect(result.error).toContain('Invalid interval');
  });

  it('should reject a once timestamp carrying a timezone suffix', async () => {
    const result: any = await execute({
      task_id: 'task-once-update',
      schedule_type: 'once',
      schedule_value: '2026-06-15T08:00:00Z',
    });
    expect(result.error).toContain('Timestamp must be local time without timezone suffix');
  });

  it('should reject an unparseable once timestamp（已与 schedule_task 对齐）', async () => {
    // 生产原来只查时区后缀 → 'not-a-date' 会被判为合法并下发，
    // 任务真正执行时才炸。现在与 schedule_task 一致：new Date() + isNaN。
    const result: any = await execute({
      task_id: 'task-once-update',
      schedule_type: 'once',
      schedule_value: 'not-a-date',
    });
    expect(result.error).toContain('Invalid timestamp');
  });
});

// ============================================================
// 成功更新
// ============================================================

describe('update_task - successful update', () => {
  it('should update prompt only', async () => {
    const beforeFiles = new Set(fs.readdirSync(TASKS_DIR));

    const result: any = await execute({
      task_id: 'task-update-prompt',
      prompt: 'new prompt content',
    });

    expect(result.success).toBe(true);

    const newFile = findNewTaskFile(beforeFiles, 'task-update-prompt');
    expect(newFile).toBeTruthy();   // ★ 找不到自己那条 = 失败，不再静默跳过 ★

    if (newFile) {
      const data = JSON.parse(fs.readFileSync(path.join(TASKS_DIR, newFile), 'utf-8'));
      expect(data.type).toBe('update_task');
      expect(data.taskId).toBe('task-update-prompt');
      // 生产会给 prompt 加中文前缀（index.js:46：`[系统任务] ${prompt}`）
      expect(data.prompt).toBe('[系统任务] new prompt content');
    }
  });

  it('should update schedule', async () => {
    const beforeFiles = new Set(fs.readdirSync(TASKS_DIR));

    const result: any = await execute({
      task_id: 'task-update-schedule',
      schedule_type: 'cron',
      schedule_value: '0 10 * * *',
    });

    expect(result.success).toBe(true);

    const newFile = findNewTaskFile(beforeFiles, 'task-update-schedule');
    expect(newFile).toBeTruthy();   // ★ 找不到自己那条 = 失败，不再静默跳过 ★

    if (newFile) {
      const data = JSON.parse(fs.readFileSync(path.join(TASKS_DIR, newFile), 'utf-8'));
      expect(data.schedule_type).toBe('cron');
      expect(data.schedule_value).toBe('0 10 * * *');
    }
  });

  it('should accept valid cron expression update', async () => {
    const result: any = await execute({
      task_id: 'task-valid-cron',
      schedule_type: 'cron',
      schedule_value: '*/30 * * * *',
    });

    expect(result.success).toBe(true);
  });

  it('should accept valid interval update', async () => {
    const result: any = await execute({
      task_id: 'task-valid-interval',
      schedule_type: 'interval',
      schedule_value: '120000',
    });

    expect(result.success).toBe(true);
  });

  it('should accept valid once update', async () => {
    const result: any = await execute({
      task_id: 'task-valid-once',
      schedule_type: 'once',
      schedule_value: '2026-06-15T08:00:00',
    });

    expect(result.success).toBe(true);
  });
});

// ============================================================
// 元数据验证
// ============================================================

describe('update_task - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('update_task');
  });

  it('should have task_id as required', () => {
    const param = metadata.parameters.find((p: any) => p.name === 'task_id');
    expect(param!.required).toBe(true);
  });
});