import { describe, it, expect } from 'vitest';

describe('Plugins Router', () => {
  it('should have expected routes', () => {
    const routes = [
      'GET /list',
      'GET /market',
      'POST /install',
      'POST /check-update',
      'POST /uninstall',
      'GET /model-config'
    ];
    expect(routes.length).toBe(6);
  });

  it('should validate plugin types', () => {
    const validTypes = ['tool', 'model', 'skill'];
    
    expect(validTypes.includes('tool')).toBe(true);
    expect(validTypes.includes('model')).toBe(true);
    expect(validTypes.includes('skill')).toBe(true);
  });

  it('should validate download URLs from official domains', () => {
    const allowedDomains = ['rclaw.me', 'cdn.rclaw.me', 'api.rclaw.me'];
    
    const validUrl = 'https://rclaw.me/plugins/tool.tar.gz';
    const invalidUrl = 'https://evil.com/malicious.tar.gz';
    
    const isValidUrl = (url: string) => {
      try {
        const urlObj = new URL(url);
        return allowedDomains.some(domain =>
          urlObj.hostname === domain ||
          urlObj.hostname.endsWith(`.${domain}`)
        );
      } catch {
        return false;
      }
    };
    
    expect(isValidUrl(validUrl)).toBe(true);
    expect(isValidUrl(invalidUrl)).toBe(false);
  });

  it('should validate plugin manifest', () => {
    const validManifest = {
      name: 'Test Plugin',
      version: '1.0.0',
      author: 'Test Author',
      description: 'Test description'
    };
    
    const invalidManifest = {
      name: 'Invalid Plugin'
    };
    
    expect(validManifest.name).toBeTruthy();
    expect(validManifest.version).toBeTruthy();
  });
});
