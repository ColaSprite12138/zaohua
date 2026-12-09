/**
 * COMBAT — weighted loot rolls driven by the authored tables.
 *
 * Data authority: assets/resource/tables/*.xlsx -> generated/*.ts.
 * This module owns ONLY the roll algorithm; it never hard-codes an item,
 * monster, pool or weight. Deterministic seeded PRNG keeps playthrough and
 * the loot-distribution report reproducible.
 */

import { item } from '../resource/generated/item.ts';
import { consumable } from '../resource/generated/consumable.ts';
import { QUALITY_ORDER } from '../meta/inventory.ts';
import { weapon } from '../resource/generated/weapon.ts';
import { monster } from '../resource/generated/monster.ts';
import { loot_drop } from '../resource/generated/loot_drop.ts';
import { destructible as destructibleRows } from '../resource/generated/destructible.ts';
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

/** 一次三级抽取的产物：`category → quality → item`，每件固定消耗 3 次 `s.rng` draw。 */
export interface LootRoll {
  readonly itemId: ItemId;
  readonly name: string;
  readonly quality: string;
  readonly damageMin: number;
  readonly damageMax: number;
  readonly category: string;
  readonly group: string;
  readonly mode: LootMode;
  readonly tier: string;
  /** 三次 [0,1) draw：类别 / 品质 / 具体物品（调试与报告用）。 */
  readonly draws: readonly [number, number, number];
}

export type LootMode = 'pve' | 'online';
export type LootGroup = 'equipment' | 'collectible' | 'consumable';

/** 掉落档位：怪的 normal/elite/boss 与可破坏物的 crate/coffer/reliquary 共用一张规则表。 */
export interface LootSpec {
  readonly mode: LootMode;
  readonly tier: string;
}

export interface DropPlan {
  readonly spec: LootSpec;
  readonly count: number;
  /** 保底品质；空串 = 无保底。保底件也走完整三级，品质被钉住但仍消耗一次 draw。 */
  readonly guarantee: string;
}

/** 品质阶梯（顺序即强弱、防具没有暗金行时按此往低一档回退）来自 `meta/inventory.ts` 的唯一真源。 */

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

/**
 * 掉落规则表（`loot_drop.xlsx`）的唯一读取处：按 (mode, tier, axis, group) 取行，
 * 表顺序即轮盘顺序。不写行 = 该档必定不出这一格。
 */
function ruleRows(spec: LootSpec, axis: 'category' | 'quality', group = 'all') {
  return loot_drop.filter(
    (row) => row.mode === spec.mode && row.tier === spec.tier
      && row.axis === axis && (axis === 'category' || row.group === group)
      && row.weight > 0,
  );
}

/** 部位级类别所属的品质组：8 个装备部位共用 equipment 组。 */
export function groupOf(category: string): LootGroup {
  if (category === 'collectible') return 'collectible';
  if (category === 'consumable') return 'consumable';
  return 'equipment';
}

/**
 * 局内维修锉刀**只从局外带入，不进掉落池**（用户 2026-12-09）。
 * 判据来自 `consumable.xlsx::repair_amount`，没有第二份 id 名单；把它们从
 * `candidates()` 里排除也保住了同 seed 的三级抽取序列（"加掉落池行改序列"陷阱）。
 */
const REPAIR_TOOL_IDS: ReadonlySet<string> = new Set(
  consumable.filter((r) => r.repair_amount > 0).map((r) => String(r.id)),
);

/** 物品属于哪个部位级类别，由 `item.xlsx` 的 equip / item_type 唯一决定。 */
function categoryOf(row: (typeof item)[number]): string | null {
  if (REPAIR_TOOL_IDS.has(String(row.id))) return null;
  if (row.equip) return row.equip;
  if (row.item_type === '收藏品') return 'collectible';
  if (row.item_type === '消耗品' || row.item_type === '弹药') return 'consumable';
  return null;
}

/**
 * (类别, 品质) 的候选 defId。**没有候选时按品质降序回退**（防具没有暗金行），
 * 保证「破坏可破坏物、杀怪必定有掉落」；回退是纯查表，不额外消耗 draw。
 */
export function candidates(category: string, quality: string): readonly string[] {
  const from = QUALITY_ORDER.indexOf(quality);
  for (let i = from < 0 ? QUALITY_ORDER.length - 1 : from; i >= 0; i -= 1) {
    const q = QUALITY_ORDER[i]!;
    const ids = item.filter((r) => r.quality === q && categoryOf(r) === category)
      .map((r) => r.id as string);
    if (ids.length > 0) return ids;
  }
  return [];
}

