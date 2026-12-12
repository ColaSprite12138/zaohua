import { beforeEach, describe, expect, it } from 'vitest';
import {
  addToBag, bagHasRoomFor, bringBack, canPlace, coveredCells, createInventoryState, findFirstFit,
  fitRotation, footprintOf, loadoutFromRun, placeItem, registerItemDefs,
  runInventoryFrom, safeSpecOf, selectSafe, splitOnDeath, takeIntoRun,
  unlockSafe, type InventoryState,
} from '../inventory.ts';

/**
 * **非正方形物品自动旋转**（2026-12-10 用户拍板）。
 *
 * 用户原话的场景：开了 2×4（2 行 4 列）的保险箱，孙子兵法是 4×2（4 行 2 列），
 * 从背包拖进保险格要自动识别旋转方向并把物品切成旋转后的样子。
 *
 * 守住四件事：判定与绘制同源（footprintOf）、优先保持当前朝向、
 * 朝向跟着物品跨堆 / 进结算载荷、换规格时按旋转后的占地判装得下装不下。
 */

const AUTHORED = [
  { id: 'book', name: '孙子兵法', item_type: '收藏品', quality: '暗金', cols: 2, rows: 4 },
  { id: 'square', name: '方册', item_type: '收藏品', cols: 2, rows: 2 },
  { id: 'potion', name: '红药', item_type: '消耗品' },
];

/** 一个开着 2×4 保险格（4 列 2 行）的存档。 */
function wideSafe(): InventoryState {
  const s = createInventoryState(0);
  expect(unlockSafe(s, { cols: 4, rows: 2 })).toBe(true);
  expect(selectSafe(s, { cols: 4, rows: 2 })).toBe(true);
  return s;
}

/** 把一件物品丢进背包（等价于拾取 / 商店发货）。 */
function inBag(s: InventoryState, uid: string, defId: string): void {
  expect(addToBag(s, uid, defId)).not.toBeNull();
}

describe('footprintOf：判定与绘制的唯一占地口径', () => {
  beforeEach(() => { registerItemDefs(AUTHORED); });

  it('旋转把行列对调，正方形不产生朝向', () => {
    expect(footprintOf({ defId: 'book' })).toEqual({ cols: 2, rows: 4 });
    expect(footprintOf({ defId: 'book', rotated: true })).toEqual({ cols: 4, rows: 2 });
    expect(footprintOf({ defId: 'square', rotated: true })).toEqual({ cols: 2, rows: 2 });
    expect(footprintOf({ defId: 'potion', rotated: true })).toEqual({ cols: 1, rows: 1 });
  });
});

