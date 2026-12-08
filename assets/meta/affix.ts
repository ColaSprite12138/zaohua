/**
 * META — 装备词条（设计 7.1 / 7.2 第一批）。
 *
 * PURE LOGIC, zero imports. Same rule as `inventory.ts` / `talent/index.ts`:
 * `scripts/build-meta-ui.mjs` transpiles this file verbatim into
 * `meta-ui/affix.js`, so it must not reach for the engine or the generated
 * tables. The rows are INJECTED (`MetaShell.affix / affixSlot`, or
 * `resource/generated/affix.ts` on the Worker side).
 *
 * 三条硬约束（写在这里就是别处不要再判一次）：
 *
 * 1. **词条只属于「物品实例」，不属于 defId**。同一把 `10003` 可以是锋锐 +6%，
 *    也可以是坚韧 +8% —— 所以词条跟着 `ItemInstance.affixes` 走，不写进
 *    `weapon.xlsx`，也不能在别处按 id 反查。
 * 2. **同一条 stat 在一件装备上最多出现一次**。设计 7.2 用「锁部位」防止不同装备
 *    叠同一个效果；同一件上再叠一次 = 绕过这条约束。
 * 3. **白装没有词条**（`affix_slot.xlsx` 白 = 0）。白装是「入场无装备时的兜底」
 *    （决策 5：不可带出 / 不可拾取），给词条等于白送强度。
 *
 * 2026-12-08 口径：**词条数值没有档位，只有随机范围**。
 * `affix.xlsx` 只放词条种类（5 个 `attr_*`，无 quality_min / 区间列），
 * 条数与随机范围放在 `affix_slot.xlsx`，按 **品质 × 部位(scope)** 各配一行；
 * 掉落时抽 stat、再按这件的 slot 行掷值，不再有「·绿/·蓝/·紫」档位行。
 * 长臂 / `range_px` 词条已删（从来没有这个设计）；星图的 `range_px` 是另一套，不受影响。
 */

/**
 * 一件装备能出的词条种类。五个 `attr_*` 直接给基础属性点数，无百分比、无像素词条。
 */
export type AffixStat =
  | 'attr_strength' | 'attr_intellect' | 'attr_faith'
  | 'attr_stamina' | 'attr_will';

/** 词条的作用范围。`any` = 任何部位都能出。 */
export type AffixScope = 'weapon' | 'armor' | 'jewelry' | 'any';

/** 装备栏类型（与 `inventory.ts::EquipKind` 同形；这里不复用是为了零 import）。 */
export type AffixEquipKind =
  | 'weapon' | 'ring' | 'necklace' | 'gloves' | 'helmet' | 'chest' | 'pants' | 'boots';

/** `affix.xlsx` 一行：只有词条种类，没有品质档位、没有数值区间。 */
export interface AffixRow {
  readonly id: string;
  readonly name: string;
  readonly stat: AffixStat;
  readonly scope: AffixScope;
  readonly weight: number;
}

/** `affix_slot.xlsx` 一行：品质 × 部位 → 词条条数 + 这一件的随机范围。 */
export interface AffixSlotRow {
  readonly id: string;
  readonly quality: string;
  readonly scope: AffixScope;
  readonly count: number;
  readonly value_min: number;
  readonly value_max: number;
}

/** 落在物品实例上的一条词条。**value 是绝对量**：属性点数存 3，像素存 18。 */
export interface AffixInstance {
  readonly id: string;
  readonly stat: AffixStat;
  readonly value: number;
}

/**
 * 品质阶梯。顺序即强弱，**不是数值**：
 * 设计 7.1 的「品质越高词条越好」由 `affix_slot.xlsx` 每品质每部位的随机范围表达。
 */
const QUALITY_ORDER: readonly string[] = ['白', '绿', '蓝', '紫', '橙', '暗金'];

/** 白 = 1 … 暗金 = 6；未知品质按 1（最保守，出不了任何有门槛的词条）。 */
export function qualityTier(quality: string | undefined): number {
  const i = QUALITY_ORDER.indexOf(quality ?? '');
  return i < 0 ? 1 : i + 1;
}

