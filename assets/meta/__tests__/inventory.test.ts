import { describe, expect, it } from 'vitest';
import {
  BAG,
  CONTAINERS,
  EQUIP_SLOTS,
  ITEM_DEFS,
  STASH,
  activeWeapon,
  addToBag,
  canPlace,
  findFirstFit,
  coveredCells,
  createInventoryState,
  equipItem,
  findItem,
  itemDef,
  moveItem,
  placeItem,
  removeItem,
  setActiveWeapon,
  unequipItem,
  bringBack,
  normalizeEquipped,
  registerItemDefs,
  runInventoryFrom,
} from '../inventory.ts';

const at = (
  state: ReturnType<typeof createInventoryState>,
  uid: string,
  container: 'bag' | 'stash',
) => (container === 'bag' ? state.bag : state.stash).find((it) => it.uid === uid);

describe('grid dimensions', () => {
  it('bag is 8x6 (48 cells) and each stash page is 16x30 (480 cells)', () => {
    expect([BAG.cols, BAG.rows]).toEqual([8, 6]);
    expect([STASH.cols, STASH.rows]).toEqual([16, 30]);
    expect(BAG.cols * BAG.rows).toBe(48);
    expect(STASH.cols * STASH.rows).toBe(480);
    expect(CONTAINERS.bag).toBe(BAG);
    expect(CONTAINERS.stash).toBe(STASH);
  });

  it('a longsword occupies 2 cols x 3 rows = 6 cells', () => {
    expect([ITEM_DEFS.longsword!.cols, ITEM_DEFS.longsword!.rows]).toEqual([2, 3]);
    const s = createInventoryState(1);
    expect(placeItem(s, 'sword-1', 'bag', 0, 0)).toBe(true);
    expect(coveredCells(at(s, 'sword-1', 'bag')!)).toHaveLength(6);
  });

  it('exposes exactly ten equipment slots with two hotkeyed weapons', () => {
    expect(EQUIP_SLOTS).toHaveLength(10);
    expect(EQUIP_SLOTS.filter((x) => x.accepts === 'weapon')).toHaveLength(2);
    expect(EQUIP_SLOTS.filter((x) => x.accepts === 'ring')).toHaveLength(2);
    expect(EQUIP_SLOTS.map((x) => x.hotkey).filter(Boolean)).toEqual(['1', '2']);
    expect(new Set(EQUIP_SLOTS.map((x) => x.id)).size).toBe(10);
  });
});

