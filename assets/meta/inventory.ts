/**
 * META — grid inventory, stash and equipment.
 *
 * PURE LOGIC: no DOM, no engine, no imports. This file is the single source of
 * truth. `scripts/build-meta-ui.mjs` transpiles it verbatim into
 * `meta-ui/inventory.js` so the standalone page cannot drift from unit tests.
 *
 * Grid convention: the first number of "N x M" is COLUMNS (width), the second
 * is ROWS (height). Bag = 5 cols x 8 rows (40 cells), each stash page = 16 cols
 * x 30 rows (480 cells). A longsword occupies 2 cols x 3 rows. If the design
 * later wants rows x cols instead, only BAG / STASH need to change.
 *
 * Item definitions live here only until the Excel table arrives. When
 * `assets/resource/tables/items.xlsx` is supplied, a converter will generate
 * ITEM_DEFS; nothing else in this file should need to change.
 *
 * The rules in this file are SHARED by both heaps: the lobby runs them in the
 * main window, the Engine Worker runs them on its own in-run state. What is
 * NOT shared is the state object itself — see the transfer section at the end.
 */

export type ContainerId = 'bag' | 'stash' | 'safe';

export interface GridSpec {
  readonly cols: number;
  readonly rows: number;
  readonly label: string;
}

export const BAG: GridSpec = { cols: 8, rows: 6, label: '背包' };
export const STASH: GridSpec = { cols: 16, rows: 30, label: '仓库' };

/**
 * 一共三个仓库（1 号默认解锁，2 / 3 号花金币开）。
 * 页数是**结构常量**，价格与档位在 `tables/stash.xlsx`，代码不写第二份数字。
 */
export const STASH_PAGES = 3;

/* ---------------------------------- 保险格 --------------------------------- *
 * 设计 4 / 5.2：死亡掉落范围是「已穿戴 10 个装备槽 + 背包全部」，**保险格除外**。
 *
 * 2026-11-15 用户拍板：保险格**不是背包里的一块区域，而是独立容器**（对标三角洲行动的
 * 保险箱）—— 否则玩家会以为"背包前两格被占了"，而且自动拾取会偷偷把东西塞进去
 * 变成"静默保险"。独立容器从结构上就没有这两个问题：它有自己的面板、自己的格子，
 * 东西只能手动拖进去。
 *
 * 2026-12-10 用户拍板（二维规格 + 出征固化）：商店卖**四种独立的保险格规格**
 * （2×2 / 2×3 / 3×3 / 2×4），各自解锁；在**局外**保险格面板选择本局用哪一个，
 * 出征时固化进 `RunLoadout`。背包扩容两档（6×10 / 6×12）。
 *
 * **规格名一律按「行×列」书写**（用户 2026-12-10 二次拍板）：`2×4` = 2 行 4 列，
 * 即 `cols=4, rows=2`；代码 / 表里的 `cols` / `rows` 仍是列 / 行，判定与绘制同源。
 * 保险格、背包、商品名、选择器文案都按这一个口径，别再按 `cols×rows` 拼字符串。
 *
 * **规格不是 V 层布局参数**：`canPlace()` / `findFirstFit()` / `collectDrop()` /
 * `applyRunCommand()` / `splitOnDeath()` 全用它判定，跑在帧同步的 `stepAll()` 里，
 * 结果写进 `runInventory`（`state-hash.ts::PLAYER_KEYS` 已覆盖 ⇒ 自动进 hash）。
 * 所以本局生效的规格必须由 CVM 开局快照同源下发，绝不各端读本机存档；
 * 已解锁清单是局外商店账本，**不进 S**。
 *
 * 两条规则（别在这里发明第三条）：
 * 1. **保险格只装得下它自己的格子能装的东西**。新号赠送 1×2（2 格，2 列 1 行，
 *    2026-12-10 用户改口径：由原来的 2×1 横过来），扩容规格与价格在
 *    `tables/shop.xlsx`，代码不写第二份数字。
 * 2. **穿戴中的 10 个装备槽永远是风险**，不进保险格 —— 否则「带什么下场」这个决定就没了。
 */
export const SAFE: GridSpec = { cols: 2, rows: 1, label: '保险格' };

/** 版面 / 兼容旧档的上限。新规格最大 4 列 × 3 行，背包最大 12 列 × 6 行。 */
export const SAFE_MAX_COLS = 5;
export const SAFE_MAX_ROWS = 4;
export const BAG_MAX_COLS = 12;
export const BAG_MAX_ROWS = 6;

/** 存档 / 载荷里的二维规格（不带 label：判定与 V 共用同一份尺寸）。 */
export interface GridSize {
  readonly cols: number;
  readonly rows: number;
}

/** 出征固化的容器尺寸。挂在 `runInventory` 上进 S / hash，来源只能是 CVM 快照。 */
export interface RunGrid {
  readonly bagCols: number;
  readonly bagRows: number;
  readonly safeCols: number;
  readonly safeRows: number;
}

export const CONTAINERS: Record<ContainerId, GridSpec> = {
  bag: BAG,
  stash: STASH,
  safe: SAFE,
};

/** 规格的显示 / 比较键（UI 选择器用，判定层不依赖它）。 */
export function sizeKey(size: GridSize): string {
  return `${size.cols}x${size.rows}`;
}

/** 数值清洗：脏数据一律回落成合法二维规格，绝不让网格变成 NaN 宽。 */
function cleanSize(raw: unknown, min: GridSize, max: GridSize): GridSize {
  if (raw === null || typeof raw !== 'object') return { cols: min.cols, rows: min.rows };
  const obj = raw as { cols?: unknown; rows?: unknown };
  const cols = Number.isFinite(obj.cols) ? Math.round(obj.cols as number) : min.cols;
  const rows = Number.isFinite(obj.rows) ? Math.round(obj.rows as number) : min.rows;
  return {
    cols: Math.max(min.cols, Math.min(max.cols, cols)),
    rows: Math.max(min.rows, Math.min(max.rows, rows)),
  };
}

const BAG_DEFAULT: GridSize = { cols: BAG.cols, rows: BAG.rows };
const SAFE_DEFAULT: GridSize = { cols: SAFE.cols, rows: SAFE.rows };
const BAG_MAX: GridSize = { cols: BAG_MAX_COLS, rows: BAG_MAX_ROWS };
const SAFE_MAX: GridSize = { cols: SAFE_MAX_COLS, rows: SAFE_MAX_ROWS };

/** 当前生效的背包尺寸（缺省 = 6×8，即 8 列 6 行）。 */
export function bagSpecOf(state: InventoryState): GridSize {
  return cleanSize(state.bagGrid, BAG_DEFAULT, BAG_MAX);
}

/** 当前生效的保险格尺寸（缺省 = 赠送的 1×2；老存档的 `safeCols` 仍认）。 */
export function safeSpecOf(state: InventoryState): GridSize {
  if (state.safeGrid !== undefined) return cleanSize(state.safeGrid, SAFE_DEFAULT, SAFE_MAX);
  const cols = Number.isFinite(state.safeCols)
    ? Math.max(SAFE.cols, Math.min(SAFE_MAX_COLS, Math.round(state.safeCols as number)))
    : SAFE_DEFAULT.cols;
  const rows = Number.isFinite(state.safeRows)
    ? Math.max(SAFE.rows, Math.min(SAFE_MAX_ROWS, Math.round(state.safeRows as number)))
    : SAFE_DEFAULT.rows;
  return { cols, rows };
}

/** 新号赠送规格（也是选择器的第一个选项）。 */
export function defaultSafeSize(): GridSize {
  return { cols: SAFE_DEFAULT.cols, rows: SAFE_DEFAULT.rows };
}

export function defaultBagSize(): GridSize {
  return { cols: BAG_DEFAULT.cols, rows: BAG_DEFAULT.rows };
}

/**
 * 已解锁的保险格规格（**局外账本**）：恒含赠送的 1×2，其余由商店解锁，去重后
 * 按面积 / 列 / 行稳定排序。返回副本，防止外部直接改状态里的数组。
 */
export function unlockedSafesOf(state: InventoryState): GridSize[] {
  const out: GridSize[] = [defaultSafeSize()];
  const list = Array.isArray(state.unlockedSafes) ? state.unlockedSafes : [];
  for (const raw of list) {
    const size = cleanSize(raw, SAFE_DEFAULT, SAFE_MAX);
    if (!out.some((s) => s.cols === size.cols && s.rows === size.rows)) out.push(size);
  }
  return out.sort((a, b) => (a.cols * a.rows - b.cols * b.rows) || (a.cols - b.cols) || (a.rows - b.rows));
}

/** 解锁一款保险格规格（商店注入的动作）。重复解锁返回 false，不重复扣钱。 */
export function unlockSafe(state: InventoryState, size: GridSize): boolean {
  const next = cleanSize(size, SAFE_DEFAULT, SAFE_MAX);
  if (unlockedSafesOf(state).some((s) => s.cols === next.cols && s.rows === next.rows)) return false;
  state.unlockedSafes = [...unlockedSafesOf(state), { cols: next.cols, rows: next.rows }];
  return true;
}

/** 解锁一档背包（商店注入的动作）。只能往上扩，重复 / 回退返回 false。 */
export function unlockBag(state: InventoryState, size: GridSize): boolean {
  const next = cleanSize(size, BAG_DEFAULT, BAG_MAX);
  const cur = bagSpecOf(state);
  if (next.cols * next.rows <= cur.cols * cur.rows) return false;
  state.bagGrid = { cols: next.cols, rows: next.rows };
  return true;
}

/**
 * **局外**选择本局用哪个已解锁的保险格。
 *
 * 缩到装不下现有保险格物品的规格一律拒绝（不动状态），否则那些东西会变成
 * 「在网格之外、阵亡却又跟着回家」的幽灵物品。局内不能调它：切换只发生在
 * 大厅，出征时固化进 `RunLoadout.grid`。
 */
