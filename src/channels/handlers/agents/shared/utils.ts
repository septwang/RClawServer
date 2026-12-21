// ============================================================================
// utils.ts - Agent 工具函数
// ============================================================================
// 职责：
//   1. 读写用户的 wizard_data（向导配置数据）
//   2. 获取/保存/删除单个 Agent 的配置
// ============================================================================
//
// 数据结构说明：
//   wizard_data 存储在 local-users.db 的 users 表中
//   格式：{ "agents": { "jid1": {...}, "jid2": {...} } }
//
// 每个 Agent 配置包含：
//   - name: Agent 名称
//   - isMain: 是否主 Agent
//   - initStep: 初始化步骤（0-8）
//   - config: Agent 配置详情（claude, memory, rules, soul, tools, model）
//   - skin: 头像（皮肤）设置（可选）
//            ★ 数组 [{ theme, id }, …]，每个主题各记一份 ★
//            id 只在自己那个主题里才有意义，所以按主题分开存
//
// 注意：
//   - wizard_data 是 JSON 字符串，需要解析
//   - 所有操作都会自动保存到数据库
// ============================================================================

import Database from 'better-sqlite3';
import path from 'path';
import { logger } from '../../../../logger.js';

/** store 目录路径，可从环境变量覆盖 */
const STORE_DIR = process.env.STORE_DIR || path.join(process.cwd(), 'store');

/** 用户数据库文件路径 */
const USER_DB_PATH = path.join(STORE_DIR, 'local-users.db');

/**
 * ★ 扫【所有用户】的 wizard_data（jid / 名字的唯一性都靠它）★
 *
 * 为什么要跨用户扫：
 *   wizard_data 是【每个用户一份】的（agents 是各自的 map），
 *   但 jid 和名字都必须是【全局唯一】的：
 *     · jid  = groups/<jid>/ 目录 = 容器名 = registered_groups.jid 主键
 *     · 名字 = 用户可见的标识（用户定的规则：两个账号也不许重名）
 *   ⇒ 只扫自己那份必然漏（真机上已经漏过一次：两个账号都占着 jid=yanjingge ✓）
 *
 * 只读 ✓ 不建表 ▸ 不改结构 ✓；只在向导保存 / 真注册 / 改名这三处调用 ✓ 不在热路径 ✓
 *
 * @param match - 命中判据：match(jid, agent) => true
 * @returns 命中者的 { userId, jid, agent }；没人命中返回 null
 */
function scanAllAgents(match: (jid: string, agent: any) => boolean): { userId: string; jid: string; agent: any } | null {
  const userDb = new Database(USER_DB_PATH);
  try {
    const rows = userDb.prepare('SELECT id, wizard_data FROM users').all() as { id: string; wizard_data: string | null }[];
    for (const row of rows) {
      if (!row.wizard_data) continue;
      try {
        const wizard = JSON.parse(row.wizard_data);
        const agents = (wizard && wizard.agents) || {};
        for (const k of Object.keys(agents)) {
          if (match(k, agents[k])) return { userId: row.id, jid: k, agent: agents[k] };
        }
      } catch (err) {
        // 某一行 JSON 坏了不影响别人：跳过这一行
        logger.debug({ err, userId: row.id }, '[UserConfig] failed to parse wizard_data while scanning agents');
      }
    }
    return null;
  } finally {
    userDb.close();
  }
}

/**
 * ★ 谁占着这个 jid ★（跨用户扫；没人占返回 null）
 *
 * jid 是全局唯一的：目录 / 容器名 / registered_groups 主键 ⇒ 撞了就是
 * 两个账号共用同一个 agent 的数据 ✗（真机上已经撞过一次 ✓）
 *
 * @param jid - Agent ID
 * @returns 占用者的 userId；没人占返回 null
 */
export function findJidOwner(jid: string): string | null {
  const id = String(jid || '').trim();
  if (!id) return null;
  const hit = scanAllAgents((k) => k === id);
  return hit ? hit.userId : null;
}

/** 一个 Agent 的归属账号信息（用于 available agents 快照 / 项目协作选择器）。 */
export interface AgentOwnerInfo {
  accountId: string;
  accountName: string;
  accountEmail: string;
}

/**
 * 扫全部用户的 wizard_data，建立 【Agent JID → 归属账号】 的映射。
 *
 * jid 是全局唯一的，所属账号由它出现在谁的 wizard_data.agents 里决定。
 * accountName 优先用 users.name（用户姓名），没有就退回邮箱。
 */
export function getAgentOwnerDirectory(): Record<string, AgentOwnerInfo> {
  const userDb = new Database(USER_DB_PATH);
  const out: Record<string, AgentOwnerInfo> = {};
  try {
    const rows = userDb.prepare('SELECT id, email, name, wizard_data FROM users').all() as Array<{
      id: string;
      email: string | null;
      name: string | null;
      wizard_data: string | null;
    }>;
    for (const row of rows) {
      if (!row.wizard_data) continue;
      try {
        const wizard = JSON.parse(row.wizard_data);
        const agents = (wizard && wizard.agents) || {};
        for (const jid of Object.keys(agents)) {
          out[jid] = {
            accountId: row.id,
            accountName: row.name || row.email || '',
            accountEmail: row.email || '',
          };
        }
      } catch (err) {
        logger.debug({ err, userId: row.id }, '[UserConfig] failed to parse wizard_data while building owner directory');
      }
    }
    return out;
  } finally {
    userDb.close();
  }
}

