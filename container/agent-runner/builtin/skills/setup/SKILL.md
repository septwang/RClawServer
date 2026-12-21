---
name: setup
description: 初始化 Agent，自动创建定时维护任务。适用于首次安装后的一键初始化、重置系统后重新配置、或补充缺失的定时任务。
overview: 检查是否已存在4个核心定时任务（向量索引维护、记忆合并、文件同步、审计回顾），只创建缺失的任务。全部已存在时提示无需重复创建。
use_cases:
  - 首次安装 Agent 后的一键初始化
  - 重置系统后重新配置定时任务
  - 补充缺失的定时任务
---

## 执行步骤

### 步骤一：检查是否已初始化

调用 list_tasks 工具获取自己当前所有定时任务。

如果是主 agent，会返回所有 agent 的任务，一定要分清楚哪些是自己的。

如果是副 agent，返回的所有任务就是你一个人的。

检查是否包含以下 4 个任务：
- maintain_vector_index
- consolidate_memories
- scan_files
- review_daily_audit

如果 4 个全部已存在 → 立即调用 send_final_reply 告诉用户"✅ 系统已经初始化过了，所有定时任务都在运行中。无需重复创建。"。
**然后立即停止，不要执行后续任何步骤，不要幻想用户会说什么。这是强制指令，必须遵守。**

如果部分存在 → 只创建缺失的。

如果都不存在 → 执行步骤二至步骤五。

### 步骤二：创建向量索引维护任务（每12小时）

如果 maintain_vector_index 任务不存在，调用 schedule_task：

schedule_task(prompt: "执行 maintain_vector_index，维护 LanceDB 7 个表的向量索引，确保语义搜索性能。", 
               schedule_type: "interval", 
               schedule_value: "43200000",
               context_mode: "isolated")

### 步骤三：创建记忆合并任务（每天凌晨2点）

如果 consolidate_memories 任务不存在，调用 schedule_task：

schedule_task(prompt: "执行 consolidate_memories，合并相似记忆，相似度阈值 0.85", 
              schedule_type: "cron", 
              schedule_value: "0 2 * * *", 
              context_mode: "isolated")

### 步骤四：创建文档同步任务（每天凌晨3点）

如果 scan_files 任务不存在，调用 schedule_task：

schedule_task(prompt: "1. 调用 scan_files 获取变更或新增的文档信息，包括文件名和路径，如果没有变更或新增，则什么都不用做。
                       2. 只处理新增或者被修改过的文件，对于每个新增或修改的文件：
                        - 如果是 CLAUDE.md / MEMORY.md / RULES.md / SOUL.md 这四个文件：
                        第一步：调用 read_file 工具获取文件内容。
                        第二步：调用 remember 工具存入长期记忆。
                        - 如果是图片文件（.jpg/.png/.gif/.webp/.bmp）：
                        第一步：加载技能 analyze_document_or_image 获取图片描述。
                        第二步：调用 save_image 存入图片库
                        - 如果是 PDF、docx、xlsx、pptx 文件：
                        第一步：调用 index_documents 进行向量化索引。
                        第二步：加载技能 analyze_document_or_image 获取完整内容并生成摘要。
                        第三步：调用 summarize_document 工具存入摘要",
              schedule_type: "cron", 
              schedule_value: "0 3 * * *", 
              context_mode: "isolated")

### 步骤五：创建审计回顾任务（每天早上5点）

如果 review_daily_audit 任务不存在，调用 schedule_task：

schedule_task(prompt: "执行 review_daily_audit，回顾昨天的工具调用记录。如果调用不同工具完成同一个操作流程3次以上，分两种情况：
                       1. 如果发现没有现有SKILL可以满足现有流程，且你认为是有价值创建为SKILL，调用 ask_user 问用户需不需要创建，然后跟随用户的指引，最终把结果调用 end_final_reply 告知用户：'✅ 已自动创建技能：{技能名}。'
                       2. 如果发现现有SKILL可以满足此流程，绝对禁止创建新的无用或重复的SKILL，总结为何不选择创建SKILL",
                       
              schedule_type: "cron", 
              schedule_value: "0 4 * * *", 
              context_mode: "isolated")`

### 步骤六：汇报创建任务的初始化结果

调用 send_final_reply 根据情况告知用户当前状态：

- 全部已存在："✅ 所有定时任务都在运行中，无需重复创建。加上用户的称呼和你自己想说话"

- 补充了缺失："✅ 已补充创建缺失的 X 个定时任务：{列出具体创建了哪些} 加上用户的称呼和你自己想说话"

- 全部新创建："✅ 初始化完成！已创建全部 4 个定时任务：
              1. 向量索引维护（每12小时）
              2. 记忆合并（每天凌晨2:00）
              3. 文件同步（每天凌晨3:00）
              4. 审计回顾（每天早上5:00）
              加上用户的称呼和你自己想说话"

## 注意事项

1. 严格按照顺序执行，不允许跳过、合并或提前结束

2. 只创建缺失的任务，不要重复创建

3. 如果是主 agent，list_tasks 会返回所有 agent 的任务，必须分清楚哪些是自己的

4. 全部已存在时必须立即停止，不要执行后续任何步骤

5. 创建任务时 context_mode 必须使用 "isolated"