export function selectSafe(state: InventoryState, size: GridSize): boolean {
  const next = cleanSize(size, SAFE_DEFAULT, SAFE_MAX);
  if (!unlockedSafesOf(state).some((s) => s.cols === next.cols && s.rows === next.rows)) return false;
  for (const item of state.safe ?? []) {
    const fp = footprintOf(item);
    if (item.col + fp.cols > next.cols || item.row + fp.rows > next.rows) return false;
  }
  state.safeGrid = { cols: next.cols, rows: next.rows };
  state.safeCols = next.cols;
  state.safeRows = next.rows;
  return true;
}

/**
 * **某个存档实际的容器网格**。仓库是常量；背包与保险格按状态里的二维规格走。
 *
 * 为什么不做成 `CONTAINERS.safe` 就地改：那是模块级常量，改一次会影响同一进程里的
 * 每一份状态（局外 + 局内快照 + 单测），而且存档读回来的瞬间就串味了。
 */
export function containerSpec(state: InventoryState, container: ContainerId): GridSpec {
  if (container === 'safe') {
    const size = safeSpecOf(state);
    return { cols: size.cols, rows: size.rows, label: SAFE.label };
  }
  if (container === 'bag') {
    const size = bagSpecOf(state);
    return { cols: size.cols, rows: size.rows, label: BAG.label };
  }
  return CONTAINERS.stash;
}

/** 保险格当前列数（兼容旧读法；新代码请用 `safeSpecOf()`）。 */
export function safeColsOf(state: InventoryState): number {
  return safeSpecOf(state).cols;
}

/**
 * 老的一维扩容接口，只给旧单测 / 旧存档兼容用。商店现在走 `unlockSafe()` +
 * `selectSafe()`；`setSafeCols()` 不碰解锁清单。
 */
export function setSafeCols(state: InventoryState, cols: number): boolean {
  const next = Math.max(SAFE.cols, Math.min(SAFE_MAX_COLS, Math.round(cols)));
  if (next <= safeColsOf(state)) return false;
  state.safeCols = next;
  return true;
}

/** 已解锁的仓库页数（1..STASH_PAGES）；缺省 / 脏值 = 赠送的 1 号仓库。 */
export function unlockedStashesOf(state: InventoryState): number {
  const n = state.unlockedStashes;
  if (!Number.isFinite(n)) return 1;
  return Math.max(1, Math.min(STASH_PAGES, Math.round(n as number)));
}

/** 当前选中的**页下标**（0-based，只可能落在已解锁页里）。 */
export function activeStashOf(state: InventoryState): number {
  const n = state.activeStash;
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(unlockedStashesOf(state) - 1, Math.round(n as number)));
}

/**
 * 已解锁的仓库页（**原数组引用**，不是副本）：卖出收藏品 / 工坊要扫全部已解锁页，
 * `splice` 必须直接作用在状态上。局内状态没有 `stashes`，回落到它唯一的空 `stash`。
 */
export function stashPagesOf(state: InventoryState): PlacedItem[][] {
  const pages = state.stashes;
  if (!Array.isArray(pages) || pages.length !== STASH_PAGES) {
    return [Array.isArray(state.stash) ? state.stash : []];
  }
  return pages.slice(0, unlockedStashesOf(state)).filter(Array.isArray);
}

/**
 * 切到某个**已解锁**仓库。切页只改 `activeStash` 并把 `stash` 重新指向那一页，
 * 物品一件都不动。返回 false = 页不存在 / 还没解锁 / 局内快照。
 */
export function selectStash(state: InventoryState, index: number): boolean {
  normalizeContainers(state);
  const i = Math.round(index);
  if (!Number.isFinite(index) || i !== index || i < 0 || i >= unlockedStashesOf(state)) return false;
  const page = state.stashes?.[i];
  if (!Array.isArray(page)) return false;
  state.activeStash = i;
  state.stash = page;
  return true;
}

/**
 * 解锁**下一页**（`index` 是 0-based，必须正好等于当前已解锁页数，不许跳级 / 重复付款）。
 * 金币与价格在 `assets/meta/stash.ts` 里结算，这里只管状态。
 */
export function unlockNextStash(state: InventoryState, index: number): boolean {
  normalizeContainers(state);
  const unlocked = unlockedStashesOf(state);
  const i = Math.round(index);
  if (!Number.isFinite(index) || i !== index || i !== unlocked || unlocked >= STASH_PAGES) return false;
  state.unlockedStashes = unlocked + 1;
  return true;
}

/**
 * 老存档 / 旧消息里没有 `safe` / `stashes` 字段时补空容器。
 *
 * 不放在 `createInventoryState()` 里就够了吗？不够：读存档、跨堆快照、手改数据都可能
 * 送来一个缺字段的对象。所有入口（读盘 / 出征 / 结算 / 存档写入前）都过这一道，
 * 后面的代码就能假设三个容器都在。
 *
 * **多仓库的引用口径**：`stashes` 是三页的权威，`stash` 是"当前选中页"的同一引用别名
 * ——所有既有规则（`canPlace` / `findFirstFit` / `trade` / 验收脚本）只认 `stash`，
 * 因此切页必须重绑引用，绝不能复制数组，否则拖一件东西会只改到副本。
 */
export function normalizeContainers(state: InventoryState): void {
  if (!Array.isArray(state.bag)) state.bag = [];
  if (!Array.isArray(state.stash)) state.stash = [];
  if (!Array.isArray(state.safe)) state.safe = [];
  // 保险格扩容（商店批次）：缺字段 = 赠送的 2 列 1 行；乱写（0 / 负数 / NaN / 超上限）
  // 一律回落成合法值，否则 `canPlace()` 会用 NaN 宽度算出一个永远放不下的格子。
  if (state.safeCols !== undefined) {
    if (!Number.isFinite(state.safeCols) || state.safeCols < SAFE.cols) {
      delete state.safeCols;
    } else {
      state.safeCols = Math.min(SAFE_MAX_COLS, Math.round(state.safeCols));
    }
  }
  if (state.safeRows !== undefined) {
    if (!Number.isFinite(state.safeRows) || state.safeRows < SAFE.rows) {
      delete state.safeRows;
    } else {
      state.safeRows = Math.min(SAFE_MAX_ROWS, Math.round(state.safeRows));
    }
  }
  // 二维规格 / 解锁清单：只对已存在的字段做清洗，不给缺省状态凭空加字段
  // （局内快照靠「字段缺失」表达默认值，两端必须逐位一致）。
  if (state.safeGrid !== undefined) state.safeGrid = cleanSize(state.safeGrid, SAFE_DEFAULT, SAFE_MAX);
  if (state.bagGrid !== undefined) state.bagGrid = cleanSize(state.bagGrid, BAG_DEFAULT, BAG_MAX);
  if (state.unlockedSafes !== undefined) state.unlockedSafes = unlockedSafesOf(state);
  const pages = Array.isArray(state.stashes) ? state.stashes : null;
  let next: PlacedItem[][] | null = pages;
  if (next === null || next.length !== STASH_PAGES || next.some((p) => !Array.isArray(p))) {
    next = [];
    for (let i = 0; i < STASH_PAGES; i += 1) {
      // 老存档只有 `stash`：它就是 1 号仓库，不能凭空清空玩家的东西。
      const legacy = i === 0 ? state.stash : [];
      next.push(Array.isArray(pages?.[i]) ? pages![i]! : legacy);
    }
    state.stashes = next;
  }
  state.unlockedStashes = unlockedStashesOf(state);
  state.activeStash = activeStashOf(state);
  // 读档（深拷贝）会断开别名：一律以 `stashes` 为准重绑。
  state.stash = next[state.activeStash]!;
  for (const list of [state.bag, state.safe, ...next]) normalizeStackCounts(list);
}

export type EquipKind =
  | 'weapon'
  | 'ring'
  | 'necklace'
  | 'gloves'
  | 'helmet'
  | 'chest'
  | 'pants'
  | 'boots';

export interface ItemDef {
  readonly id: string;
  readonly name: string;
  /** Footprint in grid cells. */
  readonly cols: number;
  readonly rows: number;
  /** Which equipment slot kind accepts this item; null = not equippable. */
  readonly equip: EquipKind | null;
  readonly color: string;
  /**
   * Text glyph. Only a FALLBACK now: every surface (bag, stash, equipment
   * slot, ground drop, HUD slot) draws `art` -- a voxel model -- instead.
   */
  readonly glyph: string;
  /**
   * Voxel art key resolved by `voxel.ts::itemModel()`. 三类六档武器
   * （1 = 剑, 2 = 弓, 6 = 法杖）的 art 就是物品 id，直接索引各自的模型；
   * 其余按 id 前缀（3 = 箭, 4 = 收藏品）与装备种类组成 `"shape:accent"`。
   */
  readonly art: string;
  /**
   * 一格最多叠几个（`item.xlsx::stack_size`，设计 5.1「收藏品占背包格、可堆叠」）。
   * 1 = 不可叠（武器 / 护甲，一件一格）；>1 = 可叠（箭 10 / 药 5 / 收藏品）。
   */
  readonly stackSize: number;
  /**
   * 耐久上限（来自 `weapon.xlsx::durability`）。没有 = 不参与耐久（演示长剑 / 消耗品）。
   * 局外页面用它画武器槽下面那条细条；当前值在物品实例的 `durability` 上。
   */
  readonly durability?: number;
  /**
   * 悬停信息卡用的展示字段（2026-11-15）。都是**为读而存**的只读副本：
   * 数值权威仍是 `item.xlsx` / `weapon.xlsx`，这里只是让局外页面不必再自己 join 一次表。
   */
  readonly itemType?: string;
  readonly quality?: string;
  /** 品质底色；没有品质的演示物品（如 longsword）保持页面主题原色。 */
  readonly qBg?: string;
  readonly weaponSubtype?: string;
  readonly damageMin?: number;
  readonly damageMax?: number;
  /** 法术强度主词条区间（法杖）；信息卡上显示「法术强度」而不是「攻击伤害」。 */
  readonly spellMin?: number;
  readonly spellMax?: number;
  /**
   * 公共属性 `item.xlsx::sell_price`。信息卡据此显示「可卖 N 金」；
   * `meta/trade.ts` 只对收藏品结算 —— 价格只有一处。
   */
  readonly sellPrice?: number;
  /** 公共属性 `item.xlsx::desc`，信息卡上显示。 */
  readonly desc?: string;
  /** 暗金物品独有的独立介绍（`item.xlsx::lore`）。 */
  readonly lore?: string;
}

