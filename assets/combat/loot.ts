/**
 * COMBAT — weighted loot rolls driven by the authored tables.
 *
 * Data authority: assets/resource/tables/*.xlsx -> generated/*.ts.
 * This module owns ONLY the roll algorithm; it never hard-codes an item,
 * monster, pool or weight. Deterministic seeded PRNG keeps playthrough and
 * the loot-distribution report reproducible.
 */

import { item } from '../resource/generated/item.ts';
import { weapon } from '../resource/generated/weapon.ts';
import { monster } from '../resource/generated/monster.ts';
import { loot_pool } from '../resource/generated/loot_pool.ts';
import { equip_main } from '../resource/generated/equip_main.ts';
import { attribute } from '../resource/generated/attribute.ts';
import { rollMainStatFrom, type MainStatRoll } from '../meta/main-stat.ts';

// 局内 PRNG 的唯一实现在 `meta/main-stat.ts`（零 import）：局外 GM 一键发装备
// 转译成 `meta-ui/main-stat.js` 后用的是同一份，掷值规则不许分叉。
export { makeRng } from '../meta/main-stat.ts';

export type ItemId = (typeof item)[number]['id'];
export type MonsterId = (typeof monster)[number]['id'];

export interface LootEntry {
  readonly itemId: ItemId;
  readonly weight: number;
}

export interface LootRoll {
  readonly itemId: ItemId;
  readonly name: string;
  readonly quality: string;
  readonly damageMin: number;
  readonly damageMax: number;
  readonly poolId: number;
  /** Uniform [0,1) draw that selected this entry (for debugging / reports). */
  readonly draw: number;
}

const ITEM_BY_ID = new Map(item.map((row) => [row.id as string, row]));
const WEAPON_BY_ID = new Map(weapon.map((row) => [row.id as string, row]));
const MONSTER_BY_ID = new Map(monster.map((row) => [row.id as string, row]));
const EQUIP_MAIN_BY_ID = new Map(equip_main.map((row) => [row.id as string, row]));
/** 戒指 / 项链主词条随机到的属性池，直接用 `attribute.xlsx` 的五行，别处不再列一份。 */
const ATTR_IDS: readonly string[] = attribute.map((row) => row.id as string);

export function itemRow(id: string) {
  return ITEM_BY_ID.get(id);
}

export function weaponRow(id: string) {
  return WEAPON_BY_ID.get(id);
}

export function monsterRow(id: string) {
  return MONSTER_BY_ID.get(id);
}

/**
 * 一只怪给多少经验（`monster.xlsx::xp`）。等级只来自击杀经验（设计 6.1），
 * 所以这是升级经济**唯一**的入水口；表缺行时退回 10，保证「没配表也能升级」。
 */
export const MONSTER_XP_DEFAULT = 10;

export function monsterXp(monsterId: string): number {
  return monsterRow(monsterId)?.xp ?? MONSTER_XP_DEFAULT;
}

/**
 * The two authored tables are split by concern and MUST be joined by id:
 *   `item.xlsx`   -> identity (`name`), `item_type`, `stack_size`
 *   `weapon.xlsx` -> `weapon_subtype`, `damage_min/max`（攻击力主词条）,
 *                   `spell_min/max`（法术强度主词条）
 * An item without a weapon row (future consumables) keeps its identity but has
 * no combat attributes. `weapon_subtype = 子弹` marks ammunition: it has a
 * weapon row for damage numbers but is NOT a launchable weapon.
 */
export interface AuthoredItemView {
  readonly id: string;
  readonly name: string;
  readonly item_type: string;
  readonly stack_size: number;
  readonly quality: string;
  /** 攻击力主词条区间（剑 / 弓）；法杖为 0。 */
  readonly damage_min: number;
  readonly damage_max: number;
  /** 法术强度主词条区间（法杖）；其余武器为 0。 */
  readonly spell_min: number;
  readonly spell_max: number;
  /** null when the item has no weapon row; never inferred from the id prefix. */
  readonly weapon_subtype: string | null;
}

/** THE join point. Every consumer of item attributes should go through this. */
export function authoredItem(id: string): AuthoredItemView | undefined {
  const base = ITEM_BY_ID.get(id);
  if (base === undefined) return undefined;
  const w = WEAPON_BY_ID.get(id);
  return {
    id: base.id,
    name: base.name,
    item_type: base.item_type,
    stack_size: base.stack_size,
    quality: base.quality,
    damage_min: w?.damage_min ?? 0,
    damage_max: w?.damage_max ?? 0,
    spell_min: w?.spell_min ?? 0,
    spell_max: w?.spell_max ?? 0,
    weapon_subtype: w?.weapon_subtype ?? null,
  };
}

