# RClawServer

RClaw Server — SaaS edition backend source code.

- 当前版本：v2.1.0
- `main`：Linux
- `macOS`：macOS

> 本说明书对应 Linux 主分支；`setup-service.sh` / `setup-proxy.sh` 是 Linux（systemd / nginx）脚本。
> macOS 分支的代码结构相同，但服务管理方式不同。

## 环境要求

- Linux（Ubuntu / Debian 已安装 `apt`）
- Node.js >= 20、npm、Git
- Python 3（带 venv / pip）
- Docker（`installer.sh` 可以安装，或使用系统已有的 Docker）
- 能访问阿里云百炼 API
- 需要 HTTPS 时：两个域名都已解析到服务器，并开放 80 / 443

## 一、先编译

### 1. Node / TypeScript（4 处）

在项目根目录执行：

```bash
npm install
npm run build

(cd console && npm install && npm run build)
(cd container/agent-runner && npm install && npm run build)
(cd browser-mcp-server/playwright-mcp-main && npm install && npm run build)
```

产物：

- `dist/index.js`：RClaw 主程序
- `console/dist/server.js`：数据中台
- `container/agent-runner/dist/`：Agent 容器内运行时
- `browser-mcp-server/playwright-mcp-main/`：浏览器 MCP

### 2. Python 服务（2 处，必须编译）

`ModelIPCService`（模型服务，embedding / vision）：

```bash
cd ModelIPCService
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
bash model-build.sh
deactivate
cd ..
```

`BrowserIpcMcpService`（浏览器 MCP 桥接服务）：

```bash
cd BrowserIpcMcpService
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
bash browser-build.sh
deactivate
cd ..
```

两个构建脚本会调用 PyInstaller。确认产物存在：

- `dist/model-ipc-service/model-ipc-service`
- `dist/browser-mcp-service/browser-mcp-service`

如果系统没有 venv：

```bash
sudo apt install python3-venv
```

### 3. 生成向量模板库

必须先在项目根目录 `.env` 里准备 `DASHSCOPE_API_KEY`（可直接填，或启动中台后在页面填写）。

```bash
ModelIPCService/.venv/bin/python lancedb_template/initLanceDB.py
```

生成目录：`lancedb_template/memory.lance/`。**不能省略**，否则新 Agent 的向量库模板会缺失。

### 4. 构建 Agent 容器镜像

需要 Docker：

```bash
cd container
./rebuild-agent.sh --clean --no-cache
docker save -o rclaw-agent.tar rclaw-agent:latest
cd ..
```

产物：`container/rclaw-agent.tar`。`installer.sh` 会自动加载它。

## 二、配置与安装

### 1. 准备配置文件

根目录（RClaw 实例配置）：

```bash
cp .env.example .env
```

`DASHSCOPE_API_KEY` 可以先留空，稍后在「中台 → 百炼 API Key」里填写；也可以在这里先填好。

中台配置：


```bash
cd console
cp .env.example .env
# 编辑 console/.env，至少修改：
#   SUPERADMIN_EMAIL
#   SUPERADMIN_PASSWORD   （至少 8 位）
#   COMPANY_NAME
# JWT_SECRET 留空即可，首次启动会自动生成
cd ..
```

中台自己的配置是 `console/.env`。它管理的 RClaw 实例配置是项目根目录的 `.env`。两者不是同一个文件。

### 2. 安装容器运行时并加载镜像

```bash
./installer.sh
```

它会：

- 安装 Docker（如果没有）
- 配置 `docker` 用户组
- 加载 `container/rclaw-agent.tar` 镜像
- 写入 `.rclaw-installed.json`

执行后如提示需要重新登录，退出并重新登录终端后再继续。

### 3. 配置开机自启（Linux / systemd）

```bash
sudo ./setup-service.sh
```

默认行为：

- **中台 `rclaw-console.service`：立即启动，并设置开机自启**
- **主程序 `rclaw.service`：只设置开机自启，暂不启动**

想连主程序一起启动，可以先配好根目录 `.env`，再：

```bash
sudo ./setup-service.sh --start-main
```

其他用法：

```bash
sudo ./setup-service.sh --no-console    # 只配主程序
sudo ./setup-service.sh --no-start      # 只写 unit，不启动
sudo ./setup-service.sh --uninstall     # 停用并删除 unit
```

### 4. 登录中台并填写阿里云 API Key

浏览器打开：

```text
http://<服务器地址>:8443
```

- 本机调试：`http://127.0.0.1:8443`
- 远程访问需要临时开放安全组 / 防火墙的 8443 端口
- 使用 `console/.env` 里的超管邮箱和密码登录
- 进入「百炼 API Key」区域，填入阿里云百炼 API Key（`sk-` 开头）
- 保存后，API Key 会写入项目根目录 `.env` 的 `DASHSCOPE_API_KEY`

到阿里云百炼控制台获取 Key：<https://bailian.console.aliyun.com/>

填写后即可启动主程序。任选一种：

```bash
# 中台「实例状态」里点「重启实例」
# 或手动：
sudo systemctl start rclaw
# 没有 systemd 时：
./start.sh
```

`start.sh` 会用这个 Key 调一次百炼接口验证；完全离线时才能显式跳过：

```bash
START_SKIP_KEY_CHECK=1 ./start.sh
```

### 5. 不用 systemd 时

```bash
./start.sh    # 启动 RClaw 主程序
./stop.sh     # 停止
```

## 三、HTTPS（可选）

如果要用 HTTPS，执行另一个脚本：

```bash
sudo ./setup-proxy.sh \
  --main api.example.com \
  --console console.example.com \
  --email you@example.com
```

也可以直接 `sudo ./setup-proxy.sh` 进入交互模式。

脚本会：

- 安装 / 检查 nginx 和 certbot
- 申请 Let's Encrypt 证书
- 配置 80 → 443 跳转
- 为两个域名反向代理到本机 3000（主程序）和 8443（中台）
- 安装自动续期

前置条件：

- 两个域名都已经解析到这台服务器
- 防火墙 / 安全组开放 80、443
- 默认端口为 3000 和 8443；如改过，用 `--main-port` / `--console-port` 指定

建议只对公网开放 80 / 443，不要直接开放 3000 / 8443。

另外，也可以在 `console/.env` 配 `TLS_CERT` / `TLS_KEY` 让中台自己起 HTTPS；或者放在 Caddy / nginx 后面。

## 四、常用运维命令

```bash
sudo systemctl status rclaw
sudo systemctl status rclaw-console
sudo systemctl restart rclaw
sudo systemctl restart rclaw-console
journalctl -u rclaw -f
journalctl -u rclaw-console -f
```

更新代码后，按修改范围重新执行「一、先编译」中对应步骤，再重启对应服务。

## 注意事项

- `.env`、`console/.env`、`data/`、`store/`、`groups/` 等运行时数据不要提交到 Git
- 默认端口：主程序 `3000`，中台 `8443`
- 所有模型调用（embedding / vision）都走阿里云百炼，依赖项目根目录 `.env` 的 `DASHSCOPE_API_KEY`
- 更多设计规范见 `DAOS_Specification_v1.0.md` 与 `DAOS规范_v1.0_Digital_Self_Operating_System_Specification.md`
