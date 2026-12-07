/**
 * 局内掉落与局外 GM 一键发装备的**同源**守卫（2026-12-08）。
 *
 * 唯一的规则库是零 import 的 `meta/main-stat.ts`（转译成 meta-ui/main-stat.js）。
 * 这里证明 `combat/loot.ts::rollMainStat` 只是「注入表行 + s.rng」的薄包装，
 * 与规则库的结果、draw 次数逐项一致；PRNG 也是同一个函数。
 */
import { describe, expect, it } from 'vitest';
import { affixEquipKindOf, makeRng, rollMainStatFrom } from '../main-stat.ts';
import { makeRng as lootMakeRng, rollMainStat, rollWeaponStat } from '../../combat/loot.ts';
import { equip_main } from '../../resource/generated/equip_main.ts';
import { attribute } from '../../resource/generated/attribute.ts';
import { weapon } from '../../resource/generated/weapon.ts';
import { affixPoolFor, scopeForEquip } from '../affix.ts';
import { affix } from '../../resource/generated/affix.ts';

const ROW_BY_ID = new Map(equip_main.map((r) => [String(r.id), r]));
const ATTR_IDS = attribute.map((r) => String(r.id));
const WEAPON_ISH = weapon.map((r) => ({
  damage_min: r.damage_min, damage_max: r.damage_max,
  spell_min: r.spell_min, spell_max: r.spell_max,
  weapon_subtype: r.weapon_subtype,
}));

describe('两端共用同一份 PRNG 与同一份掷值规则', () => {
  it('combat/loot.ts 直接 re-export 规则库的 makeRng，没有第二份实现', () => {
    expect(lootMakeRng).toBe(makeRng);
    expect(makeRng(4242)()).toBe(makeRng(4242)());
  });

  it('武器分流：rollWeaponStat 与规则库同源、draw 次数相同', () => {
    const a = makeRng(999);
    const b = makeRng(999);
    expect(rollWeaponStat('60006', a)).toEqual(
      (() => {
        const got = rollMainStatFrom(WEAPON_ISH.find((_, i) => weapon[i]!.id === '60006'), undefined, [], b)!;
        return { stat: got.target, value: got.value };
      })(),
    );
    expect(a()).toBe(b());
  });

  it('80 件防具/首饰 + 19 件武器：薄包装与规则库逐项一致且 draw 次数不变', () => {
    const ids = [...equip_main.map((r) => String(r.id)), ...weapon.map((r) => String(r.id))];
    for (const id of ids) {
      const w = weapon.find((r) => String(r.id) === id);
      const injected = rollMainStat(id, makeRng(77));
      const direct = rollMainStatFrom(
        w === undefined ? undefined : {
          damage_min: w.damage_min, damage_max: w.damage_max,
          spell_min: w.spell_min, spell_max: w.spell_max,
          weapon_subtype: w.weapon_subtype,
        },
        ROW_BY_ID.get(id), ATTR_IDS, makeRng(77),
      );
      expect(injected, id).toEqual(direct);
      // draw 次数：两个同 seed 的 rng 走完仍严格对齐。
      const a = makeRng(31337), b = makeRng(31337);
      rollMainStat(id, a);
      rollMainStatFrom(
        w === undefined ? undefined : WEAPON_ISH.find((_, i) => String(weapon[i]!.id) === id),
        ROW_BY_ID.get(id), ATTR_IDS, b,
      );
      expect(a(), id).toBe(b());
    }
  });

  it('词条池部位映射与局内掉落同源：防具/首饰落到 any 池', () => {
    expect(affixEquipKindOf('武器')).toBe('weapon');
    for (const kind of ['护甲', '消耗品', undefined, null]) expect(affixEquipKindOf(kind)).toBeNull();
    expect(scopeForEquip(affixEquipKindOf('护甲'))).toBe('any');
    // any 池里确实有高门槛词条，证明 GM 发的橙装能掷出词条而不是空池。
    expect(affixPoolFor(affix, 'any', '橙').length).toBeGreaterThan(0);
  });
});