/** Entries of a pool, in table order. Empty array = that monster drops nothing. */
export function poolEntries(poolId: number): readonly LootEntry[] {
  return loot_pool
    .filter((row) => row.loot_pool_id === poolId)
    .map((row) => ({ itemId: row.item_id as ItemId, weight: row.weight }));
}

/** Theoretical probability of each item in a pool, keyed by item id. */
export function theoreticalDistribution(poolId: number): Record<string, number> {
  const entries = poolEntries(poolId);
  const total = entries.reduce((n, e) => n + e.weight, 0);
  const out: Record<string, number> = {};
  if (total <= 0) return out;
  for (const e of entries) out[e.itemId] = e.weight / total;
  return out;
}

/**
 * Roll one item from an authored pool. THE sampling algorithm: monster kills and
 * destructibles both come through here, so "how often does 提丰之牙 drop" has a
 * single answer that `loot-report.mjs` can measure.
 */
export function rollPool(poolId: number, rng: () => number): LootRoll | null {
  const entries = poolEntries(poolId);
  const total = entries.reduce((n, e) => n + e.weight, 0);
  if (total <= 0 || entries.length === 0) return null;

  const draw = rng();
  let cursor = draw * total;
  let chosen = entries[entries.length - 1]!;
  for (const entry of entries) {
    cursor -= entry.weight;
    if (cursor < 0) {
      chosen = entry;
      break;
    }
  }
  const row = authoredItem(chosen.itemId);
  if (row === undefined) return null;
  return {
    itemId: chosen.itemId,
    name: row.name,
    quality: row.quality,
    damageMin: row.damage_min,
    damageMax: row.damage_max,
    poolId,
    draw,
  };
}

/**
 * 一件武器在**生成（掉落）时**从 `weapon.xlsx` 的 [damage_min, damage_max]
 * 掷出的恒定伤害（2026-11-17）。这是实例属性，和词条一样掷一次就定，
 * 之后跟着这件物品跨堆 / 进存档；攻击时不再每次现算区间。
 *
 * 没有表行 / 区间无效（药、演示剑）→ null，调用方不写这个字段，
 * 攻击侧回落到旧的中值口径，老存档因此不受影响。
 * `rng` 由调用方给（Worker 用 `GameState.rng`），同 seed 可复现。
 */
export function rollWeaponDamage(defId: string, rng: () => number): number | null {
  const row = authoredItem(defId);
  if (row === undefined || row.damage_max <= row.damage_min) return null;
  return Math.round(row.damage_min + (row.damage_max - row.damage_min) * rng());
}

/**
 * 主词条掷值：`weapon_subtype` 决定这把武器掷的是**攻击力**还是**法术强度**。
 *
 * 掉落路径只调用这**一次**，所以 rng 消耗次数与旧的 `rollWeaponDamage()` 完全相同，
 * 同 seed 的掉落序列不移位。返回的 `stat` 决定数值落到 `ItemInstance.damage` 还是
 * `.spell`（两者都是跟物品走的实例属性，见 `meta/inventory.ts`）。
 */
export type WeaponStatKind = 'attack' | 'spell';
export interface WeaponStatRoll {
  readonly stat: WeaponStatKind;
  readonly value: number;
}

export function rollWeaponStat(defId: string, rng: () => number): WeaponStatRoll | null {
  const row = authoredItem(defId);
  if (row === undefined) return null;
  const got = rollMainStatFrom(row, undefined, [], rng);
  if (got === null || got.target === 'main') return null;
  return { stat: got.target, value: got.value };
}

// 掉落时唯一的**主词条**掷值入口（2026-12-07 扩展到防具 / 首饰，
// 2026-12-08 规则搬到 `meta/main-stat.ts` 与局外 GM 共用一份）。
export type { MainStatRoll } from '../meta/main-stat.ts';

/**
 * 武器仍由 `weapon.xlsx` 决定攻击力 / 法术强度；没有武器行的物品查
 * `equip_main.xlsx`，按 `kind` 掷一件防具 / 首饰的主词条：
 * reduction(%)、move_speed(px/s)、random_attr(五属性之一 + 点数)。
 * 规则本体在 `meta/main-stat.ts::rollMainStatFrom`，这里只负责注入表行与 `s.rng`。
 */
export function rollMainStat(defId: string, rng: () => number): MainStatRoll | null {
  return rollMainStatFrom(
    authoredItem(defId), EQUIP_MAIN_BY_ID.get(defId), ATTR_IDS, rng,
  );
}

/**
 * Roll one item for a killed monster.
 * Falls back to the first item of the table only if the authored data is
 * inconsistent (unknown monster / empty pool) — that is a data bug, and the
 * caller records it rather than silently producing `null` drops.
 */
export function rollLoot(monsterId: string, rng: () => number): LootRoll | null {
  const monster = monsterRow(monsterId);
  if (monster === undefined) return null;
  return rollPool(monster.loot_pool_id, rng);
}
