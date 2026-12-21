/**
 * 配置管理模块
 * 读取/保存用户配置（API Key、隧道开关等）
 */

import fs from 'fs';
import path from 'path';
import { logger } from '../../logger.js';

// ★ 支持 env 覆盖 ★：默认还是 <cwd>/config.json（生产不变）；
//   测试指到临时目录，免得往仓库里写文件、也免得读到生产的隧道开关。
const CONFIG_PATH = process.env.CONFIG_PATH
  ? path.resolve(process.env.CONFIG_PATH)
  : path.join(process.cwd(), 'config.json');

export interface TunnelConfig {
  lanEnabled: boolean;      // 局域网隧道是否开启
  cloudEnabled: boolean;    // 云端隧道是否开启
  apiKey: string | null;    // API Key
  deviceId: string | null;  // 设备 ID
}

const defaultConfig: TunnelConfig = {
  lanEnabled: true,   // 默认开启局域网隧道，让用户可以直接用 IP 访问
  cloudEnabled: false,
  apiKey: null,
  deviceId: null
};

/**
 * 加载配置
 */
export function loadTunnelConfig(): TunnelConfig {
  if (!fs.existsSync(CONFIG_PATH)) {
    saveTunnelConfig(defaultConfig);
    return { ...defaultConfig };
  }
  
  try {
    const content = fs.readFileSync(CONFIG_PATH, 'utf8');
    const config = JSON.parse(content);
    return { ...defaultConfig, ...config };
  } catch (err) {
    console.error('failed to load config: ${err}');
    return { ...defaultConfig };
  }
}

/**
 * 保存配置
 */
export function saveTunnelConfig(config: TunnelConfig): void {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
 logger.info(`✅ config saved: ${CONFIG_PATH}`);
}

/**
 * 获取设备 ID（持久化）
 */
export function getDeviceId(): string {
  const config = loadTunnelConfig();
  if (config.deviceId) {
    return config.deviceId;
  }
  
  // 生成新的设备 ID
  const deviceId = `device_${Date.now()}_${Math.random().toString(36).substring(2, 10)}`;
  config.deviceId = deviceId;
  saveTunnelConfig(config);
  return deviceId;
}

