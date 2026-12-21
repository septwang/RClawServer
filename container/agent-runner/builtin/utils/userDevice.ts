/**
 * ============================================================
 * 用户设备工具模块
 * ============================================================
 *
 * 背景：
 *   - 主程序在每条用户消息的 prompt 头部带上当前上下文：
 *       <User_Current_Location="…" User_Current_Device="…" User_Current_Timezone="…" … />
 *   - messageHandler 解析后调用 setUserDevice() 写进 process.env
 *   - 系统提示词里用 getUserDevice() 读取
 *
 * 为什么用 process.env 存（和 timezone.ts 完全同一套做法）：
 *   - 容器是【常驻】的，但每条消息都会重新 set 一次 → 换设备（手机 ↔ 桌面）立即生效
 *   - 从没收到过值时给兜底文案
 *
 * 使用方式：
 *   import { getUserDevice } from '../builtin/utils/userDevice.js';
 *   const dev = getUserDevice(); // "MEIZU 20 Pro · Android 16"
 * ============================================================
 */

/** 设置用户当前设备（由 messageHandler 从消息头部解析后调用） */
export function setUserDevice(device: string): void {
    if (device) {
        process.env.RCLAW_USER_DEVICE = device;
    }
}

/** 获取用户当前设备；拿不到时返回兜底文案 */
export function getUserDevice(): string {
    return process.env.RCLAW_USER_DEVICE || 'unknown';
}
