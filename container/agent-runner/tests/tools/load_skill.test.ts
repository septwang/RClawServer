/**
 * ============================================================
 * load_skill 工具测试
 * ============================================================
 *
 * 职责：
 *   根据技能名称加载技能的完整内容（SKILL.md + 脚本列表）。
 *
 * 测试覆盖：
 *   1. 参数校验（空 name、路径遍历）
 *   2. 加载存在的技能
 *   3. 加载不存在的技能
 *   4. 返回格式验证（content、scripts、scriptCount）
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { execute, metadata } from '../../dist/builtin/tools/load_skill/index.js';
import { WORKSPACE } from '../helpers/setup';

// ============================================================
// 准备测试技能
// ============================================================

function createTestSkill(name: string, steps: string[]): void {
  const skillDir = path.join(WORKSPACE, 'plugins', 'skills', name);
  if (!fs.existsSync(skillDir)) {
    fs.mkdirSync(skillDir, { recursive: true });
  }

  const stepsText = steps.map((s, i) => `${i + 1}. ${s}`).join('\n');
  const content = `---
name: ${name}
description: Test skill for loading
---

## 执行步骤

${stepsText}
`;

  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), content, 'utf-8');

  // 创建 scripts 目录和示例脚本
  const scriptsDir = path.join(skillDir, 'scripts');
  if (!fs.existsSync(scriptsDir)) {
    fs.mkdirSync(scriptsDir, { recursive: true });
  }
  fs.writeFileSync(path.join(scriptsDir, 'run.sh'), '#!/bin/bash\necho "test"', 'utf-8');
}

describe('load_skill', () => {
  beforeAll(() => {
    createTestSkill('RW_load_test_skill', [
      '初始化环境',
      '执行任务',
      '清理资源',
    ]);
  });

  afterAll(() => {
    const skillDir = path.join(WORKSPACE, 'plugins', 'skills', 'RW_load_test_skill');
    if (fs.existsSync(skillDir)) {
      fs.rmSync(skillDir, { recursive: true, force: true });
    }
  });

  // ==========================================================
  // 参数校验
  // ==========================================================

  describe('parameter validation', () => {
    it('should reject empty name', async () => {
      const result: any = await execute({ name: '' });
      expect(result.error).toContain('name is required');
    });

    it('should prevent path traversal', async () => {
      const result: any = await execute({ name: '../etc/skill' });
      expect(result.error).toContain('path traversal');
    });

    it('should reject names with slashes', async () => {
      const result: any = await execute({ name: 'a/b' });
      expect(result.error).toContain('path traversal');
    });
  });

  // ==========================================================
  // 加载技能
  // ==========================================================

  describe('loading', () => {
    it('should load existing skill', async () => {
      const result: any = await execute({ name: 'RW_load_test_skill' });

      expect(result.success).toBe(true);
      expect(result.name).toBe('RW_load_test_skill');
      expect(result.content).toContain('初始化环境');
      expect(result.content).toContain('执行步骤');
    });

    it('should include scripts list', async () => {
      const result: any = await execute({ name: 'RW_load_test_skill' });

      expect(Array.isArray(result.scripts)).toBe(true);
      expect(result.scriptCount).toBe(result.scripts.length);
      expect(result.scripts.length).toBeGreaterThanOrEqual(1);
    });

    it('should return error for nonexistent skill', async () => {
      const result: any = await execute({ name: 'nonexistent_skill_xyz' });

      // 生产文案（dist/builtin/tools/load_skill/index.js）现在是英文
      expect(result.error).toContain('Failed to load skill');
    });
  });

  // ==========================================================
  // 元数据
  // ==========================================================

  describe('metadata', () => {
    it('should have correct name', () => {
      expect(metadata.name).toBe('load_skill');
    });

    it('should have name as required parameter', () => {
      const param = metadata.parameters.find((p: any) => p.name === 'name');
      expect(param).toBeDefined();
      expect(param!.required).toBe(true);
    });
  });
});