/**
 * Code-side fallback catalog. The authored `item.xlsx` rows are injected at
 * boot via `registerItemDefs()` (single-page shell) so battle loot ids such as
 * "10006" resolve to a real footprint / name in the meta inventory. Keeping
 * this file import-free lets `build-meta-ui.mjs` transpile it into one classic
 * browser script for the file:// standalone page.
 */
export const ITEM_DEFS: Record<string, ItemDef> = {
  longsword: {
    id: 'longsword',
    name: '长剑',
    cols: 2,
    rows: 3,
    equip: 'weapon',
    color: '#ffd166',
    glyph: '⚔',
    art: '10001',
    stackSize: 1,
  },
};

/** Item silhouettes the voxel library can draw (see `voxel.ts::ItemShape`). */
export type ItemArtShape =
  | 'blade' | 'greatsword' | 'bow' | 'staff' | 'arrow'
  | 'ring' | 'amulet' | 'gloves' | 'helmet' | 'chest' | 'pants' | 'boots'
  | 'ring_signet' | 'ring_wing' | 'ring_gem' | 'ring_vine'
  | 'necklace_plate' | 'necklace_gem' | 'gauntlet' | 'glove'
  | 'helm' | 'hood' | 'plate' | 'robe' | 'greaves' | 'wrap'
  | 'ironboots' | 'softboots'
  | 'potion' | 'whetstone' | 'treasure';

/** 5xxxx 防具/首饰：每个槽位按 id 里的 5 件一组分成若干系列，各有专属造型与铭文。 */
const ARMOR_SHAPES: Readonly<Record<string, readonly ItemArtShape[]>> = {
  ring: ['ring_signet', 'ring_gem', 'ring_vine', 'ring_wing'],
  necklace: ['necklace_plate', 'necklace_gem'],
  gloves: ['gauntlet', 'glove'],
  helmet: ['helm', 'hood'],
  chest: ['plate', 'robe'],
  pants: ['greaves', 'wrap'],
  boots: ['ironboots', 'softboots'],
};

/**
 * 品质阶梯（弱 → 强）的**唯一真源**。本文件零 import 且会被 build-meta-ui
 * 转译进 `meta-ui/inventory.js`，所以判定层（`combat/consumables.ts`）、掉落层
 * （`combat/loot.ts`）与主窗口壳层读的是同一份顺序，不会出现两套口径。
 */
export const QUALITY_ORDER: readonly string[] = ['白', '绿', '蓝', '紫', '橙', '暗金'];

/** 品质的档位序号；未知品质返回 -1（调用方必须显式拒绝，不能当最低档放行）。 */
export function qualityRank(quality: string | undefined | null): number {
  return QUALITY_ORDER.indexOf(quality ?? '');
}

/** Quality → voxel accent. Unknown qualities fall back to plain steel. */
const QUALITY_ACCENT: Record<string, string> = {
  白: 'steel', 绿: 'green', 蓝: 'blue', 紫: 'purple', 橙: 'orange', 暗金: 'gold',
};

/**
 * 固定配色的物品（不跟品质走）：只有红 / 蓝药。维修锉刀改成**按品质染色**
 * （`whetstone:steel/green/blue/purple/orange/gold`），颜色都在 `voxel.ts::ACCENTS` 里。
 */
const ITEM_ACCENT: Record<string, string> = { 30002: 'hp', 30003: 'mana' };

/**
 * 局内维修锉刀的 id 段：30004–30021（三档 20/50/100 × 六品质）。
 * 段内每一行都必须在 `consumable.xlsx` 有 `repair_amount > 0` 的效果行；
 * `loot.ts` 用那张表判定「不进掉落池」，两处口径由 tables.test.ts 对齐。
 */
export function isRepairToolId(defId: string): boolean {
  const n = Number(defId);
  return Number.isInteger(n) && n >= 30004 && n <= 30021;
}

/**
 * Which voxel silhouette an item shows. The authored id owns this when it is
 * one of the weapon/ammo ranges (1xxxx 剑 / 2xxxx 弓 / 3xxxx 箭 / 4xxxx 收藏品
 * / 6xxxx 法杖); otherwise the equipment kind decides, so future armour rows
 * need no extra wiring. 6xxxx 以前落进 `greatsword` 兜底成白铁剑，必须显式认。
 */
export function itemArtShape(defId: string, equip: EquipKind | null): ItemArtShape {
  if (defId === 'longsword') return 'blade';
  // 30002 红药 / 30003 蓝药：同一个药瓶模型，靠配色区分（`itemArtKey`）。
  if (defId === '30002' || defId === '30003') return 'potion';
  // 30004–30021 三档 × 六品质维修锉刀：同一个磨石模型，靠品质配色区分。
  if (isRepairToolId(defId)) return 'whetstone';
  switch (defId.charAt(0)) {
    case '1': return 'greatsword';
    case '2': return 'bow';
    case '3': return 'arrow';
    // 4xxxx = 收藏品（设计 5.1）：纯换金道具，不参与战斗。
    case '4': return 'treasure';
    // 6xxxx = 法杖：形状是「细杆 + 大头」，和剑 / 弓都不是一族。
    case '6': return 'staff';
    // 5xxxx = 防具/首饰：末三位每 5 件一组 = 一个系列（戒指 4 组，其余 2 组）。
    case '5': {
      const list = ARMOR_SHAPES[equip ?? ''];
      const series = Math.floor((Number(defId.slice(-3)) - 1) / 5);
      return list?.[series] ?? 'greatsword';
    }
    default: break;
  }
  switch (equip) {
    case 'ring': return 'ring';
    case 'necklace': return 'amulet';
    case 'gloves': return 'gloves';
    case 'helmet': return 'helmet';
    case 'chest': return 'chest';
    case 'pants': return 'pants';
    case 'boots': return 'boots';
    default: return 'greatsword';
  }
}

/** 三类六档武器的美术由物品 id 直接索引（voxel.ts::WEAPON_ART_BY_ID），不走 shape:accent。 */
const ID_ART_IDS: ReadonlySet<string> = new Set([
  '10001', '10002', '10003', '10004', '10005', '10006',
  '20001', '20002', '20003', '20004', '20005', '20006',
  '60001', '60002', '60003', '60004', '60005', '60006',
]);

export function itemArtKey(defId: string, quality?: string, equip?: EquipKind | null): string {
  if (ID_ART_IDS.has(defId)) return defId;
  const shape = itemArtShape(defId, equip ?? null);
  const accent = ITEM_ACCENT[defId] ?? QUALITY_ACCENT[quality ?? ''] ?? 'steel';
  return `${shape}:${accent}`;
}

/** Extra fields an authored item row may carry beyond the grid contract. */
export interface AuthoredItem {
  readonly id: string;
  readonly name: string;
  /** `item.xlsx::item_type`（武器 / 弹药 / 消耗品）。决定能不能装备、占几格。 */
  readonly item_type?: string;
  readonly quality?: string;
  /** 攻击力主词条区间（剑 / 弓）；法杖为 0。 */
  readonly damage_min?: number;
  readonly damage_max?: number;
  /** 法术强度主词条区间（法杖）；其余武器为 0。 */
  readonly spell_min?: number;
  readonly spell_max?: number;
  readonly durability?: number;
  /** `weapon.xlsx::weapon_subtype`（近战 / 远程 / 法术 / 子弹），信息卡上显示。 */
  readonly weapon_subtype?: string;
  /** `item.xlsx` 的公共属性：卖出价、介绍、暗金独立介绍、占格。 */
  readonly sell_price?: number;
  readonly desc?: string;
  readonly lore?: string;
  /** `item.xlsx::stack_size`：一格最多叠几个。缺省 1（不可叠）。 */
  readonly stack_size?: number;
  /** Grid footprint; defaults to the 2x3 weapon footprint. */
  readonly cols?: number;
  readonly rows?: number;
  readonly equip?: EquipKind | null;
  readonly color?: string;
  readonly glyph?: string;
}

/** Palette by quality, used only for the authored catalog. */
const QUALITY_COLOR: Record<string, string> = {
  白: '#dbe9f5', 绿: '#4ade80', 蓝: '#60a5fa',
  紫: '#c084fc', 橙: '#fb923c', 暗金: '#ffd166',
};

/**
 * 品质底色（格子区域）：暗一档的同系色，物品图 / 名字压在上面仍有对比度。
 * 与 `QUALITY_COLOR` 同源同档，页面不许再写第二份色号。
 * 口径（用户 2026-12-06）：品质由名字颜色 + 物品占据格子的背景色共同表达，
 * **不靠物品本身的颜色**，所以底色只挂在格子上，不进 `itemArtKey()`。
 */
export const QUALITY_BG: Readonly<Record<string, string>> = Object.freeze({
  白: '#2b3644', 绿: '#163a28', 蓝: '#162f4d',
  紫: '#312047', 橙: '#43260f', 暗金: '#40320f',
});

/**
 * Register authored items from the generated table. Existing entries are never
 * overwritten, so `longsword` stays a valid demo item. Returns how many new
 * definitions were added.
 */
