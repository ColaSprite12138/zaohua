import { describe, expect, it } from 'vitest';
import { addToBag, itemDef, type InventoryState, type RunLoadout } from '../../meta/inventory.ts';
import {
  applyRunCommand, collectDrop, ensureItemCatalog, makeRunInventory,
  snapshotRun, takeRunItem, weaponDamage,
} from '../run-inventory.ts';

const emptyLoadout = (): RunLoadout => ({
  bag: [],
  equipped: Array.from({ length: 10 }, () => null),
  activeWeaponSlot: 0,
});

/**
 * 把背包填到**真的放不下**，返回放进去了几件。
 * 格子数、占格、堆叠上限都由配置 / 物品表决定，测试不假设「几把剑刚好塞满」。
 */
function fillBag(run: InventoryState, defId: string): number {
  let filled = 0;
  while (addToBag(run, `filler-${filled}`, defId) !== null) filled += 1;
  return filled;
}

const withWeapons = (): RunLoadout => ({
  bag: [{ uid: 'bag-a', defId: 'longsword', container: 'bag', col: 0, row: 0 }],
  equipped: [
    { uid: 'w0', defId: '10001' },
    { uid: 'w1', defId: '10006' },
    ...Array.from({ length: 8 }, () => null),
  ],
  activeWeaponSlot: 1,
});

describe('Worker-side run inventory', () => {
  it('registers the authored catalog in THIS heap', () => {
    ensureItemCatalog();
    expect(itemDef('10006').name).toBe('提丰之牙');
    expect(itemDef('20001').name).toBe('克里特角弓');
    expect(itemDef('longsword').name).toBe('长剑');
  });

  it('weaponDamage comes from weapon.xlsx, unknown ids fall back to null', () => {
    expect(weaponDamage('10001')).toBe(40); // (30+50)/2
    expect(weaponDamage('10006')).toBe(275); // (250+300)/2
    // 30001 是纯弹药，不提供伤害加成（damage_min/max 已清零）。
    expect(weaponDamage('30001')).toBe(0);
    expect(weaponDamage('longsword')).toBeNull();
    expect(weaponDamage('99999')).toBeNull();
  });

  it('makeRunInventory copies the loadout into a stash-free state', () => {
    const loadout = withWeapons();
    const run = makeRunInventory(loadout);
    expect(run.stash).toEqual([]);
    expect(run.bag).toHaveLength(1);
    expect(run.equipped).toHaveLength(10);
    expect(run.activeWeaponSlot).toBe(1);
    expect(run.bag[0]).not.toBe(loadout.bag[0]);
  });

  it('commands are applied inside the Worker and never touch a stash', () => {
    const run = makeRunInventory(emptyLoadout());
    expect(applyRunCommand(run, { action: 'place', uid: 'missing', col: 0, row: 0 })).toBe(false);
    expect(collectDrop(run, 'w0', '10001').where).toBe('weapon');
    expect(applyRunCommand(run, { action: 'active', slot: 1 })).toBe(true);
    expect(run.activeWeaponSlot).toBe(1);
    expect(run.stash).toEqual([]);
  });

  it('a place command honours the container it names (bag vs the safe box)', () => {
    // 保险格是独立容器（设计 4）：局内拖进保险格必须真的进 `safe`，
    // 而不是"落到背包同坐标"。以前 `place` 把容器写死成 'bag'，这里守着。
    const run = makeRunInventory(emptyLoadout());
    collectDrop(run, 'potion-a', '30002');
    const uid = run.bag[0]!.uid;
    expect(applyRunCommand(run, { action: 'place', uid, container: 'safe', col: 0, row: 0 })).toBe(true);
    expect(run.safe.map((i) => i.uid)).toEqual([uid]);
    expect(run.bag).toEqual([]);
    // 回到背包也是同一条命令
    expect(applyRunCommand(run, { action: 'place', uid, container: 'bag', col: 2, row: 2 })).toBe(true);
    expect(run.bag.map((i) => i.uid)).toEqual([uid]);
    expect(run.safe).toEqual([]);
    // 没写 container 的旧载荷按背包处理（协议向后兼容）
    expect(applyRunCommand(run, { action: 'place', uid, col: 1, row: 1 })).toBe(true);
    expect(run.bag[0]).toMatchObject({ col: 1, row: 1 });
  });

  it('takeRunItem 从三个容器摘掉整份实例，找不到时不动状态', () => {
    const run = makeRunInventory(emptyLoadout());
    collectDrop(run, 'w0', '10006', 11); // 武器槽，带着原来的耐久
    const worn = takeRunItem(run, 'w0');
    expect(worn).toMatchObject({ uid: 'w0', defId: '10006', durability: 11 });
    expect(run.equipped[0]).toBeNull();

    collectDrop(run, 'safe-a', '30002');
    expect(applyRunCommand(run, { action: 'place', uid: 'safe-a', container: 'safe', col: 0, row: 0 })).toBe(true);
    expect(takeRunItem(run, 'safe-a')?.uid).toBe('safe-a');
    expect(run.safe).toEqual([]);

    collectDrop(run, 'bag-a', '30002');
    expect(takeRunItem(run, 'bag-a')?.uid).toBe('bag-a');
    expect(run.bag).toEqual([]);
    expect(takeRunItem(run, 'missing')).toBeNull();
    expect(applyRunCommand(run, { action: 'drop', uid: 'missing' })).toBe(false);
  });

  it('a displaced worn item returns to the BAG, never to a hidden stash', () => {
    const run = makeRunInventory(emptyLoadout());
    run.equipped[0] = { uid: 'w0', defId: 'longsword' };
    run.equipped[1] = { uid: 'w1', defId: '10006' };
    expect(applyRunCommand(run, { action: 'equip', uid: 'w1', slot: 0 })).toBe(true);
    expect(run.equipped[0]?.uid).toBe('w1');
    expect(run.bag.map((i) => i.uid)).toEqual(['w0']);
    expect(run.stash).toEqual([]);
  });

  it('a swap with no free bag cell is rejected and loses nothing', () => {
    const run = makeRunInventory(emptyLoadout());
    run.equipped[0] = { uid: 'w0', defId: 'longsword' };
    run.equipped[1] = { uid: 'w1', defId: '10006' };
    const filled = fillBag(run, 'longsword');
    expect(filled).toBeGreaterThan(0);
    expect(applyRunCommand(run, { action: 'equip', uid: 'w1', slot: 0 })).toBe(false);
    expect(run.equipped[0]?.uid).toBe('w0');
    expect(run.equipped[1]?.uid).toBe('w1');
    expect(run.bag).toHaveLength(filled);
    expect(run.stash).toEqual([]);
  });

  it('collectDrop prefers an empty weapon slot, then the bag, then reports full', () => {
    const run = makeRunInventory(emptyLoadout());
    expect(collectDrop(run, 'a', '10001')).toEqual({ where: 'weapon', slot: 0 });
    expect(collectDrop(run, 'b', '10006')).toEqual({ where: 'weapon', slot: 1 });
    expect(collectDrop(run, 'c', '20006')).toEqual({ where: 'bag' });
    const before = run.bag.length;
    const filled = fillBag(run, '10001');
    expect(filled).toBeGreaterThan(0);
    expect(collectDrop(run, 'e', '10001')).toEqual({ where: 'full' });
    expect(run.bag).toHaveLength(before + filled);   // full 不许凭空多塞一件
    expect(run.stash).toEqual([]);
  });

  it('snapshotRun is a detached copy suitable for the message channel', () => {
    const run = makeRunInventory(withWeapons());
    const snap = snapshotRun(run);
    expect(snap.equipped[0]).toEqual({ uid: 'w0', defId: '10001' });
    run.equipped[0] = null;
    expect(snap.equipped[0]).toEqual({ uid: 'w0', defId: '10001' });
    expect(snap.equipped).toHaveLength(10);
  });
});

