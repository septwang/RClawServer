<p align="center">
  <img src="docs/assets/logo.png" alt="RClaw" width="88">
</p>

<h1 align="center">RClaw Server</h1>

<p align="center">
  <strong>Self-hosted AI Agent backend — memory-first, multi-agent, built for everyday use.</strong><br>
  一个记得你、接得住你、会接着上次继续做的 Agent 后端
</p>

<p align="center">
  <a href="https://github.com/septwang/RClawServer/releases"><img alt="version 2.1.0" src="https://img.shields.io/badge/version-2.1.0-6f7cff?style=flat-square"></a>
  <a href="LICENSE"><img alt="License: AGPLv3 + commercial exemption" src="https://img.shields.io/badge/license-AGPLv3%20%2B%20commercial%20exemption-22c55e?style=flat-square"></a>
  <img alt="Platform: Linux | macOS" src="https://img.shields.io/badge/platform-Linux%20%7C%20macOS-0ea5e9?style=flat-square">
  <img alt="Node.js 20+" src="https://img.shields.io/badge/Node.js-%3E%3D20-339933?style=flat-square&logo=nodedotjs&logoColor=white">
  <img alt="Python 3" src="https://img.shields.io/badge/Python-3.x-3776ab?style=flat-square&logo=python&logoColor=white">
</p>

<p align="center">
  <img src="docs/assets/screenshot-new-agent.png" alt="RClaw Connector — 新建 Agent" width="820">
</p>

<p align="center"><sub>RClaw Connector · 新建 Agent</sub></p>

**RClaw Server** 是 RClaw 的自托管 AI Agent 后端。每个 Agent 都有独立的记忆、工作区、文件和任务；可以调用工具、操作浏览器、与其他 Agent 协作，也能把上下文一直记下去。项目包含主服务、数据中台、Agent 容器运行时、模型服务与浏览器 MCP 服务，并附带完整编译和 Linux 部署脚本。

> Self-hosted backend for persistent AI agents. Every Agent gets its own memory, workspace, tasks and isolated runtime.

<p align="center">
  <a href="#快速开始">快速开始</a> · <a href="docs/DEPLOYMENT.md">完整编译与部署</a> · <a href="#架构">架构</a> · <a href="console/README.md">数据中台</a>
</p>

## ✨ 功能亮点

- **Memory-first / 长期记忆** — 对话、文件、图片写入 Agent 自己的向量记忆；支持历史检索和上下文续接。
- **每个 Agent 一个工作区** — 文件、项目、任务和会话互相隔离，Agent 运行在独立容器里。
- **Multi-Agent 协作** — Agent 可以创建子 Agent、拆解任务、互相发消息并汇报结果。
- **工具与浏览器** — 支持浏览器控制、文档 / Office 解析、图片理解、搜索、时间天气等内置 skills，并提供浏览器 MCP 桥接服务。
- **数据中台** — 内置超管 / 公司管理员 / 员工角色，Web 管理 API Key、员工、实例状态和重启。
- **自托管、可运维** — 提供 systemd 开机自启脚本与 Nginx + Let's Encrypt HTTPS 脚本。
- **无需 GPU** — SaaS 版通过阿里云百炼处理 embedding / vision，只需要一个 `DASHSCOPE_API_KEY`。

## 📸 更多界面

<p align="center">
  <img src="docs/assets/screenshot-main.png" width="820" alt="RClaw Connector — 主界面：Agent 对话与多 Agent 协作">
</p>

<p align="center"><sub>RClaw Connector · 主界面：Agent 对话与多 Agent 协作</sub></p>

<p align="center">
  <img src="docs/assets/screenshot-workspace.png" width="820" alt="RClaw 工作区 — 项目进度、里程碑与成员">
</p>

<p align="center"><sub>Agent 工作区：项目进度、里程碑与成员（截图已做隐私模糊处理）</sub></p>

## 🚀 快速开始

> Linux 使用 [`main`](https://github.com/septwang/RClawServer/tree/main) 分支，macOS 使用 [`macOS`](https://github.com/septwang/RClawServer/tree/macOS) 分支。下面以 Linux 为例。
> **完整步骤、每个编译点及所有命令见 [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)。**

```bash
git clone https://github.com/septwang/RClawServer.git
cd RClawServer

# 先按部署文档完成编译：
#   Node / TypeScript   4 处
#   Python / PyInstaller 2 处（ModelIPCService、BrowserIpcMcpService）
#   Agent 容器镜像、LanceDB 模板

./installer.sh                       # 安装容器运行时并加载 agent 镜像
cd console && cp .env.example .env   # 修改 SUPERADMIN_EMAIL / SUPERADMIN_PASSWORD
cd ..
sudo ./setup-service.sh             # 中台立即启动；主服务设为开机自启
```

打开 `http://<服务器地址>:8443`，用中台超管账号登录，在「百炼 API Key」中填入阿里云百炼 Key。然后在「实例状态」里点「重启实例」，主服务即会启动。

需要 HTTPS 时，再执行：

```bash
sudo ./setup-proxy.sh \
  --main api.example.com \
  --console console.example.com \
  --email you@example.com
```

前置条件、端口、编译与运维命令详见 [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)。

## 架构

```text
RClaw Connector（客户端）
        │ HTTPS / WebSocket
        ▼
RClaw 主服务 (:3000) ── Docker Agent 容器
        ├─ ModelIPCService       ── 阿里云百炼 embedding / vision
        ├─ BrowserIpcMcpService  ── Playwright / MCP
        └─ 数据中台 (:8443)       ── .env、SQLite、实例控制
```

- `src/`：主服务 TypeScript 源码
- `console/`：数据中台（TS + 静态页面 + SQLite）
- `container/`：Agent 容器及 `agent-runner`
- `ModelIPCService/`：Python 模型服务
- `BrowserIpcMcpService/`：Python 浏览器 MCP 桥接服务

## 分支

| Branch | Platform |
| --- | --- |
| [`main`](https://github.com/septwang/RClawServer/tree/main) | Linux SaaS 后端 |
| [`macOS`](https://github.com/septwang/RClawServer/tree/macOS) | macOS SaaS 后端 |

两个分支共享同一基线。`setup-service.sh` / `setup-proxy.sh` 是 Linux（systemd / nginx）脚本；macOS 分支不包含这些 Linux 专用脚本。

## 文档

- [完整编译与部署指南](docs/DEPLOYMENT.md)
- [数据中台说明](console/README.md)
- [架构规范（中文）](<DAOS规范_v1.0_Digital_Self_Operating_System_Specification.md>)
- [Architecture specification (English)](DAOS_Specification_v1.0.md)
- [License](LICENSE)

## 🤝 Contributing

Issues and pull requests are welcome. 如果 RClaw 对你有帮助，欢迎在 GitHub 点一个 Star ⭐。

## License

[AGPLv3 + commercial exemption](LICENSE)
