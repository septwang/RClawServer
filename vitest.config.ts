import { defineConfig } from 'vitest/config';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

/**
 * ============================================================
 * vitest.config.ts - 服务端测试配置
 * ============================================================
 *
 * ★ 为什么要显式写 include ★
 *   默认 include 是 "**\/*.{test,spec}.?(c|m)[jt]s?(x)"，会把
 *   container/agent-runner/tests/** 也扫进来。那是【另一个工程】：
 *   它没有测试脚本、也没装 vitest（用的是 describe/jest 全局），
 *   被扫进来就整片报 "describe is not defined" / "jest is not defined"。
 *   这里只收服务端自己的测试（src/ 下），子工程要跑就进它自己目录跑。
 *
 * 全局：不开（globals: false）
 *   测试文件自己 `import { describe, it, expect, vi } from 'vitest'` ——
 *   之前有文件忘了 import beforeEach/afterEach 就是这个问题，
 *   保持显式导入能立刻在类型检查/运行时暴露出来。
 */
// ★ 让整套测试都在【临时目录 + 测试端口】里跑 ★
//   理由：config.ts 的 store/ groups/ data/ 支持 env 覆盖后，
//   这里统一指到 os.tmpdir() 下的独立目录 —— 测试永远不会写真实数据，
//   也不会跟正在运行的服务抢 3001/3004。
const RUNTIME_DIR = path.join(os.tmpdir(), `rclaw-vitest-${process.pid}`);

// 测试用的 .env：一个固定的 JWT_SECRET（所有测试共用，且与仓库那份无关）
try {
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  fs.writeFileSync(path.join(RUNTIME_DIR, '.env'), 'JWT_SECRET=vitest-fixed-secret\n');
} catch (e) {
  console.warn('[vitest] failed to write temp .env:', e);
}

// 测试期间【不要开隧道】：写一份"两个都关"的配置到临时目录
// （默认配置是 lanEnabled: true，会去 listen 0.0.0.0:3000 → 跟正在跑的服务撞端口）
try {
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  fs.writeFileSync(
    path.join(RUNTIME_DIR, 'config.json'),
    JSON.stringify({ lanEnabled: false, cloudEnabled: false }, null, 2),
  );
} catch (e) {
  console.warn('[vitest] failed to write temp tunnel config:', e);
}

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    globals: false,
    env: {
      STORE_DIR: path.join(RUNTIME_DIR, 'store'),
      GROUPS_DIR: path.join(RUNTIME_DIR, 'groups'),
      DATA_DIR: path.join(RUNTIME_DIR, 'data'),
      // 测试实例的端口（避开 3001/3004）
      // ★ 用随机段而不是 pid 取模 ★：vitest 是多 worker 并行跑测试文件的，
      //   pid 取模会让两个 worker 撞到同一个端口 → 偶发 EADDRINUSE（踩过）。
      HTTP_INTERNAL_PORT: String(39000 + Math.floor(Math.random() * 2000)),
      WS_INTERNAL_PORT: String(41000 + Math.floor(Math.random() * 2000)),
      TUNNEL_EXTERNAL_PORT: String(43000 + Math.floor(Math.random() * 2000)),
      // 隧道配置也放临时目录（默认 <cwd>/config.json 会写到仓库里）
      CONFIG_PATH: path.join(RUNTIME_DIR, 'config.json'),
      // .env 也放临时目录：否则并行跑的 jwtSecret.test.ts 会临时改动/删除
      // 仓库那份 .env，别的测试正好验 JWT 就会莫名 401（踩过）
      ENV_PATH: path.join(RUNTIME_DIR, '.env'),
      // 固定 JWT_SECRET：所有测试共用同一个密钥，token 校验不受 .env 文件
      // 被并行测试删改的影响（这是之前偶发 401 的根因）
      JWT_SECRET: 'vitest-fixed-secret',
    },
  },
});
