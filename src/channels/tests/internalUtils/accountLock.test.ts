import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  isAccountLocked,
  recordFailedAttempt,
  clearFailedAttempts
} from '../../internalUtils/accountLock.js';

describe('Account Lock', () => {
  const testEmail = 'test@example.com';

  beforeEach(() => {
    // 清除测试前的失败记录
    clearFailedAttempts(testEmail);
  });

  it('should return not locked for new account', () => {
    const result = isAccountLocked(testEmail);
    expect(result.locked).toBe(false);
  });

  it('should record failed attempts without locking', () => {
    for (let i = 0; i < 4; i++) {
      const result = recordFailedAttempt(testEmail);
      expect(result.locked).toBe(false);
    }
    expect(isAccountLocked(testEmail).locked).toBe(false);
  });

  it('should lock account after max failed attempts', () => {
    for (let i = 0; i < 4; i++) {
      recordFailedAttempt(testEmail);
    }
    
    const result = recordFailedAttempt(testEmail);
    expect(result.locked).toBe(true);
    expect(result.remainingSeconds).toBe(300);
  });

  it('should report locked status for locked account', () => {
    for (let i = 0; i < 5; i++) {
      recordFailedAttempt(testEmail);
    }
    
    const result = isAccountLocked(testEmail);
    expect(result.locked).toBe(true);
    expect(result.remainingSeconds).toBeGreaterThan(0);
  });

  it('should clear failed attempts on success', () => {
    recordFailedAttempt(testEmail);
    clearFailedAttempts(testEmail);
    
    const result = isAccountLocked(testEmail);
    expect(result.locked).toBe(false);
  });
});
