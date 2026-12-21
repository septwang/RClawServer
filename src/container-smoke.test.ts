import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  CONTAINER_RUNTIME_BIN,
  startContainer,
  stopContainer,
  rmContainer,
  versionContainer,
} from './container-runtime.js';
import { classifyAgentError } from './container-runner.js';

/**
 * ============================================================
 * container-smoke.test.ts - 容器运行时
 * ============================================================
 *
 * 分两部分：
 *   ① 命令构造 / 错误归类 —— 跨平台、不需要容器守护进程，始终跑 ✓
 *   ② 真起容器 —— 只在 RUN_CONTAINER_TESTS=1 时跑 ✓
 *      （mac 上是 Apple container、linux 上是 docker，未必随时可用，
 *        所以默认跳过；要验的时候：
 *          RUN_CONTAINER_TESTS=1 npx vitest run src/container-smoke.test.ts）
 *
 * 为什么不写进 container-runtime.test.ts：那个文件 mac/linux 两份【内容不同】
 * （各自面向 Apple container / Docker），新增文件才能保持四份副本一致。
 * ============================================================
 */

const RUN_REAL = process.env.RUN_CONTAINER_TESTS === '1';

describe('容器运行时：命令构造（始终跑）', () => {
  it('start / stop / rm / version 都带正确的可执行名与子命令', () => {
    expect(startContainer('c1')).toBe(`${CONTAINER_RUNTIME_BIN} start c1`);
    expect(stopContainer('c1')).toBe(`${CONTAINER_RUNTIME_BIN} stop c1`);
    expect(rmContainer('c1')).toBe(`${CONTAINER_RUNTIME_BIN} rm c1`);
    expect(versionContainer()).toBe(`${CONTAINER_RUNTIME_BIN} --version`);
  });

  it('运行时可执行名不为空（mac=container / linux=docker）', () => {
    expect(typeof CONTAINER_RUNTIME_BIN).toBe('string');
    expect(CONTAINER_RUNTIME_BIN.length).toBeGreaterThan(0);
  });
});

describe('容器运行时：错误归类（始终跑）', () => {
  it('不同错误家族给出不同的 code，且都不为空', () => {
    const quota = classifyAgentError('insufficient balance (402)', 'AGENT_ERROR').code;
    const auth = classifyAgentError('401 unauthorized: invalid api key', 'AGENT_ERROR').code;
    const timeout = classifyAgentError('request timeout: timed out', 'AGENT_ERROR').code;

    for (const c of [quota, auth, timeout]) {
      expect(typeof c).toBe('string');
      expect(c.length).toBeGreaterThan(0);
    }
    // 三类不应该被归成同一个 code（否则归类等于没做）
    expect(new Set([quota, auth, timeout]).size).toBe(3);
  });

  it('无法识别时给出兜底 code（不抛错）', () => {
    const c = classifyAgentError('完全看不懂的一段输出', 'AGENT_ERROR').code;
    expect(typeof c).toBe('string');
    expect(c.length).toBeGreaterThan(0);
  });
});

describe.skipIf(!RUN_REAL)('容器运行时：真起容器（RUN_CONTAINER_TESTS=1 才跑）', () => {
  it('运行时守护进程可用（--version）', () => {
    const out = execFileSync(CONTAINER_RUNTIME_BIN, ['--version'], {
      encoding: 'utf8',
      timeout: 30000,
    });
    expect(out.trim().length).toBeGreaterThan(0);
  }, 40000);

  it('真跑一个容器并拿到输出', () => {
    // 用一个极小镜像跑 echo —— 验的是"这台机器的容器运行时真的能起容器"
    const out = execFileSync(
      CONTAINER_RUNTIME_BIN,
      ['run', '--rm', 'alpine', 'echo', 'container-smoke-ok'],
      { encoding: 'utf8', timeout: 180000 },
    );
    expect(out).toContain('container-smoke-ok');
  }, 200000);
});
