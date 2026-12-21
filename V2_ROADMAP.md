# RClaw V2.0 待做清单

> B1 优先级最高（用户标注 priority）。✅=已完成 🔄=进行中

## B1. 🔄 授权注册系统 —— 用户注册鉴权（优先级最高）
- [ ] 动态一次性授权码
- [ ] 家庭模式：前端二维码扫码注册
- [ ] 企业模式：Excel 名单 skill 解析 → agent 发邮件带码 → 注册填码 → agent 校验码与邮箱一一对应后自动放行
- [ ] 主 agent 全程审计

## B2. cancel/close 机制
- [ ] stdout 状态机新增 close（busy=呼吸 / success=完成 / error=出错 / close=告别）
- [ ] 取消令牌 + 循环检查点
- [ ] IPC cancel 通道（前端停止按钮 → WS → IPC）

## B3. 记忆 todo 三件套
- [ ] tag_memory 加 action add|remove（前提）
- [ ] todo_add / todo_done / todo_query

## B4. read_pdf OCR 优化
- [ ] tesseract 本地 OCR（98.7% 准确率），vision 兜底复杂页
- [ ] MPS 性能已修复（nightly torch）；MLX 调研搁置待定

## B5. 浏览器 snapshot 优化
- [ ] snapshot 截断 + THINKING_TURN

## B6. 跨实例消息联邦
- [ ] 中台：实例注册表（公钥 + 握手，复用 Connector 模式）
- [ ] 转发链路：A 用中台公钥加密 → 中台解密 → B 公钥重加密 → 主动推送 B 实例
- [ ] 实例入站：解密落明文 → 写入本地消息区 → 走现有消息分发
- [ ] 人在环中：界面看到消息，手动投递给容器 agent
- [ ] agent 定时任务：从本地实例取属于自己的消息
- [ ] 容器侧工具 + skill（查中台实例/agent 列表、加密投递）
- [ ] 实例启动注册（复刻 Connector 握手），无 JWT，验签鉴权

## B7. 模型推理集群
- [ ] IPC 分发层：读一个 rename 一个（json → processing 原子改名防抢读）
- [ ] Ray 多卡调度：几个卡几个 vision 模型，请求分发到空闲卡
- [ ] 图片分析需求大的部门 → 多卡机器 + Ray；普通部门单机即可

## B8. Agent 创建失败要"全清"（原子化）—— 2026-10-12 记录，暂不做
- [ ] `ModelIPCService/agent/creator.py:276` 的 `update_user_wizard_data(...)` **返回值没检查**：
      它失败时是 `return False`（不抛异常），而下一行照样打印 `更新 wizard_data 完成`，
      并继续 `return {'success': True, 'jid': ..., 'name': ...}`（`:282`）
      ⇒ 目录在、注册表在、**wizard 里没有** = 幽灵 agent
      （用户列表看不到它，但它能收消息、能被唤起；且调用方 agent 收到的是"成功"）
- [ ] 失败统一回滚（现在只清了"模板复制失败"这一种，见 `:242-250` 的 rmtree）：
      删 wizard 条目（需给 `db/sqlite.py` 新增 delete_user_wizard_agent）
      + 删 registered_groups 行 + rmtree 本次新建的目录
- [ ] （可选，时序待核实）宿主侧 register_group 与创建是两条 IPC ⇒ 失败时可能留下已注册行
- 说明：用户向导那条路（人建的草稿）**不清理** —— 草稿是"接着做"的锚点；
  本项只针对容器 `create_agent` 这条路（它一次写 initStep=8，没有草稿可续）
