/**
 * META — 商店（设计 5.2 的「金币出口」）。
 *
 * 金币的**唯一来源**是卖收藏品（`trade.ts`）。如果金币只能看不能花，那条经济链就是
 * 断的 —— 本文件就是那半个出口：补给（红 / 蓝药）、白档武器与箭矢、容器扩容。
 *
 * PURE LOGIC, zero imports（与 `inventory.ts` / `affix.ts` / `trade.ts` 同一条规则）：
 * 价目表由调用方注入（`tables/shop.xlsx` 的生成物），这里**一个数字都不写**。
 *
 * 四条约束：
 * 1. **先看钱，再看背包 / 能不能解锁，最后才扣钱**。背包满时一件都不扣 —— "钱花了东西没进包"
 *    是最难解释、也最容易被当成 bug 的失败方式。
 * 2. **容器扩容各自独立解锁**（2026-12-10 用户拍板）：四种保险格
 *    （2×2 / 2×3 / 3×3 / 2×4）是四件商品，可任意顺序买、买过的不重复扣钱；
 *    背包两档（6×10 / 6×12）按面积往上扩。**规格名一律按「行×列」书写**，
 *    表里的 `safe_cols` / `safe_rows` 仍是列 / 行（例：2×4 = cols 4, rows 2）。
 *    选哪一款已解锁的保险格在**局外**
 *    保险格面板，出征时固化进 `RunLoadout.grid`（进 S / hash，CVM 同源）。
 * 3. **解锁只写在存档状态上**（`inventory.ts::unlockSafe()` / `unlockBag()`），
 *    不改 `SAFE` / `BAG` 常量 —— 常量是进程级的，改一次会把局内快照、单测和读档一起带跑。
 * 4. **价格、规格、件数与筛选分类是表的事**。想调价 / 加一种补给 / 换档位，
 *    改 `shop.xlsx` 再导表，代码不动；分类只在本文件的 `SHOP_CATEGORIES` / `SHOP_FILTERS` 里列顺序。
 * 5. **`locked=1` 的行只展示、不售卖**（2026-12-10 用户：橙 / 暗金装备让玩家知道
 *    有比紫更高的品质，但只能进地图打出来）。锁定行没有价格，也不进任何购买路径。
 */

/** `shop.xlsx` 一行。字段名与生成物一致，注入后不用再映射。 */
export interface ShopRow {
  readonly id: string;
  readonly name: string;
  /** `potion` / `item` = 买物品（写进背包）；`safe` / `bag` = 容器扩容。 */
  readonly kind: string;
  /** 物品行的物品 id（`item.xlsx`）；扩容行留空字符串。 */
  readonly item_id: string;
  /** 一次买几件（物品行；箭矢 10 支一叠、武器 1 件）。 */
  readonly qty: number;
  readonly price: number;
  /** `safe` 行规格的列数；其余 0。 */
  readonly safe_cols: number;
  /** `safe` 行规格的行数；其余 0。 */
  readonly safe_rows: number;
  /** `bag` 行规格的列数；其余 0。 */
  readonly bag_cols: number;
  /** `bag` 行规格的行数；其余 0。 */
  readonly bag_rows: number;
  /** 筛选分类（`shop.xlsx` 的 category 列）；五个取值见 `SHOP_CATEGORIES`。 */
  readonly category: string;
  /** `1` = 只展示不可购买（页面置暗 + 文案「不可购买」）；`0` = 正常售卖。 */
  readonly locked: number;
}

/**
 * 商店面板的五个商品分类（2026-12-10）。每一行商品在 `shop.xlsx` 里必须自带
 * category，页面不写第二份分类映射。
 */
export const SHOP_CATEGORIES = ['武器', '防具', '消耗品', '背包', '保险格'] as const;

/** 「全部」不是表里的分类，只是筛选条最左边、默认选中的那个按钮。 */
export const SHOP_ALL_CATEGORY = '全部';

/** UI 按钮顺序：全部 + 五类，单选组恒有且只有一个选中。 */
export const SHOP_FILTERS = [SHOP_ALL_CATEGORY, ...SHOP_CATEGORIES] as const;

/** 单选筛选：「全部」（或规则没加载时的空值）显示全部，否则只留这一类。 */
export function filterOffers(rows: readonly ShopRow[], category: string): ShopRow[] {
  if (!category || category === SHOP_ALL_CATEGORY) return rows.slice();
  return rows.filter((r) => String(r.category) === category);
}

/**
 * 新号起始金币（**开发期取值**，与 4.0「初始赠送 2 格保险格」同一类兜底：
 * 防止新手第一局连一瓶药都买不起的死循环）。
 * 想改就改这一个数 —— 局外页面与平台存档都读它，没有第二份副本。
 */
export const STARTING_GOLD = 500;

export type BuyOutcome = 'bought' | 'poor' | 'maxed' | 'full' | 'locked';

interface Wallet {
  gold: number;
}

/** 局外已解锁的容器规格（`inventory.ts` 的读法同源，这里只做结构约定）。 */
export interface OwnedCapacity {
  readonly safes: readonly { readonly cols: number; readonly rows: number }[];
  readonly bag: { readonly cols: number; readonly rows: number };
}

function priceOf(row: ShopRow): number {
  return Number.isFinite(row.price) && row.price > 0 ? Math.round(row.price) : 0;
}

