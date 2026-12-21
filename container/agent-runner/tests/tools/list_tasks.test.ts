/**
 * ============================================================
 * list_tasks 工具测试
 * ============================================================
 *
 * 职责：
 *   列出当前可见的定时任务。
 *
 * 测试覆盖：
 *   1. 无任务时的处理
 *   2. 任务列表返回格式
 *   3. 权限过滤（主 Agent 看全部，普通 Agent 只看自己）
 *   4. 返回字段完整性
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { IPC_DIR } from '../helpers/setup';

// ⚠️ 关键：生产 list_tasks 是在【模块顶层】取配置的
//     dist/builtin/tools/list_tasks/index.js:6-7
//       const isMain = config.isMain;
//       const groupFolder = config.groupFolder;
//   所以必须在 import【之前】把 env 设好，否则 isMain=false、groupFolder=''
//   → 所有任务都被过滤掉（老测试就挂在这里：expected 0 to be >= 1）。
//   vi.hoisted 的回调会被提升到所有 import 之前执行，正是干这个用的。
vi.hoisted(() => {
  process.env.IS_MAIN = 'true';
  process.env.GROUP_FOLDER = 'test-group';
});

import { execute, metadata } from '../../dist/builtin/tools/list_tasks/index.js';

const TASKS_FILE = path.join(IPC_DIR, 'current_tasks.json');

// ============================================================
// 空任务列表
// ============================================================

describe('list_tasks - empty tasks', () => {
  beforeEach(() => {
    if (fs.existsSync(TASKS_FILE)) {
      fs.unlinkSync(TASKS_FILE);
    }
  });

  it('should return empty when no task file exists', async () => {
    const result: any = await execute();

    expect(result.success).toBe(true);
    expect(result.tasks).toEqual([]);
    expect(result.count).toBe(0);
    // 生产文案（dist/builtin/tools/list_tasks/index.js:19）现在是英文
    expect(result.message).toContain('No scheduled tasks.');
  });
});

// ============================================================
// 有任务列表
// ============================================================

describe('list_tasks - with tasks', () => {
  const testTasks = [
    {
      id: 'task-test-1',
      prompt: 'Test task 1',
      schedule_type: 'cron',
      schedule_value: '0 9 * * *',
      status: 'active',
      next_run: '2026-01-15T09:00:00',
      last_run: '2026-01-14T09:00:00',
      groupFolder: 'test-group',
    },
    {
      id: 'task-test-2',
      prompt: 'Test task 2',
      schedule_type: 'interval',
      schedule_value: '3600000',
      status: 'paused',
      next_run: null,
      last_run: '2026-01-14T08:00:00',
      groupFolder: 'test-group',
    },
  ];

  beforeEach(() => {
    const dir = path.dirname(TASKS_FILE);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(TASKS_FILE, JSON.stringify(testTasks));
  });

  afterEach(() => {
    if (fs.existsSync(TASKS_FILE)) {
      fs.unlinkSync(TASKS_FILE);
    }
  });

  it('should list tasks from file', async () => {
    const result: any = await execute();

    expect(result.success).toBe(true);
    expect(result.tasks.length).toBeGreaterThanOrEqual(1);
    expect(result.count).toBe(result.tasks.length);
  });

  it('should have correct fields in each task', async () => {
    const result: any = await execute();

    if (result.tasks.length > 0) {
      const task = result.tasks[0];
      expect(task).toHaveProperty('id');
      expect(task).toHaveProperty('prompt');
      expect(task).toHaveProperty('schedule_type');
      expect(task).toHaveProperty('schedule_value');
      expect(task).toHaveProperty('status');
      expect(task).toHaveProperty('next_run');
      expect(task).toHaveProperty('last_run');
    }
  });
});

// ============================================================
// 错误处理
// ============================================================

describe('list_tasks - error handling', () => {
  it('should handle malformed JSON', async () => {
    const dir = path.dirname(TASKS_FILE);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(TASKS_FILE, 'not valid json');

    const result: any = await execute();

    // 应该优雅处理错误
    expect(result.error).toBeDefined();

    fs.unlinkSync(TASKS_FILE);
  });
});

// ============================================================
// 元数据验证
// ============================================================

describe('list_tasks - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('list_tasks');
  });

  it('parameters 必须是数组（本工具没有参数 → 空数组）', () => {
    // 曾经这里是字符串 "No parameters" ✗：
    //   dist/src/ipc-mcp-stdio.js 用 `for (const param of metadata.parameters)`，
    //   对字符串会按【字符】迭代 → 生成名为 "undefined" 的假参数写进 MCP schema。
    // 生产已修成 []（builtin/tools/list_tasks/index.ts），这里守住它别再变回字符串。
    expect(Array.isArray(metadata.parameters)).toBe(true);
    expect(metadata.parameters).toHaveLength(0);
  });
});