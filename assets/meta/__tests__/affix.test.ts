/**
 * 词条系统单测（2026-12-08 口径：词条数值没有档位，只有随机范围）。
 *
 * 守护的四件事：**条数/范围按品质 × 部位**、**同 stat 不重复**、
 * **词条种类只有 5 个 attr_***、**词条跟着物品走**。
 * `affix.xlsx` 只放种类，`affix_slot.xlsx` 每行给 `count + value_min/value_max`。
 */

import { describe, expect, it } from 'vitest';
import { affix as ROWS } from '../../resource/generated/affix.ts';
import { affix_slot as SLOTS } from '../../resource/generated/affix_slot.ts';
import {
  affixCountFor, affixPoolFor, affixSlotFor, affixText, affixTotal, gearAffixTotal,
  qualityTier, rollAffixes, sanitizeAffixes, scopeForEquip,
  type AffixGear, type AffixInstance,
} from '../affix.ts';
import {
  addToBag, bringBack, createInventoryState, equipItem, takeIntoRun, unequipItem,
  type InventoryState,
} from '../inventory.ts';

function fixedRng(values: readonly number[]): () => number {
  let i = 0;
  return () => values[i++ % values.length]!;
}

const GEAR_WEAPON: AffixGear = { equipped: [], activeWeaponSlot: 0 };

function gearWith(items: readonly ({ affixes?: readonly AffixInstance[] } | null)[], active: 0 | 1 = 0): AffixGear {
  const equipped = Array.from({ length: 10 }, (_, i) => items[i] ?? null);
  return { equipped, activeWeaponSlot: active };
}

describe('品质与部位', () => {
  it('品质阶梯按 白<绿<蓝<紫<橙<暗金，未知品质按最低', () => {
    expect(qualityTier('白')).toBe(1);
    expect(qualityTier('暗金')).toBe(6);
    expect(qualityTier('绿')).toBeLessThan(qualityTier('紫'));
    expect(qualityTier(undefined)).toBe(1);
    expect(qualityTier('传说')).toBe(1);
  });

  it('装备栏映射到词条范围（武器 / 护甲 / 首饰）', () => {
    expect(scopeForEquip('weapon')).toBe('weapon');
    expect(scopeForEquip('helmet')).toBe('armor');
    expect(scopeForEquip('boots')).toBe('armor');
    expect(scopeForEquip('ring')).toBe('jewelry');
    expect(scopeForEquip('necklace')).toBe('jewelry');
    expect(scopeForEquip(null)).toBe('any');
  });

  it('词条条数来自 affix_slot.xlsx：白 0、绿 1、暗金 4、未知 0', () => {
    expect(affixCountFor(SLOTS, '白', 'weapon')).toBe(0);
    expect(affixCountFor(SLOTS, '绿', 'weapon')).toBe(1);
    expect(affixCountFor(SLOTS, '暗金', 'weapon')).toBe(4);
    expect(affixCountFor(SLOTS, undefined, 'weapon')).toBe(0);
    expect(affixCountFor(SLOTS, '橙', null)).toBe(0); // 无部位 = any，查不到行
  });

  it('品质 × 部位各配一个随机范围：项链与武器不共用', () => {
    const w = affixSlotFor(SLOTS, '橙', 'weapon')!;
    const j = affixSlotFor(SLOTS, '橙', 'jewelry')!;
    const a = affixSlotFor(SLOTS, '橙', 'armor')!;
    expect([w.value_min, w.value_max]).toEqual([9, 12]);
    expect([j.value_min, j.value_max]).toEqual([7, 9]);
    expect([a.value_min, a.value_max]).toEqual([5, 6]);
    expect(affixSlotFor(SLOTS, '暗金', 'weapon')!.value_max).toBe(18);
    expect(affixSlotFor(SLOTS, '暗金', 'jewelry')).toBeUndefined(); // 暗金只有武器
  });
});

