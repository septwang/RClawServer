# RClaw 数据中台（console）

超管 / 公司管理员 / 员工的 Web 控制台。**独立进程**，放在 RClaw 实例内部，因此可以读写实例的 `.env`。

```
RClaw-saas-mac/
├── .env                  ← RClaw 实例配置（DASHSCOPE_API_KEY 在这里）
│                             ↑ 本中台**读写**它，这就是"更换 API Key"的落地点
├── src/                  ← RClaw 主程序（本中台不改动）
├── ModelIPCService/      ← 模型服务（启动时读 .env）
└── console/              ← 本中台（独立进程 / 独立端口 / 独立 SQLite）
    ├── .env              ← 中台自己的配置（端口、密钥、超管账号、阿里云链接）
    ├── src/
    ├── public/           ← 前端页面（纯静态，无构建链）
    └── dist/server.js    ← 中台入口（**故意不叫 index.js**，避免与 RClaw 主程序撞车）
```

## 一个实例 = 一个公司

各公司跑在**自己的物理机**上，天然隔绝。所以本中台**没有多租户、没有跨公司隔离** ——
数据库里只有这一个公司的信息，外加这个公司里的人。

## 三种角色与权限

| 角色 | 谁创建 | 能做什么 | 不能做什么 |
|---|---|---|---|
| **超级管理员** `super_admin` | 部署时用环境变量指定 | 改公司名称/备注、**配置/更换 API Key**、分配或重置公司管理员、看审计日志 | **改自己的密码**（由环境变量管理） |
| **公司管理员** `company_admin` | 超管分配（一个公司只有一个） | **更换百炼 API Key**、创建/停用/删除员工、重置员工密码、拿阿里云链接、看审计日志、**改自己的密码** | 碰不到超管接口 |
| **员工** `employee` | 公司管理员创建 | **只看自己的账号信息**、**改自己的密码** | **不能换 API Key**、不能管员工、不能看阿里云链接、不能看审计日志 |

权限靠**挂载处的 `requireRole`** 强制（见 [`src/index.ts`](src/index.ts) 的四行挂载），
不是靠 handler 内部自觉判断 —— 漏判一个 handler 就是一个越权漏洞。
员工访问 `/api/company/*` 会在进 handler **之前**就拿到 403。

```
/api/auth      公开（登录/登出）+ /me（任意已登录角色）
/api/admin     super_admin
/api/company   company_admin
/api/employee  employee
```

另外 `requireRole` 每次都会**回库复核** `status` 与 `role`：
管理员停用一个员工后，该员工手上的旧 token 会**立即失效**，不用等过期。

## 密码策略

| 角色 | 能否改密码 | 说明 |
|---|---|---|
| 超级管理员 | **不能** | 密码由部署时的 `SUPERADMIN_PASSWORD` 环境变量决定。接口直接拒绝并说明原因，避免"改了下次重启又觉得没生效"的误解。要改就去改 `console/.env`。 |
| 公司管理员 | 可以 | 页面右上角「修改密码」，需先验证当前密码 |
| 员工 | 可以 | 同上 |

### 随机密码强制修改

用**系统自动生成的随机密码**建号或重置时，该账号会被标记 `must_change_password=1`：

- 登录后前端立刻弹出**不可关闭**的弹窗，必须先改成自己的密码才能用
- 弹窗里唯一的"出路"是「退出登录」
- **服务端也拦一道**：`must_change_password=1` 时，除 `/api/auth/*` 外的所有业务接口返回
  `403 { code: 'MUST_CHANGE_PASSWORD' }`

> 为什么前端弹窗之外还要服务端拦：弹窗只是体验层，直接打接口就能绕过。
> 真正的安全边界必须在服务端 —— 这与本项目「权限挂在路由挂载处」是同一个原则。

**手工指定密码**建号（超管建管理员、管理员建员工时自己填密码）**不会**触发强制修改 ——
密码是人传过去的，对方已经知道了。

管理员在员工列表里能看到谁还挂着「待改密」标记。

