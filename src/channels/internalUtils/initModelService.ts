/**
 * ============================================================
 * initModelService.ts - 模型服务初始化与健康检查
 * ============================================================
 * 
 * 职责：
 *   1. 检查 ModelIPCService 是否已在运行（健康检查）
 *   2. 如果未运行，启动两个子进程（同一二进制，不同 service-type）
 *   3. 确认服务就绪后返回
 * 
 * 架构（v2.0 单项目多进程）：
 *   - 单一项目 ModelIPCService，同一二进制，--service-type 区分进程：
 *     * --service-type embedding：只加载 Embedding 模型，处理 embed/create_agent/health
 *     * --service-type vision：只加载 Vision 模型，处理 vision
 *   - 两个进程独立，互不阻塞（vision 慢不拖累 embedding）
 * 
 * 二进制：
 *   - dist/model-ipc-service/model-ipc-service
 *   启动参数：--service-type embedding | vision
 * 
 * 目录结构：
 *   data/ipc/{agent}/embedding/{requests,responses}
 *   data/ipc/{agent}/vision/{requests,responses}
 * 
 * 在主程序启动时由 channels/index.ts 调用。
 * 确保向量服务在主程序的整个生命周期内可用。
 * 
 * ============================================================
 * 踩坑记录
 * ============================================================
 * 
 * 【坑1】健康检查请求必须原子写入
 *   之前用 writeFileSync 直接写请求文件，存在竞态风险：
 *   主程序写入请求文件的过程中，向量服务 worker 可能刚好扫描到
 *   这个文件并开始读取，读到不完整的 JSON 导致解析失败。
 *   虽然健康检查请求体很小（几十字节），但理论上存在这个窗口。
 *   
 *   解决方案：先写 .tmp 临时文件，写完后再 rename 到正式文件名。
 *   rename 是文件系统级别的原子操作，向量服务只会在 rename 完成后
 *   才能看到完整文件，中间状态完全不可见。
 */

import fs from 'fs';
import path from 'path';
import { spawn, ChildProcess } from 'child_process';
import { logger } from '../../logger.js';

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');

/** 向量服务子进程引用（用于退出时清理），按服务类型分别管理 */
const serviceProcesses: Record<string, ChildProcess | null> = {
  embedding: null,
  vision: null,
};

/** 服务类型列表 */
const SERVICE_TYPES = ['embedding', 'vision'] as const;
type ServiceType = typeof SERVICE_TYPES[number];

/** 服务二进制路径（单二进制，靠 --service-type 区分进程） */
const SERVICE_BINARY = path.join(process.cwd(), 'dist', 'model-ipc-service', 'model-ipc-service');

/**
 * 检查单个向量服务是否正常运行
 * 通过 IPC 文件通信发送 health 请求，等待响应。
 * 请求文件采用原子写入，先写 .tmp 再 rename，避免 worker 读到不完整文件。
 * 
 * @param serviceType - 服务类型：embedding / vision
 */
async function checkHealth(serviceType: ServiceType): Promise<boolean> {
  const healthDir = path.join(DATA_DIR, 'ipc', '_health_check');
  const requestDir = path.join(healthDir, serviceType, 'requests');
  const responseDir = path.join(healthDir, serviceType, 'responses');

  fs.mkdirSync(requestDir, { recursive: true });
  fs.mkdirSync(responseDir, { recursive: true });

  const requestId = `health-${serviceType}-${Date.now()}`;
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
          logger.info(`✅ ${serviceType} service almost ready`);
        } else {
          logger.error(`❌ ${serviceType} service error:` + JSON.stringify(response));
        }
        return ok;
      } catch (err) {
        logger.error(`❌ failed to parse ${serviceType} service response: ` + String(err));
        return false;
      }
    }
    await new Promise(r => setTimeout(r, 100));
  }

  logger.error(`❌ ${serviceType} service timeout, not started`);
  return false;
}