export function registerItemDefs(rows: readonly AuthoredItem[]): number {
  let added = 0;
  for (const row of rows) {
    const id = String(row.id);
    if (ITEM_DEFS[id] !== undefined) continue;
    // 装备类型与格子大小由 `item_type` 决定，**不再默认成武器**：
    // 以前弹药 / 消耗品没有 `equip` 就被当成 2x3 的武器（30001 弓箭就中过招）。
    const consumable = row.item_type === '消耗品';
    const ammo = row.item_type === '弹药';
    // 收藏品（设计 5.1）：纯换金道具、不能装备、不参与战斗；
    // 占几格由 `item.xlsx::cols/rows` 注入，不再一律 1×1。
    const treasure = row.item_type === '收藏品';
    // 空字符串 = 表里没填这一列（非装备物品），不能当成合法装备槽。
    const equip: EquipKind | null = row.equip !== undefined && String(row.equip) !== ''
      ? row.equip
      : (consumable || ammo || treasure ? null : 'weapon');
    const small = consumable || ammo || treasure;
    ITEM_DEFS[id] = {
      id,
      name: row.name,
      cols: row.cols ?? (small ? 1 : 2),
      rows: row.rows ?? (small ? 1 : 3),
      equip,
      color: row.color ?? QUALITY_COLOR[row.quality ?? ''] ?? '#ffd166',
      glyph: row.glyph ?? (id.startsWith('2') ? '➶' : '⚔'),
      art: itemArtKey(id, row.quality, equip),
      stackSize: stackSizeOfRow(row),
      ...(row.durability === undefined ? {} : { durability: row.durability }),
      itemType: row.item_type,
      ...(row.quality === undefined ? {} : { quality: row.quality }),
      ...(row.quality === undefined ? {} : { qBg: QUALITY_BG[row.quality] ?? undefined }),
      ...(row.weapon_subtype === undefined ? {} : { weaponSubtype: row.weapon_subtype }),
      ...(row.damage_min === undefined ? {} : { damageMin: row.damage_min }),
      ...(row.damage_max === undefined ? {} : { damageMax: row.damage_max }),
      ...(row.spell_min === undefined ? {} : { spellMin: row.spell_min }),
      ...(row.spell_max === undefined ? {} : { spellMax: row.spell_max }),
      ...(row.sell_price === undefined ? {} : { sellPrice: row.sell_price }),
      ...(row.desc === undefined || row.desc === '' ? {} : { desc: row.desc }),
      ...(row.lore === undefined || row.lore === '' ? {} : { lore: row.lore }),
    };
    added += 1;
  }
  return added;
}

export interface EquipSlotDef {
  readonly id: string;
  readonly label: string;
  readonly accepts: EquipKind;
  /** Weapon slots are switchable with the 1 / 2 keys. */
  readonly hotkey: '1' | '2' | null;
}

/**
 * Ten slots: 2 weapons (only one active at a time), 2 rings, 1 necklace,
 * 1 gloves, 1 helmet, 1 chest, 1 pants, 1 boots.
 * Indices 0 and 1 ARE the weapon slots; do not reorder them.
 */
export const EQUIP_SLOTS: readonly EquipSlotDef[] = [
  { id: 'weapon1', label: '主武器 ①', accepts: 'weapon', hotkey: '1' },
  { id: 'weapon2', label: '副武器 ②', accepts: 'weapon', hotkey: '2' },
  { id: 'ring1', label: '戒指 I', accepts: 'ring', hotkey: null },
  { id: 'ring2', label: '戒指 II', accepts: 'ring', hotkey: null },
  { id: 'necklace', label: '项链', accepts: 'necklace', hotkey: null },
  { id: 'gloves', label: '护手', accepts: 'gloves', hotkey: null },
  { id: 'helmet', label: '头盔', accepts: 'helmet', hotkey: null },
  { id: 'chest', label: '胸甲', accepts: 'chest', hotkey: null },
  { id: 'pants', label: '裤子', accepts: 'pants', hotkey: null },
  { id: 'boots', label: '靴子', accepts: 'boots', hotkey: null },
];

export const WEAPON_SLOT_INDICES = [0, 1] as const;

/**
 * 一条词条（设计 7.1）。结构在 `affix.ts::AffixInstance` 上有唯一正本，
 * 这里内联一份只是为了保持**零 import**；`stat` 放宽成 string 是为了让
 * `affix.ts` 的窄联合类型能直接赋进来（反方向不需要）。
 */
export interface AffixOnItem {
  readonly id: string;
  readonly stat: string;
  readonly value: number;
}

/**
 * 防具 / 首饰的**主词条实例值**（2026-12-07）：掉落那一刻从
 * `equip_main.xlsx::[value_min,value_max]` 掷定，之后跟着这件物品跨堆 / 进存档，
 * 与武器的 `damage` / `spell` 同一口径。三种 kind 由装备部位决定：
 * reduction = 伤害减免(%)、move_speed = 移动速度(px/s)、
 * random_attr = 五属性之一（`stat`）+ 点数。
 */
export interface MainStatInstance {
  readonly kind: 'reduction' | 'move_speed' | 'random_attr';
  /** 只有 `random_attr` 写：属性 id（`attribute.xlsx` 的 id）。 */
  readonly stat?: string;
  readonly value: number;
}

export interface ItemInstance {
  readonly uid: string;
  readonly defId: string;
  /**
   * 当前耐久（设计 5.2 / 7.4）。**只在装备上出现**：捡到时没有这个字段，
   * 第一次进战斗按 `weapon.xlsx::durability` 取上限；扣到 0 = 损坏，伤害回落空手。
   * 它跟着物品走，所以两个堆、存档、结算都会带上（`cloneEquipped` 不再丢掉它）。
   */
  readonly durability?: number;
  /**
   * 被修磨过的**耐久上限**（2026-11-17，设计 5.2「修不如重铸」）。
   *
   * 出厂上限仍是 `weapon.xlsx::durability`；每次修理按补回的量永久扣掉一部分，
   * 结果写在这里。**缺省 = 还是出厂上限**（新捡到的、从没修过的都不写这个字段），
   * 所以老存档读回来天然是"没被磨过"。
   *
   * 战斗侧的唯一读法是 `durabilityMaxOf()`（夹在 [1, 出厂上限] 之间）——
   * 不要直接读这个字段：它可能是旧存档的脏值，也可能比出厂上限大。
   */
  readonly durabilityMax?: number;
  /** 这件被重铸过几次（2026-11-17）。缺省 = 0；上限由 `workshop.xlsx::max_times` 定。 */
  readonly reforges?: number;
  /** 这件被修过几次（2026-11-17）。缺省 = 0；每修一次，下一次的单价 × `step_pct`。 */
  readonly repairs?: number;
  /**
   * 词条（设计 7.1 / 7.2）。**属于实例、不属于 defId** —— 同一个 `10003`
   * 可以是锋锐 +6%，也可以是坚韧 +8%。空数组与 undefined 等价（白装）。
   *
   * 存的是**掷好的绝对值**（百分比 0.06 / 像素 18），不存"按区间再算一次"，
   * 否则每次读档都会悄悄变。掷骰在 `affix.ts::rollAffixes()`，这里只透传。
   */
  readonly affixes?: readonly AffixOnItem[];
  /**
   * 这一件武器在**生成（掉落）时**从 `weapon.xlsx` 的 [damage_min, damage_max]
   * 掷出的恒定伤害（2026-11-17）。和词条一样属于实例，不属于 defId —— 同一把
   * `10003` 分别是 41 和 58 点，捡到哪把用哪把。没有字段 = 老存档 / 演示剑，
   * 战斗侧回落到旧的中值口径（`weaponDamage()`），保持不变。
   *
   * 存的是掷好的绝对值，不是"再按区间算一次"，否则每次读档都会变。
   */
  readonly damage?: number;
  /**
   * 法术强度主词条（2026-12-06）：法杖在掉落那一刻从 `weapon.xlsx::spell_min/max`
   * 掷出的实例值，与 `damage`（攻击力）互斥，跟物品跨堆 / 进存档。
   * 它算进**角色面板的法术强度**（`combat/attributes.ts::staffSpellOf()`），
   * 法杖普攻伤害按面板值算，法术技能也吃同一份。
   */
  readonly spell?: number;
  /** 防具 / 首饰的主词条实例值（2026-12-07）；武器与消耗品没有。 */
  readonly main?: MainStatInstance;
  /**
   * 这一叠有几件（设计 5.1）。**缺省 = 1**，非堆叠物品永远不写这个字段。
   * 只有"同 defId + 没有实例属性"的东西才会被合进来（见 `isStackable()`）；
   * 占格仍然是 `def.cols × def.rows`（箭 / 药是 1×1，收藏品按表注入），不随数量变大。
   */
  readonly count?: number;
  /**
   * 悬停信息卡用的展示字段（2026-11-15）。都是**为读而存**的只读副本：
   * 数值权威仍是 `item.xlsx` / `weapon.xlsx`，这里只是让局外页面不必再自己 join 一次表。
   */
  readonly itemType?: string;
  readonly quality?: string;
  readonly weaponSubtype?: string;
  readonly damageMin?: number;
  readonly damageMax?: number;
}

/**
 * 一件物品的**全部实例字段**（身份 uid 与格子坐标除外）：遗物 / 掉落 / 结算载荷
 * 的唯一形态。跨堆、跨局、进存档都用它，不许在中间层再写一份字段白名单 ——
 * 白名单每加一个实例属性都会漏一次（耐久、词条、掷定伤害、法强、防具主词条
 * 都是这么漏过来的）。`ItemInstance` 加字段时**只改 `ITEM_FIELD_KEYS` 一处**。
 */
export type ItemFields = Omit<ItemInstance, 'uid'>;

/** `ItemFields` 的运行时镜像：`satisfies` 保证 `ItemInstance` 加了字段就必须在这里登记。 */
export const ITEM_FIELD_KEYS = [
  'defId', 'durability', 'durabilityMax', 'reforges', 'repairs',
  'affixes', 'damage', 'spell', 'main', 'count',
  'itemType', 'quality', 'weaponSubtype', 'damageMin', 'damageMax',
] as const satisfies readonly (keyof ItemFields)[];

/** 编译期防漏：`ItemInstance` 加了实例字段却没登记进 `ITEM_FIELD_KEYS` 就报错。 */
type AllItemFieldsCovered<T extends never> = T;
type _ItemFieldsCheck = AllItemFieldsCovered<
  Exclude<keyof ItemFields, (typeof ITEM_FIELD_KEYS)[number]>
