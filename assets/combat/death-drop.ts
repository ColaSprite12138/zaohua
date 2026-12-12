/**
 * COMBAT / 死亡掉落与保险格结算（设计 4 / 5.2，2026-11-15 深夜）
 *
 * 三条死亡规则（设计 4 原文，别在这里重新发明）：
 *
 * | 关卡 | 死了掉什么 |
 * |:--|:--|
 * | 主线 `story` | **身上 + 背包全不掉**（剧情优先，不惩罚） |
 * | 副本 `dungeon` | 掉在**死亡地点**；下一次进本可**捡回一次**；第二次死亡 = 永久消失 |
 * | 搜打撤 `pvpve` | **无二次机会**，全部掉落（本作单人，所以等价于永久消失） |
 *
 * 保险格（设计 4）：`InventoryState.safe` 这个**独立容器**里的东西跟着回家，
 * 其余（背包全部 + 全部 10 个穿戴槽）都算「丢下」。分割规则在
 * `meta/inventory.ts::splitOnDeath()`，两个堆共用同一份；本文件只负责
 * 「把丢下的东西变成地上的掉落物」和「把上一局遗留的东西重新摆回地图」。
 *
 * 依赖方向：`death-drop → state / world / meta/inventory`，**不 import `attack.ts`**。
 * 掉落物不产生伤害、不参与击杀计数，它只是「东西躺在地上」。
 */

import {
  itemDef, itemFields, splitOnDeath,
  type ItemFields, type ItemInstance, type RunLoadout,
} from '../meta/inventory.ts';
import { nearestReachable } from './world.ts';
import { makeDropFlight, nextDropUid, type GameState, type Player } from './state.ts';
import { say } from './effects.ts';

/**
 * 遗物 = **一整份实例字段**（`ItemFields`），位置由摆点规则重新算，不在物品里存坐标。
 * 词条 / 耐久与耐久上限 / 重铸与修理次数 / 主词条 / 堆叠数量全部跟着走，
 * 捡回来的还是那一把，不是重掷的一把；新增实例字段默认跟随，只改 `ITEM_FIELD_KEYS`。
 */
export type DeathDropItem = ItemFields;

/** 上一局掉在副本里的东西：落点 + 物品（全部实例属性跟着走）。 */
export interface DeathDropPayload {
  readonly x: number;
  readonly y: number;
  readonly items: readonly DeathDropItem[];
}

/** 结算后仍然躺在地上的遗物，壳层把它存进死亡掉落槽。 */
export type LeftoverItem = ItemFields & { readonly x: number; readonly y: number };

/** 一次死亡结出的两份账。 */
export interface DeathSettlement {
  /** 带得回家的部分（保险格里的背包物品；主线是整份）。 */
  readonly kept: RunLoadout;
  /** 丢下的部分（副本进死亡掉落槽；搜打撤直接消失）。 */
  readonly lost: ItemInstance[];
}

/** 遗物摊开的步长：40px 一列、30px 一行，保证名字牌不叠成一堆。 */
const DROP_COL_STEP = 44;
const DROP_ROW_STEP = 30;
const DROP_PER_ROW = 4;

function qualityOf(defId: string): string {
  try {
    return itemDef(defId).quality ?? '白';
  } catch {
    return '白';
  }
}

function nameOf(defId: string): string {
  try {
    return itemDef(defId).name;
  } catch {
    return defId;
  }
}

/**
 * 把一件遗物摆在地面上。位置要**可站、且在与出生点连通的主区**（否则玩家走到墙里
 * 才够得着 50px 的拾取半径，或被墙外孤立地面吞掉），所以过一遍 `nearestReachable()`：
 * 死亡点本身就可能被尸体 / 墙占住。
 */
function placeLeftover(
  s: GameState, item: ItemFields, x: number, y: number, t: number, index: number,
  /** PVE 遗物写 `true`（会被写回存档）；联机 PVP 当场爆的写 `false`。 */
  fromDeathDrop = true,
): void {
  const spot = nearestReachable(s.world, x, y);
  s.drops.push({
    uid: nextDropUid(s),
    x: spot.x,
    y: spot.y,
    kind: 'longsword',
    t,
    // 设计 5.2 的出口：**整份实例字段**跟着遗物走，捡回来的是磨过的那一把。
    ...itemFields(item),
    itemId: item.defId,
    name: nameOf(item.defId),
    quality: qualityOf(item.defId),
    ...(fromDeathDrop ? { fromDeathDrop: true } : {}),
    // 从遗物摊开区中心依次抛出：一件一件落回地面。
    flight: makeDropFlight(x, y, index),
  });
}

/**
 * 局内把物品拖出背包浮层丢弃（2026-12-09）：摆到**玩家实体身边**的确定性落点。
 * 落点只由 `p.x/y` 决定（两端同一逻辑帧同一份 `S`），不读鼠标屏幕坐标 / 相机 /
 * 本机身份；`nearestReachable` 保证捡得到，`makeDropFlight` 就是爆装那套喷射落地
 * 动画。`fromDeathDrop=false` ⇒ 不写回任何人的存档，掉在本局地上谁捡到归谁。
 */
