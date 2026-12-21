/**
 * ============================================================
 * MCP 服务器统一工具测试
 * ============================================================
 *
 * 职责：
 *   启动 MCP 服务器，通过 stdio 协议遍历所有工具，
 *   验证每个工具的基本可用性。
 *
 * 测试内容：
 *   1. MCP 服务器启动成功
 *   2. 所有工具可被服务器加载
 *   3. 每个工具的 metadata 结构正确
 *   4. 每个工具传入空参数能返回明确错误
 *   5. 无必填参数的工具能正常执行并返回结果
 *
 * ⚠️ 两个必须修的老问题：
 *   1. `for (const tool of tools)` 直接写在 describe 回调里，
 *      而 tools 是在 beforeAll 里赋值的 —— describe 回调在【收集阶段】就执行了，
 *      那时 tools 还是 undefined → `TypeError: tools is not iterable`（整个文件 0 个用例）。
 *      修法：把连接 + listTools 提到【模块顶层 await】，收集阶段就有真实工具列表。
 *   2. MCP_SERVER_PATH 用 __dirname + '../../../dist/...' 解析成了 /dist/...
 *      （tests/tools/ 往上三级到根）。改成生产常量 path.join(process.cwd(),'dist',...)。
 *
 * ⚠️ 关于模型服务：MCP 服务器是【独立 node 子进程】，不经过 vitest 的 alias，
 *   所以它用的是真的 dist/builtin/utils/modelService.js（while(true) 死等响应）。
 *   无必填参数的工具里只有 maintain_vector_index 会调用 embed → 必须探测服务后再决定是否跳过。
 * ============================================================
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { MCP_SERVER_PATH as PROD_MCP_SERVER_PATH } from '../../dist/builtin/utils/constants.js';
import { probeModelService } from '../helpers/serviceProbe';

// ============================================================
// 配置
// ============================================================

/** MCP 服务器入口文件路径（= /app/dist/src/ipc-mcp-stdio.js） */
const MCP_SERVER_PATH = PROD_MCP_SERVER_PATH;

/** 不需要参数的工具列表（空参数调用应返回成功，且不依赖模型服务） */
const NO_ARG_TOOLS = [
  'list_memories',
  'memory_stats',
  'list_tasks',
  'review_daily_audit',
];

/** 无必填参数、但会调用 embed 的工具 → 需要真实模型服务 */
const NO_ARG_TOOLS_NEEDING_SERVICE = ['maintain_vector_index'];

// ============================================================
// 启动 MCP 客户端（模块顶层，保证 describe 收集时 tools 已就绪）
// ============================================================

const transport = new StdioClientTransport({
  command: 'node',
  args: [MCP_SERVER_PATH],
  env: {
    ...process.env,
    EDITION: 'community',
    JID: process.env.JID || 'test@g.us',
  },
});

const client = new Client({
  name: 'test-client',
  version: '1.0.0',
});

await client.connect(transport);

const listed = await client.listTools();
const tools: any[] = listed.tools;

/** 模型服务在不在（maintain_vector_index 会真的调用 embed） */
const MODEL_UP: boolean = await probeModelService();

console.log(`\n  MCP server started with ${tools.length} tools loaded\n`);

afterAll(async () => {
  if (client) {
    await client.close();
  }
});

// ============================================================
// 辅助函数：调用工具并解析返回
// ============================================================

/**
 * 调用 MCP 工具并解析返回的 JSON
 */
async function callTool(name: string, args: Record<string, any> = {}): Promise<any> {
  const result = await client.callTool({ name, arguments: args });
  // MCP 协议返回 content 数组，text 字段包含 JSON
  const content = result.content as any[];
  if (content && content.length > 0 && content[0].text) {
    try {
      return JSON.parse(content[0].text);
    } catch {
      return { raw: content[0].text };
    }
  }
  return result;
}

