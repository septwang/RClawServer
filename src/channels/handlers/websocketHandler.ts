// ============================================================================
// websocketHandler.ts - WebSocket 消息处理器
// ============================================================================
// 职责：
//   1. 处理 WebSocket 连接生命周期（认证、消息路由）
//   2. 与 websocketCrypto.ts 配合完成加解密
//   3. 管理会话映射（sessionId → ws/ userId/ deviceId）
//   4. 实现单点登录（同一用户新连接踢掉旧连接）
//   5. 处理客户端退出消息，主动关闭连接
//   6. 处理用户文件上传（写入 media 目录）
//   7. Agent 消息推送（v3.0 结构化，不转 base64，前端按需加载）
// ============================================================================
//
// 改动记录
// ============================================================================
//
// v3.0 (2026-05-12) - 结构化消息，去掉 base64 推送：
//   - sendToAgent 签名改为接收结构化数据 { type, id, to, content, caption, text, timestamp, groupFolder }
//   - 消息推送格式改为 { type, id, to, content, caption, text, timestamp, from: 'agent' }
//   - 删除 formatMessage 函数（特殊标记处理已废弃）
//   - 删除 convertMediaToBase64 函数（不再转 base64）
//   - 删除 MIME_TYPES、MEDIA_TYPES、isTextFile、TEXT_EXTS 常量和函数
//   - 媒体文件只传文件名，前端通过 getMedia/readFile API 按需加载
//   - 用户文件上传处理（handleEncryptedMessage 中的 file_upload 分支）保持不变
//
// v2.0 - 旧版特殊标记方案（已废弃）：
//   - formatMessage 处理 [IMAGE]/[FILE]/[LINK] 等文本标记
//   - sendToAgent 接收 (jid, text) 字符串参数
//   - 媒体文件转 base64 后推送
// ============================================================================

import { WebSocket } from 'ws';
import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import * as wsCrypto from '../internalUtils/websocketCrypto.js';
import { logger } from '../../logger.js';
import { getUserWizardData } from './agents/shared/utils.js';   // ★和 listAgents 同一个 helper ✓★
import { buildAgentState, buildAgentStateBrief } from './agents/session/status.js';
import { getPendingUserQuestion } from '../../db.js';
import { cancelAgentTurn, consumeCancelledClientMsgId } from '../../index.js';
import { handleAskAnswer } from '../../ipc.js';

import { resolveAgentName } from '../../agent-name.js';
/** 上传超时计时器：agent → timeout */
const uploadTimers = new Map<string, ReturnType<typeof setTimeout>>();

// ============================================================================
// 配置常量
// ============================================================================

const STORE_DIR = process.env.STORE_DIR || path.join(process.cwd(), 'store');
const USER_DB_PATH = path.join(STORE_DIR, 'local-users.db');

// ============================================================================
// 会话映射（内存存储）
// ============================================================================
// wsClients: sessionId → WebSocket 对象
// userIdToSessionId: userId → sessionId（用于单点登录）
// sessionIdToUserId: sessionId → userId
// sessionIdToDeviceId: sessionId → deviceId
// ============================================================================

const wsClients = new Map<string, WebSocket>();
const userIdToSessionId = new Map<string, string>();

// 会话对应 token 的 iat：改密时用于和 password_changed_at 比对。
const sessionIdToIat = new Map<string, number>();

/** 账号状态或改密时间是否已让该会话失效（查询失败时保守放行，不误踢）。 */
function getSessionRevokeReason(userId: string, iat: number): string | null {
    try {
        const db = new Database(USER_DB_PATH, { readonly: true });
        try {
            const row = db.prepare('SELECT status, password_changed_at FROM users WHERE id = ?').get(userId) as
                { status?: string; password_changed_at?: number | null } | undefined;
            if (!row) return 'AUTH_USER_NOT_FOUND';
            if (String(row.status || '') === 'disabled') return 'AUTH_ACCOUNT_DISABLED';
            if (row.password_changed_at && iat < Number(row.password_changed_at)) return 'AUTH_PASSWORD_CHANGED';
            return null;
        } finally {
            db.close();
        }
    } catch (err) {
        logger.warn({ err, userId }, '[WS] account status check failed; keeping session');
        return null;
    }
}

function tokenIatOf(token: string | undefined): number {
    if (!token) return 0;
    try {
        const decoded = jwt.decode(token) as any;
        return Number(decoded?.iat || 0);
    } catch {
        return 0;
    }
}

/** 发 auth_lost 控制帧并关闭连接；前端 webview.js 收到后会退回实例页。 */
function sendSessionLost(ws: WebSocket): void {
    try {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'kicked', reason: 'auth_lost' }));
    } catch { /* ignore */ }
    try { ws.close(); } catch { /* ignore */ }
}

/** 中台通知后，立即踢掉该账号的内存在线会话（事件驱动，不轮询）。 */
export function kickUserSessions(userId: string, reason = 'auth_lost'): number {
    let kicked = 0;
    for (const [sessionId, uid] of [...sessionIdToUserId.entries()]) {
        if (uid !== userId) continue;
        const ws = wsClients.get(sessionId);
        if (!ws) continue;
        try {
            if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify({ type: 'kicked', reason }));
                ws.close();
            }
        } catch (err) {
            logger.warn({ err, userId }, '[WS] kickUserSessions failed');
        }
        kicked++;
    }
    return kicked;
}

