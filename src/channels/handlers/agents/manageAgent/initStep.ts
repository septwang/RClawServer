/**
 * ============================================================
 * initStep.ts - 保存/获取 Agent 分步配置
 * ============================================================
 * 
 * 路由：
 *   POST /api/agents/init-step - 保存配置
 *   GET  /api/agents/init-step - 获取配置
 * 
 * POST 请求体：{ "jid": "001", "config": { ... } }
 * GET 查询参数：?jid=001
 * 
 * 使用场景：
 *   前端创建 Agent 时，用户需要填写多个步骤的信息，每完成一步就调用此接口保存进度
 * ============================================================
 */

import { logger } from '../../../../logger.js';
import { getUserWizardData, saveUserWizardData, sanitizeSkin, mergeSkin, findJidOwner, findNameOwner } from '../shared/utils.js';
import { getUserIdFromRequest } from '../shared/init.js';
import { isValidGroupFolder } from '../../../../group-folder.js';

import { warmAgentName, refreshAgentName } from '../../../../agent-name.js';
export function initStepPost(req: any, res: any) {
  const userId = getUserIdFromRequest(req);
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { jid, config } = req.body;
  if (!jid || !config) {
    return res.status(400).json({ error: 'jid and config are required' });
  }

  // ★★ jid 合法性：第一步（存草稿）就要查 ★★
  //   和"真注册"用的是同一把尺子（group-folder.ts 的 isValidGroupFolder）：
  //     /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/   —— 字母/数字开头，只允许字母数字下划线连字符
  //
  //   为什么必须在这里查（真机上踩过 ✗）：
  //     用户在向导第 1 步的 ID 框里手打了一个中文 jid（比如"眼镜哥"），
  //     存草稿这一步【原来完全不校验】⇒ 一路存到最后一步"真注册"才被
  //     400 Invalid agent folder name 拦住 ✗ —— 用户白走完整个向导 ✓
  //   查完就在第一步拦住，而且回【码】（中英文由 SDK 字典按码渲染 ✓）
  //
  //   合法性也是硬要求：jid 同时是 groups/<jid>/ 目录名、容器名、registered_groups 主键 ✓
  if (!isValidGroupFolder(jid)) {
    return res.status(400).json({ code: 'jid_invalid', error: 'jid_invalid' });
  }

  try {
    const wizardData = getUserWizardData(userId);

    if (!wizardData.agents) {
      wizardData.agents = {};
    }

    // ★ 重名校验（放在写入之前）★
    //   之前这里是"只按 jid 覆盖写"，于是重名会静默覆盖掉原来那条草稿 ——
    //   更糟的是它也会覆盖【已完成】的 agent（initStep 从 8 被写回 1，
    //   列表里就变成"未完成"了）。所以这里必须拦住。
    //
    // ★ 触发条件是"这次保存带了名字"，不是某个写死的步号 ★
    //   向导只有"名字"那一步会在 payload 顶层带 name（后面几步只带 config），
    //   所以"带 name = 名字那一步"。
    //   ⚠️ 这里原来写的是 stepNo === 1 —— 步序调整过一次（名字从第 2 步挪到
    //      第 1 步，initStep 由 1 变成 0），写死步号会让这段校验【静默失效】：
    //      重名不再 409、已完成的 agent 也可能被覆盖回未完成。
    //      所以判据只认 name，不再看步号（以后再调步序也不会失效）。
    const newName = String((config as any)?.name || '').trim();
    const atJid = (wizardData.agents as any)[jid] || null;
    const atJidName = String(atJid?.name || '').trim();

    // ★★ ㈠ jid 归属：这一步【和有没有带 name 无关】★★
    //   原来整段校验都套在 if (newName) 里 ⇒ 不带 name 的保存（后面几步、
    //   或者只改头像）连 jid 都不查，照样能写 ✗
    //
    //   ① 别人占着这个 jid ⇒ 一律拒 ✗
    //      jid 是全局唯一的（目录 / 容器名 / registered_groups 主键）⇒
    //      撞上就是两个账号共用同一个 agent 的数据 ✗（真机上已经撞过一次 ✓）
    //      ⇒ 必须在【向导第 1 步】就拦下来，而不是等到注册那一步才炸 ✓
    //   ② 自己名下、但那条已经【启用完成】（initStep >= 8），而这次却要把
    //      initStep 写低 ⇒ 也拒 ✗（否则一个已经跑起来的 agent 会被向导
    //      覆盖回"半成品"：列表里突然变未完成、注册流程又能再跑一遍 ✗）
    //      ★只有"降级"才拦★：不带 initStep 的写入（比如只改皮肤）照旧放行 ✓
    //      ★草稿续建也照旧放行★（initStep 本来就是 0..7，再写 0..7 不算降级 ✓）
    const owner = findJidOwner(jid);
    if (owner && owner !== userId) {
      return res.status(409).json({ code: 'jid_taken', error: 'jid_taken' });
    }
    const atStep = Number((atJid?.initStep) ?? 0);
    const incomingStep = (config as any)?.initStep;
    const willDowngrade = atJid && atStep >= 8 &&
      incomingStep !== undefined && Number(incomingStep) < 8;
    if (willDowngrade) {
      return res.status(409).json({ code: 'jid_taken', error: 'jid_taken' });
    }

    if (newName) {
      // ㈡ 这个名字已经被【任何账号的】任何 jid 占用 → 409
      //   ★全局唯一★（用户定的规则）：原来只扫自己那份 wizardData.agents ✗
      //   ⇒ 两个账号可以起同一个名字（真机上就是这么漏掉 jid 冲突的：
      //     名字不同 ⇒ 名字校验放行；而当时的 jid 校验只看得见自己 ✗）
      //   hit 是"自己这条"不算冲突 ✓（原地保存 / 改回自己的名字）
      const nameHit = findNameOwner(newName);
      if (nameHit && !(nameHit.userId === userId && nameHit.jid === jid)) {
        // ★ 只发 code（中英文由 SDK 字典根据 code 查出来）★
        return res.status(409).json({ code: 'name_taken', error: 'name_taken' });
      }
      // ㈢ 这个 jid 已经属于另一个名字 → 409（防止把已完成的 agent 覆盖成未完成）
      if (atJidName && atJidName !== newName) {
        // ★ 只发 code（atJidName 不再写进文案 → 中英文都由 SDK 字典）★
        return res.status(409).json({ code: 'jid_taken', error: 'jid_taken' });
      }
    }

    // 获取已有配置
    const existing = wizardData.agents[jid] || {};

    // ★ 头像（皮肤）是【数组】：每个主题各记一份 [{theme,id}, …] ★
    //   向导在"名字"/"形象"两步把它带上来（config.skin），落到 agents[jid].skin。
    //   ★ 必须按主题【合并】，不能整包覆盖 ★：向导每一步都会带上 skin，
    //     直接覆盖会把"别的主题的那一份"抹掉。
    //   规则（用户定的）：同主题 → 改 id（换头像）；新主题 → 追加一项。
    if ((config as any).skin !== undefined) {
      const existingSkin = (existing as any)?.skin;
      const mergedSkin = mergeSkin(existingSkin, (config as any).skin);
      if (mergedSkin) (config as any).skin = mergedSkin;
      else delete (config as any).skin;
    }

    // 深度合并 config 对象，保证已有字段不丢失
    const mergedConfig = {
      ...(existing.config || {}),   // 后端已有的旧 config
      ...(config.config || {})      // 前端新传的增量 config
    };

    // 合并顶层字段 + 深度合并后的 config
    // ★ 同时只能有一个未完成的 Agent ★
    //   该用户已有别的 agent 处于未完成（initStep < 8）时，不允许再新建一个 ✓
    //   续建【同一个】草稿（jid 已存在）不受影响 ✓
    //   （只在写入时报错 ✓ 不做前置检查 ✓ code 交给前端/SDK 查中英文 ✓）
    const __isNewAgent = !(wizardData.agents && wizardData.agents[jid]);
    if (__isNewAgent) {
      const __busy = Object.entries(wizardData.agents || {}).find(
        ([k, a]: [string, any]) => k !== jid && Number((a && a.initStep) ?? 0) < 8,   // ★ 与前端 (initStep || 0) < 8 同口径 ✓
      );
      if (__busy) {
        return res.status(409).json({ code: 'incomplete_agent_exists', error: 'incomplete_agent_exists', jid: __busy[0] });
      }
    }

    wizardData.agents[jid] = {
      ...existing,
      ...config,
      config: mergedConfig
    };

    saveUserWizardData(userId, wizardData);

    if (newName) warmAgentName(jid, newName); else refreshAgentName(jid); // 名字那一步 → 直接喂名；其它步 → 单键刷新

    res.json({ success: true });
  } catch (err: any) {
    logger.error({ err }, 'Failed to save agent step');
    res.status(500).json({ error: err.message });
  }
}

export function initStepGet(req: any, res: any) {
  const userId = getUserIdFromRequest(req);
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { jid } = req.query;
  if (!jid || typeof jid !== 'string') {
    return res.status(400).json({ error: 'jid is required' });
  }

  try {
    const wizardData = getUserWizardData(userId);
    const config = wizardData.agents?.[jid] || null;
    res.json({ config });
  } catch (err: any) {
    logger.error({ err }, 'Failed to get agent step');
    res.status(500).json({ error: err.message });
  }
}
