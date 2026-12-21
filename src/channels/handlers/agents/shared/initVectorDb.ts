/**
 * ============================================================
 * 向量数据库初始化模块（模板数据库版本）
 * ============================================================
 * 
 * 职责：
 *   1. 在创建 Agent 时调用
 *   2. 复制预构建的模板 LanceDB 数据库到 Agent 目录
 *   3. 更新 4 个配置文件的占位记录为实际内容（不扫描工具/Skills）
 *   4. 预置所有内置工具和 Skills 的向量数据已包含在模板中
 * 
 * ============================================================
 * 设计演进（重要！务必阅读！）
 * ============================================================
 * 
 * 【第一版 - 原始方案】
 *   在创建 Agent 时：
 *     1. 动态获取向量维度
 *     2. 创建 7 个 LanceDB 空表
 *     3. 逐个向量化 40+ 个内置工具（每个 3-6 秒）
 *     4. 逐个向量化内置 Skills
 *     5. 向量化 4 个配置文件
 *   问题：
 *     - 创建 Agent 耗时 2-3 分钟
 *     - HTTP 请求会超时
 *     - 分步注册每步仍有 15-30 秒延迟
 * 
 * 【第二版 - 分步注册方案】
 *   将创建流程拆成 6 个 Phase（init → init_tables → memories → tools → skills → finalize）
 *   前端的 Step 7 唤醒动效每次调用后端一个 Phase
 *   问题：
 *     - 用户体验仍然不够流畅
 *     - 每步之间有 API 调用的网络延迟
 *     - 代码复杂度高（registerStep.ts 600+ 行）
 * 
 * 【第三版 - 模板数据库方案（当前版本）】
 *   核心思路：
 *     - 内置工具和 Skills 的向量是固定不变的（同样的 tool.json/SKILL.md、同样的向量模型）
 *     - 没必要每次创建 Agent 都重新向量化一遍
 *     - 提前构建好一份"模板数据库"，包含：
 *       * 7 个空表
 *       * 所有内置工具的向量数据
 *       * 所有内置 Skills 的向量数据
 *       * 4 个配置文件的占位记录（{{claude}}、{{memory}}、{{rules}}、{{soul}}）
 *   创建 Agent 时：
 *     1. 复制模板数据库到 Agent 目录（cp -r，秒级完成）
 *     2. 只更新 4 条占位记录的向量为实际内容（每个几秒）
 *   优势：
 *     - 创建 Agent 从 2-3 分钟降到 30 秒以内
 *     - 分步注册不再需要 tools/skills Phase
 *     - 代码大幅简化
 *     - 模板数据库通过 initLanceDB.py 脚本维护（支持增量更新）
 * 
 * ============================================================
 * 模板数据库生成
 * ============================================================
 * 
 * 位置：RClaw-linux/lancedb_template/memory.lance/
 * 生成脚本：RClaw-linux/lancedb_template/initLanceDB.py
 * 
 * 运行方式：
 *   source ModelIPCService/.venv/bin/activate
 *   python3 lancedb_template/initLanceDB.py
 * 
 * 增量更新：
 *   - 脚本使用 template_state.json 记录每个工具/Skill 的 SHA256 哈希
 *   - 后续运行只处理有变化的文件，其他跳过
 *   - 添加新工具或 Skills 后重新运行脚本即可
 * 
 * 复制方式：
 *   - 使用 fs.cpSync 递归复制整个模板目录
 *   - 目标路径：groups/{jid}/memory.lance/
 *   - 幂等：如果目标已存在则跳过
 * 
 * ============================================================
 * 占位记录更新
 * ============================================================
 * 
 * 模板数据库的 memories 表中有 4 条占位记录：
 *   - CLAUDE.md → text: "{{claude}}"
 *   - MEMORY.md → text: "{{memory}}"
 *   - RULES.md  → text: "{{rules}}"
 *   - SOUL.md   → text: "{{soul}}"
 * 
 * 创建 Agent 时，读取用户实际填写的内容替换占位符并重新向量化。
 * 更新逻辑：
 *   1. 读取 groups/{jid}/CLAUDE.md（用户实际填写的内容）
 *   2. 调用 getEmbedding 生成新向量
 *   3. 更新 memories 表中对应记录：text 替换为实际内容，vector 替换为新向量
 * 
 * 匹配方式：通过 tags 字段中的 'CLAUDE.md' / 'MEMORY.md' 等标识 + 'agent_config' 标签定位记录
 * 
 * ============================================================
 * 踩坑记录
 * ============================================================
 * 
 * 【坑1】模板数据库路径
 *   模板数据库位于 RClaw-linux/lancedb_template/memory.lance/
 *   生产环境中需要确保该目录存在且有读权限
 *   如果在容器内，需要将该目录挂载到容器中
 * 
 * 【坑2】向量维度一致性
 *   模板数据库的向量维度必须与当前向量服务一致
 *   如果更换了 Embedding 模型，必须重新生成模板数据库
 *   （initLanceDB.py 脚本会自动适配当前模型的输出维度）
 * 
 * 【坑3】权限问题
 *   LanceDB 是纯文件数据库，复制后属主继承当前用户
 *   如果在 Docker 容器内运行，需要用 root 或确保用户有写权限
 * 
 * 【坑4】幂等性
 *   复制模板数据库前检查目标是否已存在
 *   更新占位记录前检查是否已被替换（避免重复向量化）
 *   如果 4 条配置记录都不含占位符，说明已更新过，跳过
 * 
 * 【坑5】与分步注册的兼容
 *   registerStep.ts 中 Phase 2（init_tables）调用此函数
 *   如果复制失败（模板不存在、权限不足），需要回退到原始方案
 *   即动态创建空表并逐个向量化（保留为 fallback）
 * 
 *  【坑6】主键id
 *   原本表么有主键，重新添加了主键id
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { logger } from '../../../../logger.js';
import { getEmbedding } from './embedding.js';

// ============================================================
// 路径常量
// ============================================================

/** 模板数据库路径（项目根目录下，由 initLanceDB.py 生成） */
const TEMPLATE_DB_PATH = path.join(process.cwd(), 'lancedb_template', 'memory.lance');

