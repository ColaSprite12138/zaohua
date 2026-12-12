import { describe, expect, it } from 'vitest';
import {
  makeRng, rollDrop, theoreticalCategory, theoreticalQuality, candidates,
  monsterDropPlan, destructibleDropPlan, lootMode,
  itemRow, weaponRow, authoredItem, monsterRow,
} from '../loot.ts';
import { createState, spawnFromMap, syncWeaponSlots } from '../state.ts';
import { testArena } from '../../resource/maps/arena-test.ts';
import { arena } from '../../resource/maps/arena.generated.ts';
import { deployRun, projection, reset, step } from '../simulation.ts';
import { swingAtTarget } from '../attack.ts';
import { updateDrops } from '../weapons.ts';
import { NO_MODIFIERS } from '../modifiers.ts';
import { reachable, canStandAt, BODY_RADIUS } from '../world.ts';

const tick = (s: ReturnType<typeof createState>, frames = 1) => {
  for (let i = 0; i < frames; i += 1) {
    step(s, 1 / 60, {
      pointerDown: false, pointerHeld: false, pointerUp: false,
      dodge: false,
    }, NO_MODIFIERS);
  }
};

/**
 * 空手已无基础攻击力（`combat_rule.xlsx::bare_hands_damage = 0`），直接调
 * `swingAtTarget()` 的夹具必须显式装一把剑，否则打不出伤害、击杀/掉落链条不启动。
 */
const armedState = (opts?: Parameters<typeof createState>[0]): ReturnType<typeof createState> => {
  const s = createState(opts);
  s.runInventory.equipped[0] = { uid: 'fixture-sword', defId: '10001' };
  syncWeaponSlots(s);
  return s;
};

const MODES = ['pve', 'online'] as const;
const TIERS = ['normal', 'elite', 'boss', 'crate', 'coffer', 'reliquary'];