describe('placement', () => {
  it('rejects out-of-bounds placements without mutating state', () => {
    const s = createInventoryState(1);
    expect(canPlace(s, 'bag', 'longsword', 7, 0)).toBe(false); // 7+2 > 8
    expect(canPlace(s, 'bag', 'longsword', 0, 4)).toBe(false); // 4+3 > 6
    expect(canPlace(s, 'bag', 'longsword', -1, 0)).toBe(false);
    expect(canPlace(s, 'bag', 'longsword', 1.5, 0)).toBe(false);
    expect(placeItem(s, 'sword-1', 'bag', 7, 0)).toBe(false);
    expect(s.bag).toHaveLength(0);
    expect(s.stash).toHaveLength(1);
  });

  it('rejects rectangular overlap, including partial overlap', () => {
    const s = createInventoryState(2);
    expect(placeItem(s, 'sword-1', 'bag', 0, 0)).toBe(true); // cols 0-1, rows 0-2
    expect(canPlace(s, 'bag', 'longsword', 1, 2)).toBe(false); // corner overlap
    expect(canPlace(s, 'bag', 'longsword', 2, 0)).toBe(true); // adjacent, no overlap
    expect(canPlace(s, 'bag', 'longsword', 0, 3)).toBe(true); // below, no overlap
    expect(placeItem(s, 'sword-2', 'bag', 1, 2)).toBe(false);
    expect(s.bag).toHaveLength(1);
    expect(s.stash).toHaveLength(1);
  });

  it('moves an item inside the same container using its own uid as ignore', () => {
    const s = createInventoryState(1);
    placeItem(s, 'sword-1', 'bag', 0, 0);
    expect(moveItem(s, 'sword-1', 'bag', 3, 3)).toBe(true);
    expect(at(s, 'sword-1', 'bag')).toMatchObject({ col: 3, row: 3 });
    expect(s.bag).toHaveLength(1);
  });

  it('drags items between bag and stash in both directions', () => {
    const s = createInventoryState(1);
    expect(placeItem(s, 'sword-1', 'bag', 1, 1)).toBe(true);
    expect(moveItem(s, 'sword-1', 'stash', 14, 7)).toBe(true);
    expect(s.bag).toHaveLength(0);
    expect(at(s, 'sword-1', 'stash')).toMatchObject({ container: 'stash', col: 14, row: 7 });
    expect(moveItem(s, 'sword-1', 'bag', 0, 0)).toBe(true);
    expect(s.stash).toHaveLength(0);
    expect(at(s, 'sword-1', 'bag')).toMatchObject({ container: 'bag', col: 0, row: 0 });
  });

  it('removeItem drops a run-loot uid and refuses unknown uids', () => {
    const s = createInventoryState(1);
    expect(addToBag(s, 'loot-1', 'longsword')).not.toBeNull();
    expect(s.bag).toHaveLength(1);
    expect(removeItem(s, 'loot-1')).toBe(true);
    expect(s.bag).toHaveLength(0);
    expect(removeItem(s, 'ghost')).toBe(false);
    expect(placeItem(s, 'ghost', 'bag', 0, 0)).toBe(false);
    expect(findItem(s, 'ghost')).toBeNull();
  });
});

describe('three storage areas only', () => {
  it('starts with three swords in the stash and no fourth container', () => {
    const s = createInventoryState(3);
    expect(s.bag).toHaveLength(0);
    expect(s.stash).toHaveLength(3);
    expect(s.stash.map((i) => [i.col, i.row])).toEqual([[0, 0], [2, 0], [4, 0]]);
    expect('loose' in s).toBe(false);
  });

  it('addToBag occupies cells and reports a full bag instead of hiding items', () => {
    const s = createInventoryState(0);
    const placed = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => addToBag(s, `loot-${i}`, 'longsword'));
    expect(placed.every((p) => p !== null)).toBe(true);
    expect(s.bag).toHaveLength(8);
    expect(addToBag(s, 'loot-overflow', 'longsword')).toBeNull();
    expect(s.bag).toHaveLength(8);
    expect(findFirstFit(s, 'longsword')?.container).toBe('stash');
  });
});

