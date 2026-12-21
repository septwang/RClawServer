import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * ============================================================
 * agent-runner（容器内）测试配置 —— 只动测试侧，不动生产代码
 * ============================================================
 *
 * 这批测试测的是【构建产物】dist/builtin/**（历史如此），所以跑之前要 npm run build。
 *
 * · globals: true  —— 测试用 describe/it/expect/vi 全局（老 vitest 风格）
 * · globalSetup    —— 仓库原有的夹具：建 /workspace 目录 + 建 LanceDB 各表
 * · alias          —— 把 IPC 客户端 modelService 换成测试替身：
 *                     真实实现会等模型服务写响应文件（这是它的设计，不带超时），
 *                     而测试容器里没有模型服务 → 不替换会一直等到测试超时。
 *                     只是【测试侧】替换，生产代码与 dist 都不动。
 * ============================================================
 */
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    globals: true,
    environment: 'node',
    testTimeout: 30000,
    hookTimeout: 30000,
    globalSetup: ['tests/helpers/globalSetup.ts'],
    globalTeardown: ['tests/helpers/globalTeardown.ts'],
    alias: [
      {
        // ⚠️ 必须精确匹配【生产代码】内部的相对引用写法，不能图省事写成
        //    /utils\/modelService\.js$/ —— 那会把 tests/utils/modelService.test.ts
        //    的被测对象本身也替换成替身（变成"在测替身"，参数校验断言全错）。
        //
        // 生产代码里只有两种引用方式（grep dist/ 得到，共 18 处）：
        //   '../../utils/modelService.js'  × 17  （dist/builtin/tools/*/、dist/builtin/models/*）
        //   './modelService.js'            ×  1  （dist/builtin/utils/conversation.js）
        // 测试文件引用的是 '../../dist/builtin/utils/modelService.js'，不匹配 → 拿到真模块。
        find: /^(?:\.\.\/\.\.\/utils|\.)\/modelService\.js$/,
        replacement: path.join(here, 'tests/helpers/mockModelService.mjs'),
      },
    ],
  },
});