/** 装备栏 → 词条范围。武器槽和护甲、首饰各自一套池子（设计 7.2 的「锁部位」）。 */
export function scopeForEquip(equip: AffixEquipKind | null | undefined): AffixScope {
  switch (equip) {
    case 'weapon': return 'weapon';
    case 'ring':
    case 'necklace': return 'jewelry';
    case 'gloves':
    case 'helmet':
    case 'chest':
    case 'pants':
    case 'boots': return 'armor';
    default: return 'any';
  }
}

/** 品质 × 部位的那一行 slot；没有对应行 → 0 条（宁可少给，不可乱给）。 */
export function affixSlotFor(
  slots: readonly AffixSlotRow[],
  quality: string | undefined,
  scope: AffixScope,
): AffixSlotRow | undefined {
  return slots.find((s) => s.quality === quality && s.scope === scope);
}

/** 这个品质 + 部位能出几条词条。 */
export function affixCountFor(
  slots: readonly AffixSlotRow[],
  quality: string | undefined,
  equip: AffixEquipKind | null | undefined,
): number {
  const row = affixSlotFor(slots, quality, scopeForEquip(equip));
  if (row === undefined) return 0;
  return Math.max(0, Math.floor(row.count));
}

/** 该部位可以出现的词条行（数值范围不在这里，词条没有品质档位）。 */
export function affixPoolFor(
  rows: readonly AffixRow[],
  scope: AffixScope,
): readonly AffixRow[] {
  return rows.filter((r) => {
    if (r.scope !== 'any' && r.scope !== scope) return false;
    return r.weight > 0;
  });
}

/** 一条词条的展示数值：属性点数是整数绝对值。 */
export function affixValueText(_stat: AffixStat, value: number): string {
  return `${Math.round(value)}`;
}

const STAT_LABEL: Record<AffixStat, string> = {
  attr_strength: '力量',
  attr_intellect: '智慧',
  attr_faith: '信仰',
  attr_stamina: '耐力',
  attr_will: '意志',
};

/**
 * 「+4 力量」（2026-12-08 用户口径）：**不带词条名前缀**，
 * 直接写 `+X 属性`。品质档已在 `affix_slot.xlsx` 的随机范围里，不需要在文案里重复。
 * `rows` 保留是为了兼容既有调用方，规则库不再按 id 反查名字。
 */
export function affixText(a: AffixInstance, _rows?: readonly AffixRow[]): string {
  return `+${affixValueText(a.stat, a.value)} ${STAT_LABEL[a.stat] ?? a.stat}`;
}

/** 加总只需要 stat + value；放宽 stat 为 string 是为了直接吃 `ItemInstance.affixes`。 */
export interface AffixLike {
  readonly stat: string;
  readonly value: number;
}

/** 把百分比 / 像素按 stat 加总。缺省 0；调用方决定「1 + total」还是「base + total」。 */
export function affixTotal(
  affixes: readonly AffixLike[] | undefined,
  stat: AffixStat,
): number {
  if (!affixes) return 0;
  let total = 0;
  for (const a of affixes) if (a.stat === stat) total += a.value;
  return total;
}

/** 一件能带词条的东西的最小形状（`ItemInstance` 满足它）。 */
export interface AffixCarrier {
  readonly affixes?: readonly AffixLike[];
  /** 生成时掷好的恒定伤害（2026-11-17）；`weaponDamage()` 优先读它。 */
  readonly damage?: number;
  /** 法杖的法术强度主词条（2026-12-06）；`attributes.ts::staffSpellOf()` 优先读它。 */
  readonly spell?: number;
  /** 防具 / 首饰的主词条实例值（2026-12-07）；与 `meta/inventory.ts::MainStatInstance` 同形。 */
  readonly main?: {
    readonly kind: 'reduction' | 'move_speed' | 'random_attr';
    readonly stat?: string;
    readonly value: number;
  };
  /** 穿戴实例的物品 id；没有实例主词条时用它回退 `weapon.xlsx` 的区间中值。 */
  readonly defId?: string;
  /** 当前耐久（2026-12-09）：破损装备的词条 / 主词条完全失效，属性派生层据此过滤。 */
  readonly durability?: number;
  /** 被工坊修磨过的实例上限；缺省 = 出厂上限。 */
  readonly durabilityMax?: number;
}

/** 穿戴中的十个槽 + 当前激活的武器槽。结构上不需要 import `InventoryState`。 */
export interface AffixGear {
  readonly equipped: readonly (AffixCarrier | null)[];
  readonly activeWeaponSlot: number;
}

