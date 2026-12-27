# RClaw 个人云端版 · 完整编译与部署指南

[← README](../README.zh-CN.md) · [English](DEPLOYMENT.md)

- 当前版本：v2.1.0
- 适用：RClaw 个人版云端模型（`RClaw-saas-linux` / `RClaw-saas-mac`）
- 不覆盖本地模型版（Local Model Edition）——云端版 embedding / vision 走阿里云百炼，不需要本地模型和 GPU。

> 下文命令以 Linux（systemd）为例。macOS 的构建步骤相同，但没有 systemd：用 `./start.sh` 启动主程序，`cd console && npm start` 启动中台。

## 0. 环境要求

> **推荐直接运行 `./installer.sh`**：它会自动完成下面 1–6 的编译、运行时安装、API Key 询问、域名询问、服务启动和初始化邀请码打印。下面的分步步骤供定制或排查时使用。

- Node.js >= 20、npm、Git —— installer 检测缺失时自动下载 Node.js 22 LTS
- Python 3（含 venv / pip）—— installer 检测缺失时 Linux 用 apt 安装、macOS 用官方 Python pkg
- Docker（Linux）或 Apple Container（macOS；`installer.sh` 会处理）
- 一个阿里云百炼 API Key：<https://bailian.console.aliyun.com/> → API-KEY 管理
- 需要 HTTPS 时：两个域名解析到服务器，并开放 80 / 443

## 1. 先编译

### 1.1 Node / TypeScript（4 处）

在仓库根目录执行：

```bash
npm install
npm run build

(cd console && npm install && npm run build)
(cd container/agent-runner && npm install && npm run build)
(cd browser-mcp-server/playwright-mcp-main && npm install && npm run build)
```

产物：

- `dist/index.js`：RClaw 主程序
- `console/dist/server.js`：个人中台
- `container/agent-runner/dist/`：Agent 容器内运行时
- `browser-mcp-server/playwright-mcp-main/`：浏览器 MCP

### 1.2 Python 服务（2 处）

`ModelIPCService`（embedding / vision）：

```bash
cd ModelIPCService
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
bash model-build.sh
deactivate
cd ..
```

`BrowserIpcMcpService`（浏览器 MCP 桥接）：

```bash
cd BrowserIpcMcpService
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
bash browser-build.sh
deactivate
cd ..
```

产物：

- `dist/model-ipc-service/model-ipc-service`
- `dist/browser-mcp-service/browser-mcp-service`

没有 venv 时（Ubuntu / Debian）：`sudo apt install python3-venv`。

### 1.3 生成向量模板库

**先配置根目录 `.env` 的 `DASHSCOPE_API_KEY`**（可以直接填，见下一节），再执行：

```bash
ModelIPCService/.venv/bin/python lancedb_template/initLanceDB.py
```

生成目录：`lancedb_template/memory.lance/`。**不能省略**，否则新 Agent 的向量库模板缺失。

### 1.4 构建 Agent 容器镜像

需要 Docker：

```bash
cd container
./rebuild-agent.sh --clean --no-cache
docker save -o rclaw-agent.tar rclaw-agent:latest
cd ..
```

执行后本地运行时里就有 `rclaw-agent:latest` 镜像。**镜像没有随仓库预置**；一键 installer 会自动执行这些构建。

## 2. 配置

### 2.1 根部 `.env`（RClaw 实例）

```bash
cp .env.example .env
```

- 填 `DASHSCOPE_API_KEY=sk-...`，用于阿里云百炼 embedding / vision
- 可选模型参数都在 `.env.example` 里有中文说明
- 可以稍后在「中台 → 百炼 API Key」改，改完需重启主程序；但生成 `lancedb_template` 之前必须先填一次

### 2.2 `console/.env`（中台）

```bash
cp console/.env.example console/.env
```

个人版**没有** `SUPERADMIN_EMAIL` / `SUPERADMIN_PASSWORD` / `COMPANY_NAME` 这些配置。`JWT_SECRET` 留空即可，首次启动自动生成并写回 `console/.env`，权限 600。

两个 `.env` 不是同一个文件：根 `.env` 是 RClaw 实例配置；`console/.env` 是中台自己的端口、会话密钥、TLS 等。

## 3. 运行时安装（一键 installer 自动处理）

一键 `./installer.sh` 会调用 `./installer-runtime.sh` 来安装/检查 Docker（Linux）或 Apple Container（macOS）、配置 docker 用户组，并加载离线运行时资源。也可以单独运行：

```bash
./installer-runtime.sh --lang cn
```

按 1.4 构建完 Agent 镜像后，运行时里已经有该镜像，不需要再手动 `docker save` / `docker load`。

## 4. 启动

### Linux（systemd）

```bash
sudo ./setup-service.sh --start-main
```

默认行为：

- 中台 `rclaw-console.service`：立即启动，并设置开机自启
- 主程序 `rclaw.service`：设置开机自启；`--start-main` 会同时启动它

其他用法：

```bash
sudo ./setup-service.sh               # 只立即启动中台；主程序只设为开机自启
sudo systemctl start rclaw          # 再手动启动主程序
sudo ./setup-service.sh --no-console  # 只配主程序
sudo ./setup-service.sh --no-start    # 只写 unit；不立即启动
sudo ./setup-service.sh --uninstall   # 停用并删除 unit
```

### macOS

没有 systemd。在仓库根目录：

```bash
./start.sh
# 另一个终端：
cd console && npm start
```

## 5. 第一次注册：初始化邀请码（最重要）

**个人版 App 没有邀请码就不能注册。** 全新实例的第一个账号必须用初始化邀请码：

```bash
cat store/initial-admin-invite.txt
```