export function placePlayerDrop(s: GameState, player: Player, item: ItemFields): void {
  placeLeftover(s, itemFields(item), player.x + 24, player.y + 12, 0, 0, false);
}

/**
 * 出征时把上一局遗落的东西摆回地图（`deploy` 调用，`reset()` 之后）。
 * 返回摆出来的件数，供 `deployRun()` 的提示语句使用。
 */
export function spawnDeathDrop(s: GameState, payload: DeathDropPayload | undefined): number {
  if (!payload || payload.items.length === 0) return 0;
  const total = payload.items.length;
  const firstRow = Math.min(total, DROP_PER_ROW);
  payload.items.forEach((item, i) => {
    const col = i % DROP_PER_ROW;
    const row = Math.floor(i / DROP_PER_ROW);
    // 首行居中对称，后面每行左对齐：遗物堆看起来像「地上摊开一圈」。
    const span = row === 0 ? firstRow : DROP_PER_ROW;
    const ox = (col - (span - 1) / 2) * DROP_COL_STEP;
    const oy = row * DROP_ROW_STEP;
    placeLeftover(s, item, payload.x + ox, payload.y + oy, i * 0.17, i);
  });
  if (total > 0) {
    say(s, `上一局遗物 ${total} 件 · 走过去点名字牌捡回（再死一次就永久消失）`);
  }
  return total;
}

/** 本局还没捡走的遗物（结算时交回壳层，下次进本还在原地）。 */
export function leftoverDeathDrops(s: GameState): LeftoverItem[] {
  return s.drops
    .filter((d) => d.fromDeathDrop === true)
    .map((d) => ({
      ...itemFields(d),
      defId: d.defId ?? d.itemId ?? 'longsword',
      x: d.x,
      y: d.y,
    }));
}

/**
 * 一次死亡 / 撤离的账。
 *
 * - 成功（撤离 / 主线清场）：整份带回，`lost` 为空（保险格不需要兜底）。
 * - 主线阵亡：整份带回（设计 4「身上 + 背包全不掉」）。
 * - 副本 / 搜打撤阵亡：只有**保险格容器**里的东西回家，其余 `lost`。
 */
/**
 * 联机 PVP 阵亡：当场把身上 / 背包里的东西爆成地上的掉落物，在场的人都能捡。
 *
 * **和 PVE 是两条独立链路，绝不能混用**（用户 2026-11-21 明确要求）：
 * - PVE / 副本：`settleOnDeath()` → 局末写存档的 `deathDrop` 槽 → 下一局
 *   `spawnDeathDrop()` 摆回地图（设计 4 的「二次机会」）。**纯本地，一行不动。**
 * - 联机 PVP：当场生成共享 `drops`，谁都能点名字牌捡走。
 *
 * 分割规则沿用 `meta/inventory.ts::splitOnDeath()`：保险格 `safe` 跟着回家，
 * 背包 + 全部穿戴槽都掉。掉落集合进 `hashGameState`，所以两端必须一致 ——
 * 靠的是「每台机器都持有死者 `runInventory` 的完整副本」（帧同步重放），
 * 不是临时去对方机器上读背包。
 */
export function burstEquipmentOnDeath(s: GameState, player: Player): number {
  const { kept, lost } = splitOnDeath(player.runInventory);
  // 立刻从死者身上摘掉：否则局末 `settleOnDeath()` 会把同一批东西再带回
  // 存档，凭空复制一份。
  player.runInventory.bag = [];
  player.runInventory.equipped = kept.equipped.map((i) => (i ? { ...i } : null));
  player.weaponSlots = [null, null];

  const total = lost.length;
  const firstRow = Math.min(total, DROP_PER_ROW);
  lost.forEach((item, i) => {
    const col = i % DROP_PER_ROW;
    const row = Math.floor(i / DROP_PER_ROW);
    const span = row === 0 ? firstRow : DROP_PER_ROW;
    const ox = (col - (span - 1) / 2) * DROP_COL_STEP;
    const oy = row * DROP_ROW_STEP;
    // `false` = 不是 PVE 遗物，不写回任何人存档，谁捡到归谁。
    // 爆出来的仍然是**整份实例**：捡到的人拿到的就是死者磨过的那把。
    placeLeftover(s, itemFields(item), player.x + ox, player.y + oy, i * 0.17, i, false);
  });
  return total;
}

export function settleOnDeath(s: GameState, survived: boolean): DeathSettlement {
  const whole: RunLoadout = {
    bag: s.runInventory.bag.map((i) => ({ ...i })),
    equipped: s.runInventory.equipped.map((i) => (i ? { ...i } : null)),
    activeWeaponSlot: s.runInventory.activeWeaponSlot,
    safe: (s.runInventory.safe ?? []).map((i) => ({ ...i })),
  };
  if (survived || s.runKind === 'story') return { kept: whole, lost: [] };
  return splitOnDeath(s.runInventory);
}
