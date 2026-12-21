/**
 * ============================================================
 * setAvatar.ts - 给 Agent 换头像（换皮肤）
 * ============================================================
 *
 * 路由：POST /api/agents/avatar
 *
 * ★ 头像是一个【数组】：每个主题各记一份 [{theme,id}, …] ★
 *   同一个主题再传一次 = 换头像（改那一项的 id）
 *   换了个主题再传   = 追加一项（切回旧主题时旧形象还在）
 *
 * ★ 什么时候用这个接口 ★
 *   创建 agent 时【不用它】—— 向导在"名字"那一步把 skin 一起交给
 *   POST /api/agents/init-step，随 agent 记录一次落库（见 initStep.ts）。
 *   这个接口用于【以后单独换头像】（例如 agent 设置页里换一张）。
 *
 * 请求体：{ "jid": "001", "theme": "default", "id": "girl" }
 *
 * 响应：
 *   成功：{ "success": true, "skin": [{ "theme": "default", "id": "girl" }, …] }
 *         （返回合并后的完整数组：这个主题改 id，其它主题的项原样保留）
 *   失败：{ "error": "错误信息" }
 *
 * ★ 为什么是 (theme, id) 一对，而不是只存一个 id ★
 *   头像是【主题提供的资源】：主题里它是 skins/<id>/avatar.png。
 *   换一个主题后这个 id 可能根本不存在（各主题的皮肤集不同），
 *   所以只存 id 是没意义的 —— 必须带上"它属于哪个主题"，
 *   新设备登录后才知道该去哪个主题里找这张图。
 *   数据落在 wizard_data.agents[<jid>].skin = [{ theme, id }, …]（数组）。
 *
 * ★ 为什么服务端不校验 id 是否真的存在 ★
 *   皮肤清单在主题包里（manifest.skins），服务端看不到主题文件，
 *   没法校验。校验交给客户端（选的时候）+ 渲染时兜底（取不到就回退）。
 *   但 theme / id 会被客户端拼进文件路径，所以这里做【路径安全校验】。
 * ============================================================
 */

import path from 'path';
import Database from 'better-sqlite3';
import { logger } from '../../../../logger.js';
import { getUserWizardData, saveUserWizardData, sanitizeSkin, mergeSkin } from '../shared/utils.js';
import { getUserIdFromRequest } from '../shared/init.js';

const STORE_DIR = process.env.STORE_DIR || path.join(process.cwd(), 'store');
const DB_PATH = path.join(STORE_DIR, 'messages.db');

export function setAgentAvatar(req: any, res: any) {
  const userId = getUserIdFromRequest(req);
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { jid, theme, id } = req.body || {};
  if (!jid || !theme || !id) {
    return res.status(400).json({ error: 'jid, theme and id are required' });
  }
  // 只接受合法的一对（路径安全 + 形状统一，见 shared/utils.ts）
  const pair = sanitizeSkin([{ theme, id }]);
  if (!pair || !pair.length) {
    return res.status(400).json({ error: 'invalid theme or id' });
  }

  const wizardData = getUserWizardData(userId);
  if (!wizardData.agents || !wizardData.agents[jid]) {
    return res.status(403).json({ error: 'Agent not found or access denied' });
  }

  try {
    // ★ 按主题合并：这个主题已经有一项就改它的 id，没有就追加一项 ★
    //   于是"换主题 → 各自记一份"，切回旧主题时旧形象还在 ✓
    const merged = mergeSkin(wizardData.agents[jid].skin, pair);
    if (!merged) {
      return res.status(400).json({ error: 'invalid theme or id' });
    }
    wizardData.agents[jid].skin = merged;
    saveUserWizardData(userId, wizardData);

    // ★ 同步数据库那一行（跟改名 update registered_groups.name 一个口径）★
    //   老 agent 可能还没进 registered_groups（没注册完）→ 更新到 0 行也正常，不影响
    try {
      const db = new Database(DB_PATH);
      try {
        db.prepare('UPDATE registered_groups SET skin = ? WHERE jid = ?')
          .run(JSON.stringify(merged), jid);
      } finally {
        db.close();
      }
    } catch (e) {
      logger.warn({ err: e, jid }, 'Failed to sync agent skin to database (wizard_data already saved)');
    }

    logger.info({ userId, jid, skin: merged }, 'Agent avatar updated');
    res.json({ success: true, skin: merged });
  } catch (err: any) {
    logger.error({ err, jid }, 'Failed to set agent avatar');
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
}
