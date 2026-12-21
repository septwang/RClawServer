/**
 * ============================================================
 * list.ts - 获取 Agent 已安装的 Skill 列表
 * ============================================================
 * 
 * 路由：GET /api/agents/skills/list?jid=001
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { logger } from '../../../../logger.js';
import { getUserWizardData } from '../shared/utils.js';
import { getUserIdFromRequest } from '../shared/init.js';

const GROUPS_DIR = process.env.GROUPS_DIR || path.join(process.cwd(), 'groups');

export function listSkills(req: any, res: any) {
  const userId = getUserIdFromRequest(req);
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { jid } = req.query;
  if (!jid || typeof jid !== 'string') {
    return res.status(400).json({ error: 'jid is required' });
  }

  const wizardData = getUserWizardData(userId);
  if (!wizardData.agents?.[jid]) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  const skillsDir = path.join(GROUPS_DIR, jid, 'skills');
  const skills = [];

  if (fs.existsSync(skillsDir)) {
    const items = fs.readdirSync(skillsDir);
    for (const item of items) {
      const skillPath = path.join(skillsDir, item);
      if (fs.statSync(skillPath).isDirectory()) {
        const skillMdPath = path.join(skillPath, 'SKILL.md');
        let description = '';
        if (fs.existsSync(skillMdPath)) {
          try {
            const content = fs.readFileSync(skillMdPath, 'utf-8');
            const descMatch = content.match(/description:\s*(.+)/i);
            if (descMatch) {
              description = descMatch[1].trim();
            }
          } catch (err) {
            logger.warn({ item, err }, 'Failed to parse SKILL.md');
          }
        }
        skills.push({ id: item, name: item, description });
      }
    }
  }

  res.json({ skills });
}
