/**
 * 耐久（设计文档 5.2「抗通胀四条出口」之一 / 7.4「武器类型与消耗」）。
 *
 * 四条规则（用户 2026-12-09 改版口径）：
 *
 * 1. **武器按攻击次数磨**：每次起手 −1，与命中 / 伤害都无关，打空也扣。
 *    上限来自 `weapon.xlsx::durability`（近战 160 / 远程·法术 110）。
 * 2. **防具按受到伤害磨**：一次受击的总扣量 = `原始伤害 × combat_rule.xlsx::durability_gear`
 *    （减伤前的 amount），**均摊给身上所有未破损的防具**；破损件跳过。
 *    每件的扣量**向上取整**（用户 2026-12-12 定），耐久只存整数、不做小数运算。
 *    上限来自 `equip_durability.xlsx`（部位 × 品质 48 行）。
 * 3. **扣到 0 = 损坏 / 完全失效**：武器伤害回落空手、HUD 标红；防具破损后
 *    词条 / 主词条减伤 / 移速全部失效（`attributes.ts` 的破损过滤）。
 * 4. **上限会被修低**（2026-11-17 抗通胀口径）：局外工坊修理时按补回的耐久
 *    永久扣掉一部分上限（`workshop.xlsx::max_loss_pct`），存在 `ItemInstance.durabilityMax` 上。
 *
 * 耐久写在 `ItemInstance.durability` 上，跟着物品跨堆 / 跨局 / 进存档；缺口只在
 * 「捡到时没有这个字段」—— 那时按上限补齐，所以新装备永远是满耐久。
 *
 * ⚠ 读上限一律走 `durabilityMaxOf(item)`，**不要直接读表**：出厂上限只是第一任上限。
 * ⚠ 帧同步：磨谁必须显式传 `target: Player`，缺省 `s.player` 只是 PVE 单测兼容；
 *    结算发生在按玩家循环之外时读本机，两端背包当场分叉。
 */

import { combat_rule } from '../resource/generated/combat_rule.ts';
import { weapon } from '../resource/generated/weapon.ts';
import { item as itemRows } from '../resource/generated/item.ts';
import { equip_durability } from '../resource/generated/equip_durability.ts';
import { durabilityCap, durabilityCurrent } from '../meta/inventory.ts';
import { say } from './effects.ts';
import { weaponClassOf, type WeaponClass } from './attack-spec.ts';
import { activeWeapon, type GameState, type Player } from './state.ts';

const RULE = combat_rule[0];
const WEAPON_BY_ID = new Map(weapon.map((row) => [String(row.id), row]));
const ITEM_BY_ID = new Map(itemRows.map((row) => [String(row.id), row]));
/** 戒指两个槽同值，join 键用「部位 kind × 品质」，不用槽 id。 */
const ARMOR_DURABILITY = new Map(
  equip_durability.map((r) => [`${r.equip}:${r.quality}`, r.durability]),
);

/** 一件带耐久的物品的最小形状（`ItemInstance` / 词条载体都满足）。 */
export interface DurabilityItem {
  readonly defId?: string;
  readonly durability?: number;
  readonly durabilityMax?: number;
}

/**
 * **出厂**耐久上限：武器查 `weapon.xlsx`，防具按 `item.xlsx` 的 equip/quality
 * 查 `equip_durability.xlsx`。表里没有这一行（演示长剑 / 消耗品）按 0 = 不参与耐久。
 *
 * `attributes.ts` 的破损过滤读的是同一组表，没有第二份数值。
 */
export function maxDurability(defId: string): number {
  const w = WEAPON_BY_ID.get(defId);
  if (w !== undefined) return w.durability;
  const row = ITEM_BY_ID.get(defId);
  if (row === undefined || !row.equip || !row.quality) return 0;
  return ARMOR_DURABILITY.get(`${row.equip}:${row.quality}`) ?? 0;
}

/**
 * 这一件**现在**的耐久上限（设计 5.2：修一次就永久掉一截）。
 *
 * - 没有 `durabilityMax` 字段 = 没修过 = 出厂上限（老存档天然如此）。
 * - 夹在 `[1, 出厂上限]`；下限 1 是硬底 —— 上限 0 的语义是"不参与耐久"。
 */
export function durabilityMaxOf(item: DurabilityItem | null): number {
  if (item === null || item.defId === undefined) return 0;
  return durabilityCap(maxDurability(item.defId), item.durabilityMax);
}

/** 当前耐久。没有字段＝刚捡到，按上限算（**不写回**）。 */
export function durabilityOf(item: DurabilityItem | null): number {
  if (item === null || item.defId === undefined) return 0;
  return durabilityCurrent(durabilityMaxOf(item), item.durability);
}

/** 这把武器还能不能用。没有耐久概念的物品（演示长剑）永远可用。 */
export function weaponUsable(item: DurabilityItem | null): boolean {
  if (item === null) return true;
  const max = durabilityMaxOf(item);
  if (max <= 0) return true;
  return durabilityOf(item) > 0;
}

/**
 * 装备是否**完好**（`attributes.ts` 破损过滤用）。空槽返回 false，
 * 没有耐久概念的物品返回 true。
 */
export function itemUsable(item: DurabilityItem | null): boolean {
  if (item === null || item.defId === undefined) return false;
  return weaponUsable(item);
}