// ---------------------------------------------------------------------------
// 连接心跳（服务端主动探测）
//   · 每 5 秒发一次 {type:'ping'}
//   · 10 秒内没收到**任何**数据（含客户端回的 pong）→ 判定链路已死 → terminate
//   为什么需要：手机断网时不会有 FIN/RST 到达，socket 停在半开状态，
//   服务端若不主动探测，可能要等 TCP 自己超时（几分钟~几十分钟）才知道。
// ---------------------------------------------------------------------------
const HEARTBEAT_INTERVAL_MS = 5 * 1000;
const HEARTBEAT_TIMEOUT_MS = 10 * 1000;
const heartbeatTimers = new WeakMap<WebSocket, ReturnType<typeof setInterval>>();

function startHeartbeat(ws: WebSocket): void {
    (ws as any).__lastSeen = Date.now();
    const timer = setInterval(() => {
        const last = (ws as any).__lastSeen || 0;
        if (Date.now() - last > HEARTBEAT_TIMEOUT_MS) {
            logger.warn('[WS] heartbeat timeout (no response for 10s), forcing disconnect');
            clearInterval(timer);
            heartbeatTimers.delete(ws);
            try { ws.terminate(); } catch (_) { /* ignore */ }
            return;
        }
        try { ws.send(JSON.stringify({ type: 'ping' })); } catch (_) { /* ignore */ }
    }, HEARTBEAT_INTERVAL_MS);
    heartbeatTimers.set(ws, timer);
}

function stopHeartbeat(ws: WebSocket): void {
    const t = heartbeatTimers.get(ws);
    if (t) { clearInterval(t); heartbeatTimers.delete(ws); }
}
const sessionIdToUserId = new Map<string, string>();

/**
 * ★给某个用户的所有在线连接推一条"agent 列表变了"★（用户 2026-10-18）
 *
 *   什么时候调：agent 创建成功后 ✓
 *     · Python 侧（主 agent 建副 agent）⇒ POST /api/internal/agents-changed ⇒ 本函数
 *   前端收到 {type:'agents_changed'} ⇒ 外壳转给主题 ⇒ 主题 refreshAgents() ✓
 *
 *   加密口径与其它推送一致：encrypted_message 信封 ✓
 */
export function notifyAgentsChanged(userId: string): void {
  const payload = JSON.stringify({ type: 'agents_changed' });
  for (const [sessionId, uid] of sessionIdToUserId.entries()) {
    if (uid !== userId) continue;
    const ws = wsClients.get(sessionId);
    const deviceId = sessionIdToDeviceId.get(sessionId);
    if (!ws || ws.readyState !== WebSocket.OPEN || !deviceId) continue;
    try {
      const enc = wsCrypto.encryptMessage(deviceId, payload);
      if (enc) ws.send(JSON.stringify({ type: 'encrypted_message', data: enc }));
    } catch (err) {
      logger.warn({ err, userId }, '[WS] notifyAgentsChanged failed');
    }
  }
}

/**
 * 账号主人有待处理的 Project 邀请 / 所有权转移请求发生变化时推送。
 * 前端收到后重新拉 GET /api/projects/authorizations/pending。
 */
export function notifyProjectAuthorizationsChanged(userId: string): void {
  const payload = JSON.stringify({ type: 'project_authorizations_changed' });
  for (const [sessionId, uid] of sessionIdToUserId.entries()) {
    if (uid !== userId) continue;
    const ws = wsClients.get(sessionId);
    const deviceId = sessionIdToDeviceId.get(sessionId);
    if (!ws || ws.readyState !== WebSocket.OPEN || !deviceId) continue;
    try {
      const enc = wsCrypto.encryptMessage(deviceId, payload);
      if (enc) ws.send(JSON.stringify({ type: 'encrypted_message', data: enc }));
    } catch (err) {
      logger.warn({ err, userId }, '[WS] notifyProjectAuthorizationsChanged failed');
    }
  }
}
/**
 * 账号主人有待处理的注册邀请码授权发生变化时推送。
 * 前端收到后重新拉 GET /api/account-invite-authorizations/pending。
 */
export function notifyAccountInviteAuthorizationsChanged(userId: string): void {
  const payload = JSON.stringify({ type: 'account_invite_authorizations_changed' });
  for (const [sessionId, uid] of sessionIdToUserId.entries()) {
    if (uid !== userId) continue;
    const ws = wsClients.get(sessionId);
    const deviceId = sessionIdToDeviceId.get(sessionId);
    if (!ws || ws.readyState !== WebSocket.OPEN || !deviceId) continue;
    try {
      const enc = wsCrypto.encryptMessage(deviceId, payload);
      if (enc) ws.send(JSON.stringify({ type: 'encrypted_message', data: enc }));
    } catch (err) {
      logger.warn({ err, userId }, '[WS] notifyAccountInviteAuthorizationsChanged failed');
    }
  }
}

const sessionIdToDeviceId = new Map<string, string>();

// ============================================================================
// Channel 实例引用（用于调用 opts.onMessage 等回调）
// ============================================================================

let channelInstance: any = null;

// ============================================================================
// 辅助函数
// ============================================================================

/**
 * 生成随机会话 ID（使用加密安全的随机数）
 *
 * 使用 crypto.randomBytes 生成密码学安全的随机数
 * 相比 Math.random() 更安全，防止会话 ID 被预测
 *
 * @returns 16 位十六进制会话 ID
 */
function generateSessionId(): string {
    return crypto.randomBytes(8).toString('hex');
}

/**
 * 发送错误消息给客户端
 */
