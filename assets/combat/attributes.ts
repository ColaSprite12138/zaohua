/**
 * 人物基础属性 → 派生战斗数值（2026-12-04 口径 B / v2 设计正本）。
 *
 * 数值唯一来源是 `tables/*.xlsx`（经 `generated/*.ts`）。属性点数只来自
 * **穿戴中的装备词条 + 已点亮的星图节点**，两者都是同源数据：
 * `runInventory` 与 `starNodes` 本来就在 `PLAYER_KEYS` / hash 里，
 * 所以每个客户端按同一张表现算，联机不会出现两份属性。
 *
 * 这里只做绝对值加算：不设计任何百分比加成，也没有乘法乘区。
 * 伤害减免是结算规则（`mitigatedDamage`），不在这里参与派生。
 */

import { attribute } from '../resource/generated/attribute.ts';
import { weapon as weaponRows } from '../resource/generated/weapon.ts';
import { starmap } from '../resource/generated/starmap.ts';
import { item as itemRows } from '../resource/generated/item.ts';
import { equip_durability } from '../resource/generated/equip_durability.ts';
import { durabilityCap, durabilityCurrent } from '../meta/inventory.ts';
import { gearAffixTotal, type AffixCarrier, type AffixGear, type AffixStat } from '../meta/affix.ts';

export type AttributeId = typeof attribute[number]['id'];
export type AttributePoints = Record<AttributeId, number>;

/** 词条 stat / 星图 effect → 属性 id。口径 B 只有这五种给点数的键。 */
const KEY_TO_ATTR: Readonly<Record<string, AttributeId>> = {
  attr_strength: 'strength',
  attr_intellect: 'intellect',
  attr_faith: 'faith',
  attr_stamina: 'stamina',
  attr_will: 'will',
};
const STAR_BY_ID = new Map(starmap.map((r) => [r.id as string, r]));
const WEAPON_BY_ID = new Map(weaponRows.map((r) => [String(r.id), r]));
const ITEM_BY_ID = new Map(itemRows.map((r) => [String(r.id), r]));
const ARMOR_DURABILITY = new Map(
  equip_durability.map((r) => [`${r.equip}:${r.quality}`, r.durability]),
);

/**
 * 破损装备**完全失效**（用户 2026-12-09）：词条、主词条减伤、移速都不再生效。
 * 上限与 `combat/durability.ts::maxDurability` 同源同表（不 import 它，避免
 * `attributes → durability → state → attributes` 的模块循环），没有第二份数值。
 */
function gearItemUsable(item: AffixCarrier | null): boolean {
  if (item === null) return false;
  // 没有 defId 的词条载体（老夹具 / 只带词条的形状）查不到表，按"无耐久概念"生效。
  if (item.defId === undefined) return true;
  const w = WEAPON_BY_ID.get(item.defId);
  let tableMax = 0;
  if (w !== undefined) tableMax = w.durability;
  else {
    const row = ITEM_BY_ID.get(item.defId);
    if (row !== undefined && row.equip && row.quality) {
      tableMax = ARMOR_DURABILITY.get(`${row.equip}:${row.quality}`) ?? 0;
    }
  }
  // 没有耐久概念的演示物品永远生效。
  if (tableMax <= 0) return true;
  const cap = durabilityCap(tableMax, item.durabilityMax);
  return durabilityCurrent(cap, item.durability) > 0;
}

/** 把破损件从穿戴列表里摘掉（只影响"读"，不写状态 / 不摘实体）。 */
function usableGear(gear: AffixGear | null | undefined): AffixGear | null {
  if (gear === null || gear === undefined) return null;
  return {
    ...gear,
    equipped: gear.equipped.map((item) => (gearItemUsable(item) ? item : null)),
  };
}

/**
 * 当前**激活武器槽**那把法杖的主词条（法术强度），汇进角色面板的 `spellDamage`。
 * 主词条是实例值（`ItemInstance.spell`，掉落时从区间掷一次）；商店 / 老存档没有
 * 这个字段时回退 `weapon.xlsx::spell_min/max` 的中值，与 `weaponDamage()` 同一口径。
 * 剑 / 弓 / 空槽一律 0 —— `damage_min/max`（攻击力）不在这里加，它由 `weaponDamage()`
 * 在普攻出口单独算。
 */
export function staffSpellOf(gear: AffixGear | null | undefined): number {
  const g = usableGear(gear);
  const item = g?.equipped[g.activeWeaponSlot];
  if (item === null || item === undefined || item.defId === undefined) return 0;
  const row = WEAPON_BY_ID.get(item.defId);
  if (row === undefined || row.weapon_subtype !== '法术') return 0;
  const value = typeof item.spell === 'number'
    ? item.spell
    : (row.spell_min + row.spell_max) / 2;
  return Math.trunc(value);
}

