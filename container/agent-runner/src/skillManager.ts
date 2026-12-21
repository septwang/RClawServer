/**
 * ============================================================
 * skillManager.ts - 技能管理模块
 * ============================================================
 * 
 * 职责：
 *   - 扫描内置和用户 Skills 目录
 *   - 从 SKILL.md 的 frontmatter 提取元数据（name、description、overview、use_cases）
 *   - 加载 Skill 的完整内容（按需）
 *   - 专业版验证用户安装的 Skill 签名
 * 
 * ============================================================
 * 命名约定
 * ============================================================
 * 
 * - RW_ 开头：Agent 自创的 Skill，跳过签名验证
 * - 其他：用户安装的 Skill，需要验证 .license 签名
 * - builtin/ 目录：内置 Skills，启动时已整体验证，无需再验
 * 
 * ============================================================
 * 使用场景
 * ============================================================
 * 
 * 1. getSystemPrompt() 调用 getAllSkillsMetadata()
 *    → 获取所有 Skills 的名称、描述和位置，加入系统提示词
 * 
 * 2. search_skills 工具调用 getAllSkillsMetadata()
 *    → 返回 Skills 列表供 Agent 筛选
 * 
 * 3. read_skill 工具调用 getSkillL2Info()
 *    → 获取 Skill 的 overview 和 use_cases（L2 渐进披露）
 * 
 * 4. Agent 决定使用某个 Skill 后，用 read_file 工具读取 location 指向的文件
 * 
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { config } from '../builtin/utils/config.js';
import { validatePluginLicense } from '../builtin/utils/validator.js';
import { info, error, warn } from '../builtin/utils/logger.js';

// ============================================================
// 路径常量
// ============================================================

/**
 * 内置 Skills 目录
 * 
 * 随 Docker 镜像发布，只读。
 * 启动时已通过 validateBuiltinSignature() 整体验证签名，
 * 因此加载时无需再单独验证。
 */


/**
 * 用户 Skills 目录
 * 
 * 包含两类 Skills：
 *   - 用户通过插件市场安装的（有 .license 文件，需要验证签名）
 *   - Agent 自己创建的（RW_ 开头，无 .license，跳过验证）
 */

import { BUILTIN_SKILLS_DIR, AGENT_SKILLS_DIR } from '../builtin/utils/constants.js';

// ============================================================
// 类型定义
// ============================================================

/**
 * Skill 元数据
 * 
 * 包含 frontmatter 中的 name、description、overview、use_cases 和文件位置。
 * 用于系统提示词、search_skills 工具和 L2 渐进披露。
 */
export interface SkillMetadata {
  /** 技能名称（唯一标识，来自 frontmatter 的 name 字段） */
  name: string;
  
  /** 一句话描述（来自 frontmatter 的 description 字段） */
  description: string;
  
  /** 技能概述（来自 frontmatter 的 overview 字段） */
  overview: string;
  
  /** 使用场景列表（来自 frontmatter 的 use_cases 字段） */
  useCases: string[];
  
  /** SKILL.md 文件的完整路径，Agent 可用 read_file 读取 */
  location: string;
  
  /** 技能目录的绝对路径（内部使用） */
  path: string;
  
  /** 来源：builtin（内置）或 agent（用户目录） */
  source: 'builtin' | 'agent';
  
  /** 是否为 Agent 自创（RW_ 开头），用于判断是否跳过签名验证 */
  isAgentCreated: boolean;
}

// ============================================================
// 内部函数：解析 SKILL.md
// ============================================================

/**
 * 从 SKILL.md 内容中提取 frontmatter 字段
 * 
 * SKILL.md 文件格式：
 * ```
 * ---
 * name: skill-name
 * description: 一句话描述
 * overview: 详细概述内容
 * use_cases:
 *   - 场景1
 *   - 场景2
 * ---
 * 
 * ## 执行步骤
 * ...
 * ```
 * 
 * @param content - SKILL.md 文件的完整内容
 * @returns 解析出的 frontmatter 字段（name、description、overview、useCases）
 */
