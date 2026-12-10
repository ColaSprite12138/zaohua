/**
 * 防具 / 首饰主词条（2026-12-07）的独立验收。
 *
 * 一条链：equip_main.xlsx -> rollMainStat() -> Drop.main -> collectDrop()
 * -> ItemInstance.main -> 遗物 / 存档 -> 战斗派生。全程实例值，不重掷。
 */
import { describe, expect, it } from 'vitest';
import { equip_main } from '../../resource/generated/equip_main.ts';
import { item } from '../../resource/generated/item.ts';
import { attribute } from '../../resource/generated/attribute.ts';
import { makeRng, rollMainStat, rollWeaponStat } from '../loot.ts';
import { applyRunCommand, collectDrop, makeRunInventory } from '../run-inventory.ts';
import {
  attributePointsFrom, deriveFrom, gearMoveSpeedOf, gearReductionOf, mitigatedDamage,
} from '../attributes.ts';
import { leftoverDeathDrops, spawnDeathDrop } from '../death-drop.ts';
import { createState } from '../state.ts';
import type { RunLoadout } from '../../meta/inventory.ts';

const KIND: Record<string, string> = {
  ring: 'random_attr', necklace: 'random_attr', boots: 'move_speed',
  gloves: 'reduction', helmet: 'reduction', chest: 'reduction', pants: 'reduction',
};
const ROW_BY_ID = new Map(equip_main.map((r) => [String(r.id), r]));
const ATTR_IDS = new Set(attribute.map((r) => String(r.id)));

const emptyLoadout = (): RunLoadout => ({
  bag: [], equipped: Array.from({ length: 10 }, () => null), activeWeaponSlot: 0,
});
const gearOf = (run: RunLoadout) => ({ equipped: run.equipped, activeWeaponSlot: 0 });

describe('equip_main.xlsx 是七部位主词条的唯一区间来源', () => {
  it('恰好覆盖 item.xlsx 里全部非武器装备，且按部位分 kind', () => {
    const equipIds = item.filter((r) => r.equip && r.equip !== 'weapon')
      .map((r) => String(r.id));
    expect(equip_main.length).toBe(equipIds.length);
    for (const id of equipIds) {
      const row = ROW_BY_ID.get(id);
      expect(row, id).toBeDefined();
      const def = item.find((r) => String(r.id) === id)!;
      expect(row!.kind).toBe(KIND[String(def.equip)]);
      expect(row!.value_max).toBeGreaterThanOrEqual(row!.value_min);
    }
  });

  it('品质决定区间，白装是固定值，高档不弱于低档', () => {
    const order = ['白', '绿', '蓝', '紫', '橙'];
    for (const kind of ['reduction', 'move_speed', 'random_attr']) {
      const byQuality = order.map((q) => {
        const rows = equip_main.filter((r) => r.kind === kind
          && item.find((x) => String(x.id) === String(r.id))!.quality === q);
        expect(rows.length).toBeGreaterThan(0);
        return { min: Math.min(...rows.map((r) => r.value_min)), max: Math.max(...rows.map((r) => r.value_max)) };
      });
      expect(byQuality[0]!.min).toBe(byQuality[0]!.max); // 白装固定
      for (let i = 1; i < byQuality.length; i += 1) {
        expect(byQuality[i]!.min).toBeGreaterThanOrEqual(byQuality[i - 1]!.min);
        expect(byQuality[i]!.max).toBeGreaterThan(byQuality[i - 1]!.max);
      }
    }
  });
});

describe('rollMainStat 一次掷定，武器分流不变', () => {
  it('武器仍走 attack / spell，且与旧的 rollWeaponStat 完全一致', () => {
    const a = rollMainStat('60006', makeRng(123))!;
    expect(a.target).toBe('spell');
    expect(a.value).toBe(rollWeaponStat('60006', makeRng(123))!.value);
    const b = rollMainStat('10006', makeRng(4242))!;
    expect(b.target).toBe('attack');
    expect(b.value).toBe(rollWeaponStat('10006', makeRng(4242))!.value);
    expect(rollMainStat('30002', makeRng(1))).toBeNull();
  });

  it('护甲 / 靴子落 kind 与区间，戒指 / 项链随机属性与点数', () => {
    const rng = makeRng(77);
    const seenAttrs = new Set<string>();
    for (let i = 0; i < 400; i += 1) {
      const id = equip_main[i % equip_main.length]!.id as string;
      const row = ROW_BY_ID.get(id)!;
      const got = rollMainStat(id, rng)!;
      expect(got.target).toBe('main');
      expect(got.main!.value).toBeGreaterThanOrEqual(row.value_min);
      expect(got.main!.value).toBeLessThanOrEqual(row.value_max);
      // 2026-12-08：仅减伤带一位小数，其余主词条仍是整数。
      if (row.kind === 'reduction') {
        expect(Math.abs(got.main!.value * 10 - Math.round(got.main!.value * 10))).toBeLessThan(1e-9);
        expect(Number.isInteger(got.main!.value * 10)).toBe(true);
      } else {
        expect(Number.isInteger(got.main!.value)).toBe(true);
      }
      if (row.kind === 'random_attr') {
        expect(got.main!.kind).toBe('random_attr');
        expect(ATTR_IDS.has(got.main!.stat!)).toBe(true);
        seenAttrs.add(got.main!.stat!);
      } else {
        expect(got.main!.kind).toBe(row.kind);
        expect(got.main!.stat).toBeUndefined();
      }
    }
    expect(seenAttrs.size).toBe(5); // 五种属性都出得到，等概率池来自 attribute.xlsx
  });

  it('仅减伤带一位小数：橙胸甲能掷出非整数值，移速与属性点数恒为整数', () => {
    const rng = makeRng(20261208);
    const values = new Set<number>();
    for (let i = 0; i < 200; i += 1) values.add(rollMainStat('55005', rng)!.main!.value);
    expect([...values].some((v) => !Number.isInteger(v))).toBe(true);
    for (const v of values) expect(Number.isInteger(v * 10)).toBe(true);
    for (const id of ['57005', '51005', '10006']) {
      const got = rollMainStat(id, rng)!;
      expect(Number.isInteger(got.value)).toBe(true);
    }
  });

  it('白装固定值不消耗数值 draw；随机属性只多消耗一次 draw', () => {
    let draws = 0;
    const counting = () => { draws += 1; return 0.5; };
    expect(rollMainStat('54001', counting)!.main!.value).toBe(3.5); // 白盔伤害减免
    expect(draws).toBe(0);
    draws = 0;
    rollMainStat('51001', counting); // 白戒：随机属性种类
    expect(draws).toBe(1);
  });

  it('同 seed 可复现', () => {
    for (const id of ['51005', '57005', '55005', '10006']) {
      expect(rollMainStat(id, makeRng(909))).toEqual(rollMainStat(id, makeRng(909)));
    }
  });
});

