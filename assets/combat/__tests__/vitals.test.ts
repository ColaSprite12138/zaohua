import { describe, expect, it } from 'vitest';
import { attributePointsFrom, deriveFrom } from '../attributes.ts';
import { vitalsFrom } from '../vitals.ts';
import { createRemotePlayer, type PeerSnapshot } from '../players.ts';
import {
  PLAYER_HP_MAX, PLAYER_MANA_MAX, createState, syncPlayerVitals, vitalsOf,
  type Player,
} from '../state.ts';
import type { RunLoadout } from '../../meta/inventory.ts';

/**
 * 「属性只有一份公式」的护栏（2026-12-04 口径 B）。
 *
 * 联机局的属性有两个来源：本机 deploy 上报的 `hpMax/manaMax`，以及匹配服下发的
 * `loadout + stars`。第 2 种必须由每个客户端用同一份公式现算，否则进 hash 分叉。
 * 现在公式是「基础值 + 耐力/智慧派生值」，不再乘任何乘区。
 */
function emptyLoadout(): RunLoadout {
  return {
    bag: [],
    equipped: [null, null, null, null, null, null, null, null, null, null],
    activeWeaponSlot: 0,
  };
}

/** 只带一件 +4 耐力词条的胸甲。 */
function gearWithStamina() {
  return {
    equipped: [
      null, null, null, null,
      { uid: 'u-chest', defId: 'any', affixes: [{ id: 'attr_stamina_blue', stat: 'attr_stamina', value: 4 }] },
      null, null, null, null, null,
    ],
    activeWeaponSlot: 0,
  };
}

describe('vitalsFrom：开局属性只有一份公式', () => {
  it('空装备 + 无星图 = 基础值', () => {
    const v = vitalsFrom(attributePointsFrom(emptyLoadout(), []), {
      hp: PLAYER_HP_MAX, mana: PLAYER_MANA_MAX,
    });
    expect(v.hpMax).toBe(PLAYER_HP_MAX);
    expect(v.manaMax).toBe(PLAYER_MANA_MAX);
  });

  it('耐力点数抬生命上限，按绝对值加算且取整', () => {
    const gear = gearWithStamina();
    const d = deriveFrom(gear, []);
    const v = vitalsFrom(attributePointsFrom(gear, []), {
      hp: PLAYER_HP_MAX, mana: PLAYER_MANA_MAX,
    });
    expect(d.hpBonus).toBeGreaterThan(0);
    expect(v.hpMax).toBe(Math.round(PLAYER_HP_MAX + d.hpBonus));
    // 法力没被改，顺带证明两个属性没串。
    expect(v.manaMax).toBe(PLAYER_MANA_MAX);
  });

  it('智慧星图节点抬法力上限（同表同源）', () => {
    const nodes = ['ares_mid_b_n1']; // attr_intellect
    const d = deriveFrom(emptyLoadout(), nodes);
    const v = vitalsFrom(attributePointsFrom(emptyLoadout(), nodes), {
      hp: PLAYER_HP_MAX, mana: PLAYER_MANA_MAX,
    });
    expect(d.manaBonus).toBeGreaterThan(0);
    expect(v.manaMax).toBe(Math.round(PLAYER_MANA_MAX + d.manaBonus));
  });

  it('非激活武器槽的词条不生效（设计 7.2，双武器只算激活那把）', () => {
    const gear = {
      equipped: [
        null,
        { uid: 'u-w2', defId: 'any', affixes: [{ id: 'attr_stamina_blue', stat: 'attr_stamina', value: 4 }] },
        null, null, null, null, null, null, null, null,
      ],
      activeWeaponSlot: 0,
    };
    const v = vitalsFrom(attributePointsFrom(gear, []), {
      hp: PLAYER_HP_MAX, mana: PLAYER_MANA_MAX,
    });
    expect(v.hpMax).toBe(PLAYER_HP_MAX);
  });
});

describe('createRemotePlayer：两种快照形态得到同一个玩家', () => {
  const spawn = { x: 100, y: 100 };

  it('显式 hpMax 优先（deploy 后上报的旧形态）', () => {
    const snap: PeerSnapshot = {
      loadout: emptyLoadout(),
      hpMax: 132,
      manaMax: 80,
      starSkills: ['sun_arrow'],
    };
    const p = createRemotePlayer('b', 'B', spawn, snap);
    expect(p.maxHp).toBe(132);
    expect(p.maxMana).toBe(80);
    expect(p.starSkills).toEqual(['sun_arrow']);
  });

  it('只有 loadout + stars 时现算（匹配服下发的新形态）', () => {
    const snap: PeerSnapshot = {
      loadout: emptyLoadout(),
      stars: { nodes: [], skills: ['sun_arrow'] },
    };
    const p = createRemotePlayer('b', 'B', spawn, snap);
    const expected = vitalsFrom(attributePointsFrom(emptyLoadout(), []), {
      hp: PLAYER_HP_MAX, mana: PLAYER_MANA_MAX,
    });
    expect(p.maxHp).toBe(expected.hpMax);
    expect(p.hp).toBe(expected.hpMax);
    expect(p.maxMana).toBe(expected.manaMax);
    expect(p.starSkills).toEqual(['sun_arrow']);
  });

  it('没有快照时回落到默认值（旧客户端 / 消息丢失）', () => {
    const p = createRemotePlayer('b', 'B', spawn, undefined);
    expect(p.maxHp).toBe(PLAYER_HP_MAX);
    expect(p.maxMana).toBe(PLAYER_MANA_MAX);
  });
});

