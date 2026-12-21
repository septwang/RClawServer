---
name: fetch_exchange
description: 查询全球160+种货币的实时汇率，支持任意两种货币之间的兑换计算。
overview: 支持人民币、美元、欧元、日元等160+种货币的实时汇率查询和兑换计算。根据用户需求判断是查汇率还是带金额兑换，返回汇率和更新时间。
use_cases:
  - 出国旅行前查询汇率
  - 海淘购物时计算价格
  - 跨境汇款时确认汇率
  - 投资理财时查看外汇行情
---

## 执行步骤

### 步骤一：判断用户需求

常见货币代码（直接识别，不需要问用户）：
- 人民币 → CNY，美元 → USD，欧元 → EUR，日元 → JPY
- 英镑 → GBP，港币 → HKD，韩元 → KRW，澳元 → AUD
- 加元 → CAD，新加坡元 → SGD，泰铢 → THB，卢布 → RUB，新台币 → TWD

用户说"XX对YY"：XX 是基准货币，YY 是目标货币。
用户说"1000日元等于多少人民币"：基准货币=JPY，目标货币=CNY，金额=1000。

如果用户没明确说哪种货币，调用 ask_user 问"你想查哪种货币的汇率？比如说美元对人民币、欧元对人民币"。

### 步骤二：查询汇率

调用 execute_command 工具执行脚本：

只查汇率：
`node /app/dist/builtin/skills/fetch_exchange/scripts/fetch_exchange.js -基准货币代码 -目标货币代码`

带金额兑换：
`node /app/dist/builtin/skills/fetch_exchange/scripts/fetch_exchange.js -基准货币代码 -目标货币代码 -金额`

**示例**
示例一：查美元对人民币

`node /app/dist/builtin/skills/fetch_exchange/scripts/fetch_exchange.js -USD -CNY`

示例二：1000日元换人民币

`node /app/dist/builtin/skills/fetch_exchange/scripts/fetch_exchange.js -JPY -CNY -1000`

### 步骤三：整理并回复

脚本已返回格式化好的文本，直接调用 send_final_reply 发给用户。

如需多货币对比，并行调用多次脚本，把结果拼在一起回复。

## 注意事项

1. 查询失败时告诉用户"这个货币我没查到，可能是代码不对，你能确认一下货币名称吗？"

2. 脚本返回的时间已经是容器本地时间，直接使用即可

3. 多货币对比时，并行调用脚本提高效率