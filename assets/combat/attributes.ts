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

/**
 * 当前**激活武器槽**那把法杖的主词条（法术强度），汇进角色面板的 `spellDamage`。
 * 主词条是实例值（`ItemInstance.spell`，掉落时从区间掷一次）；商店 / 老存档没有
 * 这个字段时回退 `weapon.xlsx::spell_min/max` 的中值，与 `weaponDamage()` 同一口径。
 * 剑 / 弓 / 空槽一律 0 —— `damage_min/max`（攻击力）不在这里加，它由 `weaponDamage()`
 * 在普攻出口单独算。
 */
export function staffSpellOf(gear: AffixGear | null | undefined): number {
  const item = gear?.equipped[gear.activeWeaponSlot];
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
  gear?.equipped.forEach((item, i) => {
    if (!item || item.main === undefined) return;
    const isWeaponSlot = i === 0 || i === 1;
    if (isWeaponSlot && i !== gear.activeWeaponSlot) return;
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
  if (gear) {
    for (const key of Object.keys(KEY_TO_ATTR)) {
      const id = KEY_TO_ATTR[key];
      if (id !== undefined) out[id] += gearAffixTotal(gear, key as AffixStat);
    }
    // 戒指 / 项链的主词条同样是属性点数：随机到五属性之一，与词条点数直接相加。
    for (const main of gearMainStatsOf(gear)) {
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
 * 意志减伤、装备主词条减伤、状态减伤三者**乘算**，不是相加：
 * 加法会把独立乘区堆到 100% 免伤，乘算永远留有余量（决策 c13 #49）。
 * 两个减伤比例各自先夹到 [0,1]，避免点数过量时出现负伤害（回血）。
 * `gearReduction` 缺省 0 = 没穿戴护甲主词条（老存档 / 空槽），既有调用方不变。
 */
export function mitigatedDamage(
  amount: number, reduction: number, statusMultiplier: number, gearReduction = 0,
): number {
  const kept = (1 - Math.min(1, Math.max(0, reduction)))
    * (1 - Math.min(1, Math.max(0, gearReduction)));
  // 实际扣血只保留整数位，不四舍五入。
  return Math.trunc(amount * kept * statusMultiplier);
}