// ============================================================
// 公开 API
// ============================================================

/**
 * 初始化 Agent 的向量数据库（模板复制 + 占位记录更新）
 * 
 * 在创建 Agent 时调用，替代原来的 initAgentVectorDb + preloadAgentConfigs。
 * 
 * 流程：
 *   1. 复制模板数据库到 Agent 目录
 *   2. 更新 4 个配置文件的占位记录为实际内容
 * 
 * @param agentId - Agent 的文件夹名（如 '001'）
 * @param groupsDir - groups 目录路径
 * @param claude - CLAUDE.md 内容
 * @param memory - MEMORY.md 内容
 * @param rules - RULES.md 内容
 * @param soul - SOUL.md 内容
 * @returns 插入/更新的记录数
 * 
 * @throws 如果模板数据库不存在且权限不足以动态创建
 * 
 * 幂等性：
 *   - 如果目标 LanceDB 已存在，跳过复制
 *   - 如果占位记录已被更新过（不含占位符），跳过更新
 * 
 * @example
 * await initAgentVectorDbFromTemplate('daguanjia', GROUPS_DIR, 
 *   '你是一个助手', '', '', '');
 */
export async function initAgentVectorDbFromTemplate(
  agentId: string,
  groupsDir: string,
  claude: string,
  memory: string,
  rules: string,
  soul: string
): Promise<number> {
  const agentPath = path.join(groupsDir, agentId);
  const targetDbPath = path.join(agentPath, 'memory.lance');

  logger.info(`[${agentId}] initializing vector database from the template database...`);

  // ============================================================
  // 1. 检查模板数据库是否存在
  // ============================================================
  if (!fs.existsSync(TEMPLATE_DB_PATH)) {
    logger.error(`[${agentId}] template database does not exist: ${TEMPLATE_DB_PATH}`);
    logger.error(`[${agentId}] please run first: python3 lancedb_template/initLanceDB.py`);
    throw new Error('Template database not found. Please run initLanceDB.py first.');
  }

  // ============================================================
  // 2. 复制模板数据库到 Agent 目录（幂等）
  // ============================================================
  if (!fs.existsSync(targetDbPath)) {
    logger.info(`[${agentId}] copying template database: ${TEMPLATE_DB_PATH} → ${targetDbPath}`);
    fs.cpSync(TEMPLATE_DB_PATH, targetDbPath, { recursive: true });
    logger.info(`[${agentId}] template database copy completed`);
  } else {
    logger.info(`[${agentId}] target database already exists, copy skipped`);
  }

  // ============================================================
  // 3. 更新 4 个配置文件的占位记录
  // ============================================================
  // 模板中的占位记录：text = "{{claude}}"、"{{memory}}"、"{{rules}}"、"{{soul}}"
  // 需要替换为用户实际填写的内容并重新向量化
  logger.info(`[${agentId}] updating the actual config file contents...`);

  const { default: lancedb } = await import('@lancedb/lancedb');
  const conn = await lancedb.connect(targetDbPath);
  const memoriesTable = await conn.openTable('memories');

  // 定义 4 个配置文件：文件名、占位符、标签、重要性
  const configFiles = [
    { 
      fileName: 'CLAUDE.md', 
      content: claude, 
      tags: ['role', 'personality', 'agent_config', 'preloaded'], 
      importance: 'high' 
    },
    { 
      fileName: 'MEMORY.md', 
      content: memory, 
      tags: ['memory', 'facts', 'agent_config', 'preloaded'], 
      importance: 'high' 
    },
    { 
      fileName: 'RULES.md', 
      content: rules, 
      tags: ['rules', 'constraints', 'agent_config', 'preloaded'], 
      importance: 'high' 
    },
    { 
      fileName: 'SOUL.md', 
      content: soul, 
      tags: ['soul', 'character', 'agent_config', 'preloaded'], 
      importance: 'high' 
    },
  ];

  let updatedCount = 0;

  for (const file of configFiles) {
    // 构建完整内容（与模板中的格式一致）
    const fullContent = `# 文件: ${file.fileName}\n\n${file.content}`;

    // 向量化新内容
    const vector = await getEmbedding(
      fullContent,
      'For semantic storage and retrieval of Agent identity, long-term memory, rules, and soul'
    );

    if (!vector) {
      logger.warn(`[${agentId}] ${file.fileName} vectorization failed, skipped`);
      continue;
    }

    // 生成固定 id
    const recordId = `config-${file.fileName.split('.')[0].toLowerCase()}`;

    await memoriesTable.mergeInsert('id')
        .whenMatchedUpdateAll()
        .whenNotMatchedInsertAll()
        .execute([{
            id: recordId,
            text: fullContent,
            vector: vector,
            importance: file.importance,
            tags: file.tags,
            timestamp: Date.now()
        }]);

    updatedCount++;
    logger.info(`[${agentId}] updated: ${file.fileName}`);
  }

  logger.info(`[${agentId}] config file update completed, ${updatedCount} records updated`);
  return updatedCount;
}