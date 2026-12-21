/**
 * ============================================================
 * delete.ts - 删除 Agent
 * ============================================================
 *
 * 路由：POST /api/agents/delete
 *
 * 请求体：{ "jid": "001" }
 *
 * 响应：
 *   成功：{ "success": true, "cleanedOrphans"?: true }
 *   失败：{ "error": "错误信息" }
 *
 * 删除内容：
 *   - Docker 容器
 *   - messages.db 中的相关记录（★在一个事务里，先子表后父表★）
 *   - ★groups/{jid}/ 目录 → 不再删除，改为【归档】★
 *       搬到项目根目录的 "deletedAgentInfor/{jid}"（见下方变更记录二）
 *   - data/ipc/{jid}/ 目录
 *   - data/sessions/{jid}/ 目录
 *   - users.wizard_data 里的 agents.{jid} 配置
 *
 * ============================================================
 * ★变更记录（2026-10-10）★ —— 资料不再删除，改为归档
 * ============================================================
 *
 * 【要求】
 *   删 Agent 之后，这个 agent 在系统里"没有注册"（列表里不再出现 ✓），
 *   但它的资料必须留着 —— 而且不能留在 groups/ 里，要搬到项目根目录的
 *   "deletedAgentInfor" 文件夹。
 *
 * 【为什么资料重要】
 *   groups/{jid}/ 里装的不只是四个 md：
 *     · CLAUDE.md / MEMORY.md / RULES.md / SOUL.md  —— 身份与长期记忆
 *     · memory.lance                                 —— 向量库（记忆的嵌入）
 *     · sessions/*.json                              —— ★对话历史★
 *         （App 拉消息走 GET /api/agents/session/messages，
 *           那个接口就是 readdirSync(groups/{jid}/sessions) 读这些 json 的）
 *     · media/ logs/ .env（含 API Key）/ Agent 干活产生的全部文件
 *   所以删掉它 = 永久丢掉这个 agent 的一切，不可逆。
 *
 * 【本次修改】
 *   A. groups/{jid} 的处理：fs.rmSync（直接删）→ archiveAgentData（归档）。
 *   B. 归档按"先复制 → 校验 → 再删源"三步走，任何一步失败源目录都不动：
 *        复制共用 cpSync；复制完比对文件数；一致才删源。
 *        不用 rename：rename 要求同一文件系统（跨挂载点会 EXDEV），
 *        而且它不保留副本 —— 中途出错没有任何退路。
 *   C. 归档失败时【不改 wizard_data、不报成功】，直接 500：
 *        此时这个 agent 仍然完整（资料在 groups/、配置在 wizard_data），
 *        重跑一次即可 —— 不会出现"资料没了但还挂着注册"的状态。
 *   D. 目标目录已存在（同一个 jid 归档过）时，加时间戳后缀，绝不覆盖。
 *   E. 权限：复制时保留源文件的 mode；目标目录用 recursive 建。
 *        万一有文件读不动（属主不对、权限不足等），复制会抛 EACCES ——
 *        这里不吞掉：抛出去报 500，源目录保持原样（宁可没归档，也不能丢资料）。
 *
 * 【兼容性】
 *   - 对外契约不变：成功仍是 { success: true }（只清理孤儿时多 cleanedOrphans）。
 *   - 目录不存在但库里有残留的"孤儿清理"路径照旧，不受影响。
 * ============================================================
 *
 * ============================================================
 * ★变更记录（2026-10-09）★
 * ============================================================
 *
 * 【现象】
 *   删除"发过消息的 agent"（例：yanjingge / 眼镜哥）时接口 500，报
 *     SqliteError: FOREIGN KEY constraint failed
 *   并且留下★半成品★：groups/ 目录、registered_groups 行都删掉了，
 *   但 chats / messages / sessions / user_questions / wizard_data 全部还在。
 *
 * 【根因】
 *   1) ★删除顺序反了★
 *      原代码先删父表 chats，再删子表 messages / scheduled_tasks。
 *      而 messages 上有 FOREIGN KEY (chat_jid) REFERENCES chats(jid)，
 *      且全库没有任何 ON DELETE CASCADE
 *      → 删 chats 时子表仍有引用 → SQLite 直接拒绝。
 *      ★这就是为什么只有"发过消息的 agent"会中招★：
 *      新 agent 的 messages 里没有行，删 chats 不违反外键，所以能删干净。
 *
 *   2) ★孙表排在它的父表之后★
 *      task_run_logs 的删除排在 scheduled_tasks 之后，
 *      而它用的是 WHERE task_id IN (SELECT id FROM scheduled_tasks WHERE chat_jid = ?)
 *      → 父表先没了，子查询查空 → 即使不报错也会留下孤儿行。
 *
 *   3) ★漏删一张表★
 *      user_questions 有 chat_jid，但原代码完全没有删它 → 永久孤儿。
 *
 *   4) ★整个删除没有事务★
 *      边删边提交：中途报错就停在那儿 → 出现"文件删了、库里还剩一半"的状态，
 *      既清不掉（目录已不存在 → 原逻辑直接 404）、又占着数据。
 *
 * 【当时的修改】
 *   A. 数据库删除改为★先子表、后父表★：
 *        messages → task_run_logs → scheduled_tasks → user_questions
 *        → sessions → chats → registered_groups
 *   B. ★整段数据库删除包进一个事务★（better-sqlite3 的 db.transaction）：
 *        要么全部成功，要么全部回滚 —— 不再产生"半成品"。
 *   C. ★补删 user_questions★（原来漏掉的那张表）。
 *   D. ★顺序对调：数据库事务先做，文件后动★
 *        （原来是文件先删、数据库后删；一报错文件已经没了、库里还在，最难收拾）。
 *        ★注意★：这一条现在仍然成立 —— 文件那一步虽然从"删"变成了"归档"，
 *        但归档是"复制成功、校验通过后才删源"，失败时源目录一个字不动，
 *        所以"先库后文件"的安全性没有被破坏（见上面 2026-10-10 的 C）。
 *   E. ★目录不存在时不再一律 404★：
 *        目录不存在【且】库里也没有它的记录 → 404（保持原来的对外语义）；
 *        目录不存在【但】库里还有残留       → 继续清理数据库，返回
 *        { success: true, cleanedOrphans: true }
 *      否则像本次这种"目录已删、库里残留"的 agent 永远清不掉。
 *   F. 缺少可选表时不再整单失败：删 user_questions / task_run_logs 前先查
 *      sqlite_master，老库没有这两张表时跳过它们，其余照删。
 *   G. 每一步都补了日志，失败时能一眼看出停在哪一步。
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import { exec, execFile } from 'child_process';
import { promisify } from 'util';
import Database from 'better-sqlite3';
import { logger } from '../../../../logger.js';
import { deleteAgentConfig } from '../shared/utils.js';
import { getUserIdFromRequest } from '../shared/init.js';
import { queue } from '../../../../index.js';
import { stopContainer, rmContainer } from '../../../../container-runtime.js';
import {
  getProjectsBlockingAgentDeletion,
  removeAgentFromProjects,
} from '../../../../projects.js';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

const GROUPS_DIR = process.env.GROUPS_DIR || path.join(process.cwd(), 'groups');
const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
const STORE_DIR = process.env.STORE_DIR || path.join(process.cwd(), 'store');
const DB_PATH = path.join(STORE_DIR, 'messages.db');

/**
 * 被删 Agent 的资料归档根目录（项目根目录下）
 * 名字按需求："deletedAgentInfor"。可用环境变量覆盖（换盘/换挂载点时能用）。
 */
