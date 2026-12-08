import { describe, expect, it } from 'vitest';
import {
  createModifiers, createState, deployRun, NO_MODIFIERS, reset, step, projection, syncWeaponSlots,
  type CombatModifiers, type StepInput,
} from '../simulation.ts';
import { damageSkeleton } from '../attack.ts';
import { MELEE_RANGE_BARE, PLAYER_HP_MAX, PLAYER_MANA_MAX } from '../state.ts';
import { monsterXp } from '../loot.ts';
import { starmap } from '../../resource/generated/starmap.ts';
import { attributePointsFrom, deriveFrom } from '../attributes.ts';

const idle: StepInput = {
  mouse: undefined,
  pointerDown: false,
  pointerHeld: false,
  pointerUp: false,
  dodge: false,
};

/** 武器门禁夹具：表内大剑 + 实例主词条钉在 22，普攻断言仍是旧空手基线。 */
function arm(s: ReturnType<typeof createState>): void {
  s.runInventory.equipped[0] = { uid: 'fixture-weapon', defId: '10001', damage: 22, spell: 0 };
  syncWeaponSlots(s);
}

function queuedSwing(distance: number) {
  const s = createState();
  arm(s);
  const sk = s.skeletons[0]!;
  sk.x = s.player.x + distance;
  sk.y = s.player.y;
  s.targetEnemy = 0;
  s.attackOrder = true;
  return { s, sk };
}

describe('口径 B：星图节点给属性点数，不再有乘法乘区', () => {
  it('节点按 effect 汇总成点数（力量 / 智慧互不串）', () => {
    const str = attributePointsFrom(null, ['ares_base_n1']);   // attr_strength
    const int = attributePointsFrom(null, ['ares_mid_b_n1']);  // attr_intellect
    expect(str.strength).toBe(starmap.find((r) => r.id === 'ares_base_n1')!.magnitude);
    expect(str.intellect).toBe(0);
    expect(int.intellect).toBe(starmap.find((r) => r.id === 'ares_mid_b_n1')!.magnitude);
    expect(int.strength).toBe(0);
  });

  it('装备词条与星图点数直接相加', () => {
    const gear = {
      equipped: Array.from({ length: 10 }, () => null as null | { affixes: { id: string; stat: string; value: number }[] }),
      activeWeaponSlot: 0,
    };
    gear.equipped[4] = {
      affixes: [{ id: 'attr_strength_green', stat: 'attr_strength', value: 2 }],
    };
    const points = attributePointsFrom(gear, ['ares_base_n1']);
    expect(points.strength).toBe(2 + starmap.find((r) => r.id === 'ares_base_n1')!.magnitude);
  });
});

describe('talent-effect hook lives in combat', () => {
  it('NO_MODIFIERS reproduces the legacy bare-hand damage exactly', () => {
    const { s, sk } = queuedSwing(50);
    const hp0 = sk.hp;
    step(s, 0.016, idle, NO_MODIFIERS);
    expect(s.attacks).toBe(1);
    expect(sk.hp).toBe(hp0 - 22);
    expect(s.attackOrder).toBe(false);
  });

  it('星图力量点数让普攻伤害按绝对值变高（无乘法乘区）', () => {
    const s = createState();
    deployRun(s, { stars: { skills: [], nodes: ['ares_base_n1'] } });
    arm(s);
    const sk = s.skeletons[0]!;
    sk.x = s.player.x + 50;
    sk.y = s.player.y;
    s.targetEnemy = 0;
    s.attackOrder = true;
    const bonus = deriveFrom(s.runInventory, s.player.starNodes).physicalDamage;
    const hp0 = sk.hp;
    expect(bonus).toBeGreaterThan(0);
    step(s, 0.016, idle, NO_MODIFIERS);
    expect(sk.hp).toBeCloseTo(hp0 - (22 + bonus), 6);
  });

  it('a range modifier lets a distant target be hit; default still approaches', () => {
    const reachMods: CombatModifiers = {
      starNodes: ['test.reach+100'],
      meleeRangeBonus: () => 100,
    };
    const dist = MELEE_RANGE_BARE + 100 - 30;
    const extended = queuedSwing(dist);
    step(extended.s, 0.016, idle, reachMods);
    expect(extended.s.attacks).toBe(1);

    const baseline = queuedSwing(dist);
    step(baseline.s, 0.016, idle, NO_MODIFIERS);
    expect(baseline.s.attacks).toBe(0);
    expect(baseline.s.attackOrder).toBe(true);
  });
});

describe('star nodes are interpreted from starmap.xlsx (design 6.3 / 口径 B)', () => {
  it('createModifiers 只带节点列表与绝对值距离加成（新表无 range_px）', () => {
    const mods = createModifiers(['ares_oath_n3', 'hephaestus_oath_n3']);
    expect(mods.starNodes).toEqual(['ares_oath_n3', 'hephaestus_oath_n3']);
    expect(mods.meleeRangeBonus()).toBe(0);
    expect(createModifiers([])).toBe(NO_MODIFIERS);
  });

  it('未知节点与技能节点不产出属性点数', () => {
    expect(attributePointsFrom(null, ['ares_base_n4', 'ghost']).strength).toBe(0);
  });

  it('deploy 用属性点数抬生命 / 法力上限，并装配星图技能栏', () => {
    const s = createState();
    const nodes = ['ares_base_n2', 'ares_mid_b_n3'];
    deployRun(s, { stars: { skills: ['harvest_gift', 'frost_field'], nodes } });
    const d = deriveFrom(s.runInventory, nodes);
    expect(s.maxHp).toBe(Math.round(PLAYER_HP_MAX + d.hpBonus));
    expect(s.hp).toBe(s.maxHp);
    expect(s.maxMana).toBe(Math.round(PLAYER_MANA_MAX + d.manaBonus));
    expect(s.mana).toBe(s.maxMana);
    expect(s.skillBar.map((slot) => slot.id)).toEqual([
      'harvest_gift', 'frost_field', null, null, null, null, null,
    ]);
  });

  it('a star map without skills deploys empty hands (no free pre-equipped kit)', () => {
    const s = createState();
    deployRun(s, { stars: { skills: [] } });
    expect(s.skillBar.every((slot) => slot.id === null)).toBe(true);
  });

  it('a fixture reset keeps the deployed star kit instead of the fixture default', () => {
    const s = createState();
    deployRun(s, { stars: { skills: ['divine_edict'] } });
    reset(s);
    expect(s.skillBar[0]!.id).toBe('divine_edict');
  });
});

describe('kills are the only XP source (design 6.1)', () => {
  it('a killed monster grants its authored xp', () => {
    const s = createState();
    const sk = s.skeletons[0]!;
    expect(s.xp).toBe(0);
    const xp = monsterXp(sk.monsterId);
    expect(damageSkeleton(s, 0, 999)).toBe(true);
    expect(s.xp).toBe(xp);
    expect(projection(s).xp).toBe(xp);
  });

  it('a fresh run starts at zero xp', () => {
    const s = createState();
    damageSkeleton(s, 0, 999);
    expect(s.xp).toBeGreaterThan(0);
    reset(s);
    expect(s.xp).toBe(0);
  });
});
