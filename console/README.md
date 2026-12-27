# RClaw Personal Console

[简体中文](README.zh-CN.md) · [Back to README](../README.md)

The web console for RClaw Personal Cloud. It runs as a separate process and listens on port 8443 by default.

**Only the main account that owns the main Agent can sign in.** Accounts live in `<instance>/store/local-users.db`. The console has no account system of its own and no super_admin / company_admin / employee roles.

## What it does

- View / edit the main account's name and password
- Manage App accounts: list, disable / restore, rename, permanently delete
  - The main account cannot be disabled or deleted
  - When deleted, the account's registered Agents are archived if they have no project owner/manager/editor role
- Generate / list / revoke App registration invites (single-use, 24-hour validity)
- View / replace the instance's Bailian API key
- Start / stop / restart the instance; view status and operation logs
- View the audit log

## First-run invite

On a fresh instance, start the main service once. The bootstrap invite is written to:

```text
<repo-root>/store/initial-admin-invite.txt
```

Read it with `cat store/initial-admin-invite.txt`, then enter it on the RClaw Connector sign-up page together with email / password / name. The first account becomes the instance main account and can sign in to the console. The bootstrap invite is single-use, valid for 72 hours, and the file is deleted after successful registration.

Existing instances with users do not get a bootstrap invite. All later invites are generated in the console: **Account management → Generate invite code**. They are single-use, valid for 24 hours, and shown only once.

## Data

- Accounts: `store/local-users.db` (shared by App and console)
- Console audit logs: `console/store/console.db` (the personal edition stores only `audit_logs`)
- The console does not keep a password copy; App sign-up requires an invite code

## API

```
/api/auth      login / logout / me / name / change password
/api/console   summary, API key, account management, invites, audit logs (main account only)
/api/instance  instance status and start/stop/restart (main account only)
```

## Run

```bash
cd console
cp .env.example .env
npm install
npm run build
npm start
```

Default service names in production:

- Main service: `rclaw.service`
- Console: `rclaw-console.service`

After changing code:

```bash
cd ~/personal-cloud-linux/console
npm run build
sudo systemctl restart rclaw-console
```

## Environment variables

The console uses only `console/.env`:

`PORT`, `BIND_HOST`, `JWT_SECRET`, `SESSION_HOURS`, `TLS_CERT`, `TLS_KEY`, `BALANCE_URL`, `RECHARGE_URL`, `PUBLIC_BASE_URL`, `STORE_DIR`.

Leave `JWT_SECRET` blank and it is generated and written on first start. The API key still lives in the instance root `.env` (`DASHSCOPE_API_KEY`); the console does not keep a copy.