/**
 * ★ 谁用了这个名字 ★（跨用户扫；没人用返回 null）
 *
 * 名字必须全局唯一（用户定的规则）：这是"存草稿"和"真注册"两道门共用的判据 ✓
 * 调用方拿到 { userId, jid } 后自己判断是不是"就是自己这条"：
 *   hit.userId === userId && hit.jid === jid  ⇒ 不算冲突 ✓（改回自己的名字 / 原地保存）
 *
 * @param name - Agent 名字（内部按 trim 后比较，和写入用同一份 ✓）
 * @returns 命中者的 { userId, jid }；没人用返回 null
 */
export function findNameOwner(name: string): { userId: string; jid: string } | null {
  const wanted = String(name || '').trim();
  if (!wanted) return null;
  const hit = scanAllAgents((_jid, agent) => String((agent && agent.name) || '').trim() === wanted);
  return hit ? { userId: hit.userId, jid: hit.jid } : null;
}

/**
 * 获取用户的 wizard_data
 * 
 * 从 local-users.db 读取用户的向导配置数据
 * 
 * @param userId - 用户 ID
 * @returns wizard_data 对象，结构为 { agents: {...} }，不存在时返回 { agents: {} }
 * 
 * 注意：
 *   - 每次调用都会新建数据库连接，用完自动关闭
 *   - wizard_data 字段可能为 null，需要处理
 * 
 * 示例：
 *   const data = getUserWizardData('user-123');
 *   console.log(data.agents['001']?.name);
 */
export function getUserWizardData(userId: string): any {
  const userDb = new Database(USER_DB_PATH);
  const row = userDb.prepare('SELECT wizard_data FROM users WHERE id = ?').get(userId) as { wizard_data: string } | undefined;
  userDb.close();

  // 没有数据或 wizard_data 为空时返回默认结构
  if (!row || !row.wizard_data) {
    return { agents: {} };
  }

  // 解析 JSON
  try {
    return JSON.parse(row.wizard_data);
  } catch (err) {
    // JSON 解析失败时返回默认结构
    logger.warn({ err, userId }, '[UserConfig] failed to parse wizard_data JSON');
    return { agents: {} };
  }
}

/**
 * 保存用户的 wizard_data
 * 
 * 将向导配置数据写回 local-users.db
 * 
 * @param userId - 用户 ID
 * @param wizardData - 要保存的 wizard_data 对象
 * 
 * 注意：
 *   - 会覆盖用户原有的 wizard_data
 *   - 自动将对象序列化为 JSON 字符串
 * 
 * 示例：
 *   const data = getUserWizardData('user-123');
 *   data.agents['002'] = { name: '新Agent', initStep: 1 };
 *   saveUserWizardData('user-123', data);
 */
export function saveUserWizardData(userId: string, wizardData: any): void {
  const userDb = new Database(USER_DB_PATH);
  userDb.prepare('UPDATE users SET wizard_data = ? WHERE id = ?').run(JSON.stringify(wizardData), userId);
  userDb.close();
}

/**
 * 获取 Agent 配置
 * 
 * 从用户的 wizard_data 中提取指定 Agent 的配置
 * 
 * @param userId - 用户 ID
 * @param jid - Agent ID
 * @returns Agent 配置对象，不存在时返回 null
 * 
 * 示例：
 *   const config = getAgentConfig('user-123', '001');
 *   if (config) {
 *     console.log(config.name, config.isMain);
 *   }
 */
export function getAgentConfig(userId: string, jid: string): any | null {
  const wizardData = getUserWizardData(userId);
  return wizardData.agents?.[jid] || null;
}

/**
 * 保存 Agent 配置
 * 
 * 合并新配置到用户的 wizard_data 中，然后保存
 * 
 * @param userId - 用户 ID
 * @param jid - Agent ID
 * @param config - 要保存的配置（会与现有配置合并）
 * 
 * 注意：
 *   - 此方法会保留现有配置中未在 config 中出现的字段
 *   - 如果 Agent 不存在，会自动创建
 * 
 * 示例：
 *   saveAgentConfig('user-123', '001', { name: '新名称', initStep: 2 });
 */
export function saveAgentConfig(userId: string, jid: string, config: any): void {
  const wizardData = getUserWizardData(userId);
  
  // 确保 agents 对象存在
  if (!wizardData.agents) {
    wizardData.agents = {};
  }
  
  // 合并配置（新配置覆盖旧配置）
  wizardData.agents[jid] = { ...wizardData.agents[jid], ...config };
  
  // 保存回数据库
  saveUserWizardData(userId, wizardData);
}