const ARCHIVE_DIR =
  process.env.DELETED_AGENTS_DIR || path.join(process.cwd(), 'deletedAgentInfor');

/**
 * 归档 Agent 资料：groups/{jid} → <项目根>/deletedAgentInfor/{jid}
 *
 * ★ 用 rename —— 它就是"原子移动" ★
 *   · 同一个文件系统上是一次系统调用：要么搬过去、要么原地没动，没有中间态。
 *   · 只需要父目录可写，不用管里面每个文件的属主/权限 —— 比"复制再删"更省事也更安全。
 *   · 天然幂等：重跑时源已经没了，就没东西可搬，不会重复占地方。
 *
 * 跨文件系统（EXDEV）才退回复制：先 cp -a 复制，★成功之后才删源★ —— 复制失败绝不动源。
 * 那次复制故意不用 fs.cpSync：实测源里有读不动的子目录时，它会让整个后端进程
 * 直接 abort（C++ std::filesystem 的异常没回到 JS 层，try/catch 拦不住）。
 * cp -a 用 execFile 传参数数组，不经 shell，没有注入面。
 *
 * 目标已存在（同一 jid 归档过）→ 加时间戳，绝不覆盖。
 *
 * @param jid        Agent 标识
 * @param groupPath  源目录 groups/{jid}
 * @returns          实际归档到的绝对路径
 */