function qtyOf(row: ShopRow): number {
  return Number.isFinite(row.qty) && row.qty >= 1 ? Math.round(row.qty) : 1;
}

/**
 * 金币够不够（2026-12-12 用户拍板：三把白武器 0 价 = 免费领取）。
 * 只认**表里显式填的** 0 或正数；漏填 / 负数 / 非有限数一律按买不起，
 * 否则表里的空单元格会被当成 0 价白送东西。锁定行仍由 `buyItem` / `offerStatus` 拦。
 */
export function canAfford(row: ShopRow, gold: number): boolean {
  const priced = Number.isFinite(row.price) && row.price >= 0;
  return priced && gold >= priceOf(row);
}

/** 扩容行（保险格 / 背包），其余都是买物品。 */
export function isCapacity(row: ShopRow): boolean {
  return row.kind === 'safe' || row.kind === 'bag';
}

/** 表里这一行是不是「只展示不可购买」（橙 / 暗金装备，只能进地图打出来）。 */
export function isLocked(row: ShopRow): boolean {
  return Number(row.locked) === 1;
}

/** 表里这一行卖的规格；非扩容行 / 坏数据返回 null。 */
export function capacityOf(row: ShopRow): { cols: number; rows: number } | null {
  if (!isCapacity(row)) return null;
  const cols = row.kind === 'safe' ? Number(row.safe_cols) : Number(row.bag_cols);
  const rows = row.kind === 'safe' ? Number(row.safe_rows) : Number(row.bag_rows);
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1) return null;
  return { cols, rows };
}

/** 扩容档位（表里写乱顺序也不影响，UI 按表顺序渲染）。 */
export function capacityOffers(rows: readonly ShopRow[]): ShopRow[] {
  return rows.filter((r) => capacityOf(r) !== null);
}

/** 这一档是不是已经拥有（保险格看已解锁清单，背包看当前面积）。 */
export function capacityOwned(row: ShopRow, owned: OwnedCapacity): boolean {
  const size = capacityOf(row);
  if (size === null) return false;
  if (row.kind === 'safe') {
    return owned.safes.some((s) => s.cols === size.cols && s.rows === size.rows);
  }
  return owned.bag.cols * owned.bag.rows >= size.cols * size.rows;
}

/** 某一行现在的状态（UI 据此禁用按钮 / 改文案）。 */
export function offerStatus(
  row: ShopRow,
  rows: readonly ShopRow[],
  gold: number,
  owned: OwnedCapacity,
): 'ok' | 'poor' | 'maxed' | 'locked' {
  // `rows` 留在签名里：表是唯一数据源，未来加档位约束时不必改调用点。
  void rows;
  if (isLocked(row)) return 'locked';
  if (isCapacity(row) && (capacityOf(row) === null || capacityOwned(row, owned))) return 'maxed';
  if (!canAfford(row, gold)) return 'poor';
  return 'ok';
}

/**
 * 买一件物品（药 / 箭 / 白档武器）。
 *
 * `put` 是调用方注入的「放进背包」动作，返回是否成功 —— 它必须是**要么全放、
 * 要么什么都不做**（`inventory.ts::addToBag()` 满足这一条）。放不进去就返回 `'full'`
 * 且**不扣钱**：先扣钱再失败，等于把玩家的金币烧掉。
 * 扩容行不走这里：解锁由 `buyCapacity` 单独守（非扩容即物品）。
 */
export function buyItem(row: ShopRow, wallet: Wallet, put: () => boolean): BuyOutcome {
  if (isLocked(row)) return 'locked';
  if (isCapacity(row)) return 'maxed';
  if (!canAfford(row, wallet.gold)) return 'poor';
  if (!put()) return 'full';
  wallet.gold = Math.max(0, Math.round(wallet.gold - priceOf(row)));
  return 'bought';
}

/**
 * 买一档容器扩容。顺序与 `buyItem` 一致：先看钱 → 再解锁 → 最后扣钱。
 * `apply` 由调用方注入（`inventory.ts::unlockSafe()` / `unlockBag()`），
 * 返回 false = 状态拒绝了这次解锁，同样不扣钱。
 */
export function buyCapacity(
  row: ShopRow,
  wallet: Wallet,
  owned: OwnedCapacity,
  apply: (size: { cols: number; rows: number }) => boolean,
): BuyOutcome {
  if (isLocked(row)) return 'locked';
  const size = capacityOf(row);
  if (size === null || capacityOwned(row, owned)) return 'maxed';
  if (!canAfford(row, wallet.gold)) return 'poor';
  if (!apply(size)) return 'maxed';
  wallet.gold = Math.max(0, Math.round(wallet.gold - priceOf(row)));
  return 'bought';
}

/** UI 用的一行文案（价格 + 件数），避免页面各写一份格式。 */
export function offerLabel(row: ShopRow): string {
  if (isLocked(row)) return row.name;
  const money = `${priceOf(row)} 金`;
  if (isCapacity(row)) return `${row.name} · ${money}`;
  const qty = qtyOf(row);
  return `${row.name}${qty > 1 ? ` ×${qty}` : ''} · ${money}`;
}

export { priceOf as shopPriceOf, qtyOf as shopQtyOf };
