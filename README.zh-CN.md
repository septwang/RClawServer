<p align="center">
  <img src="https://raw.githubusercontent.com/septwang/RClawServer/main/docs/assets/logo.png" alt="RClaw" width="88">
</p>

<h1 align="center">RClaw Server</h1>

<p align="center">
  <strong>一个懂你的 Agent，<br>无需多个窗口。</strong><br>
  一个窗口，就是一个长期存在的朋友。
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: AGPLv3 + commercial exemption" src="https://img.shields.io/badge/license-AGPLv3%20%2B%20commercial%20exemption-22c55e?style=flat-square"></a>
  <img alt="Platform: Linux | macOS" src="https://img.shields.io/badge/platform-Linux%20%7C%20macOS-0ea5e9?style=flat-square">
  <img alt="Node.js 20+" src="https://img.shields.io/badge/Node.js-%3E%3D20-339933?style=flat-square&logo=nodedotjs&logoColor=white">
  <img alt="Python 3" src="https://img.shields.io/badge/Python-3.x-3776ab?style=flat-square&logo=python&logoColor=white">
</p>

**简体中文** | [English](README.md)

[RClaw 官网](https://rclaw.me) · [下载](https://rclaw.me/download) · [Research](https://rclaw.me/research) · [完整部署](docs/DEPLOYMENT.zh-CN.md)

> **The Chat Window Is a Person. Not a session.**
> 不是一次会话，是长期关系。

**RClaw Server** 是 RClaw 的自托管 AI Agent 后端。一个实例可以住进多个账号：你、家人、朋友、工作伙伴，每个人都有自己的 Agent。每个 Agent 有自己的名字、身份、形象、性格和规矩，有长期记忆，也有自己的工作区。它记得你说过的所有事情，也会接着上次继续做。

<p align="center">
  <img src="https://raw.githubusercontent.com/septwang/RClawServer/main/docs/assets/screenshot-main.png" width="820" alt="RClaw Connector — Agent 对话与多 Agent 协作">
</p>
<p align="center"><sub>RClaw Connector · Agent 对话与多 Agent 协作</sub></p>

## ✨ 为什么是 RClaw

- **一个窗口，一个长期存在的朋友** — 你给它起名字、给它身份和形象，也给它性格；你定下的规矩，它永远记得。
- **一个实例，多个账号** — 把最亲近的家人、朋友、工作伙伴邀请进来。每个人都有自己的 Agent：它懂自己的主人，也让彼此更懂对方。Agent 不是替代人，是人与人之间的一座桥。
- **记忆有地址，不必占座** — 聊天、文件、图片、语音，都留在你的后端，成为可寻回的证据。它们不必塞进每一次上下文，需要时再按地址找回来。
- **共享项目状态，人在环内** — 任务、里程碑、负责人和复核人看同一份进度；Agent 先把证据和方案准备好，关键节点由人来确认。
- **每一步，都看得见** — 用了什么工具、传了什么参数、花了多久、拿到什么结果，都有记录，随时回看。
- **你的数据，你说了算** — 自托管。文件、记忆、项目在自己的后端，模型由你选择。
- **真的能做事** — 浏览器控制、文档 / Office 解析、图片理解、搜索等 skills；支持多 Agent、子 Agent、项目工作区与浏览器 MCP 桥接服务。

<p align="center">
  <img src="https://raw.githubusercontent.com/septwang/RClawServer/main/docs/assets/screenshot-new-agent.png" width="820" alt="RClaw Connector — 新建 Agent">
</p>
<p align="center"><sub>RClaw Connector · 新建 Agent</sub></p>

## 🧭 四个场景

同一个实例，同一套 Agent 界面：

1. **01 · 约人** — 它记得你想见谁，替你去问对方 Agent 的时间，再带着一个具体方案来问你。
2. **02 · 爸妈的健康** — 向爸妈的健康管家要一份 30 天月报。
3. **03 · 孩子的学习** — 找李老师汇总孩子这一个月的学习报告。
4. **04 · FDE PMO** — 某制造工厂 FDE 项目：完整的 FDE PMO，每个角色都在环内；关键节点由人确认。

完整故事见 [rclaw.me](https://rclaw.me) · [Research](https://rclaw.me/research)

## 🏗 仓库内容

```text
RClaw Connector（客户端）
        │ HTTPS / WebSocket
        ▼
RClaw 主服务 (:3000) ── Docker Agent 容器
        ├─ ModelIPCService       ── 阿里云百炼 embedding / vision
        ├─ BrowserIpcMcpService  ── Playwright / MCP
        └─ 个人中台 (:8443)       ── 账号 / 邀请码 / API Key / 实例控制
```

- `src/` — 主服务（TypeScript）
- `console/` — 个人中台：账号、邀请码、API Key、实例控制、审计日志
- `container/` — Agent 容器运行时
- `ModelIPCService/` — 模型服务
- `BrowserIpcMcpService/` — 浏览器 MCP 桥接服务
- `docs/DEPLOYMENT.zh-CN.md` — 完整部署指南（[English](docs/DEPLOYMENT.md)）

## 🚀 快速开始

> Linux 用 [`main`](https://github.com/septwang/RClawServer/tree/main)，macOS 用 [`macOS`](https://github.com/septwang/RClawServer/tree/macOS)。
> 这是**个人云端模型版**：embedding 与 vision 使用阿里云百炼，需要 `DASHSCOPE_API_KEY`，不需要本地 GPU。

```bash
git clone https://github.com/septwang/RClawServer.git
cd RClawServer
./installer.sh
```

安装脚本会装好依赖、构建并启动服务，最后打印中台地址和首个账号的邀请码。

**支持的 Linux：** Ubuntu 22.04/24.04、Debian 12/13、Rocky Linux / AlmaLinux / CentOS Stream / RHEL 9/10（x86_64，systemd）。安装脚本会先读取 `/etc/os-release`，其它发行版或版本会直接提示并退出。

**第一个账号：** 主服务第一次使用空数据库启动时，会生成 `store/initial-admin-invite.txt`。用里面的 bootstrap 邀请码在 RClaw Connector 注册页注册——这个账号会成为实例主账号。邀请码只能用一次、72 小时内有效，不要公开发出去。

**更多账号：** 用主账号登录个人中台 → 账号管理 → 生成邀请码。邀请码只能使用一次、24 小时内有效、只显示一次。

前置条件、手动编译步骤、Nginx / HTTPS 和排障：见 [docs/DEPLOYMENT.zh-CN.md](docs/DEPLOYMENT.zh-CN.md)。

## 📚 文档

- [完整部署指南](docs/DEPLOYMENT.zh-CN.md) · [English](docs/DEPLOYMENT.md)
- [个人中台说明](console/README.zh-CN.md) · [English](console/README.md)
- [架构规范（中文）](<DAOS规范_v1.0_Digital_Self_Operating_System_Specification.md>) · [English](DAOS_Specification_v1.0.md)
- [RClaw Connector](https://github.com/septwang/RClawConnector) · [RClaw Theme SDK](https://github.com/septwang/RClawConnectorThemeSDK)

## License

[AGPLv3 + commercial exemption](LICENSE)

---

Issues 和 pull requests 都欢迎。如果 RClaw 对你有帮助，欢迎点一个 Star ⭐。
