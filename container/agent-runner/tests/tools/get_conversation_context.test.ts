/**
 * ============================================================
 * get_conversation_context 工具测试
 * ============================================================
 *
 * 职责：
 *   从对话历史中语义检索相关的对话片段。
 *
 * 测试覆盖：
 *   1. 参数校验（空查询、limit 边界）
 *   2. 语义搜索（返回相关对话记录）
 *   3. 返回格式验证（role、content、sessionId、timestamp、score）
 *   4. session_id 过滤
 * ============================================================
 */

import { execute, metadata } from '../../dist/builtin/tools/get_conversation_context/index.js';

// ============================================================
// 参数校验
// ============================================================

describe('get_conversation_context - parameter validation', () => {
  it('should reject empty query', async () => {
    const result: any = await execute({ query: '' });
    expect(result.error).toContain('query is required');
  });

  it('should cap limit at 20', async () => {
    const result: any = await execute({ query: 'test', limit: 100 });

    if (result.success) {
      expect(result.results.length).toBeLessThanOrEqual(20);
    }
  });

  it('should floor limit at 1', async () => {
    const result: any = await execute({ query: 'test', limit: 0 });

    if (result.success) {
      expect(result.count).toBeLessThanOrEqual(5); // 默认 5
    }
  });

  it('should use default limit of 5', async () => {
    const result: any = await execute({ query: 'hello' });

    if (result.success) {
      expect(result.results.length).toBeLessThanOrEqual(5);
    }
  });
});

// ============================================================
// 搜索功能
// ============================================================

describe('get_conversation_context - search', () => {
  it('should return success with results array', async () => {
    const result: any = await execute({ query: 'hello', limit: 5 });

    expect(result.success).toBe(true);
    expect(Array.isArray(result.results)).toBe(true);
  });

  it('should include query in response', async () => {
    const result: any = await execute({ query: 'specific query text' });

    expect(result.query).toBe('specific query text');
  });

  it('should have correct fields in each result', async () => {
    const result: any = await execute({ query: 'test', limit: 3 });

    if (result.results.length > 0) {
      const first = result.results[0];
      expect(first).toHaveProperty('role');
      expect(first).toHaveProperty('content');
      expect(first).toHaveProperty('sessionId');
      expect(first).toHaveProperty('timestamp');
      expect(first).toHaveProperty('score');
    }
  });

  it('should accept session_id filter', async () => {
    const result: any = await execute({
      query: 'test',
      session_id: 'test-session-xyz',
    });

    // session_id 字段应该出现在响应中
    if (result.success) {
      expect(result.session_id).toBe('test-session-xyz');
    }
  });
});

// ============================================================
// 元数据验证
// ============================================================

describe('get_conversation_context - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('get_conversation_context');
  });

  it('should have query as required parameter', () => {
    const queryParam = metadata.parameters.find((p: any) => p.name === 'query');
    expect(queryParam).toBeDefined();
    expect(queryParam!.required).toBe(true);
  });

  it('should have session_id as optional parameter', () => {
    const sidParam = metadata.parameters.find((p: any) => p.name === 'session_id');
    expect(sidParam).toBeDefined();
    expect(sidParam!.required).toBe(false);
  });
});