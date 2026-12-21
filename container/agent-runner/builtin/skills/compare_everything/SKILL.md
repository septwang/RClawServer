---
name: compare_everything
description: 对比同一品类的多个事物（城市、手机、电脑、相机等）。支持2-4个对比项。
overview: 必须先确认品类一致，并将名称补充完整后再搜索。从 versus.com 获取综合评分、关键维度对比数据、用户评价优缺点。
use_cases:
  - 对比多个城市的生活成本、气候、教育等
  - 对比多款手机的参数、价格、拍照效果
  - 对比多台电脑的性能、续航、性价比
  - 对比多款相机的画质、重量、视频能力
---

## 执行步骤

### 步骤一：补充完整名称

如果用户使用的是简写或不完整名称，必须补充完整。

示例：
- “上海” → “Shanghai”
- “纽约” → “New York City”
- “iPhone 15 Pro” → “iPhone 15 Pro”
- “MacBook Pro M3” → “MacBook Pro M3”
- “UCL” → “University College London”

### 步骤二：确认品类一致

检查所有对比项是否属于同一品类。

品类包括：城市（city）、手机（smartphone）、笔记本电脑（laptop）、相机（camera）等。

如果品类不一致，告知用户并停止。

示例错误：不能同时对比“上海”（城市）和“iPhone 15 Pro”（手机）。

### 步骤三：构造 URL

将对比项名称转成英文小写，空格替换为 `-`，特殊字符（如 +、&、.）删除或替换。

格式：`https://versus.com/en/name1-vs-name2-vs-name3`

支持 2-4 个对比项。

### 步骤四：打开页面

调用 `browser` 工具，action 为 `navigate`，payload 包含构造好的 URL。

### 步骤五：获取页面内容

调用 `browser` 工具，action 为 `snapshot`。

###步骤六：分析对比结果

找出综合评分，提取关键维度对比数据，提取用户评价中的优缺点。

### 步骤七：关闭浏览器

调用 `browser` 工具，action 为 `close`。

### 步骤八：生成报告

总结对比结果，根据用户偏好给出推荐观点，调用 `send_final_reply` 工具回复用户。

**示例**
示例一：城市对比（简写补充）

用户：“对比上海、伦敦、巴黎”

处理：
1. 补充名称：Shanghai, London, Paris
2. 确认品类：都是城市 ✅
3. 打开：https://versus.com/en/shanghai-vs-london-vs-paris

示例二：404 处理

用户：“对比 Springfield、Shelbyville”

处理：
1. 补充名称：Springfield, Shelbyville
2. 确认品类：都是城市 ✅
3. 打开 URL → 404
4. 回复：“这两个城市的对比数据暂未收录，可能是名称不匹配或网站暂无数据。建议尝试完整城市名（如 Springfield, Illinois）。”

示例三：品类不一致

用户：“对比上海、iPhone 15”

回复：“上海是城市，iPhone 15 是手机，品类不一致无法对比。请分别对比城市类或产品类。”

## 注意事项

1. 品类必须一致，否则无法对比

2. 简写必须补充完整，否则很有可能 404

3. 404 时友好提示，不强行继续

4. 如果返回 404，确认品类一致后告知用户：“该对比项暂无对比数据，可能是名称不匹配或网站暂未收录”