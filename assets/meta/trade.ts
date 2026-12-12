/**
 * META — 收藏品卖出（设计 5.1 / 5.2 的金币入水口）。
 *
 * 设计 5.1 把收藏品定义成**纯换金道具**：不占装备槽、占背包格、不可堆叠，
 * 而且是"极其稀有的收藏品是搜打撤的核心贪婪驱动之一"。所以它不是"另一种货币"，
 * 它就是一件**能卖的东西** —— 玩家得把它带回来，才有钱。
 *
 * PURE LOGIC, zero imports（与 `inventory.ts` / `affix.ts` 同一条规则）：
 * 物品目录由调用方注入（`item.xlsx` 的注入行），这里不写任何数字。
 *
 * 2026-12-09 口径（用户拍板）：卖出分两条独立链路。
 * - **单件出售**：`unitPriceOf` 决定点击仓库 / 背包里的物品是否弹「出售」按钮，
 *   按 `item.xlsx::sell_price` 结算。
 * - **一键卖出**：`sellStashBelow` 只收**当前仓库页**的收藏品，且品质**严格低于**
 *   下拉框选的档位；`previewStashSale` 与实际卖出同源，弹框里的金币不是另算一遍。
 *   旧的 `sellTreasure` 保留给历史护栏/调用方，但 UI 不再挂它。
 *
 * 2026-12-10 口径（用户拍板）：单件出售白名单再加 `弹药 | 消耗品`，于是点击
 * 弓箭 / 红蓝药 / 维修锉刀也弹「出售」，按 `sell_price` 换钱；一叠按件数结算
 * （页面 `unitPriceOf × M.itemCount`，与 `stackCount` 同源）。
 * **一键卖出口径不变**：仍只收当前仓库页的收藏品，补给不会被一键清掉。
 *
 * 2026-12-13 口径（用户拍板）：三把白武器 `sell_price` 改 0 后仍要有出售按键，
 * 0 金成交当作清仓出口；能不能卖由 `canSellUnit` 判，价格由 `unitPriceOf` 给，
 * 两者分开，不再拿 `price > 0` 当可卖判据。
 *
 * 三条不变式：
 * 1. 价格与品质只读注入的目录行，这里不写任何数字。
 * 2. **原地 `splice`**：调用方传进来的是唯一权威状态，重建对象会让页面指向旧空壳。
 * 3. 返回的 `lines` 只用于日志，幂等：卖两次第二次是 0。
 */

/** 品质阶梯，顺序即强弱；未知品质 = -1（保守地永远不满足"低于"）。 */
export const QUALITY_ORDER: readonly string[] = ['白', '绿', '蓝', '紫', '橙', '暗金'];

export function qualityRank(quality?: string): number {
  return QUALITY_ORDER.indexOf(quality ?? '');
}

/** `item.xlsx` 的注入行（只需这几个字段），字段名与生成物一致。 */
export interface ItemCatalogRow {
  readonly id: string;
  readonly item_type: string;
  readonly sell_price?: number;
  /** 一键卖出的品质阈值要用；老调用方不传时该行不会被阈值筛中。 */
  readonly quality?: string;
}

/** 一件能卖的东西只要 defId（`PlacedItem` / `ItemInstance` 都满足）。 */
interface Sellable {
  readonly defId: string;
  /** 堆叠数量（兼容老存档 / 弹药与消耗品）。缺省 1 —— 老存档不写这个字段。 */
  readonly count?: number;
}

/**
 * 这一格有几件。**故意和 `inventory.ts::itemCount()` 同一条规则**：本文件零 import
 * 才能被转成独立页脚本，所以读法照着抄一行；两处不一致会让"卖出后金币少了"
 * 这种错永远查不出来（`trade.test.ts` 里钉了 5 件 = 5 倍价）。
 */
function stackCount(item: Sellable): number {
  const n = item.count;
  return Number.isFinite(n) && (n as number) >= 1 ? Math.round(n as number) : 1;
}

/** 卖出时能看到的三个容器。结构上不需要 import `InventoryState`。 */
export interface TreasureHold {
  bag: Sellable[];
  stash: Sellable[];
  safe?: Sellable[];
  /**
   * 多仓库：已解锁页的**原数组引用**。传了就完全取代单页 `stash`；
   * 不传 = 老口径（只卖当前那一页）。`splice` 必须直接作用在状态上。
   */
  stashPages?: readonly Sellable[][];
}

/** 容器顺序固定（背包 → 保险格 → 仓库各页），明细顺序才不会跳。 */
function containersOf(hold: TreasureHold): Sellable[][] {
  const pages = hold.stashPages && hold.stashPages.length > 0 ? hold.stashPages : [hold.stash];
  return [hold.bag, hold.safe ?? [], ...pages];
}

export interface SellLine {
  readonly id: string;
  readonly count: number;
  readonly gold: number;
}

export interface SellResult {
  /** 本次卖出得到的总金币（0 = 没有可卖的）。 */
  readonly gold: number;
  /** 按 id 汇总的明细，顺序 = 容器顺序（背包 → 保险格 → 仓库）。 */
  readonly lines: readonly SellLine[];
}

/** 这个 id 的单价；不是收藏品 / 不在目录里 / 无价 = 0（不可卖）。 */
export function priceOf(rows: readonly ItemCatalogRow[], defId: string): number {
  const row = rows.find((r) => r.id === defId);
  if (row === undefined || row.item_type !== '收藏品') return 0;
  return Number.isFinite(row.sell_price) && (row.sell_price as number) > 0 ? row.sell_price as number : 0;
}