describe('主词条跟着实例跨拾取 / 换装 / 遗物', () => {
  it('collectDrop 落到背包，runCommand 穿戴不丢', () => {
    const run = makeRunInventory(emptyLoadout());
    const main = { kind: 'reduction' as const, value: 4 };
    expect(collectDrop(run, 'chest-1', '55005', undefined, undefined, undefined, undefined, main).where).toBe('bag');
    expect(run.bag[0]!.main).toEqual(main);
    expect(applyRunCommand(run, { action: 'equip', uid: 'chest-1', slot: 7 })).toBe(true);
    expect(run.equipped[7]!.main).toEqual(main);
    expect(applyRunCommand(run, { action: 'unequip', slot: 7, container: 'bag', col: 0, row: 0 })).toBe(true);
    expect(run.bag[0]!.main).toEqual(main);
  });

  it('遗物摆回地图再收进死亡槽，主词条不重掷', () => {
    const s = createState();
    const main = { kind: 'random_attr' as const, stat: 'will', value: 7 };
    expect(spawnDeathDrop(s, { x: s.player.x, y: s.player.y, items: [{ defId: '51005', main }] })).toBe(1);
    expect(s.drops[0]!.main).toEqual(main);
    expect(leftoverDeathDrops(s)[0]!.main).toEqual(main);
  });
});

describe('战斗派生：装备减伤独立乘区 / 靴子 px/s / 属性点数', () => {
  const withItems = (items: Record<number, Record<string, unknown>>) => {
    const run = emptyLoadout();
    for (const [slot, extra] of Object.entries(items)) run.equipped[Number(slot)] = { uid: `u${slot}`, defId: 'x', ...extra } as never;
    return gearOf(run);
  };

  it('四件护甲合计成 0~1 的独立乘区，背包与副手不算', () => {
    const gear = withItems({
      5: { main: { kind: 'reduction', value: 3 } },
      6: { main: { kind: 'reduction', value: 4 } },
      7: { main: { kind: 'reduction', value: 5 } },
      8: { main: { kind: 'reduction', value: 6 } },
      1: { main: { kind: 'reduction', value: 99 } }, // 副武器槽不算
    });
    expect(gearReductionOf(gear)).toBeCloseTo(0.18);
    expect(gearReductionOf(null)).toBe(0);
    expect(gearReductionOf(withItems({ 7: { main: { kind: 'reduction', value: 500 } } }))).toBe(1);
    // 意志减伤只由点数派生，装备减伤不并进同一个乘区。
    expect(deriveFrom(gear, []).damageReduction).toBe(0);
    // 意志 20% 与装备 18% 乘算 = 34.4%，不是相加的 38%。
    expect(mitigatedDamage(1000, 0.2, 1, gearReductionOf(gear))).toBe(656);
    expect(mitigatedDamage(1000, 0.2, 1)).toBe(800); // 老调用方不变
  });

  it('靴子给绝对 px/s，戒指项链给属性点数', () => {
    const gear = withItems({
      9: { main: { kind: 'move_speed', value: 18 } },
      2: { main: { kind: 'random_attr', stat: 'will', value: 7 } },
      4: { main: { kind: 'random_attr', stat: 'strength', value: 3 } },
    });
    expect(gearMoveSpeedOf(gear)).toBe(18);
    const points = attributePointsFrom(gear, []);
    expect(points.will).toBe(7);
    expect(points.strength).toBe(3);
    expect(deriveFrom(gear, []).damageReduction).toBeCloseTo(0.07);
  });
});
