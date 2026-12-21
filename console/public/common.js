/* ============================================================
   common.js —— 前端公共工具（无框架）
   ============================================================ */

/** 统一的接口调用：自动带 Cookie，失败抛出带中文说明的 Error */
async function api(path, options = {}) {
  const res = await fetch(path, {
    method: options.method || 'GET',
    credentials: 'same-origin',           // 带上 httpOnly 登录 Cookie
    headers: options.body ? { 'Content-Type': 'application/json' } : {},
    body: options.body ? JSON.stringify(options.body) : undefined,
  });

  let data = null;
  try {
    data = await res.json();
  } catch {
    /* 非 JSON 响应 */
  }

  if (!res.ok) {
    const err = new Error((data && data.error) || `请求失败（HTTP ${res.status}）`);
    err.status = res.status;
    err.code = data && data.code;
    err.data = data;
    throw err;
  }
  return data;
}

/** 页面顶部提示条 */
let __msgTimer = null;
function showMsg(text, kind = 'ok') {
  const el = document.getElementById('msg');
  if (!el) return;
  el.textContent = text;
  el.className = `msg show ${kind}`;
  // 自动消失：错误留久一点（要看清），成功短一点
  clearTimeout(__msgTimer);
  __msgTimer = setTimeout(() => { el.className = 'msg'; }, kind === 'err' ? 8000 : 3500);
}

function hideMsg() {
  const el = document.getElementById('msg');
  if (el) el.className = 'msg';
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}

