// ============================================================================
// tunnel.ts - 隧道模块（HTTP）
// ============================================================================
// 功能：接收外部 HTTP 请求，转发到内部 HTTP 服务
// 架构：
//   - 监听 0.0.0.0:3000（对外）
//   - HTTP 请求 → 转发到 127.0.0.1:3001（HTTP）
//   - WebSocket 升级请求 → 转发到 ws://127.0.0.1:3004
// ============================================================================

import http from 'http';
import httpProxy from 'http-proxy-node16';  
import WebSocket from 'ws';
import { logger } from '../../logger.js';

// ============================================================================
// 本地服务地址配置
// ============================================================================
const LOCAL_HTTP_URL = 'http://127.0.0.1:3001';   // 主程序 HTTP 地址
const LOCAL_WS_URL = 'ws://127.0.0.1:3004';       // 主程序 WebSocket 地址

// ============================================================================
// 创建 HTTP 代理（转发请求到主程序）
// ============================================================================
const httpProxyServer = httpProxy.createProxyServer({
  target: LOCAL_HTTP_URL,
  changeOrigin: true,
  xfwd: true,
  ws: false                     // 不处理 WebSocket，由专门代理处理
});

// ============================================================================
// 创建 WebSocket 代理
// ============================================================================
const wsProxyServer = httpProxy.createProxyServer({
  target: LOCAL_WS_URL,
  ws: true,
  changeOrigin: true
});

// ============================================================================
// 隧道状态
// ============================================================================
let tunnelServer: http.Server | null = null;

// ============================================================================
// 启动局域网隧道
// ============================================================================
export function startLanTunnel(): void {
  if (tunnelServer) {
    logger.warn('[Tunnel] LAN tunnel already started, no need to start again');
    return;
  }

  // ==========================================================================
  // 创建 HTTP 服务器（监听外部请求）
  // ==========================================================================
  tunnelServer = http.createServer((req, res) => {
    logger.debug(`[Tunnel] request: ${req.method} ${req.url}`);
    httpProxyServer.web(req, res);
  });

  // ==========================================================================
  // 处理 WebSocket 升级请求
  // ==========================================================================
  tunnelServer.on('upgrade', (req, socket, head) => {
    logger.debug(`[Tunnel] WebSocket upgrade request: ${req.url}`);
    wsProxyServer.ws(req, socket, head);
  });

  // ==========================================================================
  // HTTP 代理错误处理
  // ==========================================================================
  httpProxyServer.on('error', (err, req, res) => {
    logger.error({ err }, '[Tunnel] proxy error');
    if (res && typeof (res as http.ServerResponse).writeHead === 'function') {
      const response = res as http.ServerResponse;
      if (!response.headersSent) {
        response.writeHead(502, { 'Content-Type': 'text/plain' });
        response.end('Bad Gateway: Unable to reach local HTTP service');
      }
    }
  });

  // ==========================================================================
  // WebSocket 代理错误处理
  // ==========================================================================
  wsProxyServer.on('error', (err, req, socket, head) => {
    logger.error({ err }, '[Tunnel] WebSocket proxy error');
    if (socket && typeof (socket as any).destroy === 'function') {
      (socket as any).destroy();
    }
  });

  // ==========================================================================
  // 启动监听
  // ==========================================================================
  // ★ 可 env 覆盖 ★（默认仍 3000）：测试要避开正在运行的服务
  const TUNNEL_PORT = Number(process.env.TUNNEL_EXTERNAL_PORT) || 3000;
  tunnelServer.listen(TUNNEL_PORT, '0.0.0.0', () => {
    logger.info(`[Tunnel] ✅ HTTP tunnel started, listening on 0.0.0.0:${TUNNEL_PORT}`);
    logger.info(`[Tunnel] forward target: ${LOCAL_HTTP_URL}`);
    logger.info(`[Tunnel] WebSocket target: ${LOCAL_WS_URL}`);
  });
}

// ============================================================================
// 停止局域网隧道
// ============================================================================
export function stopLanTunnel(): void {
  if (tunnelServer) {
    tunnelServer.close(() => {
      logger.info('[Tunnel] LAN mode stopped');
    });
    tunnelServer = null;
  }
}

