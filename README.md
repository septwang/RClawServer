<p align="center">
  <img src="https://raw.githubusercontent.com/septwang/RClawServer/main/docs/assets/logo.png" alt="RClaw" width="88">
</p>

<h1 align="center">RClaw Server</h1>

<p align="center">
  <strong>An Agent that understands you.<br>It doesn't need multiple windows.</strong><br>
  One window is a long-lived friend.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: AGPLv3 + commercial exemption" src="https://img.shields.io/badge/license-AGPLv3%20%2B%20commercial%20exemption-22c55e?style=flat-square"></a>
  <img alt="Platform: Linux | macOS" src="https://img.shields.io/badge/platform-Linux%20%7C%20macOS-0ea5e9?style=flat-square">
  <img alt="Node.js 20+" src="https://img.shields.io/badge/Node.js-%3E%3D20-339933?style=flat-square&logo=nodedotjs&logoColor=white">
  <img alt="Python 3" src="https://img.shields.io/badge/Python-3.x-3776ab?style=flat-square&logo=python&logoColor=white">
</p>

**English** | [简体中文](README.zh-CN.md)

[RClaw website](https://rclaw.me) · [Download](https://rclaw.me/download) · [Research](https://rclaw.me/research) · [Deployment guide](docs/DEPLOYMENT.md)

> **The Chat Window Is a Person. Not a session.**
> A session ends. A relationship remembers.

**RClaw Server** is the self-hosted backend for RClaw's personal AI Agents. One instance can hold multiple accounts — you, your family, friends and work partners — each with an Agent of their own. Every Agent has a name, identity, face, personality and rules, a long-term memory, and a workspace. It remembers what you said, and picks up where you left off.

<p align="center">
  <img src="https://raw.githubusercontent.com/septwang/RClawServer/main/docs/assets/screenshot-main.png" width="820" alt="RClaw Connector — agent chat and multi-agent collaboration">
</p>
<p align="center"><sub>RClaw Connector · agent chat and multi-agent collaboration</sub></p>

## ✨ Why RClaw

- **A window is a person, not a session.** Name it, give it an identity, a face and a personality — and rules it always remembers.
- **One instance, many accounts.** Invite the people closest to you: your family, friends and work partners. Each has an Agent of their own — it understands its owner, and helps you understand each other. Agents do not replace people; they are a bridge between them.
- **Memory has an address.** Chats, files, images and voice stay in your backend as evidence you can retrieve. They don't have to be stuffed into every context — fetch them when needed.
- **A shared project state, with humans in the loop.** Tasks, milestones, owners and reviewers all see the same progress. Agents prepare the evidence and the plan; a person confirms every key gate.
- **Every step is visible.** Which tools were used, what was passed, how long it took, what came back — all recorded and replayable.
- **Your data stays on your terms.** Self-hosted: files, memory and projects live in your own backend, and models are yours to choose.
- **It can actually do the work.** Browser control, document / Office parsing, image understanding, search and other built-in skills; sub-agents, projects and a browser MCP bridge.

<p align="center">
  <img src="https://raw.githubusercontent.com/septwang/RClawServer/main/docs/assets/screenshot-new-agent.png" width="820" alt="RClaw Connector — create a new Agent">
</p>
<p align="center"><sub>RClaw Connector · create a new Agent</sub></p>

## 🧭 Four scenes

The same instance, the same Agent interface — see how it fits into your life:

1. **01 · MEET** — It remembers who you want to see, asks their Agent for a time, and brings you a concrete proposal.
2. **02 · PARENTS' HEALTH** — Ask your Agent for this month's health report; it asks your parents' health steward Agent and brings back a 30-day report.
3. **03 · LEARNING** — Your child's Agent asks Teacher Li; Teacher Li asks every teacher and returns a learning report.
4. **04 · FDE PMO** — A manufacturing-plant FDE project where every role is in the loop and people confirm every key gate.

Full stories: [rclaw.me](https://rclaw.me) · [Research](https://rclaw.me/research)

## 🏗 What is in this repo

```text
RClaw Connector (client)
        │ HTTPS / WebSocket
        ▼
RClaw main service (:3000) ── Docker agent containers
        ├─ ModelIPCService       ── Alibaba Cloud Bailian embedding / vision
        ├─ BrowserIpcMcpService  ── Playwright / MCP
        └─ Personal console (:8443) ── accounts / invite codes / API key / instance control
```

- `src/` — main service (TypeScript)
- `console/` — personal console: accounts, invite codes, API key, instance control, audit log
- `container/` — agent container runtime
- `ModelIPCService/` — model service
- `BrowserIpcMcpService/` — browser MCP bridge
- `docs/DEPLOYMENT.md` — full deployment guide ([简体中文](docs/DEPLOYMENT.zh-CN.md))

## 🚀 Quick start

> Linux uses [`main`](https://github.com/septwang/RClawServer/tree/main); macOS uses [`macOS`](https://github.com/septwang/RClawServer/tree/macOS).
> This is the **personal cloud-model edition**: embedding and vision use Alibaba Cloud Bailian and need a `DASHSCOPE_API_KEY` — no local GPU is required.

```bash
git clone https://github.com/septwang/RClawServer.git
cd RClawServer
./installer.sh
```

The installer installs missing dependencies, builds the services and the agent image, starts them, then prints the console URL and the first-account invite.

**Supported Linux:** Ubuntu 22.04/24.04, Debian 12/13, Rocky Linux / AlmaLinux / CentOS Stream / RHEL 9/10 (x86_64, systemd). The installer checks `/etc/os-release` first and stops early on other distributions or versions.

**First account:** on the first start of the main service with an empty database, read the bootstrap invite at `store/initial-admin-invite.txt`. It is single-use, valid for 72 hours, and must not be posted publicly. Register with it in the RClaw Connector sign-up page: that account becomes the instance main account.

**More accounts:** sign in to the personal console → Account management → generate an invite code. Invites are single-use, valid for 24 hours, and shown only once.

Full manual steps, requirements, Nginx / HTTPS details and troubleshooting: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## 📚 Documentation

- [Full deployment guide](docs/DEPLOYMENT.md) · [简体中文](docs/DEPLOYMENT.zh-CN.md)
- [Personal console](console/README.md) · [简体中文](console/README.zh-CN.md)
- [Architecture spec (English)](DAOS_Specification_v1.0.md) · [中文](<DAOS规范_v1.0_Digital_Self_Operating_System_Specification.md>)
- [RClaw Connector](https://github.com/septwang/RClawConnector) · [RClaw Theme SDK](https://github.com/septwang/RClawConnectorThemeSDK)

## License

[AGPLv3 + commercial exemption](LICENSE)

---

Issues and pull requests are welcome. 如果 RClaw 对你有帮助，欢迎点一个 Star ⭐。