function fmtTime(ts) {
  if (!ts) return '—';
  const d = new Date(Number(ts));
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

async function logout() {
  try { await api('/api/auth/logout', { method: 'POST' }); } catch { /* 忽略 */ }
  location.href = '/login.html';
}

/**
 * 修改自己的姓名（任何已登录角色都可使用）。
 * 姓名只是显示名，登录凭据仍然是邮箱。
 */
async function changeOwnName() {
  let me = null;
  try {
    me = await api('/api/auth/me');
  } catch (err) {
    showMsg(err.message || '读取账号信息失败', 'err');
    return;
  }
  const cur = (me && me.user && me.user.name) || '';
  const input = window.prompt('请输入你的姓名', cur);
  if (input === null) return;                  // 取消
  const name = String(input).trim();
  if (!name) { showMsg('请填写姓名', 'err'); return; }
  if (name.length > 50) { showMsg('姓名不能超过 50 个字符', 'err'); return; }
  try {
    const res = await api('/api/auth/name', { method: 'POST', body: { name } });
    const el = document.getElementById('whoami');
    if (el && me.user) el.textContent = res.name + ' · ' + me.user.email;
    showMsg('姓名已保存', 'ok');
  } catch (err) {
    showMsg(err.message || '保存失败', 'err');
  }
}

/* ============================================================
   修改密码
   ============================================================
   两种用法：
     强制模式（force=true）—— 用系统生成的随机密码建号后，登录即弹，
                              弹窗无法关闭，改完才 resolve
     主动模式（force=false）—— 用户自己点"修改密码"按钮
   ============================================================ */

function openChangePassword(force = false) {
  return new Promise((resolve) => {
    const mask = document.createElement('div');
    mask.className = 'modal-mask show';
    if (force) mask.style.zIndex = '100';

    mask.innerHTML = `
      <div class="modal" style="max-width:460px">
        <h3>${force ? '请先修改初始密码' : '修改密码'}</h3>
        <p class="hint">
          ${force
            ? '你的账号当前使用的是<strong>系统自动生成的随机密码</strong>，为了账号安全，必须先改成自己的密码才能继续使用。'
            : '请输入当前密码与新密码。'}
        </p>
        <div id="pwdMsg" class="msg"></div>

        <div class="field">
          <label>当前密码</label>
          <input id="cpOld" type="password" autocomplete="current-password" placeholder="••••••••">
        </div>
        <div class="field">
          <label>新密码（至少 8 位）</label>
          <input id="cpNew" type="password" autocomplete="new-password" placeholder="••••••••">
        </div>
        <div class="field">
          <label>确认新密码</label>
          <input id="cpNew2" type="password" autocomplete="new-password" placeholder="••••••••">
        </div>

        <div class="modal-actions">
          ${force
            ? '<button class="ghost" id="cpCancel">退出登录</button>'
            : '<button class="ghost" id="cpCancel">取消</button>'}
          <button id="cpSubmit">确认修改</button>
        </div>
      </div>`;

    document.body.appendChild(mask);

    const $ = (id) => mask.querySelector('#' + id);
    const msgEl = $('pwdMsg');
    const say = (text, kind) => {
      msgEl.textContent = text;
      msgEl.className = `msg show ${kind}`;
    };

    if (force) {
      // 强制模式下唯一的"出路"是退出登录，不能直接关掉弹窗去用系统
      $('cpCancel').onclick = () => logout();
    } else {
      $('cpCancel').onclick = () => { mask.remove(); resolve(); };
    }

    const submit = async () => {
      const oldPassword = $('cpOld').value;
      const newPassword = $('cpNew').value;
      const confirm = $('cpNew2').value;

      if (!oldPassword || !newPassword) { say('请填写当前密码与新密码', 'err'); return; }
      if (newPassword.length < 8) { say('新密码至少 8 位', 'err'); return; }
      if (newPassword !== confirm) { say('两次输入的新密码不一致', 'err'); return; }
      if (newPassword === oldPassword) { say('新密码不能与当前密码相同', 'err'); return; }

      const btn = $('cpSubmit');
      btn.disabled = true;
      btn.textContent = '提交中…';
      try {
        await api('/api/auth/change-password', {
          method: 'POST',
          body: { oldPassword, newPassword },
        });
        mask.remove();
        if (!force) showMsg('密码已修改', 'ok');
        resolve();
      } catch (err) {
        say(err.message, 'err');
        btn.disabled = false;
        btn.textContent = '确认修改';
      }
    };

    $('cpSubmit').onclick = submit;
    // 回车即提交
    [ 'cpOld', 'cpNew', 'cpNew2' ].forEach((id) => {
      $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
    });

    setTimeout(() => $('cpOld').focus(), 50);
  });
}

/** 角色 → 各自首页 */
const HOME_BY_ROLE = {
  super_admin: '/admin.html',
  company_admin: '/company.html',
  employee: '/employee.html',
};

function homeFor(role) {
  return HOME_BY_ROLE[role] || '/login.html';
}

/**
 * 进入页面先确认登录态与角色；角色不符踢到该角色自己的首页。
 *
 * 若账号处于"必须修改初始密码"状态，会**先弹不可关闭的改密弹窗**，
 * 改完才继续 —— 因此调用方拿到的 user 一定是已改密的。
 *
 * @param {string|string[]} expectedRole 允许访问的角色（单个或数组）
 */
async function requireSession(expectedRole) {
  let data;
  try {
    data = await api('/api/auth/me');
  } catch {
    location.href = '/login.html';
    return null;
  }
  const user = data.user;

  if (expectedRole) {
    const allowed = Array.isArray(expectedRole) ? expectedRole : [expectedRole];
    if (!allowed.includes(user.role)) {
      location.href = homeFor(user.role);
      return null;
    }
  }

  if (user.mustChangePassword) {
    await openChangePassword(true);
    return requireSession(expectedRole);   // 改完重新取一次（标记已清）
  }

  return user;
}

/* ============================================================
   RClaw 实例状态 + 重启（超管台 / 公司台共用）
   ============================================================
   换完 API Key 需要重启实例才生效，所以把"看状态"和"点重启"放在一起。
   ============================================================ */

const INSTANCE_CARD_HTML = `
  <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:16px;flex-wrap:wrap">
    <div>
      <h2>RClaw 实例状态</h2>
      <p class="hint" style="margin-bottom:0">
        更换 API Key 后需要重启实例才会生效。三个操作分别调用项目根目录的
        <code>stop.sh</code> / <code>start.sh</code>。
      </p>
    </div>
    <div style="display:flex;gap:8px;flex-wrap:wrap">
      <button id="instStartBtn" class="ghost" onclick="doInstanceAction('start')">启动</button>
      <button id="instStopBtn" class="ghost" onclick="doInstanceAction('stop')">停止</button>
      <button id="instRestartBtn" onclick="doInstanceAction('restart')">重启</button>
    </div>
  </div>

  <dl class="kv" style="margin-top:18px">
    <dt>主程序</dt><dd id="instRclaw">—</dd>
    <dt>模型服务</dt><dd id="instModel">—</dd>
    <dt>端口</dt><dd id="instPorts">—</dd>
  </dl>

  <div id="instWarn"></div>

  <div id="instLogWrap" style="display:none;margin-top:16px">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
      <span style="color:var(--text-dim);font-size:12.5px">重启日志</span>
      <button class="ghost sm" onclick="toggleInstLog()">收起</button>
    </div>
    <pre id="instLog" style="max-height:280px;overflow:auto;background:var(--bg);border:1px solid var(--border);
         border-radius:8px;padding:12px;font-size:12px;line-height:1.55;white-space:pre-wrap;margin:0"></pre>
  </div>`;

let instTimer = null;
let instLogVisible = false;

function initInstanceCard(mountId) {
  const mount = document.getElementById(mountId);
  if (!mount) return;
  mount.innerHTML = INSTANCE_CARD_HTML;
  // 三个按钮的 onclick 已写在 HTML 里（doInstanceAction('start'|'stop'|'restart')），
  // 这里不要再绑一遍 —— 之前绑的是已删除的 doRestart，会抛 ReferenceError。
  refreshInstanceStatus();
  if (instTimer) clearInterval(instTimer);
  instTimer = setInterval(refreshInstanceStatus, 5000);
}

const dot = (ok, text) =>
  `<span style="color:${ok ? 'var(--ok)' : 'var(--text-dim)'}">●</span> ${text}`;

async function refreshInstanceStatus() {
  let st;
  try {
    st = await api('/api/instance/status');
  } catch {
    // 中台自己都连不上时不要刷屏
    return;
  }

  document.getElementById('instRclaw').innerHTML = st.rclaw.running
    ? `${dot(true, '运行中')}　PID ${escapeHtml(st.rclaw.pids.join(', ') || '—')}`
    : dot(false, '未运行');

  document.getElementById('instModel').innerHTML =
    `${dot(st.modelServices.embedding, 'embedding')}　${dot(st.modelServices.vision, 'vision')}`;

  document.getElementById('instPorts').innerHTML =
    `${dot(st.ports.tunnel, '隧道 3000')}　${dot(st.ports.http, 'HTTP 3001')}　${dot(st.ports.ws, 'WS 3004')}`;

  // 仅保留真正会导致重启失败的前置条件。
  // （.rclaw-installed.json / .model-downloaded.json 两个检查已从 start.sh 移除，不再提示）
  const g = st.startGates;
  const warn = [];
  if (!g.stopScript || !g.startScript) warn.push('项目根目录缺少 stop.sh 或 start.sh');
  if (!g.mainBundle) warn.push('缺少 dist/index.js（RClaw 主程序未编译，先跑 npm run build）');

  // 有操作在进行中 → 三个按钮一起禁用（后端也会用 409 兜底）
  for (const id of ['instStartBtn', 'instStopBtn', 'instRestartBtn']) {
    const b = document.getElementById(id);
    if (b) b.disabled = !!st.busy;
  }

  const warnEl = document.getElementById('instWarn');
  warnEl.innerHTML = warn.length
    ? `<div class="msg show warn" style="margin-top:14px;margin-bottom:0">
         <strong>重启可能起不来：</strong><br>${warn.map(escapeHtml).join('<br>')}
       </div>`
    : '';

  if (instLogVisible) await refreshInstanceLog();
}

async function refreshInstanceLog() {
  const pre = document.getElementById('instLog');
  if (!pre) return;
  try {
    const { log } = await api('/api/instance/restart-log');
    pre.textContent = log || '（暂无重启日志）';
    pre.scrollTop = pre.scrollHeight;
  } catch (err) {
    pre.textContent = '（读取日志失败：' + err.message + '）';
  }
}

function toggleInstLog() {
  instLogVisible = !instLogVisible;
  document.getElementById('instLogWrap').style.display = instLogVisible ? '' : 'none';
  if (instLogVisible) refreshInstanceLog();
}

const INSTANCE_ACTION_CONFIRM = {
  start: '确定启动 RClaw 实例？\n\n会执行 start.sh，就绪前接口不可用（最多等待约 1 分钟）。',
  stop: '确定停止 RClaw 实例？\n\n会执行 stop.sh。停止后 Agent 与对外接口都不可用，直到再次启动。',
  restart:
    '确定重启 RClaw 实例？\n\n会先执行 stop.sh 再执行 start.sh，期间实例接口不可用（约 1 分钟）。',
};

async function doInstanceAction(action) {
  if (!confirm(INSTANCE_ACTION_CONFIRM[action] || '确定执行该操作？')) return;

  const btn = document.getElementById('inst' + action[0].toUpperCase() + action.slice(1) + 'Btn');
  const original = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = '执行中…';
  }

  try {
    const res = await api('/api/instance/' + action, { method: 'POST' });
    showMsg(res.message, 'warn');
    instLogVisible = true;
    document.getElementById('instLogWrap').style.display = '';
    // 前 30 秒每 3 秒刷新一次（start 的等待最长 60 秒，靠常态轮询兜住）
    let n = 0;
    const fast = setInterval(async () => {
      await refreshInstanceStatus();
      await refreshInstanceLog();
      if (++n >= 10) clearInterval(fast);
    }, 3000);
  } catch (err) {
    showMsg(err.message, 'err');
  } finally {
    if (btn) {
      setTimeout(() => {
        btn.textContent = original;
      }, 3000);
    }
  }
}

