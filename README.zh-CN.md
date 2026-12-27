<p align="center">
  <img src="docs/assets/logo.png" alt="RClaw" width="88">
</p>

<h1 align="center">RClaw Server · 个人云端版</h1>

<p align="center">
  <strong>自托管、有记忆、多 Agent 的个人 AI Agent 后端。</strong><br>
  每个 Agent 都有自己的记忆、工作区和任务；账号由邀请码建立，实例主人掌控一切。
</p>

[English](README.md) | **简体中文**

[完整部署指南](docs/DEPLOYMENT.zh-CN.md) · [个人中台说明](console/README.zh-CN.md)

<p align="center">
  <img src="docs/assets/screenshot-main.png" width="820" alt="RClaw Connector 主界面">
</p>
<p align="center"><sub>RClaw Connector · Agent 对话与多 Agent 协作</sub></p>

> **这是 RClaw 个人版（云端模型版）**：使用阿里云百炼处理 embedding / vision，不需要本地模型。Linux 与 macOS 为同源代码，仅运行脚本不同。

## ✨ 功能亮点

- **Memory-first / 长期记忆**：对话、文件和图片进入 Agent 自己的向量记忆，支持历史检索与上下文续接。
- **每个 Agent 一个工作区**：文件、项目、任务、会话互相隔离，Agent 跑在独立容器里。
- **Multi-Agent 协作**：Agent 可创建子 Agent、拆解任务、互相发消息并汇报。
- **工具与浏览器**：浏览器控制、文档解析、图片理解、搜索等 skills，附带浏览器 MCP 桥接服务。
- **个人中台**：主账号登录控制台，管理 API Key、App 账号、邀请码、实例启停和审计日志。
- **自托管、可运维**：提供 systemd 开机自启、Nginx + Let's Encrypt HTTPS 脚本。
- **无需 GPU**：云端模型版通过阿里云百炼 API 完成 embedding / vision，只需一个 `DASHSCOPE_API_KEY`。

<p align="center">
  <img src="docs/assets/screenshot-new-agent.png" width="820" alt="RClaw Connector 新建 Agent">
</p>
<p align="center"><sub>RClaw Connector · 新建 Agent</sub></p>

## 🔑 第一次注册：邀请码从哪里来？

**个人版 App 注册必须填写邀请码。** 全新实例的第一个账号使用“初始化邀请码”：

1. 空数据库下第一次启动主程序，会生成：

   ```text
   <项目根>/store/initial-admin-invite.txt
   ```

   默认路径就是仓库根目录下的 `store/initial-admin-invite.txt`。如果设置了 `STORE_DIR`，去该目录找。

2. 在服务器上查看（部署用户能读即可，文件权限 0600）：

   ```bash
   cat store/initial-admin-invite.txt
   ```

3. 打开 **RClaw Connector 的注册页**，填写邮箱、密码、姓名，把文件里的邀请码粘到「邀请码」输入框，提交注册。

4. 注册成功后：
   - 这个第一个账号自动成为 **实例主账号**（`is_instance_admin = 1`）
   - 初始化邀请码立即失效，文件自动删除
   - 以后用这个邮箱 + 密码登录中台

5. 打开 `http://<服务器地址>:8443/`（或你配置的 HTTPS 地址），用刚才的账号登录中台，然后才可以在「账号管理」里生成后续邀请码。

**注意事项**

- 初始化邀请码一次性使用、**72 小时有效**，不写入日志；不要发到公开渠道。
- 如果文件不存在：先确认主程序已启动过、当前仍是空库、且还没有 `is_instance_admin` 账号。
- 初始化码过期且仍无用户：删除该文件后重启主程序会重新生成。
- **已经存在用户的旧实例不会生成初始化邀请码**。升级后继续用已有主账号（拥有主 Agent 的账号）登录。
- 中台不提供“默认管理员密码”，没有 super_admin / 公司 / 员工那套账号。

后续要邀请其他人：

1. 主账号登录中台 →「账号管理」→「生成邀请码」
2. 邀请码 **一次性、24 小时有效、只显示一次**；关闭弹窗后只能看状态，拿不到明文
3. 对方在 App 注册页填入该邀请码即可注册

## 🚀 快速开始

推荐直接用一键安装（中文交互；`--lang en` 切英文）：

```bash
./installer.sh
```

它先让你选择语言（1: 中文，2: English；也可用 `--lang` 跳过）。缺 Node.js 22 LTS 或缺 Python 3 时会自动下载安装，然后安装容器运行时和离线资源、Linux 下安装 Google Chrome 与中文字体（macOS 会提醒你自己装 Chrome）、询问 `DASHSCOPE_API_KEY`、编译全部组件和 `rclaw-agent` 镜像、询问有没有域名、启动服务（Linux systemd / macOS launchd）、等主程序生成初始化邀请码，最后打印中台地址和邀请码。

> 如果 Docker 是刚安装、当前 shell 还没拿到 docker 组权限，脚本会自动用 `sg docker` 重新进入并继续。
>
> 本地缺少运行时资源时，脚本会从 `https://rclaw.me/api/installer-assets?platform=linux|macos` 获取隐藏的对应平台资源包，校验 SHA-256 后解压到 `agentcontainerInstaller/`。可用 `RCLAW_SITE_URL` 指向其他镜像。

手动分步、Nginx / HTTPS 和故障排查见 **[docs/DEPLOYMENT.zh-CN.md](docs/DEPLOYMENT.zh-CN.md)**。

## 👤 账号与权限

- **主账号**（`is_instance_admin = 1`）：唯一能登录中台；不能停用、不能删除。
- **普通 App 账号**：可以正常登录 App，不能登录中台。
- **邀请码只用于 App 新账号注册**，管理员不能在中台直接建号，也不能代改别人的密码。
- **停用账号**：立即禁止登录并让旧 token 失效，但**不会停止其名下 Agent 的运行**。
- **修改密码**：撤销 refresh token；旧 access token 通过 `password_changed_at` 立即失效，中台会清登录态。
- **删除账号**：主账号永远不可删。非主账号若有已注册 Agent：
  - Agent 是项目 `owner / manager / editor` → 阻止删除（`ACCOUNT_HAS_PROJECT_AGENTS`），先退出或转交项目
  - Agent 只是 `viewer` 或没有项目关系 → 用既有 `POST /api/agents/delete` 逻辑批量归档，再删账号
  - 归档目录：`<项目根>/deletedAgentInfor/{jid}`
  - Agent 归档失败时账号不会删除

## 🧭 架构

```text
RClaw Connector（App）
        │ HTTPS / WebSocket
        ▼
RClaw 主服务 (:3000) ── Docker Agent 容器
        ├─ ModelIPCService       ── 阿里云百炼 embedding / vision
        ├─ BrowserIpcMcpService  ── Playwright / MCP
        └─ 个人中台 (:8443)      ── 账号 / 邀请码 / API Key / 实例状态
```

- `src/`：主服务 TypeScript 源码
- `console/`：个人中台（TS + 静态页面 + SQLite）
- `container/`：Agent 容器运行时
- `ModelIPCService/`：模型服务
- `BrowserIpcMcpService/`：浏览器 MCP 桥接
- `docs/DEPLOYMENT.zh-CN.md`：完整部署指南（English: [DEPLOYMENT.md](docs/DEPLOYMENT.md)）

## 📚 文档

- [完整编译与部署指南](docs/DEPLOYMENT.zh-CN.md) · [English](docs/DEPLOYMENT.md)
- [个人中台说明](console/README.zh-CN.md) · [English](console/README.md)
- [License](LICENSE)

## License

[AGPLv3 + commercial exemption](LICENSE)