// ============================================================================
// 云端隧道
// ============================================================================
let cloudWs: WebSocket | null = null;

export function startCloudTunnel(
  apiKey: string,
  deviceId: string,
  cloudUrl: string = 'wss://tunnel.rclaw.com'
): void {
  if (cloudWs) {
    logger.warn('[CloudTunnel] already started, no need to start again');
    return;
  }

  logger.info(`[CloudTunnel] connecting to the cloud server: ${cloudUrl}`);

  cloudWs = new WebSocket(cloudUrl);

  cloudWs.on('open', () => {
    logger.info('[CloudTunnel] connected to the cloud server');
    cloudWs!.send(JSON.stringify({
      type: 'auth',
      apiKey,
      deviceId,
      timestamp: Date.now()
    }));
  });

  cloudWs.on('message', async (data: WebSocket.Data) => {
    try {
      const message = JSON.parse(data.toString());

      switch (message.type) {
        case 'request':
          await handleCloudRequest(message);
          break;
        case 'auth_success':
          logger.info('[CloudTunnel] authentication succeeded, tunnel established');
          if (message.subdomain) {
            logger.info(`[CloudTunnel] access address: https://${message.subdomain}.rclaw.com`);
          }
          break;
        case 'auth_failed':
          logger.error('[CloudTunnel] authentication failed:', message.error);
          stopCloudTunnel();
          break;
        case 'ping':
          if (cloudWs && cloudWs.readyState === WebSocket.OPEN) {
            cloudWs.send(JSON.stringify({ type: 'pong' }));
          }
          break;
        default:
          logger.debug(`[CloudTunnel] unknown message type: ${message.type}`);
      }
    } catch (err) {
      logger.error({ err }, '[CloudTunnel] message handling error');
    }
  });

  cloudWs.on('error', (err) => {
    logger.error({ err }, '[CloudTunnel] WebSocket error');
  });

  cloudWs.on('close', (code, reason) => {
    logger.info(`[CloudTunnel] connection closed: code=${code}, reason=${reason}`);
    cloudWs = null;
  });
}

async function handleCloudRequest(message: any): Promise<void> {
  const { id, method, path, headers, body } = message;

  logger.debug(`[CloudTunnel] forwarding request: ${method} ${path}`);

  try {
    const fetchOptions: RequestInit = {
      method,
      headers: {
        ...headers,
        'X-Forwarded-For': headers['x-forwarded-for'] || 'cloud',
        'X-Forwarded-Proto': 'http'
      }
    };

    if (body && (method === 'POST' || method === 'PUT' || method === 'PATCH')) {
      fetchOptions.body = body;
    }

    const response = await fetch(`${LOCAL_HTTP_URL}${path}`, fetchOptions);
    const responseBody = await response.text();

    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      responseHeaders[key] = value;
    });

    if (cloudWs && cloudWs.readyState === WebSocket.OPEN) {
      cloudWs.send(JSON.stringify({
        type: 'response',
        id,
        status: response.status,
        headers: responseHeaders,
        body: responseBody
      }));
    }

    logger.debug(`[CloudTunnel] request completed: ${method} ${path} -> ${response.status}`);

  } catch (err) {
    logger.error({ err, path }, '[CloudTunnel] forwarding failed');

    if (cloudWs && cloudWs.readyState === WebSocket.OPEN) {
      cloudWs.send(JSON.stringify({
        type: 'response',
        id,
        status: 502,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ error: 'Bad Gateway', message: 'Unable to reach local service' })
      }));
    }
  }
}

export function stopCloudTunnel(): void {
  if (cloudWs) {
    cloudWs.close();
    cloudWs = null;
    logger.info('[CloudTunnel] stopped');
  }
}

export function getTunnelStatus(): {
  lanEnabled: boolean;
  cloudEnabled: boolean;
  cloudConnected: boolean;
} {
  return {
    lanEnabled: tunnelServer !== null,
    cloudEnabled: cloudWs !== null,
    cloudConnected: cloudWs !== null && cloudWs.readyState === WebSocket.OPEN
  };
}

export function getLocalServiceUrls(): {
  http: string;
  ws: string;
} {
  return {
    http: LOCAL_HTTP_URL,
    ws: LOCAL_WS_URL
  };
}
