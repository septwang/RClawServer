/**
 * ============================================================
 * registerStep.ts - 分步注册 Agent（模板数据库简化版）
 * ============================================================
 * 
 * 路由：POST /api/agents/register-step
 * 
 * ============================================================
 * 设计演进（重要！务必阅读！）
 * ============================================================
 * 
 * 【第一版 - 逐个向量化方案】
 *   Phase 流程：init → init_tables → memories → tools → skills → finalize
 *   每个工具单独向量化（40+ 个工具，每个 3-6 秒，总计 2-3 分钟）
 *   问题：HTTP 请求超时，分步后每步仍需 15-30 秒
 * 
 * 【第二版 - 分步注册方案】
 *   将 tools/skills 分批处理（TOOLS_BATCH_SIZE = 5），每批 15-30 秒
 *   前端逐步调用，显示"工具向量化 5/40"等进度
 *   问题：用户体验仍不够流畅，代码 600+ 行
 * 
 * 【第三版 - 模板数据库方案（当前版本）】
 *   核心思路：
 *     - 内置工具和 Skills 的向量是固定不变的
 *     - 提前用 initLanceDB.py 构建模板数据库（含 7 个空表 + 所有内置工具/Skills 向量）
 *     - 创建 Agent 时直接复制模板数据库，只更新 4 个配置文件占位记录
 *   简化的 Phase 流程：
 *     Phase 1: init       → 创建目录、写配置文件
 *     Phase 2: init_tables → 复制模板数据库（替代原来的建空表+工具向量化+Skills向量化）
 *     Phase 3: memories   → 更新 4 个配置文件占位记录
 *     Phase 4: finalize   → 标记注册完成
 *   优势：
 *     - 创建 Agent 从 2-3 分钟降到 30 秒以内
 *     - 分步注册从 6 步简化到 4 步
 *     - 代码从 600+ 行简化到 300 行
 * 
 * ============================================================
 * 踩坑记录
 * ============================================================
 * 
 * 【坑1】Phase 顺序错误！（第一版）
 *   之前的顺序：init → memories → tools → skills → finalize(建表)
 *   问题：memories/tools/skills 阶段尝试写向量数据，但 LanceDB 表还未创建！
 *   修复：将 finalize 拆分为 init_tables（建空表）和 finalize（标记完成）
 *   正确顺序：init → init_tables → memories → tools → skills → finalize
 * 
 * 【坑2】groups 根目录不存在！
 *   之前用 fs.mkdirSync(groupPath) 创建 Agent 目录，但没有检查父目录
 *   修复：在创建目录前确保 GROUPS_DIR 存在
 * 
 * 【坑3】JID 格式验证缺失！
 *   修复：在参数验证阶段加入 isValidGroupFolder(jid) 检查
 * 
 * 【坑4】IPC 请求超时！（第一版已废弃）
 *   向量化耗时很长，waitForResponse 有 30 秒超时导致失败
 *   修复：第三版不再逐个向量化，该问题已不存在
 * 
 * ============================================================
 * 请求体格式
 * ============================================================
 * 
 * {
 *   "jid": "daguanjia",      // Agent ID（必填）
 *   "phase": "init",          // 阶段名称（必填）
 * }
 * 
 * ============================================================
 * Phase 流程（4 个阶段，简化版）
 * ============================================================
 * 
 * Phase 1: init
 *   → 验证 JID 格式、验证模型配置完整性
 *   → 判断主 Agent
 *   → 创建目录结构（groups/{jid}/...）
 *   → 写入配置文件（CLAUDE.md, SOUL.md, RULES.md, MEMORY.md, .env）
 *   → 复制模型插件
 *   → 注册到 messages.db
 *   → 返回 nextPhase: "init_tables"
 * 
 * Phase 2: init_tables
 *   → 复制模板 LanceDB 数据库到 Agent 目录
 *     （模板已包含：7 个空表、所有内置工具向量、所有内置 Skills 向量、
 *       4 个配置文件占位记录）
 *   → 返回 nextPhase: "memories"
 * 
 * Phase 3: memories
 *   → 更新 4 个配置文件的占位记录为实际内容
 *     （CLAUDE.md, MEMORY.md, RULES.md, SOUL.md）
 *   → 返回 nextPhase: "finalize"
 * 
 * Phase 4: finalize
 *   → 标记 initStep = 8（注册完成）
 *   → 保存完整配置到 wizard_data
 *   → 返回 done: true
 * 
 * ============================================================
 * 幂等性设计
 * ============================================================
 * 
 * - init:       目录存在则跳过创建，数据库已注册则跳过注册
 * - init_tables: 目标数据库已存在则跳过复制
 * - memories:   检查占位记录是否已被更新过（text 不含 "{{"）
 * - finalize:   initStep 已为 8 则跳过
 * 
 * 注册失败可重新从断点继续，不会产生脏数据。
 * 
 * ============================================================
 * 响应体格式
 * ============================================================
 * 
 * {
 *   "success": true,
 *   "phase": "memories",
 *   "nextPhase": "finalize",
 *   "message": "配置文件向量化完成",
 *   "progress": {
 *     "current": 3,
 *     "total": 4,
 *     "step": "memories",
 *     "text": "向量化配置文件"
 *   }
 * }
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';
import { isValidGroupFolder } from '../../../../group-folder.js';
import { linkAgentToConsoleSafe } from '../../../internalUtils/marketConsoleLink.js';
import { registerGroup } from '../../../../index.js';
import type { RegisteredGroup } from '../../../../types.js';
import { logger } from '../../../../logger.js';
import { getUserWizardData, saveUserWizardData, sanitizeSkin, findJidOwner, findNameOwner } from '../shared/utils.js';
import { initAgentVectorDbFromTemplate } from '../shared/initVectorDb.js';
import { getUserIdFromRequest } from '../shared/init.js';

import { warmAgentName } from '../../../../agent-name.js';
// ============================================================================
// 路径常量
// ============================================================================

/** Agent 工作区根目录（所有 Agent 的目录都在此下） */
const GROUPS_DIR = process.env.GROUPS_DIR || path.join(process.cwd(), 'groups');

