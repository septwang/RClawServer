/* RClaw 个人版中台 i18n：中文原文为键，英文查表。 */
(function () {
  const STORAGE_KEY = 'rclaw_console_lang';
  const EN = {
  "RClaw 个人版中台": "RClaw Personal Console",
  "修改姓名": "Change name",
  "修改密码": "Change password",
  "退出": "Sign out",
  "账号管理": "Account management",
  "管理本实例的 App 账号：可停用、恢复或永久删除。主账号不能停用或删除；删除账号时名下 Agent 会一并归档。": "Manage this instance's App accounts: disable, restore or delete. The main account cannot be disabled or deleted; deleting an account also archives its Agents.",
  "+ 生成邀请码": "+ Generate invite",
  "账号": "Account",
  "状态": "Status",
  "最近登录": "Last login",
  "操作": "Actions",
  "加载中…": "Loading…",
  "百炼 API Key": "Bailian API key",
  "RClaw 调用阿里云百炼（embedding / vision）用的 Key。 它保存在实例的": "Alibaba Cloud Bailian (embedding / vision) API key used by RClaw. It is stored in the instance's",
  "里，本中台不另存副本 —— 下面显示的就是读该文件得到的当前值。": " path; the console keeps no copy — the value below is read from that file.",
  "更换后需要重启 RClaw 实例才会生效。": "Restart the RClaw instance after changing it.",
  "当前 Key": "Current key",
  "填入新的 API Key（sk- 开头）": "Enter a new API key (starts with sk-)",
  "保存并写入 .env": "Save to .env",
  "阿里云账户": "Alibaba Cloud account",
  "点击下方按钮会打开阿里云官网对应页面，请在其中": "The buttons below open the corresponding Alibaba Cloud pages. Sign in there",
  "自行登录": "yourself",
  "后查看余额 / 充值。 本中台不接触、也不存储你的阿里云账号凭据。": " to check balance / top up. This console never sees or stores your Alibaba Cloud credentials.",
  "查看余额": "View balance",
  "去充值": "Top up",
  "注册邀请码": "Registration invites",
  "App 新账号必须凭邀请码注册。一次性使用，24 小时后过期。": "New App accounts require an invite. Single-use; expires after 24 hours.",
  "备注": "Note",
  "创建时间": "Created",
  "过期时间": "Expires",
  "操作记录": "Audit log",
  "登录、换 Key 等操作留痕。": "Sign-ins, API key changes and other actions are recorded.",
  "时间": "Time",
  "操作者": "Operator",
  "动作": "Action",
  "生成注册邀请码": "Generate registration invite",
  "一次性使用，24 小时内有效。用户在 App 注册页填写此邀请码来创建账号。": "Single-use, valid for 24 hours. The user enters this code on the App sign-up page.",
  "备注（可选）": "Note (optional)",
  "取消": "Cancel",
  "生成邀请码": "Generate invite",
  "账号已创建": "Account created",
  "邀请码只显示这一次，请立即复制并发给对方。": "This invite is shown only once. Copy and send it to the other person now.",
  "说明": "Details",
  "邀请码": "Invite code",
  "关闭": "Close",
  "复制邀请码": "Copy code",
  "登录 · RClaw 个人版中台": "Sign in · RClaw Personal Console",
  "RClaw 数据中台": "RClaw Personal Console",
  "主账号登录 · 实例管理 · 邀请码": "Main account sign-in · Instance · Invites",
  "邮箱": "Email",
  "密码": "Password",
  "登 录": "Sign in",
  "只有拥有主 Agent 的主账号可以登录中台。": "Only the main account that owns the main Agent can sign in to the console.",
  "登录中…": "Signing in…",
  "未配置": "Not configured",
  "请填写新的 API Key": "Enter a new API key",
  "百炼 API Key 应以 sk- 开头": "Bailian API keys start with sk-",
  "写入中…": "Saving…",
  "还没有账号，点右上角「生成邀请码」开始": "No accounts yet. Use “+ Generate invite” to add one.",
  "启用": "Enable",
  "已启用": "Active",
  "已停用": "Disabled",
  "从未登录": "Never",
  "停用": "Disable",
  "删除": "Delete",
  "已停用（该账号当前会话也会立即失效）": "Disabled (existing sessions are revoked immediately)",
  "已删除账号": "Account deleted",
  "已删除账号，已归档 {n} 个 Agent": "Account deleted; {n} Agent(s) archived",
  "请填写账号姓名": "Enter an account name",
  "姓名不能超过 50 个字符": "Name must be at most 50 characters",
  "账号姓名已修改": "Account name updated",
  "确定撤销这个邀请码？撤销后该码立即不能用于注册。": "Revoke this invite? It will stop working immediately.",
  "邀请码已撤销": "Invite revoked",
  "注册邀请码已生成": "Registration invite generated",
  "一次性使用，过期时间：{time}": "Single-use. Expires: {time}",
  "还没有邀请码，点「生成邀请码」开始": "No invites yet. Click “Generate invite” to start.",
  "待使用": "Pending",
  "已使用": "Used",
  "已撤销": "Revoked",
  "已过期": "Expired",
  "撤销": "Revoke",
  "暂无记录": "No records yet",
  "为 {email} 输入新的姓名": "Enter a new name for {email}",
  "确定删除账号 {email}？名下 Agent 将一并归档，账号不可恢复。": "Delete account {email}? Its Agents will be archived and the account cannot be recovered.",
  "已复制到剪贴板": "Copied to clipboard",
  "请求失败（HTTP {status}）": "Request failed (HTTP {status})",
  "读取账号信息失败": "Could not load account information",
  "请输入你的姓名": "Enter your name",
  "请填写姓名": "Enter your name",
  "姓名已保存": "Name saved",
  "保存失败": "Save failed",
  "请先修改初始密码": "Change your initial password first",
  "你的账号当前使用的是": "Your account is currently using a",
  "系统自动生成的随机密码": "randomly generated password",
  "，为了账号安全，必须先改成自己的密码才能继续使用。": ". For account security, change it to your own password before continuing.",
  "请输入当前密码与新密码。": "Enter your current password and a new password.",
  "当前密码": "Current password",
  "新密码（至少 8 位）": "New password (at least 8 characters)",
  "确认新密码": "Confirm new password",
  "退出登录": "Sign out",
  "确认修改": "Change password",
  "请填写当前密码与新密码": "Enter the current password and a new password",
  "新密码至少 8 位": "New password must be at least 8 characters",
  "两次输入的新密码不一致": "The new passwords do not match",
  "新密码不能与当前密码相同": "New password must differ from the current password",
  "提交中…": "Submitting…",
  "密码已修改，请重新登录": "Password changed. Please sign in again.",
  "RClaw 实例状态": "RClaw instance status",
  "更换 API Key 后需要重启实例才会生效。三个操作分别调用项目根目录的": "The API key change takes effect after a restart. These controls call the repository root ",
  "启动": "Start",
  "停止": "Stop",
  "重启": "Restart",
  "主程序": "Main service",
  "模型服务": "Model services",
  "端口": "Ports",
  "运行中": "Running",
  "未运行": "Not running",
  "隧道 3000": "Tunnel 3000",
  "收起": "Collapse",
  "重启日志": "Restart log",
  "（暂无重启日志）": "(No restart logs yet)",
  "执行中…": "Running…",
  "确定执行该操作？": "Run this action?",
  "确定启动 RClaw 实例？\n\n会执行 start.sh，就绪前接口不可用（最多等待约 1 分钟）。": "Start the RClaw instance?\n\nThis runs start.sh; the API is unavailable until ready (up to about 1 minute).",
  "确定停止 RClaw 实例？\n\n会执行 stop.sh。停止后 Agent 与对外接口都不可用，直到再次启动。": "Stop the RClaw instance?\n\nThis runs stop.sh. Agents and the API stay unavailable until started again.",
  "确定重启 RClaw 实例？\n\n会先执行 stop.sh 再执行 start.sh，期间实例接口不可用（约 1 分钟）。": "Restart the RClaw instance?\n\nThis runs stop.sh then start.sh; the API is unavailable for about 1 minute.",
  "项目根目录缺少 stop.sh 或 start.sh": "The repository root is missing stop.sh or start.sh",
  "缺少 dist/index.js（RClaw 主程序未编译，先跑 npm run build）": "Missing dist/index.js (build the main service first: npm run build)",
  "重启可能起不来：": "Restart may fail:",
  "未登录": "Not signed in",
  "登录已过期，请重新登录": "Session expired. Please sign in again.",
  "没有权限执行该操作": "You do not have permission to do that",
  "账号不存在，请重新登录": "Account no longer exists. Please sign in again.",
  "该账号已被停用": "This account has been disabled",
  "只有拥有主 Agent 的主账号可以登录中台": "Only the main account that owns the main Agent can sign in to the console",
  "邮箱或密码错误": "Incorrect email or password",
  "该账号已被停用，请联系管理员": "This account has been disabled. Contact the administrator.",
  "当前密码不正确": "Current password is incorrect",
  "请填写邮箱和密码": "Enter email and password",
  "账号不存在": "Account not found",
  "请填写当前密码和新密码": "Enter the current password and a new password",
  "请填写 API Key": "Enter an API key",
  "API Key 不能包含空格或换行": "The API key cannot contain spaces or line breaks",
  "API Key 已写入 .env。需要重启 RClaw 实例（含 ModelIPCService）才会生效。": "API key written to .env. Restart the RClaw instance (including ModelIPCService) to apply it.",
  "API Key 已写入 .env。": "API key written to .env.",
  "无法确认 Agent 的项目关系，请稍后重试": "Could not verify the Agents’ project links. Try again later.",
  "主 Agent 不能归档，主账号也不能删除": "The main Agent cannot be archived, and the main account cannot be deleted",
  "该账号名下的 Agent 仍与项目有关（owner/manager/editor），不能删除账号；请先退出或转交项目": "An Agent under this account is still linked to a project as owner/manager/editor. Leave or transfer the project first.",
  "无法归档 Agent：实例 .env 缺少 JWT_SECRET": "Cannot archive Agent: JWT_SECRET is missing from the instance .env",
  "启动已开始：正在执行 start.sh，RClaw 就绪前接口不可用。": "Starting: running start.sh. The API is unavailable until RClaw is ready.",
  "停止已开始：正在执行 stop.sh。": "Stopping: running stop.sh.",
  "重启已开始：先执行 stop.sh 再执行 start.sh，期间 RClaw 接口短暂不可用。": "Restarting: stop.sh then start.sh. The API is briefly unavailable.",
  "阿里云未开放余额查询与充值的第三方接口，需在阿里云页面登录后自行操作。": "Alibaba Cloud does not provide a third-party API for balance/top-up; sign in on its website to do it yourself.",
  "非法的日志路径": "Invalid log path",
  "status 只能是 active 或 disabled": "status must be active or disabled",
  "主账号不能被停用或修改": "The main account cannot be disabled or changed",
  "主账号不能被删除": "The main account cannot be deleted",
  "没有需要更新的字段": "There are no fields to update",
  "邀请码不存在或已不再有效": "The invite does not exist or is no longer valid",
  "上一次操作还在进行中，请稍候": "The previous operation is still running; please wait",
  "确定": "OK",
  "请确认": "Please confirm"
};

  function getLang() {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'en' || saved === 'zh') return saved;
    return (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
  }
  const lang = getLang();

  function tr(text, vars) {
    let out = lang === 'en' ? (EN[text] || text) : text;
    if (vars) for (const k of Object.keys(vars)) out = out.split('{' + k + '}').join(String(vars[k]));
    return out;
  }
  function tf(text, vars) { return tr(text, vars); }

  function normalize(s) { return String(s || '').trim().replace(/\s+/g, ' '); }

  function applyI18n(root) {
    root = root || document;
    if (root === document) {
      document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN';
      document.title = tr(document.title);
    }
    if (lang !== 'en') return;
    if (root.querySelectorAll) {
      root.querySelectorAll('[placeholder]').forEach((el) => {
        const key = normalize(el.getAttribute('placeholder'));
        if (EN[key]) el.setAttribute('placeholder', EN[key]);
      });
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        const p = n.parentElement;
        if (p && /^(SCRIPT|STYLE|CODE|PRE|TEXTAREA)$/.test(p.tagName)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    let node;
    while ((node = walker.nextNode())) {
      const key = normalize(node.nodeValue);
      if (!key || !EN[key]) continue;
      const lead = node.nodeValue.match(/^\s*/)?.[0] || '';
      const tail = node.nodeValue.match(/\s*$/)?.[0] || '';
      node.nodeValue = lead + EN[key] + tail;
    }
  }

  function switchLang() {
    localStorage.setItem(STORAGE_KEY, lang === 'en' ? 'zh' : 'en');
    location.reload();
  }

  function refreshLangSwitch() {
    document.querySelectorAll('#langSwitch').forEach((el) => {
      el.textContent = lang === 'en' ? '中文' : 'English';
      el.setAttribute('aria-label', lang === 'en' ? '切换到中文' : 'Switch to English');
    });
  }

  window.tr = tr; window.tf = tf; window.applyI18n = applyI18n; window.switchLang = switchLang;
  window.RCLAW_LANG = lang;
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { applyI18n(document); refreshLangSwitch(); });
  else { applyI18n(document); refreshLangSwitch(); }
})();