describe('authored tables are wired into combat', () => {
  it('joins item + weapon by id and resolves both monsters', () => {
    expect(itemRow('10001')?.name).toBe('阿提卡铁剑');
    expect(itemRow('20006')?.name).toBe('摩伊拉断弦弓');
    expect(itemRow('99999')).toBeUndefined();
    expect(itemRow('10001')?.quality).toBe('白');
    expect(weaponRow('20006')?.damage_max).toBe(300);
    expect(weaponRow('99999')).toBeUndefined();
    // The split tables must be re-joined somewhere: combat attributes no
    // longer live on the item row.
    expect(authoredItem('10001')?.quality).toBe('白');
    expect(authoredItem('10001')?.damage_min).toBe(30);
    expect(authoredItem('20006')?.damage_max).toBe(300);
    expect(authoredItem('20006')?.weapon_subtype).toBe('远程');
    expect(authoredItem('30001')?.item_type).toBe('弹药');
    expect(authoredItem('30001')?.weapon_subtype).toBe('子弹');
    expect(authoredItem('99999')).toBeUndefined();
    expect(monsterRow('100001')?.tier).toBe('normal');
    expect(monsterRow('900001')?.tier).toBe('boss');
  });

  it('12 档的类别/品质规则都归一化，部位级 10 类，禁出品质确实没有行', () => {
    for (const mode of MODES) for (const tier of TIERS) {
      const spec = { mode, tier };
      const cat = theoreticalCategory(spec);
      expect(Object.keys(cat)).toHaveLength(10);
      expect(Object.values(cat).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 10);
      for (const group of ['equipment', 'collectible', 'consumable'] as const) {
        const q = theoreticalQuality(spec, group);
        expect(Object.keys(q).length).toBeGreaterThan(0);
        expect(Object.values(q).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 10);
      }
      // 收藏品更容易出高品质：高档（紫/橙/暗金）合计不低于装备组。
      const high = (g: 'equipment' | 'collectible') => {
        const q = theoreticalQuality(spec, g);
        return (q['紫'] ?? 0) + (q['橙'] ?? 0) + (q['暗金'] ?? 0);
      };
      expect(high('collectible')).toBeGreaterThanOrEqual(high('equipment') - 1e-9);
    }
    // 「某个难度必定不掉落什么」= 规则表里不写行。
    expect(theoreticalQuality({ mode: 'pve', tier: 'normal' }, 'equipment')['蓝']).toBeUndefined();
    expect(theoreticalQuality({ mode: 'pve', tier: 'normal' }, 'equipment')['暗金']).toBeUndefined();
    expect(theoreticalQuality({ mode: 'pve', tier: 'boss' }, 'equipment')['暗金']).toBeUndefined();
    expect(theoreticalQuality({ mode: 'online', tier: 'boss' }, 'equipment')['暗金']).toBeGreaterThan(0);
    expect(theoreticalQuality({ mode: 'online', tier: 'normal' }, 'equipment')['紫']).toBeUndefined();
  });

  it('三级抽取每件恒定 3 次 draw，同 seed 可复现，且必出 authored 物品', () => {
    const a = makeRng(12345);
    const b = makeRng(12345);
    for (let i = 0; i < 50; i += 1) expect(a()).toBe(b());
    const spec = { mode: 'online', tier: 'boss' } as const;
    let draws = 0;
    const counting = (): number => { draws += 1; return makeRng(draws * 7919)(); };
    const rng = makeRng(7);
    const seen = new Set<string>();
    for (let i = 0; i < 400; i += 1) {
      const roll = rollDrop(spec, rng);
      expect(roll).not.toBeNull();
      expect(roll!.draws).toHaveLength(3);
      expect(authoredItem(roll!.itemId)).toBeDefined();
      expect(candidates(roll!.category, roll!.quality)).toContain(roll!.itemId);
      seen.add(roll!.itemId);
    }
    expect(seen.size).toBeGreaterThan(40);
    draws = 0;
    rollDrop(spec, counting);
    expect(draws).toBe(3);
    // 保底件同样 3 次 draw（品质被钉住但不跳过那一次）。
    draws = 0;
    const forced = rollDrop(spec, counting, '紫');
    expect(draws).toBe(3);
    expect(forced?.quality).toBe('紫');
  });

  it('档位 / 件数 / 保底品质全来自表，模式只由 online 决定', () => {
    expect(lootMode(false)).toBe('pve');
    expect(lootMode(true)).toBe('online');
    expect(monsterDropPlan('100001', 'pve')).toEqual({ spec: { mode: 'pve', tier: 'normal' }, count: 1, guarantee: '' });
    expect(monsterDropPlan('100001', 'online')).toEqual({ spec: { mode: 'online', tier: 'normal' }, count: 1, guarantee: '' });
    expect(monsterDropPlan('300001', 'pve')).toEqual({ spec: { mode: 'pve', tier: 'elite' }, count: 4, guarantee: '蓝' });
    expect(monsterDropPlan('300001', 'online')).toEqual({ spec: { mode: 'online', tier: 'elite' }, count: 6, guarantee: '紫' });
    expect(monsterDropPlan('900001', 'pve')).toEqual({ spec: { mode: 'pve', tier: 'boss' }, count: 8, guarantee: '紫' });
    expect(monsterDropPlan('900001', 'online')).toEqual({ spec: { mode: 'online', tier: 'boss' }, count: 12, guarantee: '紫' });
    expect(destructibleDropPlan('crate', 'pve')?.count).toBe(1);
    expect(destructibleDropPlan('coffer', 'pve')?.count).toBe(2);
    expect(destructibleDropPlan('reliquary', 'online')?.count).toBe(4);
    expect(monsterDropPlan('999999', 'pve')).toBeNull();
    expect(destructibleDropPlan('nope', 'pve')).toBeNull();
  });

  it('经验品质分布贴近收藏品组的规则权重', () => {
    const rng = makeRng(0xc0ffee);
    const N = 31000;
    const spec = { mode: 'online', tier: 'boss' } as const;
    const counts: Record<string, number> = {};
    let collectibles = 0;
    for (let i = 0; i < N; i += 1) {
      const roll = rollDrop(spec, rng)!;
      if (roll.group !== 'collectible') continue;
      collectibles += 1;
      counts[roll.quality] = (counts[roll.quality] ?? 0) + 1;
    }
    expect(collectibles).toBeGreaterThan(N * 0.3);
    expect(collectibles / N).toBeCloseTo(theoreticalCategory(spec)['collectible']!, 1);
    const theory = theoreticalQuality(spec, 'collectible');
    for (const [q, p] of Object.entries(theory)) {
      expect(Math.abs((counts[q] ?? 0) / collectibles - p)).toBeLessThan(0.01);
    }
  });
});

