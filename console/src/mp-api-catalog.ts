/**
 * ============================================================
 * mp-api-catalog.ts - 接口目录（权限界面用）
 * ============================================================
 *
 * 为什么需要它：
 *   权限界面不能只给管理员看 `GET /stock` —— 得告诉他这条是"看现货"。
 *   每条都带：中文名 + 一句话说明 + 大类 + 查看/操作。
 *
 * ★ 这是唯一一份"接口 → 人话"的映射 ★
 *   权限判断、界面渲染、文档校对都读它，避免三处各写一遍。
 *
 * grantable=false 的（自省/系统管理/公开）不出现在员工的勾选列表里。
 * ============================================================
 */

/** view=只看 / op=会改数据 / field=字段级开关（不是独立接口，控制某个字段能不能看） */
export type ApiKind = 'view' | 'op' | 'field';

export interface ApiEntry {
  /** 权限键，就是 METHOD + PATH */
  key: string;
  /** 人话名称 */
  name: string;
  /** 一句话说明 */
  desc: string;
  /** 大类（界面上的分组） */
  group: string;
  /** 查看 / 操作 */
  kind: ApiKind;
  /** 能不能勾给员工 */
  grantable: boolean;
}

export const MP_API_CATALOG: ApiEntry[] = [
  // ---- 字段级权限（不是独立接口，控制"能不能看钱"）----
  { key: "GET /me", name: "我是谁 + 我能调什么", desc: "我是谁、能调哪些接口", group: "自省", kind: "view", grantable: false },
  { key: "GET /time", name: "服务端时间", desc: "服务端当前时间与本地日", group: "自省", kind: "view", grantable: false },
  { key: "GET /health/detail", name: "数据自检", desc: "数据自检：负库存、成本缺失等", group: "自省", kind: "view", grantable: false },
  { key: "GET /stats", name: "规模统计", desc: "规模统计（商品/客户/订单数）", group: "自省", kind: "view", grantable: false },
  { key: "GET /agents", name: "列出所有 agent", desc: "列出所有 Agent 及其令牌状态", group: "系统管理", kind: "view", grantable: false },
  { key: "GET /agents/sync", name: "盘库差异（只读）", desc: "比对磁盘上的 Agent 和令牌记录", group: "系统管理", kind: "view", grantable: false },
  { key: "POST /agents/sync", name: "标记 orphan（🔒主管）", desc: "把找不到目录的令牌标记为孤儿", group: "系统管理", kind: "op", grantable: false },
  { key: "GET /agents/settings", name: "全局默认地址", desc: "看全局中台地址", group: "系统管理", kind: "view", grantable: false },
  { key: "PUT /agents/settings", name: "改全局默认地址（🔒主管）", desc: "改全局中台地址", group: "系统管理", kind: "op", grantable: false },
  { key: "POST /agents/:folder/token", name: "分配/轮换令牌（🔒主管）", desc: "给某个 Agent 分配/轮换令牌", group: "系统管理", kind: "op", grantable: false },
  { key: "POST /agents/:folder/revoke", name: "吊销令牌（🔒主管）", desc: "吊销某个 Agent 的令牌", group: "系统管理", kind: "op", grantable: false },
  { key: "POST /agents/rotate-all", name: "一键全轮换（🔒主管）", desc: "一键轮换所有 Agent 令牌", group: "系统管理", kind: "op", grantable: false },
  { key: "GET /agents/:folder/config", name: "读配置", desc: "看某个 Agent 的配置", group: "系统管理", kind: "view", grantable: false },
  { key: "PUT /agents/:folder/config", name: "改身份/权限/地址（🔒主管）", desc: "改 Agent 的名字、权限、地址", group: "系统管理", kind: "op", grantable: false },
  { key: "GET /agents/:folder/status", name: "是否连过中台", desc: "看某个 Agent 是否连过中台", group: "系统管理", kind: "view", grantable: false },
  { key: "POST /backup", name: "在线备份（🔒主管）", desc: "立即备份数据库", group: "系统管理", kind: "op", grantable: false },
  { key: "GET /backup", name: "备份列表", desc: "看备份列表和最近的备份", group: "系统管理", kind: "view", grantable: false },
];

/** 界面上的大类顺序 —— 按**业务流程**排，不按代码顺序 */
const GROUP_ORDER = ['商品与客户', '订单', '采购', '入库', '定价', '库存', '出库', '报表'];

/** 按大类分组（界面直接遍历） */
export function catalogByGroup(): { group: string; entries: ApiEntry[] }[] {
  const out: { group: string; entries: ApiEntry[] }[] = [];
  for (const e of MP_API_CATALOG) {
    if (!e.grantable) continue;
    let g = out.find((x) => x.group === e.group);
    if (!g) { g = { group: e.group, entries: [] }; out.push(g); }
    g.entries.push(e);
  }
  return out.sort((a, b) => GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group));
}

/** 账号上的 actions 字段（JSON 数组字符串）→ 键集合 */
export function parseActions(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** 键集合 → 存库的字符串 */
export function serializeActions(keys: string[]): string {
  const valid = new Set(MP_API_CATALOG.filter((e) => e.grantable).map((e) => e.key));
  return JSON.stringify([...new Set(keys)].filter((k) => valid.has(k)).sort());
}

/** 全部可授权接口 —— 公司管理员默认就是这个 */
export function allGrantableKeys(): string[] {
  return MP_API_CATALOG.filter((e) => e.grantable).map((e) => e.key);
}