function parseSkillFrontmatter(content: string): { 
  name: string; 
  description: string; 
  overview: string; 
  useCases: string[] 
} {
  // 提取 frontmatter 块（--- 之间的内容）
  const frontmatterMatch = content.match(/^---\n([\s\S]*?)\n---/);
  if (!frontmatterMatch) {
    return {
      name: '',
      description: '',
      overview: '',
      useCases: []
    };
  }
  
  const frontmatter = frontmatterMatch[1];
  const lines = frontmatter.split('\n');
  
  let name = '';
  let description = '';
  let overview = '';
  const useCases: string[] = [];
  
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    
    // 解析 name: xxx
    const nameMatch = line.match(/^name:\s*(.+)$/);
    if (nameMatch) {
      name = nameMatch[1].trim();
      i++;
      continue;
    }
    
    // 解析 description: xxx
    const descMatch = line.match(/^description:\s*(.+)$/);
    if (descMatch) {
      description = descMatch[1].trim();
      i++;
      continue;
    }
    
    // 解析 overview: xxx
    const overviewMatch = line.match(/^overview:\s*(.+)$/);
    if (overviewMatch) {
      overview = overviewMatch[1].trim();
      i++;
      continue;
    }
    
    // 解析 use_cases: 数组（YAML 格式）
    if (line.match(/^use_cases:\s*$/)) {
      i++; // 跳到下一行
      // 收集以 "- " 开头的行（前面可能有空格缩进）
      while (i < lines.length && lines[i].match(/^\s+-\s+(.+)$/)) {
        const match = lines[i].match(/^\s+-\s+(.+)$/);
        if (match) {
          useCases.push(match[1].trim());
        }
        i++;
      }
      continue;
    }
    
    i++;
  }
  
  return {
    name,
    description: description || 'No description',
    overview,
    useCases
  };
}

/**
 * 扫描单个目录，获取所有 Skills 的元数据
 * 
 * @param dir - 目录路径
 * @param source - 来源标识（builtin 或 agent）
 * @returns Skill 元数据数组
 */
function scanSkillsFromDir(dir: string, source: 'builtin' | 'agent'): SkillMetadata[] {
  const skills: SkillMetadata[] = [];
  
  if (!fs.existsSync(dir)) {
    return skills;
  }
  
  const items = fs.readdirSync(dir);
  for (const item of items) {
    const itemPath = path.join(dir, item);
    
    // 只处理目录
    if (!fs.statSync(itemPath).isDirectory()) {
      continue;
    }
    
    // 检查是否存在 SKILL.md
    const skillMdPath = path.join(itemPath, 'SKILL.md');
    if (!fs.existsSync(skillMdPath)) {
      continue;
    }
    
    try {
      const content = fs.readFileSync(skillMdPath, 'utf-8');
      const { name, description, overview, useCases } = parseSkillFrontmatter(content);
      
      // 如果没有解析到 name，使用目录名作为 fallback
      const skillName = name || item;
      
      // 判断是否为 Agent 自创（RW_ 开头）
      const isAgentCreated = skillName.startsWith('RW_');
      
      skills.push({
        name: skillName,
        description,
        overview,
        useCases,
        location: skillMdPath,
        path: itemPath,
        source,
        isAgentCreated
      });
    } catch (err) {
      warn(`[SkillManager] Parsing ${itemPath} failed:`, err);
    }
  }
  
  return skills;
}

// ============================================================
// 公开 API
// ============================================================

/**
 * 获取所有可用 Skills 的元数据
 * 
 * 扫描内置目录和用户目录，返回所有 Skills 的名称、描述、overview、useCases 和文件位置。
 * 用于系统提示词和 search_skills 工具。
 * 
 * @returns Skill 元数据数组
 */