describe('equipment', () => {
  it('equips a longsword only into weapon slots', () => {
    const s = createInventoryState(1);
    expect(equipItem(s, 'sword-1', 2)).toBe(false); // ring slot
    expect(s.equipped[2]).toBeNull();
    expect(equipItem(s, 'sword-1', 0)).toBe(true);
    expect(s.equipped[0]).toMatchObject({ uid: 'sword-1' });
    expect(s.stash).toHaveLength(0);
  });

  it('equips directly from a grid cell and unequips back to a chosen cell', () => {
    const s = createInventoryState(1);
    placeItem(s, 'sword-1', 'bag', 0, 0);
    expect(equipItem(s, 'sword-1', 1)).toBe(true);
    expect(s.bag).toHaveLength(0);
    expect(unequipItem(s, 1, 'stash', 5, 5)).toBe(true);
    expect(s.equipped[1]).toBeNull();
    expect(at(s, 'sword-1', 'stash')).toMatchObject({ col: 5, row: 5 });
  });

  it('rejects an unequip when the destination cannot fit', () => {
    const s = createInventoryState(1);
    equipItem(s, 'sword-1', 0);
    expect(unequipItem(s, 0, 'bag', 4, 7)).toBe(false);
    expect(s.equipped[0]).toMatchObject({ uid: 'sword-1' });
    expect(s.bag).toHaveLength(0);
  });

  it('swapping an occupied slot never loses the displaced item', () => {
    const s = createInventoryState(2);
    placeItem(s, 'sword-1', 'bag', 0, 0);
    equipItem(s, 'sword-1', 0);
    // sword-2 comes from the stash; the displaced sword must land in a grid.
    expect(equipItem(s, 'sword-2', 0)).toBe(true);
    expect(s.equipped[0]).toMatchObject({ uid: 'sword-2' });
    expect(findItem(s, 'sword-1')?.where).toBe('grid');
    expect(s.bag.length + s.stash.length + s.equipped.filter(Boolean).length).toBe(2);
  });

  it('两个武器槽调换位置：互换，副武器回主武器槽而不是进背包', () => {
    const s = createInventoryState(2);
    expect(equipItem(s, 'sword-1', 0)).toBe(true);
    expect(equipItem(s, 'sword-2', 1)).toBe(true);
    setActiveWeapon(s, 1);
    expect(equipItem(s, 'sword-1', 1)).toBe(true); // 把主武器拖到副武器槽
    expect(s.equipped[0]).toMatchObject({ uid: 'sword-2' });
    expect(s.equipped[1]).toMatchObject({ uid: 'sword-1' });
    expect(s.bag).toHaveLength(0);
    expect(s.stash).toHaveLength(0);
    expect(s.activeWeaponSlot).toBe(1);          // 槽位不变
    expect(activeWeapon(s)?.uid).toBe('sword-1'); // 当前武器跟着槽走
  });

  it('同类槽为空时只是移动，源槽留空', () => {
    const s = createInventoryState(1);
    expect(equipItem(s, 'sword-1', 0)).toBe(true);
    expect(equipItem(s, 'sword-1', 1)).toBe(true);
    expect(s.equipped[0]).toBeNull();
    expect(s.equipped[1]).toMatchObject({ uid: 'sword-1' });
    expect(s.bag).toHaveLength(0);
    expect(s.stash).toHaveLength(0);
  });

  it('两枚戒指槽也按同类槽交换', () => {
    registerItemDefs([
      { id: 'ring-a', name: '戒指甲', equip: 'ring' },
      { id: 'ring-b', name: '戒指乙', equip: 'ring' },
    ]);
    const s = createInventoryState(0);
    expect(addToBag(s, 'ra', 'ring-a')).not.toBeNull();
    expect(addToBag(s, 'rb', 'ring-b')).not.toBeNull();
    expect(equipItem(s, 'ra', 2)).toBe(true);
    expect(equipItem(s, 'rb', 3)).toBe(true);
    expect(equipItem(s, 'ra', 3)).toBe(true);
    expect(s.equipped[2]).toMatchObject({ uid: 'rb' });
    expect(s.equipped[3]).toMatchObject({ uid: 'ra' });
    expect(s.bag).toHaveLength(0);
    expect(s.stash).toHaveLength(0);
  });
});

describe('active weapon (1 / 2)', () => {
  it('starts on slot 1 and only the active weapon is exposed', () => {
    const s = createInventoryState(2);
    expect(s.activeWeaponSlot).toBe(0);
    equipItem(s, 'sword-1', 0);
    equipItem(s, 'sword-2', 1);
    expect(s.equipped[0]).not.toBeNull();
    expect(s.equipped[1]).not.toBeNull();
    expect(activeWeapon(s)?.uid).toBe('sword-1');
    expect(setActiveWeapon(s, 1)).toBe(1);
    expect(activeWeapon(s)?.uid).toBe('sword-2');
    expect(setActiveWeapon(s, 0)).toBe(0);
    expect(activeWeapon(s)?.uid).toBe('sword-1');
  });

  it('switching to an empty slot means bare hands (null)', () => {
    const s = createInventoryState(1);
    equipItem(s, 'sword-1', 0);
    setActiveWeapon(s, 1);
    expect(activeWeapon(s)).toBeNull();
    setActiveWeapon(s, 0);
    expect(activeWeapon(s)?.defId).toBe('longsword');
  });
});

