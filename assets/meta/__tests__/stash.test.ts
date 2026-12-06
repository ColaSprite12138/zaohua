import { describe, expect, it } from 'vitest';
import { stash } from '../../resource/generated/stash.ts';
import {
  buyStashUnlock,
  canAffordUnlock,
  unlockLabel,
  unlockPrice,
  unlockRow,
  type StashRow,
} from '../stash.ts';
import {
  STASH_PAGES,
  activeStashOf,
  canPlace,
  createInventoryState,
  normalizeContainers,
  selectStash,
  stashPagesOf,
  unlockedStashesOf,
  unlockNextStash,
  type InventoryState,
} from '../inventory.ts';
import { sellTreasure } from '../trade.ts';

const ROWS: readonly StashRow[] = stash.map((r) => ({ ...r }));

/** 读档 / 云档都是纯 JSON 深拷贝：`stash` 与 `stashes[i]` 的引用必然断开。 */
function roundTrip(state: InventoryState): InventoryState {
  const copy = JSON.parse(JSON.stringify(state)) as InventoryState;
  normalizeContainers(copy);
  return copy;
}

describe('仓库解锁价目表（tables/stash.xlsx）', () => {
  it('只配第 2 / 3 号，价格是 100000 / 500000', () => {
    expect(ROWS.map((r) => r.slot)).toEqual([2, 3]);
    expect(unlockPrice(ROWS, 2)).toBe(100000);
    expect(unlockPrice(ROWS, 3)).toBe(500000);
    expect(unlockPrice(ROWS, 1)).toBe(0); // 1 号默认解锁，表里没有这一档
    expect(unlockRow(ROWS, 99)).toBeNull();
    expect(unlockLabel(ROWS[0]!)).toMatch(/100000 金/);
  });

  it('先看钱、再看解锁回调，失败一分钱不扣', () => {
    const poor = { gold: 99999 };
    expect(buyStashUnlock(ROWS, poor, 2, () => true)).toBe('poor');
    expect(poor.gold).toBe(99999);
    const refused = { gold: 100000 };
    expect(buyStashUnlock(ROWS, refused, 2, () => false)).toBe('maxed');
    expect(refused.gold).toBe(100000);
    expect(buyStashUnlock(ROWS, { gold: 100000 }, 1, () => true)).toBe('noPrice');
    const ok = { gold: 120000 };
    expect(canAffordUnlock(ROWS, 2, ok.gold)).toBe(true);
    expect(buyStashUnlock(ROWS, ok, 2, () => true)).toBe('bought');
    expect(ok.gold).toBe(20000);
  });
});

describe('三个仓库的状态规则', () => {
  it('新开局只有 1 号解锁并选中，`stash` 是那一页的同一引用', () => {
    const s = createInventoryState(2);
    expect(STASH_PAGES).toBe(3);
    expect(unlockedStashesOf(s)).toBe(1);
    expect(activeStashOf(s)).toBe(0);
    expect(s.stashes).toHaveLength(3);
    expect(s.stash).toBe(s.stashes![0]);
    expect(stashPagesOf(s)).toEqual([s.stash]);
    expect(s.stash).toHaveLength(2);
  });

  it('老存档只有 `stash`：那一份东西留在 1 号，补齐三页并重绑引用', () => {
    const old = { ...createInventoryState(), stashes: undefined, activeStash: undefined, unlockedStashes: undefined };
    old.stash.push({ uid: 'legacy', defId: 'longsword', container: 'stash', col: 0, row: 0 });
    normalizeContainers(old);
    expect(old.stashes).toHaveLength(3);
    expect(old.stashes![0]).toHaveLength(1);
    expect(old.stash).toBe(old.stashes![0]);
    expect(old.stash[0]!.uid).toBe('legacy');
    expect(unlockedStashesOf(old)).toBe(1);
  });

  it('乱写的选中页 / 解锁数一律回落到合法值', () => {
    const s = createInventoryState();
    s.activeStash = 99;
    s.unlockedStashes = 0;
    normalizeContainers(s);
    expect(activeStashOf(s)).toBe(0);
    expect(unlockedStashesOf(s)).toBe(1);
    s.activeStash = -1;
    s.unlockedStashes = 42;
    normalizeContainers(s);
    expect(unlockedStashesOf(s)).toBe(3);
    expect(activeStashOf(s)).toBe(0);
  });

  it('只能顺次解锁下一页，不许跳级 / 重复付款', () => {
    const s = createInventoryState();
    expect(unlockNextStash(s, 2)).toBe(false);
    expect(unlockNextStash(s, 1)).toBe(true);
    expect(unlockedStashesOf(s)).toBe(2);
    expect(unlockNextStash(s, 1)).toBe(false);
    expect(unlockNextStash(s, 3)).toBe(false);
    expect(unlockNextStash(s, 2)).toBe(true);
    expect(unlockedStashesOf(s)).toBe(3);
    expect(unlockNextStash(s, 3)).toBe(false);
  });

  it('只切已解锁页；各页互不串货，格子各自独立', () => {
    const s = createInventoryState();
    expect(selectStash(s, 1)).toBe(false);
    unlockNextStash(s, 1);
    expect(selectStash(s, 1)).toBe(true);
    expect(s.stash).toBe(s.stashes![1]);
    expect(canPlace(s, 'stash', 'longsword', 0, 0)).toBe(true);
    s.stash.push({ uid: 'page-2', defId: 'longsword', container: 'stash', col: 0, row: 0 });
    expect(canPlace(s, 'stash', 'longsword', 0, 0)).toBe(false);
    selectStash(s, 0);
    expect(canPlace(s, 'stash', 'longsword', 0, 0)).toBe(true);
    expect(s.stash).toHaveLength(0);
    expect(stashPagesOf(s)).toEqual([s.stashes![0], s.stashes![1]]);
  });

  it('读档深拷贝断开别名后重绑，解锁数与当前页都不丢', () => {
    const s = createInventoryState();
    unlockNextStash(s, 1);
    selectStash(s, 1);
    s.stash.push({ uid: 'kept', defId: 'longsword', container: 'stash', col: 0, row: 0 });
    const back = roundTrip(s);
    expect(back.stash).toBe(back.stashes![1]);
    expect(back.stash[0]!.uid).toBe('kept');
    expect(unlockedStashesOf(back)).toBe(2);
    expect(activeStashOf(back)).toBe(1);
  });
});

describe('卖出扫全部已解锁仓库页', () => {
  it('`stashPages` 传原数组引用，跨页 splice 真的删到状态上', () => {
    const s = createInventoryState();
    unlockNextStash(s, 1);
    selectStash(s, 1);
    s.stash.push({ uid: 'coin', defId: '41101', container: 'stash', col: 0, row: 0 });
    selectStash(s, 0);
    const hold = { ...s, stashPages: stashPagesOf(s) };
    const result = sellTreasure(hold, [{ id: '41101', item_type: '收藏品', sell_price: 100 }]);
    expect(result.gold).toBe(100);
    expect(s.stashes![1]).toHaveLength(0);
  });
});
