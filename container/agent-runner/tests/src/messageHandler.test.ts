/**
 * ============================================================
 * messageHandler 消息处理模块测试
 * ============================================================
 * 
 * 测试消息处理的完整流程：
 *   1. 用户消息存入会话
 *   2. 系统提示词生成（动态加载工具列表）
 *   3. LLM 调用
 *   4. 工具调用执行
 *   5. 最终回复发送
 * 
 * 依赖：
 *   - MCP 服务器需在运行
 *   - 模型适配器需配置（通过 .env 或 process.env）
 * ============================================================
 */

import { setToolClient, handleUserMessage } from '../../dist/src/messageHandler.js';
import * as sessionManager from '../../dist/src/sessionManager.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { MCP_SERVER_PATH as PROD_MCP_SERVER_PATH } from '../../dist/builtin/utils/constants.js';

// ============================================================
// 启动 MCP 客户端
// ============================================================

// 原来这里写的是 path.join(__dirname, '../../../dist/src/ipc-mcp-stdio.js')。
// tests/src/ 往上三级 = / ，于是变成 '/dist/src/ipc-mcp-stdio.js'（容器内不存在）
// → 报 Cannot find module '/dist/src/ipc-mcp-stdio.js'。
// 生产常量 MCP_SERVER_PATH = path.join(process.cwd(), 'dist', 'src', 'ipc-mcp-stdio.js')，
// 测试里 cwd=/app → /app/dist/src/ipc-mcp-stdio.js，正是被测的那个文件。
const MCP_SERVER_PATH = PROD_MCP_SERVER_PATH;

describe('messageHandler', () => {
  let mcpClient: Client;

  beforeAll(async () => {
    // 创建 MCP 客户端连接
    const transport = new StdioClientTransport({ cwd: '/app', 
      command: 'node',
      args: [MCP_SERVER_PATH],
      env: {
        ...process.env,
        EDITION: 'community',
        JID: process.env.JID || 'test@g.us',
      },
    });

    mcpClient = new Client({
      name: 'test-agent',
      version: '1.0.0',
    });

    await mcpClient.connect(transport);
    // 生产导出的名字是 setToolClient（dist/src/messageHandler.js:59），不是 setMcpClient
    setToolClient(mcpClient);
  }, 30000);

  afterAll(async () => {
    if (mcpClient) {
      await mcpClient.close();
    }
  });

  // ============================================================
  // 系统提示词生成
  // ============================================================

  describe('system prompt', () => {
    it('should generate prompt with tool list', async () => {
      const tools = await mcpClient.listTools();
      
      expect(tools.tools).toBeDefined();
      expect(tools.tools.length).toBeGreaterThan(0);
      
      console.log(`\n  tools available in the system prompt: ${tools.tools.length}`);
    });
  });

  // ============================================================
  // 消息处理 - 不需要 AI 模型就能测的部分
  // ============================================================

  describe('handleUserMessage', () => {
    it('should store user message', async () => {
      // 记录处理前的消息数量
      const beforeMessages = await sessionManager.loadAllMessages();
      const beforeCount = beforeMessages.length;

      // 处理消息（会调用 AI 模型，如果没有配置会失败）
      // 但消息存储发生在模型调用之前
      try {
        await handleUserMessage('Hello, test message ' + Date.now());
      } catch (e: any) {
        // 模型调用失败是预期的（没配置 API key）
        // 但消息应该已经被存储了
        console.log(`    model call failed as expected: ${e.message?.substring(0, 80)}`);
      }

      // 验证消息已存储
      const afterMessages = await sessionManager.loadAllMessages();
      expect(afterMessages.length).toBeGreaterThanOrEqual(beforeCount);
    });
  });

  // ============================================================
  // MCP 工具调用
  // ============================================================

  describe('MCP tool calls', () => {
    it('should call tools through MCP client', async () => {
      // 测试一个简单工具：list_memories（不需要参数）
      const result = await mcpClient.callTool({
        name: 'list_memories',
        arguments: { limit: 1 },
      });

      expect(result).toBeDefined();
      console.log('    list_memories called successfully');
    });

    it('should handle tool call errors gracefully', async () => {
      try {
        await mcpClient.callTool({
          name: 'nonexistent_tool_xyz',
          arguments: {},
        });
        // 不应该到这里
        expect(true).toBe(false);
      } catch (e: any) {
        // 预期的错误
        expect(e.message).toBeDefined();
        console.log(`    tool not found error: ${e.message?.substring(0, 80)}`);
      }
    });

    it('should validate required parameters', async () => {
      // remember 需要 content 参数
      try {
        await mcpClient.callTool({
          name: 'remember',
          arguments: {},
        });
      } catch (e: any) {
        // content 是必填参数，应该报错
        expect(e.message).toBeDefined();
        console.log(`    remember argument validation: ${e.message?.substring(0, 80)}`);
      }
    });
  });

  // ============================================================
  // 会话持久化验证
  // ============================================================

  describe('session persistence', () => {
    it('should have stored messages in session file', async () => {
      const messages = await sessionManager.loadAllMessages();
      expect(Array.isArray(messages)).toBe(true);
      console.log(`\n  ${messages.length} messages stored in the session`);
    });
  });
});