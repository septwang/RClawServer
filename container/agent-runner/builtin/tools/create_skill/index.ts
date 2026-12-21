/**
 * ============================================================
 * create_skill 工具 - 创建新 Skill
 * ============================================================
 * 
 * 职责：
 *   把 Skill 写入文件系统并向量化入库。
 *   只做这一件事，不验证、不执行、不加载。
 * 
 * 内部步骤：
 *   1. 自动添加 RW_ 前缀（Agent 自创 Skill 标识）
 *   2. 创建目录 plugins/skills/{actualName}/
 *   3. 写入 SKILL.md（包含 name、description、overview、use_cases）
 *   4. 写入脚本（可选，仅支持 .js 和 .sh）
 *   5. 读取 SKILL.md
 *   6. 向量化
 *   7. 写入 LanceDB 的 skills 表
 * 
 * 安全校验：
 *   - name 只能包含字母、数字、下划线、连字符
 *   - SKILL.md 不超过 100KB
 *   - 单个脚本不超过 1MB
 *   - 脚本只允许 .js 或 .sh 扩展名
 *   - 任何步骤失败都会自动清理已创建的目录
 * 
 * 命名约定：
 *   - Agent 自创的 Skill 自动添加 RW_ 前缀
 *   - skillManager 识别 RW_ 前缀，跳过签名验证
 * ============================================================
 */

import fs from 'fs-extra';
import path from 'path';
import * as lancedb from '@lancedb/lancedb';
import { embed } from '../../utils/modelService.js';
import { LANCE_DB_PATH, AGENT_SKILLS_DIR } from '../../utils/constants.js';
import { info, error } from '../../utils/logger.js';

// ============================================================
// 类型定义
// ============================================================

/**
 * create_skill 工具的输入参数
 */
interface CreateSkillParams {
  /** Skill 名称（用户指定的原始名称，会自动添加 RW_ 前缀） */
  name: string;
  /** Skill 描述，用于语义检索 */
  description: string;
  /** Skill 概述，详细说明技能能做什么 */
  overview: string;
  /** 使用场景列表 */
  use_cases: string[];
  /** 执行步骤列表 */
  steps: string[];
  /** 可选的脚本文件，仅支持 .js 和 .sh */
  scripts?: Array<{ name: string; content: string }>;
}

// ============================================================
// 主执行函数
// ============================================================

/**
 * create_skill 工具的执行函数
 * 
 * @param args - 包含 name、description、overview、use_cases、steps、scripts 的参数对象
 * @returns 执行结果，包含实际的 Skill 名称和路径
 */