/**
 * 穿戴中的词条合计（设计 7.2）：**双武器槽只有激活的那把生效**，
 * 其余 8 个槽全算。副手那件哪怕刻着"强化火球"也不生效 —— 否则两把武器
 * 就能绕过「同一技能的效果锁一个部位」这条约束。
 *
 * 只算 `equipped`，**背包 / 仓库里的东西不算**（穿在身上才有效果）。
 */
export function gearAffixTotal(gear: AffixGear, stat: AffixStat): number {
  let total = 0;
  gear.equipped.forEach((item, i) => {
    if (!item) return;
    const isWeaponSlot = i === 0 || i === 1;
    if (isWeaponSlot && i !== gear.activeWeaponSlot) return;
    total += affixTotal(item.affixes, stat);
  });
  return total;
}

/**
 * 掷一件装备的词条。
 *
 * - 条数与随机范围来自 `affix_slot.xlsx` 的「品质 × 部位」行（白装 0，暗金 4）。
 * - 同一条 stat 只出一次：抽中某个 stat 后，其余同 stat 的行从候选里剔除。
 * - 候选池只按 `weight` 加权（词条种类无品质档位）；池子空了提前结束（**不补位**）。
 * - 数值 = `slot.value_min + (slot.value_max - slot.value_min) * rng()`，取整；
 *   draw 次数与旧口径一致（每条 stat 一次抽、一次掷值），同 seed 序列不移位。
 * - 输出按 stat 固定顺序（`STAT_ORDER`）排列，避免随机顺序污染存档 diff。
 */
const STAT_ORDER: readonly AffixStat[] = [
  'attr_strength', 'attr_intellect', 'attr_faith',
  'attr_stamina', 'attr_will',
];

export function rollAffixes(
  rows: readonly AffixRow[],
  slots: readonly AffixSlotRow[],
  quality: string | undefined,
  equip: AffixEquipKind | null | undefined,
  rng: () => number,
): AffixInstance[] {
  const scope = scopeForEquip(equip);
  const slot = affixSlotFor(slots, quality, scope);
  const want = affixCountFor(slots, quality, equip);
  if (want <= 0 || slot === undefined || slot.value_max < slot.value_min) return [];
  const candidates = [...affixPoolFor(rows, scope)];
  const picked: AffixInstance[] = [];

  while (picked.length < want && candidates.length > 0) {
    const total = candidates.reduce((n, r) => n + r.weight, 0);
    if (total <= 0) break;
    let cursor = rng() * total;
    let chosen = candidates[candidates.length - 1]!;
    for (const row of candidates) {
      cursor -= row.weight;
      if (cursor < 0) { chosen = row; break; }
    }
    const value = slot.value_min
      + (slot.value_max - slot.value_min) * rng();
    picked.push({
      id: chosen.id,
      stat: chosen.stat,
      // 属性点数取整数绝对值，存档与断言都稳定。
      value: Math.round(value),
    });
    // 同 stat 的行全部剔除（约束 2）。
    for (let i = candidates.length - 1; i >= 0; i -= 1) {
      if (candidates[i]!.stat === chosen.stat) candidates.splice(i, 1);
    }
  }

  picked.sort((a, b) => STAT_ORDER.indexOf(a.stat) - STAT_ORDER.indexOf(b.stat));
  return picked;
}

/**
 * 读存档 / 收跨堆消息时的清洗：丢掉未知 id、未知 stat、非有限值，
 * 并把同 stat 的重复项裁到第一条。**不重掷**（那是拿不到随机源时的事，
 * 重铸才有资格改词条）。
 */
export function sanitizeAffixes(
  rows: readonly AffixRow[],
  value: unknown,
): AffixInstance[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: AffixInstance[] = [];
  for (const raw of value) {
    if (raw === null || typeof raw !== 'object') continue;
    const item = raw as Partial<AffixInstance>;
    const row = rows.find((r) => r.id === item.id);
    if (row === undefined) continue;
    if (typeof item.value !== 'number' || !Number.isFinite(item.value)) continue;
    if (seen.has(row.stat)) continue;
    seen.add(row.stat);
    out.push({ id: row.id, stat: row.stat, value: item.value });
  }
  out.sort((a, b) => STAT_ORDER.indexOf(a.stat) - STAT_ORDER.indexOf(b.stat));
  return out;
}
