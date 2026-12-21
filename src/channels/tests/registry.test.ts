import { describe, it, expect, beforeEach } from 'vitest';
import {
  registerChannel,
  getChannelFactory,
  getRegisteredChannelNames
} from '../registry.js';

describe('Channel Registry', () => {
  beforeEach(() => {
    // 清理注册表，防止测试间相互影响
    // 注意：由于 registry 是模块级变量，需要用其他方式重置
  });

  it('should register a channel factory', () => {
    const factory = () => null;
    registerChannel('test-channel', factory);
    expect(getChannelFactory('test-channel')).toBe(factory);
  });

  it('should return undefined for non-existent channel', () => {
    expect(getChannelFactory('non-existent')).toBeUndefined();
  });

  it('should return all registered channel names', () => {
    registerChannel('channel1', () => null);
    registerChannel('channel2', () => null);
    const names = getRegisteredChannelNames();
    expect(names).toContain('channel1');
    expect(names).toContain('channel2');
  });

  it('should overwrite existing channel with same name', () => {
    const factory1 = () => null;
    const factory2 = () => null;
    registerChannel('duplicate', factory1);
    registerChannel('duplicate', factory2);
    expect(getChannelFactory('duplicate')).toBe(factory2);
  });
});
