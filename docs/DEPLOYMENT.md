# RClaw Personal Cloud Edition — Full Build & Deployment Guide

[← README](../README.md) · [简体中文](DEPLOYMENT.zh-CN.md)

- Version: v2.1.0
- For: RClaw Personal, cloud-model edition (`RClaw-saas-linux` / `RClaw-saas-mac`)
- Not for the Local Model Edition: this edition uses Alibaba Cloud Bailian for embedding / vision and needs no local model or GPU.

> Commands below use Linux (systemd). The macOS build steps are the same; macOS has no systemd: run `./start.sh` for the main service and `cd console && npm start` for the console.

## 0. Requirements

> **Recommended:** run `./installer.sh --lang en` once. It performs the build, runtime setup, API-key prompt, domain prompt, service start and bootstrap-invite printout described below. Use the manual steps below for custom setups or troubleshooting.

- Node.js v24.16.0, npm, Git — the installer downloads this exact version when missing
- Python 3 (venv / pip) — the installer installs Python 3 when missing on Linux and offers the official Python pkg on macOS
- Docker (Linux) or Apple Container (macOS; handled by `installer.sh`)
- An Alibaba Cloud Bailian API key: <https://bailian.console.aliyun.com/> → API-KEY management
- For HTTPS: two domains pointing to the server, ports 80 / 443 open

## 1. Build

### 1.1 Node / TypeScript (4 places)

From the repository root:

```bash
npm install
npm run build

(cd console && npm install && npm run build)
(cd container/agent-runner && npm install && npm run build)
(cd browser-mcp-server/playwright-mcp-main && npm install && npm run build)
```

Outputs:

- `dist/index.js` — RClaw main service
- `console/dist/server.js` — personal console
- `container/agent-runner/dist/` — runtime inside the agent container
- `browser-mcp-server/playwright-mcp-main/` — browser MCP

### 1.2 Python services (2 places)

`ModelIPCService` (embedding / vision):

```bash
cd ModelIPCService
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
bash model-build.sh
deactivate
cd ..
```

`BrowserIpcMcpService` (browser MCP bridge):

```bash
cd BrowserIpcMcpService
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
bash browser-build.sh
deactivate
cd ..
```

Outputs:

- `dist/model-ipc-service/model-ipc-service`
- `dist/browser-mcp-service/browser-mcp-service`

If venv is missing on Ubuntu / Debian: `sudo apt install python3-venv`.

### 1.3 Generate the vector template

**Set `DASHSCOPE_API_KEY` in the repo-root `.env` first** (see below), then:

```bash
ModelIPCService/.venv/bin/python lancedb_template/initLanceDB.py
```

This creates `lancedb_template/memory.lance/`. Do not skip it — new agents need this vector template.

### 1.4 Build the agent container image

Docker is required:

```bash
cd container
./rebuild-agent.sh --clean --no-cache
docker save -o rclaw-agent.tar rclaw-agent:latest
cd ..
```

This leaves the `rclaw-agent:latest` image in the local runtime. **The image is not prebuilt in the repository**; the one-click installer runs this build for you.

## 2. Configuration

### 2.1 Root `.env` (the RClaw instance)

```bash
cp .env.example .env
```

- Set `DASHSCOPE_API_KEY=sk-...` for Alibaba Cloud Bailian embedding / vision
- Optional model settings are documented inside `.env.example`
- You can change the key later at **Console → Bailian API Key** and restart the main service. For `lancedb_template` generation, set it first.

### 2.2 `console/.env` (the console)

```bash
cp console/.env.example console/.env
```

This personal edition has **no** `SUPERADMIN_EMAIL`, `SUPERADMIN_PASSWORD` or `COMPANY_NAME`. Leave `JWT_SECRET` blank: it is generated automatically on first start and written back with mode 600.

These are two different files: root `.env` configures the RClaw instance; `console/.env` configures the console's port, session secret, TLS, etc.

## 3. Runtime installer (handled by the one-click installer)

The one-click `./installer.sh` calls `./installer-runtime.sh` to install/check Docker (Linux) or Apple Container (macOS), configure the docker user group, and load the offline runtime assets. You can also run that helper directly:

```bash
./installer-runtime.sh --lang en
```

After the Agent image is built (section 1.4), the runtime already has it; no separate `docker save` / `docker load` is required.

## 4. Start

### Linux (systemd)

```bash
sudo ./setup-service.sh --start-main
```

Default behavior:

- `rclaw-console.service`: starts immediately and enabled at boot
- `rclaw.service`: enabled at boot; `--start-main` also starts it now

Other options:

```bash
sudo ./setup-service.sh               # start console only; main enabled but not started
sudo systemctl start rclaw            # start main later
sudo ./setup-service.sh --no-console  # configure main only
sudo ./setup-service.sh --no-start    # write units only, do not start
sudo ./setup-service.sh --uninstall   # disable and remove units
```

### macOS

macOS has no systemd. From the repo root:

```bash
./start.sh
# in another terminal:
cd console && npm start
```

## 5. First registration: the bootstrap invite code (important)

**App sign-up requires an invite code.** The first account on a fresh instance uses the bootstrap invite:

```bash
cat store/initial-admin-invite.txt
```