function sendError(ws: WebSocket, error: string): void {
    const deviceId = (ws as any).deviceId;
    const frame = { type: 'error', error };
    // 【阶段 4】已协商出 AES 密钥 → 走端到端加密；
    // 认证阶段（还没有密钥）只能明文，客户端此时也解不开。
    if (deviceId && wsCrypto.isReady(deviceId)) {
        try {
            const enc = wsCrypto.encryptMessage(deviceId, JSON.stringify(frame));
            if (enc) {
                ws.send(JSON.stringify({ type: 'encrypted_message', data: enc }));
                return;
            }
        } catch (_) { /* 加密失败则降级为明文 */ }
    }
    ws.send(JSON.stringify(frame));
}

// ============================================================================
// 根据 Agent JID 查找所属用户 ID
// ============================================================================
// 实现优化：
//   - 使用 try-finally 确保数据库连接始终关闭
//   - 提前在 SQL 中过滤，避免加载所有用户的 wizard_data
//   - 返回后立即关闭连接
// ============================================================================

function getUserIdByAgentJid(jid: string): string | null {
    if (!jid || typeof jid !== 'string') {
        return null;
    }

    const db = new Database(USER_DB_PATH);
    try {
        // 遍历所有用户，找到包含该 agent 的用户
        const rows = db.prepare('SELECT id, wizard_data FROM users').all() as { id: string; wizard_data: string | null }[];

        for (const row of rows) {
            if (!row.wizard_data) continue;
            try {
                const wizard = JSON.parse(row.wizard_data);
                if (wizard.agents?.[jid]) return row.id;
            } catch (err) {
                // JSON 解析失败，跳过该用户
                logger.debug({ err }, '[WebSocket] failed to parse user wizard_data');
            }
        }
        return null;
    } finally {
        db.close();
    }
}

/**
 * ★ 这个用户名下有哪些 agent ★（和 GET /api/agents/list 用的是同一条路 ✓）
 *   listAgents 里就是：getUserWizardData(userId).agents ⇒ Object.keys ✓
 *   ⇒ 一个用户一份 wizard_data ✓ 只读 ✓ 不建表 ▸ 不改结构 ✓
 */
function myAgentJids(userId: string): string[] {
    if (!userId) return [];
    try {
        const wizardData: any = getUserWizardData(userId) || {};
        return Object.keys(wizardData.agents || {});
    } catch (err) {
        logger.warn({ err, userId }, '[WebSocket] failed to read user agents');
        return [];
    }
}

// ============================================================================
// 认证消息处理（混合加密）
// ============================================================================
// 流程：
//   1. 解密认证消息（RSA + AES）
//   2. 验证 JWT token
//   3. 生成会话 ID
//   4. 单点登录：踢掉同一用户的旧连接
//   5. 保存会话映射
//   6. 返回 auth_success
// ============================================================================

async function handleAuth(ws: WebSocket, msg: any): Promise<void> {
    const { device_id, encrypted_key, encrypted_data, signature } = msg;

    if (!device_id || !encrypted_key || !encrypted_data || !signature) {
        sendError(ws, '认证消息格式错误');
        ws.close();
        return;
    }

    const result = wsCrypto.decryptAuthMessage(device_id, encrypted_key, encrypted_data, signature);

    if (!result.success) {
        ws.send(JSON.stringify({ type: 'auth_failed', error: result.error }));
        ws.close();
        return;
    }

    const sessionId = generateSessionId();
    const userId = result.userId!;
    const tokenIat = tokenIatOf(result.token);
    const revokeReason = getSessionRevokeReason(userId, tokenIat);
    if (revokeReason) {
        logger.info({ userId, revokeReason }, '[WS] rejecting session: account changed/disabled');
        sendSessionLost(ws);
        wsCrypto.removeSession(device_id);
        return;
    }

    // 存储会话映射
    wsClients.set(sessionId, ws);
    sessionIdToUserId.set(sessionId, userId);
    sessionIdToDeviceId.set(sessionId, device_id);
    sessionIdToIat.set(sessionId, tokenIat);
    (ws as any).sessionId = sessionId;
    (ws as any).userId = userId;
    (ws as any).deviceId = device_id;

    // 单点登录：踢掉同一用户的旧连接
    const oldSessionId = userIdToSessionId.get(userId);
    // 防竞态：只有"旧会话仍是当前映射"时才踢，避免把刚连上来的新连接踢掉
    if (oldSessionId && oldSessionId !== sessionId &&
        userIdToSessionId.get(userId) === oldSessionId) {
        const oldWs = wsClients.get(oldSessionId);
        if (oldWs?.readyState === WebSocket.OPEN) {
            oldWs.send(JSON.stringify({ type: 'kicked', reason: '新设备登录' }));
            oldWs.close();
        }
        wsClients.delete(oldSessionId);
        sessionIdToUserId.delete(oldSessionId);
        sessionIdToDeviceId.delete(oldSessionId);
        sessionIdToIat.delete(oldSessionId);
    }
    userIdToSessionId.set(userId, sessionId);

    // 启动服务端心跳（用于及时发现手机断网等半开连接）
    stopHeartbeat(ws);
    startHeartbeat(ws);

    // 更新加密模块的会话
    wsCrypto.setSessionWs(device_id, ws);
    wsCrypto.setSessionUserId(device_id, userId);

    // ========================================================================
    // ★ state_snapshot：把这个人名下【所有 agent】的最小状态一次给全 ★
    // ========================================================================
    // 用户定稿：连上就该知道全部状态 ⇒ 不用再为了"进 webview 看一眼"去发 N 个 HTTP ✓
    //   · 最小集：buildAgentStateBrief（status + 失败/重试的原因码 + retryDelayMs ✓）
    //   · 100 个 agent ≈ 几 KB 一帧 ✓ 只在【鉴权那一刻】做一次 ✓ 不是轮询 ✓
    //   · 断线重连也会再来一次 ⇒ 重连即自动对账 ✓（不用另写同步逻辑 ✓）
    //   · ★必须加密外发★：鉴权完成之后的【一切业务载荷】都走
    //     { type:'encrypted_message', data:<AES> }（和下面所有 ack / 推送同一个规格 ✓）
    //     明文里带着 failureCode / ask 这些业务信息，裸发就等于把端到端加密漏了 ✗
    //   任何异常只记日志，绝不影响鉴权 ✓
    try {
      // ★先用 user DB 找出【这个用户名下】的 agent（和列表接口同一条路 ✓），再逐个查状态★
      //   —— 绝不发别人的 agent ✗
      const myJids = myAgentJids(userId);
      const states: Record<string, any> = {};
      for (const jid of myJids) {
        try { states[jid] = buildAgentStateBrief(jid); } catch (e) { /* 单个查失败就跳过 ✓ */ }
      }
      const snapFrame = { type: 'state_snapshot', timestamp: Date.now(), states };
      const encSnap = wsCrypto.encryptMessage(device_id, JSON.stringify(snapFrame));
      if (encSnap) {
        ws.send(JSON.stringify({ type: 'encrypted_message', data: encSnap }));
        logger.info({ count: Object.keys(states).length }, 'state_snapshot sent');
      } else {
        // 加不出来就【不发】✗（绝不降级成明文 —— 这条和文件里其它 ack 的写法一致 ✓）
        logger.warn({ userId }, 'state_snapshot not encrypted, skipped');
      }
    } catch (err) {
      logger.warn({ err }, 'state_snapshot failed, ignored');
    }

    ws.send(JSON.stringify({ type: 'auth_success' }));
    logger.info(`[WS] authentication succeeded: userId=${userId}, deviceId=${device_id}`);
}

