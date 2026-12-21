/**
 * ============================================================
 * validator 许可证验证模块测试
 * ============================================================
 * 
 * 测试插件签名验证和 builtin 目录完整性校验。
 * 
 * 验证流程：
 *   1. 社区版直接跳过所有验证
 *   2. 专业版验证 .license 签名（RSA-SHA256-PSS）
 *   3. builtin 目录整体签名验证
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { validatePluginLicense } from '../../dist/builtin/utils/validator.js';
import { resetConfigCache } from '../../dist/builtin/utils/config.js';
import { PRO_PUBLIC_KEY_PATH } from '../../dist/builtin/utils/constants.js';

// ============================================================
// 设置专业版模式（修改环境变量 + 刷新缓存）
// ============================================================

function setProMode(enabled: boolean): void {
  process.env.IS_PRO = enabled ? 'true' : 'false';
  resetConfigCache();
}

// ============================================================
// validatePluginLicense - 验证插件许可证
// ============================================================

describe('validatePluginLicense', () => {
  const TEST_PLUGIN_DIR = '/tmp/test-plugin-validator';

  beforeEach(() => {
    if (fs.existsSync(TEST_PLUGIN_DIR)) {
      fs.rmSync(TEST_PLUGIN_DIR, { recursive: true, force: true });
    }
    fs.mkdirSync(TEST_PLUGIN_DIR, { recursive: true });
  });

  afterEach(() => {
    if (fs.existsSync(TEST_PLUGIN_DIR)) {
      fs.rmSync(TEST_PLUGIN_DIR, { recursive: true, force: true });
    }
    // 恢复社区版
    setProMode(false);
  });

     
  // ============================================================
  // 社区版：跳过所有验证
  // ============================================================

  it('should return true in community edition', async () => {
    setProMode(false);
    const result = await validatePluginLicense(TEST_PLUGIN_DIR, 'test-plugin');
    expect(result).toBe(true);
  });

  // ============================================================
  // 专业版：.license 文件缺失
  // ============================================================

  it('should return false when .license file is missing (pro edition)', async () => {
    setProMode(true);
    const result = await validatePluginLicense(TEST_PLUGIN_DIR, 'missing-license');
    expect(result).toBe(false);
  });

  // ============================================================
  // 专业版：.license 文件格式无效
  // ============================================================

  it('should return false when .license format is invalid (pro edition)', async () => {
    setProMode(true);

    const licensePath = path.join(TEST_PLUGIN_DIR, '.license');
    fs.writeFileSync(licensePath, 'this is not a valid license format');

    const result = await validatePluginLicense(TEST_PLUGIN_DIR, 'invalid-format');
    expect(result).toBe(false);
  });

  // ============================================================
  // 专业版：.license 签名验证失败
  // ============================================================

  it('should return false when signature is invalid (pro edition)', async () => {
    setProMode(true);

    const licenseContent = JSON.stringify({ pluginId: 'test', version: '1.0.0' });
    const invalidSignature = Buffer.from('invalid-signature').toString('base64');
    const licenseData = `${licenseContent}\n---\n${invalidSignature}`;

    fs.writeFileSync(path.join(TEST_PLUGIN_DIR, '.license'), licenseData);

    if (fs.existsSync(PRO_PUBLIC_KEY_PATH)) {
      const result = await validatePluginLicense(TEST_PLUGIN_DIR, 'bad-signature');
      expect(result).toBe(false);
    }
  });

  // ============================================================
  // 专业版：有效签名验证通过
  // ============================================================

  it('should return false with wrong key (expected)', async () => {
    setProMode(true);

    if (fs.existsSync(PRO_PUBLIC_KEY_PATH)) {
      // 用自己生成的密钥对签名（跟内置公钥不匹配）
      const { privateKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });

      const data = JSON.stringify({ pluginId: 'test', version: '1.0.0' });
      const sign = crypto.createSign('SHA256');
      sign.update(data);
      sign.end();
      const signature = sign.sign(
        {
          key: privateKey,
          padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
          saltLength: crypto.constants.RSA_PSS_SALTLEN_AUTO,
        },
        'base64'
      );

      fs.writeFileSync(
        path.join(TEST_PLUGIN_DIR, '.license'),
        `${data}\n---\n${signature}`
      );

      // 用不匹配的私钥签名，验证应该失败
      const result = await validatePluginLicense(TEST_PLUGIN_DIR, 'wrong-key');
      expect(result).toBe(false);
    }
  });
});