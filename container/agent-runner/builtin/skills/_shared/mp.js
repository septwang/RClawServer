#!/usr/bin/env node
/**
 * ============================================================
 * 菜场数据中台 CLI —— 所有 mp_* skill 共用的唯一出口
 * ============================================================
 *
 * 为什么有它：
 *   agent 直接 curl 中台要自己拼 header、自己解析 {ok,data,error}、
 *   自己判断 403/409 该怎么办 —— 很容易出错。
 *   这里统一做掉，并把错误翻成"人话 + 下一步该干什么"。
 *
 * 用法：
 *   node /app/dist/builtin/skills/_shared/mp.js <命令> [参数]
 *
 * 通用命令：
 *   me                              我是谁、能调什么、不能调什么
 *   time                            服务端时间 + 本地日
 *   call <METHOD> <PATH> [JSON]     万能入口（PATH 不含 /api/mp 前缀）
 *
 * 认货认人：
 *   resolve-product <名字>          口语名 → 唯一 SKU
 *   resolve-customer <名字>         口语名 → 唯一客户
 *
 * 收单：
 *   order create|add --date D --customer <ID> --items "土豆:50:斤,西红柿:20:斤"
 *   orders [--date D]               当天订单概况
 *   order-daily [--date D]          当天汇总（按商品 + 按客户）
 *   today                           这个日期能不能录
 *
 * 采购 / 入库：
 *   shortage [--date D]             还缺什么
 *   report-price --items "西红柿:100:斤:1.2" [--supplier 1号棚] [--arrived]
 *   receive --items "土豆:150:斤:0.8" [--supplier 1号棚] [--external-id X]
 *   tasks [--date D]                采购任务
 *
 * 库存 / 定价：
 *   pricing-board [--ids p_1,p_2] [--date D]   ★ 定价看板
 *   stock [--ids p_1,p_2]           现货 + 价格层
 *   cost-preview <productId> <qty> <unit>
 *   adjust <productId> <qty> <unit> <原因>
 *   trace <batchId>                 批次流向
 *   ledger [--product p_1]          库存流水
 *
 * 出库：
 *   plan [--date D]                 待发清单
 *   delivery-create --customer <ID> [--date D]
 *   delivery-price d_1 --prices "土豆:1.2,西红柿:1.8"   给草稿单补价（可用商品名）
 *   ship --delivery d_1 [--prices "土豆:1.2,西红柿:1.8"]
 *   print-url <deliveryId>          打印小票的地址
 *
 * 对账：
 *   daily [--date D]                日台账
 *   dashboard                       经营看板
 *   report <daily|weekly|monthly|profit|trend|inventory|waste> [--date D] [--from] [--to]
 *
 * 收尾（会 403，脚本会告诉你去找人）：
 *   close-day [--date D]
 *
 * 约定：
 *   --items 里每条用逗号分隔，字段用冒号：商品名:数量:单位[:单价[:金额[:实收量]]]
 *   --date 不传 = 服务端本地日
 * ============================================================
 */

import fs from 'node:fs';

const ENV_FILE = process.env.MP_ENV_FILE || '/workspace/group/.env';
const TIMEOUT_MS = Number(process.env.MP_TIMEOUT_MS || 20000);