// ============================================================================
// 加密业务消息处理（用户端 → Agent）
// ============================================================================
// 处理用户发送的消息和文件上传
// ============================================================================

async function handleEncryptedMessage(ws: WebSocket, encryptedData: string): Promise<void> {

    const deviceId = (ws as any).deviceId;
    const userId = (ws as any).userId;
   // const sessionId = (ws as any).sessionId;

    if (!deviceId || !userId) {
        sendError(ws, '请先完成认证');
        ws.close();
        return;
    }

    if (!wsCrypto.isReady(deviceId)) {
        sendError(ws, '会话未就绪');
        ws.close();
        return;
    }

    const currentSessionId = (ws as any).sessionId;
    if (currentSessionId && getSessionRevokeReason(userId, sessionIdToIat.get(currentSessionId) ?? 0)) {
        sendSessionLost(ws);
        return;
    }

    const plaintext = wsCrypto.decryptMessage(deviceId, encryptedData);
    if (!plaintext) {
        sendError(ws, '解密失败');
        return;
    }
    let msg: any;
    try {
        msg = JSON.parse(plaintext);
    } catch {
        sendError(ws, '无效的 JSON 格式');
        return;
    }

    if (!msg.type) {
        sendError(ws, '缺少 type 字段');
        return;
    }

    // ------------------------------------------------------------
    // 收到确认（ACK）：**无条件先回**——不管后面是入库、去重还是报错，
    // 只要收到了就先 ACK。这样客户端重发同一条（幂等键相同）时也会再收到 ACK，
    // 从而停止重试；配合 storeMessage 的按 client_msg_id 去重，既不会重复处理、
    // 也不会让客户端无限重发。
    // 收到确认（ACK）：让客户端知道消息真的到了服务端，
    // 而不是"写进 socket 就算成功"（连接半死时写操作也会成功）。
    // B 方案：client_msg_id 在加密内容里，明文信封保持原样。
    // ------------------------------------------------------------
    if (msg.client_msg_id) {
        try {
            // 【阶段 4】ACK 也走端到端加密，不再明文外发。
            // 客户端（mobile Rust）在解密分支里截住 type==='ack'：唤醒等待者、不入队、不弹通知。
            // 灰度期客户端仍保留明文 ACK 分支，用于兼容尚未升级的后端。
            const ackFrame = { type: 'ack', id: msg.client_msg_id };
            const enc = wsCrypto.encryptMessage(deviceId, JSON.stringify(ackFrame));
            if (enc) ws.send(JSON.stringify({ type: 'encrypted_message', data: enc }));
        } catch (_) { /* ignore */ }
    }

    // ============================================================
    // 处理聊天消息（用户端 → Agent）
    // ============================================================
    // 支持的所有消息类型
    const MESSAGE_TYPES = ['message', 'image', 'file', 'video', 'voice', 'link', 'location', 'payment', 'order'];
    //console.log('[DEBUG] 收到原始消息:', JSON.stringify(msg));
    if (MESSAGE_TYPES.includes(msg.type)) {
        const payload = msg.data || msg;
        const agent = payload.agent;
        const msgType = msg.type;
        const items = payload.items || [];

        if (!agent || items.length === 0) {
            sendError(ws, '缺少 agent 或 items');
            return;
        }

        if (channelInstance) {
            channelInstance.opts.onChatMetadata(agent, Date.now().toString(), agent, channelInstance.name, false);
            // ★优先用客户端给的幂等键当这条消息的 id★（用户 2026-10-14 定）
            //   为什么：客户端乐观回显认的就是这个 id；它同时是后端 DB 行的 id，
            //   还会一路带进容器（ContainerInput.messageId / ipc/input 里那份）
            //   ⇒ 容器写会话文件时用的也是它 ⇒ 三处同一个 id
            //   ⇒ 客户端能【按 id】精确对账（不用再靠"正文 + 时间"猜 ✓）
            //   没给（老客户端 / 其它入站来源）⇒ 保持原来的现编格式 ✓（向后兼容）
            const messageId =
                msg.client_msg_id || `${Date.now()}-${Math.random().toString(36).substring(2, 15)}`;
            // 【阶段 5.1】这条消息可能在它到达**之前**就已经被"停止"了
            //（大图上传期间点停止：那一刻库里还没有这一行）。
            // 命中即作废 —— getMessagesSince / markBatchProcessing 都排除 cancelled，永不派发。
            const lateCancelled = !!(
                msg.client_msg_id && consumeCancelledClientMsgId(msg.client_msg_id)
            );
            const newMessage = {
                id: messageId,
                chat_jid: agent,
                sender: agent,
                sender_name: resolveAgentName(agent),
                content: JSON.stringify(items),
                type: msgType,
                client_msg_id: msg.client_msg_id || null,   // 幂等键：重发去重用
                agent_status: lateCancelled ? 'cancelled' : 'pending',   // 阶段5.1：上传期间被停止的直接作废
                user_timezone: payload.user_current_timezone || null,
                user_location: payload.user_current_location || null,
                user_device: payload.user_current_device || null,
                timestamp: Date.now().toString(),
                is_from_me: false,
                is_bot_message: false,
            };
            channelInstance.opts.onMessage(agent, newMessage);
        }

        const response = { type: 'message_ack', status: 'received' };
        const encryptedResponse = wsCrypto.encryptMessage(deviceId, JSON.stringify(response));
        if (encryptedResponse) {
            ws.send(JSON.stringify({ type: 'encrypted_message', data: encryptedResponse }));
        }
    // 【路由顺序坑】ask-answer 的 "掐题" 也带 data.action==='cancel'，
    // 绝不能让它落进本分支（否则会被 asking 守卫拒掉、掐题永远走不到 ask-answer 分支）。
    }else if (msg.type !== 'ask-answer' && (msg.type === 'cancel' || msg.data?.action === 'cancel')) {
        // ============================================================
        // 取消（停止）当前回合
        // 注意：**不入库、不去重** —— 只是一个控制信号，不是一条消息
        // ============================================================
        const agent = msg.data?.agent || msg.agent;

        if (!agent) {
            sendError(ws, '缺少 agent');
            return;
        }

        // 守卫：该会话还有未结算的题目（agent 状态 = asking）→ 拒绝取消整轮。
        // 题目只能由用户显式作答/掐断（ask-answer 分支），不能被"停止"连带作废。
        const pendingAsk = getPendingUserQuestion(agent);
        if (pendingAsk) {
            logger.warn({ chatJid: agent, callId: pendingAsk.call_id }, 'cancel ignored: a question batch is pending (asking)');
            try {
                // 沿用取消分支的 ack 形状，只追加 reason，老客户端仍按 type 解析
                const response = { type: 'cancel-ack', ok: false, reason: 'asking', chatJid: agent };
                const encryptedResponse = wsCrypto.encryptMessage(deviceId, JSON.stringify(response));
                if (encryptedResponse) {
                    ws.send(JSON.stringify({ type: 'encrypted_message', data: encryptedResponse }));
                }
            } catch (_) { /* ignore */ }
            return;
        }

        let ok = false;
        try {
            // 【阶段 5.1】幂等键在【加密内容顶层】的 client_msg_id，不在 msg.data 里
            // （Rust 的 send_encrypted 把它写在 "client_msg_id" 字段）。
            // 大图还在上传、消息尚未入库时点停止，服务端靠它作废"还没到的那条"。
            ok = cancelAgentTurn(agent, msg.client_msg_id);
        } catch (err) {
            logger.error({ err, agent }, '[WS] failed to cancel turn');
        }

        try {
            const response = { type: 'cancel-ack', ok, chatJid: agent };
            const encryptedResponse = wsCrypto.encryptMessage(deviceId, JSON.stringify(response));
            if (encryptedResponse) {
                ws.send(JSON.stringify({ type: 'encrypted_message', data: encryptedResponse }));
            }
        } catch (_) { /* ignore */ }
    }else if (msg.type === 'state_query') {
        // ★ 客户端按需问某个 agent 的【完整状态】★（点进聊天框那一刻 ✓）
        //   回一条和实时推送【同形状】的 state ✓ ⇒ 客户端一个 applyAgentState 吃两条路 ✓
        //   asking 时这条会把 ask 全量包一起带回去 ✓（小黄渡鸦 + 答题卡立刻能画 ✓）
        //   ★jid / id 必须读 msg.data★：客户端走 Rust 的 send_encrypted，
        //     加密明文是 { type, data, client_msg_id } ⇒ 业务字段全在 data 里，
        //     顶层只有 type / client_msg_id ✗（顶层读永远是 undefined ⇒ 静默不回 ✗）
        //     两种都认（`msg.data?.x || msg.x`），和上面 cancel 分支同一个写法 ✓
        const jid = String(msg.data?.jid || msg.jid || '');
        const askerId = String((ws as any).userId || '');
        // ★归属校验：这个 agent 必须是【你自己】的 ✗ 否则越权 ✓（同一条路查 ✓）
        const owned = jid ? myAgentJids(askerId).indexOf(jid) >= 0 : false;
        if (jid && owned) {
            try {
                // ★答复也必须加密外发★（鉴权之后没有明文业务载荷 ✓）
                //   和实时推送 sendToAgent、以及上面那些 ack 同一个规格：
                //     { type:'encrypted_message', data:<AES> } ⇒ 客户端 Rust 解密后交给 SDK ✓
                const replyFrame = {
                    type: 'state',
                    to: jid,
                    // ★相关 id 原样带回 ✓ 客户端按它配对（只认 id 对得上的那条答复）✓
                    id: msg.data?.id || msg.id || '',
                    items: [],
                    timestamp: Date.now(),
                    state: buildAgentState(jid),
                };
                const encReply = wsCrypto.encryptMessage(deviceId, JSON.stringify(replyFrame));
                if (encReply) {
                    ws.send(JSON.stringify({ type: 'encrypted_message', data: encReply }));
                } else {
                    logger.warn({ jid }, 'state_query reply not encrypted, skipped');
                }
            } catch (e) {
                logger.warn({ jid, e }, 'state_query reply failed, ignored');
            }
        }
    }else if (msg.type === 'ask-answer') {
        // ============================================================
        // 问答作答（ask_user 工具）：save / submit / cancel
        // 与 cancel 分支同一风格：先回 ACK，再处理，出错只 logger.error
        // 注意：**不入库、不去重** —— 这是控制信号，不是一条聊天消息
        // ============================================================
        const payload = msg.data || {};

        try {
            const response = {
                type: 'ask-answer-ack',
                ok: true,
                callId: payload.callId,
                action: payload.action,
            };
            const encryptedResponse = wsCrypto.encryptMessage(deviceId, JSON.stringify(response));
            if (encryptedResponse) {
                ws.send(JSON.stringify({ type: 'encrypted_message', data: encryptedResponse }));
            }
        } catch (_) { /* ignore */ }

        try {
            await handleAskAnswer(
                payload,
                async (data) => { await sendToAgent(data); },
                // 入站答案非法（空答案 / 选项与自由文本共存 / 提交不完整）：
                // 明确回一条失败 ack，别让客户端以为"存下了"
                (info) => {
                    try {
                        const response = {
                            type: 'ask-ack',
                            ok: false,
                            reason: info.reason,
                            callId: info.callId,
                            action: info.action,
                            questionId: info.questionId,
                        };
                        const encryptedResponse = wsCrypto.encryptMessage(deviceId, JSON.stringify(response));
                        if (encryptedResponse) {
                            ws.send(JSON.stringify({ type: 'encrypted_message', data: encryptedResponse }));
                        }
                    } catch (_) { /* ignore */ }
                },
                // ★题目结算后立刻推一条 state★（用户 2026-10-18）
                //   结算 = 题目 done ⇒ buildAgentState 的派生状态就从 asking 变回 pending ✓
                //   不推的话：客户端缓存一直停在 asking ⇒ 等待条永远黄"请您回答" ✗
                (chatJid: string) => {
                    try {
                        const frame = {
                            type: 'state',
                            to: chatJid,
                            id: '',
                            items: [],
                            timestamp: Date.now(),
                            state: buildAgentState(chatJid),
                        };
                        const enc = wsCrypto.encryptMessage(deviceId, JSON.stringify(frame));
                        if (enc) {
                            ws.send(JSON.stringify({ type: 'encrypted_message', data: enc }));
                        } else {
                            logger.warn({ chatJid }, '[WS] ask settled state not encrypted, skipped');
                        }
                    } catch (e) {
                        logger.warn({ err: e, chatJid }, '[WS] failed to push state after ask settled');
                    }
                },
            );
        } catch (err) {
            logger.error({ err, callId: payload.callId, action: payload.action }, '[WS] failed to handle ask-answer');
        }
    }else if (msg.type === 'file_upload') {
        // ============================================================
        // 处理文件上传（用户端 → Agent）
        // ============================================================
        // 【阶段 5.3】chunkIndex/chunkTotal 是**字节分片**序号（1-based），
        // 与 index/total（**文件**序号）是两回事，绝不能混。
        // 老客户端不带这两个字段 → 默认 1/1，即"整文件一片"，行为与改动前一致。
        const { agent, filename, data, index, total } = msg.data;
        const chunkIndex: number = Number(msg.data.chunkIndex) || 1;
        const chunkTotal: number = Number(msg.data.chunkTotal) || 1;

        if (!agent || !filename || !data) {
            sendError(ws, '缺少 agent、filename 或 data');
            return;
        }

        const safeFilename = path.basename(filename);
        if (safeFilename !== filename) {
            sendError(ws, '文件名包含非法路径');
            return;
        }

        const ext = path.extname(safeFilename).toLowerCase();
        const ALLOWED_EXTENSIONS = [
            '.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp',
            '.mp4', '.webm', '.mp3', '.wav',
            '.pdf',
            '.txt', '.md', '.json', '.csv', '.log',
            '.xml', '.yaml', '.yml',
            '.js', '.ts', '.html', '.css', '.py', '.rs', '.go',
            '.sh', '.java', '.c', '.cpp', '.h', '.rb', '.php',
            '.swift', '.kt', '.scala', '.dart', '.lua', '.r', '.sql',
            '.vue', '.svelte', '.toml', '.ini', '.cfg',
            '.docx', '.xlsx', '.pptx'

        ];
        if (!ALLOWED_EXTENSIONS.includes(ext)) {
            sendError(ws, `不支持的文件格式: ${ext}。支持的格式: ${ALLOWED_EXTENSIONS.join(', ')}`);
            return;
        }

        try {
            const GROUPS_DIR = process.env.GROUPS_DIR || path.join(process.cwd(), 'groups');

            const tmpDir = path.join('/tmp', 'upload', agent);
            fs.mkdirSync(tmpDir, { recursive: true });

            // 每片写自己的 part 文件 —— **天然幂等**：重传同一片就是覆盖同名文件，
            // 不会像"追加写"那样把文件写坏。
            const partPath = path.join(tmpDir, `${safeFilename}.part-${chunkIndex}`);
            const buffer = Buffer.from(data, 'base64');
            fs.writeFileSync(partPath, buffer);

            // 收齐这一文件的**全部**片才拼装；缺一片就不拼。
            // 重传场景下这是正常的（成品已搬走、tmp 被清过，重传的片凑不齐），
            // 这样绝不会用"不完整的片"去覆盖 media 里的好文件。
            if (chunkIndex === chunkTotal) {
                const parts: string[] = [];
                for (let i = 1; i <= chunkTotal; i++) {
                    const p = path.join(tmpDir, `${safeFilename}.part-${i}`);
                    if (!fs.existsSync(p)) { parts.length = 0; break; }
                    parts.push(p);
                }
                if (parts.length === chunkTotal) {
                    const assembled = path.join(tmpDir, safeFilename);
                    const fd = fs.openSync(assembled, 'w');
                    try {
                        for (const p of parts) fs.writeSync(fd, fs.readFileSync(p));
                    } finally {
                        fs.closeSync(fd);
                    }
                }
            }

            //logger.info(`[WS] 文件上传到临时目录: agent=${agent}, file=${safeFilename}, size=${buffer.length} bytes, ${index}/${total}`);

            const timerKey = agent;
            if (uploadTimers.has(timerKey)) {
                clearTimeout(uploadTimers.get(timerKey));
            }
            uploadTimers.set(timerKey, setTimeout(() => {
                const expiredDir = path.join('/tmp', 'upload', agent);
                if (fs.existsSync(expiredDir)) {
                    fs.rmSync(expiredDir, { recursive: true, force: true });
                    //logger.info(`[WS] 上传超时，清理临时目录: ${expiredDir}`);
                }
                uploadTimers.delete(timerKey);
            }, 5 * 60 * 1000));

            // 【关键】必须**同时**满足"这是该文件的最后一片" + "这是最后一个文件"。
            //
            // 只判 index === total 是错的：单发一个文件时它**恒为真**，
            // 于是每一片到达都会搬运一次并 rmSync 清空 tmp →
            // 片永远凑不齐、拼装永远失败 → media 里只剩被过滤掉的 .part-*，
            // 表现为「agent 说没收到文件」。
            if (chunkIndex === chunkTotal && index === total) {
                if (uploadTimers.has(timerKey)) {
                    clearTimeout(uploadTimers.get(timerKey));
                    uploadTimers.delete(timerKey);
                }

                const mediaDir = path.join(GROUPS_DIR, agent, 'media');
                fs.mkdirSync(mediaDir, { recursive: true });

                // 只搬**拼装好的成品**：过滤掉分片的 part 文件与隐藏文件。
                // 用正则而不是 includes('.part-')：否则用户上传一个真的叫
                // `xxx.part-1.pdf` 的文件时，成品会被误过滤掉、永远搬不走。
                const tmpFiles = fs
                    .readdirSync(tmpDir)
                    .filter((f) => !f.startsWith('.') && !/\.part-\d+$/.test(f));

                for (const f of tmpFiles) {
                    const src = path.join(tmpDir, f);
                    const dst = path.join(mediaDir, f);
                    fs.renameSync(src, dst);
                }

                // moved 为 0 说明"该到的成品没到"（拼装失败 / 片不齐），
                // 这条日志就是用来一眼看穿这类问题的，别删。
                logger.info(
                    { agent, index, total, chunkIndex, chunkTotal, moved: tmpFiles.length, movedFiles: tmpFiles },
                    '[WS] upload finished: moved files to media',
                );

                // 必须用 rmSync 递归清理：此刻目录里还留着 part 文件，
                // rmdirSync 会因为"目录非空"直接抛错。
                fs.rmSync(tmpDir, { recursive: true, force: true });

            }

            // 【阶段 5.3】把片号回给客户端 —— 客户端据此推进度（N/M）
            const response = {
                type: 'file_upload_ack',
                filename: safeFilename,
                index,
                total,
                chunkIndex,
                chunkTotal,
                status: 'ok',
            };
            const encryptedResponse = wsCrypto.encryptMessage(deviceId, JSON.stringify(response));
            if (encryptedResponse) {
                ws.send(JSON.stringify({ type: 'encrypted_message', data: encryptedResponse }));
            }
        } catch (err) {
            logger.error({ err }, '[WS] file upload failed');
            sendError(ws, `文件上传失败: ${err}`);
        }
    } else {
        logger.warn(`[WS] unknown message type: ${msg.type}`);
        sendError(ws, `未知类型: ${msg.type}`);
    }
}