/**
 * 启动单个向量服务子进程
 * 
 * @param serviceType - 服务类型：embedding / vision
 * @returns 是否启动成功
 */
async function startService(serviceType: ServiceType): Promise<boolean> {
  logger.info(`🚀 starting ${serviceType} service... (${SERVICE_BINARY} --service-type ${serviceType})`);

  const proc = spawn(SERVICE_BINARY, ['--service-type', serviceType], { stdio: 'pipe' });
  serviceProcesses[serviceType] = proc;

  // 把子进程的 stderr 转发到主程序的 stderr
  if (proc.stderr) {
    proc.stderr.on('data', (data: Buffer) => {
      const text = data.toString();
      // 过滤掉 transformers 的 fast path 警告
      if (text.includes('The fast path is not available') || text.includes('Falling back to torch implementation')) {
        return;
      }
      // ★ 不要在这里加 [embedding] / [vision] 前缀 ★
      //   子进程每行都【自带标签】（ModelIPCService/utils/logger.py 的 _TAG
      //   → [EMBEDDING] / [VISION]），所以父进程再加一层是重复信息。
      //   更糟的是这里是【按 chunk】转发，一块数据可能含好几行 ——
      //   加前缀会变成「[embedding] [时间] INFO [EMBEDDING] …」：
      //     · 时间戳被挤到中间
      //     · 只有块首那行有前缀，同一块里其余行没有，看着很不一致
      //   （实测复现过：6 行挤在一块，只有第 1 行拿到前缀。）
      //   直接转发即可 —— 输出与单独跑
      //   `python3 main.py --service-type embedding` 完全一致。
      process.stderr.write(text);
    });
  }
  if (proc.stdout) {
    proc.stdout.on('data', (data: Buffer) => {
      process.stderr.write(data);
    });
  }
  // 进程异常退出时记录并清引用
  proc.on('exit', (code) => {
    logger.error(`⚠️ ${serviceType} service exited, code: ${code}`);
    serviceProcesses[serviceType] = null;
  });

  // spawn 后先等 15 秒再开始检查（模型加载需要时间）
  await new Promise(r => setTimeout(r, 15000));

  // 然后每 5 秒检查一次，最多 6 次（再加 30 秒）
  for (let i = 0; i < 6; i++) {
    const ok = await checkHealth(serviceType);
    if (ok) {
      logger.info(`✅ ${serviceType} service ready`);
      return true;
    }
    await new Promise(r => setTimeout(r, 5000));
  }

  logger.error(`❌ ${serviceType} service startup timeout`);
  return false;
}

/**
 * 初始化向量服务
 * 
 * 分别启动 EmbeddingIPCService 和 VisionIPCService 两个子进程。
 * 如果任一启动失败则退出主程序。
 */
export async function initModelService(): Promise<void> {
  logger.info('🚀 starting vector service...');

  // 1. 启动 embedding 进程（--service-type embedding）
  const embeddingOk = await startService('embedding');
  if (!embeddingOk) {
    logger.error('❌ failed to start embedding process');
    process.exit(1);
  }

  // 2. 启动 vision 进程（--service-type vision）
  const visionOk = await startService('vision');
  if (!visionOk) {
    logger.error('❌ failed to start vision process');
    process.exit(1);
  }

  logger.info('✅ all vector services ready');
}

/**
 * 停止向量服务子进程
 * 在主程序退出时调用
 */
export function stopModelService(): void {
  for (const serviceType of SERVICE_TYPES) {
    const proc = serviceProcesses[serviceType];
    if (proc) {
      proc.kill('SIGTERM');
      const timer = setTimeout(() => {
        if (proc && !proc.killed) {
          proc.kill('SIGKILL');
          logger.info(`⚠️ ${serviceType} service force terminated`);
        }
      }, 5000);
      proc.on('exit', () => {
        clearTimeout(timer);
        logger.info(`✅ ${serviceType} service stopped`);
      });
      serviceProcesses[serviceType] = null;
    }
  }
}