- Default path: `<repo-root>/store/initial-admin-invite.txt`
- If `STORE_DIR` is set, look in that directory
- File mode is 0600; use `sudo` if the deployment user cannot read it
- Created only when the main service starts for the first time with zero users in `local-users.db`
- Single-use, **valid for 72 hours**, never written to logs

Then:

1. Open the RClaw Connector sign-up page
2. Enter email, password, name and the **invite code** from the file
3. Submit
4. The first account becomes the instance main account (`is_instance_admin = 1`)
5. The invite is consumed and `initial-admin-invite.txt` is deleted
6. Open `http://<server>:8443/` (or your HTTPS URL) and sign in with the same email / password

**Important details**

- There is no default admin password; the console has no independent sign-up or account creation form. Only this main account can sign in to the console.
- Existing (upgraded) instances with users do not get a bootstrap invite; continue using the existing main account (the account that owns the main Agent).
- File missing? Confirm the main service was started, the database was empty, and no `is_instance_admin` account exists yet.
- If the bootstrap code expired and there are still no users: delete `store/initial-admin-invite.txt` and restart the main service; a new code is generated.
- Never share or commit the bootstrap invite code.

## 6. Sign in to the console and invite more users

- URL: `http://<server>:8443/` (root redirects to the login page; after login you land on `/console.html`)
- Account: the main account registered above
- Other App accounts cannot sign in to the console (the backend checks `is_instance_admin`)

The console can:

- Manage accounts: list, disable / restore, rename, permanently delete
- Issue invite codes: generate (**single-use, 24 hours, shown only once**), list, revoke
- View / replace `DASHSCOPE_API_KEY`, view instance status and start / stop / restart it
- View operation audit logs

Invite flow: the main account clicks **Generate invite code** → sends the code to the other person → they paste it into the App sign-up page.

Account deletion notes:

- The main account can never be disabled or deleted
- For a non-main account with registered Agents: `viewer` does not block; the system calls the existing `POST /api/agents/delete` logic to archive each Agent. `owner / manager / editor` blocks with `ACCOUNT_HAS_PROJECT_AGENTS`
- Archived to `<repo-root>/deletedAgentInfor/{jid}`; the account is deleted only after all archived successfully
- **Disabling an account does not stop its Agent containers or scheduled tasks**

## 7. HTTPS (optional)

```bash
sudo ./setup-proxy.sh \
  --main api.example.com \
  --console console.example.com \
  --email you@example.com
```

Prerequisites: both domains resolve to the server, ports 80 / 443 open; default ports are 3000 / 8443 (use `--main-port` / `--console-port` if changed).

The helper installs nginx / certbot, obtains Let's Encrypt certificates, redirects 80 → 443 and proxies to local ports 3000 / 8443.

You can also set `TLS_CERT` / `TLS_KEY` in `console/.env`, or put the console behind Caddy / nginx. Only expose 80 / 443 publicly.

## 8. Common operations

```bash
sudo systemctl status rclaw
sudo systemctl status rclaw-console
sudo systemctl restart rclaw
sudo systemctl restart rclaw-console
journalctl -u rclaw -f
journalctl -u rclaw-console -f
```

After code changes:

```bash
git pull --ff-only
# Re-run the relevant build: npm install / npm run build / Python builds...
sudo systemctl restart rclaw         # if the main service changed
sudo systemctl restart rclaw-console # if the console changed
```

## 9. Data, backup and upgrade

- Runtime data: `store/` (contains `local-users.db` and message DBs), `groups/`, `data/`, `logs/`
- Config: root `.env`, `console/.env`
- Console audit: `console/store/console.db` (personal edition keeps only `audit_logs`)
- Agent archive: `deletedAgentInfor/`
- `store/initial-admin-invite.txt` exists only during first initialization and is deleted after sign-up

Do not commit `.env`, `console/.env`, `store/`, `data/`, `groups/`, `keys/`, `node_modules/` or `dist/`. Back the data up before upgrading. Do not delete an existing `local-users.db` during upgrade — that would re-enter empty-instance initialization.

## 10. Troubleshooting

| Symptom | Fix |
| --- | --- |
| Sign-up returns `AUTH_INVITE_REQUIRED`, or the button is disabled | Registration requires an invite code; read `store/initial-admin-invite.txt` on a fresh instance |
| Cannot find the bootstrap invite file | Make sure the main service has started; DB must be empty and no `is_instance_admin` exists; if `STORE_DIR` is custom, look there |
| Invite expired | Create a new one in the console; for a fresh instance delete the expired file and restart main |
| Console login 403 “只有拥有主 Agent 的主账号可以登录中台” | Use the first-registered main account (`is_instance_admin=1`); other App accounts cannot enter the console |
| Account list not visible in console | Run `npm run build` and restart `rclaw-console`; force-refresh the browser; sign in as the main account |
| Account deletion returns `ACCOUNT_HAS_PROJECT_AGENTS` | An Agent under that account is a project owner/manager/editor; leave or transfer the project first |
| API key change has no effect | Restart the main service: `sudo systemctl restart rclaw` |
| Startup fails: `找不到 dist/index.js` | Run `npm run build` in the repo root first |
| Login says password changed / old token invalid | Expected after a password change: old access / refresh tokens are revoked; sign in again |

See the [console documentation](../console/README.md) for APIs and permissions.
