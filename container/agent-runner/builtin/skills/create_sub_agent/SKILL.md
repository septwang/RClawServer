---
name: create_sub_agent
description: 当主Agent判断需要创建副Agent来分担任务,或用户要求创建副agent时候调用，⚠️⚠️只有主agent才可以创建副agent⚠️⚠️。
overview: 主 Agent 可以创建副 Agent 来分担任务。支持三种场景：Agent 自己判断需要创建、用户明确指定类型、用户只说"建个Agent"。创建时需要读取模型配置，编写 claude、soul、memory、rules，然后逐个调用 create_agent 工具。
use_cases:
  - 主Agent在执行任务时自己判断需要一个或多个副Agent来分担工作
  - 用户明确说"帮我建个财务助手/新闻监控Agent"等具体类型
  - 用户只说"帮我建个Agent"没说什么类型，需要询问类型后再创建
---

## 执行步骤

### 步骤一：判断场景

**场景 A：你自己判断需要建**
你在执行任务时，自己判断需要一个或多个副 Agent 来分担工作（如定时监控、定期报告、复杂任务拆分等）。
→ **直接跳到步骤三，不通知用户，不询问，直接建。**

**场景 B：用户说"帮我建个XX助手/XX Agent"（明确类型）**
用户明确说了要建什么类型的 Agent，比如"帮我建个财务助手"、"建一个专门监控新闻的 Agent"。
→ **直接跳到步骤三，不需要再问用户，类型已经明确了。**

**场景 C：用户说"帮我建个Agent/助手"（没说什么类型）**
用户只说了要建 Agent，但没说具体类型和用途。
→ **跳到步骤二，问清楚类型。**

### 步骤二：询问类型（仅场景 C）

调用 ask_user 问用户：
你想建一个什么类型的 Agent？比如：
- 财务助手：专门处理财务报表分析
- 新闻监控：定时抓取新闻并总结
- 客服助手：回复常见问题
- 或者其他你需要的类型

### 步骤三：读取模型配置

调用 execute_command 工具：
command: "cat /workspace/group/.env"

从输出中提取以下字段：
- MODEL_PROVIDER
- MODEL_API_KEY
- MODEL_NAME
- MODEL_BASE_URL
- MODEL_MAX_TOKENS

### 步骤四：创建副 Agent

自己决定副 Agent 的 JID 和名字，然后为每个副 Agent 分别编写：
- **claude**：详细描述它的职责和行为
- **soul**：设定它的性格和说话风格
- **memory**：初始记忆
- **rules**：行为规则

逐个调用 create_agent 工具：

`create_agent(jid: "你决定的jid", name: "你决定的名字", model: { provider: "从.env读到的MODEL_PROVIDER", apiKey: "从.env读到的MODEL_API_KEY", model: "从.env读到的MODEL_NAME", baseUrl: "从.env读到的MODEL_BASE_URL", maxTokens: "从.env读到的MODEL_MAX_TOKENS" }, claude: "你编写的角色描述", soul: "你编写的个性设定", memory: "你编写的初始记忆", rules: "你编写的规则")`

**model 的 5 个字段全部必传（含 maxTokens）。** 其中 `maxTokens` 直接用主Agent `.env` 里的 `MODEL_MAX_TOKENS`（如 102400），这样子 Agent 的 `max_tokens` 跟主 Agent 一致，不会落到默认 4096。

### 步骤五：告知用户结果

全部创建完成后，调用 send_final_reply 汇总告诉用户创建结果。
哪个失败了就说哪个，成功的列出来。

**同时顺带提醒用户设置头像**（场景 A 你自己判断建的、本来就不通知用户的话，这里也就不用提）：

新建的副 Agent **还没有头像**——`create_agent` 不带头像参数，注册出来头像是空的（客户端先显示默认形象）。
所以汇总时加一句，例如：

> 新 Agent 还没设头像，你可以在 Agent 列表里点它的头像，从当前主题里挑一个。

注意：头像只能由用户在客户端里点选，**你不需要、也无法替它设头像**，提醒到即可。

**示例**
示例一：用户说"帮我建个财务助手"

`create_agent(jid: "finance_assistant", name: "财务助手", model: { provider: "openai", apiKey: "sk-xxx", model: "gpt-4", baseUrl: "https://api.openai.com/v1", maxTokens: 102400 }, claude: "你是一名财务分析师，负责处理财务报表分析、预算审核等任务", soul: "严谨、细致、注重数据准确性", memory: "今天是2026年5月27日，你刚被创建", rules: "1. 所有财务数据必须核对两遍\n2. 发现问题及时向主Agent汇报")`

## 注意事项

1. **只有主 Agent 可以创建副 Agent**，子 Agent 不能创建

2. **模型配置 5 个字段全部必传（provider / apiKey / model / baseUrl / maxTokens）**，缺一不可；其中 `maxTokens` 直接复制主 Agent `.env` 的 `MODEL_MAX_TOKENS`（如 102400），避免落成默认 4096

3. 创建失败时如实告知用户失败原因

4. 批量创建时，逐个调用 create_agent，不要并行

5. **新建的副 Agent 不会有头像**（`create_agent` 不带头像参数 → 头像为空，客户端显示默认形象）
   —— 所以每次创建完成后都要**主动提醒用户**可以去设头像：
   在 Agent 列表里点它的头像，从当前主题里挑一个。头像是按主题分别记录的，
   用户换主题后可以再挑一次，之前那个主题的不会丢。