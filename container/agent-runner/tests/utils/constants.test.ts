/**
 * ============================================================
 * constants 常量模块测试
 * ============================================================
 * 
 * 测试所有路径常量和默认值的正确性。
 * 这些值在源码中硬编码，测试确保它们没有被意外修改。
 * ============================================================
 */

import path from 'path';
import {
  OUTPUT_START_MARKER,
  OUTPUT_END_MARKER,
  IPC_INPUT_DIR,
  IPC_INPUT_CLOSE_SENTINEL,
  IPC_MESSAGES_DIR,
  IPC_TASKS_DIR,
  IPC_POLL_MS,
  AGENT_WORKSPACE,
  SESSIONS_DIR,
  LANCE_DB_PATH,
  AUDIT_DIR,
  getAuditFile,
  DEFAULT_MAX_TURNS,
  DEFAULT_SESSION_MAX_SIZE,
  DEFAULT_MODEL_TEMPERATURE,
  DEFAULT_MODEL_MAX_TOKENS,
  AUDIT_RESULT_PREVIEW_MAX_LENGTH,
  AUDIT_USER_QUERY_MAX_LENGTH,
} from '../../dist/builtin/utils/constants.js';

// ============================================================
// 输出标记 - 与主程序通信的协议标记
// ============================================================

describe('output markers', () => {
  it('should have correct START marker', () => {
    expect(OUTPUT_START_MARKER).toBe('---RCLAW_OUTPUT_START---');
  });

  it('should have correct END marker', () => {
    expect(OUTPUT_END_MARKER).toBe('---RCLAW_OUTPUT_END---');
  });

  it('should be different strings', () => {
    expect(OUTPUT_START_MARKER).not.toBe(OUTPUT_END_MARKER);
  });
});

// ============================================================
// IPC 路径 - 与主程序通过文件系统通信
// ============================================================

describe('IPC paths', () => {
  it('should define input directory', () => {
    expect(IPC_INPUT_DIR).toContain('/workspace/ipc/input');
  });

  it('should define close sentinel', () => {
    expect(IPC_INPUT_CLOSE_SENTINEL).toContain('_close');
  });

  it('should define messages directory', () => {
    expect(IPC_MESSAGES_DIR).toContain('/workspace/ipc/messages');
  });

  it('should define tasks directory', () => {
    expect(IPC_TASKS_DIR).toContain('/workspace/ipc/tasks');
  });

  it('should have poll interval of 500ms', () => {
    expect(IPC_POLL_MS).toBe(500);
  });
});

// ============================================================
// 工作区路径
// ============================================================

describe('workspace paths', () => {
  it('should define agent workspace', () => {
    expect(AGENT_WORKSPACE).toBe('/workspace/group');
  });

  it('should define sessions directory', () => {
    // 路径应该在工作区下
    expect(SESSIONS_DIR).toContain(AGENT_WORKSPACE);
    expect(SESSIONS_DIR).toContain('sessions');
  });

  it('should define LanceDB path', () => {
    expect(LANCE_DB_PATH).toContain(AGENT_WORKSPACE);
    expect(LANCE_DB_PATH).toContain('memory.lance');
  });

  it('should define audit directory', () => {
    expect(AUDIT_DIR).toContain(AGENT_WORKSPACE);
    expect(AUDIT_DIR).toContain('audit');
  });

  it('should define audit file path', () => {
    // ⚠️ 生产不再导出常量 AUDIT_FILE，改成了函数 getAuditFile()，
    //    而且文件名带 UTC 日期：tool_calls_YYYY-MM-DD.jsonl（constants.js:35-38）
    const auditFile = getAuditFile();
    expect(auditFile).toContain(AUDIT_DIR);
    expect(auditFile).toMatch(/tool_calls_\d{4}-\d{2}-\d{2}\.jsonl$/);
  });
});

// ============================================================
// 默认值 - 运行时配置的默认值
// ============================================================

describe('default values', () => {
  it('should have max turns of 100', () => {
    expect(DEFAULT_MAX_TURNS).toBe(100);
  });

  it('should have session max size of 150KB', () => {
    // 生产默认值已改成 150 * 1024（constants.js:61），不是 1MB
    expect(DEFAULT_SESSION_MAX_SIZE).toBe(150 * 1024);
  });

  it('should have model temperature of 0.7', () => {
    expect(DEFAULT_MODEL_TEMPERATURE).toBe(0.7);
  });

  it('should have model max tokens of 4000', () => {
    expect(DEFAULT_MODEL_MAX_TOKENS).toBe(4000);
  });
});

// ============================================================
// 审计日志限制
// ============================================================

describe('audit limits', () => {
  it('should have result preview max length of 500', () => {
    expect(AUDIT_RESULT_PREVIEW_MAX_LENGTH).toBe(500);
  });

  it('should have user query max length of 200', () => {
    expect(AUDIT_USER_QUERY_MAX_LENGTH).toBe(200);
  });
});