describe('rollAffixes', () => {
  it('白装永远 0 条（白装是入场兜底，不给强度）', () => {
    expect(rollAffixes(ROWS, SLOTS, '白', 'weapon', fixedRng([0.5]))).toEqual([]);
  });

  it('池子里只有 5 个 attr_* 词条种类，没有档位 / 像素 / 百分比', () => {
    expect(ROWS.length).toBe(5);
    expect(ROWS.every((r) => r.stat.startsWith('attr_'))).toBe(true);
    expect(affixPoolFor(ROWS, 'weapon').length).toBe(5);
    for (const seed of [0.1, 0.35, 0.6, 0.85]) {
      const rolled = rollAffixes(ROWS, SLOTS, '紫', 'weapon', fixedRng([seed, seed, seed]));
      expect(rolled.every((a) => a.stat.startsWith('attr_'))).toBe(true);
    }
  });

  it('护甲按本部位范围掷值，不借武器区间', () => {
    const slot = affixSlotFor(SLOTS, '橙', 'armor')!;
    for (const seed of [0.2, 0.5, 0.9]) {
      const rolled = rollAffixes(ROWS, SLOTS, '橙', 'chest', fixedRng([seed]));
      expect(rolled.length).toBeGreaterThan(0);
      for (const a of rolled) {
        expect(a.value).toBeGreaterThanOrEqual(slot.value_min);
        expect(a.value).toBeLessThanOrEqual(slot.value_max);
      }
    }
  });

  it('同一条 stat 在一件装备上最多一次', () => {
    for (let seed = 0; seed < 40; seed += 1) {
      const rolled = rollAffixes(ROWS, SLOTS, '暗金', 'chest', fixedRng([seed / 40 + 0.001]));
      const stats = rolled.map((a) => a.stat);
      expect(new Set(stats).size).toBe(stats.length);
    }
  });

  it('条数不超过 affix_slot 给的数（池子不够时少出，不补位）', () => {
    for (let seed = 0; seed < 20; seed += 1) {
      const rolled = rollAffixes(ROWS, SLOTS, '暗金', 'chest', fixedRng([seed / 20]));
      expect(rolled.length).toBeLessThanOrEqual(4);
    }
    const green = rollAffixes(ROWS, SLOTS, '绿', 'ring', fixedRng([0.3]));
    expect(green.length).toBe(1);
  });

  it('数值落在「品质 × 部位」那行的范围内，且全部取整', () => {
    const slot = affixSlotFor(SLOTS, '暗金', 'weapon')!;
    const rolled = rollAffixes(ROWS, SLOTS, '暗金', 'weapon', fixedRng([0.13, 0.97, 0.4, 0.6]));
    expect(rolled.length).toBeGreaterThan(0);
    for (const a of rolled) {
      expect(ROWS.find((r) => r.id === a.id)).toBeDefined();
      expect(a.value).toBeGreaterThanOrEqual(slot.value_min);
      expect(a.value).toBeLessThanOrEqual(slot.value_max);
      expect(Number.isInteger(a.value)).toBe(true);
    }
  });

  it('同一条 rng 序列给出同一份词条（掉落可复现）', () => {
    const a = rollAffixes(ROWS, SLOTS, '橙', 'weapon', fixedRng([0.31, 0.72, 0.18]));
    const b = rollAffixes(ROWS, SLOTS, '橙', 'weapon', fixedRng([0.31, 0.72, 0.18]));
    expect(a).toEqual(b);
  });

  it('词条池与品质无关（数值范围在 slot 行，词条本身没有档位）', () => {
    expect(affixPoolFor(ROWS, 'weapon')).toEqual(affixPoolFor(ROWS, 'armor'));
    expect(qualityTier('橙')).toBeGreaterThan(qualityTier('绿'));
    expect(affixSlotFor(SLOTS, '橙', 'weapon')!.value_min)
      .toBeGreaterThan(affixSlotFor(SLOTS, '绿', 'weapon')!.value_max);
  });
});

