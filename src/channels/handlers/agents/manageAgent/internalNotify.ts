/**
 * ============================================================
 * internalNotify.ts - Agent 相关【内部通知】路由
 * ============================================================
 *
 * 路由：POST /api/internal/agents-changed
 *
 * 谁调：ModelIPCService 的 Python 侧（agent/creator.py）
 *   主 agent 创建副 agent 成功后 ⇒ 回调本接口 ✓
 *   为什么不让后端自己刷：agent 创建走的是 Python（model-ipc-service），
 *   后端不参与 ✗，所以由 Python 主动通知 ✓
 *
 * 安全：只允许【本机】调用（Python 服务与后端同机 ✓）；
 *   挂载点：channels/index.ts 里 `this.app.use('/api/internal', internalNotifyRouter)`
 *   必须在 decryptRequest / authMiddleware 之前（Python 没有用户 token，也不发加密信封 ✓）
 * ============================================================
 */

import { Router } from 'express';
import { logger } from '../../../../logger.js';
import { notifyAgentsChanged } from '../../websocketHandler.js';

const router = Router();

/** 只允许本机（127.0.0.1 / ::1 / ::ffff:127.0.0.1） */
router.use((req: any, res: any, next: any) => {
  const ip = req.ip || '';
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip)) {
    return res.status(403).json({ error: 'internal only' });
  }
  next();
});

/**
 * POST /api/internal/agents-changed
 * body: { userId: string }
 *
 * 给该用户所有在线设备推 {type:'agents_changed'}
 * ⇒ App 立刻刷新 agent 列表 ✓（不用退出到实例 ✓）
 */
router.post('/agents-changed', (req: any, res: any) => {
  const userId = req.body && req.body.userId;
  if (!userId) {
    return res.status(400).json({ error: 'userId required' });
  }
  try {
    notifyAgentsChanged(String(userId));
    logger.info({ userId }, '[Internal] agents_changed pushed');
    res.json({ ok: true });
  } catch (err) {
    logger.error({ err, userId }, '[Internal] notify agents changed failed');
    res.status(500).json({ error: 'push failed' });
  }
});

export { router as internalNotifyRouter };
