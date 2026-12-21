/**
 * ============================================================
 * 外部服务可用性探测（测试侧夹具）
 * ============================================================
 *
 * 有些被测代码是【文件系统 IPC 客户端】，它的设计就是"发请求 → 死等响应文件"，
 * 只有真的跑了对应服务（模型服务 / BrowserIpcMcpService）才会返回：
 *
 *   · dist/builtin/utils/modelService.js     → waitForResponse()  while(true) 没有超时
 *   · dist/builtin/utils/browserService.js   → waitForResponse() 60s 超时
 *
 * 容器里默认【没有】这些服务。所以这类用例不能假装通过、也不能删掉：
 * 这里的做法是发一个和生产同一格式的 health 请求，短超时等响应：
 *   · 服务在 → 返回 true → 用例真跑
 *   · 服务不在 → 返回 false → 用例 skipIf 跳过，跳过原因是明确的
 *
 * 注意：探测请求格式必须和生产代码完全一致，否则"服务在"也会探不到。
 *   modelService:      { id, type: 'health' }              → embedding/requests
 *   browserService:    { id, type, session_id, ...params } → browser/requests
 * 响应文件出现在对应的 responses 目录（内容由服务写）。
 *
 * ============================================================
 */

import fs from 'fs-extra';
import path from 'path';
import { IPC_DIR } from './setup';

function rid(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 通用的"写请求 → 等响应文件"探测。
 * @param channel  requests/responses 所在子目录，例如 'embedding' 或 'browser'
 */
async function probe(
  channel: string,
  request: Record<string, unknown>,
  waitMs: number
): Promise<boolean> {
  const requestsDir = path.join(IPC_DIR, channel, 'requests');
  const responsesDir = path.join(IPC_DIR, channel, 'responses');
  await fs.ensureDir(requestsDir);
  await fs.ensureDir(responsesDir);

  const id = String(request.id);
  const requestPath = path.join(requestsDir, `${id}.json`);
  const responsePath = path.join(responsesDir, `${id}.json`);

  // 先清掉可能残留的响应
  await fs.remove(responsePath).catch(() => undefined);
  await fs.writeJson(requestPath, request, { spaces: 2 });

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (await fs.pathExists(responsePath)) {
      await fs.remove(responsePath).catch(() => undefined);
      await fs.remove(requestPath).catch(() => undefined);
      return true;
    }
    await sleep(100);
  }
  // 服务不在：把自己发的请求清掉，别给别的测试留垃圾
  await fs.remove(requestPath).catch(() => undefined);
  return false;
}

/** 模型服务（embedding/vision IPC）是否在跑 */
export async function probeModelService(waitMs = 2000): Promise<boolean> {
  return probe('embedding', { id: rid('health'), type: 'health' }, waitMs);
}

/** BrowserIpcMcpService 是否在跑 */
export async function probeBrowserService(waitMs = 2000): Promise<boolean> {
  return probe(
    'browser',
    { id: rid('health'), type: 'health', session_id: '' },
    waitMs
  );
}