/** 数据存储目录 */
const STORE_DIR = process.env.STORE_DIR || path.join(process.cwd(), 'store');

/** 主数据库路径（messages.db） */
const DB_PATH = path.join(STORE_DIR, 'messages.db');

/** 总大步数（用于进度百分比计算，简化版 3 步） */
const TOTAL_PHASES = 3;

// ============================================================================
// 分步注册主函数（简化版，3 步）
// ============================================================================

/**
 * 分步注册 Agent（模板数据库简化版）
 *
 * 前端逐步调用此接口，3 个 Phase 严格按顺序执行：
 *   init → init_tables → finalize
 *
 * 与旧版的区别：
 *   - 去掉了 tools 和 skills Phase（模板数据库已包含）
 *   - init_tables 改为复制模板数据库（替代建空表）
 *   - 总步数从 6 步减少到 3 步
 *
 * @param req - Express 请求对象
 * @param res - Express 响应对象
 */
export async function registerAgentStep(req: any, res: any) {
  // ============================================================
  // 1. 用户认证
  // ============================================================
  const userId = getUserIdFromRequest(req);
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { jid, phase } = req.body;

  // ============================================================
  // 2. 参数验证
  // ============================================================
  if (!jid || typeof jid !== 'string') {
    return res.status(400).json({ error: 'jid is required and must be a string' });
  }

  if (!phase || typeof phase !== 'string') {
    return res.status(400).json({ error: 'phase is required and must be a string' });
  }

  // 验证 JID 格式
  if (!isValidGroupFolder(jid)) {
    // ★只发码★（和 init-step 第一步同一把尺子、同一个码 ✓）
    //   原来给的是裸文案 'Invalid agent folder name' ⇒ 英文界面/中文界面都露出英文 ✗
    return res.status(400).json({ code: 'jid_invalid', error: 'jid_invalid' });
  }

  // ============================================================
  // 3. 读取向导配置（所有 phase 通用）
  // ============================================================
  const wizardData = getUserWizardData(userId);
  const agentConfig = wizardData.agents?.[jid];

  if (!agentConfig) {
    return res.status(404).json({ error: 'Agent configuration not found' });
  }

  const { name = jid, config = {} } = agentConfig;
  // ==========================================================================
  // ★ 第二道门（真注册）：jid 和名字都必须【全局唯一】★
  // ==========================================================================
  //   第一道门在 init-step（存草稿）就拦了；这里是"真正注册"那一刻再查一次 ✓
  //   为什么要两道（用户定的规矩）：
  //     · 草稿可能是很久以前存的、期间别人已经注册了同名 / 同 jid ✗
  //     · 也兜住"改之前就已经存进去的同名草稿" ✗
  //   ★两道都必须全局查★（跨账号）：原来这里只扫自己那份 wizardData.agents ✗
  //
  //   ① jid 被别的账号占着 ⇒ 409 jid_taken
  //      否则会去写 registered_groups.jid（主键）⇒ 轻则 500、重则踩到别人的 agent ✗
  //   ② 名字被任何账号用着 ⇒ 409 name_taken
  //      "自己这条"不算冲突 ✓（hit.userId === 自己 && hit.jid === 自己这个 jid）
  const jidOwner = findJidOwner(jid);
  if (jidOwner && jidOwner !== userId) {
    return res.status(409).json({ code: 'jid_taken', error: 'jid_taken' });
  }
  const wantedName = String(name || '').trim();
  const nameOwner = findNameOwner(wantedName);
  if (nameOwner && !(nameOwner.userId === userId && nameOwner.jid === jid)) {
    return res.status(409).json({ code: 'name_taken', error: 'name_taken' });
  }


  const { model = {} } = config;
  const {
    provider: modelProvider = '',
    apiKey: modelApiKey = '',
    model: modelName = '',
    baseUrl = '',
    temperature = '',
    maxTokens = ''
  } = model;

  const { claude = `你是 ${name}`, memory = '', rules = '', soul = '' } = config;

  const groupPath = path.join(GROUPS_DIR, jid);

  /** 快捷成功响应 —— 所有 phase 统一返回格式 */
  const ok = (data: any) => res.json({ success: true, ...data });

  try {
    switch (phase) {

      // ======================================================================
      // Phase 1: init —— 创建目录、写文件、注册数据库
      // ======================================================================
      case 'init': {
        // 验证模型配置完整性
        if (!modelProvider || !modelApiKey || !modelName) {
          return res.status(400).json({
            error: 'Incomplete agent configuration: missing model settings'
          });
        }

        // 判断主 Agent（第一个注册的就是主 Agent）
        const db = new Database(DB_PATH);
        const existingGroups = db.prepare(
          'SELECT COUNT(*) as count FROM registered_groups'
        ).get() as { count: number };
        db.close();

        const isMain = existingGroups.count === 0;
        logger.info(`[${userId}] stepwise agent registration: ${jid}, isMain: ${isMain}`);

        // 确保 groups 根目录存在
        if (!fs.existsSync(GROUPS_DIR)) {
          fs.mkdirSync(GROUPS_DIR, { recursive: true });
        }

        // 幂等：目录已存在则跳过（可能是中断后重试）
        if (!fs.existsSync(groupPath)) {
          fs.mkdirSync(groupPath);
          fs.mkdirSync(path.join(groupPath, 'media'), { recursive: true });
          fs.mkdirSync(path.join(groupPath, 'sessions'), { recursive: true });
          fs.mkdirSync(path.join(groupPath, 'logs'), { recursive: true });
          fs.mkdirSync(path.join(groupPath, 'plugins', 'tools'), { recursive: true });
          fs.mkdirSync(path.join(groupPath, 'plugins', 'models'), { recursive: true });
          fs.mkdirSync(path.join(groupPath, 'plugins', 'skills'), { recursive: true });
          fs.mkdirSync(path.join(groupPath, 'audit'), { recursive: true });

          // 写入配置文件
          fs.writeFileSync(path.join(groupPath, 'CLAUDE.md'), claude);
          fs.writeFileSync(path.join(groupPath, 'MEMORY.md'), memory);
          fs.writeFileSync(path.join(groupPath, 'RULES.md'), rules);
          fs.writeFileSync(path.join(groupPath, 'SOUL.md'), soul);
           // ============================================================
          // 复制模型插件（非内置模型需要复制到 Agent 目录）
          // ============================================================
          const BUILTIN_MODELS_DIR = path.join(process.cwd(), 'container', 'agent-runner', 'dist', 'builtin', 'models');
          const GLOBAL_MODELS_DIR = path.join(process.cwd(), 'plugins', 'models');

          const builtinModelPath = path.join(BUILTIN_MODELS_DIR, modelProvider);
          const globalModelPath = path.join(GLOBAL_MODELS_DIR, modelProvider);

          const isBuiltin = fs.existsSync(builtinModelPath);

          if (!isBuiltin && fs.existsSync(globalModelPath)) {
            const agentModelPath = path.join(groupPath, 'plugins', 'models', modelProvider);
            fs.cpSync(globalModelPath, agentModelPath, { recursive: true });
            logger.info({ jid, modelProvider }, 'Copied plugin model to agent during registration');
          }

          // 写入 .env 文件
          const envContent = `MODEL_PROVIDER=${modelProvider}
MODEL_API_KEY=${modelApiKey}
MODEL_NAME=${modelName}
MODEL_BASE_URL=${baseUrl}
MODEL_TEMPERATURE=${temperature}
MODEL_MAX_TOKENS=${maxTokens}
`;
          fs.writeFileSync(path.join(groupPath, '.env'), envContent);

        }

        // 注册到 messages.db（幂等：已注册则跳过）
        const regDb = new Database(DB_PATH);
        const alreadyRegistered = regDb.prepare(
          'SELECT jid FROM registered_groups WHERE jid = ?'
        ).get(jid);
        if (!alreadyRegistered) {
          const group: RegisteredGroup = {
            name,
            folder: jid,
            trigger: '',
            added_at: new Date().toISOString(),
            isMain: isMain,
            requiresTrigger: false,
            // ★ 头像（皮肤）：跟 agent 记录一起落库 ★
            //   值是数组 [{theme,id}, …] 的 JSON（每个主题各一份）——
            //   来自 wizard_data（向导在"名字/形象"两步写进去的），洗过再存
            skin: (() => {
              const pairs = sanitizeSkin((wizardData.agents[jid] as any)?.skin);
              return pairs ? JSON.stringify(pairs) : undefined;
            })(),
          };
          // ★ 双保险：同一用户不允许存在两个未完成的 Agent（这里 jid 通常已存在 ✓ 故一般是惰性 ✓）★
          const __isNew = !(wizardData.agents && wizardData.agents[jid]);
          if (__isNew) {
            const __busy = Object.entries(wizardData.agents || {}).find(
              ([k, a]: [string, any]) => k !== jid && Number((a && a.initStep) ?? 0) < 8,
            );
            if (__busy) {
              return res.status(409).json({ code: 'incomplete_agent_exists', error: 'incomplete_agent_exists', jid: __busy[0] });
            }
          }
          registerGroup(jid, group);
          logger.info(`[${userId}] ${jid} registered in registered_groups`);
        }
        regDb.close();

        logger.info({ userId, jid, name, isMain }, 'register-step init completed');

        // 自动接上菜场中台：拿一个令牌写进 .env（失败不影响创建）
        await linkAgentToConsoleSafe(userId, jid, name);

        // ★ 后端只发【码】，文案由 SDK 按码渲染（SystemText.ts 的 awaken.*）★
        //   三个 phase：AWAKEN_INIT / AWAKEN_INIT_TABLES / AWAKEN_FINALIZE
        //   message 保留给旧客户端（它们只认这句中文）
        return ok({
          phase: 'init',
          nextPhase: 'init_tables',
          code: 'AWAKEN_INIT',
          message: '目录和配置文件已创建',
          progress: {
            current: 1,
            total: TOTAL_PHASES,
            step: 'init',
            text: '创建目录和配置文件'
          }
        });
      }

      // ======================================================================
      // Phase 2: init_tables —— 复制模板数据库
      // 
      // 【第三版变更】原来此阶段是"动态创建 7 个空表"，
      // 现在改为"复制预构建的模板数据库"。
      // 模板数据库已包含：7 个空表、所有内置工具向量、所有内置 Skills 向量、
      // 4 个配置文件占位记录。
      // ======================================================================
      case 'init_tables': {
        // 复制模板数据库到 Agent 目录
        // initAgentVectorDbFromTemplate 会：
        //   1. 检查模板数据库是否存在
        //   2. 复制到 groups/{jid}/memory.lance/
        //   3. 更新 4 个配置文件占位记录为实际内容
        await initAgentVectorDbFromTemplate(jid, GROUPS_DIR, claude, memory, rules, soul);

        logger.info(`[${jid}] template database copy completed (including built-in tools and Skills vectors)`);

        return ok({
          phase: 'init_tables',
          nextPhase: 'finalize',
          code: 'AWAKEN_INIT_TABLES',
          message: '向量库初始化完成',
          progress: {
            current: 2,
            total: TOTAL_PHASES,
            step: 'init_tables',
            text: '初始化向量数据库'
          }
        });
      }

      // ======================================================================
      // Phase 3: finalize —— 标记注册完成
      // ======================================================================
      case 'finalize': {
        // 更新 wizard_data，标记 initStep = 8（注册完成）
        wizardData.agents[jid].initStep = 8;
        wizardData.agents[jid].config = {
          claude,
          memory,
          rules,
          soul,
          model: {
            provider: modelProvider,
            apiKey: modelApiKey,
            model: modelName,
            baseUrl,
            temperature,
            maxTokens
          }
        };
        saveUserWizardData(userId, wizardData);
      warmAgentName(jid, name); // 注册时把名字喂进缓存

        logger.info({ userId, jid, name }, '🎉 Agent stepwise registration completed!');

        return ok({
          phase: 'finalize',
          done: true,
          code: 'AWAKEN_FINALIZE',
          message: '🎉 Agent 注册完成！',
          progress: {
            current: 3,
            total: TOTAL_PHASES,
            step: 'finalize',
            text: '注册完成'
          }
        });
      }

      default:
        return res.status(400).json({ error: `未知的 phase: ${phase}` });
    }
  } catch (err: any) {
    logger.error({ err, jid, phase }, 'register-step failed');
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
}