/** 激活槽那把演示剑：+4 耐力 / +3 智慧，defId 查不到表 ⇒ 无耐久概念、恒生效。 */
const VITAL_AFFIXES = [
  { id: 'attr_stamina_test', stat: 'attr_stamina', value: 4 },
  { id: 'attr_intellect_test', stat: 'attr_intellect', value: 3 },
];

function playerWithGear(equip: boolean): Player {
  const p = createState().player;
  if (equip) p.runInventory.equipped[0] = { uid: 'vital-sword', defId: 'any', affixes: VITAL_AFFIXES };
  return p;
}

describe('syncPlayerVitals：上限实时收敛，当前血蓝等比缩放（2026-12-12）', () => {
  it('穿上：两个上限都涨，当前值按 oldMax→newMax 缩放且去尾、不凭空回血回蓝', () => {
    const p = playerWithGear(false);
    p.hp = Math.floor(PLAYER_HP_MAX / 2);
    p.mana = Math.floor(PLAYER_MANA_MAX / 2);
    const hpBefore = p.hp;
    const manaBefore = p.mana;
    p.runInventory.equipped[0] = { uid: 'vital-sword', defId: 'any', affixes: VITAL_AFFIXES };
    syncPlayerVitals(p);

    const v = vitalsOf(p.runInventory, p.starNodes);
    expect(v.hpMax).toBeGreaterThan(PLAYER_HP_MAX);
    expect(v.manaMax).toBeGreaterThan(PLAYER_MANA_MAX);
    expect(p.maxHp).toBe(v.hpMax);
    expect(p.maxMana).toBe(v.manaMax);
    // 整数取模 + 整除 = 去尾，不是四舍五入。
    expect(p.hp).toBe(Math.trunc(hpBefore * v.hpMax / PLAYER_HP_MAX));
    expect(p.mana).toBe(Math.trunc(manaBefore * v.manaMax / PLAYER_MANA_MAX));
    expect(p.hp).toBeLessThan(v.hpMax);
    expect(p.mana).toBeLessThan(v.manaMax);
  });

  it('脱下：上限回落，当前值缩回去 ⇒ 拖一下胸甲不能刷血', () => {
    const p = playerWithGear(true);
    syncPlayerVitals(p);
    const wornMax = p.maxHp;
    const wornManaMax = p.maxMana;
    p.hp = Math.floor(wornMax / 2);
    p.mana = Math.floor(wornManaMax / 2);
    const hpBefore = p.hp;
    const manaBefore = p.mana;
    p.runInventory.equipped[0] = null;
    syncPlayerVitals(p);

    expect(p.maxHp).toBe(PLAYER_HP_MAX);
    expect(p.maxMana).toBe(PLAYER_MANA_MAX);
    expect(p.hp).toBe(Math.trunc(hpBefore * PLAYER_HP_MAX / wornMax));
    expect(p.mana).toBe(Math.trunc(manaBefore * PLAYER_MANA_MAX / wornManaMax));
    expect(p.hp).toBeLessThan(hpBefore);
    expect(p.mana).toBeLessThan(manaBefore);
  });

  it('上限没变是纯 no-op，不抹掉喝药 / 回复留下的小数当前值', () => {
    const p = playerWithGear(false);
    syncPlayerVitals(p);
    p.hp = 37.5;
    p.mana = 12.25;
    syncPlayerVitals(p);
    expect(p.hp).toBe(37.5);
    expect(p.mana).toBe(12.25);
  });

  it('缩放后钳在 [0, newMax]，异常当前值不会越界', () => {
    const p = playerWithGear(false);
    p.hp = 99999;
    p.mana = -5;
    p.runInventory.equipped[0] = { uid: 'vital-sword', defId: 'any', affixes: VITAL_AFFIXES };
    syncPlayerVitals(p);
    expect(p.hp).toBe(p.maxHp);
    expect(p.mana).toBe(0);
  });

  it('破损件完全失效：耐久打到 0 / 修好后上限跟着回落与恢复', () => {
    const p = createState().player;
    // 表内武器 10001 有耐久上限（weapon.xlsx），词条会被 usableGear 过滤。
    p.runInventory.equipped[0] = {
      uid: 'worn', defId: '10001', durability: 40, affixes: VITAL_AFFIXES,
    };
    syncPlayerVitals(p);
    const wornMax = p.maxHp;
    const wornManaMax = p.maxMana;
    expect(wornMax).toBeGreaterThan(PLAYER_HP_MAX);
    expect(wornManaMax).toBeGreaterThan(PLAYER_MANA_MAX);

    p.runInventory.equipped[0] = {
      uid: 'worn', defId: '10001', durability: 0, affixes: VITAL_AFFIXES,
    };
    syncPlayerVitals(p);
    expect(p.maxHp).toBe(PLAYER_HP_MAX);
    expect(p.maxMana).toBe(PLAYER_MANA_MAX);

    p.runInventory.equipped[0] = {
      uid: 'worn', defId: '10001', durability: 40, affixes: VITAL_AFFIXES,
    };
    syncPlayerVitals(p);
    expect(p.maxHp).toBe(wornMax);
    expect(p.maxMana).toBe(wornManaMax);
  });
});
