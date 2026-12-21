/**
 * ============================================================
 * templates.ts - Agent 模版（只读）
 * 路由：GET /api/templates      （挂载见 channels/index.ts）
 * ============================================================
 *
 * 数据来源只有一个：项目根目录下的 agentTemplates/ 里的 json 文件。
 *   <项目根>/agentTemplates/assistant.json
 *   <项目根>/agentTemplates/writer.json
 *   ...
 * 一个文件一个模版 —— 没有代码内置模版、也不跟数据库打交道。
 *
 * ★ 为什么是"一个模版一个 json 文件" ★
 *   · 中台要新增/编辑/删除模版，落到文件上就是写/改/删一个文件，
 *     不需要主程序提供写接口，也不用动数据库。
 *   · 能手工查看、手工改、直接拷给别人。
 *   · 出问题好查：少了哪个模版，看一眼目录就知道。
 *   （中台和主程序同机同根目录 —— 中台就是用项目根的 stop.sh/start.sh 管实例的，
 *     所以它写、主程序读，这套是成立的。）
 *
 * ★ 字段不做校验，原样透传 ★
 *   模版里有哪些字段（name/desc/iconSvg/files/...）由前端和中台约定，
 *   这里只保证两件事：
 *     ① 每个模版一定有 key（json 里没写就用文件名）
 *     ② 顶层是对象（数组、裸字符串这些跳过，并记一条 warn）
 *   这样前端要加字段时，后端不用跟着发版。
 *
 * ★ 返回个数 ★
 *   除了 templates，还返回 total —— 前端要拿它做渲染（网格/分页/空态）。
 *
 * 返回形状（跟 /api/agents/list 一样是裸 JSON，不套信封）：
 *   { "templates": [ ...按 order 升序... ], "total": 3 }
 *
 * 目录可用环境变量覆盖（跟 GROUPS_DIR / STORE_DIR 一个风格），便于测试与迁移：
 *   AGENT_TEMPLATES_DIR
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { Router } from 'express';
import { logger } from '../../logger.js';

/** 模版目录：项目根目录下的 agentTemplates/ */
const TEMPLATES_DIR =
  process.env.AGENT_TEMPLATES_DIR || path.join(process.cwd(), 'agentTemplates');

/**
 * 读一个模版文件
 *
 * 坏文件（读不了 / 不是 JSON / 顶层不是对象）都只是【跳过这一个】，
 * 不能因为一个文件写坏了就让整个接口挂掉 —— 前端会看到剩下的模版，
 * 服务端留一条 warn 好排查。
 *
 * @param filename 目录里的文件名（含 .json）
 * @returns 模版对象；不合规返回 null
 */
function readTemplateFile(filename: string): any | null {
  const full = path.join(TEMPLATES_DIR, filename);
  try {
    const raw = fs.readFileSync(full, 'utf-8');
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      logger.warn({ filename }, 'Template file is not a JSON object, skipped');
      return null;
    }
    // key 优先用文件里写的；没写就用文件名（去扩展名）—— 保证一定有 key
    const key = typeof data.key === 'string' && data.key.trim()
      ? data.key.trim()
      : filename.replace(/\.json$/i, '');
    return { ...data, key };
  } catch (err) {
    logger.warn({ filename, err }, 'Failed to read template file, skipped');
    return null;
  }
}

/** 把目录里的模版全读出来，按 order 升序（没写 order 的排在后面，按文件名） */
function loadTemplates(): any[] {
  let files: string[];
  try {
    files = fs.readdirSync(TEMPLATES_DIR).filter((f) => f.toLowerCase().endsWith('.json'));
  } catch (err: any) {
    // 目录还不存在（比如刚部署、还没放模版）不算错误：返回空列表即可
    if (err && err.code === 'ENOENT') {
      logger.info({ dir: TEMPLATES_DIR }, 'Template directory does not exist yet, returning empty list');
      return [];
    }
    throw err;
  }

  const list: any[] = [];
  for (const f of files) {
    const t = readTemplateFile(f);
    if (t) list.push(t);
  }

  return list.sort((a, b) => {
    const ao = typeof a.order === 'number' ? a.order : Number.MAX_SAFE_INTEGER;
    const bo = typeof b.order === 'number' ? b.order : Number.MAX_SAFE_INTEGER;
    if (ao !== bo) return ao - bo;
    return String(a.key).localeCompare(String(b.key));
  });
}

const router = Router();

/**
 * GET /api/templates
 *   → { templates: [...], total: N }
 */
router.get('/', (_req, res) => {
  try {
    const templates = loadTemplates();
    res.json({ templates, total: templates.length });
  } catch (err: any) {
    logger.error({ err, dir: TEMPLATES_DIR }, 'Failed to list templates');
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
