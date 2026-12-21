/**
 * ============================================================
 * 许可证验证模块（专业版）
 * ============================================================
 * 
 * 本模块负责验证插件的 .license 签名。
 * 
 * 验证流程：
 *   1. 检查是否为专业版（社区版跳过验证）
 *   2. 读取插件目录下的 .license 文件
 *   3. 用内置公钥验证签名
 *   4. 签名有效则通过，无效则拒绝加载
 * 
 * .license 文件格式：
 *   {
 *     "pluginId": "xxx",
 *     "version": "1.0.0",
 *     "price": 0,
 *     ...
 *   }
 *   ---
 *   <Base64 签名>
 * 
 * 注意：
 *   - 公钥随镜像内置在 /app/dist/keys/public_key.pem
 *   - 只验证签名，不验证 userId（插件可被任何专业版用户使用）
 * 
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execSync } from 'child_process';
import { PRO_PUBLIC_KEY_PATH, BUILTIN_PATH, BUILTIN_SIGNATURE_PATH } from './constants.js';
import { config } from './config.js';
import { warn, error } from './logger.js';

/**
 * 验证插件许可证
 * 
 * @param pluginPath - 插件目录路径
 * @param pluginName - 插件名称（用于日志）
 * @returns true = 验证通过，false = 验证失败
 */
export async function validatePluginLicense(
  pluginPath: string,
  pluginName: string
): Promise<boolean> {
  // 社区版跳过验证
  if (!config.isPro) {
    return true;
  }

  // 检查 .license 文件是否存在
  const licensePath = path.join(pluginPath, '.license');
  if (!fs.existsSync(licensePath)) {
    warn(`[Validator] ${pluginName} missing .license, skipping.`);
    return false;
  }

  try {
    // 读取许可证文件
    const licenseData = fs.readFileSync(licensePath, 'utf8');
    const parts = licenseData.split('\n---\n');
    
    if (parts.length !== 2) {
      warn(`[Validator] ${pluginName} .license format invalid, skipping.`);
      return false;
    }

    const [data, signature] = parts;

    // 读取内置公钥
    if (!fs.existsSync(PRO_PUBLIC_KEY_PATH)) {
      error(`[Validator] Public key not found at ${PRO_PUBLIC_KEY_PATH}`);
      return false;
    }
    const publicKey = fs.readFileSync(PRO_PUBLIC_KEY_PATH, 'utf8');

    // 验证签名
    const verify = crypto.createVerify('SHA256');
    verify.update(data);
    verify.end();

    const isValid = verify.verify(
      {
        key: publicKey,
        padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
        saltLength: crypto.constants.RSA_PSS_SALTLEN_AUTO,
      },
      signature,
      'base64'
    );

    if (!isValid) {
      warn(`[Validator] ${pluginName} .license signature invalid, skipping.`);
      return false;
    }

    // 签名有效
    return true;
  } catch (err) {
    error(`[Validator] Failed to validate license for ${pluginName}:`, err);
    return false;
  }
}

/**
 * 批量验证插件许可证
 * 
 * @param plugins - 插件列表，每个元素包含 path 和 name
 * @returns 验证通过的插件名称列表
 */
export async function validatePlugins(
  plugins: Array<{ path: string; name: string }>
): Promise<string[]> {
  const validPlugins: string[] = [];

  for (const plugin of plugins) {
    const isValid = await validatePluginLicense(plugin.path, plugin.name);
    if (isValid) {
      validPlugins.push(plugin.name);
    }
  }

  return validPlugins;
}
// ============================================================
// builtin 目录完整性验证（专业版）
// ============================================================

/**
 * 验证 builtin 目录的签名
 * 
 * 专业版启动时调用，确保 builtin 目录未被篡改。
 * 签名无效时 Agent 应拒绝启动。
 * 
 * @returns true = 验证通过，false = 验证失败
 */
export async function validateBuiltinSignature(): Promise<boolean> {
  // 社区版跳过验证
  if (!config.isPro) {
    return true;
  }

  // 检查签名文件是否存在
  if (!fs.existsSync(BUILTIN_SIGNATURE_PATH)) {
    error(`[Validator] Builtin signature file not found at ${BUILTIN_SIGNATURE_PATH}`);
    return false;
  }

  // 检查公钥是否存在
  if (!fs.existsSync(PRO_PUBLIC_KEY_PATH)) {
    error(`[Validator] Public key not found at ${PRO_PUBLIC_KEY_PATH}`);
    return false;
  }

  const tempTar = '/tmp/builtin-current.tar.gz';

  try {
    // 1. 打包当前 builtin 目录
    const builtinDir = path.dirname(BUILTIN_PATH);
    const builtinName = path.basename(BUILTIN_PATH);
    execSync(`tar -czf ${tempTar} -C ${builtinDir} ${builtinName}`, {
      stdio: 'pipe',
    });

    // 2. 读取签名（Base64 格式）
    const signatureBase64 = fs.readFileSync(BUILTIN_SIGNATURE_PATH, 'utf8').trim();
    const signature = Buffer.from(signatureBase64, 'base64');

    // 3. 读取公钥
    const publicKey = fs.readFileSync(PRO_PUBLIC_KEY_PATH, 'utf8');

    // 4. 计算当前 builtin 的 SHA256
    const fileData = fs.readFileSync(tempTar);
    const hash = crypto.createHash('sha256').update(fileData).digest();

    // 5. 验证签名（PSS padding）
    const verify = crypto.createVerify('SHA256');
    verify.update(hash);
    verify.end();

    const isValid = verify.verify(
      {
        key: publicKey,
        padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
        saltLength: crypto.constants.RSA_PSS_SALTLEN_AUTO,
      },
      signature,
    );

    if (!isValid) {
      error('[Validator] Builtin directory signature invalid! The builtin folder may have been tampered with.');
    }

    return isValid;
  } catch (err) {
    error('[Validator] Failed to validate builtin signature:', err);
    return false;
  } finally {
    // 清理临时文件
    try {
      if (fs.existsSync(tempTar)) {
        fs.unlinkSync(tempTar);
      }
    } catch {
      // 忽略清理错误
    }
  }
}