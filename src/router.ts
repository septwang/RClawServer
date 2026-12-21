/**
 * ============================================================
 * 消息路由与格式化模块
 *
 * 本模块提供：
 * 1. 消息的 XML 转义（防止注入攻击）
 * 2. 消息格式化（将消息数组转换为 XML 格式）
 * 3. 出站消息处理（剥离内部标签）
 * 4. 消息路由（选择合适的通道发送消息）
 * ============================================================
 */

import { Channel, NewMessage } from './types.js';
import { formatLocalTime } from './timezone.js';

/**
 * 转义 XML 特殊字符
 * 防止在消息内容中出现 XML 标签注入攻击
 *
 * 转义规则：
 * - & → &amp;
 * - < → &lt;
 * - > → &gt;
 * - " → &quot;
 *
 * @param s - 需要转义的字符串
 * @returns 转义后的字符串
 *
 * @example
 * escapeXml('Hello <world>'); // 返回: 'Hello &lt;world&gt;'
 */
export function escapeXml(s: string): string {
  if (!s) return '';
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 格式化消息数组为 XML 字符串
 *
 * 将一组消息格式化为 XML 格式，供代理使用。
 * XML 包含时区信息和消息列表。
 *
 * 格式：
 * ```xml
 * <context timezone="Asia/Shanghai" />
 * <messages>
 *   <message sender="张三" time="Jan 5, 2026, 3:30 PM">消息内容</message>
 *   ...
 * </messages>
 * ```
 *
 * @param messages - 消息数组
 * @param timezone - 用于格式化消息时间的时区
 * @param location - 用户当前位置（设备定位；拿不到时为 cannot locate user position）
 * @param device - 用户设备信息（如 MEIZU 20 Pro · Android 16）
 * @returns 格式化的 XML 字符串
 */
export function formatMessages(
  messages: NewMessage[],
  timezone: string,
  location?: string,
  device?: string,
): string {
  // ★ 空数组直接返回空串 ★
  //   下面用 messages[0] 做 header —— 空数组会抛 TypeError。
  //   调用方（index.ts 两处）理论上不会传空，但复用/测试时炸掉不值当。
  if (messages.length === 0) return '';

  // 取第一条消息的信息作为 header
  const firstMsg = messages[0];
  
  // timestamp 是数据库中的字符串毫秒数（如 "1779250727966"），需要转成数字
  const ts = typeof firstMsg.timestamp === 'string' 
    ? parseInt(firstMsg.timestamp, 10) 
    : firstMsg.timestamp;
  
  const userTime = formatLocalTime(ts, timezone);
  
  // header 包含所有元信息：位置、设备、时区、时间、发送者
  // 位置/设备放在最前面（agent-runner 的正则要求 Timezone 紧跟 Time）
  const locAttr = location ? `User_Current_Location="${escapeXml(location)}" ` : '';
  const devAttr = device ? `User_Current_Device="${escapeXml(device)}" ` : '';
  const header = `<${locAttr}${devAttr}User_Current_Timezone="${escapeXml(timezone)}" User_Current_Time="${escapeXml(userTime)}" Sender="User" />\n`;

  // messages 部分，只包内容，没有属性
  const lines = messages.map((m) => {
    // 直接输出内容，不转义（因为 content 是 JSON 字符串）
    return `<message>${m.content}</message>`;
  });

  return `${header}<messages>\n${lines.join('\n')}\n</messages>`;
}

/**
 * 剥离消息中的内部标签
 *
 * 代理使用 <internal>...</internal> 标签包裹内部推理内容。
 * 这些标签和内容不应该发送给用户，需要剥离。
 *
 * @param text - 原始文本
 * @returns 剥离内部标签后的文本
 *
 * @example
 * stripInternalTags('回复内容 <internal>思考过程</internal>');
 * // 返回: '回复内容 '
 */
export function stripInternalTags(text: string): string {
  return text.replace(/<internal>[\s\S]*?<\/internal>/g, '').trim();
}

/**
 * 格式化出站消息
 * 剥离内部标签并移除空内容
 *
 * @param rawText - 原始文本（可能包含内部标签）
 * @returns 格式化后的干净文本
 */
export function formatOutbound(rawText: string): string {
  const text = stripInternalTags(rawText);
  if (!text) return '';
  return text;
}

/**
 * 通过通道路由出站消息
 *
 * 根据 JID 找到拥有该 JID 的通道，然后发送消息。
 *
 * @param channels - 可用的通道列表
 * @param jid - 目标 JID
 * @param text - 要发送的文本
 * @throws Error 如果没有通道拥有该 JID
 */
export function routeOutbound(
  channels: Channel[],
  data: {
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
  },
): Promise<void> {
  const channel = channels.find((c) => c.ownsJid(data.to) && c.isConnected());
  if (!channel) throw new Error(`No channel for JID: ${data.to}`);
  return channel.sendMessage(data);
}

/**
 * 查找拥有指定 JID 的通道
 *
 * @param channels - 可用的通道列表
 * @param jid - 要查找的 JID
 * @returns 拥有该 JID 的通道（如果有）
 */
export function findChannel(
  channels: Channel[],
  jid: string,
): Channel | undefined {
  return channels.find((c) => c.ownsJid(jid));
}
