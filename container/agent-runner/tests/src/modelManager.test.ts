/**
 * ============================================================
 * modelManager 模型管理模块测试
 * ============================================================
 * 
 * 测试所有模型适配器的加载和基本调用。
 * 遍历 builtin/models/ 下的所有适配器，逐一验证。
 * ============================================================
 */

import fs from 'fs';
import path from 'path';
import * as modelManager from '../../dist/src/modelManager.js';

// ============================================================
// 获取所有模型适配器
// ============================================================

const MODELS_DIR = path.join(__dirname, '../../dist/builtin/models');
const modelNames = fs.readdirSync(MODELS_DIR).filter((f) => {
  const stat = fs.statSync(path.join(MODELS_DIR, f));
  return stat.isDirectory();
});

// ============================================================
// 遍历所有适配器测试
// ============================================================

describe('modelManager', () => {
  // ============================================================
  // 所有适配器加载测试
  // ============================================================
  describe('all model adapters', () => {
    for (const name of modelNames) {
      it(`${name}: adapter can be imported`, async () => {
        const adapterPath = path.join(MODELS_DIR, name, 'index.js');
        const mod = await import(adapterPath);

        // 每个适配器必须导出 callModel 函数
        expect(typeof mod.callModel).toBe('function');
      });

      it(`${name}: config.json is valid`, () => {
        const configPath = path.join(MODELS_DIR, name, 'config.json');
        const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));

        // 必须有 name 和 defaultModel
        expect(typeof config.name).toBe('string');
        expect(config.name.length).toBeGreaterThan(0);
        expect(typeof config.defaultModel).toBe('string');
        expect(config.defaultModel.length).toBeGreaterThan(0);
      });
    }
  });

  // ============================================================
  // loadModel - 加载指定 provider
  // ============================================================
  describe('loadModel', () => {
    it('should throw when provider not configured', async () => {
      // provider 为空字符串
      await expect(
        modelManager.loadModel('test-group', {})
      ).rejects.toThrow('Model provider not configured');
    });

    it('should throw when adapter not found', async () => {
      // 设置 provider 为不存在的
      process.env.MODEL_PROVIDER = 'nonexistent_provider';
      
      await expect(
        modelManager.loadModel('test-group', {})
      ).rejects.toThrow();

      delete process.env.MODEL_PROVIDER;
    });
  });

  // ============================================================
  // generate - 模型未加载时抛出
  // ============================================================
  describe('generate', () => {
    it('should throw when model not loaded', async () => {
      await expect(
        modelManager.generate([])
      ).rejects.toThrow('Model not loaded');
    });
  });

  // ============================================================
  // loadModelOnce - 单例加载
  // ============================================================
  describe('loadModelOnce', () => {
    it('should throw when provider is empty', async () => {
      await expect(
        modelManager.loadModelOnce('test-group', {})
      ).rejects.toThrow('Model provider not configured');
    });
  });
});

// ============================================================
// 打印所有适配器信息
// ============================================================

describe('model adapters summary', () => {
  it('should list all available adapters', () => {
    expect(modelNames.length).toBeGreaterThan(0);
    console.log(`\n  available model adapters (${modelNames.length}): ${modelNames.join(', ')}`);
  });
});