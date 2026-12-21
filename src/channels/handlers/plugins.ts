/**
 * 插件管理模块
 * 
 * 支持三种插件类型：
 * - tool: 工具插件，安装到 plugins/tools/
 * - model: 模型插件，安装到 plugins/models/
 * - skill: 技能插件，安装到 plugins/skills/
 * 
 * 安全机制：
 * - 下载地址必须来自官方域名 (rclaw.me)
 * - Pro 版本支持签名验证
 */

import { Router } from 'express';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { exec } from 'child_process';
import { promisify } from 'util';
import { logger } from '../../logger.js';

const execAsync = promisify(exec);
const router = Router();

// ============================================================
// 配置常量
// ============================================================

const PLUGINS_DIR = process.env.PLUGINS_DIR || path.join(process.cwd(), 'plugins');
const BUILTIN_PLUGINS_DIR = path.join(process.cwd(), 'container', 'agent-runner', 'dist', 'builtin');
const PUBLIC_KEY_PATH = process.env.PUBLIC_KEY_PATH || path.join(process.cwd(), 'public_key.pem');
const EDITION = process.env.EDITION || 'community';

// 官方域名白名单
const ALLOWED_DOMAINS = ['rclaw.me', 'cdn.rclaw.me', 'api.rclaw.me'];

// 插件类型到目录的映射
const TYPE_DIR_MAP: Record<string, string> = {
  tool: 'tools',
  model: 'models',
  skill: 'skills' 
};

// ============================================================
// 辅助函数
// ============================================================

/**
 * 验证下载地址是否来自官方域名
 */
function isValidDownloadUrl(url: string): boolean {
  try {
    const urlObj = new URL(url);
    return ALLOWED_DOMAINS.some(domain =>
      urlObj.hostname === domain ||
      urlObj.hostname.endsWith(`.${domain}`)
    );
  } catch (err) {
    logger.debug({ err, url }, '[PluginInstall] invalid download URL format');
    return false;
  }
}

/**
 * 验证插件签名（Pro 版本）
 */
function verifySignature(filePath: string, sigPath: string): boolean {
  if (EDITION !== 'pro') return true;
  
  try {
    const publicKey = fs.readFileSync(PUBLIC_KEY_PATH, 'utf8');
    const verify = crypto.createVerify('SHA256');
    const fileData = fs.readFileSync(filePath);
    verify.update(fileData);
    const signature = fs.readFileSync(sigPath, 'utf8');
    return verify.verify(publicKey, signature, 'base64');
  } catch (err) {
    logger.error({ err }, 'Signature verification failed');
    return false;
  }
}

/**
 * 扫描目录获取插件列表
 */
function scanPluginsFromDir(baseDir: string, typeDir: string): any[] {
  const plugins: any[] = [];
  const fullPath = path.join(baseDir, typeDir);
  
  if (!fs.existsSync(fullPath)) return plugins;
  
  const items = fs.readdirSync(fullPath);
  for (const item of items) {
    const pluginPath = path.join(fullPath, item);
    if (!fs.statSync(pluginPath).isDirectory()) continue;
    
    // 读取 manifest.json
    const manifestPath = path.join(pluginPath, 'manifest.json');
    let manifest: any = {};
    
    if (fs.existsSync(manifestPath)) {
      try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      } catch (err) {
        logger.warn({ err, item }, 'Failed to parse manifest');
      }
    }
    
    plugins.push({
      id: item,
      name: manifest.name || item,
      version: manifest.version || '1.0.0',
      author: manifest.author || 'unknown',
      description: manifest.description || '',
      builtin: baseDir === BUILTIN_PLUGINS_DIR,
      installedAt: manifest.installedAt || null,
    });
  }
  
  return plugins;
}

// ============================================================
// API 路由
// ============================================================

/**
 * 获取插件列表
 * GET /api/plugins/list?type=tool|model|skill
 */
router.get('/list', (req, res) => {
  const { type } = req.query;
  if (!type || typeof type !== 'string') {
    return res.status(400).json({ error: 'type is required' });
  }
  
  const typeDir = TYPE_DIR_MAP[type];
  if (!typeDir) {
    return res.status(400).json({ error: 'Invalid plugin type' });
  }
  
  const plugins: any[] = [];
  
  // 1. 扫描内置插件
  const builtinPlugins = scanPluginsFromDir(BUILTIN_PLUGINS_DIR, typeDir);
  plugins.push(...builtinPlugins);
  
  // 2. 扫描用户安装的插件
  const userPlugins = scanPluginsFromDir(PLUGINS_DIR, typeDir);
  
  // 去重：用户插件覆盖内置同名插件
  const userPluginIds = new Set(userPlugins.map(p => p.id));
  const filteredBuiltin = builtinPlugins.filter(p => !userPluginIds.has(p.id));
  
  res.json({ plugins: [...filteredBuiltin, ...userPlugins] });
});