/** 该组品质的理论边际概率（报告脚本 / 护栏用）。 */
export function theoreticalQuality(spec: LootSpec, group: LootGroup): Record<string, number> {
  const rows = ruleRows(spec, 'quality', group);
  const total = rows.reduce((n, r) => n + r.weight, 0);
  const out: Record<string, number> = {};
  if (total <= 0) return out;
  for (const r of rows) out[String(r.key)] = r.weight / total;
  return out;
}

/** 部位级类别的理论概率。 */
export function theoreticalCategory(spec: LootSpec): Record<string, number> {
  const rows = ruleRows(spec, 'category');
  const total = rows.reduce((n, r) => n + r.weight, 0);
  const out: Record<string, number> = {};
  if (total <= 0) return out;
  for (const r of rows) out[String(r.key)] = r.weight / total;
  return out;
}

/** 与旧 rollPool 相同的轮盘赌，但返回 draw 本身；每次恰好消耗一次 rng。 */
function weightedPick<T extends { readonly weight: number }>(
  rows: readonly T[], rng: () => number,
): { row: T; draw: number } | null {
  const total = rows.reduce((n, r) => n + r.weight, 0);
  if (total <= 0 || rows.length === 0) return null;
  const draw = rng();
  let cursor = draw * total;
  let chosen = rows[rows.length - 1]!;
  for (const r of rows) {
    cursor -= r.weight;
    if (cursor < 0) { chosen = r; break; }
  }
  return { row: chosen, draw };
}

/**
 * THE 采样算法（2026-12-09）：**先抽类别 → 再抽品质 → 再抽具体物品**。
 * 三次 draw 恒定、独立有放回；`forcedQuality` 用于保底件，钉住品质但仍消耗一次 draw，
 * 所以保底件与附加件的 rng 消耗次数完全一致（帧同步两端不会分叉）。
 */
export function rollDrop(spec: LootSpec, rng: () => number, forcedQuality?: string): LootRoll | null {
  const cat = weightedPick(ruleRows(spec, 'category'), rng);
  if (cat === null) return null;
  const category = String(cat.row.key);
  const group = groupOf(category);

  let quality: string;
  let qDraw: number;
  if (forcedQuality !== undefined && forcedQuality !== '') {
    qDraw = rng();
    quality = forcedQuality;
  } else {
    const q = weightedPick(ruleRows(spec, 'quality', group), rng);
    if (q === null) return null;
    qDraw = q.draw;
    quality = String(q.row.key);
  }

  const iDraw = rng();
  const ids = candidates(category, quality);
  if (ids.length === 0) return null;
  const itemId = ids[Math.floor(iDraw * ids.length)]! as ItemId;
  const row = authoredItem(itemId);
  if (row === undefined) return null;
  return {
    itemId, name: row.name, quality: row.quality,
    damageMin: row.damage_min, damageMax: row.damage_max,
    category, group, mode: spec.mode, tier: spec.tier,
    draws: [cat.draw, qDraw, iDraw],
  };
}

/** 怪的掉落计划：档位、件数、保底品质全在 `monster.xlsx` 里，调用方不自己判 tier。 */
export function monsterDropPlan(monsterId: string, mode: LootMode): DropPlan | null {
  const row = monsterRow(monsterId);
  if (row === undefined) return null;
  return {
    spec: { mode, tier: String(row.tier) },
    count: mode === 'online' ? row.online_drops : row.pve_drops,
    guarantee: String(mode === 'online' ? row.online_guarantee : row.pve_guarantee),
  };
}

/** 可破坏物的掉落计划：kind 本身就是档位，件数取 `destructible.xlsx::drops`。 */
export function destructibleDropPlan(kind: string, mode: LootMode): DropPlan | null {
  const row = destructibleRows.find((r) => r.id === kind);
  if (row === undefined) return null;
  return { spec: { mode, tier: String(row.id) }, count: row.drops, guarantee: '' };
}

/** 掉落模式：`s.online` 为唯一分流键（走帧同步 = online）。 */
export function lootMode(online: boolean): LootMode {
  return online ? 'online' : 'pve';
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

/** 兼容期不再有 rollLoot / rollPool：调用方一律走 `monsterDropPlan()` + `rollDrop()`。 */
