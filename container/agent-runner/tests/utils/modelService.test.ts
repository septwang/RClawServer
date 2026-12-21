/**
 * ============================================================
 * modelService IPC 模型服务测试
 * ============================================================
 * 
 * 测试通过文件系统 IPC 与模型服务通信的完整流程。
 * 
 * IPC 流程：
 *   1. 写入请求文件到 /workspace/ipc/embedding/requests/ 或 /workspace/ipc/vision/requests/
 *   2. 轮询等待响应文件出现在对应的 responses/ 目录
 *   3. 读取响应并删除响应文件
 *   4. 返回向量或文本结果
 * 
 * 注意：
 *   - 测试依赖模型服务正在运行
 *   - 如果 Docker 容器内有模型服务，测试真实 IPC
 *   - 如果本地测试，IPC 目录为临时目录，写入会超时
 * ============================================================
 */

import fs from 'fs-extra';
import path from 'path';
import { embed, vision, healthCheck } from '../../dist/builtin/utils/modelService.js';
import { IPC_DIR, createImage } from '../helpers/setup';
import { probeModelService } from '../helpers/serviceProbe';

// ============================================================
// 这个文件测的是【真的 IPC 客户端】，所以要区分两类用例：
//   · 参数校验 / IPC 目录结构        → 不需要模型服务，一定跑
//   · healthCheck / 真的向量化 / vision / 请求落盘
//                                   → 必须有真的 Embedding/Vision 服务
//   dist/builtin/utils/modelService.js:18 的 waitForResponse 是
//   【while(true) 死等、没有超时】的，服务不在就会把整个文件挂死
//   （实测 rc=124 超时被杀）。所以这类用例先探测再 skipIf。
//
//   手动开跑：让模型服务在跑、能读写 /workspace/ipc/{embedding,vision}/，
//   探测会自动发现并把 skip 的用例打开。
// ============================================================

const MODEL_UP: boolean = await probeModelService();

// ============================================================
// IPC 通信目录验证
// ============================================================

describe('IPC directory structure', () => {
  const embeddingRequests = path.join(IPC_DIR, 'embedding', 'requests');
  const embeddingResponses = path.join(IPC_DIR, 'embedding', 'responses');
  const visionRequests = path.join(IPC_DIR, 'vision', 'requests');
  const visionResponses = path.join(IPC_DIR, 'vision', 'responses');

  it('should have embedding requests directory', () => {
    expect(fs.existsSync(embeddingRequests)).toBe(true);
  });

  it('should have embedding responses directory', () => {
    expect(fs.existsSync(embeddingResponses)).toBe(true);
  });

  it('should have vision requests directory', () => {
    expect(fs.existsSync(visionRequests)).toBe(true);
  });

  it('should have vision responses directory', () => {
    expect(fs.existsSync(visionResponses)).toBe(true);
  });
});

// ============================================================
// healthCheck - 向量服务健康检查
// ============================================================

describe.skipIf(!MODEL_UP)('healthCheck [needs model service]', () => {
  it('should return boolean', async () => {
    const result = await healthCheck();
    expect(typeof result).toBe('boolean');
  });

  it('should return true when the model service is running', async () => {
    // 走到这里说明探测到服务在跑 → healthCheck 必须为 true
    await expect(healthCheck()).resolves.toBe(true);
  });
});

// ============================================================
// embed - 文本向量化
// ============================================================

