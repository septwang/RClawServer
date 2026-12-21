/**
 * ============================================================
 * list_available_agents 工具 - 获取可用 Agent 列表
 * ============================================================
 * 
 * 先通过 IPC 请求主程序刷新 available_groups.json 快照，
 * 然后读取快照文件返回最新的 Agent 列表。
 * 
 * 使用场景：
 *   - 任何 Agent 想知道有哪些其他 Agent 可用
 *   - 注册或删除 Agent 后，获取最新列表
 *   - Agent 间协作时查找其他 Agent 的 JID
 * 
 * 注意事项：
 *   - 任何 Agent 都可以调用（refresh_groups IPC 已放开权限）
 *   - 等待 2 秒让主程序完成快照刷新
 * 
 * ============================================================
 * 踩坑记录
 * ============================================================
 * 
 * 【坑1】快照文件不实时
 *   现象: 注册/删除 Agent 后，available_groups.json 还是旧数据
 *   原因: 快照文件只在容器启动时写入一次
 *   修复: 本工具先触发 refresh_groups IPC，主程序刷新快照后再读取
 *   教训: IPC 快照文件不会自动更新，需要主动触发刷新
 * 
 * 【坑2】isMain 字段缺失
 *   现象: 子 Agent 无法识别哪个是主 Agent
 *   原因: 快照文件中有 isMain，但工具返回时没有包含
 *   修复: 在返回的 agents 数组中加上 isMain 字段
 */

import fs from 'fs';
import path from 'path';
import { writeIpcFile } from '../../utils/ipctool.js';
import { config } from '../../utils/config.js';
import { IPC_TASKS_DIR } from '../../utils/constants.js';

const IPC_ROOT = '/workspace/ipc';
const groupFolder = config.groupFolder;

export async function execute() {
  // 1. 触发刷新群组快照（任何 Agent 都可以调用）
  writeIpcFile(IPC_TASKS_DIR, {
    type: 'refresh_groups',
    groupFolder,
    timestamp: new Date().toISOString(),
  });
  
  // 2. 等待主程序处理并重写快照文件
  await new Promise(resolve => setTimeout(resolve, 2000));
  
  // 3. 读取快照文件
  const snapshotPath = path.join(IPC_ROOT, 'available_groups.json');
  if (!fs.existsSync(snapshotPath)) {
    return { 
      success: false,
      error: 'Group snapshot file does not exist',
      agents: [],
      count: 0 
    };
  }
  
  try {
    const data = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8'));
    const groups = data.groups || [];
    
    return {
      success: true,
      agents: groups.map((g: any) => ({
        jid: g.jid,
        name: g.name,
        lastActivity: g.lastActivity,
        isRegistered: g.isRegistered,
        isMain: g.isMain || false,  // 新增：标识是否是主 Agent
        // 归属账号（账号 id / 用户姓名 / 邮箱）——Agent 能知道其他 Agent 是谁的
        owner: g.owner || null,
      })),
      // 自己不在 agents 里；单独给出自己的归属，Agent 才能回答"我是谁的"
      self: data.self || null,
      count: groups.length,
      lastSync: data.lastSync,
      message: groups.length > 0 
        ? `There are ${groups.length} available Agents` 
        : 'No available agents found.',
    };
  } catch (err) {
    return { 
      success: false, 
      error: 'Failed to parse snapshot file',
      agents: [],
      count: 0 
    };
  }
}

export const metadata = {
  name: 'list_available_agents',
  description: 'Get all available Agent lists. Returns jid, name, isMain flag, lastActivity, registration status, and owner account (accountId, accountName, accountEmail) for each agent. Also returns self with the calling Agent’s own owner info.',
  parameters: [],   // ★ 必须是数组（同上）★
  returns: {
    success: 'boolean - Whether successful',
    agents: 'array - Agent list, each item contains jid, name, isMain, lastActivity, isRegistered, owner {accountId, accountName, accountEmail}',
    self: 'object - the calling Agent itself with its owner info (nullable)',
    count: 'number - Agent quantity',
    lastSync: 'string - Snapshot last synchronization time',
    message: 'string - Result message'
  },
  tags: ['agent', 'list', 'discovery', 'multi-agent']
};