## 快速开始

```bash
cd console
cp .env.example .env
# 只需填 SUPERADMIN_EMAIL / SUPERADMIN_PASSWORD（可选填 COMPANY_NAME）
npm install
npm run build
npm start
```

打开 `http://<主机>:8443` → 超管登录 → 改公司名 → 分配公司管理员 → 把账号交给客户。

### 密钥不用你操心

只需要一个 `JWT_SECRET`（登录态签名），**留空即可** —— 首次启动自动生成
32 字节随机值并写回 `console/.env`（权限 600），第二次启动复用。
（与 RClaw 主项目 `src/channels/internalUtils/jwtSecret.ts` 做法一致。）

想用密钥管理服务（KMS / Docker secret / systemd EnvironmentFile）就显式填上 —— **显式配置优先**。

> 本服务**没有**"凭据加密密钥"。因为数据库里**不保存任何凭据** ——
> 百炼 API Key 的真身就是实例的 `.env`，数据库不留副本。
> 少一个密钥，就少一种"密钥丢失导致数据不可解密"的故障模式。

## 两个 .env 的区别（最容易搞混的地方）

| 文件 | 属于谁 | 里面是什么 | 谁读写 |
|---|---|---|---|
| `console/.env` | 中台自己 | `PORT` / `JWT_SECRET` / `SUPERADMIN_*` / `TLS_*` / `BALANCE_URL` / `RECHARGE_URL` / `COMPANY_NAME` | 你手工维护（`JWT_SECRET` 留空自动生成） |
| `RClaw-saas-mac/.env` | RClaw 实例 | `DASHSCOPE_API_KEY` / `RCLAW_VISION_MODEL` / `JWT_SECRET` … | 你 + **公司管理员在页面上换 Key** |

中台只被允许改后者白名单内的键（见 `src/config.ts` 的 `instanceEnvWritableKeys`），
写之前自动备份成 `.env.bak-<时间戳>`，并采用「原子写 + 保留文件权限」。

## 余额 / 充值：只给链接，不碰账号凭据

**不做接口查询，也不存阿里云凭据。** 原因：

- 想用 API 查余额，必须用**账号级 RAM AccessKey**（`LTAI…`）去签 BSS OpenAPI，
  等于把客户整个阿里云账号的凭据托管在本服务里，而收益只是"省一次点击"；
- 充值压根没有 API。BSS OpenAPI 的「账户域」全是只读接口：
  `QueryAccountBalance` / `QueryAccountTransactions` / `QueryCashCoupons` /
  `QueryPrepaidCards` / `QueryRedeem`，不存在任何 `Recharge` 接口。

所以两个动作都收敛为「跳转 + 用户自己登录」：

```
点「查看余额」 → 打开 BALANCE_URL  → 用户自己登录阿里云查看
点「去充值」   → 打开 RECHARGE_URL → 用户自己登录阿里云支付
```

**链接可更换**：改 `console/.env` 的 `BALANCE_URL` / `RECHARGE_URL`，重启生效。

## 换 Key 之后为什么要重启

`ModelIPCService` 的 provider 是**启动时创建的单例**，
`DASHSCOPE_API_KEY` 在进程启动时读取一次（见 `utils/provider.py`）。

所以更换 Key 后必须重启 RClaw 实例才会生效。
接口返回 `restartRequired: true`，页面会给黄色提示。

## HTTPS

三种方式任选其一：

1. **中台自己起 HTTPS** —— 在 `console/.env` 配 `TLS_CERT` / `TLS_KEY`
2. **前置反向代理**（推荐）—— 不配 `TLS_*`，由 Caddy/nginx 反代到 `127.0.0.1:8443`
3. **内网调试先跑 HTTP** —— 不配 `TLS_*` 时以 HTTP 启动并打印醒目警告

> Cookie 的 `secure` 标记跟随中台自身是否启用 TLS。
> 若 TLS 由反代终结、中台自己是 HTTP，Cookie 就不带 `secure`——这是有意为之。