describe('拖放自动识别旋转方向', () => {
  beforeEach(() => { registerItemDefs(AUTHORED); });

  it('4×2 的孙子兵法拖进 2×4 保险格：自动转 90° 并按 4 列 2 行占格', () => {
    const s = wideSafe();
    inBag(s, 'book-a', 'book');
    // 原朝向（2 列 4 行）在只有 2 行的保险格里放不下，旋转后 4 列 2 行正好铺满。
    expect(canPlace(s, 'safe', 'book', 0, 0)).toBe(false);
    expect(canPlace(s, 'safe', 'book', 0, 0, undefined, true)).toBe(true);
    expect(fitRotation(s, 'safe', s.bag[0]!, 0, 0, 'book-a')).toBe(true);
    expect(placeItem(s, 'book-a', 'safe', 0, 0)).toBe(true);
    const placed = s.safe[0]!;
    expect(placed).toMatchObject({ uid: 'book-a', col: 0, row: 0, rotated: true });
    expect(s.bag).toEqual([]);
    // V 层高亮与判定同源：4 列 × 2 行 = 8 格，铺满整个保险格。
    const cells = coveredCells(placed);
    expect(cells).toHaveLength(8);
    expect(new Set(cells.map((c) => `${c.col},${c.row}`)))
      .toEqual(new Set(['0,0', '1,0', '2,0', '3,0', '0,1', '1,1', '2,1', '3,1']));
    // 已有的旋转物品也会挡住别的物品（不会按原尺寸只挡 2 列）。
    expect(canPlace(s, 'safe', 'potion', 3, 1)).toBe(false);
    expect(canPlace(s, 'safe', 'potion', 0, 0, 'book-a')).toBe(true); // 忽略自己
  });

  it('优先保持当前朝向；只在当前朝向真的放不下时才转回来', () => {
    const s = wideSafe();
    inBag(s, 'book-a', 'book');
    expect(placeItem(s, 'book-a', 'stash', 5, 5)).toBe(true);
    expect(s.stash[0]!.rotated).toBeUndefined(); // 仓库 16×30，原朝向随便放
    expect(placeItem(s, 'book-a', 'stash', 8, 8)).toBe(true);
    expect(s.stash[0]!.rotated).toBeUndefined(); // 同一容器内挪也不乱转
    expect(placeItem(s, 'book-a', 'safe', 0, 0)).toBe(true);
    expect(s.safe[0]!.rotated).toBe(true);
    expect(placeItem(s, 'book-a', 'bag', 0, 0)).toBe(true);
    expect(s.bag[0]!.rotated).toBe(true); // 当前朝向（4 列 2 行）在背包里也放得下 ⇒ 不乱翻

    // 用两瓶药占住第 4 列：旋转后的 4×2 放不下，原朝向 2×4 放得下 ⇒ 转回来。
    expect(placeItem(s, 'book-a', 'safe', 0, 0)).toBe(true);
    for (const uid of ['p1', 'p2']) inBag(s, uid, 'potion');
    expect(placeItem(s, 'p1', 'bag', 3, 0)).toBe(true);
    expect(placeItem(s, 'p2', 'bag', 3, 1)).toBe(true);
    expect(fitRotation(s, 'bag', s.safe[0]!, 0, 0, 'book-a')).toBe(false);
    expect(placeItem(s, 'book-a', 'bag', 0, 0)).toBe(true);
    const book = s.bag.find((i) => i.uid === 'book-a')!;
    expect(book.rotated).toBeUndefined();
    expect(coveredCells(book)).toHaveLength(8);
    expect(new Set(coveredCells(book).map((c) => `${c.col},${c.row}`)))
      .toEqual(new Set(['0,0', '1,0', '0,1', '1,1', '0,2', '1,2', '0,3', '1,3']));
  });

  it('正方形 / 两个朝向都放不下时不写朝向、状态一点不动', () => {
    const s = wideSafe();
    inBag(s, 'sq', 'square');
    expect(placeItem(s, 'sq', 'safe', 0, 0)).toBe(true);
    expect(s.safe[0]!.rotated).toBeUndefined();
    expect(coveredCells(s.safe[0]!)).toHaveLength(4);
    inBag(s, 'p', 'potion');
    expect(placeItem(s, 'p', 'safe', 0, 0)).toBe(false); // 被 2×2 方册占住
    expect(s.bag.map((i) => i.uid)).toEqual(['p']);
    expect(s.safe.map((i) => i.uid)).toEqual(['sq']);
    expect(fitRotation(s, 'safe', s.bag[0]!, 0, 0, 'p')).toBeNull();
  });

  it('判定是确定性的：两份独立状态、同一条命令推出同一个朝向', () => {
    const a = wideSafe();
    const b = wideSafe();
    for (const s of [a, b]) { inBag(s, 'book-a', 'book'); }
    expect(fitRotation(a, 'safe', a.bag[0]!, 0, 0, 'book-a'))
      .toBe(fitRotation(b, 'safe', b.bag[0]!, 0, 0, 'book-a'));
    expect(placeItem(a, 'book-a', 'safe', 0, 0)).toBe(placeItem(b, 'book-a', 'safe', 0, 0));
    expect(a.safe).toEqual(b.safe);
  });
});