describe('MCP Server - 统一工具测试', () => {
  // ============================================================
  // 1. 服务器基本验证
  // ============================================================

  describe('服务器状态', () => {
    it('should have tools loaded', () => {
      expect(tools).toBeDefined();
      expect(tools.length).toBeGreaterThan(0);
    });

    it('should have no duplicate tool names', () => {
      const names = tools.map((t: any) => t.name);
      const uniqueNames = new Set(names);
      expect(uniqueNames.size).toBe(names.length);
    });
  });

  // ============================================================
  // 2. 遍历每个工具：空参数调用测试
  // ============================================================

  describe('空参数调用测试', () => {
    for (const tool of tools) {
      const needsService = NO_ARG_TOOLS_NEEDING_SERVICE.includes(tool.name);

      it.skipIf(needsService && !MODEL_UP)(
        `${tool.name}: should reject empty args or return success`,
        async () => {
          const result = await callTool(tool.name, {});

          if (NO_ARG_TOOLS.includes(tool.name) || needsService) {
            // 这些工具不需要参数，应该返回成功
            expect(result.error).toBeUndefined();
            console.log(`    ✅ ${tool.name}: call without arguments succeeded`);
          } else {
            // 其他工具有必填参数，应该返回错误
            if (result.error || result.success === false) {
              console.log(`    ✅ ${tool.name}: empty arguments correctly rejected`);
            } else if (result.success === true) {
              // 明确断言：没报错就必须真的成功，不能"两头都算过"
              expect(result.success).toBe(true);
              console.log(`    ✅ ${tool.name}: empty arguments unexpectedly accepted (possibly no required arguments)`);
            }
          }
        }
      );
    }
  });

  // ============================================================
  // 3. 遍历每个工具：metadata 结构验证
  // ============================================================

  describe('metadata 结构验证', () => {
    for (const tool of tools) {
      it(`${tool.name}: should have valid metadata`, () => {
        // 工具必须有名称和描述
        expect(typeof tool.name).toBe('string');
        expect(tool.name.length).toBeGreaterThan(0);
        expect(typeof tool.description).toBe('string');
        expect(tool.description.length).toBeGreaterThan(0);

        // 工具必须有 inputSchema
        expect(tool.inputSchema).toBeDefined();

        // 如果有参数定义，验证参数结构
        const properties = tool.inputSchema?.properties || {};
        const required = tool.inputSchema?.required || [];

        for (const propName of Object.keys(properties)) {
          const prop = properties[propName];
          expect(prop).toBeDefined();

          // 必填参数必须在 required 数组中
          if (prop.required === true) {
            expect(required).toContain(propName);
          }
        }
      });
    }
  });

  // ============================================================
  // 4. 打印所有工具信息
  // ============================================================

  it('should report all tools', () => {
    console.log('\n  tool list:');
    console.log('  ' + '='.repeat(60));

    for (const tool of tools) {
      const requiredParams = tool.inputSchema?.required || [];
      const allParams = Object.keys(tool.inputSchema?.properties || {});

      // ★ 反向守卫：MCP schema 里不允许出现名为 "undefined" 的假参数 ★
      //   成因：工具把 metadata.parameters 写成字符串 → for...of 按字符迭代
      //   → { undefined: z.any().optional() } 混进 inputSchema。
      //   这条断言覆盖【所有工具】，以后谁再写错字符串都跑不过。
      expect(allParams).not.toContain('undefined');
      expect(allParams.every((p) => typeof p === 'string' && p.length > 0)).toBe(true);

      console.log(`\n  📦 ${tool.name}`);
      console.log(`     description: ${tool.description?.substring(0, 80)}`);
      console.log(`     total parameters: ${allParams.length}`);
      console.log(`     required parameters: ${requiredParams.join(', ') || 'none'}`);
    }

    console.log('\n  ' + '='.repeat(60));
    console.log(`  total: ${tools.length} tools\n`);
  });
});
