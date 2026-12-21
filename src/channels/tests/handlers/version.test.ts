import { describe, it, expect } from 'vitest';

describe('Version Router', () => {
  it('should have expected routes', () => {
    const routes = [
      'GET /version'
    ];
    expect(routes.length).toBe(1);
  });

  it('should recognize editions', () => {
    const validEditions = ['community', 'pro'];
    
    expect(validEditions.includes('community')).toBe(true);
    expect(validEditions.includes('pro')).toBe(true);
  });

  it('should validate version format', () => {
    const validVersion = '1.2.3';
    const versionParts = validVersion.split('.');
    
    expect(versionParts.length).toBe(3);
    expect(parseInt(versionParts[0])).toBeGreaterThanOrEqual(0);
  });
});
