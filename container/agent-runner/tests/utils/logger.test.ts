/**
 * ============================================================
 * logger 日志模块测试
 * ============================================================
 * 
 * 测试日志输出功能和日志级别过滤。
 * 
 * 注意：
 *   - globalSetup 中设置了 LOG_LEVEL=ERROR
 *   - 本测试需要覆盖为 DEBUG 级别才能测试 INFO/WARN/DEBUG
 * ============================================================
 */

// ⚠️ logger 在【模块加载时】就把级别定死了：
//     dist/builtin/utils/logger.js:29 `const currentLevel = getCurrentLevel();`
//   而 globalSetup 里设的是 LOG_LEVEL=ERROR。
//   老测试把 `process.env.LOG_LEVEL = 'DEBUG'` 写在 import 前一行 —— 那是没用的：
//   ESM 的 import 会被提升到文件最前面执行，赋值语句反而在模块求值之后才跑
//   → info/warn/debug 全被过滤掉，断言 console.error 被调用就失败了。
//   用 vi.hoisted：回调会被提升到所有 import 之前执行。
vi.hoisted(() => {
  process.env.LOG_LEVEL = 'DEBUG';
});

import { info, error, warn, debug } from '../../dist/builtin/utils/logger.js';

// ============================================================
// info - 信息级别日志
// ============================================================

describe('info', () => {
  it('should output to console.error', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    info('test info message');
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it('should include [INFO] tag in output', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    info('tag test');
    const output = spy.mock.calls[0][0];
    expect(output).toContain('[INFO]');
    spy.mockRestore();
  });

  it('should handle multiple arguments', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    info('message', 123, { key: 'value' });
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

// ============================================================
// error - 错误级别日志
// ============================================================

describe('error', () => {
  it('should output error messages', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    error('something went wrong');
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it('should include [ERROR] tag', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    error('error test');
    const output = spy.mock.calls[0][0];
    expect(output).toContain('[ERROR]');
    spy.mockRestore();
  });

  it('should handle Error objects', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const err = new Error('test error object');
    error('caught:', err);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

// ============================================================
// warn - 警告级别日志
// ============================================================

describe('warn', () => {
  it('should output warning messages', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    warn('this is a warning');
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it('should include [WARN] tag', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    warn('warn test');
    const output = spy.mock.calls[0][0];
    expect(output).toContain('[WARN]');
    spy.mockRestore();
  });
});

// ============================================================
// debug - 调试级别日志
// ============================================================

describe('debug', () => {
  it('should log when LOG_LEVEL is DEBUG', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    debug('debug message');
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});