export function getAllSkillsMetadata(): SkillMetadata[] {
  const builtinSkills = scanSkillsFromDir(BUILTIN_SKILLS_DIR, 'builtin');
  const agentSkills = scanSkillsFromDir(AGENT_SKILLS_DIR, 'agent');
  
  return [...agentSkills, ...builtinSkills];
}

/**
 * 获取 Skill 的 L2 渐进披露信息（overview 和 useCases）
 * 
 * 用于 read_skill 工具，快速预览技能是否适用。
 * 
 * @param skillName - 技能名称
 * @returns L2 信息对象，包含 name、description、overview、useCases；找不到返回 null
 */
export function getSkillL2Info(skillName: string): {
  name: string;
  description: string;
  overview: string;
  useCases: string[];
} | null {
  const allSkills = getAllSkillsMetadata();
  const skill = allSkills.find(s => s.name === skillName);
  
  if (!skill) {
    return null;
  }
  
  return {
    name: skill.name,
    description: skill.description,
    overview: skill.overview,
    useCases: skill.useCases
  };
}

/**
 * 加载 Skill 的完整内容
 * 
 * 专业版会验证用户安装的 Skill 签名：
 *   - RW_ 开头的 Agent 自创 Skill：跳过验证，直接返回内容
 *   - builtin/ 目录的内置 Skill：启动时已整体验证，跳过验证
 *   - 其他用户安装的 Skill：需要验证 .license 签名，失败返回 null
 * 
 * @param skillName - 技能名称
 * @returns 包含 content 和 scripts 的对象，失败返回 null
 */
export async function loadSkillContent(skillName: string): Promise<{
  content: string;
  scripts: Array<{ name: string; path: string }>;
} | null> {
  const allSkills = getAllSkillsMetadata();
  const skill = allSkills.find(s => s.name === skillName);
  
  if (!skill) {
    error(`[SkillManager] Skill not found: ${skillName}`);
    return null;
  }
  
  // ============================================================
  // 签名验证
  // ============================================================
  
  // Agent 自创的 Skill（RW_ 开头）：跳过验证
  if (skill.isAgentCreated) {
    info(`[SkillManager] Agent created Skill, skipping validation: ${skillName}`);
  }
  // 内置 Skill：启动时已整体验证，无需再验
  else if (skill.source === 'builtin') {
    // 跳过验证
  }
  // 用户安装的 Skill：需要验证 .license
  else if (config.isPro) {
    const valid = await validatePluginLicense(skill.path, skillName);
    if (!valid) {
      error(`[SkillManager] Skill ${skillName} signature validation failed, refusing to load`);
      return null;
    }
    info(`[SkillManager] Skill ${skillName} signature validation passed`);
  }
  
  // ============================================================
  // 读取 SKILL.md 内容
  // ============================================================
  const skillMdPath = path.join(skill.path, 'SKILL.md');
  
  if (!fs.existsSync(skillMdPath)) {
    error(`[SkillManager] SKILL.md not found: ${skillMdPath}`);
    return null;
  }
  
  let content: string;
  try {
    content = fs.readFileSync(skillMdPath, 'utf-8');
    info(`[SkillManager] Loaded Skill successfully: ${skillName} (${content.length} characters)`);
  } catch (err) {
    error(`[SkillManager] Failed to read SKILL.md:`, err);
    return null;
  }
  
  // ============================================================
  // 扫描 scripts/ 目录
  // ============================================================
  const scripts: Array<{ name: string; path: string }> = [];
  const scriptsDir = path.join(skill.path, 'scripts');
  
  if (fs.existsSync(scriptsDir) && fs.statSync(scriptsDir).isDirectory()) {
    try {
      const files = fs.readdirSync(scriptsDir);
      for (const file of files) {
        const filePath = path.join(scriptsDir, file);
        if (fs.statSync(filePath).isFile()) {
          scripts.push({
            name: file,
            path: filePath
          });
        }
      }
      info(`[SkillManager] Found ${scripts.length} script files`);
    } catch (err) {
      warn(`[SkillManager] Scanning scripts directory failed:`, err);
    }
  }
  
  return { content, scripts };
}