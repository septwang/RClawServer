/**
 * ============================================================
 * read_skill 工具 - 读取 Skill 的概述和适用场景（L2 渐进披露）
 * ============================================================
 * 
 * 职责：
 *   返回 SKILL.md 中的 overview 和 use_cases 字段，不返回完整内容。
 *   用于 Agent 在决定执行前快速了解技能是否适用。
 * 
 * 三层渐进披露架构：
 *   L1 - getAllSkillsMetadata() → name + description（已加载到 system prompt）
 *   L2 - read_skill → overview + use_cases（快速预览，判断是否适用）
 *   L3 - load_skill → 完整 SKILL.md + scripts（确认后加载执行）
 * 
 * 与 load_skill 的区别：
 *   - read_skill：只返回 overview + use_cases，轻量快速，用于预览和决策
 *   - load_skill：完整加载（含签名验证、脚本列表），用于执行
 * ============================================================
 */

import { getSkillL2Info } from '../../../src/skillManager.js';

/**
 * read_skill 工具的输入参数
 */
interface ReadSkillParams {
  /** Skill 名称（目录名） */
  name: string;
}

/**
 * read_skill 工具的执行函数
 * 
 * @param args - 包含技能名称的参数对象
 * @returns overview 和 use_cases 信息
 */
export async function execute(args: ReadSkillParams) {
  const { name } = args;
  
  // ============================================================
  // 1. 参数校验
  // ============================================================
  if (!name || name.trim() === '') {
    return { error: 'name is required and cannot be empty' };
  }
  
  // ============================================================
  // 2. 从 skillManager 获取 L2 信息
  // ============================================================
  const info = getSkillL2Info(name.trim());
  
  if (!info) {
    return { error: `Skill not found: ${name}` };
  }
  
  // ============================================================
  // 3. 返回结果
  // ============================================================
  return {
    success: true,
    name: info.name,
    description: info.description,
    overview: info.overview,
    useCases: info.useCases,
    message: `Skill "${info.name}" 预览成功`
  };
}

/**
 * 工具的元数据（用于动态加载和文档生成）
 */
export const metadata = {
  name: 'read_skill',
  description: 'Read the overview and use cases of the specified Skill (L2 progressive disclosure, lightweight preview)',
  parameters: [
    { 
      name: 'name', 
      type: 'string', 
      required: true, 
      description: 'Skill name (directory name), such as "analyze_document_or_image"' 
    }
  ],
  returns: {
    success: 'boolean - Whether successful',
    name: 'string - Skill name',
    description: 'string - One sentence description',
    overview: 'string - Brief overview of what the Skill does',
    useCases: 'array - List of applicable scenarios',
    message: 'string - Result message'
  },
  tags: ['skill', 'read', 'preview', 'progressive-disclosure']
};