describe('装备词条进战斗（设计 7.1 / 7.2）', () => {
  it('口径 B：装备词条不再放大武器白值', () => {
    ensureItemCatalog();
    const plain = weaponDamage('10001', undefined)!;
    const gear = {
      equipped: [{ uid: 'w0', defId: '10001', affixes: [{ id: 'attr_strength_green', stat: 'attr_strength', value: 2 }] },
        ...Array.from({ length: 9 }, () => null)],
      activeWeaponSlot: 0,
    };
    expect(weaponDamage('10001', gear)).toBeCloseTo(plain, 6);
  });

  it('双武器槽只有激活那把的实例白值生效（词条不再有乘区）', () => {
    ensureItemCatalog();
    const gear = {
      equipped: [
        { uid: 'w0', defId: '10001', damage: 30, affixes: [{ id: 'attr_strength_green', stat: 'attr_strength', value: 2 }] },
        { uid: 'w1', defId: '10001', damage: 60, affixes: [{ id: 'attr_strength_purple', stat: 'attr_strength', value: 6 }] },
        ...Array.from({ length: 8 }, () => null),
      ],
      activeWeaponSlot: 0 as const,
    };
    expect(weaponDamage('10001', gear)).toBe(30);
    // 切到副手，白值换成那一件掷定的值。
    expect(weaponDamage('10001', { ...gear, activeWeaponSlot: 1 as const })).toBe(60);
  });

  it('未知 id 仍然回 null（词条不会把 demo longsword 变成表内武器）', () => {
    ensureItemCatalog();
    const gear = {
      equipped: [{ uid: 'x', defId: 'longsword', affixes: [{ id: 'attr_strength_green', stat: 'attr_strength', value: 2 }] }],
      activeWeaponSlot: 0 as const,
    };
    expect(weaponDamage('longsword', gear)).toBeNull();
  });
});
