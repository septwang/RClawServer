<p align="center">
  <img src="docs/assets/logo.png" alt="RClaw" width="88">
</p>

<h1 align="center">RClaw Server · Personal Cloud Edition</h1>

<p align="center">
  <strong>A self-hosted, memory-first, multi-agent backend for one person.</strong><br>
  Every Agent has its own memory, workspace and tasks; the instance owner stays in control.
</p>

**English** | [简体中文](README.zh-CN.md)

[Deployment guide](docs/DEPLOYMENT.md) · [Personal console](console/README.md)

<p align="center">
  <img src="docs/assets/screenshot-main.png" width="820" alt="RClaw Connector main screen">
</p>
<p align="center"><sub>RClaw Connector · agent chat and multi-agent collaboration</sub></p>

> **This is RClaw Personal (cloud-model edition).** Embedding and vision use Alibaba Cloud Bailian, so no local model is needed. Linux and macOS share the same code; only runtime scripts differ.

## ✨ Highlights

- **Memory-first** — chats, files and images become the agent's vector memory; history is searchable and context can continue across sessions.
- **One workspace per agent** — files, projects, tasks and sessions are isolated; each agent runs in its own container.
- **Multi-agent collaboration** — agents can create sub-agents, split work, message each other and report back.
- **Tools and browser** — browser control, document parsing, image understanding, search and other built-in skills, with a browser MCP bridge.
- **Personal console** — the main account manages the API key, App accounts, invite codes, instance start/stop and audit logs.
- **Self-hosted operations** — systemd service setup and an Nginx + Let's Encrypt HTTPS helper are included.
- **No GPU** — the cloud edition uses the Alibaba Cloud Bailian API for embedding and vision; you only need a `DASHSCOPE_API_KEY`.

<p align="center">
  <img src="docs/assets/screenshot-new-agent.png" width="820" alt="RClaw Connector create agent">
</p>
<p align="center"><sub>RClaw Connector · create agent</sub></p>

## 🔑 First registration: where does the invite code come from?

**App sign-up in the personal edition always requires an invite code.** The first account on a fresh instance uses the bootstrap invite code:

1. On first start of the main service with an empty database, a file is created at:

   ```text
   <repo-root>/store/initial-admin-invite.txt
   ```

   That is the default path under the repository root. If `STORE_DIR` is set, look there instead.

2. Read it on the server (mode 0600; the deployment user must be able to read it):

   ```bash
   cat store/initial-admin-invite.txt
   ```

3. Open the **RClaw Connector sign-up page**, enter email, password, name and paste the code into the **Invite code** field.

4. After successful registration:
   - this first account becomes the **instance main account** (`is_instance_admin = 1`)
   - the bootstrap invite is consumed, and the file is deleted
   - use this email and password to sign in to the console

5. Open `http://<server>:8443/` (or your HTTPS URL) and sign in with the same account. Only after that can you create further invitations under **Account management**.

**Notes**

- The bootstrap code is single-use, **valid for 72 hours**, and is never written to logs. Do not share it publicly.
- No file? Make sure the main service has started, the database is still empty, and no `is_instance_admin` account exists yet.
- If the bootstrap code expired and there are still no users: delete the file, restart the main service, and a new code will be generated.
- **Existing instances with users do not receive a bootstrap invite.** After upgrading, keep using the existing main account (the account that owns the main Agent).
- There is no default admin password and no super_admin / company / employee account model in the personal console.

To invite more people:

1. Sign in to the console with the main account → **Account management** → **Generate invite code**
2. Each invite is **single-use, valid for 24 hours, and shown only once**. After closing the dialog only the status remains; the code cannot be recovered.
3. The other person pastes it into the invite code field of the App sign-up page.

## 🚀 Quick start

Use the one-click installer (interactive; pass `--lang en` for English):

```bash
./installer.sh
```

It first asks for the language (1: 中文, 2: English; pass `--lang` to skip). It installs missing Node.js 22 LTS and Python 3, installs the container runtime and offline assets, installs Google Chrome and CJK fonts on Linux (on macOS it reminds you to install Chrome yourself), asks for your `DASHSCOPE_API_KEY`, builds all components and the `rclaw-agent` image, asks whether you have a domain, starts the services (Linux systemd / macOS launchd), waits for the bootstrap invite, and prints the console URL and the code.

> If Docker was just installed and the current shell has not picked up the `docker` group yet, the installer automatically re-enters with `sg docker` and continues.
>
> If the runtime assets are missing locally, the installer fetches the hidden per-platform bundle from `https://rclaw.me/api/installer-assets?platform=linux|macos`, verifies its SHA-256, and extracts it into `agentcontainerInstaller/`. Set `RCLAW_SITE_URL` to use a different mirror.

See **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)** for the manual steps, Nginx / HTTPS details and troubleshooting.

## 👤 Accounts and permissions

- **Main account** (`is_instance_admin = 1`): the only account that can sign in to the console; it cannot be disabled or deleted.
- **Other App accounts**: can sign in to the App, but not the console.
- **Invite codes are only for App self-registration.** The console cannot create an account directly or reset someone else's password.
- **Disabling an account** immediately blocks sign-in and invalidates its old tokens, but **does not stop its Agents from running**.
- **Password change** revokes refresh tokens, makes old access tokens fail immediately via `password_changed_at`, and clears the console session.
- **Deleting an account**: the main account can never be deleted. For a non-main account with registered Agents:
  - Agent is a project `owner / manager / editor` → deletion is blocked (`ACCOUNT_HAS_PROJECT_AGENTS`); leave or transfer the project first
  - Agent is only a `viewer`, or has no project relation → existing `POST /api/agents/delete` logic archives each Agent, then the account is deleted
  - Archive directory: `<repo-root>/deletedAgentInfor/{jid}`
  - If archiving any Agent fails, the account is not deleted

## 🧭 Architecture

```text
RClaw Connector (App)
        │ HTTPS / WebSocket
        ▼
RClaw main service (:3000) ── Docker agent containers
        ├─ ModelIPCService       ── Alibaba Cloud Bailian embedding / vision
        ├─ BrowserIpcMcpService  ── Playwright / MCP
        └─ Personal console (:8443) ── accounts / invites / API key / instance status
```

- `src/` — main service TypeScript source
- `console/` — personal console (TS + static pages + SQLite)
- `container/` — agent container runtime
- `ModelIPCService/` — model service
- `BrowserIpcMcpService/` — browser MCP bridge
- `docs/DEPLOYMENT.md` — full deployment guide (Chinese: [DEPLOYMENT.zh-CN.md](docs/DEPLOYMENT.zh-CN.md))

## 📚 Documentation

- [Full deployment guide](docs/DEPLOYMENT.md) · [简体中文](docs/DEPLOYMENT.zh-CN.md)
- [Personal console](console/README.md) · [简体中文](console/README.zh-CN.md)
- [License](LICENSE)

## License

[AGPLv3 + commercial exemption](LICENSE)