>;

/**
 * 从任意形态（`ItemInstance` / `PlacedItem` / `Drop` / 遗物载荷）挑出实例字段，
 * 整份拷贝 + `affixes` 数组 / `main` 对象深拷贝。天然排除 uid、格子坐标、
 * 世界坐标、掉落物动画状态，所以 `Drop` → 遗物槽也不会把坐标写进物品。
 */
export function itemFields(item: object): ItemFields {
  const src = item as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of ITEM_FIELD_KEYS) {
    const value = src[key];
    if (value === undefined) continue;
    if (key === 'affixes' && Array.isArray(value)) {
      out.affixes = value.map((a) => ({ ...(a as AffixOnItem) }));
    } else if (key === 'main' && value !== null && typeof value === 'object') {
      out.main = { ...(value as MainStatInstance) };
    } else {
      out[key] = value;
    }
  }
  return out as unknown as ItemFields;
}

/** 一次入包的件数由格子 / 合堆决定，载荷里的 `count` 不能覆盖它。 */
function withoutCount(fields: ItemFields): ItemFields {
  const out = itemFields(fields) as unknown as Record<string, unknown>;
  delete out.count;
  return out as unknown as ItemFields;
}

export interface PlacedItem extends ItemInstance {
  container: ContainerId;
  col: number;
  row: number;
  /**
   * 这件在网格里是不是转了 90°（2026-12-10 用户拍板：非正方形物品自动旋转）。
   * **只属于网格里的物品**：缺省 / false = 表里 `cols × rows` 的原朝向，
   * true = 行列对调。装备槽、地面掉落、遗物载荷都不带朝向（那些地方没有格子）。
   *
   * 它跟着 `clonePlaced()` 跨堆 / 进存档，落在 `runInventory` 里 ⇒ 自动进
   * `state-hash.ts::PLAYER_KEYS` 的 hash；判定与绘制共用 `footprintOf()`。
   */
  readonly rotated?: boolean;
}

export interface InventoryState {
  /** Items can only live in the bag, the stash, or an equipment slot. */
  bag: PlacedItem[];
  /** 当前选中仓库页（**就是** `stashes[activeStash]` 同一个数组对象）。 */
  stash: PlacedItem[];
  /** 三页仓库的权威数组；`stash` 是它的引用别名。老存档没有 → `normalizeContainers()` 补。 */
  stashes?: PlacedItem[][];
  /** 当前选中页下标（0-based）；缺省 = 0（1 号仓库）。 */
  activeStash?: number;
  /** 已解锁页数（1..STASH_PAGES）；缺省 = 1（只开了 1 号仓库）。 */
  unlockedStashes?: number;
  /** Parallel to EQUIP_SLOTS. */
  equipped: (ItemInstance | null)[];
  /** Which of the two weapon slots is currently in use in battle. */
  activeWeaponSlot: 0 | 1;
  /**
   * 保险格（设计 4）：**独立容器**，阵亡时这里的东西跟着回家。
   * v1/v2 存档没有这个字段 —— `normalizeContainers()` 补一个空数组。
   */
  safe: PlacedItem[];
  /**
   * 保险格列数（老存档的一维扩容，设计 5.2）。**缺省 / 字段缺失 = 赠送的 `SAFE.cols`**，
   * 所以老存档不需要迁移。新口径下由 `safeGrid` 覆盖，见 `safeSpecOf()`。
   */
  safeCols?: number;
  /** 老存档一维扩容的行数（恒 1）；新口径由 `safeGrid` 覆盖。 */
  safeRows?: number;
  /** 当前选中的保险格规格（局外选择、出征固化；缺省 = 赠送的 1×2）。 */
  safeGrid?: GridSize;
  /** 已解锁的保险格规格清单（局外商店账本，**不进 S**；缺省 = 只有赠送规格）。 */
  unlockedSafes?: GridSize[];
  /** 当前背包规格（缺省 = 6×8；商店两档 6×10 / 6×12，均为行×列）。 */
  bagGrid?: GridSize;
}

export function itemDef(defId: string): ItemDef {
  const def = ITEM_DEFS[defId];
  if (def === undefined) throw new Error(`unknown item def: ${defId}`);
  return def;
}

/**
 * **一件物品当前占几格**（2026-12-10 自动旋转）。判定（`canPlace` /
 * `findFirstFit` / `selectSafe`）与 V 层（`coveredCells` / 图标 / 落点预览）
 * 只认这一个函数，不许各写一份 `def.cols / def.rows`。
 *
 * 正方形物品旋转没有意义，一律按原朝向算，状态里也不会给它写 `rotated`。
 */
export function footprintOf(item: { readonly defId: string; readonly rotated?: boolean }): {
  readonly cols: number; readonly rows: number;
} {
  const def = itemDef(item.defId);
  if (item.rotated === true && def.cols !== def.rows) return { cols: def.rows, rows: def.cols };
  return { cols: def.cols, rows: def.rows };
}

/* ------------------------------------------------------------------ *
 * 堆叠（设计 5.1 / 5.2）                                              *
 * ------------------------------------------------------------------ *
 *
 * 规则只有三条，别的都是它的推论：
 *
 * 1. **只有 `stack_size > 1` 的 defId 能叠**（箭 10 / 红蓝药 5 / 收藏品）。
 *    武器护甲永远是 `1`，一件一格。
 * 2. **带实例属性的东西不叠**。词条（7.1）、耐久（5.2）、掷定的武器伤害
 *    （2026-11-17）都跟着**这一件**走；把它们并进一叠以后就再也分不出来，
 *    重铸一件会连带改掉"另一件"，所以 `isStackable()` 直接否掉。
 * 3. **合堆只发生在入包**（拾取 / 购买 / 补给）。拖放不合并 —— 拖一叠进包就是
 *    那一叠，数量不会在玩家没要求的时候变化。掉落物本来就逐件入包，所以同一
 *    defId 最多只会有一个**没叠满**的堆（满了就开新格），不会散成一地碎片。
 *
 * 数量存在实例的 `count` 上；`count` 缺省 = 1（老存档、旧快照、所有非堆叠物品
 * 都不写这个字段，信封保持字节稳定）。
 */
export function stackSizeOfRow(row: AuthoredItem): number {
  const n = row.stack_size;
  if (!Number.isFinite(n) || (n as number) < 1) return 1;
  return Math.max(1, Math.round(n as number));
}

/** 这个 defId 一格最多叠几个；未知 defId 当 1（不可叠），不炸。 */
export function stackLimit(defId: string): number {
  const def = ITEM_DEFS[defId];
  if (def === undefined) return 1;
  const n = def.stackSize;
  return Number.isFinite(n) && n >= 1 ? Math.round(n) : 1;
}

/** 这一叠有几个。缺失 / 非法一律当 1 —— 绝不能返回 0，否则物品会凭空消失。 */
export function itemCount(item: { readonly count?: number }): number {
  const n = item.count;
  return Number.isFinite(n) && (n as number) >= 1 ? Math.round(n as number) : 1;
}

/** 参与合堆所需的最小字段集（`PlacedItem` / `ItemInstance` 都满足）。 */
export interface StackLike {
  readonly defId: string;
  readonly count?: number;
  readonly affixes?: readonly AffixOnItem[];
  readonly durability?: number;
  readonly durabilityMax?: number;
  readonly reforges?: number;
  readonly repairs?: number;
  readonly damage?: number;
  readonly spell?: number;
  readonly main?: MainStatInstance;
}

/** 能不能并进别人的那一叠（规则 1 + 规则 2）。 */
export function isStackable(item: StackLike): boolean {
  if (stackLimit(item.defId) <= 1) return false;
  if (item.affixes !== undefined && item.affixes.length > 0) return false;
  // 任何"跟着这一件走过路"的账本都不叠：耐久、被磨过的上限、重铸 / 修理次数。
  // 合起来以后"这一叠里的第二件"从哪来说不清，洗一次会改掉一整叠。
  if (item.durability !== undefined) return false;
  if (item.durabilityMax !== undefined) return false;
  if (item.reforges !== undefined) return false;
  if (item.repairs !== undefined) return false;
  if (item.damage !== undefined) return false;
  if (item.spell !== undefined) return false;
  if (item.main !== undefined) return false;
  return true;
}

/** 一组格子里某个 defId 的**件数**（不是格子数）。 */
export function countOf(items: readonly { readonly defId: string; readonly count?: number }[], defId: string): number {
  let total = 0;
  for (const it of items) if (it.defId === defId) total += itemCount(it);
  return total;
}

/**
 * 这一件的**耐久上限**：出厂上限 + 被修磨过的值。
 *
 * 唯一实现 —— 战斗侧（`combat/durability.ts::durabilityMaxOf`）与局外工坊面板
 * 都调它，否则"工坊说还能修 130 点、战斗说上限 160"这种账会立刻对不上。
 *
 * 夹在 `[1, 出厂]`：修过的只会更低；存档里比出厂还大的脏值按出厂算；
 * 下限 1 是因为**上限 0 的战斗语义是「不参与耐久」**，那会让磨废的武器变成永不磨损。
 * 出厂上限 0（演示长剑 / 消耗品）= 不参与耐久，直接返回 0。
 */
export function durabilityCap(tableMax: number, durabilityMax?: number): number {
  const table = Number.isFinite(tableMax) && tableMax > 0 ? Math.floor(tableMax) : 0;
  if (table <= 0) return 0;
  if (durabilityMax === undefined || !Number.isFinite(durabilityMax)) return table;
  return Math.max(1, Math.min(table, Math.floor(durabilityMax)));
}

/** 当前耐久：缺省 = 满（刚捡到），夹在 `[0, 上限]`。 */
export function durabilityCurrent(cap: number, durability?: number): number {
  const top = Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : 0;
  if (top <= 0) return 0;
  if (durability === undefined || !Number.isFinite(durability)) return top;
  return Math.max(0, Math.min(durability, top));
}