/* ============================================================
   CSV 导入 / 模板下载
   ============================================================
   为什么在前端解析、逐条调现有接口：
     · 不新增后端接口 → 权限、校验、留痕全部复用现有那套
     · 100 行就是 100 个请求，慢一点但结果逐行可见
   ============================================================ */

/**
 * 读文件并按 UTF-8 / GBK 解码
 *
 * Excel 在 Windows 上另存的 CSV 常是 GBK，直接按 UTF-8 读会乱码。
 */
async function mpReadCsvFile(file) {
  const buf = await file.arrayBuffer();
  let text = new TextDecoder('utf-8').decode(buf);
  if (text.includes('\uFFFD')) {
    try {
      text = new TextDecoder('gbk').decode(buf);
    } catch {
      /* 浏览器不支持 gbk 就用 utf-8 的结果 */
    }
  }
  return text.replace(/^\uFEFF/, '');
}

/**
 * 解析 CSV
 *
 * 支持：双引号包裹、引号内逗号/换行、"" 转义、\r\n。
 * 返回二维数组（含表头行）。
 */
function mpParseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;

  for (let i = 0; i < text.length; i++) {
    const c = text[i];

    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; }
        else quoted = false;
      } else {
        cell += c;
      }
      continue;
    }

    if (c === '"') { quoted = true; continue; }
    if (c === ',') { row.push(cell); cell = ''; continue; }
    if (c === '\r') continue;
    if (c === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; continue; }
    cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => String(x).trim() !== ''));
}