export async function execute(args: CreateSkillParams) {
  const { name, description, overview, use_cases, steps, scripts } = args;
  
  // ============================================================
  // 1. 参数校验
  // ============================================================
  if (!name || name.trim() === '') {
    return { error: 'name is required and cannot be empty' };
  }
  if (!description || description.trim() === '') {
    return { error: 'description is required and cannot be empty' };
  }
  if (!overview || overview.trim() === '') {
    return { error: 'overview is required and cannot be empty' };
  }
  if (!use_cases || use_cases.length === 0) {
    return { error: 'use_cases are required and cannot be empty' };
  }
  if (!steps || steps.length === 0) {
    return { error: 'steps are required and cannot be empty' };
  }
  
  // 安全检查：name 只能包含字母、数字、下划线、连字符
  if (!/^[a-zA-Z0-9_-]+$/.test(name.trim())) {
    return { 
      error: 'Invalid skill name: only letters, numbers, underscore, and hyphen allowed' 
    };
  }
  
  // ============================================================
  // 2. 自动添加 RW_ 前缀（Agent 自创 Skill 标识）
  // ============================================================
  // skillManager 通过 RW_ 前缀识别 Agent 自创的 Skill，跳过签名验证
  const actualName = name.trim().startsWith('RW_') 
    ? name.trim() 
    : `RW_${name.trim()}`;
  
  // 检查完整名称长度
  if (actualName.length > 64) {
    return { 
      error: 'Skill name too long (max 64 characters after adding RW_ prefix)' 
    };
  }
  
  info(`[create_skill] Original name: ${name.trim()}, actual name: ${actualName}`);
  
  // ============================================================
  // 用于清理的变量（在外层声明，便于 catch 块访问）
  // ============================================================
  let skillDir = '';
  
  try {
    // ============================================================
    // 3. 创建目录
    // ============================================================
    skillDir = path.join(AGENT_SKILLS_DIR, actualName);
    
    // 检查是否已存在
    if (fs.existsSync(skillDir)) {
      return { 
        error: `Skill "${actualName}" already exists. Please use a different name or delete the existing skill first.` 
      };
    }
    
    fs.ensureDirSync(skillDir);
    info(`[create_skill] Create directory: ${skillDir}`);
    
    // ============================================================
    // 4. 写入 SKILL.md（包含 overview 和 use_cases）
    // ============================================================
    // 构建 use_cases 的 YAML 数组格式
    const useCasesYaml = use_cases.map(uc => `  - ${uc.trim()}`).join('\n');
    
    const skillContent = `---
name: ${actualName}
description: ${description.trim()}
overview: ${overview.trim()}
use_cases:
${useCasesYaml}
---

## 执行步骤

${steps.map((s, i) => `${i + 1}. ${s.trim()}`).join('\n')}
`;
    
    // 检查文件大小
    if (skillContent.length > 100 * 1024) {
      throw new Error('SKILL.md exceeds 100KB limit');
    }
    
    const skillMdPath = path.join(skillDir, 'SKILL.md');
    fs.writeFileSync(skillMdPath, skillContent, 'utf-8');
    info(`[create_skill] Write SKILL.md (${skillContent.length} characters)`);
    
    // ============================================================
    // 5. 写入脚本（可选，仅支持 .js 和 .sh）
    // ============================================================
    let scriptCount = 0;
    const skippedScripts: string[] = [];
    
    if (scripts && scripts.length > 0) {
      const scriptsDir = path.join(skillDir, 'scripts');
      fs.ensureDirSync(scriptsDir);
      
      for (const s of scripts) {
        if (!s.name || !s.content) continue;
        
        // 安全检查：脚本名不能包含路径遍历
        if (s.name.includes('..') || s.name.includes('/') || s.name.includes('\\')) {
          info(`[create_skill] Skip illegal script name: ${s.name}`);
          skippedScripts.push(`${s.name} (illegal name)`);
          continue;
        }
        
        // 检查脚本类型：只允许 .js 和 .sh
        const ext = path.extname(s.name).toLowerCase();
        if (ext !== '.js' && ext !== '.sh') {
          info(`[create_skill] Skip non-JS/non-SH script: ${s.name} (only .js and .sh are supported)`);
          skippedScripts.push(`${s.name} (only .js and .sh are supported)`);
          continue;
        }
        
        // 检查脚本大小
        if (s.content.length > 1 * 1024 * 1024) {
          info(`[create_skill] Script exceeds 1MB, skipping: ${s.name}`);
          skippedScripts.push(`${s.name} (exceeds 1MB)`);
          continue;
        }
        
        const scriptPath = path.join(scriptsDir, s.name);
        fs.writeFileSync(scriptPath, s.content, 'utf-8');
        fs.chmodSync(scriptPath, 0o755);  // 赋予执行权限
        scriptCount++;
        info(`[create_skill] Write script: ${s.name}`);
      }
    }
    
    // ============================================================
    // 6. 读取 SKILL.md 用于向量化
    // ============================================================
    const content = fs.readFileSync(skillMdPath, 'utf-8');
    
    // ============================================================
    // 7. 向量化
    // ============================================================
    // 只向量化 name + description，用于语义检索匹配
    let vectorText: string;
    if (description && description.trim() && description.trim() !== 'No description') {
      vectorText = `${actualName} ${description.trim()}`;
    } else {
      vectorText = `${actualName} ${content.slice(0, 200)}`;
    }

    const vector = await embed({
      contents: [{ type: 'text', value: vectorText }],
      instruction: 'For semantic storage and retrieval of Agent skills'
    });
    
    info(`[create_skill] Vectorization completed, dimension: ${vector.length}`);
    
    // ============================================================
    // 8. 写入 LanceDB 的 skills 表
    // ============================================================
    const db = await lancedb.connect(LANCE_DB_PATH);
    
    // 检查表是否存在
    const tableNames = await db.tableNames();
    if (!tableNames.includes('skills')) {
      throw new Error('skills table not found. Please initialize the database first.');
    }
    
    const table = await db.openTable('skills');
    
    // 检查是否已存在且内容相同
    const existing = await table.query()
      .where(`name = '${actualName}'`)
      .limit(1)
      .toArray();

    if (existing.length > 0 && existing[0].content === content) {
      return {
        success: true,
        skill_name: actualName,
        message: `Skill "${actualName}" already exists and the content is the same, skipping update.`
      };
    }
    
    const now = Date.now();
    await table.mergeInsert('name')
      .whenMatchedUpdateAll()
      .whenNotMatchedInsertAll()
      .execute([{
        name: actualName,
        description: description.trim(),
        content: content,
        vector: vector,
        created_at: now,
        updated_at: now
      }]);
    
    info(`[create_skill] Vectorization completed and stored in LanceDB`);
    
    // ============================================================
    // 9. 返回成功结果
    // ============================================================
    let message = `Skill "${actualName}" created successfully`;
    if (scriptCount > 0) {
      message += `, contains ${scriptCount} script(s)`;
    }
    if (skippedScripts.length > 0) {
      message += `. Skipped: ${skippedScripts.join(', ')}`;
    }
    
    return {
      success: true,
      skill_name: actualName,
      original_name: name.trim(),
      skill_path: skillDir,
      has_scripts: scriptCount > 0,
      script_count: scriptCount,
      skipped_scripts: skippedScripts.length > 0 ? skippedScripts : undefined,
      message: message
    };
    
  } catch (err) {
    // ============================================================
    // 10. 错误处理：清理已创建的目录
    // ============================================================
    if (skillDir && fs.existsSync(skillDir)) {
      try {
        fs.removeSync(skillDir);
        info(`[create_skill] Failed directory cleaned: ${skillDir}`);
      } catch (cleanupErr) {
        error(`[create_skill] Failed to clean directory: ${cleanupErr}`);
      }
    }
    
    error(`[create_skill] Execution failed: ${err}`);
    return { 
      error: err instanceof Error ? err.message : String(err) 
    };
  }
}

