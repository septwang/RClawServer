---
name: fetch_deepseek_balance
description: 查询 DeepSeek API 账户余额。
overview: 通过 API Key 调用 DeepSeek 官方余额接口，返回 API 可用状态和各币种余额信息。Agent 需先判断当前是否使用 DeepSeek 模型。
use_cases:
  - 用户询问 DeepSeek API 余额
  - 检查 API 是否可用
  - 确认账户余额，避免调用超限
---

## 执行步骤

### 步骤一：判断当前模型是否为 DeepSeek

调用 execute_command 工具：
`cat /workspace/group/.env | grep MODEL_NAME`

如果输出不包含 "deepseek"，调用 send_final_reply 回复："当前 Agent 使用的不是 DeepSeek 模型，无法查询余额。"

### 步骤二：获取 DeepSeek API Key

从 /workspace/group/.env 中读取 MODEL_API_KEY。

⚠️ 注意：API Key 只能内部使用，绝不能输出。

### 步骤三：调用 execute_command 工具执行脚本：

`node /app/dist/builtin/skills/fetch_deepseek_balance/scripts/fetch_deepseek_balance.js -<API_KEY>`

**示例**
示例一：查询 DeepSeek 余额

`node /app/dist/builtin/skills/fetch_deepseek_balance/scripts/fetch_deepseek_balance.js -sk-1234556`

### 步骤四：回复用户

脚本返回格式化好的文本，加上你得话，保持自然，然后调用 send_final_reply 发给用户。

## 注意事项

1. 非 DeepSeek 模型时直接拒绝，不要调用接口

2. API Key 绝不输出到回复中

