/**
 * ============================================================
 * 用户位置工具模块
 * ============================================================
 *
 * 背景：
 *   - 主程序在每条用户消息的 prompt 头部带上当前上下文：
 *       <User_Current_Location="…" User_Current_Device="…" User_Current_Timezone="…" … />
 *   - messageHandler 解析后调用 setUserLocation() 写进 process.env
 *   - 系统提示词里用 getUserLocation() 读取
 *
 * 为什么用 process.env 存（和 timezone.ts 完全同一套做法）：
 *   - 容器是【常驻】的，但每条消息都会重新 set 一次 → 换城市、换设备下一条消息立即生效
 *   - 和 TZ 一个模子：同样是"每条消息从消息头部刷新一次"
 *   - 从没收到过值时给明确兜底文案，绝不瞎编位置
 *
 * 使用方式：
 *   import { getUserLocation } from '../builtin/utils/userLocation.js';
 *   const loc = getUserLocation(); // "中国广西…" 或 "cannot locate user position"
 * ============================================================
 */

/** 设置用户当前位置（由 messageHandler 从消息头部解析后调用） */
export function setUserLocation(location: string): void {
    if (location) {
        process.env.RCLAW_USER_LOCATION = location;
    }
}

/** 获取用户当前位置；拿不到时返回明确提示，绝不返回空串 */
export function getUserLocation(): string {
    return process.env.RCLAW_USER_LOCATION || 'cannot locate user position';
}