// ---------------- 读 .env ----------------
function loadEnv() {
  if (!fs.existsSync(ENV_FILE)) {
    die(`读不到 ${ENV_FILE} —— 这个 agent 还没接中台。让主管在中台「Agent与令牌」里给它分配令牌。`);
  }
  const out = {};
  for (const line of fs.readFileSync(ENV_FILE, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i < 0) continue;
    let v = t.slice(i + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[t.slice(0, i).trim()] = v;
  }
  return out;
}

const env = loadEnv();
const BASE = (env.MP_API_BASE || '').replace(/\/+$/, '');
const TOKEN = env.MP_AGENT_TOKEN || '';

if (!BASE || !TOKEN) {
  die(
    '这个 agent 还没接中台（.env 里缺 MP_API_BASE 或 MP_AGENT_TOKEN）。\n' +
    '让主管在中台「Agent与令牌」里给它分配令牌，再重试。'
  );
}

// ---------------- 工具 ----------------
function die(msg, code = 1) {
  console.error(`❌ ${msg}`);
  process.exit(code);
}

async function api(method, path, body) {
  const url = BASE + '/api/mp' + (path.startsWith('/') ? path : '/' + path);
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${TOKEN}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    die(`连不上中台（${BASE}）：${e.message}\n检查 MP_API_BASE 是否是容器能访问到的地址。`);
  }

  const text = await res.text();
  let j = null;
  try { j = JSON.parse(text); } catch { /* 非 JSON（小票 HTML 之类） */ }

  if (j && j.ok === false) {
    const err = j.error || {};
    const lines = [`❌ ${err.code || 'ERROR'}：${err.message || ''}`];
    const d = err.detail || {};
    if (d.code && d.code !== err.code) lines.push(`   具体：${d.code}`);
    if (d.hint) lines.push(`   👉 ${d.hint}`);
    if (Array.isArray(d.candidates) && d.candidates.length) {
      lines.push('   候选：' + d.candidates.map((c) => `${c.name}(${c.id})`).join('、'));
      lines.push('   👉 有歧义，问清是哪一个，不要自己挑。');
    }
    if (Array.isArray(d.configuredUnits)) lines.push('   已配单位：' + d.configuredUnits.join('、'));
    if (Array.isArray(d.missing)) {
      lines.push('   缺：' + d.missing.map((m) => `${m.productName} ${m.qty}${m.baseUnit}`).join('、'));
    }
    if (d.holder) lines.push(`   锁持有者：${d.holder}`);
    if (res.status === 403) {
      lines.push('   👉 这是"人对系统的支配"，你无权做。**去告诉人**，不要重试。');
    }
    if (res.status === 409 && /ORDER_(ALREADY_EXISTS|NOT_FOUND)/.test(d.code || '')) {
      lines.push('   👉 建单/加单用错了。订单已存在→用 `order add`；不存在→用 `order create`。');
    }
    console.error(lines.join('\n'));
    process.exit(2);
  }

  if (!res.ok) {
    if (res.status === 403) {
      die(
        '🔒 这个操作只有"人"能做（主管/超管），agent 一律 403。\n' +
        '   👉 去告诉人，让他在中台点。不要换个方式重试。\n' +
        `   服务端说明：${(j && (j.error?.message || j.error)) || text.slice(0, 200)}`
      );
    }
    die(`HTTP ${res.status}：${text.slice(0, 300)}`);
  }
  return j ? j.data : text;
}

function out(data) {
  if (typeof data === 'string') { console.log(data); return; }
  console.log(JSON.stringify(data, null, 2));
}

// ---------------- 参数解析 ----------------
const argv = process.argv.slice(2);
const cmd = argv[0];
const pos = [];
const opts = {};
for (let i = 1; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) {
    const k = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) { opts[k] = true; }
    else { opts[k] = next; i++; }
  } else {
    pos.push(a);
  }
}

/** "土豆:50:斤,西红柿:20:斤" → [{name,qty,unit,price,amount}] */
function parseItems(s) {
  if (!s) die('缺 --items。例：--items "土豆:50:斤,西红柿:20:斤"');
  return String(s).split(',').map((part) => {
    const [name, qty, unit, price, amount, actual] = part.split(':').map((x) => x.trim());
    if (!name || !qty || !unit) {
      die(`--items 格式不对："${part}"。应为 商品名:数量:单位[:单价[:金额]]`);
    }
    const it = { productName: name, qty: Number(qty), unit };
    if (!Number.isFinite(it.qty) || it.qty <= 0) die(`数量不合法："${part}"`);
    if (price !== undefined && price !== '') it.unitPrice = Number(price);
    if (amount !== undefined && amount !== '') it.amount = Number(amount);
    if (actual !== undefined && actual !== '') it.actualQty = Number(actual);
    return it;
  });
}

function d(optName = 'date') {
  if (opts[optName]) return opts[optName];
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: process.env.MP_TZ || 'Asia/Shanghai',
  }).format(new Date());
}

