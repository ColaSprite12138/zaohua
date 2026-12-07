import { describe, expect, it } from 'vitest';
import { attribute } from '../../resource/generated/attribute.ts';
import { combat_rule } from '../../resource/generated/combat_rule.ts';
import { consumable } from '../../resource/generated/consumable.ts';
import { baseAttributePoints, deriveAttributes, mitigatedDamage } from '../attributes.ts';
import { POTION_HP_HEAL, POTION_HP_SECONDS } from '../consumables.ts';
import { PLAYER_HP_MAX, PLAYER_MANA_MAX } from '../state.ts';

/** 只改表改出来的期望值：代码里不许再抄一份数字。 */
const hpRow = consumable.find((r) => String(r.id) === '30002')!;

describe('base values come from the authored tables', () => {
  it('life / mana caps are 500 / 200 and read from combat_rule.xlsx', () => {
    expect(combat_rule[0].player_hp_max).toBe(500);
    expect(combat_rule[0].player_mana_max).toBe(200);
    expect(PLAYER_HP_MAX).toBe(combat_rule[0].player_hp_max);
    expect(PLAYER_MANA_MAX).toBe(combat_rule[0].player_mana_max);
  });

  it('the red potion restores 150 over 10 seconds, read from consumable.xlsx', () => {
    expect(hpRow.hp_restore).toBe(150);
    expect(hpRow.hp_seconds).toBe(10);
    expect(POTION_HP_HEAL).toBe(hpRow.hp_restore);
    expect(POTION_HP_SECONDS).toBe(hpRow.hp_seconds);
  });
});

describe('the five base attributes', () => {
  it('has exactly five unique attributes, each with an absolute per-point effect', () => {
    expect(attribute).toHaveLength(5);
    expect(new Set(attribute.map((r) => r.id)).size).toBe(5);
    for (const row of attribute) {
      const sum = row.hp_per_point + row.mana_per_point + row.physical_per_point
        + row.spell_per_point + row.healing_per_point + row.reduction_per_point;
      expect(sum).toBeGreaterThan(0);
      expect(row.points).toBe(0);
    }
  });

  it('base points are all zero and produce no bonus', () => {
    const points = baseAttributePoints();
    expect(Object.values(points)).toEqual([0, 0, 0, 0, 0]);
    expect(deriveAttributes(points)).toEqual({
      hpBonus: 0, manaBonus: 0, physicalDamage: 0,
      spellDamage: 0, healing: 0, damageReduction: 0,
    });
  });

  it('every point adds the table value, never a percentage', () => {
    const points = baseAttributePoints();
    for (const id of Object.keys(points) as (keyof typeof points)[]) points[id] = 3;
    const rows = new Map(attribute.map((r) => [r.id as string, r]));
    const got = deriveAttributes(points);
    expect(got.hpBonus).toBe(3 * rows.get('stamina')!.hp_per_point);
    expect(got.manaBonus).toBe(3 * rows.get('intellect')!.mana_per_point);
    expect(got.physicalDamage).toBe(3 * rows.get('strength')!.physical_per_point);
    expect(got.spellDamage).toBe(3 * rows.get('intellect')!.spell_per_point);
    expect(got.healing).toBe(3 * rows.get('faith')!.healing_per_point);
    expect(got.damageReduction).toBe(3 * rows.get('will')!.reduction_per_point);
  });
});

describe('will reduction multiplies with status reduction', () => {
  it('two independent multipliers never reach full immunity', () => {
    expect(mitigatedDamage(100, 0.5, 0.5)).toBe(25);
    expect(mitigatedDamage(100, 0.3, 0.8)).toBeCloseTo(56);
    // 2026-12-08 定点口径：0.1×0.9 在旧浮点版是 8.999999999999998 → trunc 得 8，
    // 那是浮点尾差造成的「少扣 1 点」。定点版 (100×100×1000×900)/1e9 = 9，
    // 结果仍是去尾整数，但不再被尾差污染。
    expect(mitigatedDamage(100, 0.9, 0.9)).toBe(9);
  });

  it('an over-stacked reduction is clamped so damage never goes negative', () => {
    expect(mitigatedDamage(100, 5, 1)).toBe(0);
  });
});

/** 定点化的判别性探针：ulp 级扰动不再被截断放大成 1 点血差。 */
describe('扣血结算是纯定点整数运算（2026-12-08）', () => {
  it('已知坏样本：边界处注入 1 ulp，扣血量仍不变', () => {
    // 旧浮点版：mitigated(200, 0.5, 1) = 100，加 EPSILON 后 = 99。
    expect(mitigatedDamage(200, 0.5, 1)).toBe(100);
    expect(mitigatedDamage(200, 0.5 + Number.EPSILON, 1)).toBe(100);
    expect(mitigatedDamage(200, 0.5 - Number.EPSILON, 1)).toBe(100);
  });

  it('真实来源的比例（意志点数 / 一位小数减伤 / 状态乘区）对 ulp 扰动免疫', () => {
    const deltas = [Number.EPSILON, -Number.EPSILON];
    for (let p = 0; p <= 100; p += 1) {
      const will = p * 0.01;
      for (const d of deltas) {
        expect(mitigatedDamage(200, will + d, 1.3)).toBe(mitigatedDamage(200, will, 1.3));
      }
    }
    for (let tenth = 0; tenth <= 1000; tenth += 1) {
      const gear = tenth / 1000;
      for (const d of deltas) {
        expect(mitigatedDamage(200, 0.2, 1.3, gear + d))
          .toBe(mitigatedDamage(200, 0.2, 1.3, gear));
      }
    }
    expect(mitigatedDamage(1000, 0.2, 1, 0.18)).toBe(656);
  });

  it('异常输入不产生 NaN / 负扣血，整数分子始终在安全范围', () => {
    expect(Number.isFinite(mitigatedDamage(100, NaN, NaN, NaN))).toBe(true);
    // 非有限减伤按「不减伤」处理 → 全额扣血，不出现 NaN / 免伤。
    expect(mitigatedDamage(100, Infinity, 1)).toBe(100);
    expect(mitigatedDamage(-50, 0.2, 1)).toBe(0);
    // 上界：1e6 × 1000 × 1000 × 5000 = 5e15 < 2^53，整数乘法精确。
    expect(1e6 * 1000 * 1000 * 5000).toBeLessThan(Number.MAX_SAFE_INTEGER);
    expect(Number.isInteger(mitigatedDamage(1e6, 0.03, 1.3, 0.191))).toBe(true);
  });
});
