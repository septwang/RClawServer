---
name: fetch_academic_document
description: 学术文献搜索，使用 Crossref API。返回完整的文献信息（标题、作者、期刊、年份、摘要、链接）。
overview: 支持按关键词搜索学术文献，默认返回3条，最多6条。每条文献包含标题、作者、期刊、年份、摘要和DOI链接。结果以 link 卡片形式发送给用户。
use_cases:
  - 搜索某个学术关键词的相关论文
  - 查找最新研究进展论文
  - 获取文献的摘要和引用信息
---

## 执行步骤

### 步骤一：提取参数

从用户问题中提取：
- 关键词（必填）
- 条数（可选，默认3，最多6）

### 步骤二：调用 execute_command 工具执行脚本：

`node /app/dist/builtin/skills/fetch_academic_document/scripts/fetch_academic_document.js -关键词 -条数`

- 条数默认 3，用户说"多点"给 6

示例：
- `node /app/dist/builtin/skills/fetch_academic_document/scripts/fetch_academic_document.js -高压氧舱 -3`
- `node /app/dist/builtin/skills/fetch_academic_document/scripts/fetch_academic_document.js -航空发动机 -6`

### 步骤三：根据脚本指示发送结果给用户

脚本返回的每篇文献，用 send_media 发送一个 link 卡片：

content: 链接（DOI URL）

caption: 标题 - 作者 - 期刊 - 年份

text: 用自己的话总结摘要内容

**示例**
示例一：搜索3篇高压氧舱相关文献

`node /app/dist/builtin/skills/fetch_academic_document/scripts/fetch_academic_document.js -高压氧舱 -3`

{
  "msgType": "link",
  "items": [
    {
      "content": "https://doi.org/10.xxxx",
      "caption": "论文标题 - 作者 - 期刊 - 年份",
      "text": "这篇论文主要讲了..."
    },
    {
      "content": "https://doi.org/11.xxxx",
      "caption": "论文标题 - 作者 - 期刊 - 年份",
      "text": "这篇论文主要讲了..."
    },
    {
      "content": "https://doi.org/12.xxxx",
      "caption": "论文标题 - 作者 - 期刊 - 年份",
      "text": "这篇论文主要讲了..."
    }
  ]
}

## 注意事项

1. 条数范围 1-6，超过6自动限制为6

2. 如果脚本输出为空或报错，回复：「📰 搜索文档接口暂时抽风了，稍等片刻再试试～」

3. 每篇文献需要用自己的话总结摘要，不要直接复制脚本输出的原始摘要

4. 如果用户没有提供关键词，询问用户想搜索什么内容