/**
 * 读档 / 跨堆 / 手改数据的兜底：把非法的 `count` 修回 1。
 *
 * **只往下修，不拆超量**：`count` 大于上限（手改存档）时保留原值，只是不再往里加
 * —— 拆成两格需要空格，而"修存档"这一步没有资格替玩家决定把东西放哪。
 */
export function normalizeStackCounts(list: PlacedItem[]): void {
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i]!;
    const n = item.count;
    if (n === undefined) continue;
    if (!Number.isFinite(n) || n < 1) {
      list[i] = { ...item, count: undefined };
    } else if (!isStackable(item)) {
      // 带词条 / 耐久的东西本来就不该有 count；清掉，免得 UI 画出个「×3」骗人。
      list[i] = { ...item, count: undefined };
    }
  }
}

/**
 * 从一叠里取走 n 件（消耗品 / 弹药）。取空了就把这一格删掉。
 * 返回**实际取走**的件数 —— 少于 n 表示这一叠本来就不够。
 */
export function takeFromStack(state: InventoryState, uid: string, n = 1): number {
  const loc = findItem(state, uid);
  if (loc === null || loc.where !== 'grid') return 0;
  const have = itemCount(loc.item);
  const take = Math.min(Math.max(1, Math.round(n)), have);
  if (take >= have) {
    removeItem(state, uid);
    return have;
  }
  const rest = have - take;
  listOf(state, loc.container)[loc.index] = {
    ...loc.item,
    ...(rest > 1 ? { count: rest } : { count: undefined }),
  };
  return take;
}

/**
 * 按 defId 从**背包**取走一件（药 / 箭的公共入口）。
 *
 * 先取没叠满的那一叠（`count` 最小）不是必须的，但能让"剩下的一叠尽量完整"，
 * 玩家看到的角标不会在 9 / 8 / 7 之间跳来跳去。没有就返回 false，状态不变。
 */
export function takeOneFromBag(state: InventoryState, defId: string): boolean {
  let best: PlacedItem | null = null;
  for (const item of state.bag) {
    if (item.defId !== defId) continue;
    if (best === null || itemCount(item) < itemCount(best)) best = item;
  }
  if (best === null) return false;
  return takeFromStack(state, best.uid, 1) === 1;
}


/**
 * 新开局的仓库**是空的**（用户 2026-11-17：「把仓库初始三把长剑删掉」）。
 *
 * `seedSwords` 只留给测试 / 演示显式使用（拖拽用例需要现成物品），
 * 默认值必须是 0 —— 别在调用点再写一个 3 出来。
 */
export function createInventoryState(seedSwords = 0): InventoryState {
  const stash: PlacedItem[] = [];
  // Demo longswords start in the stash, side by side (2x3 each). First three
  // land on (0,0), (2,0), (4,0); larger seeds wrap to the next 3-row band.
  const perRow = Math.floor(STASH.cols / 2);
  for (let i = 0; i < seedSwords; i += 1) {
    const col = (i % perRow) * 2;
    const row = Math.floor(i / perRow) * 3;
    if (row + 3 > STASH.rows) break;
    stash.push({ uid: `sword-${i + 1}`, defId: 'longsword', container: 'stash', col, row });
  }
  const stashes: PlacedItem[][] = [stash];
  for (let i = 1; i < STASH_PAGES; i += 1) stashes.push([]);
  return {
    bag: [],
    stash,
    stashes,
    activeStash: 0,
    unlockedStashes: 1,
    equipped: EQUIP_SLOTS.map(() => null),
    activeWeaponSlot: 0,
    safe: [],
  };
}

function listOf(state: InventoryState, container: ContainerId): PlacedItem[] {
  if (container === 'bag') return state.bag;
  if (container === 'safe') return state.safe;
  return state.stash;
}

/** 三个容器（`findItem` / `removeItem` 的遍历顺序：背包 → 保险格 → 仓库）。 */
const ALL_CONTAINERS: readonly ContainerId[] = ['bag', 'safe', 'stash'];

/**
 * Rectangular footprint overlap + bounds check. Atomic: never mutates.
 * `rotated` = 这一件要按旋转后的朝向放（缺省原朝向）；容器里已有的物品各自
 * 按自己的 `rotated` 算占地，所以旋转过的东西不会和邻居叠在一起。
 */
export function canPlace(
  state: InventoryState,
  container: ContainerId,
  defId: string,
  col: number,
  row: number,
  ignoreUid?: string,
  rotated = false,
): boolean {
  if (!Number.isInteger(col) || !Number.isInteger(row)) return false;
  const grid = containerSpec(state, container);
  const fp = footprintOf({ defId, rotated });
  if (col < 0 || row < 0 || col + fp.cols > grid.cols || row + fp.rows > grid.rows) {
    return false;
  }
  for (const other of listOf(state, container)) {
    if (other.uid === ignoreUid) continue;
    const od = footprintOf(other);
    const overlapX = col < other.col + od.cols && col + fp.cols > other.col;
    const overlapY = row < other.row + od.rows && row + fp.rows > other.row;
    if (overlapX && overlapY) return false;
  }
  return true;
}

/**
 * **自动识别旋转方向**（2026-12-10 用户拍板）：一个落点上该用哪个朝向。
 *
 * 顺序固定：先保持物品当前朝向，放不下才试转 90°；正方形物品只有一个朝向。
 * 返回 `null` = 两个朝向都放不下（拖放整条拒绝，状态不动）。
 *
 * 它跑在帧同步的 `stepAll()` 里：命令只带 `{col,row}`，两端从**同一份 S**
 * 用同一个函数推出同一个朝向并写进 `runInventory`（进 hash），不需要给输入帧
 * 再加一个 bit，也不会出现「一端转了一端没转」。
 */
export function fitRotation(
  state: InventoryState,
  container: ContainerId,
  item: { readonly defId: string; readonly rotated?: boolean },
  col: number,
  row: number,
  ignoreUid?: string,
): boolean | null {
  const def = itemDef(item.defId);
  const current = item.rotated === true;
  if (def.cols === def.rows) return canPlace(state, container, item.defId, col, row, ignoreUid) ? false : null;
  if (canPlace(state, container, item.defId, col, row, ignoreUid, current)) return current;
  if (canPlace(state, container, item.defId, col, row, ignoreUid, !current)) return !current;
  return null;
}

export type ItemLocation =
  | { readonly where: 'grid'; readonly item: PlacedItem; readonly index: number; readonly container: ContainerId }
  | { readonly where: 'equipped'; readonly item: ItemInstance; readonly index: number };

export function findItem(state: InventoryState, uid: string): ItemLocation | null {
  for (const container of ALL_CONTAINERS) {
    const i = listOf(state, container).findIndex((it) => it.uid === uid);
    if (i >= 0) {
      return { where: 'grid', item: listOf(state, container)[i]!, index: i, container };
    }
  }
  const e = state.equipped.findIndex((it) => it?.uid === uid);
  if (e >= 0) return { where: 'equipped', item: state.equipped[e]!, index: e };
  return null;
}

/**
 * Strip grid coordinates, keep EVERY other field with the item.
 *
 * 2026-11-15：以前这里只留 `{ uid, defId }`，于是「把磨损的武器拖进背包再拖回来」
 * 会顺手把耐久修满 —— 设计 5.2 的耐久出口被一次拖放抹掉。物品的属性必须跟物品走。
 */
function instanceOf(item: ItemInstance | PlacedItem): ItemInstance {
  // 与遗物 / 掉落 / 结算载荷共用同一份 `itemFields()`：新增实例字段默认跟随，
  // 只有刻意丢弃才需要改这里（而不是每一层各写一份白名单）。
  return { uid: item.uid, ...itemFields(item) };
}

function detach(state: InventoryState, loc: ItemLocation): ItemInstance {
  if (loc.where === 'grid') {
    listOf(state, loc.container).splice(loc.index, 1);
  } else {
    state.equipped[loc.index] = null;
  }
  return instanceOf(loc.item);
}

/**
 * Move any grid or equipped item to a grid cell.
 * Validates first, then commits — a rejected move leaves state untouched.
 */
export function placeItem(
  state: InventoryState,
  uid: string,
  container: ContainerId,
  col: number,
  row: number,
): boolean {
  const loc = findItem(state, uid);
  if (loc === null) return false;
  // 原朝向放不下、旋转后放得下 ⇒ 自动转过去；正方形 / 两个朝向都不行 ⇒ 原样拒绝。
  const rotated = fitRotation(state, container, loc.item, col, row, uid);
  if (rotated === null) return false;
  const item = detach(state, loc);
  // `detach()` 走 `itemFields()` 白名单，故意不带网格朝向；这里按本次判定重新写。
  const placed: PlacedItem = {
    ...item, ...(rotated ? { rotated: true } : {}), container, col, row,
  };
  listOf(state, container).push(placed);
  return true;
}

/** Alias with clearer intent for cross-container dragging. */
export const moveItem = placeItem;

/**
 * Equip an item into a slot. Type must match. If the slot is occupied, the
 * displaced item must fit back into a grid: first its counterpart's old cell,
 * then the first free cell in the allowed containers. With no space the whole
 * swap is rejected and state stays untouched (nothing may vanish silently).
 *
 * 例外（2026-12-12 用户口径）：**源物品本来就在另一个同类装备槽**时是「两槽调换位置」，
 * 被顶替的一件回到源槽，绝不落进背包 / 仓库；目标槽为空则只是移动（源槽留空）。
 * 判据是 `EQUIP_SLOTS[from].accepts === slot.accepts`，覆盖两个武器槽与两枚戒指槽，
 * 但不跨类型。局外拖放与局内帧同步 `applyRunCommand()` 共用这一份函数，两端同源；
 * `activeWeaponSlot` 按槽位不动，当前武器变成换到该槽的那一把。
 */