// ---------------- 命令 ----------------
async function main() {
  switch (cmd) {
    case 'me': {
      const me = await api('GET', '/me');
      out(me);
      break;
    }
    case 'time': {
      out(await api('GET', '/time'));
      break;
    }
    case 'call': {
      const [method, path, json] = pos;
      if (!method || !path) die('用法：call GET /stock [JSON]');
      let body;
      if (json) { try { body = JSON.parse(json); } catch { die('第三个参数不是合法 JSON'); } }
      out(await api(method.toUpperCase(), path, body));
      break;
    }

    // ---- 认货认人 ----
    case 'resolve-product': {
      const text = pos.join(' ');
      if (!text) die('用法：resolve-product 土豆');
      const r = await api('POST', '/products/resolve', { text });
      if (r.matched) {
        out({ matched: true, product: r.product });
      } else {
        out({ matched: false, canCreate: true, note: '库里没有。录单时可以直接给 productName，中台会自动建档；不确定就先问人。' });
      }
      break;
    }
    case 'resolve-customer': {
      const text = pos.join(' ');
      if (!text) die('用法：resolve-customer 市一院');
      const r = await api('POST', '/customers/resolve', { text });
      if (!r.matched) {
        out({ matched: false, note: '库里没有 ≠ 新客户。**先跟人确认全名**，再用 call POST /customers 建档（可带 aliases）。' });
      } else {
        out(r);
      }
      break;
    }

    // ---- 收单 ----
    case 'today': {
      out(await api('GET', '/orders/today' + (opts.date ? `?date=${opts.date}` : '')));
      break;
    }
    case 'order': {
      const mode = pos[0];
      if (mode !== 'create' && mode !== 'add') die('用法：order create|add --date D --customer <ID> --items "..."');
      if (!opts.customer) die('缺 --customer <客户ID>（先用 resolve-customer 拿到）');
      const items = parseItems(opts.items).map((x) => ({ ...x, customerId: opts.customer }));
      const body = {
        items,
        orderDate: opts.date || undefined,
        externalId: opts['external-id'] || undefined,
      };
      if (opts.evidence) body.items = body.items.map((x) => ({ ...x, evidence: opts.evidence }));
      const r = await api('POST', mode === 'create' ? '/orders/ingest' : '/orders/add', body);
      out(r);
      if (r.autoCreatedProducts?.length) {
        console.error(`ℹ️ 自动建了 ${r.autoCreatedProducts.length} 个商品：` +
          r.autoCreatedProducts.map((x) => `${x.productName}(${x.baseUnit})`).join('、'));
      }
      break;
    }
    case 'orders': {
      out(await api('GET', `/orders?date=${d()}&limit=100`));
      break;
    }
    case 'order-daily': {
      out(await api('GET', `/orders/daily?date=${d()}`));
      break;
    }

    // ---- 采购 ----
    case 'shortage': {
      out(await api('POST', '/stock/shortage', { date: d() }));
      break;
    }
    case 'update-task': {
      // 改任务：负责人写错了、数量改了、任务取消
      //   node mp.js update-task <taskId> --assignee 老李头
      //   node mp.js update-task <taskId> --qty 20
      //   node mp.js update-task <taskId> --status cancelled
      const id = pos[0];
      if (!id) die('缺 taskId（先 tasks 查出来）');
      const body = {};
      if (opts.assignee !== undefined) body.assignee = String(opts.assignee);
      if (opts.qty !== undefined) body.planQty = Number(opts.qty);
      if (opts.unit !== undefined) body.unit = String(opts.unit);
      if (opts.status !== undefined) body.status = String(opts.status);
      if (opts.note !== undefined) body.note = String(opts.note);
      if (!Object.keys(body).length) {
        die('没有要改的字段。可用：--assignee / --qty / --unit / --status / --note');
      }
      out(await api('PATCH', `/procurements/tasks/${encodeURIComponent(id)}`, body));
      break;
    }

    case 'tasks': {
      // --mine：只看分给自己的（按 MP_AGENT_NAME 匹配 assignee）
      //   默认看全部（老板要能看到所有任务）
      const mine = opts.mine
        ? `&assignee=${encodeURIComponent(process.env.MP_AGENT_NAME || '')}`
        : '';
      out(await api('GET', `/procurements/tasks?date=${d()}&limit=100${mine}`));
      break;
    }
    case 'report-price': {
      const items = parseItems(opts.items);
      const body = {
        items: items.map((x) => ({ ...x, arrived: opts.arrived === true || undefined })),
        supplier: opts.supplier || undefined,
        externalId: opts['external-id'] || undefined,
        allArrived: opts['all-arrived'] === true || undefined,
      };
      const r = await api('POST', '/procurements/report', body);
      out(r);
      if (r.receiveWarning) console.error('⚠️ ' + r.receiveWarning);
      break;
    }
    case 'receive': {
      const items = parseItems(opts.items);
      const body = {
        items,
        supplier: opts.supplier || undefined,
        externalId: opts['external-id'] || undefined,
      };
      out(await api('POST', '/procurements/receive', body));
      break;
    }

    // ---- 库存 / 定价 ----
    case 'stock': {
      const q = opts.ids ? `productIds=${opts.ids}` : '';
      out(await api('GET', `/stock?batchDetail=1${q ? '&' + q : ''}`));
      break;
    }
    case 'pricing-board': {
      const qs = [];
      if (opts.ids) qs.push(`productIds=${opts.ids}`);
      if (opts.date) qs.push(`date=${opts.date}`);
      out(await api('GET', '/stock/pricing-board' + (qs.length ? '?' + qs.join('&') : '')));
      break;
    }
    case 'cost-preview': {
      const [productId, qty, unit] = pos;
      if (!productId || !qty) die('用法：cost-preview <productId> <qty> [unit]');
      out(await api('POST', '/stock/cost-preview', { productId, qty: Number(qty), unit: unit || '斤' }));
      break;
    }
    case 'adjust': {
      const [productId, qty, unit, ...rest] = pos;
      const reason = rest.join(' ') || opts.reason;
      if (!productId || !qty || !reason) die('用法：adjust <productId> <qty> <unit> <原因>');
      out(await api('POST', '/stock/adjust', { productId, qty: Number(qty), unit, reason }));
      break;
    }
    case 'trace': {
      if (!pos[0]) die('用法：trace <batchId>');
      out(await api('GET', `/stock/batches/${pos[0]}/trace`));
      break;
    }
    case 'ledger': {
      const q = opts.product ? `productId=${opts.product}&` : '';
      out(await api('GET', `/stock/ledger?${q}limit=100`));
      break;
    }

    // ---- 出库 ----
    case 'plan': {
      out(await api('POST', '/deliveries/plan', { date: d() }));
      break;
    }
    case 'delivery-create': {
      if (!opts.customer) die('缺 --customer <客户ID>');
      out(await api('POST', '/deliveries', { customerId: opts.customer, deliveryDate: d() }));
      break;
    }
    case 'ship': {
      if (!opts.delivery) die('缺 --delivery <出库单ID>');
      let overrides;
      if (opts.prices) {
        // 允许写商品名（更直观）或 productId
        const dv = await api('GET', `/deliveries/${opts.delivery}`);
        const items = dv.delivery?.items || [];
        overrides = String(opts.prices).split(',').map((x) => {
          const [key, price] = x.split(':');
          const k = key.trim();
          const hit = items.find((i) => i.productName === k || i.productId === k || i.id === k);
          if (!hit) {
            die(`--prices 里的「${k}」不在这张出库单上。单上的商品：${items.map((i) => i.productName).join('、')}`);
          }
          return { productId: hit.productId, unitPrice: Number(price) };
        });
      }
      const r = await api('POST', '/deliveries/ship', {
        deliveryIds: [opts.delivery],
        priceOverrides: overrides,
      });
      out(r);
      if (r.deliveries?.[0]?.hasShortage) console.error('⚠️ 有欠发，如实告诉人缺多少。');
      break;
    }
    case 'delivery-price': {
      // 给草稿出库单补价：delivery-price d_1 "土豆:1.2,西红柿:1.8"
      const id = pos[0];
      if (!id || !opts.prices) die('用法：delivery-price <deliveryId> --prices "土豆:1.2,西红柿:1.8"');
      const dv = await api('GET', `/deliveries/${id}`);
      const items = dv.delivery?.items || [];
      const patch = String(opts.prices).split(',').map((x) => {
        const [key, price] = x.split(':');
        const k = key.trim();
        const hit = items.find((i) => i.productName === k || i.productId === k || i.id === k);
        if (!hit) {
          die(`--prices 里的「${k}」不在这张出库单上。单上的商品：${items.map((i) => i.productName).join('、')}`);
        }
        return { id: hit.id, unitPrice: Number(price) };
      });
      out(await api('PATCH', `/deliveries/${id}`, { items: patch }));
      break;
    }
    case 'print-url': {
      if (!pos[0]) die('用法：print-url <deliveryId>');
      console.log(`${BASE}/api/mp/deliveries/${pos[0]}/print`);
      break;
    }

    // ---- 对账 ----
    case 'daily': {
      out(await api('GET', `/reports/daily?date=${d()}`));
      break;
    }
    case 'dashboard': {
      out(await api('GET', '/reports/dashboard'));
      break;
    }
    case 'report': {
      const kind = pos[0];
      if (!kind) die('用法：report <daily|weekly|monthly|profit|trend|inventory|waste>');
      const qs = [];
      if (opts.date) qs.push(`date=${opts.date}`);
      if (opts.from) qs.push(`from=${opts.from}`);
      if (opts.to) qs.push(`to=${opts.to}`);
      out(await api('GET', `/reports/${kind}${qs.length ? '?' + qs.join('&') : ''}`));
      break;
    }

    // ---- 收尾 ----
    case 'close-day': {
      out(await api('POST', '/orders/close-day', { date: d(), reason: opts.reason }));
      break;
    }

    default:
      die(
        `不认识的命令：${cmd || '(空)'}\n` +
        '可用：me time call resolve-product resolve-customer today order orders order-daily ' +
        'shortage tasks report-price receive stock pricing-board cost-preview adjust trace ledger ' +
        'plan delivery-create delivery-price ship print-url daily dashboard report close-day'
      );
  }
}

main().catch((e) => die(e?.stack || String(e)));
