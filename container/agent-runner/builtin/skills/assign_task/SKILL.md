---
name: assign_task
description: [仅主 Agent 可用] 为子 Agent 分配定时任务。
overview: 支持 cron 表达式、间隔毫秒、一次性时间戳三种调度类型。主 Agent 可以给子 Agent 派发周期性或一次性的任务。必须先调用 list_available_agents 获取子 Agent 列表，确认目标 Agent 存在且 isMain 为 false。
use_cases:
  - 根据用户发布的复杂任务，拆分整体任务后给副Agent们发送子任务
  - 需要副Agent定时执行周期性任务（如每周发送周报、每月生成财务报表、每日汇总生产经营情况）
  - 需要在未来某个时间点执行一次特定任务
---

## 执行步骤

### 步骤一：确定目标子 Agent

在分配任务之前，**必须先调用 `list_available_agents` 工具**，获取当前所有可用的子 Agent 列表。

`list_available_agents` 返回示例：
```json
{
  "success": true,
  "agents": [
    { "jid": "backup_agent", "name": "备份助手", "isMain": false, "isRegistered": true },
    { "jid": "data_analyzer", "name": "数据分析师", "isMain": false, "isRegistered": true }
  ],
  "count": 2
}

从列表中选择一个子 Agent，记下它的 jid。

### 步骤二：确定调度类型

调度类型	说明	格式示例
cron	精确的周期性调度	"0 9 * * 1"（每周一上午9点）
interval	固定间隔执行	"86400000"（每天）
once	一次性任务	"2026-12-31T23:59:59"（本地时间，不能带Z）

### 步骤三：调用 schedule_task 工具

参数：

prompt：任务提示词，子 Agent 会执行这个任务（必填）

schedule_type："cron" / "interval" / "once"（必填）

schedule_value：调度值（必填）

target_group_jid：目标子 Agent 的 jid（必填）

context_mode："isolated"（独立会话）或 "group"（使用群组会话），默认 "group"（可选）

**示例**

示例一：每周一上午9点发送周报

schedule_task(prompt: "生成本周销售周报，发送给用户", schedule_type: "cron", schedule_value: "0 9 * * 1", target_group_jid: "report_agent")

示例二：每月1号生成财务报表

schedule_task(prompt: "生成上月的财务报表，包括收入、支出、利润", schedule_type: "cron", schedule_value: "0 0 1 * *", target_group_jid: "finance_agent")

示例三：今晚11点发送提醒

schedule_task(prompt: "发送提醒：明天上午10点有团队会议", schedule_type: "once", schedule_value: "2026-05-20T23:00:00", target_group_jid: "reminder_agent")

## 注意事项

1. ⚠️**只有主 Agent 可以加载此技能**⚠️

2. 必须先调用 list_available_agents：确认目标子 Agent 存在且已注册

3. 不要给自己分配任务：target_group_jid 不能是自己的 jid

4. cron 表达式要验证：不合法会返回错误

5. interval 值不能太小：建议最小 60000（1 分钟），避免资源消耗

6. once 时间不能带 Z：必须是本地时间格式

7. 任务创建后自动生效，子 Agent 会在下次调度时间自动执行

8. 可以用其他工具管理任务：

pause_task：暂停任务

resume_task：恢复任务

cancel_task：取消任务

update_task：修改任务

list_tasks：查看任务列表