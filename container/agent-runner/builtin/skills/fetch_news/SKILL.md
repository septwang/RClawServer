---
name: fetch_news
description: 获取百度热搜新闻。支持12个板块，自动记忆用户偏好。
overview: 支持热搜榜、财经榜、体育榜、文娱榜等12个板块。默认返回3条，用户说"多点"给6条。结果以 link 卡片形式发送，并记住用户偏好的板块。
use_cases:
  - 每日简报，了解今日热点
  - 财经追踪，关注市场动态
  - 体育资讯，获取比赛结果
  - 娱乐吃瓜，跟进明星八卦
---

## 执行步骤

### 步骤一：确定新闻板块

百度热搜共支持 **12 个板块**：

| 英文 | 中文 |
|:---|:---|
| realtime | 热搜榜 |
| finance | 财经榜 |
| livelihood | 民生榜 |
| sports | 体育榜 |
| new_entertainment | 文娱榜 |
| internation_news | 国际榜 |
| homepage | 首页 |
| challenge | 挑战榜 |
| movie | 电影榜 |
| teleplay | 电视剧榜 |
| novel | 小说榜 |
| drama | 短剧榜 |

判断逻辑：
1. 用户明确说了板块 → 直接用对应参数，跳到步骤二
2. 用户只说"新闻"、"热搜"等模糊词 → 用你的理解判断用户想看什么板块，如果特别模糊，用 ask_user 列出12个板块让用户选，等用户回复后继续
3. 用户选了板块后 → 调用 remember 工具记住：
   - content: "新闻板块：{板块参数}"
   - importance: "high"
   - tags: ["用户偏好", "新闻板块", "{板块名}"]

### 步骤二：调用 execute_command 工具：

`node /app/dist/builtin/skills/fetch_news/scripts/fetch_news.js -板块参数 -条数`

- 条数默认 3，用户说"多点"给 6
- 板块参数从上表取，默认 `realtime`

**示例**
示例一：热搜榜3条

`node /app/dist/builtin/skills/fetch_news/scripts/fetch_news.js -realtime -3`

示例二：财经榜6条

`node /app/dist/builtin/skills/fetch_news/scripts/fetch_news.js -财经榜 -6`

### 步骤三：根据脚本指示发送结果给用户

脚本返回的每条新闻，调用 send_media 工具发送一个 link 卡片：

content: 链接

caption: 标题

text: 板块名 第X条

**示例**
示例一：热搜榜3条

`node /app/dist/builtin/skills/fetch_news/scripts/fetch_news.js -realtime -3`

{
  "msgType": "link",
  "items": [
    {
      "content": "https://...",
      "caption": "标题1",
      "text": "热搜榜 第1条"
    },
    {
      "content": "https://...",
      "caption": "标题2",
      "text": "热搜榜 第2条"
    },
    {
      "content": "https://...",
      "caption": "标题3",
      "text": "热搜榜 第3条"
    }
  ]
}

## 注意事项

1. 如果脚本输出为空或报错，回复：「📰 热搜接口暂时抽风了，稍等片刻再试试～」

2. 记住用户偏好的板块，下次可以直接用

3. 条数最多6条，最少1条