/**
 * ============================================================
 * load_skill 工具 - 加载技能内容
 * ============================================================
 * 
 * 职责：
 *   根据技能名称加载技能的完整内容，包括 SKILL.md 和可用的脚本列表。
 * 
 * 工作流程：
 *   1. 接收技能名称
 *   2. 调用 skillManager.loadSkillContent() 加载内容
 *   3. 返回 SKILL.md 完整内容和 scripts/ 目录下的脚本列表
 * 
 * 使用场景：
 *   - Agent 通过 search_skills 或系统提示词知道了技能名称
 *   - 决定使用某个技能时，调用此工具获取完整执行步骤和脚本
 *   - 需要执行技能中定义的脚本时
 * 
 * 安全机制：
 *   - skillManager 内部会进行签名验证
 *   - 只加载已安装且验证通过的技能
 * 
 * 注意事项：
 *   - 不涉及向量化和数据库操作
 *   - 返回的 scripts 列表只包含脚本名称，实际执行需配合 execute_command
 * ============================================================
 */

import { loadSkillContent } from '../../../src/skillManager.js';

/**
 * load_skill 工具的输入参数
 */
interface LoadSkillParams {
  /** 技能名称（目录名） */
  name: string;
}

/**
 * load_skill 工具的执行函数
 * 
 * @param args - 包含技能名称的参数对象
 * @returns 技能的完整内容和脚本列表
 */
export async function execute(args: LoadSkillParams) {
  const { name } = args;
  
  // ============================================================
  // 1. 参数校验
  // ============================================================
  if (!name || name.trim() === '') {
    return { error: 'name is required and cannot be empty' };
  }
  
  // 安全检查：防止路径遍历
  if (name.includes('..') || name.includes('/') || name.includes('\\')) {
    return { error: 'Invalid skill name: path traversal not allowed' };
  }
  
  // ============================================================
  // 2. 调用 skillManager 加载内容
  // ============================================================
  const result = await loadSkillContent(name.trim());
  
  if (!result) {
    return { 
      error: `Failed to load skill: ${name}. The skill may not exist or the signature verification failed.` 
    };
  }
  
  // ============================================================
  // 3. 返回结果
  // ============================================================
  return {
    success: true,
    name: name.trim(),
    content: result.content,
    scripts: result.scripts,
    scriptCount: result.scripts.length,
    message: `Skill "${name}" loaded successfully, containing ${result.scripts.length} scripts`
  };
}

/**
 * 工具的元数据（用于动态加载和文档生成）
 */
export const metadata = {
  name: 'load_skill',
  description: 'Load the complete content of the skill, including execution steps and script lists, according to the skill name',
  parameters: [
    { 
      name: 'name', 
      type: 'string', 
      required: true, 
      description: 'Skill name (directory name)' 
    }
  ],
  returns: {
    success: 'boolean - Whether successful',
    name: 'string - Skill name',
    content: 'string - The complete content of SKILL.md',
    scripts: 'array - Script file name list',
    scriptCount: 'number - Script quantity',
    message: 'string - Result message'
  },
  tags: ['skill', 'load', 'execute']
};