describe('arena population and loot settlement', () => {
  it('spawns exactly the default map entity layer, with no hard-coded count', () => {
    const s = createState();
    expect(s.skeletons).toHaveLength(testArena.monsters.length);
    expect(s.skeletons.map((sk) => sk.monsterId))
      .toEqual(testArena.monsters.map((m) => m.monsterId));
    expect(s.skeletons.map((sk) => [sk.x, sk.y]))
      .toEqual(testArena.monsters.map((m) => [m.x, m.y]));
  });

  it('the playable LDtk entity layer is the only population authority', () => {
    // There is no count field in the runtime: the map is the only generator.
    const s = createState();
    expect(s.skeletons).toHaveLength(testArena.monsters.length);
    // The real arena keeps all seven authored monsters untouched.
    const real = spawnFromMap(arena);
    expect(real).toHaveLength(arena.monsters.length);
    // 扩成四区后正式图至少 20 只（地板值：地图被改小会红）。
    expect(arena.monsters.length).toBeGreaterThanOrEqual(20);
    expect(real.map((sk) => sk.monsterId))
      .toEqual(arena.monsters.map((m) => m.monsterId));
    expect(new Set(real.map((sk) => `${sk.x},${sk.y}`)).size).toBe(arena.monsters.length);
    // 7 只普通 + 4 精英 + 1 Boss：地图上现身过的 12 种（加新怪就改这条）。
    expect(new Set(real.map((sk) => sk.monsterId)).size).toBe(12);
  });

  it('a kill rolls loot, labels the drop, and records it in lootLog', () => {
    const s = armedState();
    s.skeletons[0]!.hp = 1;
    swingAtTarget(s, 0, NO_MODIFIERS);
    expect(s.kills).toBe(1);
    expect(s.lootLog).toHaveLength(1);
    expect(s.drops).toHaveLength(1);
    const drop = s.drops[0]!;
    expect(drop.kind).toBe('longsword');
    expect(drop.itemId).toBe(s.lootLog[0]!.itemId);
    expect(drop.name).toBe(s.lootLog[0]!.name);
    expect(drop.quality).toBeTruthy();
    // Guards the item/weapon join: a broken join produces an empty quality.
    expect(drop.quality).toBe(authoredItem(s.lootLog[0]!.itemId)!.quality);
    expect(drop.monsterId).toBe('100001');
    expect(s.lootLog[0]!.tier).toBe('normal');
    expect(s.lootLog[0]!.category.length).toBeGreaterThan(0);
  });

  it('怪死在墙外孤立地面时，爆出的装备仍落在玩家走得到的主区', () => {
    const s = armedState({ map: arena });
    const sk = s.skeletons[0]!;
    // 击退（push < 1.2 不查 canStand）可能把怪推过薄墙；落点不许跟着死亡点跑。
    sk.x = 3536;
    sk.y = 6512;
    expect(reachable(s.world, sk.x, sk.y)).toBe(false);
    sk.hp = 1;
    swingAtTarget(s, 0, NO_MODIFIERS);
    expect(s.kills).toBe(1);
    expect(s.drops.length).toBeGreaterThan(0);
    for (const d of s.drops) {
      expect(reachable(s.world, d.x, d.y)).toBe(true);
      expect(canStandAt(s.world, d.x, d.y, BODY_RADIUS)).toBe(true);
    }
  });

  it('the same seed reproduces the same loot sequence across a restart', () => {
    const run = () => {
      const s = armedState({ seed: 4242 });
      for (const sk of s.skeletons) sk.hp = 1;
      swingAtTarget(s, 0, NO_MODIFIERS);
      swingAtTarget(s, 1, NO_MODIFIERS);
      return s.lootLog.map((r) => r.itemId);
    };
    expect(run()).toEqual(run());
    const s = armedState({ seed: 4242 });
    for (const sk of s.skeletons) sk.hp = 1;
    swingAtTarget(s, 0, NO_MODIFIERS);
    swingAtTarget(s, 1, NO_MODIFIERS);
    const before = s.lootLog.map((r) => r.itemId);
    // R 重开已从帧协议删除；夹具重置是局外动作，不走 step()。
    reset(s);
    expect(s.lootLog).toHaveLength(0);
    expect(s.skeletons).toHaveLength(testArena.monsters.length);
    for (const sk of s.skeletons) sk.hp = 1;
    swingAtTarget(s, 0, NO_MODIFIERS);
    swingAtTarget(s, 1, NO_MODIFIERS);
    expect(s.lootLog.map((r) => r.itemId)).toEqual(before);
  });

  it('explicitly picking up a drop carries its authored item id to settlement', () => {
    const s = armedState({ seed: 777 });
    // 三级抽取后会掉武器 / 防具 / 收藏品 / 消耗品，所以这里不假定「第一只怪掉武器」，
    // 断言的是「点中名字牌的那件真的进了局内背包或装备槽」。
    s.skeletons[0]!.hp = 1;
    swingAtTarget(s, 0, NO_MODIFIERS);
    const drop = s.drops[0]!;
    if (!drop || !drop.itemId) throw new Error('这局没有掉出任何物品，没法验「显式拾取」');
    const expected = drop.itemId;
    // A click on the drop is the ONLY thing that orders a pickup.
    s.player.x = drop.x;
    s.player.y = drop.y;
    s.pickupTarget = drop.uid;
    // 掉落先飞 0.58s，落地那一帧才结算（2026-11-17 用户要求）：别假定一帧就捡。
    for (let i = 0; i < 90 && s.drops.length > 0; i += 1) updateDrops(s, 1 / 60);
    expect(s.drops.some((d) => d.uid === drop!.uid)).toBe(false);
    expect(s.carriedItems).toEqual([expected]);
    // The authored id now lives in the Worker's OWN inventory, not in a
    // settlement queue that had to be replayed in the main window.
    const equippedIds = s.runInventory.equipped.filter((it) => it !== null).map((it) => it!.defId);
    const bagIds = s.runInventory.bag.map((it) => it.defId);
    expect(equippedIds.concat(bagIds)).toContain(expected);
    if (weaponRow(expected)?.weapon_subtype === '近战' || weaponRow(expected)?.weapon_subtype === '远程') {
      // 近战 / 远程武器会占武器槽；弹药（30001）只进背包。
      expect(equippedIds).toContain(expected);
      expect(projection(s).weaponDefIds).toContain(expected);
      expect(projection(s).equippedWeapon).toBe('longsword');
    }
  });

  it('walking past a drop without clicking never collects it', () => {
    const s = armedState({ seed: 777 });
    s.skeletons[0]!.hp = 1;
    swingAtTarget(s, 0, NO_MODIFIERS);
    const drop = s.drops[0]!;
    s.player.x = drop.x;
    s.player.y = drop.y;
    updateDrops(s, 1 / 60);
    expect(s.drops).toHaveLength(1);
    expect(s.carriedItems).toHaveLength(0);
    // 夹具自带的剑仍在槽 0：走过掉落既不拾取、也不顶替已穿戴的武器。
    expect(s.weaponSlots[0]).toBe('10001');
  });

  it('deployRun copies the WHOLE loadout into the Worker without any count field', () => {
    const s = createState();
    const loadout = {
      bag: [{ uid: 'bag-1', defId: 'longsword', container: 'bag' as const, col: 0, row: 0 }],
      equipped: [
        { uid: 'w1', defId: '10001' },
        { uid: 'w2', defId: '10006' },
      ],
      activeWeaponSlot: 1 as const,
    };
    deployRun(s, { seed: 909, loadout });
    expect(s.skeletons).toHaveLength(testArena.monsters.length);
    expect(s.runSeed).toBe(909);
    expect(s.weaponSlots).toEqual(['10001', '10006']);
    expect(s.activeWeaponSlot).toBe(1);
    expect(s.runInventory.bag.map((i) => i.uid)).toEqual(['bag-1']);
    expect(s.runInventory.equipped).toHaveLength(10);
    expect(s.runInventory.stash).toEqual([]);
    expect(s.lootLog).toHaveLength(0);
    expect(s.carriedItems).toHaveLength(0);
    expect(s.kills).toBe(0);
  });

  it('deployRun with an empty loadout resets to bare hands', () => {
    const s = createState();
    deployRun(s, { loadout: { bag: [], equipped: [], activeWeaponSlot: 0 } });
    expect(s.weaponSlots).toEqual([null, null]);
    expect(s.runInventory.bag).toEqual([]);
    expect(s.skeletons).toHaveLength(testArena.monsters.length);
  });

  it('projection exposes loot data without breaking legacy fields', () => {
    const s = createState({ seed: 31337 });
    tick(s);
    const p = projection(s);
    expect(p.equippedWeapon).toBeNull();
    expect(p.skeletonsAlive).toBe(testArena.monsters.length);
    expect(p.runSeed).toBe(31337);
    expect(p.lootLog).toEqual([]);
    expect(p.carriedItems).toEqual([]);
    expect(p.dropItems).toEqual([]);
  });
});