// ============================================================================
// 公共入口函数
// ============================================================================

/**
 * 处理 WebSocket 消息（主入口）
 * 根据消息类型分发到对应的处理函数
 */
export async function handleMessage(ws: WebSocket, data: Buffer): Promise<void> {
    // 收到任何数据都说明链路是活的
    (ws as any).__lastSeen = Date.now();
    let msg: any;
    try {
        msg = JSON.parse(data.toString());
    } catch {
        sendError(ws, '无效的 JSON');
        return;
    }

    switch (msg.type) {
        case 'auth_encrypted':
            await handleAuth(ws, msg);
            break;
        case 'encrypted_message':
            await handleEncryptedMessage(ws, msg.data);
            break;
        case 'ping':
            ws.send(JSON.stringify({ type: 'pong' }));
            break;
        case 'pong':
            // 客户端对服务端心跳的回应：刷新存活时间即可，不用回包
            (ws as any).__lastSeen = Date.now();
            break;
        default:
            sendError(ws, `未知类型: ${msg.type}`);
    }
}

/**
 * 处理 WebSocket 连接关闭
 */
export function handleClose(ws: WebSocket): void {
    stopHeartbeat(ws);
    const sessionId = (ws as any).sessionId;
    const userId = (ws as any).userId;
    const deviceId = (ws as any).deviceId;

    if (sessionId) {
        wsClients.delete(sessionId);
        sessionIdToUserId.delete(sessionId);
        sessionIdToDeviceId.delete(sessionId);
        sessionIdToIat.delete(sessionId);
        if (userId && userIdToSessionId.get(userId) === sessionId) {
            userIdToSessionId.delete(userId);
        }
    }
    if (deviceId) {
        wsCrypto.removeSession(deviceId);
    }

    logger.info(`[WS] connection closed: userId=${userId}, deviceId=${deviceId}`);
}