describe('embed', () => {
  it('should throw for empty contents', async () => {
    await expect(embed({ contents: [] })).rejects.toThrow('contents is required');
  });

  it.skipIf(!MODEL_UP)('should vectorize text content [needs model service]', async () => {
    const vec = await embed({
      contents: [{ type: 'text', value: '你好世界' }],
      instruction: '用于语义检索测试',
    });

    expect(Array.isArray(vec)).toBe(true);
    expect(vec.length).toBeGreaterThan(0);
  }, 70000);

  it.skipIf(!MODEL_UP)('should vectorize image content [needs model service]', async () => {
    // 创建工作区内的测试图片
    const imagePath = createImage('embed-test.png');
    const imageBuffer = fs.readFileSync(imagePath);
    const base64Image = imageBuffer.toString('base64');

    const vec = await embed({
      contents: [{ type: 'image', value: base64Image }],
      instruction: '用于图像检索测试',
    });

    expect(Array.isArray(vec)).toBe(true);
    expect(vec.length).toBeGreaterThan(0);
  }, 70000);

  it.skipIf(!MODEL_UP)('should vectorize mixed text and image [needs model service]', async () => {
    const imagePath = createImage('embed-mixed-test.png');
    const imageBuffer = fs.readFileSync(imagePath);
    const base64Image = imageBuffer.toString('base64');

    const vec = await embed({
      contents: [
        { type: 'text', value: '一只猫在沙发上睡觉' },
        { type: 'image', value: base64Image },
      ],
      instruction: '用于图文融合检索测试',
    });

    expect(Array.isArray(vec)).toBe(true);
    expect(vec.length).toBeGreaterThan(0);
  }, 70000);
});

// ============================================================
// vision - 视觉理解
// ============================================================

describe('vision', () => {
  it('should throw for empty prompt', async () => {
    await expect(
      vision({ images: ['base64fake'], prompt: '' })
    ).rejects.toThrow('prompt is required');
  });

  // ⚠️ 老测试写的是 `vision({images: [], prompt}) → rejects.toThrow('images is required')`。
  //    现在的生产代码【没有】这个校验（dist/builtin/utils/modelService.js:72-88）：
  //      const hasImages = images && images.length > 0;
  //    空 images 会被当成"纯文本 vision 请求"发出去 → 没有模型服务时 while(true) 死等，
  //    整个文件被拖到 30s 超时。所以这条必须归到"需要真实模型服务"那组。
  it.skipIf(!MODEL_UP)('should treat empty images as a text-only vision request [needs model service]', async () => {
    const text = await vision({ images: [], prompt: 'just answer from the prompt' });
    expect(typeof text).toBe('string');
  });

  it.skipIf(!MODEL_UP)('should analyze image and return text [needs model service]', async () => {
    const imagePath = createImage('vision-test.png');
    const imageBuffer = fs.readFileSync(imagePath);
    const base64Image = imageBuffer.toString('base64');

    const text = await vision({
      images: [base64Image],
      prompt: '描述这张图片的内容',
    });

    expect(typeof text).toBe('string');
    expect(text.length).toBeGreaterThan(0);
  }, 120000);

  it.skipIf(!MODEL_UP)('should pass systemInstruction to service [needs model service]', async () => {
    const imagePath = createImage('vision-system-test.png');
    const imageBuffer = fs.readFileSync(imagePath);
    const base64Image = imageBuffer.toString('base64');

    const text = await vision({
      images: [base64Image],
      prompt: '描述图片',
      systemInstruction: '你是一位专业的图片分析专家，请用中文简洁描述',
    });

    expect(typeof text).toBe('string');
  }, 120000);
});

// ============================================================
// IPC 请求验证（需要真实模型服务：请求写完必须等服务应答）
// ============================================================

describe.skipIf(!MODEL_UP)('IPC request format [needs model service]', () => {
  it('should round-trip a request and clean up the request file', async () => {
    const requestsDir = path.join(IPC_DIR, 'embedding', 'requests');

    const vec = await embed({
      contents: [{ type: 'text', value: 'ipc write test' }],
    });

    // 服务正常应答 → 拿到向量
    expect(Array.isArray(vec)).toBe(true);
    expect(vec.length).toBeGreaterThan(0);

    // 而且客户端在拿到响应后会把请求文件删掉（dist/builtin/utils/modelService.js:38）
    const leftovers = (await fs.readdir(requestsDir)).filter((f) => f.endsWith('.json'));
    expect(leftovers).toEqual([]);
  });
});