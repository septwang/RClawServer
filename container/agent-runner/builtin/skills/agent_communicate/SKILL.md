---
name: agent_communicate
description: Agent之间的通信协作，支持向其他 Agent 发送文本、文件或图片消息。
overview: 用于 Agent 间的内部通信，支持三种消息类型：message（文本）：汇报任务结果、请求协助、发送指令。file（文件）：共享文档、报表、数据文件等。image（图片）：共享截图、设计稿、图表等
use_cases:
  - 子Agent完成任务后向主Agent汇报结果
  - Agent需要其他Agent提供数据或协助执行子任务
  - 主Agent向子Agent下达临时指令（非定时任务）
  - Agent之间共享文件（如财务报表、分析报告、设计稿等）
  - Agent之间共享图片（如截图、海报、图表等）
---

## 执行步骤

### 步骤一：确定目标 Agent

在发送消息之前，**必须先调用 `list_available_agents` 工具**，获取当前所有可用的 Agent 列表。

`list_available_agents` 返回示例：
```json
{
  "success": true,
  "agents": [
    { "jid": "main_agent", "name": "主Agent", "isMain": true, "isRegistered": true },
    { "jid": "backup_agent", "name": "备份助手", "isMain": false, "isRegistered": true },
    { "jid": "data_analyzer", "name": "数据分析师", "isMain": false, "isRegistered": true }
  ],
  "count": 3
}
从列表中找到目标 Agent：

向主 Agent 汇报：找到 isMain === true 的那个 Agent

请求其他 Agent 协助：根据 name 或 jid 选择合适的 Agent，记下他的 jid

请求其他 Agent 协助：根据 name 或 jid 找到目标 Agent，记下他的 jid

###步骤二：确定消息类型

根据你要发送的内容，选择对应的消息类型：

message（文本消息）：发送纯文本内容。适用于汇报结果、请求协助、发送指令等场景。不需要传 caption 和 text。

file（文件消息）：发送文档、报表、数据文件等。

image（图片消息）：发送截图、设计稿、图表等。

###步骤三：调用 send_to_agent 工具

调用 send_to_agent 工具发送消息。参数：

targetJid	string	目标 Agent 的 JID
msgType	string	消息类型：message / file / image
items	array	 消息内容数组，每项包含 content（必填）、caption（选填）、text（选填）
project_id	string	可选。文件/图片在 Project 里时传项目 id

**示例**
示例一：子 Agent 向主 Agent 汇报任务完成

{
  "targetJid": "main_agent",
  "msgType": "message",
  "items": [{ "content": "数据库备份已完成，共备份 125 条记录，耗时 3.2 秒" }]
}

示例二：请求其他 Agent 协助

{
  "targetJid": "data_analyzer",
  "msgType": "message",
  "items": [{ "content": "请分析这批用户行为数据，我需要结果来完成报表" }]
}

示例三：主 Agent 发送临时指令

{
  "targetJid": "backup_agent",
  "msgType": "message",
  "items": [{ "content": "请执行一次增量备份" }]
}

示例四：发送文件给其他 Agent

{
  "targetJid": "finance_agent",
  "msgType": "file",
  "items": [{ "content": "财务报表.xlsx", "caption": "本月财务报表", "text": "已核对过数据，重点关注支出部分" }]
}

示例五：发送图片给其他 Agent

{
  "targetJid": "design_agent",
  "msgType": "image",
  "items": [{ "content": "poster_draft.png", "caption": "海报初稿", "text": "颜色方案参考了上次会议的讨论" }]
}

## 注意事项

1. **必须先调用 `list_available_agents`**：确认目标 Agent 存在且已注册，避免向不存在的 Agent 发送消息

3. **msgType 必须传入**：纯文本用 `"message"`，文件用 `"file"`，图片用 `"image"`

4. **发送 file 或 image 时，`content` 是文件名**：私有文件必须在你的 `media/` 目录中；如果文件在 Project 里，额外传 `project_id`，文件应在 `/workspace/project/<project_id>/`。用 `write_office(project_id=...)` 创建的文件就在对应的 Project 目录，发给其他 Agent 时也要带同一个 `project_id`。`content` 绝对不可以填入不存在的文件或者图片名字

6. **消息自动标记来源**：发送的消息会自动带上 `[INTERNAL AGENT MESSAGE from {你的名字} ({你的JID})]` 前缀，目标 Agent 收到后能自动识别来源，你不需要在消息中手动强调身份

7. **⚠️ 信息只用发一次，不要重复发送** ⚠️

8. **消息内容要简洁明确**：对方 Agent 需要能立即理解你的意图，不要发冗长的背景说明

9. **对方不会自动回复**：如果需要响应，请在消息中明确要求对方回复。如果不需要回复，可以让对方直接向用户汇报

10. **任何 Agent 都可以使用**：子 Agent → 主 Agent、主 Agent → 子 Agent、子 Agent ↔ 子 Agent，所有 Agent 之间都可以互相发送消息