/**
 * 处理 WebSocket 连接错误
 */
export function handleError(ws: WebSocket, error: Error): void {
    logger.error({ error, deviceId: (ws as any).deviceId }, '[WS] error');
}

// ============================================================================
// 业务处理器初始化
// ============================================================================

/**
 * 初始化业务处理器，保存 channel 实例引用
 */
export function initHandlers(channel: any): void {
    channelInstance = channel;
    logger.info('[WS] business handlers registered');
}

// ============================================================================
// 消息推送（Agent → 用户端，v3.0 结构化）
// ============================================================================

/**
 * 向指定 Agent 所属的用户推送消息（v3.0 结构化）
 *
 * 接收从 IPC 透传的结构化消息对象，通过 WebSocket 推送到前端。
 * 不进行任何格式转换，前端根据 type 字段按需加载媒体内容。
 *
 * 推送的消息格式：
 * {
 *   type:      msgType,     // 消息类型（message/image/file/video/voice/link/location/payment/order）
 *   id:        messageid,   // 消息唯一 ID
 *   to:        agentid,     // Agent JID
 *   content:   content,     // 主内容（纯文本或文件名）
 *   caption:   caption,     // 媒体附带说明
 *   text:      text,        // 伴随文字
 *   timestamp: timestamp,   // 毫秒时间戳
 *   from:      'agent'      // 标记消息来源
 * }
 *
 * @param data - 结构化消息对象
 *   - type:      消息类型
 *   - id:        消息唯一 ID
 *   - to:        Agent JID
 *   - content:   消息主内容
 *   - caption:   媒体附带说明
 *   - text:      伴随文字
 *   - timestamp: 毫秒时间戳
 *   - groupFolder: 群组文件夹（保留，未使用）
 *   - state:     type === 'state' 时的【状态本体】（和 GET /api/agents/session/status 同形状）
 * @returns true = 推送成功，false = 推送失败
 */