describe('只有武器能进武器槽（2026-11-15 用户要求）', () => {
  it('consumables and ammunition are rejected by equipItem', () => {
    registerItemDefs([
      { id: '30002', name: '红药', item_type: '消耗品' },
      { id: '30003', name: '蓝药', item_type: '消耗品' },
      { id: '30001', name: '弓箭', item_type: '弹药' },
    ]);
    const state = createInventoryState(0);
    addToBag(state, 'potion-1', '30002');
    addToBag(state, 'potion-2', '30003');
    addToBag(state, 'ammo-1', '30001');
    expect(equipItem(state, 'potion-1', 0)).toBe(false);
    expect(equipItem(state, 'potion-2', 1)).toBe(false);
    expect(equipItem(state, 'ammo-1', 0)).toBe(false);
    // 拒绝必须原子：物品还在背包里，槽位仍然空着。
    expect(state.bag).toHaveLength(3);
    expect(state.equipped.every((i) => i === null)).toBe(true);
  });

  it('a potion cannot sit in a weapon slot even if the state says so', () => {
    registerItemDefs([{ id: '30003', name: '蓝药', item_type: '消耗品' }]);
    const state = createInventoryState(0);
    // 模拟手改存档 / 旧协议：把药塞进主手
    state.equipped[0] = { uid: 'bad', defId: '30003' } as never;
    expect(normalizeEquipped(state)).toBe(1);
    expect(state.equipped[0]).toBeNull();
    expect(state.bag.map((i) => i.uid)).toEqual(['bad']); // 挪回背包，不静默丢弃
  });

  it('收藏品是 1x1、不可装备，并且带卖价（设计 5.1）', () => {
    registerItemDefs([{ id: '41201', name: '达芙妮月桂叶', item_type: '收藏品', quality: '绿', sell_price: 15 }]);
    const def = itemDef('41201');
    expect(def.cols).toBe(1);
    expect(def.rows).toBe(1);
    expect(def.equip).toBeNull();
    expect(def.sellPrice).toBe(15);
    expect(def.art).toBe('treasure:green');
    const state = createInventoryState(0);
    expect(addToBag(state, 'coin-1', '41201')).not.toBeNull();
    expect(equipItem(state, 'coin-1', 0)).toBe(false);
  });

  it('收藏品按 item.xlsx 注入占格与介绍，不再一律 1x1', () => {
    registerItemDefs([{
      id: '47601', name: '卡俄斯原初之卵', item_type: '收藏品', quality: '暗金',
      sell_price: 7275, cols: 3, rows: 4, desc: '万物之前那枚卵。', lore: '起初只有混沌。',
    }]);
    const def = itemDef('47601');
    expect([def.cols, def.rows]).toEqual([3, 4]);
    expect(def.equip).toBeNull();
    expect(def.desc).toBe('万物之前那枚卵。');
    expect(def.lore).toBe('起初只有混沌。');
  });

  it('runInventoryFrom / bringBack both normalize a corrupted loadout', () => {
    registerItemDefs([{ id: '30002', name: '红药', item_type: '消耗品' }]);
    const loadout = {
      bag: [],
      equipped: [{ uid: 'bad', defId: '30002' }, null, null, null, null, null, null, null, null, null],
      activeWeaponSlot: 0 as const,
    };
    const run = runInventoryFrom(loadout);
    expect(run.equipped[0]).toBeNull();
    expect(run.bag).toHaveLength(1);

    const lobby = createInventoryState(0);
    bringBack(lobby, loadout);
    expect(lobby.equipped[0]).toBeNull();
    expect(lobby.bag).toHaveLength(1);
  });
});