/** 当前激活的武器槽是否已经损坏（HUD 与 `attack.ts` 都读它）。 */
export function activeWeaponBroken(s: GameState): boolean {
  return !weaponUsable(s.runInventory.equipped[s.activeWeaponSlot] ?? null);
}

/**
 * 当前手持武器的类别（**空手攻击门禁与技能武器门禁共用这一份判据**）。
 *
 * 「空手」= 槽里没有武器 **或** 耐久归零（用户 2026-12-09 定案）；
 * 损坏的装备仍在槽里但按空手算，与 `attack.ts` 的 `armed` 口径一致。
 * 读的是 `withPlayer()` 绑定后的代理字段，两端逐位相同。
 */
export function activeWeaponClass(s: GameState): WeaponClass {
  if (activeWeaponBroken(s)) return 'bare';
  return weaponClassOf(activeWeapon(s));
}

/** 磨损写入的唯一出口：整份实例透传，只覆盖 durability，保住词条 / 主词条。 */
function writeDurability(p: Player, slot: number, after: number): void {
  const item = p.runInventory.equipped[slot];
  if (item === undefined || item === null) return;
  p.runInventory.equipped[slot] = { ...item, durability: after };
}

/**
 * **武器按起手次数磨**。每次成功起手（普攻 / 技能 / 远程发射）调一次，
 * 固定 −1；命中与否、造成多少伤害都无关。免费拒绝不调用，所以不扣。
 *
 * 只作用于当前激活的武器槽：副手不磨；空手 / 无耐久物品 / 已损坏都是 no-op。
 */
export function wearWeapon(s: GameState, times = 1, target?: Player): void {
  const p = target ?? s.player;
  const loss = Math.max(0, Math.trunc(times));
  if (loss <= 0) return;
  const slot = p.activeWeaponSlot;
  const item = p.runInventory.equipped[slot] ?? null;
  if (item === null) return;
  if (durabilityMaxOf(item) <= 0) return;
  const before = durabilityOf(item);
  if (before <= 0) return;
  const after = Math.max(0, before - loss);
  writeDurability(p, slot, after);
  if (after <= 0) say(s, '武器损坏 · 伤害回落空手（带回局外可换一把）');
}

/**
 * **防具按受到伤害磨**。总扣量 = 减伤前的原始伤害 × `durability_gear`，
 * 均摊给 8 个防具槽里**未破损**的每一件；各自夹到 0，溢出不二次分摊。
 *
 * **每件扣量向上取整**（用户 2026-12-12 定）：`durability` 进 S / hash / 存档，
 * 若按 `total / viable.length` 直接写小数，`repairEquipment()` 返回的补回量会带
 * 浮点尾数（提示曾显示「耐久 +1.2000000000000028」）。取整后扣除与修复都是整数，
 * 两端逐位一致；代价是小额伤害每件至少 −1，总扣量可能大于理论值。
 *
 * 候选池为空（没穿防具 / 全破损）或总扣量 ≤ 0 一律 no-op。
 * 破损件跳过，所以战力随受击逐件掉队，而不是一次性崩。
 */
export function wearArmor(s: GameState, amount: number, target?: Player): void {
  const p = target ?? s.player;
  const total = Math.max(0, amount) * RULE.durability_gear;
  if (!(total > 0)) return;
  const viable: number[] = [];
  for (let slot = 2; slot < p.runInventory.equipped.length; slot += 1) {
    const item = p.runInventory.equipped[slot] ?? null;
    if (item === null || !itemUsable(item)) continue;
    if (durabilityMaxOf(item) <= 0) continue;
    viable.push(slot);
  }
  if (viable.length === 0) return;
  const each = Math.ceil(total / viable.length);
  let broke = false;
  for (const slot of viable) {
    const after = Math.max(0, durabilityOf(p.runInventory.equipped[slot] ?? null) - each);
    writeDurability(p, slot, after);
    if (after <= 0) broke = true;
  }
  if (broke) say(s, '防具损坏 · 词条与减伤失效（带回局外可修或换一件）');
}

/**
 * **局内维修道具加耐久的唯一出口**，与磨损共用 `writeDurability()`，
 * 所以整份实例（词条 / 主词条 / 上限）照样保住。
 *
 * 用户 2026-12-09 定：局内修**不扣 `durabilityMax`、不涨 `repairs`**（涨价和
 * 压上限都是局外工坊那条金币链的事，这里只消耗一件背包道具 + 5 秒引导时间）。
 * 补到当前实例上限为止，返回**实际补回的点数**（0 = 没修成）。
 */
export function repairEquipment(p: Player, slot: number, amount: number): number {
  const item = p.runInventory.equipped[slot] ?? null;
  const cap = durabilityMaxOf(item);
  if (cap <= 0 || !(amount > 0)) return 0;
  const before = durabilityOf(item);
  const after = Math.min(cap, before + Math.max(0, Math.trunc(amount)));
  if (after <= before) return 0;
  writeDurability(p, slot, after);
  return after - before;
}

/** 投影用：10 个装备槽的「当前 / 上限」，HUD 与验收脚本都读它。 */
export function durabilitySnapshot(
  s: GameState,
): { slot: number; current: number; max: number; broken: boolean }[] {
  return s.runInventory.equipped.map((item, slot) => {
    const it = item ?? null;
    const max = durabilityMaxOf(it);
    const current = durabilityOf(it);
    return { slot, current, max, broken: it !== null && max > 0 && current <= 0 };
  });
}