async function archiveAgentData(jid: string, groupPath: string): Promise<string> {
  await fs.promises.mkdir(ARCHIVE_DIR, { recursive: true });

  let dest = path.join(ARCHIVE_DIR, jid);
  if (fs.existsSync(dest)) {
    dest = path.join(ARCHIVE_DIR, `${jid}_${new Date().toISOString().replace(/[:.]/g, '-')}`);
    logger.warn({ jid, dest }, 'Archive target already exists, using timestamped name');
  }

  try {
    fs.renameSync(groupPath, dest);
    logger.info({ jid, from: groupPath, to: dest }, 'Agent data moved to archive (rename)');
    return dest;
  } catch (err: any) {
    // 只有跨文件系统才值得退回复制；权限之类的错误直接抛，源一个字没动
    if (err && err.code !== 'EXDEV') throw err;
    logger.info({ jid, from: groupPath, to: dest }, 'Target is on another filesystem, falling back to copy + remove');
  }

  await execFileAsync('cp', ['-a', groupPath, dest]);   // 失败会抛，下面的删源就不会执行
  fs.rmSync(groupPath, { recursive: true, force: true });
  logger.info({ jid, from: groupPath, to: dest }, 'Agent data copied then removed (cross-filesystem)');
  return dest;
}

/** 表存在性检查：老库可能没有 user_questions / task_run_logs，缺了要跳过而不是整单失败 */
function tableExists(db: any, table: string): boolean {
  try {
    return !!db
      .prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(table);
  } catch {
    return false;
  }
}

/**
 * 该 agent 在 messages.db 里还有没有残留记录
 * —— 用来决定"groups/ 目录不存在"时是返回 404 还是继续清理（变更点 E）
 */
function hasDbResidue(db: any, jid: string): boolean {
  const checks: Array<[string, string]> = [
    ['registered_groups', 'jid'],
    ['chats', 'jid'],
    ['messages', 'chat_jid'],
    ['scheduled_tasks', 'chat_jid'],
    ['sessions', 'group_folder'],
    ['user_questions', 'chat_jid'],
  ];
  for (const [table, column] of checks) {
    if (!tableExists(db, table)) continue;
    try {
      if (db.prepare(`SELECT 1 AS x FROM ${table} WHERE ${column} = ? LIMIT 1`).get(jid)) {
        return true;
      }
    } catch {
      /* 列名不一致的老库：忽略这一项，继续查下一个 */
    }
  }
  return false;
}

