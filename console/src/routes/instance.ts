/**
 * ============================================================
 * routes/instance.ts - RClaw 实例状态与控制
 * ============================================================
 *
 * 挂载：/api/instance  （需登录 + super_admin 或 company_admin，见 server.ts）
 *
 * 四个接口：
 *   GET  /status       实例状态（进程 / 端口 / 脚本门槛）
 *   POST /start        只执行 start.sh
 *   POST /stop         只执行 stop.sh
 *   POST /restart      先 stop.sh 再 start.sh
 *   GET  /restart-log  最近一次操作的日志（路径有白名单校验）
 *
 * 为什么公司管理员也能操作：
 *   换完 API Key 的人就是他，让他自己重启，不用喊运维。
 *   员工没有这个权限。
 */

import { Router } from 'express';

import { clientIp, requireRole } from '../auth.js';
import { writeAudit } from '../db.js';
import {
  getInstanceStatus,
  isSafeLogPath,
  readRestartLog,
  runInstanceAction,
  type InstanceAction,
} from '../instance.js';

const router = Router();

router.use(requireRole('super_admin', 'company_admin'));

/** GET /api/instance/status */
router.get('/status', async (_req, res) => {
  res.json(await getInstanceStatus());
});

/** 三个动作共用一个处理器，只是 action 不同 */
function actionHandler(action: InstanceAction) {
  return (req: import('express').Request, res: import('express').Response) => {
    const result = runInstanceAction(action);

    writeAudit({
      userId: req.user!.id,
      action: `instance.${action}`,
      detail: {
        by: req.user!.role,
        ok: result.ok,
        log: result.logFile,
        error: result.error,
      },
      ip: clientIp(req),
    });

    if (!result.ok) {
      res.status(409).json({ error: result.error });
      return;
    }

    const messages: Record<InstanceAction, string> = {
      start: '启动已开始：正在执行 start.sh，RClaw 就绪前接口不可用。',
      stop: '停止已开始：正在执行 stop.sh。',
      restart: '重启已开始：先执行 stop.sh 再执行 start.sh，期间 RClaw 接口短暂不可用。',
    };

    res.json({ ok: true, action, logFile: result.logFile, message: messages[action] });
  };
}

/**
 * POST /api/instance/start | /stop | /restart
 *
 * 立刻返回，真正的脚本在独立进程组里跑。
 * 前端随后轮询 /status 看结果，并拉 /restart-log 看输出。
 */
router.post('/start', actionHandler('start'));
router.post('/stop', actionHandler('stop'));
router.post('/restart', actionHandler('restart'));

/**
 * GET /api/instance/restart-log?path=<可选>
 *
 * 不带 path 就返回最近一次操作的日志尾部。
 * 带 path 时必须通过白名单校验（只允许项目 logs/ 下的 console-restart-*.log），
 * 否则就变成一个任意文件读取漏洞了。
 */
router.get('/restart-log', async (req, res) => {
  const requested = req.query.path ? String(req.query.path) : null;

  if (requested && !isSafeLogPath(requested)) {
    res.status(400).json({ error: '非法的日志路径' });
    return;
  }

  const logFile = requested ?? (await getInstanceStatus()).lastRestartLog;
  res.json({ logFile, log: readRestartLog(logFile) });
});

export default router;
