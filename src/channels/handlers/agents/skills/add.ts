/**
 * ============================================================
 * add.ts - 为 Agent 添加 Skill
 * ============================================================
 * 
 * 路由：POST /api/agents/skills/add
 * 
 * 请求体：{ "jid": "001", "skillId": "fetch_weather" }
 * 
 * 流程：
 *   1. 从本地仓库（优先 plugins/skills/，其次 builtin/skills/）复制 Skill 到 Agent 目录
 *   2. 读取 SKILL.md，提取 frontmatter 中的 name 和 description
 *   3. 向量化写入 skills 表（只用 name + description）
 *   4. content 全文存储，不参与向量化
 * 
 * ============================================================
 * 向量化策略
 * ============================================================
 * 
 * 向量化字段: name + description（均从 SKILL.md frontmatter 提取）
 * 全量存储: name, description, content, vector, created_at, updated_at
 * 
 * ============================================================
 * 踩坑记录
 * ============================================================
 * 
 * 【坑1】name 应使用 SKILL.md frontmatter 的 name 而非目录名（2026-05）
 *   现象: 向量化用的是 skillId（目录名），与 SKILL.md 内声明的 name 不一致
 *   原因: 用户可能在 SKILL.md 中定义 name 与目录名不同
 *   修复: 从 SKILL.md frontmatter 提取 name 字段，目录名仅用于文件路径
 *   教训: 元数据以文件内容为准，不以路径名称为准
 * 
 * 【坑2】description 必须存在
 *   如果 SKILL.md 缺少 description，拒绝入库并返回错误，
 *   不做静默降级（如取正文前 200 字），保证向量质量。
 */

import fs from 'fs';
import path from 'path';
import { logger } from '../../../../logger.js';
import { getUserWizardData } from '../shared/utils.js';
import { getEmbedding } from '../shared/embedding.js';
import { getUserIdFromRequest } from '../shared/init.js';

const GROUPS_DIR = process.env.GROUPS_DIR || path.join(process.cwd(), 'groups');
const BUILTIN_SKILLS_DIR = path.join(process.cwd(), 'container', 'agent-runner', 'builtin', 'skills');
const PLUGINS_SKILLS_DIR = path.join(process.cwd(), 'plugins', 'skills');

export async function addSkill(req: any, res: any) {
  const userId = getUserIdFromRequest(req);
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { jid, skillId } = req.body;
  if (!jid || !skillId) {
    return res.status(400).json({ error: 'jid and skillId are required' });
  }

  const groupPath = path.join(GROUPS_DIR, jid);
  if (!fs.existsSync(groupPath)) {
    return res.status(404).json({ error: 'Agent not found' });
  }

  const wizardData = getUserWizardData(userId);
  if (!wizardData.agents?.[jid]) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  // 确定 Skill 来源（优先从用户下载的仓库找，其次从内置找）
  let src = path.join(PLUGINS_SKILLS_DIR, skillId);
  if (!fs.existsSync(src)) {
    src = path.join(BUILTIN_SKILLS_DIR, skillId);
  }
  
  if (!fs.existsSync(src)) {
    return res.status(404).json({ error: 'Skill not found' });
  }

  // 复制到 Agent 目录
  const dst = path.join(groupPath, 'skills', skillId);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, { recursive: true });

  // 读取 SKILL.md
  const skillMdPath = path.join(src, 'SKILL.md');
  if (!fs.existsSync(skillMdPath)) {
    return res.status(400).json({ error: 'Invalid skill: missing SKILL.md' });
  }

  const content = fs.readFileSync(skillMdPath, 'utf-8');

  // 【坑1修复】从 frontmatter 提取 name，不依赖目录名
  let skillName = '';
  const nameMatch = content.match(/^name:\s*(.+)$/m);
  if (nameMatch) {
    skillName = nameMatch[1].trim();
  } else {
    return res.status(400).json({ error: 'Invalid skill: missing name in SKILL.md frontmatter' });
  }

  // 【坑2】description 必须存在
  let description = '';
  const descMatch = content.match(/^description:\s*(.+)$/m);
  if (descMatch) {
    description = descMatch[1].trim();
  } else {
    return res.status(400).json({ error: 'Invalid skill: missing description in SKILL.md frontmatter' });
  }

  // ============================================================
  // 向量化写入 skills 表
  // 只用 name + description 生成向量，content 全文存储不参与向量化
  // ============================================================
  try {
    const vectorDbPath = path.join(groupPath, 'memory.lance');
    const { default: lancedb } = await import('@lancedb/lancedb');
    const conn = await lancedb.connect(vectorDbPath);
    const skillsTable = await conn.openTable('skills');
    
    const skillText = `${skillName} ${description}`;
    const vector = await getEmbedding(skillText, "用于 Agent 技能的语义存储和检索");

    // 先删除同名 Skill（如果已存在）
    try {
      await skillsTable.delete(`name = '${skillName}'`);
    } catch {}

    const now = Date.now();
    await skillsTable.add([{
      name: skillName,
      description: description,
      content: content,
      vector: vector,
      created_at: now,
      updated_at: now
    }]);

    await conn.close();
  } catch (err) {
    logger.error({ err, jid, skillId }, 'Failed to vectorize skill');
  }

  logger.info({ userId, jid, skillId, skillName }, 'Skill added to agent');
  res.json({ success: true, name: skillName });
}