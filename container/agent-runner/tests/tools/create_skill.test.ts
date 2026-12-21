/**
 * ============================================================
 * create_skill 工具测试
 * ============================================================
 *
 * 职责：
 *   创建新的 Agent Skill，自动添加 RW_ 前缀，写入文件系统并向量化入库。
 *
 * 测试覆盖：
 *   1. 参数校验（空 name、空 description、空 steps）
 *   2. 名称格式校验（只允许字母数字下划线连字符）
 *   3. RW_ 前缀自动添加
 *   4. 已存在检测
 *   5. 脚本创建
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { execute, metadata } from '../../dist/builtin/tools/create_skill/index.js';
import { WORKSPACE } from '../helpers/setup';

const SKILLS_DIR = path.join(WORKSPACE, 'plugins', 'skills');

// ============================================================
// 参数校验
// ============================================================

describe('create_skill - parameter validation', () => {
  it('should reject empty name', async () => {
    const result: any = await execute({
      overview: 'Test overview',
      use_cases: ['Test use case'],
      name: '',
      description: 'A test skill',
      steps: ['Step 1'],
    });
    expect(result.error).toContain('name is required');
  });

  it('should reject empty description', async () => {
    const result: any = await execute({
      overview: 'Test overview',
      use_cases: ['Test use case'],
      name: 'test-skill',
      description: '',
      steps: ['Step 1'],
    });
    expect(result.error).toContain('description is required');
  });

  it('should reject empty steps', async () => {
    const result: any = await execute({
      overview: 'Test overview',
      use_cases: ['Test use case'],
      name: 'test-skill',
      description: 'A test skill',
      steps: [],
    });
    expect(result.error).toContain('steps are required');
  });

  it('should reject invalid name characters', async () => {
    const result: any = await execute({
      overview: 'Test overview',
      use_cases: ['Test use case'],
      name: 'test skill with spaces!',
      description: 'Invalid name',
      steps: ['Step 1'],
    });
    expect(result.error).toContain('Invalid skill name');
  });

  it('should accept valid name formats', async () => {
    // 这些测试会真正创建技能，使用唯一名称避免冲突
    const validNames = [
      'test_skill_' + Date.now(),
      'my-skill-' + Date.now(),
      'TestSkill' + Date.now(),
    ];

    for (const name of validNames) {
      const result: any = await execute({
      overview: 'Test overview',
      use_cases: ['Test use case'],
        name,
        description: 'Valid name test',
        steps: ['Step 1'],
      });

      // 成功创建或名称已存在都算通过格式校验
      if (result.error) {
        expect(result.error).not.toContain('Invalid skill name');
      }
    }
  });
});

// ============================================================
// RW_ 前缀
// ============================================================

describe('create_skill - RW_ prefix', () => {
  it('should auto-add RW_ prefix', async () => {
    const skillName = 'auto_prefix_test_' + Date.now();

    const result: any = await execute({
      overview: 'Test overview',
      use_cases: ['Test use case'],
      name: skillName,
      description: 'Auto prefix test',
      steps: ['Step 1', 'Step 2'],
    });

    expect(result.skill_name).toBe('RW_' + skillName);
    expect(result.original_name).toBe(skillName);

    // 清理
    const skillDir = path.join(SKILLS_DIR, 'RW_' + skillName);
    if (fs.existsSync(skillDir)) {
      fs.rmSync(skillDir, { recursive: true, force: true });
    }
  });

  it('should keep existing RW_ prefix', async () => {
    const skillName = 'RW_keep_prefix_' + Date.now();

    const result: any = await execute({
      overview: 'Test overview',
      use_cases: ['Test use case'],
      name: skillName,
      description: 'Keep prefix test',
      steps: ['Step 1'],
    });

    expect(result.skill_name).toBe(skillName);

    // 清理
    const skillDir = path.join(SKILLS_DIR, skillName);
    if (fs.existsSync(skillDir)) {
      fs.rmSync(skillDir, { recursive: true, force: true });
    }
  });
});

// ============================================================
// 技能创建
// ============================================================

describe('create_skill - skill creation', () => {
  const skillName = 'RW_create_test_' + Date.now();

  afterAll(() => {
    const skillDir = path.join(SKILLS_DIR, skillName);
    if (fs.existsSync(skillDir)) {
      fs.rmSync(skillDir, { recursive: true, force: true });
    }
  });

  it('should create skill directory and SKILL.md', async () => {
    const result: any = await execute({
      overview: 'Test overview',
      use_cases: ['Test use case'],
      name: skillName,
      description: 'Test skill for creation verification',
      steps: ['Initialize', 'Execute', 'Finalize'],
    });

    expect(result.success).toBe(true);

    // 验证目录被创建
    const skillDir = path.join(SKILLS_DIR, skillName);
    expect(fs.existsSync(skillDir)).toBe(true);

    // 验证 SKILL.md 存在
    const skillMdPath = path.join(skillDir, 'SKILL.md');
    expect(fs.existsSync(skillMdPath)).toBe(true);

    // 验证内容
    const content = fs.readFileSync(skillMdPath, 'utf-8');
    expect(content).toContain('Initialize');
    expect(content).toContain('Execute');
    expect(content).toContain('Finalize');
  });

  it('should include scripts when provided', async () => {
    const scriptSkillName = 'RW_script_test_' + Date.now();

    const result: any = await execute({
      overview: 'Test overview',
      use_cases: ['Test use case'],
      name: scriptSkillName,
      description: 'Skill with scripts',
      steps: ['Run script'],
      scripts: [
        { name: 'setup.sh', content: '#!/bin/bash\necho setup' },
        { name: 'teardown.sh', content: '#!/bin/bash\necho teardown' },
      ],
    });

    expect(result.success).toBe(true);
    expect(result.has_scripts).toBe(true);
    expect(result.script_count).toBe(2);

    // 验证脚本文件被创建
    const scriptDir = path.join(SKILLS_DIR, scriptSkillName, 'scripts');
    expect(fs.existsSync(path.join(scriptDir, 'setup.sh'))).toBe(true);
    expect(fs.existsSync(path.join(scriptDir, 'teardown.sh'))).toBe(true);

    // 清理
    fs.rmSync(path.join(SKILLS_DIR, scriptSkillName), { recursive: true, force: true });
  });

  it('should reject duplicate skill name', async () => {
    const result: any = await execute({
      overview: 'Test overview',
      use_cases: ['Test use case'],
      name: skillName,
      description: 'Attempt duplicate',
      steps: ['Step'],
    });

    expect(result.error).toContain('already exists');
  });

  it('should reject skill name exceeding 64 characters', async () => {
    const longName = 'a'.repeat(65);

    const result: any = await execute({
      overview: 'Test overview',
      use_cases: ['Test use case'],
      name: longName,
      description: 'Too long name',
      steps: ['Step'],
    });

    expect(result.error).toContain('too long');
  });
});

// ============================================================
// 元数据
// ============================================================

describe('create_skill - metadata', () => {
  it('should have correct name', () => {
    expect(metadata.name).toBe('create_skill');
  });

  it('should have name, description, overview, use_cases, steps as required', () => {
    // 生产契约现在多了两个必填参数（dist/builtin/tools/create_skill/index.js:18-33）
    for (const n of ['name', 'description', 'overview', 'use_cases', 'steps']) {
      const param = metadata.parameters.find((p: any) => p.name === n);
      expect(param, `missing parameter: ${n}`).toBeDefined();
      expect(param!.required).toBe(true);
    }
  });

  it('should have scripts as optional', () => {
    const param = metadata.parameters.find((p: any) => p.name === 'scripts');
    expect(param).toBeDefined();
    expect(param!.required).toBe(false);
  });
});