## 数据库里存什么

- SQLite：`console/store/console.db`
- `company` —— 本实例所属公司（**单行**：名称、备注）
- `users` —— 三种角色的账号（密码是 **bcrypt 单向哈希**，不可逆）
- `audit_logs` —— 操作留痕（只记"改了什么字段、备份到哪"，**绝不记录凭据值**）

⚠️ **数据库里没有任何凭据。** 百炼 API Key 只在 `.env` 里。

## 实例状态与重启

超管台和公司台都有一张「RClaw 实例状态」卡片：显示主程序、两个模型服务、三个端口的存活情况，
最下面有 `start.sh` 各项前置条件的体检结果。旁边是「重启实例」按钮 —— 执行项目根目录的
`stop.sh`，再执行 `start.sh`。

- 权限：`super_admin` 和 `company_admin` 都能重启；**员工不能**
- 重启是「发射后不管」：真正的 stop/start 被甩到独立进程组里跑，
  中台立刻返回，前端轮询状态并可以展开看日志
- 日志落在 `logs/console-restart-<时间戳>.log`，页面可以直接拉取（读取路径有白名单校验，
  只允许 `logs/console-restart-*.log`，否则就是任意文件读取漏洞）

### ⚠️ 两个必须知道的坑

**1. 进程名不能撞车**

`stop.sh` / `start.sh` 都用 `pgrep -f "dist/index.js"` 找 RClaw 主程序。
中台如果也叫 `dist/index.js`，后果是：

- `stop.sh` 会把**中台自己**杀掉
- `start.sh` 会误以为 RClaw 已在运行而**直接跳过**

所以中台入口是 `dist/server.js`（见 `package.json` 的 `main` / `start`）。
**如果以后改回 `index.js`，重启功能会立刻坏掉。**

**2. `start.sh` 有两道遗留门槛**

```bash
if [[ ! -f ".rclaw-installed.json" ]]; then echo "RClaw 未安装"; exit 1; fi
if [[ ! -f ".model-downloaded.json" ]]; then echo "模型未下载";     exit 1; fi
```

这两个文件分别由 `installer.sh` 和 `DownloadModels/` 生成。云端版**不需要下载本地模型**，
所以第二道检查本身就是多余的；两个文件缺失时，点重启会看到：

```
[console] stop.sh  退出码: 0
[console] start.sh 退出码: 1
          [ERROR] RClaw 未安装
```

状态卡片会把这两项标红提示。**这两个检查已在 2026-09 从 `start.sh` 中移除** ——
云端版不需要下载本地模型，要求一个永远不会生成的标记文件只会让启动永远失败。

**3. `start.sh` 的等待循环现在有超时了**

原来是 `while ! curl ... ; do sleep 2; done`，**没有超时**：RClaw 一旦启动失败，
循环永远转下去，日志停在 `start|90` 再无下文，调用方也永远等不到退出码。
现在最多等 60 秒，并且会在检测到进程已退出时立即报错退出。

## 已知边界

1. 中台管的是**它所在的那个实例**的 `.env`。跨机器场景不适用（也不需要）。
2. 余额与充值都是跳转，**无法自动确认充值到账**。
3. **没有短信/邮件告警**。
4. 忘记密码时：员工找公司管理员重置，公司管理员找超管重置；超管密码由部署方保管。

## 后续规划（方向已定，尚未实现）

### 1. 控制台 API：先 HTTP，后续切 HTTPS

目前按 HTTP 运行。切 HTTPS 有两条路，**代码不用改**：

- `console/.env` 配 `TLS_CERT` / `TLS_KEY` → 服务自己起 HTTPS
- 前置 Caddy / nginx 终结 TLS，中台继续跑 HTTP（见上文「HTTPS」一节）

### 2. agent 专用数据 API（未来新增）：必须做 token 鉴权

将来给容器里的 agent 用的数据 API，**不能靠 IP 白名单**，只能靠 token。原因：