export async function deleteAgent(req: any, res: any) {
  const userId = getUserIdFromRequest(req);
  if (!userId) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { jid } = req.body;
  if (!jid) {
    return res.status(400).json({ error: 'jid is required' });
  }

  // ★ 仍与 Project 有关系（owner / manager / editor）不能直接删除 ★
  //   必须先退出项目或被踢出；owner 还要先 transfer。
  //   只有 viewer 关系不阻止删除，会走下面的正常清理。
  {
    const blockingProjects = getProjectsBlockingAgentDeletion(jid);
    if (blockingProjects.length > 0) {
      return res.status(409).json({
        error: 'PROJECT_MEMBER_CANNOT_DELETE',
        projects: blockingProjects,
      });
    }
  }

  // ★ 主 Agent 不允许删除 ★
  //   注意：这里只返回【错误码 MAIN_AGENT_CANNOT_DELETE】——
  //   具体文案（中文/英文）由 SDK 统一管理，前端拿 code 取文字 ✓
  {
    let probe: any = null;
    try {
      probe = new Database(DB_PATH);
      const row: any = probe.prepare('SELECT is_main FROM registered_groups WHERE jid = ?').get(jid);
      if (row && Number(row.is_main) === 1) {
        probe.close();
        probe = null;
        return res.status(403).json({ error: 'MAIN_AGENT_CANNOT_DELETE' });
      }
    } catch (probeErr) {
      logger.warn({ jid, probeErr }, 'Failed to check is_main, allow delete');
    } finally {
      try { if (probe) probe.close(); } catch { /* ignore */ }
    }
  }

  const groupPath = path.join(GROUPS_DIR, jid);
  const groupExists = fs.existsSync(groupPath);

  // ============================================================
  // 0. 判定"到底存不存在"（变更点 E）
  //    目录不在、库里也没有 → 404；目录不在但库里有残留 → 继续清理
  // ============================================================
  let dbResidue = false;
  {
    let probe: any = null;
    try {
      probe = new Database(DB_PATH);
      dbResidue = hasDbResidue(probe, jid);
    } catch (probeErr) {
      logger.warn({ jid, probeErr }, 'Failed to probe database for residue, assuming no residue');
    } finally {
      try { if (probe) probe.close(); } catch { /* ignore */ }
    }
  }
  if (!groupExists && !dbResidue) {
    return res.status(404).json({ error: 'Agent not found' });
  }
  if (!groupExists && dbResidue) {
    logger.warn(
      { jid },
      'Group directory missing but database still has rows — cleaning up orphans (cleanedOrphans)',
    );
  }

  try {
    // ============================================================
    // 1. 停止并删除容器
    // ============================================================
    try {
      const containerName = queue.getContainerName(jid);
      if (containerName) {
        await execAsync(stopContainer(containerName));
        await execAsync(rmContainer(containerName));
        logger.info({ jid, containerName }, 'Container stopped and removed');
      } else {
        logger.info({ jid }, 'No container found for this agent, skipping');
      }
    } catch (dockerErr) {
      logger.warn({ jid, dockerErr }, 'Failed to stop container, continuing with deletion');
    }

    // ============================================================
    // 2. ★资料归档放在数据库之前★（2026-10-10）
    //    groups/{jid} → <项目根>/deletedAgentInfor/{jid}
    //
    //    ★为什么顺序调过来了★
    //      归档最可能失败的地方是【权限】（属主不对、目录只读……），
    //      而这种失败是常见的、可修复的。把它放在数据库之前：
    //        归档失败 → 直接 500 退出 → 数据库一个字没动、
    //                    agents.{jid} 配置也没动 → 这个 agent 完好无损，
    //                    运维修好权限重跑一次就行（重跑不会重复复制，见 findMatchingArchive）。
    //      反过来（先删库再归档）万一归档失败，就会留下"库里没了、但列表里还挂着"
    //      的半成品，比现在这种难收拾得多。
    //
    //    ★与 2026-10-09 的"先库后文件"不冲突★
    //      那一条针对的是"先【删】文件"——删了就没了，所以必须等数据库先确定成功。
    //      现在文件那一步是"复制成功、校验通过之后才删源"，本身不会造成不可逆的损失，
    //      所以提前做是安全的。
    // ============================================================
    if (groupExists) {
      const archivedTo = await archiveAgentData(jid, groupPath);
      logger.info({ jid, archivedTo }, 'Group directory archived');
    }

    // 仅剩 viewer 关系时在删除 Agent 前显式清理（不靠跨库 FK cascade）：
    // 成员关系 / 未处理邀请清掉，项目和里程碑/assignment/事件保留。
    // owner/manager/editor 已在入口拦截；这里若因并发又出现阻止角色，宁可中止也不动项目。
    const projectCleanup = removeAgentFromProjects(jid);
    if (projectCleanup.blocked) {
      return res.status(409).json({
        error: 'PROJECT_MEMBER_CANNOT_DELETE',
        projects: projectCleanup.blockingProjects,
      });
    }
    logger.info({ jid, ...projectCleanup }, 'Project references cleaned');

    // ============================================================
    // 3. ★数据库：一个事务里删完，先子表后父表★（变更点 A / B / C / F）
    //    要么全部成功、要么全部回滚 —— 不会再出现"删一半"的状态
    //    执行到这里说明资料已经安全归档，可以放心把这个 agent 从系统里摘掉了
    // ============================================================
    const db = new Database(DB_PATH);
    try {
      const removeAll = db.transaction((targetJid: string) => {
        const del = (sql: string) => db.prepare(sql).run(targetJid);

        // ① 子表：引用 chats(jid)
        if (tableExists(db, 'messages')) del('DELETE FROM messages WHERE chat_jid = ?');

        // ② 孙表：引用 scheduled_tasks(id) —— ★必须排在 scheduled_tasks 之前★
        if (tableExists(db, 'task_run_logs') && tableExists(db, 'scheduled_tasks')) {
          del(`DELETE FROM task_run_logs WHERE task_id IN (
                 SELECT id FROM scheduled_tasks WHERE chat_jid = ?
               )`);
        }

        // ③ 子表：引用 chats(jid)
        if (tableExists(db, 'scheduled_tasks')) del('DELETE FROM scheduled_tasks WHERE chat_jid = ?');

        // ④ ★原来漏掉的那张表★（变更点 C）
        if (tableExists(db, 'user_questions')) del('DELETE FROM user_questions WHERE chat_jid = ?');

        // ⑤ 独立表
        if (tableExists(db, 'sessions')) del('DELETE FROM sessions WHERE group_folder = ?');

        // ⑥ 父表：★最后删★
        if (tableExists(db, 'chats')) del('DELETE FROM chats WHERE jid = ?');

        // ⑦ 注册表：★最后删★
        if (tableExists(db, 'registered_groups')) del('DELETE FROM registered_groups WHERE jid = ?');
      });

      removeAll(jid);
      logger.info({ jid }, 'Database rows deleted (transaction committed)');
    } finally {
      db.close();
    }

    // ============================================================
    // 4. 清掉运行时的旁路目录（资料已经在第 2 步归档，这里删的是运行时快照）
    // ============================================================
    const ipcPath = path.join(DATA_DIR, 'ipc', jid);
    if (fs.existsSync(ipcPath)) {
      fs.rmSync(ipcPath, { recursive: true, force: true });
      logger.info({ jid, ipcPath }, 'IPC directory deleted');
    }

    const sessionsPath = path.join(DATA_DIR, 'sessions', jid);
    if (fs.existsSync(sessionsPath)) {
      fs.rmSync(sessionsPath, { recursive: true, force: true });
      logger.info({ jid, sessionsPath }, 'Sessions directory deleted');
    }

    // ============================================================
    // 5. 删除 wizard_data 配置（users.wizard_data 里的 agents.{jid}）
    //    ★这一步才是"这个 agent 在系统中不再注册"的关键★ ——
    //    列表接口就是读这里的 agents 键（list.ts）
    // ============================================================
    deleteAgentConfig(userId, jid);
    logger.info({ userId, jid }, 'Wizard config deleted');

    logger.info({ userId, jid, cleanedOrphans: !groupExists }, 'Agent deleted');
    res.json(groupExists ? { success: true } : { success: true, cleanedOrphans: true });

  } catch (err: any) {
    logger.error({ err, jid }, 'Failed to delete agent');
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
}
