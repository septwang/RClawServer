// ============================================================================
// agentConfig.ts - Agent 配置读写
// ============================================================================
// 职责：
//   1. 读取 Agent 的 .env 配置文件
//   2. 更新 Agent 的 .env 配置文件
//   3. 配置存储在 groups/{jid}/.env 文件中
// ============================================================================
//
// 配置文件格式：
//   KEY=VALUE
//   每行一个键值对，支持 # 开头的注释
//
// 示例：
//   MODEL_PROVIDER=openai
//   MODEL_API_KEY=sk-xxx
//   MODEL_NAME=gpt-4
//
// 注意：
//   - 此模块只操作 .env 文件，不涉及其他配置
//   - 配置变更后需要重启 Agent 容器才能生效
// ============================================================================

import fs from 'fs';
import path from 'path';

/** groups 目录路径，可从环境变量覆盖 */
const GROUPS_DIR = process.env.GROUPS_DIR || path.join(process.cwd(), 'groups');

/**
 * 获取 Agent 配置
 * 
 * 从 groups/{jid}/.env 文件读取配置，返回键值对对象
 * 
 * @param jid - Agent ID（文件夹名）
 * @returns 配置键值对对象，文件不存在时返回空对象
 * 
 * 解析规则：
 *   - 空行跳过
 *   - # 开头的注释行跳过
 *   - 格式为 KEY=VALUE 的行被解析
 *   - 等号前后的空格会被 trim
 * 
 * 示例：
 *   const config = getAgentConfig('001');
 *   console.log(config.MODEL_PROVIDER); // 'openai'
 */
export function getAgentConfig(jid: string): Record<string, string> {
  const groupPath = path.join(GROUPS_DIR, jid);
  const envPath = path.join(groupPath, '.env');
  const config: Record<string, string> = {};

  // 文件不存在时返回空对象
  if (!fs.existsSync(envPath)) {
    return config;
  }

  // 读取并解析文件
  const content = fs.readFileSync(envPath, 'utf8');
  content.split('\n').forEach(line => {
    const trimmed = line.trim();
    // 跳过空行和注释行
    if (trimmed && !trimmed.startsWith('#')) {
      const eqIndex = trimmed.indexOf('=');
      if (eqIndex > 0) {
        const key = trimmed.slice(0, eqIndex).trim();
        const value = trimmed.slice(eqIndex + 1).trim();
        config[key] = value;
      }
    }
  });

  return config;
}

/**
 * 更新 Agent 配置
 * 
 * 合并新配置到现有配置，然后写回 .env 文件
 * 
 * @param jid - Agent ID（文件夹名）
 * @param newConfig - 要更新的配置（会与现有配置合并，同名的会被覆盖）
 * 
 * 注意：
 *   - 此方法会保留现有配置中未在 newConfig 中出现的键值对
 *   - 文件不存在时会自动创建
 *   - 配置变更后需要重启 Agent 容器
 * 
 * 示例：
 *   updateAgentConfig('001', { MODEL_TEMPERATURE: '0.8' });
 */
export function updateAgentConfig(jid: string, newConfig: Record<string, string>): void {
  const groupPath = path.join(GROUPS_DIR, jid);
  const envPath = path.join(groupPath, '.env');
  
  // 读取现有配置
  const existingConfig = getAgentConfig(jid);
  
  // 合并配置（新配置覆盖旧配置）
  const mergedConfig = { ...existingConfig, ...newConfig };
  
  // 转换为 KEY=VALUE 格式的数组
  const lines = Object.entries(mergedConfig).map(([k, v]) => `${k}=${v}`);
  
  // 确保目录存在
  if (!fs.existsSync(groupPath)) {
    fs.mkdirSync(groupPath, { recursive: true });
  }
  
  // 写入文件
  fs.writeFileSync(envPath, lines.join('\n'));
}