/**
 * 删除 Agent 配置
 * 
 * 从用户的 wizard_data 中移除指定 Agent 的配置
 * 
 * @param userId - 用户 ID
 * @param jid - Agent ID
 * 
 * 注意：
 *   - 只删除 wizard_data 中的配置，不删除物理文件
 *   - 如果 Agent 不存在，操作无效果
 * 
 * 示例：
 *   deleteAgentConfig('user-123', '001');
 */
export function deleteAgentConfig(userId: string, jid: string): void {
  const wizardData = getUserWizardData(userId);
  
  // 如果 agents 对象存在且包含该 Agent，则删除
  if (wizardData.agents) {
    delete wizardData.agents[jid];
    saveUserWizardData(userId, wizardData);
  }
}

/**
 * 归一化"一个头像条目"
 *
 * 想定格式：{ theme: "default", id: "man" }
 * 也认：裸字符串 "man" / { skin: "man" } → 都当成 default 主题的 man
 * 返回 null 表示这一项无效。
 */
export function normalizeSkinItem(raw: any): { theme: string; id: string } | null {
  if (!raw) return null;

  if (typeof raw === 'string') {
    const id = raw.trim();
    return id ? { theme: 'default', id } : null;
  }

  if (typeof raw === 'object') {
    const id = String(raw.id ?? raw.skin ?? '').trim();
    if (!id) return null;
    const theme = String(raw.theme ?? 'default').trim() || 'default';
    return { theme, id };
  }

  return null;
}

/** 一个 Agent 最多记多少个主题的头像（正常也就几个主题；满了挤掉最老的，不拒绝新的） */
const MAX_SKIN_THEMES = 30;

/**
 * 路径段校验（theme / id 会被客户端拼进文件路径：
 *   theme-data/<theme>/… 与 skins/<id>/avatar.png）
 * 所以不允许路径分隔符、不允许 . / ..、不允许控制字符。
 */
export function isValidSkinSegment(value: any): boolean {
  if (typeof value !== 'string') return false;
  const v = value.trim();
  if (!v || v.length > 64) return false;
  if (v === '.' || v === '..') return false;
  if (v.includes('/') || v.includes('\\')) return false;
  return !/[\u0000-\u001f]/.test(v);
}

/**
 * 一体化：把外部传进来的 skin 洗成【数组】[{ theme, id }, …] 或 null
 *
 * ★ 为什么是数组 ★（用户定的规则）
 *   头像是主题提供的资源（主题里是 skins/<id>/avatar.png），
 *   而 id 只在自己那个主题里才有意义 —— 所以**每个主题各记一份**：
 *     [{ theme: "default", id: "man" }, { theme: "赛博", id: "robot" }]
 *   加载头像时只认【当前主题那一项】；切回旧主题，旧形象还在 ✓
 *   同一主题重复出现时，后面的覆盖前面的（一个主题只留一项）。
 *
 * 两个入口都用它：
 *   · POST /api/agents/init-step  —— 向导创建 agent 时随步骤带上
 *   · POST /api/agents/avatar     —— 以后单独换头像
 * 单项非法（只有 id 没 theme、带 ../、超长…）就丢掉那一项，不整包失败；
 * 全都非法 → null（由调用方决定拒绝还是忽略）。
 */
export function sanitizeSkin(raw: any): { theme: string; id: string }[] | null {
  if (raw === undefined || raw === null) return null;
  const list = Array.isArray(raw) ? raw : [raw];   // 容忍写成单个条目
  const out: { theme: string; id: string }[] = [];
  for (const item of list) {
    const pair = normalizeSkinItem(item);
    if (!pair) continue;
    if (!isValidSkinSegment(pair.theme) || !isValidSkinSegment(pair.id)) continue;
    const i = out.findIndex((p) => p.theme === pair.theme);
    if (i >= 0) {
      out[i] = pair;                               // 同主题只留一项（改 id）
      continue;
    }
    // ★ 新主题：满了就【挤掉最老的一条】再追加 ★
    //   数组首位 = 最早加进来的那个主题（同主题更新不挪位置）。
    //   注意不是"拒绝新增" —— 用户换的主题再多也要能用，只是旧的会被顶掉。
    if (out.length >= MAX_SKIN_THEMES) out.shift();
    out.push(pair);
  }
  return out.length ? out : null;
}

/**
 * 按主题合并头像（用户定的规则）：
 *   · 传进来的主题已经有一项 → 改掉那一项的 id（= 换头像）
 *   · 传进来的主题是新的       → 追加一项（= 又多了一个主题的形象）
 * 返回合并后的数组；两边都空 → null。
 */
export function mergeSkin(
  existingRaw: any,
  incomingRaw: any,
): { theme: string; id: string }[] | null {
  const existing = sanitizeSkin(existingRaw) || [];
  const incoming = sanitizeSkin(incomingRaw);
  if (!incoming) return existing.length ? existing : null;

  const out = existing.slice();
  for (const pair of incoming) {
    const i = out.findIndex((p) => p.theme === pair.theme);
    if (i >= 0) out[i] = pair;
    else out.push(pair);
  }
  // 再过一遍清洗：同主题只留一项、超上限挤掉最老的（规则只在一个地方）
  return sanitizeSkin(out);
}
