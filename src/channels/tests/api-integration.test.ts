import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'crypto';

// 模拟API请求函数
const mockApiRequest = async (endpoint: string, options: any = {}) => {
  // 模拟网络延迟
  await new Promise(resolve => setTimeout(resolve, 100));
  
  // 提取相对路径
  const relativeEndpoint = endpoint.replace(/^http:\/\/localhost:\d+/, '');
  
  // 模拟认证错误（登录和注册不需要认证）
  if (!options.headers?.Authorization && !relativeEndpoint.includes('/auth/login') && !relativeEndpoint.includes('/auth/register')) {
    return { status: 401, data: { error: 'Unauthorized' } };
  }
  
  // 模拟不同端点的响应
  switch (relativeEndpoint) {
    case '/auth/register':
      return { status: 201, data: { message: 'User registered successfully' } };
    case '/auth/login':
      return { 
        status: 200, 
        data: { 
          token: 'mock-jwt-token',
          user: { id: '1', email: 'test@example.com' }
        } 
      };
    case '/auth/me':
      return { 
        status: 200, 
        data: { 
          user: { id: '1', email: 'test@example.com', name: 'Test User' }
        } 
      };
    case '/agents':
      return { 
        status: 200, 
        data: { 
          agents: [
            { id: '1', name: 'Test Agent', status: 'active' }
          ]
        } 
      };
    case '/tasks':
      return { 
        status: 200, 
        data: { 
          tasks: [
            { id: '1', title: 'Test Task', status: 'pending' }
          ]
        } 
      };
    default:
      return { status: 404, data: { error: 'Not found' } };
  }
};

// 模拟加密工具
class CryptoUtil {
  static generateKeyPair() {
    return crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
  }

  static encrypt(data: string, publicKey: string) {
    const buffer = Buffer.from(data, 'utf8');
    return crypto.publicEncrypt(publicKey, buffer).toString('base64');
  }

  static decrypt(encryptedData: string, privateKey: string) {
    const buffer = Buffer.from(encryptedData, 'base64');
    return crypto.privateDecrypt(privateKey, buffer).toString('utf8');
  }

  static sign(data: string, privateKey: string) {
    const sign = crypto.createSign('sha256');
    sign.update(data);
    sign.end();
    return sign.sign({
      key: privateKey,
      padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
      saltLength: crypto.constants.RSA_PSS_SALTLEN_AUTO
    }, 'base64');
  }

  static verify(data: string, signature: string, publicKey: string) {
    const verify = crypto.createVerify('sha256');
    verify.update(data);
    verify.end();
    return verify.verify({
      key: publicKey,
      padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
      saltLength: crypto.constants.RSA_PSS_SALTLEN_AUTO
    }, Buffer.from(signature, 'base64'));
  }
}

// API测试类
class APITester {
  private baseUrl: string;
  private token: string | null;
  private privateKey: string;
  private publicKey: string;

  constructor(baseUrl: string = 'http://localhost:3000') {
    this.baseUrl = baseUrl;
    this.token = null;
    const { privateKey, publicKey } = CryptoUtil.generateKeyPair();
    this.privateKey = privateKey;
    this.publicKey = publicKey;
  }

  async login(email: string, password: string) {
    const response = await mockApiRequest(`${this.baseUrl}/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ email, password })
    });

    if (response.status === 200) {
      this.token = response.data.token ?? null;   // 响应体里 token 是可选的 ⇒ 归一到 string | null
    }

    return response;
  }

  async request(endpoint: string, options: any = {}) {
    const headers = {
      'Content-Type': 'application/json',
      ...options.headers
    };

    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }

    // 加密请求数据（如果需要）
    if (options.body && options.encrypt) {
      const encryptedData = CryptoUtil.encrypt(JSON.stringify(options.body), this.publicKey);
      options.body = JSON.stringify({ encrypted: encryptedData });
    }

    return mockApiRequest(`${this.baseUrl}${endpoint}`, {
      ...options,
      headers
    });
  }

  // 全流程测试方法
  async runFullTestFlow() {
    const results: any[] = [];

    // 1. 测试登录
    const loginResponse = await this.login('test@example.com', 'password123');
    results.push({ test: 'Login', status: loginResponse.status, data: loginResponse.data });

    if (loginResponse.status !== 200) {
      return { success: false, results };
    }

    // 2. 测试获取用户信息
    const meResponse = await this.request('/auth/me');
    results.push({ test: 'Get User Info', status: meResponse.status, data: meResponse.data });

    // 3. 测试获取代理列表
    const agentsResponse = await this.request('/agents');
    results.push({ test: 'Get Agents', status: agentsResponse.status, data: agentsResponse.data });

    // 4. 测试获取任务列表
    const tasksResponse = await this.request('/tasks');
    results.push({ test: 'Get Tasks', status: tasksResponse.status, data: tasksResponse.data });

    // 5. 测试加密请求
    const encryptedResponse = await this.request('/agents', {
      method: 'POST',
      body: { name: 'New Agent' },
      encrypt: true
    });
    results.push({ test: 'Encrypted Request', status: encryptedResponse.status, data: encryptedResponse.data });

    // 检查所有测试是否成功
    const allSuccess = results.every(result => result.status >= 200 && result.status < 300);

    return { success: allSuccess, results };
  }
}

describe('API Integration Tests', () => {
  let apiTester: APITester;

  beforeEach(() => {
    apiTester = new APITester();
  });

  it('should run full API test flow', async () => {
    const result = await apiTester.runFullTestFlow();
    console.log('Full test flow results:', result);
    expect(result.success).toBe(true);
  });

  it('should handle authentication errors', async () => {
    // 创建一个没有登录的测试器
    const unauthenticatedTester = new APITester();
    const response = await unauthenticatedTester.request('/auth/me');
    expect(response.status).toBe(401);
  });

  it('should test encryption and decryption', () => {
    const testData = 'Test data for encryption';
    const { privateKey, publicKey } = CryptoUtil.generateKeyPair();
    
    const encrypted = CryptoUtil.encrypt(testData, publicKey);
    const decrypted = CryptoUtil.decrypt(encrypted, privateKey);
    
    expect(decrypted).toBe(testData);
  });

  it('should test digital signatures', () => {
    const testData = 'Test data for signing';
    const { privateKey, publicKey } = CryptoUtil.generateKeyPair();
    
    const signature = CryptoUtil.sign(testData, privateKey);
    const isValid = CryptoUtil.verify(testData, signature, publicKey);
    
    expect(isValid).toBe(true);
  });

  it('should test all API endpoints', async () => {
    await apiTester.login('test@example.com', 'password123');
    
    const endpoints = [
      '/auth/me',
      '/agents',
      '/tasks'
    ];
    
    for (const endpoint of endpoints) {
      const response = await apiTester.request(endpoint);
      expect(response.status).toBe(200);
    }
  });
});

// 导出测试工具类，以便在其他地方使用
export { APITester, CryptoUtil };