export async function sendToAgent(data: {
    type: string;
    id: string;
    to: string;
    items: Array<{
        content: string;
        caption?: string;
        text?: string;
    }>;
    timestamp: number;
    groupFolder: string;
    /** 来自共享 Project 的媒体消息：客户端据此从 /workspace/project/<id> 取文件 */
    project_id?: string;
    /**
     * ★这条消息是"谁"说的★
     *   'user' = 服务端以【用户身份】投给 agent 的（task 提醒 / 内部 agent 消息 / 改名通知）
     *            ⇒ 客户端要画在右侧（与会话文件里的 role=user 一致 ✓）
     *   不传   = agent 说的（默认 ✓ 老行为，客户端也当 assistant 处理 ✓）
     */
    role?: string;
    /** ★type:'state' 时的状态本体★（buildAgentState 的返回；其它 type 不带 ✓） */
    state?: Record<string, any>;
}): Promise<boolean> {
    const jid = data.to;

    // 查找用户
    const userId = getUserIdByAgentJid(jid);
    if (!userId) {
        logger.warn(`[WS] could not find the user that owns agent ${jid}`);
        return false;
    }

    // 查找 WebSocket 连接
    const sessionId = userIdToSessionId.get(userId);
    if (!sessionId) {
        logger.warn(`[WS] user ${userId} is offline`);
        return false;
    }

    const ws = wsClients.get(sessionId);
    const deviceId = sessionIdToDeviceId.get(sessionId);
    if (!ws || ws.readyState !== WebSocket.OPEN || !deviceId || !wsCrypto.isReady(deviceId)) {
        logger.warn(`[WS] user ${userId} connection unavailable`);
        return false;
    }

    // 构建推送消息（结构化格式，不转 base64，前端根据 type 按需加载）
    //   ★type:'state' 时必须带上状态本体★ —— 这里原来是"重新拼一个对象"，
    //     少了 state ⇒ 手机收到 { type:'state', state: undefined } ✗（状态推送等于没推 ✗）
    //     （只补 state 一个字段：其它 type 不传它就是 undefined，JSON.stringify 会丢掉 ✓）
    const message = {
        type: data.type,
        id: data.id,
        to: jid,
        items: data.items,
        timestamp: data.timestamp,
        from: 'agent',
        // ★谁说的★：'user' = 服务端以用户身份投给 agent 的（见类型注释）
        //   （其它 type 不传它就是 undefined，JSON.stringify 会丢掉 ✓）
        role: data.role,
        state: data.state,
        ...(data.project_id ? { project_id: data.project_id } : {}),
    };

    const plaintext = JSON.stringify(message);
    const encrypted = wsCrypto.encryptMessage(deviceId, plaintext);
    if (!encrypted) return false;

    ws.send(JSON.stringify({ type: 'encrypted_message', data: encrypted }));
    //logger.info(`[WS] 消息已推送: type=${data.type}, to=${jid}, id=${data.id}`);
    return true;
}