export function equipItem(
  state: InventoryState,
  uid: string,
  slotIndex: number,
  containers: readonly ContainerId[] = ['bag', 'stash'],
): boolean {
  const slot = EQUIP_SLOTS[slotIndex];
  const loc = findItem(state, uid);
  if (slot === undefined || loc === null) return false;
  if (itemDef(loc.item.defId).equip !== slot.accepts) return false;
  if (loc.where === 'equipped' && loc.index === slotIndex) return false;

  const displaced = state.equipped[slotIndex] ?? null;
  // 读存档 / 旧快照可能出现「目标槽里那件其实不属于源槽」的非法状态；
  // 这种情形退回下面的网格口径，不把物品塞进不匹配的槽。
  if (loc.where === 'equipped'
    && EQUIP_SLOTS[loc.index]?.accepts === slot.accepts
    && (displaced === null || itemDef(displaced.defId).equip === EQUIP_SLOTS[loc.index].accepts)) {
    const from = loc.index;
    const item = detach(state, loc);
    state.equipped[slotIndex] = item;
    state.equipped[from] = displaced === null ? null : instanceOf(displaced);
    return true;
  }
  let displacedSpot: GridSpot | null = null;
  if (displaced !== null) {
    if (loc.where === 'grid'
      && containers.includes(loc.container)
      && canPlace(state, loc.container, displaced.defId, loc.item.col, loc.item.row, uid)) {
      displacedSpot = { container: loc.container, col: loc.item.col, row: loc.item.row };
    } else {
      displacedSpot = findFirstFit(state, displaced.defId, uid, containers);
    }
    if (displacedSpot === null) return false;
  }

  const item = detach(state, loc);
  state.equipped[slotIndex] = item;
  if (displaced !== null && displacedSpot !== null) {
    listOf(state, displacedSpot.container).push({
      ...instanceOf(displaced),
      container: displacedSpot.container, col: displacedSpot.col, row: displacedSpot.row,
    });
  }
  return true;
}

/** Remove from an equipment slot into a specific grid cell. */
export function unequipItem(
  state: InventoryState,
  slotIndex: number,
  container: ContainerId,
  col: number,
  row: number,
): boolean {
  const current = state.equipped[slotIndex];
  if (current === undefined || current === null) return false;
  if (!canPlace(state, container, current.defId, col, row)) return false;
  state.equipped[slotIndex] = null;
  listOf(state, container).push({ ...instanceOf(current), container, col, row });
  return true;
}

export function setActiveWeapon(state: InventoryState, slot: 0 | 1): 0 | 1 {
  state.activeWeaponSlot = slot;
  return state.activeWeaponSlot;
}

/** The ONE weapon that is currently in use. Both slots may hold a weapon. */
export function activeWeapon(state: InventoryState): ItemInstance | null {
  return state.equipped[state.activeWeaponSlot === 0 ? 0 : 1] ?? null;
}

/** Cells covered by a placed item, for UI highlighting; rotation-aware. */
export function coveredCells(item: PlacedItem): { col: number; row: number }[] {
  const fp = footprintOf(item);
  const cells: { col: number; row: number }[] = [];
  for (let r = 0; r < fp.rows; r += 1) {
    for (let c = 0; c < fp.cols; c += 1) cells.push({ col: item.col + c, row: item.row + r });
  }
  return cells;
}

export interface GridSpot {
  readonly container: ContainerId;
  readonly col: number;
  readonly row: number;
}

/**
 * First free cell that fits an item. `containers` defaults to bag -> stash;
 * the in-run Worker passes `['bag']` because a run owns NO stash and an item
 * displaced into an invisible stash would silently vanish.
 */
export function findFirstFit(
  state: InventoryState,
  defId: string,
  ignoreUid?: string,
  containers: readonly ContainerId[] = ['bag', 'stash'],
  /** 已有物品搬格子时带上它现在的朝向，否则会用错的占地找位置。 */
  rotated = false,
): GridSpot | null {
  const fp = footprintOf({ defId, rotated });
  for (const container of containers) {
    const grid = containerSpec(state, container);
    for (let row = 0; row <= grid.rows - fp.rows; row += 1) {
      for (let col = 0; col <= grid.cols - fp.cols; col += 1) {
        if (canPlace(state, container, defId, col, row, ignoreUid, rotated)) {
          return { container, col, row };
        }
      }
    }
  }
  return null;
}

/**
 * Add a brand-new in-run pickup to the BAG only. The stash is out-of-run
 * storage and never participates in a battle pickup. Returns null (and does
 * not mutate state) when the bag has no free footprint for the item.
 */
export function addToBag(
  state: InventoryState,
  uid: string,
  defId: string,
  /** 从尸体上捡回来的武器带着它磨过的耐久（普通掉落没有这个字段）。 */
  durability?: number,
  /** 掉落时就掷好的词条（设计 7.1）。局外伸手拿的种子物品没有这个字段。 */
  affixes?: readonly AffixOnItem[],
  /** 生成时掷好的恒定伤害（2026-11-17）；非武器没有。 */
  damage?: number,
  /** 一次放进几件（购买 / 补给一次多瓶）。它们会先并进已有的那一叠。 */
  count = 1,
  /** 生成时掷好的法术强度主词条（2026-12-06）；非法杖没有。放在 count 之后，
   *  既有按位置传 count 的调用方一律不受影响。 */
  spell?: number,
  /** 防具 / 首饰的主词条实例值（2026-12-07）；放在最后，按位置传参的调用方不受影响。 */
  main?: MainStatInstance,
  /** 遗物捡回时带上的**整份实例字段**：除 `count`（由本次实际放入件数决定）外全部跟随。 */
  fields?: ItemFields,
): PlacedItem | null {
  const def = ITEM_DEFS[defId];
  if (def === undefined) return null;
  const limit = stackLimit(defId);
  const extra = fields === undefined ? undefined : withoutCount(fields);
  // 带实例属性的东西（磨损的武器 / 有词条的装备 / 掷定伤害）不参与合堆 ——
  // 一次只可能进一件，否则"这一叠里的第二件"是从哪来的就说不清了。
  const affixCount = (affixes ?? extra?.affixes)?.length ?? 0;
  const mergeable = limit > 1 && (durability ?? extra?.durability) === undefined
    && (damage ?? extra?.damage) === undefined && (spell ?? extra?.spell) === undefined
    && (main ?? extra?.main) === undefined && extra?.durabilityMax === undefined
    && extra?.reforges === undefined && extra?.repairs === undefined && affixCount === 0;
  let remaining = Math.max(1, Math.round(count));
  let first: PlacedItem | null = null;

  if (mergeable) {
    // 先填**最不满**的那一叠：掉落逐件入包，这样同一种东西最多只有一个碎叠，
    // 玩家看到的角标不会在 9 / 8 / 7 之间来回跳。
    const partial = state.bag
      .filter((it) => it.defId === defId && isStackable(it) && itemCount(it) < limit)
      .sort((a, b) => itemCount(a) - itemCount(b));
    for (const stack of partial) {
      const room = limit - itemCount(stack);
      if (room <= 0) continue;
      const take = Math.min(room, remaining);
      const index = state.bag.indexOf(stack);
      if (index < 0) continue; // 同一次调用里已经被替换掉了
      const total = itemCount(stack) + take;
      const next: PlacedItem = { ...stack, ...(total > 1 ? { count: total } : { count: undefined }) };
      state.bag[index] = next;
      first = first ?? next;
      remaining -= take;
      if (remaining <= 0) return first;
    }
  }

  let opened = 0;
  while (remaining > 0) {
    // 自动入包也认旋转（与 `fitRotation()` 同口径）：先整个背包按原朝向扫，
    // 扫不到才按旋转后的朝向扫；正方形只有一个朝向，不写多余的 `rotated`。
    // 两端由同一份 S 推出同一个朝向，`rotated` 随 runInventory 进 hash。
    let spot = findFirstFit(state, defId, undefined, ['bag']);
    let rotated = false;
    if (spot === null && def.cols !== def.rows) {
      spot = findFirstFit(state, defId, undefined, ['bag'], true);
      rotated = spot !== null;
    }
    if (spot === null) break;
    const put = Math.min(limit, remaining);
    // 一次进多叠时 uid 必须唯一：同一件"掉落"拆成两格时，第二格带 #2 后缀。
    const placed: PlacedItem = {
      uid: opened === 0 ? uid : `${uid}#${opened + 1}`,
      defId, container: 'bag', col: spot.col, row: spot.row,
      ...(rotated ? { rotated: true } : {}),
      ...(extra !== undefined ? extra : {
        ...(durability === undefined ? {} : { durability }),
        ...(affixes === undefined ? {} : { affixes: affixes.map((a) => ({ ...a })) }),
        ...(damage === undefined ? {} : { damage }),
        ...(spell === undefined ? {} : { spell }),
        ...(main === undefined ? {} : { main: { ...main } }),
      }),
      ...(put > 1 ? { count: put } : {}),
    };
    state.bag.push(placed);
    first = first ?? placed;
    opened += 1;
    remaining -= put;
  }
  return first;
}

/**
 * 背包**真的**放得下 n 件吗（商店一次买 5 瓶 / 一次捡一叠时用）。
 *
 * 做法是在一份克隆上真跑一遍 `addToBag()`，而不是估算空格 —— 合堆会把"还剩几格"
 * 变得很难算（一叠 3/5 的箭能再收 2 支），估算错一次就是"钱花了、东西没进包"。
 * 幂等、无副作用；40 格的拷贝可以忽略不计。
 */
export function bagHasRoomFor(state: InventoryState, defId: string, count = 1): boolean {
  if (ITEM_DEFS[defId] === undefined) return false;
  const probe = JSON.parse(JSON.stringify(state)) as InventoryState;
  let left = Math.max(1, Math.round(count));
  let guard = 0;
  while (left > 0) {
    const placed = addToBag(probe, `probe-${guard}`, defId);
    if (placed === null) return false;
    left -= 1;
    guard += 1;
    if (guard > 10_000) return false;
  }
  return true;
}

