import { describe, it, expect, vi } from 'vitest';
import {
  getTunnelStatus,
  getLocalServiceUrls
} from '../../internalUtils/tunnel.js';

describe('Tunnel', () => {
  it('should get local service urls', () => {
    const urls = getLocalServiceUrls();
    expect(urls.http).toBe('http://127.0.0.1:3001');
    expect(urls.ws).toBe('ws://127.0.0.1:3004');
  });

  it('should get tunnel status', () => {
    const status = getTunnelStatus();
    expect(status).toEqual({
      lanEnabled: expect.any(Boolean),
      cloudEnabled: expect.any(Boolean),
      cloudConnected: expect.any(Boolean)
    });
  });
});
