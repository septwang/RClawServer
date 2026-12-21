/**
 * ============================================================
 * modelService 的测试替身（只在测试里通过 vitest alias 使用）
 * ============================================================
 *
 * 真实 modelService 通过 IPC 文件与模型服务通信，会一直等响应文件出现
 * （这是它的既定设计：服务有健康检查与断点恢复，所以不需要超时）。
 * 测试容器里没有模型服务进程，于是这里给一个立即返回的替身，
 * 让"用到 embedding / vision 的工具"能被测到。
 *
 * 维度与 globalSetup 建的表一致（2048）。
 *
 * 可覆盖的返回值（给需要断言具体文案的用例用：
 * 例如 read_image 的 mask 脱敏路径要喂一段"含手机号"的 OCR 文本）：
 *
 *   globalThis.__MOCK_EMBED_VECTOR__ = [...]        // embed 返回的向量
 *   globalThis.__MOCK_VISION_RESULT__ = '...'       // vision 返回的文本
 *
 * 用例里记得 afterEach 删掉这两个全局，避免污染别的用例。
 * ============================================================
 */
const DIM = 2048;

export async function embed(_params) {
  const override = globalThis.__MOCK_EMBED_VECTOR__;
  return override ?? new Array(DIM).fill(0);
}

export async function vision(_params) {
  const override = globalThis.__MOCK_VISION_RESULT__;
  return override ?? 'mock-vision-caption';
}

export async function healthCheck() {
  return true;
}

export async function initModelService() {
  /* noop */
}
