/**
 * ============================================================
 * ipc-mcp-stdio MCP 服务器集成测试
 * ============================================================
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import path from 'path';

const MCP_SERVER_PATH = path.join(__dirname, '../../dist/src/ipc-mcp-stdio.js');

describe('MCP Server', () => {
  let client: Client;
  let tools: any[];

  beforeAll(async () => {
    const transport = new StdioClientTransport({
      command: 'node',
      args: [MCP_SERVER_PATH],
      cwd: '/app',
      env: { ...process.env, EDITION: 'community' },
    });
    client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(transport);
    const result = await client.listTools();
    tools = result.tools;
  }, 30000);

  afterAll(async () => { await client.close(); });

  it('should load tools', () => { expect(tools.length).toBeGreaterThan(0); });

  it('should have no duplicates', () => {
    const names = tools.map((t: any) => t.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('should have valid metadata', () => {
    for (const tool of tools) {
      expect(typeof tool.name).toBe('string');
      expect(typeof tool.description).toBe('string');
      expect(tool.inputSchema).toBeDefined();
    }
  });

  it('should report tools', () => {
    tools.forEach((t: any) => console.log(`  ${t.name}`));
  });
});
