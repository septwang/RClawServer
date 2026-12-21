/**
 * ============================================================
 * skillManager 技能管理模块测试
 * ============================================================
 * 
 * 测试技能的扫描、解析和加载。
 * 
 * 技能目录：
 *   - 内置：dist/builtin/skills/
 *   - 用户：/workspace/group/plugins/skills/
 * 
 * 技能格式（SKILL.md）：
 *   ---
 *   name: skill-name
 *   description: 技能描述
 *   ---
 *   ## 执行步骤
 *   1. 步骤一
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import * as skillManager from '../../dist/src/skillManager.js';
import { WORKSPACE } from '../helpers/setup';

// ============================================================
// 创建测试技能
// ============================================================

function createTestSkill(name: string, description: string, steps: string[]): string {
  const skillDir = path.join(WORKSPACE, 'plugins', 'skills', name);
  if (!fs.existsSync(skillDir)) {
    fs.mkdirSync(skillDir, { recursive: true });
  }

  const stepsText = steps.map((s, i) => `${i + 1}. ${s}`).join('\n');
  const content = `---
name: ${name}
description: ${description}
---

## 执行步骤

${stepsText}
`;
  const skillMdPath = path.join(skillDir, 'SKILL.md');
  fs.writeFileSync(skillMdPath, content, 'utf-8');

  return skillDir;
}

// ============================================================
// getAllSkillsMetadata - 获取所有技能元数据
// ============================================================

describe('getAllSkillsMetadata', () => {
  it('should return array', () => {
    const skills = skillManager.getAllSkillsMetadata();
    expect(Array.isArray(skills)).toBe(true);
  });

  it('should detect newly created skill', () => {
    // 创建一个测试技能
    createTestSkill(
      'RW_test_scan',
      'Test skill for scanning',
      ['Step one', 'Step two', 'Step three']
    );

    const skills = skillManager.getAllSkillsMetadata();
    const testSkill = skills.find((s) => s.name === 'RW_test_scan');

    expect(testSkill).toBeDefined();
    expect(testSkill!.description).toBe('Test skill for scanning');
    expect(testSkill!.source).toBe('agent');
    expect(testSkill!.isAgentCreated).toBe(true);
  });

  it('should detect RW_ prefix as agent created', () => {
    createTestSkill('RW_custom', 'Custom agent skill', ['Do something']);

    const skills = skillManager.getAllSkillsMetadata();
    const customSkill = skills.find((s) => s.name === 'RW_custom');

    expect(customSkill).toBeDefined();
    expect(customSkill!.isAgentCreated).toBe(true);
  });
});

// ============================================================
// loadSkillContent - 加载技能完整内容
// ============================================================

describe('loadSkillContent', () => {
  beforeAll(() => {
    createTestSkill(
      'RW_load_test',
      'Skill for loading test',
      ['Load step 1', 'Load step 2']
    );
  });

  it('should return null for nonexistent skill', async () => {
    const result = await skillManager.loadSkillContent('nonexistent_skill_xyz');
    expect(result).toBeNull();
  });

  it('should load skill content', async () => {
    const result = await skillManager.loadSkillContent('RW_load_test');

    expect(result).not.toBeNull();
    expect(result!.content).toContain('Load step 1');
    expect(result!.content).toContain('Load step 2');
  });

  it('should return scripts array', async () => {
    const result = await skillManager.loadSkillContent('RW_load_test');

    expect(Array.isArray(result!.scripts)).toBe(true);
  });
});

// ============================================================
// 清理
// ============================================================

afterAll(() => {
  // 删除测试技能
  const skillsDir = path.join(WORKSPACE, 'plugins', 'skills');
  ['RW_test_scan', 'RW_custom', 'RW_load_test'].forEach((name) => {
    const dir = path.join(skillsDir, name);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});