// ============================================================
// 元数据导出（用于动态加载和文档生成）
// ============================================================

export const metadata = {
  name: 'create_skill',
  description: 'Create a new Agent Skill, automatically add RW_ prefix, write to the file system and vectorize into LanceDB',
  parameters: [
    { 
      name: 'name', 
      type: 'string', 
      required: true, 
      description: 'Skill name (only letters, numbers, underscores, and hyphens allowed), automatically add RW_ prefix' 
    },
    { 
      name: 'description', 
      type: 'string', 
      required: true, 
      description: 'Skill description, used for semantic retrieval' 
    },
    { 
      name: 'overview', 
      type: 'string', 
      required: true, 
      description: 'Skill overview, detailed description of what the Skill does' 
    },
    { 
      name: 'use_cases', 
      type: 'array', 
      required: true, 
      description: 'List of applicable scenarios for the Skill, each item is a string' 
    },
    { 
      name: 'steps', 
      type: 'array', 
      required: true, 
      description: 'Execution steps list, each step is a string. Will be written under "## 执行步骤"' 
    },
    { 
      name: 'scripts', 
      type: 'array', 
      required: false, 
      description: 'Optional script files, each item contains name and content. Only .js and .sh extensions are supported' 
    }
  ],
  returns: {
    success: 'boolean - Whether the operation was successful',
    skill_name: 'string - The actual Skill name (with RW_ prefix)',
    original_name: 'string - The original name passed by the user',
    skill_path: 'string - Skill directory path',
    has_scripts: 'boolean - Whether contains valid scripts',
    script_count: 'number - The number of valid scripts written',
    skipped_scripts: 'array - List of skipped scripts with reasons (only when scripts were skipped)',
    message: 'string - The result message',
    error: 'string - The error message (only when failed)'
  },
  tags: ['skill', 'create', 'vector', 'storage', 'RW_']
};