/**
 * 获取插件市场列表（从官网 API 获取）
 * GET /api/plugins/market?type=tool|model|skill
 */
router.get('/market', async (req, res) => {
  const { type } = req.query;
  if (!type || typeof type !== 'string') {
    return res.status(400).json({ error: 'type is required' });
  }
  
  try {
    const response = await fetch(`https://api.rclaw.me/market/${type}s`);
    if (!response.ok) {
      throw new Error(`Market API returned ${response.status}`);
    }
    const data = await response.json();
    res.json(data);
  } catch (err: any) {
    logger.error({ err, type }, 'Failed to fetch market list');
    res.status(500).json({ error: err.message });
  }
});

/**
 * 安装插件
 * POST /api/plugins/install
 * Body: { type, pluginId, downloadUrl, signature }
 */
router.post('/install', async (req, res) => {
  const { type, pluginId, downloadUrl, signature } = req.body;
  
  if (!type || !pluginId || !downloadUrl) {
    return res.status(400).json({ error: 'type, pluginId and downloadUrl are required' });
  }
  
  const typeDir = TYPE_DIR_MAP[type];
  if (!typeDir) {
    return res.status(400).json({ error: 'Invalid plugin type' });
  }
  
  // 验证下载地址来自官方域名
  if (!isValidDownloadUrl(downloadUrl)) {
    return res.status(403).json({ error: 'Download source not allowed' });
  }
  
  const targetDir = path.join(PLUGINS_DIR, typeDir, pluginId);
  const tempDir = path.join(PLUGINS_DIR, '.temp', pluginId);
  const tempFile = path.join(tempDir, `${pluginId}.tar.gz`);
  const sigFile = path.join(tempDir, `${pluginId}.sig`);
  
  try {
    fs.mkdirSync(tempDir, { recursive: true });
    
    // 下载插件包
    const response = await fetch(downloadUrl);
    if (!response.ok) {
      throw new Error(`Download failed: ${response.status}`);
    }
    const buffer = await response.arrayBuffer();
    fs.writeFileSync(tempFile, Buffer.from(buffer));
    
    // 验证签名（Pro 版本）
    if (signature) {
      fs.writeFileSync(sigFile, signature);
      if (!verifySignature(tempFile, sigFile)) {
        fs.rmSync(tempDir, { recursive: true, force: true });
        return res.status(403).json({ error: 'Signature verification failed' });
      }
    } else if (EDITION === 'pro') {
      fs.rmSync(tempDir, { recursive: true, force: true });
      return res.status(403).json({ error: 'Signature required for pro edition' });
    }
    
    // 解压
    const { execFileSync } = require('child_process');
    try {
      execFileSync('tar', ['-xzf', tempFile, '-C', tempDir], { stdio: 'pipe' });
    } catch (err) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      return res.status(500).json({ error: 'Failed to extract plugin package' });
    }
    
    // 查找解压后的目录
    let extractedPath = tempDir;
    const entries = fs.readdirSync(tempDir);
    const possibleDir = entries.find(e => 
      fs.statSync(path.join(tempDir, e)).isDirectory() && e === pluginId
    );
    if (possibleDir) {
      extractedPath = path.join(tempDir, possibleDir);
    }
    
    // 验证 manifest.json
    const manifestPath = path.join(extractedPath, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      return res.status(400).json({ error: 'Invalid plugin: missing manifest.json' });
    }
    
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    
    if (!manifest.name || !manifest.version) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      return res.status(400).json({ error: 'Invalid plugin: missing name or version in manifest.json' });
    }
    
    // 检查版本（如果已安装，版本相同则拒绝）
    let existingVersion = null;
    if (fs.existsSync(targetDir)) {
      const existingManifestPath = path.join(targetDir, 'manifest.json');
      if (fs.existsSync(existingManifestPath)) {
        try {
          const existingManifest = JSON.parse(fs.readFileSync(existingManifestPath, 'utf8'));
          existingVersion = existingManifest.version;
        } catch (err) {
          logger.warn({ err, pluginId }, 'Failed to parse existing manifest');
        }
      }
    }
    
    if (existingVersion && existingVersion === manifest.version) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      return res.status(409).json({ error: `Plugin ${pluginId} version ${manifest.version} already installed` });
    }
    
    // 删除旧版本
    if (fs.existsSync(targetDir)) {
      fs.rmSync(targetDir, { recursive: true, force: true });
      logger.info({ pluginId, oldVersion: existingVersion, newVersion: manifest.version }, 'Updating plugin');
    }
    
    // 复制到目标目录
    fs.cpSync(extractedPath, targetDir, { recursive: true });
    
    // 清理临时文件
    fs.rmSync(tempDir, { recursive: true, force: true });
    
    logger.info({ pluginId, type, version: manifest.version }, 'Plugin installed');
    res.json({ 
      success: true, 
      version: manifest.version, 
      updated: !!existingVersion 
    });
    
  } catch (err: any) {
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    logger.error({ err, pluginId }, 'Failed to install plugin');
    res.status(500).json({ error: err.message });
  }
});

