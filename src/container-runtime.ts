/**
 * ============================================================
 * 容器运行时抽象模块
 *
 * 本模块是容器运行时的抽象层，提供统一的 Docker 操作接口。
 * 所有与特定运行时相关的逻辑都集中在这里，
 * 使得未来切换运行时（如 Podman）只需修改这一个文件。
 *
 * 当前支持的运行时：Docker
 *
 * 提供的功能：
 * 1. 检查容器运行时是否可用
 * 2. 生成 Docker 命令参数
 * 3. 清理孤立容器
 * ============================================================
 */

import { execSync } from 'child_process';

import { logger } from './logger.js';

/**
 * 容器运行时二进制文件名称
 * 目前仅支持 Docker
 */
export const CONTAINER_RUNTIME_BIN = 'docker';

/**
 * 生成只读绑定挂载的命令行参数
 *
 * @param hostPath - 主机上的路径
 * @param containerPath - 容器内的挂载路径
 * @returns Docker 挂载参数数组
 *
 * @example
 * readonlyMountArgs('/home/user/data', '/workspace/data');
 * // 返回: ['-v', '/home/user/data:/workspace/data:ro']
 */
export function readonlyMountArgs(
  hostPath: string,
  containerPath: string,
): string[] {
  return ['-v', `${hostPath}:${containerPath}:ro`];
}

/**
 * 生成停止容器的命令
 *
 * @param name - 容器名称
 * @returns Docker stop 命令字符串
 */
export function stopContainer(name: string): string {
  return `${CONTAINER_RUNTIME_BIN} stop ${name}`;
}

/**
 * 生成删除容器的命令
 *
 * @param name - 容器名称
 * @returns Docker rm 命令字符串
 */
export function rmContainer(name: string): string {
  return `${CONTAINER_RUNTIME_BIN} rm ${name}`;
}

/**
 * 生成启动容器的命令
 *
 * @param name - 容器名称
 * @returns Docker start 命令字符串
 */
export function startContainer(name: string): string {
  return `${CONTAINER_RUNTIME_BIN} start ${name}`;
}

/**
 * 生成版本号命令
 *
 * @returns container version 命令字符串
 */
export function versionContainer(): string {
  return `${CONTAINER_RUNTIME_BIN} --version`;
}

/**
 * 确保容器运行时正在运行
 *
 * 检查 Docker 是否可用，如果不可用则：
 * 1. 记录错误日志
 * 2. 输出详细的错误提示信息
 * 3. 抛出错误终止程序
 *
 * 常见失败原因：
 * - Docker 未安装
 * - Docker 守护进程未运行
 * - 当前用户没有 Docker 权限
 */
export function ensureContainerRuntimeRunning(): void {
  try {
    // 执行 docker info 命令检查 Docker 是否可用
    execSync(`${CONTAINER_RUNTIME_BIN} info`, {
      stdio: 'pipe',      // 不显示输出
      timeout: 10000,    // 10 秒超时
    });
    logger.debug('Container runtime already running');
  } catch (err) {
    logger.error({ err }, 'Failed to reach container runtime');

    // 输出详细的错误提示，帮助用户诊断问题
    console.error(
      '\n╔════════════════════════════════════════════════════════════════╗',
    );
    console.error(
      '║  FATAL: Container runtime failed to start                      ║',
    );
    console.error(
      '║                                                                ║',
    );
    console.error(
      '║  Agents cannot run without a container runtime. To fix:        ║',
    );
    console.error(
      '║  1. Ensure Docker is installed and running                   ║',
    );
    console.error(
      '║  2. Run: docker info                                          ║',
    );
    console.error(
      '║  3. Restart RClaw                                          ║',
    );
    console.error(
      '╚════════════════════════════════════════════════════════════════╝\n',
    );
    throw new Error('Container runtime is required but failed to start');
  }
}

/**
 * 清理孤立的 RClaw 容器
 *
 * 停止上次运行遗留的所有 RClaw 容器。
 * 这些容器可能是因为：
 * - 上次运行崩溃
 * - 被强制中断
 * - 程序未正常关闭
 *
 * 容器通过 --name 标志命名，格式为 rclaw-{群组名}-{时间戳}
 * 使用标签过滤器查找所有 RClaw 容器
 */
export function cleanupOrphans(): void {
  try {
    // 查找所有 RClaw 容器
    const output = execSync(
      `${CONTAINER_RUNTIME_BIN} ps --filter name=rclaw- --format '{{.Names}}'`,
      { stdio: ['pipe', 'pipe', 'pipe'], encoding: 'utf-8' },
    );

    // 解析输出（每行一个容器名）
    const orphans = output.trim().split('\n').filter(Boolean);

    // 停止每个孤立容器
    for (const name of orphans) {
      try {
        execSync(stopContainer(name), { stdio: 'pipe' });
      } catch {
        /* 容器可能已经停止，忽略错误 */
      }
    }

    if (orphans.length > 0) {
      logger.info(
        { count: orphans.length, names: orphans },
        'Stopped orphaned containers',
      );
    }
  } catch (err) {
    logger.warn({ err }, 'Failed to clean up orphaned containers');
  }
}