describe('朝向参与换规格与自动找格', () => {
  beforeEach(() => { registerItemDefs(AUTHORED); });

  it('缩规格按旋转后的占地判，装不下就拒绝', () => {
    const s = wideSafe();
    inBag(s, 'book-a', 'book');
    expect(placeItem(s, 'book-a', 'safe', 0, 0)).toBe(true);
    expect(unlockSafe(s, { cols: 3, rows: 3 })).toBe(true);
    // 旋转后占 4 列，3×3（3 列 3 行）装不下；原朝向是 4 行，更装不下。
    expect(selectSafe(s, { cols: 3, rows: 3 })).toBe(false);
    expect(selectSafe(s, { cols: 4, rows: 2 })).toBe(true);
    expect(safeSpecOf(s)).toEqual({ cols: 4, rows: 2 });
  });

  it('findFirstFit 带朝向时按旋转后的尺寸找位置', () => {
    const s = createInventoryState(0);
    inBag(s, 'book-a', 'book');
    expect(placeItem(s, 'book-a', 'stash', 0, 0)).toBe(true);
    s.stash[0] = { ...s.stash[0]!, rotated: true };
    const spot = findFirstFit(s, 'book', undefined, ['stash'], true);
    expect(spot).toEqual({ container: 'stash', col: 4, row: 0 });
    expect(canPlace(s, 'stash', 'book', spot!.col, spot!.row, undefined, true)).toBe(true);
  });
});

describe('自动入包（拾取 / 商店）也认旋转', () => {
  beforeEach(() => { registerItemDefs(AUTHORED); });

  /** 用 1×1 的药占满背包某一整行，造出只想让旋转朝向通过的形状。 */
  function blockRow(s: InventoryState, row: number): void {
    for (let col = 0; col < 8; col += 1) {
      const uid = `blocker-${row}-${col}`;
      inBag(s, uid, 'potion');
      expect(placeItem(s, uid, 'bag', col, row)).toBe(true);
    }
  }

  it('原朝向放不下、旋转后放得下时照常入包，并把朝向写进物品', () => {
    const s = createInventoryState(0);
    blockRow(s, 2); // 空白被切成 8×2 与 8×3 两块，2 列 4 行的书竖着塞不进
    expect(findFirstFit(s, 'book', undefined, ['bag'])).toBeNull();
    expect(findFirstFit(s, 'book', undefined, ['bag'], true)).toEqual({ container: 'bag', col: 0, row: 0 });

    const placed = addToBag(s, 'picked', 'book');
    expect(placed).not.toBeNull();
    expect(placed).toMatchObject({ uid: 'picked', col: 0, row: 0, rotated: true });
    expect(footprintOf(placed!)).toEqual({ cols: 4, rows: 2 });
    expect(coveredCells(placed!)).toHaveLength(8);
    // 旋转后的东西按旋转后的占地挡住邻居（判定与绘制同源）。
    expect(canPlace(s, 'bag', 'potion', 3, 1)).toBe(false);
    // 上半块还剩 (4,0) 起 4 列 2 行：第二本仍能旋转入包，商店预检同口径。
    expect(bagHasRoomFor(s, 'book')).toBe(true);
    expect(addToBag(s, 'picked-2', 'book'))
      .toMatchObject({ uid: 'picked-2', col: 4, row: 0, rotated: true });
  });

  it('两个朝向都放不下时仍返回 null，状态一格不动', () => {
    const s = createInventoryState(0);
    for (const row of [1, 3, 5]) blockRow(s, row);
    const before = JSON.stringify(s.bag);
    expect(findFirstFit(s, 'book', undefined, ['bag'])).toBeNull();
    expect(findFirstFit(s, 'book', undefined, ['bag'], true)).toBeNull();
    expect(addToBag(s, 'picked', 'book')).toBeNull();
    expect(JSON.stringify(s.bag)).toBe(before);
  });
});

describe('朝向跨堆 / 跨局不丢', () => {
  beforeEach(() => { registerItemDefs(AUTHORED); });

  it('出征 → 局内 → 撤离 / 阵亡，rotated 一路跟着物品', () => {
    const lobby = wideSafe();
    inBag(lobby, 'book-a', 'book');
    expect(placeItem(lobby, 'book-a', 'safe', 0, 0)).toBe(true);
    const loadout = takeIntoRun(lobby);
    expect(loadout.safe?.[0]!.rotated).toBe(true);
    const run = runInventoryFrom(loadout);
    expect(run.safe[0]!.rotated).toBe(true);
    expect(coveredCells(run.safe[0]!)).toHaveLength(8);
    expect(loadoutFromRun(run).safe?.[0]!.rotated).toBe(true);
    expect(splitOnDeath(run).kept.safe?.[0]!.rotated).toBe(true);
    bringBack(lobby, loadoutFromRun(run));
    expect(lobby.safe[0]!.rotated).toBe(true);
  });
});