**容器不等于本机。** agent 跑在容器里，容器内的 `127.0.0.1` 指的是**容器自己**，
不是宿主机；容器要访问宿主服务必须走 bridge 网关 IP
（macOS Apple Container 形如 `192.168.64.1`）。
宿主机看到的来源地址因此是**网关地址，而不是回环地址** ——
`127.0.0.1` 白名单既拦不住，也放不对。

> 现状补充：目前 agent 与宿主之间**根本不走 HTTP**，走的是**文件邮箱**：
>
> ```
> 宿主 data/ipc/{groupFolder}/   ←挂载→   容器 /workspace/ipc/
> ```
>
> （见 [`container/agent-runner/builtin/utils/constants.ts:37`](../container/agent-runner/builtin/utils/constants.ts#L37)）
>
> 所以新增数据 API 是**新增一条通道**，不是替换现有通道。

鉴权设计要点：

| 要点 | 做法 |
|---|---|
| 凭证形态 | **每个 agent 一枚独立 token**，绝不全体共用 —— 否则一个容器被攻破就全盘沦陷 |
| 存储 | 只存 **哈希**（与 `password_hash` 同样处理），不落明文 |
| 授权 | 校验通过后**只放行该 agent 自己的数据范围** |
| 挂载方式 | 沿用现有模式：在 [`src/index.ts`](src/index.ts) 挂载处一刀切 `requireAgentToken`，不在 handler 里逐个判断 |
| 传输 | 数据 API 建议**比控制台更早切 HTTPS** —— HTTP 下 token 是明文传输的 |

> **为什么不复用控制台的 JWT**：JWT 是「人」的会话凭证（12 小时过期、浏览器 Cookie、
> 与登录态绑定）；agent 是长期运行的服务身份，生命周期和用途都不同，应该分开设计。

## 接口一览

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| POST | `/api/auth/login` | 公开 | 登录（三种角色共用） |
| POST | `/api/auth/logout` | 公开 | 登出 |
| GET | `/api/auth/me` | 任意登录 | 当前用户（含 `mustChangePassword`） |
| POST | `/api/auth/change-password` | 管理员 / 员工 | 改自己的密码（**超管会被拒**） |
| GET | `/api/admin/company` | 超管 | 公司信息 + 管理员 + 概览 |
| PUT | `/api/admin/company/api-key` | 超管 | **配置/更换 Key（写 `.env`）** |
| PATCH | `/api/admin/company` | 超管 | 改公司名称 / 备注 |
| POST | `/api/admin/company/admin` | 超管 | 分配或重置公司管理员 |
| DELETE | `/api/admin/company/admin` | 超管 | 删除公司管理员 |
| GET | `/api/admin/audit-logs` | 超管 | 审计日志 |
| GET | `/api/company/summary` | 公司管理员 | 公司名 + Key 掩码 |
| PUT | `/api/company/api-key` | 公司管理员 | **换 Key（写 `.env`）** |
| GET | `/api/company/links` | 公司管理员 | 阿里云看余额 / 充值链接 |
| GET | `/api/company/employees` | 公司管理员 | 员工列表 |
| POST | `/api/company/employees` | 公司管理员 | 新建员工 |
| PATCH | `/api/company/employees/:id` | 公司管理员 | 改名 / 停用启用 |
| POST | `/api/company/employees/:id/password` | 公司管理员 | 重置员工密码 |
| DELETE | `/api/company/employees/:id` | 公司管理员 | 删除员工 |
| GET | `/api/company/audit-logs` | 公司管理员 | 审计日志 |
| GET | `/api/employee/me` | 员工 | **仅自己的账号信息** |
| GET | `/api/instance/status` | 超管 / 公司管理员 | 实例状态（进程、端口、脚本门槛） |
| POST | `/api/instance/restart` | 超管 / 公司管理员 | 重启实例（stop.sh → start.sh） |
| GET | `/api/instance/restart-log` | 超管 / 公司管理员 | 重启日志（路径有白名单校验） |
| GET | `/health` | 公开 | 健康检查 |