/** 某件穿戴实例上的主词条（结构化形状，与 `meta/inventory.ts` 同形）。 */
type GearMain = NonNullable<AffixCarrier['main']>;

/**
 * 穿戴中生效的主词条（2026-12-07）：与 `gearAffixTotal` 同一口径，
 * **双武器槽只算激活那把**，其余 8 槽全算；背包 / 仓库不算。
 */
function gearMainStatsOf(gear: AffixGear | null | undefined): GearMain[] {
  const out: GearMain[] = [];
  const g = usableGear(gear);
  g?.equipped.forEach((item, i) => {
    if (!item || item.main === undefined) return;
    const isWeaponSlot = i === 0 || i === 1;
    if (isWeaponSlot && i !== g.activeWeaponSlot) return;
    out.push(item.main);
  });
  return out;
}

/** 四件护甲主词条的合计减伤比例（0~1），与意志减伤是**独立乘区**。 */
export function gearReductionOf(gear: AffixGear | null | undefined): number {
  let pct = 0;
  for (const main of gearMainStatsOf(gear)) {
    if (main.kind === 'reduction') pct += main.value;
  }
  return Math.min(1, Math.max(0, pct / 100));
}

/** 靴子主词条给的绝对移动速度（px/s），加在基础走速上。 */
export function gearMoveSpeedOf(gear: AffixGear | null | undefined): number {
  let speed = 0;
  for (const main of gearMainStatsOf(gear)) {
    if (main.kind === 'move_speed') speed += main.value;
  }
  return Math.trunc(speed);
}

/** 表里配的人物自带点数初值（当前全 0，来源是装备 + 星图）。 */
export function baseAttributePoints(): AttributePoints {
  const out = {} as AttributePoints;
  for (const row of attribute) out[row.id as AttributeId] = row.points;
  return out;
}

/**
 * 汇总属性点数。装备只算激活武器槽（`gearAffixTotal` 的既有规则），
 * 星图节点按 `effect` 键加 `magnitude`（口径 B 统一为整数点数）。
 */
export function attributePointsFrom(
  gear: AffixGear | null | undefined,
  starNodes: readonly string[],
): AttributePoints {
  const out = baseAttributePoints();
  const g = usableGear(gear);
  if (g) {
    for (const key of Object.keys(KEY_TO_ATTR)) {
      const id = KEY_TO_ATTR[key];
      if (id !== undefined) out[id] += gearAffixTotal(g, key as AffixStat);
    }
    // 戒指 / 项链的主词条同样是属性点数：随机到五属性之一，与词条点数直接相加。
    for (const main of gearMainStatsOf(g)) {
      if (main.kind !== 'random_attr' || main.stat === undefined) continue;
      if (!Object.prototype.hasOwnProperty.call(out, main.stat)) continue;
      out[main.stat as AttributeId] += main.value;
    }
  }
  for (const nodeId of starNodes) {
    const row = STAR_BY_ID.get(nodeId);
    if (row === undefined) continue;
    const id = KEY_TO_ATTR[row.effect as string];
    if (id !== undefined) out[id] += row.magnitude;
  }
  return out;
}

export interface DerivedAttributes {
  /** 生命上限的绝对值加成：基础值 + 这个值（耐力）。 */
  readonly hpBonus: number;
  /** 法力上限的绝对值加成：基础值 + 这个值（智慧）。 */
  readonly manaBonus: number;
  /** 普通攻击伤害的绝对值加成：武器白值 + 这个值（力量）。 */
  readonly physicalDamage: number;
  /** 法术强度（智慧），技能法术系数的基准。 */
  readonly spellDamage: number;
  /** 治疗强度（信仰），技能治疗系数的基准；红药不受影响。 */
  readonly healing: number;
  /** 意志提供的减伤比例（0~1），与状态减伤**乘算**。 */
  readonly damageReduction: number;
}

/**
 * 全部按绝对值加算；同一属性的多个来源直接相加，不互相乘。
 * 口径：结果只保留整数位（去尾，不四舍五入）。唯一例外是 `damageReduction`：
 * 它是 0~1 的乘区比例，截断成 0 会让意志属性失效，比例保留、扣血结果去尾。
 */
