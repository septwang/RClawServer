# RClaw 个人版中台（console）

[English](README.md) · [返回 README](../README.zh-CN.md)

RClaw 个人版的 Web 中台，独立进程，默认端口 8443。

登录方式：**只能使用拥有主 Agent 的主账号登录**（账号在 `<实例>/store/local-users.db`）。
中台不再有独立账号体系，也没有 super_admin / company_admin / employee 角色。

> 第一次注册的初始化邀请码来自 `<项目根>/store/initial-admin-invite.txt`（主程序首次启动时生成，72 小时一次性）；详情见 [README](../README.zh-CN.md)。

## 能做什么

- 查看/修改主账号姓名、修改密码
- 管理 App 账号：列表、停用/恢复、修改姓名、永久删除
  - 主账号不能停用、不能删除
  - 名下 Agent 无 owner/manager/editor 项目关系时，会随账号删除一并归档；项目关系存在时需先退出或转交
- 生成/查看/撤销 App 注册邀请码（一次性、24 小时有效）
- 查看/更换实例的百炼 API Key
- 启动/停止/重启实例，查看实例状态与操作日志
- 查看中台操作审计日志

## 账号与数据库

- 账号：`store/local-users.db`（App 与中台共用）
- 中台审计：`console/store/console.db`，个人版只存 `audit_logs`
- 中台不会保存 App 账号的密码副本；注册只能凭邀请码

## 接口

```
/api/auth      登录 / 登出 / me / 姓名 / 改密码
/api/console   汇总、API Key、账号管理、邀请码、审计日志（需主账号登录）
/api/instance  实例状态与启停（需主账号登录）
```

## 运行

```bash
cd console
cp .env.example .env
npm install
npm run build
npm start
```

生产部署默认服务名：

- 主程序：`rclaw.service`
- 中台：`rclaw-console.service`

改代码后：

```bash
cd ~/personal-cloud-linux/console
npm run build
sudo systemctl restart rclaw-console
```

## 环境变量

中台自身只使用 `console/.env`：

`PORT`、`BIND_HOST`、`JWT_SECRET`、`SESSION_HOURS`、
`TLS_CERT`、`TLS_KEY`、`BALANCE_URL`、`RECHARGE_URL`、
`PUBLIC_BASE_URL`、`STORE_DIR`。

`JWT_SECRET` 留空会在首次启动自动生成并写回。实例的 API Key 读写的仍是实例根目录 `.env`（`DASHSCOPE_API_KEY`），中台数据库不保存它的副本。