/**
 * 单件出售的 `item_type` 白名单：收藏品 / 装备 / 补给（弹药弓箭、消耗品药水与锉刀）。
 * 一键卖出走 `priceOf`，只认收藏品 —— 两条链路的筛选口径刻意不同。
 */
const UNIT_SELL_TYPES: readonly string[] = ['收藏品', '武器', '护甲', '弹药', '消耗品'];

/**
 * 单件出售的**可卖判据**（2026-12-13 用户拍板）：白名单内且表里明确写了
 * `sell_price >= 0` 就弹「出售」按钮，**0 价照常成交**（三把白武器改成 0 金免费领取后，
 * 仍要能靠出售清掉，不能只剩「穿戴」）。表外 / 非白名单 / 没写价 = 不可卖。
 * 页面用这一个函数决定按钮与成交，不许再用 `price > 0` 反推能不能卖。
 */
export function canSellUnit(rows: readonly ItemCatalogRow[], defId: string): boolean {
  const row = rows.find((r) => r.id === defId);
  if (row === undefined) return false;
  if (!UNIT_SELL_TYPES.includes(row.item_type)) return false;
  return Number.isFinite(row.sell_price) && (row.sell_price as number) >= 0;
}

/** 单件出售的单价：白名单内读 `sell_price`，0 价合法（能不能卖看 `canSellUnit`）。 */
export function unitPriceOf(rows: readonly ItemCatalogRow[], defId: string): number {
  const row = rows.find((r) => r.id === defId);
  if (row === undefined) return 0;
  if (!UNIT_SELL_TYPES.includes(row.item_type)) return 0;
  return Number.isFinite(row.sell_price) && (row.sell_price as number) > 0 ? row.sell_price as number : 0;
}

/**
 * 把所有收藏品卖掉，原地删掉它们，返回金币与明细。
 *
 * **原地修改**（`splice`）而不是重新赋值，这样调用方传进来的仍是同一个
 * `InventoryState` 对象 —— 局外只有这一份权威状态，重建对象会让页面的
 * `state` 引用指向旧的空壳。
 */
export function sellTreasure(
  hold: TreasureHold,
  rows: readonly ItemCatalogRow[],
): SellResult {
  const counts = new Map<string, number>();
  const containers: Sellable[][] = containersOf(hold);
  for (const list of containers) {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const item = list[i]!;
      if (priceOf(rows, item.defId) <= 0) continue;
      // 老存档里一叠 5 件 = 5 件，不是 1 件；否则堆叠态会让金币收入腰斩。
      counts.set(item.defId, (counts.get(item.defId) ?? 0) + stackCount(item));
      list.splice(i, 1);
    }
  }
  const lines: SellLine[] = [];
  let gold = 0;
  for (const [id, count] of counts) {
    const value = priceOf(rows, id) * count;
    gold += value;
    lines.push({ id, count, gold: value });
  }
  return { gold, lines };
}

/** 背包里还剩多少**件**能卖的（UI 用它决定按钮是否可点）。堆叠按件数算。 */
export function treasureCount(hold: TreasureHold, rows: readonly ItemCatalogRow[]): number {
  let n = 0;
  for (const list of containersOf(hold)) {
    for (const item of list) if (priceOf(rows, item.defId) > 0) n += stackCount(item);
  }
  return n;
}

/** 一键卖出的命中项：只扫 `hold.stash`（当前仓库页的引用别名）。 */
interface StashSaleHit {
  readonly index: number;
  readonly id: string;
  readonly price: number;
  readonly count: number;
}

/** 预览与实际卖出的**唯一**筛选口径：收藏品 + 品质严格低于阈值 + 有价。 */
function stashHits(
  hold: TreasureHold, rows: readonly ItemCatalogRow[], belowQuality: string,
): StashSaleHit[] {
  const limit = qualityRank(belowQuality);
  if (limit < 0) return [];
  const out: StashSaleHit[] = [];
  for (let i = 0; i < hold.stash.length; i += 1) {
    const item = hold.stash[i]!;
    const row = rows.find((r) => r.id === item.defId);
    if (row === undefined) continue;
    const rank = qualityRank(row.quality);
    if (rank < 0 || rank >= limit) continue;
    const price = priceOf(rows, item.defId);
    if (price <= 0) continue;
    out.push({ index: i, id: item.defId, price, count: stackCount(item) });
  }
  return out;
}

function sumHits(hits: readonly StashSaleHit[]): SellResult {
  const order: string[] = [];
  const byId = new Map<string, { count: number; gold: number }>();
  for (const hit of hits) {
    if (!byId.has(hit.id)) { byId.set(hit.id, { count: 0, gold: 0 }); order.push(hit.id); }
    const acc = byId.get(hit.id)!;
    acc.count += hit.count;
    acc.gold += hit.price * hit.count;
  }
  const lines: SellLine[] = order.map((id) => ({ id, ...byId.get(id)! }));
  return { gold: lines.reduce((n, l) => n + l.gold, 0), lines };
}

/** 弹框用的预览：不动状态，金额与 `sellStashBelow` 完全同源。 */
export function previewStashSale(
  hold: TreasureHold, rows: readonly ItemCatalogRow[], belowQuality: string,
): SellResult {
  return sumHits(stashHits(hold, rows, belowQuality));
}

/** 确认后执行：原地删掉当前仓库页里命中的收藏品，返回金币与明细。 */
export function sellStashBelow(
  hold: TreasureHold, rows: readonly ItemCatalogRow[], belowQuality: string,
): SellResult {
  const hits = stashHits(hold, rows, belowQuality);
  const result = sumHits(hits);
  // 倒序 splice，下标才不会因为前面的删除而漂移。
  for (let i = hits.length - 1; i >= 0; i -= 1) hold.stash.splice(hits[i]!.index, 1);
  return result;
}