/**
 * 检查插件更新
 * POST /api/plugins/check-update
 * Body: { type, pluginId, currentVersion }
 */
router.post('/check-update', async (req, res) => {
  const { type, pluginId, currentVersion } = req.body;
  
  if (!type || !pluginId || !currentVersion) {
    return res.status(400).json({ error: 'type, pluginId and currentVersion are required' });
  }
  
  try {
    const response = await fetch(`https://api.rclaw.me/market/${type}s/${pluginId}/version`, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' }
    });
    
    if (!response.ok) {
      return res.status(response.status).json({ error: 'Failed to fetch latest version' });
    }
    
    const data = await response.json() as {
      version: string;
      changelog?: string;
      releaseDate?: string;
      downloadUrl?: string;
    };
    
    const latestVersion = data.version;
    const hasUpdate = latestVersion !== currentVersion;
    
    res.json({
      pluginId,
      currentVersion,
      latestVersion,
      hasUpdate,
      changelog: data.changelog || null,
      releaseDate: data.releaseDate || null,
      downloadUrl: data.downloadUrl || null
    });
  } catch (err: any) {
    logger.error({ err, pluginId }, 'Failed to check update');
    res.status(500).json({ error: err.message });
  }
});

/**
 * 卸载插件
 * POST /api/plugins/uninstall
 * Body: { type, pluginId }
 */
router.post('/uninstall', (req, res) => {
  const { type, pluginId } = req.body;
  
  if (!type || !pluginId) {
    return res.status(400).json({ error: 'type and pluginId are required' });
  }
  
  const typeDir = TYPE_DIR_MAP[type];
  if (!typeDir) {
    return res.status(400).json({ error: 'Invalid plugin type' });
  }
  
  const targetDir = path.join(PLUGINS_DIR, typeDir, pluginId);
  if (!fs.existsSync(targetDir)) {
    return res.status(404).json({ error: 'Plugin not found' });
  }
  
  // 删除插件
  fs.rmSync(targetDir, { recursive: true, force: true });
  
  logger.info({ pluginId, type }, 'Plugin uninstalled');
  res.json({ success: true });
});

// ============================================================
// 模型配置接口
// ============================================================

/**
 * 获取模型配置
 * GET /api/plugins/model-config?pluginId=xxx
 */
router.get('/model-config', (req, res) => {
  const { pluginId } = req.query;
  if (!pluginId || typeof pluginId !== 'string') {
    return res.status(400).json({ error: 'pluginId is required' });
  }
  
  // 1. 先检查内置模型目录
  const builtinConfigPath = path.join(BUILTIN_PLUGINS_DIR, 'models', pluginId, 'config.json');
  if (fs.existsSync(builtinConfigPath)) {
    try {
      const config = JSON.parse(fs.readFileSync(builtinConfigPath, 'utf-8'));
      // 内置模型有 logo.png 就转 Base64
      const logoPath = path.join(BUILTIN_PLUGINS_DIR, 'models', pluginId, 'logo.png');
      if (fs.existsSync(logoPath)) {
        const logoData = fs.readFileSync(logoPath);
        config.logoBase64 = 'data:image/png;base64,' + logoData.toString('base64');
      }
      return res.json(config);
    } catch (err) {
      logger.warn({ err, pluginId }, 'Failed to parse builtin model config');
    }
  }
  
  // 2. 再检查用户安装的模型目录
  const userConfigPath = path.join(PLUGINS_DIR, 'models', pluginId, 'config.json');
  if (fs.existsSync(userConfigPath)) {
    try {
      const config = JSON.parse(fs.readFileSync(userConfigPath, 'utf-8'));
      // 用户模型有 logo.png 就转 Base64
      const logoPath = path.join(PLUGINS_DIR, 'models', pluginId, 'logo.png');
      if (fs.existsSync(logoPath)) {
        const logoData = fs.readFileSync(logoPath);
        config.logoBase64 = 'data:image/png;base64,' + logoData.toString('base64');
      }
      return res.json(config);
    } catch (err) {
      logger.warn({ err, pluginId }, 'Failed to parse user model config');
    }
  }
  
  // 3. 都没有，返回 404
  res.status(404).json({ error: 'Model config not found' });
});

export default router;