describe('穿戴合计（设计 7.2：双武器槽只算激活那把）', () => {
  const str2: AffixInstance[] = [{ id: 'attr_strength', stat: 'attr_strength', value: 2 }];
  const str5: AffixInstance[] = [{ id: 'attr_strength', stat: 'attr_strength', value: 5 }];
  const sta4: AffixInstance[] = [{ id: 'attr_stamina', stat: 'attr_stamina', value: 4 }];

  it('激活槽生效，副手不生效', () => {
    const gear = gearWith([{ affixes: str2 }, { affixes: str5 }], 0);
    expect(affixTotal(str2, 'attr_strength')).toBe(2);
    expect(gearAffixTotal(gear, 'attr_strength')).toBe(2);
    expect(gearAffixTotal({ ...gear, activeWeaponSlot: 1 }, 'attr_strength')).toBe(5);
  });

  it('非武器槽全都算（胸甲 + 武器累加）', () => {
    const gear = gearWith([{ affixes: str2 }, null, null, null, null, null, null, null, null, { affixes: sta4 }]);
    expect(gearAffixTotal(gear, 'attr_strength')).toBe(2);
    expect(gearAffixTotal(gear, 'attr_stamina')).toBe(4);
  });

  it('空手 / 空槽不产生任何加成', () => {
    expect(gearAffixTotal(GEAR_WEAPON, 'attr_strength')).toBe(0);
    expect(gearAffixTotal(gearWith([null, null]), 'attr_strength')).toBe(0);
  });
});

describe('存档清洗与文案', () => {
  it('sanitizeAffixes 丢掉未知 id / 非数值，并裁掉同 stat 的重复项', () => {
    const cleaned = sanitizeAffixes(ROWS, [
      { id: 'attr_strength', stat: 'attr_strength', value: 2 },
      { id: 'attr_strength', stat: 'attr_strength', value: 4 },
      { id: 'not_a_real_affix', stat: 'attr_strength', value: 9 },
      { id: 'attr_stamina', stat: 'attr_stamina', value: Number.NaN },
      { id: 'attr_faith', stat: 'attr_faith', value: 3 },
    ]);
    expect(cleaned.map((a) => a.id)).toEqual(['attr_strength', 'attr_faith']);
  });

  it('sanitizeAffixes 对非数组给空数组（旧存档）', () => {
    expect(sanitizeAffixes(ROWS, undefined)).toEqual([]);
    expect(sanitizeAffixes(ROWS, { id: 'keen' })).toEqual([]);
  });

  it('文案（2026-12-08）：不带词条名前缀，直接 +X 属性，整数加值', () => {
    expect(affixText({ id: 'attr_strength', stat: 'attr_strength', value: 4 }, ROWS))
      .toBe('+4 力量');
    expect(affixText({ id: 'attr_will', stat: 'attr_will', value: 5.4 }, ROWS))
      .toBe('+5 意志');
  });
});

describe('词条跟着物品走（跨堆 / 拖放 / 拾取）', () => {
  const affixes: AffixInstance[] = [{ id: 'attr_strength', stat: 'attr_strength', value: 2 }];

  function lobbyWithAffixedSword(): InventoryState {
    const lobby = createInventoryState(0);
    expect(addToBag(lobby, 'u1', 'longsword', undefined, affixes)).not.toBeNull();
    return lobby;
  }

  it('出征 / 带回都不丢词条，且是深拷贝', () => {
    const lobby = lobbyWithAffixedSword();
    const loadout = takeIntoRun(lobby);
    expect(loadout.bag[0]!.affixes).toEqual(affixes);
    expect(loadout.bag[0]!.affixes).not.toBe(affixes);
    expect(loadout.bag[0]!.affixes![0]).not.toBe(affixes[0]);

    bringBack(lobby, loadout);
    expect(lobby.bag[0]!.affixes).toEqual(affixes);
  });

  it('穿戴 / 脱下不丢词条', () => {
    const lobby = lobbyWithAffixedSword();
    expect(equipItem(lobby, 'u1', 0)).toBe(true);
    expect(lobby.equipped[0]!.affixes).toEqual(affixes);
    expect(lobby.equipped[0]!.affixes).not.toBe(affixes);
    expect(unequipItem(lobby, 0, 'bag', 0, 0)).toBe(true);
    expect(lobby.bag[0]!.affixes).toEqual(affixes);
  });
});
