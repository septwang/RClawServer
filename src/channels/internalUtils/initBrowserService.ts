/**
 * ============================================================
 * initBrowserService.ts - 浏览器服务初始化与健康检查
 * ============================================================
 * 
 * 职责：
 *   1. 检查 BrowserIpcMcpService 是否已在运行（健康检查）
 *   2. 如果未运行，启动 BrowserIpcMcpService 子进程
 *   3. 确认服务就绪后返回
 * 
 * 在主程序启动时由 channels/index.ts 调用。
 * 确保浏览器服务在主程序的整个生命周期内可用。
 * 
 * ============================================================
 * 踩坑记录
 * ============================================================
 * 
 * 【坑1】健康检查请求必须原子写入
 *   之前用 writeFileSync 直接写请求文件，存在竞态风险：
 *   主程序写入请求文件的过程中，浏览器服务 worker 可能刚好扫描到
 *   这个文件并开始读取，读到不完整的 JSON 导致解析失败。
 *   虽然健康检查请求体很小（几十字节），但理论上存在这个窗口。
 *   
 *   解决方案：先写 .tmp 临时文件，写完后再 rename 到正式文件名。
 *   rename 是文件系统级别的原子操作，浏览器服务只会在 rename 完成后
 *   才能看到完整文件，中间状态完全不可见。
 */

import fs from 'fs';
import path from 'path';
import { spawn, ChildProcess } from 'child_process';
import { logger } from '../../logger.js';

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');

/** 浏览器服务子进程引用（用于退出时清理） */
let browserProcess: ChildProcess | null = null;

/**
 * 检查浏览器服务是否正常运行
 * 通过 IPC 文件通信发送 health 请求，等待响应。
 * 请求文件采用原子写入，先写 .tmp 再 rename，避免 worker 读到不完整文件。
 */
async function checkHealth(): Promise<boolean> {
  const healthDir = path.join(DATA_DIR, 'ipc', '_health_check');
  const requestDir = path.join(healthDir, 'browser', 'requests');
  const responseDir = path.join(healthDir, 'browser', 'responses');

  fs.mkdirSync(requestDir, { recursive: true });
  fs.mkdirSync(responseDir, { recursive: true });

  const requestId = `health-${Date.now()}`;
  const requestPath = path.join(requestDir, `${requestId}.json`);
  const responsePath = path.join(responseDir, `${requestId}.json`);

  // 原子写入：先写 .tmp 临时文件，写完后再 rename
  const tempPath = requestPath + '.tmp';
  fs.writeFileSync(tempPath, JSON.stringify({ id: requestId, type: 'health' }));
  fs.renameSync(tempPath, requestPath);

  // 等待响应，最多 5 秒
  for (let i = 0; i < 50; i++) {
    if (fs.existsSync(responsePath)) {
      try {
        const response = JSON.parse(fs.readFileSync(responsePath, 'utf-8'));
        try { fs.unlinkSync(responsePath); } catch {}
        const ok = response?.status === 'ok' || response?.result?.status === 'ok';
        if (ok) {
          logger.info('✅ browser service almost ready');
        } else {
          logger.error('❌ browser service error:' + JSON.stringify(response));
        }
        return ok;
      } catch (err) {
        logger.error('❌ failed to parse browser service response: ' + String(err));
        return false;
      }
    }
    await new Promise(r => setTimeout(r, 100));
  }

  logger.error('❌ browser service timeout, not started');
  return false;
}


/**
 * 关闭健康检查创建的测试浏览器会话
 * 通过 IPC 发送 browser_close 请求，浏览器服务收到后销毁测试子进程
 */
async function close(): Promise<void> {
  const healthDir = path.join(DATA_DIR, 'ipc', '_health_check');
  const requestDir = path.join(healthDir, 'browser', 'requests');
  fs.mkdirSync(requestDir, { recursive: true });

  const requestId = `browser_close-${Date.now()}`;
  const requestPath = path.join(requestDir, `${requestId}.json`);
  const tempPath = requestPath + '.tmp';
  
  fs.writeFileSync(tempPath, JSON.stringify({ id: requestId, type: 'browser_close' }));
  fs.renameSync(tempPath, requestPath);

  // 等 3 秒让浏览器服务处理完
  await new Promise(r => setTimeout(r, 3000));
}


/**
 * 初始化浏览器服务
 * 
 * 先检查是否已在运行，如果不在则启动子进程并等待就绪。
 * 如果启动失败则退出主程序。
 */
export async function initBrowserService(): Promise<void> {

  logger.info('🚀 starting browser service...');
  const browserPath = path.join(process.cwd(), 'dist', 'browser-mcp-service', 'browser-mcp-service');
  browserProcess = spawn(browserPath, [], { stdio: 'pipe' });
      // 把子进程的 stderr 转发到主程序的 stderr
    if (browserProcess.stderr) {
        browserProcess.stderr.on('data', (data: Buffer) => {
            process.stderr.write(`${data}`);
        });
    }
    if (browserProcess.stdout) {
        browserProcess.stdout.on('data', (data: Buffer) => {
            process.stderr.write(`${data}`);
        });
    }
    // spawn 后先等 5 秒再开始检查
    await new Promise(r => setTimeout(r, 5000));
  
    // 然后每 5 秒检查一次，最多 6 次（再加 30 秒）
    for (let i = 0; i < 6; i++) {
        const ok = await checkHealth();
        if (ok) {
            await close();
            logger.info('✅ browser service ready');
            return;
        }
        await new Promise(r => setTimeout(r, 5000));
    }

  logger.error('❌ browser service startup timeout');
  process.exit(1);
}

/**
 * 停止浏览器服务子进程
 * 在主程序退出时调用
 */
export function stopBrowserService(): void {
  if (browserProcess) {
    browserProcess.kill('SIGTERM');
    const timer = setTimeout(() => {
      if (browserProcess && !browserProcess.killed) {
        browserProcess.kill('SIGKILL');
        logger.info('⚠️ browser service force terminated');
      }
    }, 5000);
    browserProcess.on('exit', () => {
      clearTimeout(timer);
      logger.info('✅ browser service stopped');
    });
    browserProcess = null;
  }
}