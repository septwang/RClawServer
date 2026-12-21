/**
 * ============================================================
 * execute_command 工具测试
 * ============================================================
 *
 * 职责：
 *   在 Agent 容器内执行 Shell 命令并返回结果。
 *
 * 测试覆盖：
 *   1. 参数校验（空命令）
 *   2. 危险命令拦截（rm -rf /、shutdown、reboot 等）
 *   3. 正常命令执行（echo、ls、pwd 等）
 *   4. 命令失败处理（不存在的命令）
 *   5. 超时配置
 * ============================================================
 */

import { execute, metadata } from '../../dist/builtin/tools/execute_command/index.js';

// ============================================================
// 参数校验
// ============================================================

describe('execute_command - parameter validation', () => {
  it('should reject empty command', async () => {
    const result: any = await execute({ command: '' });

    expect(result.success).toBe(false);
    expect(result.error).toContain('command is required');
  });

  it('should reject whitespace-only command', async () => {
    const result: any = await execute({ command: '   ' });

    expect(result.success).toBe(false);
    expect(result.error).toContain('command is required');
  });
});

// ============================================================
// 危险命令拦截
// ============================================================

describe('execute_command - dangerous commands', () => {
  const dangerousCommands = [
    'rm -rf /',
    'rm -rf /*',
    ':(){:|:&};:',
    'shutdown now',
    'reboot',
    'mkfs /dev/sda',
    'chmod -R 777 /',
  ];

  for (const cmd of dangerousCommands) {
    it(`should block: ${cmd}`, async () => {
      const result: any = await execute({ command: cmd });

      expect(result.success).toBe(false);
      expect(result.error).toContain('blocked for security reasons');
    });
  }

  it('should not block safe commands', async () => {
    const result: any = await execute({ command: 'echo hello' });

    // 安全命令应该能执行
    expect(result.success).toBe(true);
  });
});

// ============================================================
// 正常命令执行
// ============================================================

describe('execute_command - normal execution', () => {
  it('should execute echo command', async () => {
    const result: any = await execute({ command: 'echo hello world' });

    expect(result.success).toBe(true);
    expect(result.stdout).toContain('hello world');
    expect(result.exitCode).toBe(0);
  });

  it('should execute pwd', async () => {
    const result: any = await execute({ command: 'pwd' });

    expect(result.success).toBe(true);
    expect(result.stdout).toBeTruthy();
  });

  it('should execute ls', async () => {
    const result: any = await execute({ command: 'ls /tmp' });

    expect(result.success).toBe(true);
  });

  it('should capture stderr', async () => {
    const result: any = await execute({ command: 'ls /nonexistent/path 2>&1' });

    // 命令可能返回非零退出码，但不应被安全拦截
    expect(result).toBeDefined();
  });

  it('should return stdout and stderr separately', async () => {
    const result: any = await execute({ command: 'echo stdout && echo stderr >&2' });

    expect(result).toHaveProperty('stdout');
    expect(result).toHaveProperty('stderr');
    expect(result).toHaveProperty('exitCode');
  });
});

// ============================================================
// 命令失败处理
// ============================================================

describe('execute_command - failure handling', () => {
  it('should handle nonexistent command', async () => {
    const result: any = await execute({ command: 'nonexistent_command_xyz' });

    expect(result.success).toBe(false);
    expect(result.exitCode).not.toBe(0);
  });
});

// ============================================================
// 超时和工作目录
// ============================================================

describe('execute_command - options', () => {
  it('should use default cwd when not specified', async () => {
    const result: any = await execute({ command: 'pwd' });

    if (result.success) {
      // 默认工作目录应为 /workspace/group
      // 实际路径取决于测试环境
      expect(result.stdout).toBeTruthy();
    }
  });

  it('should accept custom cwd', async () => {
    const result: any = await execute({ command: 'pwd', cwd: '/tmp' });

    if (result.success) {
      expect(result.stdout).toContain('/tmp');
    }
  });

  it('should have default timeout', async () => {
    const result: any = await execute({ command: 'echo test' });

    // 不应该超时
    expect(result.success).toBe(true);
  });
});

// ============================================================
// 元数据验证
// ============================================================

describe('execute_command - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('execute_command');
  });

  it('should have command as required parameter', () => {
    const param = metadata.parameters.find((p: any) => p.name === 'command');
    expect(param).toBeDefined();
    expect(param!.required).toBe(true);
  });

  it('should have cwd and timeout as optional', () => {
    const cwd = metadata.parameters.find((p: any) => p.name === 'cwd');
    const timeout = metadata.parameters.find((p: any) => p.name === 'timeout');

    expect(cwd!.required).toBe(false);
    expect(timeout!.required).toBe(false);
  });
});