export function deriveAttributes(points: AttributePoints): DerivedAttributes {
  const whole = (v: number): number => Math.trunc(v);
  let hpBonus = 0;
  let manaBonus = 0;
  let physicalDamage = 0;
  let spellDamage = 0;
  let healing = 0;
  let damageReduction = 0;
  for (const row of attribute) {
    const p = points[row.id as AttributeId] ?? 0;
    hpBonus += p * row.hp_per_point;
    manaBonus += p * row.mana_per_point;
    physicalDamage += p * row.physical_per_point;
    spellDamage += p * row.spell_per_point;
    healing += p * row.healing_per_point;
    damageReduction += p * row.reduction_per_point;
  }
  return {
    hpBonus: whole(hpBonus), manaBonus: whole(manaBonus),
    physicalDamage: whole(physicalDamage), spellDamage: whole(spellDamage),
    healing: whole(healing), damageReduction,
  };
}

/**
 * 便捷入口：从穿戴 + 星图节点一次拿到派生值。
 * `stackBonus` 是叠潮铭刻按层数给两条伤害派生值各加的绝对值（同源 S 层状态），
 * 缺省 0，不改变既有调用方的口径。
 */
export function deriveFrom(
  gear: AffixGear | null | undefined,
  starNodes: readonly string[],
  stackBonus = 0,
): DerivedAttributes {
  const derived = deriveAttributes(attributePointsFrom(gear, starNodes));
  // 角色面板的法术强度 = 智慧派生 + 当前法杖主词条。法杖普攻与法术技能都读
  // 这一份面板值（`ranged.ts` / `skills.ts`），不存在第二套"武器法强"。
  const staffSpell = staffSpellOf(gear);
  const d = staffSpell === 0
    ? derived
    : { ...derived, spellDamage: derived.spellDamage + staffSpell };
  if (stackBonus === 0) return d;
  return {
    ...d,
    physicalDamage: d.physicalDamage + Math.trunc(stackBonus),
    spellDamage: d.spellDamage + Math.trunc(stackBonus),
  };
}

/**
 * 扣血结算的**定点刻度**（2026-12-08）：三个比例全部按千分之一转成整数。
 *
 * 意志每点 0.01、装备减伤一位小数、状态乘区 1 / 1.3 乘 1000 后都落在整数上，
 * `Math.round` 把 ±1e-13 级的浮点尾差吸成同一个整数。之后只有整数乘法、
 * 整数取模与一次整除 —— 判定层不再有浮点比例乘算，也就没有
 * 「1 ulp 差被 `Math.trunc` 在整数边界放大成 1 点血差」的入口。
 *
 * 口径：意志减伤、装备减伤、状态减伤三者仍**乘算**（决策 c13 #49）；
 * 减伤比例夹到 [0,1] 避免负伤害；`gearReduction` 缺省 0 = 没穿护甲主词条。
 * 定点版是唯一口径，正常输入与旧版一致，极少数边界差 1 以定点版为准。
 */
const DAMAGE_FIXED = 1000;
const DAMAGE_DENOM = DAMAGE_FIXED ** 3;
/** 整数分子安全上界：amount ≤ 1e6、status ≤ 5000 时 ≤ 5e15 < 2^53。 */
const DAMAGE_AMOUNT_MAX = 1_000_000;
const DAMAGE_STATUS_MAX = 5000;

const clampInt = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/** 减伤比例 → 「保留比例」的千分之一整数，非有限值按不减伤处理。 */
function fixedKept(reduction: number): number {
  if (!Number.isFinite(reduction)) return DAMAGE_FIXED;
  return clampInt(
    Math.round((1 - Math.min(1, Math.max(0, reduction))) * DAMAGE_FIXED), 0, DAMAGE_FIXED,
  );
}

export function mitigatedDamage(
  amount: number, reduction: number, statusMultiplier: number, gearReduction = 0,
): number {
  const base = Number.isFinite(amount)
    ? clampInt(Math.trunc(amount), 0, DAMAGE_AMOUNT_MAX) : 0;
  const willKept = fixedKept(reduction);
  const gearKept = fixedKept(gearReduction);
  // 非有限状态乘区按 1x 处理，不让数据异常变成免伤或暴伤。
  const status = Number.isFinite(statusMultiplier)
    ? clampInt(Math.round(statusMultiplier * DAMAGE_FIXED), 0, DAMAGE_STATUS_MAX)
    : DAMAGE_FIXED;
  const numerator = base * willKept * gearKept * status;
  // 整数除法：先去余数再整除，商本身就是整数，没有浮点商也没有 Math.trunc。
  return (numerator - (numerator % DAMAGE_DENOM)) / DAMAGE_DENOM;
}