/** Remove an item by uid from bag or stash. */
export function removeItem(state: InventoryState, uid: string): boolean {  for (const container of ALL_CONTAINERS) {
    const list = listOf(state, container);
    const i = list.findIndex((it) => it.uid === uid);
    if (i >= 0) { list.splice(i, 1); return true; }
  }
  return false;
}

/* ------------------------------------------------------------------ *
 * Run transfer — explicit copy-in / copy-out between two heaps        *
 * ------------------------------------------------------------------ *
 *
 * The lobby InventoryState lives in the main window; the run InventoryState
 * lives in the Engine Worker. They are DIFFERENT objects in DIFFERENT JS
 * heaps and only meet as structured-cloned messages over BroadcastChannel.
 * This module owns the RULES both heaps execute, never a shared state object.
 *
 *   deploy  takeIntoRun(lobby)          -> loadout; lobby bag+equipped EMPTY
 *   cleared bringBack(lobby, loadout)   -> the WHOLE run state comes home
 *   abort   discard the Worker's state; the lobby is already empty
 *
 * The stash NEVER enters a run and is untouched by all three transitions.
 */

/**
 * 槽位与物品类型必须匹配（设计 7.4 / 9.x：只有武器进武器槽）。
 *
 * 这条规则在三处执行：`equipItem()`（拖放）、`collectDrop()`（拾取优先空武器槽）、
 * 以及这里的**规范化**（读存档 / 出征 / 结算时把不合法的穿戴挪回背包）。
 * 第三处是兜底：手改存档、旧版本遗留、协议升级都可能把药塞进武器槽，
 * 一旦进了战斗，武器伤害与耐久就全乱。
 *
 * 挪不回去（背包满）就直接丢弃该实例 —— 它是非法数据，不能让它继续污染状态。
 * 返回被挪走的件数。
 */
export function normalizeEquipped(state: InventoryState): number {
  let moved = 0;
  for (let i = 0; i < EQUIP_SLOTS.length; i += 1) {
    const item = state.equipped[i];
    if (!item) continue;
    const slot = EQUIP_SLOTS[i]!;
    if (itemDef(item.defId).equip === slot.accepts) continue;
    state.equipped[i] = null;
    const spot = findFirstFit(state, item.defId, item.uid, ['bag']);
    if (spot !== null) {
      listOf(state, spot.container).push({
        ...instanceOf(item),
        container: spot.container, col: spot.col, row: spot.row,
      });
    }
    moved += 1;
  }
  return moved;
}

/** Everything a run owns: bag + 10 equipment slots, no stash, no loose items. */
export interface RunLoadout {
  readonly bag: PlacedItem[];
  readonly equipped: (ItemInstance | null)[];
  readonly activeWeaponSlot: 0 | 1;
  /**
   * 保险格里的东西随载荷走（设计 4）：它跟着你下场，死了也不掉。
   * 缺省 = 空（旧协议 / 旧夹具）—— 由 `normalizeContainers()` 兜底。
   */
  readonly safe?: PlacedItem[];
  /**
   * **出征时固化**的容器尺寸（2026-12-10）：局外选好保险格规格、买好背包档位，
   * 这一刻定死，整局不变。`runInventoryFrom()` 把它写进局内 `InventoryState`，
   * 于是随 `runInventory` 进 `PLAYER_KEYS` / hash；CVM 开局快照是唯一来源。
   * 缺省 = 老协议 / 旧夹具用默认规格。
   */
  readonly grid?: RunGrid;
}

/**
 * 由存档读出本局生效尺寸。出征 / 结算 / 投影共用同一份，避免「画的格子」
 * 与「判定的格子」不是同一份数学。
 */
export function runGridFrom(state: InventoryState): RunGrid {
  const bag = bagSpecOf(state);
  const safe = safeSpecOf(state);
  return { bagCols: bag.cols, bagRows: bag.rows, safeCols: safe.cols, safeRows: safe.rows };
}

/** 载荷里的尺寸一律清洗：坏数据不能把跨端状态带出 NaN / 超版面网格。 */
function cleanRunGrid(raw: RunGrid | null | undefined): RunGrid {
  const bag = cleanSize(
    raw === null || raw === undefined ? null : { cols: raw.bagCols, rows: raw.bagRows },
    BAG_DEFAULT, BAG_MAX,
  );
  const safe = cleanSize(
    raw === null || raw === undefined ? null : { cols: raw.safeCols, rows: raw.safeRows },
    SAFE_DEFAULT, SAFE_MAX,
  );
  return { bagCols: bag.cols, bagRows: bag.rows, safeCols: safe.cols, safeRows: safe.rows };
}

function clonePlaced(items: readonly PlacedItem[]): PlacedItem[] {
  return items.map((i) => ({
    ...instanceOf(i),
    // 朝向是网格状态、不在 `itemFields()` 白名单里，跨堆 / 存档必须在这里显式带走。
    ...(i.rotated === true ? { rotated: true } : {}),
    container: i.container,
    col: i.col,
    row: i.row,
  }));
}

/** Normalise to exactly ten slots so a malformed message cannot break the UI. */
function cloneEquipped(
  slots: readonly (ItemInstance | null)[],
): (ItemInstance | null)[] {
  return EQUIP_SLOTS.map((_, i) => {
    const item = slots[i];
    if (!item) return null;
    // 耐久与词条都必须跟着物品跨堆 / 跨局走。这里以前是**白名单**
    // （只留 uid/defId/durability），于是"拖一次装备就自动修满"过；
    // 词条要是再走白名单，就会变成"出征一次词条全没"。改用统一的
    // `instanceOf()`：新增字段默认跟随，只有刻意丢弃才需要改这里。
    const copy = instanceOf(item);
    return { ...copy, uid: String(copy.uid), defId: String(copy.defId) };
  });
}

/**
 * Deploy: hand the lobby's bag + equipment to the run and EMPTY the lobby.
 * Losing the run therefore loses every carried item; only a clear brings them
 * back. `lobby.stash` stays exactly as it was.
 */
export function takeIntoRun(lobby: InventoryState): RunLoadout {
  const loadout: RunLoadout = {
    bag: clonePlaced(lobby.bag),
    equipped: cloneEquipped(lobby.equipped),
    activeWeaponSlot: lobby.activeWeaponSlot === 1 ? 1 : 0,
    safe: clonePlaced(lobby.safe ?? []),
    // 局外选择在这一刻固化：联机时这份载荷就是上传 CVM 的快照。
    grid: runGridFrom(lobby),
  };
  lobby.bag = [];
  lobby.safe = [];
  lobby.equipped = EQUIP_SLOTS.map(() => null);
  lobby.activeWeaponSlot = 0;
  return loadout;
}

/** Clear: move the WHOLE run state back into the emptied lobby. */
export function bringBack(lobby: InventoryState, loadout: RunLoadout): void {
  lobby.bag = clonePlaced(loadout.bag);
  // 保险格是独立容器，但仍然是「带回来的东西」的一部分：阵亡时 `kept.safe` 就是它。
  lobby.safe = clonePlaced(loadout.safe ?? []);
  lobby.equipped = cloneEquipped(loadout.equipped);
  lobby.activeWeaponSlot = loadout.activeWeaponSlot === 1 ? 1 : 0;
  normalizeEquipped(lobby);
  // lobby.stash is deliberately untouched.
}

/** Worker side: the run owns a full InventoryState whose stash is ALWAYS empty. */
export function runInventoryFrom(loadout: RunLoadout): InventoryState {
  const state: InventoryState = {
    bag: clonePlaced(loadout.bag),
    stash: [],
    equipped: cloneEquipped(loadout.equipped),
    activeWeaponSlot: loadout.activeWeaponSlot === 1 ? 1 : 0,
    safe: clonePlaced(loadout.safe ?? []),
  };
  // 尺寸只在载荷带了 `grid` 时落字段：老协议两端都缺字段，hash 仍逐位一致。
  // 绝不读本机存档 / 本地 deployment —— 联机这份只能来自 relay 下发的 CVM 快照。
  if (loadout.grid !== undefined && loadout.grid !== null) {
    const grid = cleanRunGrid(loadout.grid);
    state.bagGrid = { cols: grid.bagCols, rows: grid.bagRows };
    state.safeGrid = { cols: grid.safeCols, rows: grid.safeRows };
    state.safeCols = grid.safeCols;
    state.safeRows = grid.safeRows;
  }
  // 进战局前最后一道闸：非法穿戴挪回背包（存档篡改 / 旧协议遗留）。
  normalizeEquipped(state);
  return state;
}

/** Worker side: serialise the run state for the clear settlement. */
export function loadoutFromRun(state: InventoryState): RunLoadout {
  return {
    bag: clonePlaced(state.bag),
    equipped: cloneEquipped(state.equipped),
    activeWeaponSlot: state.activeWeaponSlot === 1 ? 1 : 0,
    safe: clonePlaced(state.safe ?? []),
    grid: runGridFrom(state),
  };
}

/**
 * **阵亡分割**（设计 4）：把局内状态切成「带得回家的」和「丢下的」。
 *
 * - `kept` = **保险格容器里的东西**（独立容器，不是背包里的一块区域）。
 * - `lost` = 背包全部 + 全部穿戴，顺序稳定（先背包后槽位）便于存档与断言。
 *
 * 主线（`story`）不调用它 —— 那条规则是「身上 + 背包全不掉」，由战斗层直接整份带回。
 * 本函数是纯函数：不改传入的 state，返回的都是副本。
 */
export function splitOnDeath(state: InventoryState): { kept: RunLoadout; lost: ItemInstance[] } {
  const lost: ItemInstance[] = [];
  for (const item of state.bag) lost.push(instanceOf(item));
  for (const item of state.equipped) {
    if (item) lost.push(instanceOf(item));
  }
  return {
    kept: {
      bag: [],
      equipped: EQUIP_SLOTS.map(() => null),
      activeWeaponSlot: 0,
      safe: clonePlaced(state.safe ?? []),
      grid: runGridFrom(state),
    },
    lost,
  };
}