- 默认路径：`<项目根>/store/initial-admin-invite.txt`
- 如果设置了 `STORE_DIR`，到该目录找同名文件
- 文件权限 0600；不使用 sudo 的话要确认当前用户有权限读取
- 主程序第一次启动且 `local-users.db` 用户数为 0 时才会生成
- 一次性使用，**72 小时有效**，不写日志

然后：

1. 打开 RClaw Connector 注册页
2. 填邮箱、密码、姓名、**邀请码**（贴上面文件内容）
3. 提交注册
4. 首个账号自动成为实例主账号（`is_instance_admin = 1`）
5. 初始化码被消费，`initial-admin-invite.txt` 自动删除
6. 打开 `http://<服务器>:8443/`（或 HTTPS 地址），用同一邮箱 / 密码登录中台

**常见澄清**

- 中台没有默认管理员密码；中台没有独立注册/创建入口；只有这个主账号能登录中台。
- 用户已经有（旧实例升级）：不再生成初始化邀请码，继续使用已有主账号（拥有主 Agent 的账号）。
- 文件不存在：确认主程序已启动过、数据库为空、尚未有 `is_instance_admin` 账号。
- 初始化码过期且仍无用户：删除 `store/initial-admin-invite.txt` 后重启主程序即可重新生成。
- 不要把初始化码发到群里或提交到 Git。

## 6. 登录中台并继续发邀请码

- 地址：`http://<服务器>:8443/`（`/` 会去登录页；登录后自动进入 `/console.html`）
- 账号：上一步注册的 **主账号**
- 其他 App 账号不能登录中台（后端会检查 `is_instance_admin`）

中台能做：

- 账号管理：列表、停用/恢复、改姓名、永久删除
- 邀请码：生成（**24 小时、一次性、只显示一次**）、列表、撤销
- 查看/更换 `DASHSCOPE_API_KEY`，实例状态 / 启停 / 重启
- 查看操作审计日志

邀请流程：主账号在中台点「生成邀请码」→ 把码发给对方 → 对方在 App 注册页填写。

账号删除提醒：

- 主账号不可停用、不可删除
- 非主账号有已注册 Agent 时：`viewer` 不阻止，系统会调用现有 `POST /api/agents/delete` 逻辑批量归档；`owner / manager / editor` 会阻止并返回 `ACCOUNT_HAS_PROJECT_AGENTS`
- 归档到 `<项目根>/deletedAgentInfor/{jid}`；全部归档成功后才删账号
- **停用账号不会停掉其 Agent 的容器和定时任务**

## 7. HTTPS（可选）

```bash
sudo ./setup-proxy.sh \
  --main api.example.com \
  --console console.example.com \
  --email you@example.com
```

前置条件：两个域名都已解析到服务器，防火墙 / 安全组开放 80、443；默认端口 3000 / 8443，改过端口用 `--main-port` / `--console-port`。

脚本会安装 nginx / certbot、申请 Let's Encrypt 证书、配置 80→443 并反代到本机 3000 / 8443。

也可以在 `console/.env` 配 `TLS_CERT` / `TLS_KEY`；或直接放在 Caddy / nginx 后面。建议公网只开 80 / 443。

## 8. 常用运维命令

```bash
sudo systemctl status rclaw
sudo systemctl status rclaw-console
sudo systemctl restart rclaw
sudo systemctl restart rclaw-console
journalctl -u rclaw -f
journalctl -u rclaw-console -f
```

改代码后：

```bash
git pull --ff-only
# 按修改范围重新执行对应构建：npm install / npm run build / Python 构建……
sudo systemctl restart rclaw       # 改了主程序
sudo systemctl restart rclaw-console  # 改了 console
```

## 9. 数据、备份与升级

- 运行数据：`store/`（含 `local-users.db`、消息库）、`groups/`、`data/`、`logs/`
- 配置：根 `.env`、`console/.env`
- 中台审计：`console/store/console.db`，个人版只含 `audit_logs`
- Agent 归档：`deletedAgentInfor/`
- `store/initial-admin-invite.txt` 只在首次初始化阶段存在；注册后自动删除

不要把 `.env`、`console/.env`、`store/`、`data/`、`groups/`、`keys/`、`node_modules/`、`dist/` 提交到 Git。升级前请备份这些数据；升级后不要删除已有 `local-users.db`，否则会重新进入空实例初始化流程。

## 10. 故障排查

| 现象 | 处理 |
| --- | --- |
| 注册报 `AUTH_INVITE_REQUIRED` 或按钮点不了 | 注册页必须填邀请码；空实例去读 `store/initial-admin-invite.txt` |
| 找不到初始化邀请码文件 | 确认主程序启动过；数据库必须为空且还没有 `is_instance_admin` 账号；自定义 `STORE_DIR` 时去那里找 |
| 邀请码过期 | 普通邀请码由中台重新生成；空实例初始化码可删文件后重启主程序重新生成 |
| 中台登录 403「只有拥有主 Agent 的主账号可以登录中台」 | 请用首次注册的主账号（`is_instance_admin=1`）；其他 App 账号不能进中台 |
| 中台看不到账号 | 确认已 `npm run build` 并重启 `rclaw-console`；打开浏览器强制刷新；用主账号登录 |
| 删除账号提示 `ACCOUNT_HAS_PROJECT_AGENTS` | 名下 Agent 是某个项目的 owner/manager/editor；先退出/转交该项目 |
| 修改 API Key 后未生效 | 需要重启主程序 `sudo systemctl restart rclaw` |
| 启动失败：`找不到 dist/index.js` | 先在根目录执行 `npm run build` |
| 登录后报密码已修改 / 旧 token 失效 | 改密后所有旧 access/refresh token 失效是预期行为，重新登录即可 |

更多接口和权限说明见 [个人中台文档](../console/README.zh-CN.md)。