/** 下载一份 CSV 模板（带 BOM，Excel 打开不乱码） */
function mpDownloadCsv(filename, rows) {
  const esc = (v) => {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = '\uFEFF' + rows.map((r) => r.map(esc).join(',')).join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/**
 * 通用导入弹窗
 *
 * @param {object} opt
 *   title       标题
 *   template    模板文件内容（二维数组）
 *   templateName 模板文件名
 *   columns     列说明 [{ name, hint }]
 *   onRow       逐行导入的回调 (cells, index) => Promise<void>
 *   summary     导入完成后生成摘要文本 (ok, failed) => string
 */
function mpImportDialog(opt) {
  const mask = document.createElement('div');
  mask.className = 'modal-mask show';
  mask.innerHTML = `
    <div class="modal" style="max-width:680px">
      <h3>${escapeHtml(opt.title)}</h3>
      <p class="small muted" style="margin:0 0 10px">
        先下载模板，用 Excel 填好，另存为 <strong>CSV</strong> 再上传。
      </p>
      ${opt.hint ? `<div class="alert" style="margin-bottom:10px">${opt.hint}</div>` : ''}
      <div class="toolbar" style="margin:0">
        <button class="ghost sm" id="impTpl">下载模板</button>
        <input type="file" id="impFile" accept=".csv,text/csv" style="flex:1">
      </div>
      <div id="impPreview" class="small muted" style="margin-top:10px"></div>
      <div id="impProgress" style="display:none;margin-top:12px">
        <div style="height:8px;background:var(--border);border-radius:4px;overflow:hidden">
          <div id="impBar" style="height:100%;width:0;background:var(--accent);transition:width .12s"></div>
        </div>
        <div id="impCount" class="small muted" style="margin-top:6px"></div>
      </div>
      <div class="modal-actions">
        <button class="ghost" id="impCancel">取消</button>
        <button id="impGo" disabled>开始导入</button>
      </div>
    </div>`;
  document.body.appendChild(mask);

  let rows = [];
  const $ = (id) => mask.querySelector('#' + id);

  $('impTpl').onclick = () => mpDownloadCsv(opt.templateName, opt.template);
  $('impCancel').onclick = () => mask.remove();

  $('impFile').onchange = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const text = await mpReadCsvFile(file);
      const all = mpParseCsv(text);
      rows = all.slice(1); // 第一行是表头
      const cols = all[0] || [];
      $('impPreview').innerHTML =
        `读到 <strong>${rows.length}</strong> 行，${cols.length} 列：` +
        cols.map((c) => `<code>${escapeHtml(c)}</code>`).join(' ') +
        (rows.length ? '<br>第一行：' + rows[0].map((c) => escapeHtml(c)).join(' | ') : '');
      $('impGo').disabled = rows.length === 0;
    } catch (err) {
      $('impPreview').innerHTML = `<span style="color:var(--danger)">读取失败：${escapeHtml(err.message)}</span>`;
    }
  };

  $('impGo').onclick = async () => {
    const btn = $('impGo');
    btn.disabled = true;
    btn.textContent = '导入中…';

    const progress = $('impProgress');
    const bar = $('impBar');
    const count = $('impCount');
    progress.style.display = 'block';
    $('impCancel').disabled = true;   // 导入中不让关

    let ok = 0;
    const failed = [];
    const okRows = [];
    for (let i = 0; i < rows.length; i++) {
      try {
        okRows.push(await opt.onRow(rows[i], i));
        ok++;
      } catch (err) {
        failed.push({ row: i + 2, name: rows[i][0], error: err.message });
      }
      // 每行都刷：100 行也就 100 次，肉眼看到的是连续进度
      const done = i + 1;
      bar.style.width = Math.round((done / rows.length) * 100) + '%';
      count.textContent = `${done}/${rows.length}　成功 ${ok}　失败 ${failed.length}`;
    }

    $('impPreview').innerHTML = `
      <div class="alert ${failed.length ? 'danger' : 'ok'}">
        成功 <strong>${ok}</strong> 行${failed.length ? `，失败 <strong>${failed.length}</strong> 行` : ''}
      </div>
      ${failed.length ? `<table style="margin-top:10px"><thead><tr><th>行</th><th>名称</th><th>原因</th></tr></thead>
        <tbody>${failed.map((f) => `<tr><td>${f.row}</td><td>${escapeHtml(f.name || '')}</td><td class="small">${escapeHtml(f.error)}</td></tr>`).join('')}</tbody></table>` : ''}`;
    btn.textContent = '完成';
    btn.onclick = () => mask.remove();
    $('impCancel').disabled = false;
    if (opt.onDone) opt.onDone(okRows, failed);
  };
}
