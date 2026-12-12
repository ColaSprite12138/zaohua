import { describe, expect, it } from 'vitest';
import {
  SHOP_ALL_CATEGORY,
  SHOP_CATEGORIES,
  SHOP_FILTERS,
  STARTING_GOLD,
  buyCapacity,
  buyItem,
  canAfford,
  capacityOffers,
  capacityOf,
  filterOffers,
  isLocked,
  offerLabel,
  offerStatus,
  shopPriceOf,
  type OwnedCapacity,
  type ShopRow,
} from '../shop.ts';
import { shop } from '../../resource/generated/shop.ts';

/**
 * 商店（设计 5.2 的金币出口；2026-12-10 容器扩容改成各自独立解锁）。
 *
 * 守的是**顺序**而不是数字：先看钱 → 再看能不能放/能不能解锁 → 最后才扣钱。
 * 价目本身来自 `tables/shop.xlsx`，这里只用生成物当夹具，绝不写死价格。
 */

const ROWS: readonly ShopRow[] = shop.map((r) => ({ ...r }));
// 「钱足够」夹具统一 200_000：价目表最贵一档（保险格 3×3 / 2×4）是 100000，
// 这个数保证任意单档都买得起，断言仍走 shopPriceOf() 动态取价，不写死价格。
const POTION = ROWS.find((r) => r.id === 'potion_hp')!;
const SAFE22 = ROWS.find((r) => r.id === 'safe_2x2')!;
const SAFE24 = ROWS.find((r) => r.id === 'safe_2x4')!;
const BAG10 = ROWS.find((r) => r.id === 'bag_10x6')!;
const BAG12 = ROWS.find((r) => r.id === 'bag_12x6')!;

/** 新号：只赠送 1×2 保险格（2 列 1 行）、6×8 背包（8 列 6 行）。 */
function freshOwned(): OwnedCapacity {
  return { safes: [{ cols: 1, rows: 2 }], bag: { cols: 8, rows: 6 } };
}

describe('价目表（生成物）', () => {
  it('has potions, four safe specs and two bag tiers', () => {
    expect(ROWS.length).toBeGreaterThan(0);
    expect(ROWS.some((r) => r.kind === 'potion')).toBe(true);
    expect(capacityOffers(ROWS).filter((r) => r.kind === 'safe').map(capacityOf))
      .toEqual([{ cols: 2, rows: 2 }, { cols: 3, rows: 2 }, { cols: 3, rows: 3 }, { cols: 4, rows: 2 }]);
    expect(capacityOffers(ROWS).filter((r) => r.kind === 'bag').map(capacityOf))
      .toEqual([{ cols: 10, rows: 6 }, { cols: 12, rows: 6 }]);
    // 2026-12-12：三把白武器显式 0 价（免费领取）；锁定行没有价格，其余每行都必须有价。
    // 漏填价格仍被 canAfford 挡住：只有表里显式填的有限数 >= 0 才认。
    const FREE_WEAPONS = ['sword_white', 'bow_white', 'staff_white'];
    for (const row of ROWS) {
      if (isLocked(row)) continue;
      if (FREE_WEAPONS.includes(row.id)) expect(shopPriceOf(row)).toBe(0);
      else expect(shopPriceOf(row), row.id).toBeGreaterThan(0);
    }
    expect(ROWS.some((r) => r.id === 'potion_hp5' || r.id === 'potion_mp5')).toBe(false);
  });

  it('orange / dark-gold equipment is display-only, never purchasable', () => {
    const locked = ROWS.filter(isLocked);
    expect(locked.length).toBe(22); // 19 件橙装 + 3 件暗金武器
    for (const row of locked) {
      expect(row.kind).toBe('item');
      expect(['武器', '防具']).toContain(row.category);
      expect(shopPriceOf(row)).toBe(0);
      expect(offerStatus(row, ROWS, 200_000, freshOwned())).toBe('locked');
      expect(offerLabel(row)).toBe(row.name);
    }
    const wallet = { gold: 200_000 };
    expect(buyItem(locked[0]!, wallet, () => true)).toBe('locked');
    expect(buyCapacity(locked[0]!, wallet, freshOwned(), () => true)).toBe('locked');
    expect(wallet.gold).toBe(200_000);
  });

  it('labels the bundle size, not just the name', () => {
    const bundle = ROWS.find((r) => r.qty > 1 && r.kind === 'potion');
    if (bundle) expect(offerLabel(bundle)).toMatch(/×\d/);
  });

  it('sells arrows and the three white-tier weapons by authored item id', () => {
    const offers = [
      ['arrow_10', '30001', 10, 40],
      ['sword_white', '10001', 1, 0],
      ['bow_white', '20001', 1, 0],
      ['staff_white', '60001', 1, 0],
    ] as const;
    for (const [id, itemId, qty, price] of offers) {
      const row = ROWS.find((r) => r.id === id);
      expect(row).toBeDefined();
      expect(row!.kind).toBe('item');
      expect(row!.item_id).toBe(itemId);
      expect(row!.qty).toBe(qty);
      expect(shopPriceOf(row!)).toBe(price);
    }
    expect(offerLabel(ROWS.find((r) => r.id === 'arrow_10')!)).toMatch(/×10/);
  });
});

describe('筛选分类（单选 + 全部）', () => {
  it('全部 is the first button; every offer belongs to one of the five categories', () => {
    expect(SHOP_ALL_CATEGORY).toBe('全部');
    expect([...SHOP_CATEGORIES]).toEqual(['武器', '防具', '消耗品', '背包', '保险格']);
    expect([...SHOP_FILTERS]).toEqual([SHOP_ALL_CATEGORY, ...SHOP_CATEGORIES]);
    for (const row of ROWS) expect([...SHOP_CATEGORIES]).toContain(row.category);
    for (const cat of SHOP_CATEGORIES) expect(ROWS.some((r) => r.category === cat)).toBe(true);
  });

  it('全部 shows all offers; one category shows only that category, in table order', () => {
    expect(filterOffers(ROWS, SHOP_ALL_CATEGORY).map((r) => r.id))
      .toEqual(ROWS.map((r) => r.id));
    // 规则没加载时页面传空值，同样显示全部，不把商品清空。
    expect(filterOffers(ROWS, '').map((r) => r.id)).toEqual(ROWS.map((r) => r.id));
    for (const cat of SHOP_CATEGORIES) {
      const got = filterOffers(ROWS, cat);
      expect(got.length).toBeGreaterThan(0);
      expect(got.length).toBeLessThan(ROWS.length);
      for (const r of got) expect(r.category).toBe(cat);
      expect(got.map((r) => r.id))
        .toEqual(ROWS.filter((r) => r.category === cat).map((r) => r.id));
    }
  });
});

describe('状态判断', () => {
  it('poor when the wallet is short', () => {
    expect(canAfford(POTION, shopPriceOf(POTION) - 1)).toBe(false);
    expect(canAfford(POTION, shopPriceOf(POTION))).toBe(true);
    expect(offerStatus(POTION, ROWS, 0, freshOwned())).toBe('poor');
    expect(offerStatus(POTION, ROWS, STARTING_GOLD, freshOwned())).toBe('ok');
  });

  it('capacity offers are independent, owned ones are maxed', () => {
    const owned = freshOwned();
    // 不按顺序：贵的那档先买也能买，不必先解锁便宜的。
    expect(offerStatus(SAFE24, ROWS, 200_000, owned)).toBe('ok');
    expect(offerStatus(SAFE22, ROWS, 0, owned)).toBe('poor');
    expect(offerStatus(BAG12, ROWS, 200_000, owned)).toBe('ok');
    const bought: OwnedCapacity = {
      safes: [...owned.safes, { cols: 4, rows: 2 }],
      bag: { cols: 12, rows: 6 },
    };
    expect(offerStatus(SAFE24, ROWS, 200_000, bought)).toBe('maxed');
    expect(offerStatus(BAG10, ROWS, 200_000, bought)).toBe('maxed'); // 已有更大背包
    expect(offerStatus(BAG12, ROWS, 200_000, bought)).toBe('maxed');
    expect(offerStatus(SAFE22, ROWS, 200_000, bought)).toBe('ok');
  });
});

describe('买东西的顺序', () => {
  it('deducts exactly the price after the item lands', () => {
    const wallet = { gold: 500 };
    const out = buyItem(POTION, wallet, () => true);
    expect(out).toBe('bought');
    expect(wallet.gold).toBe(500 - shopPriceOf(POTION));
  });

  it('a full bag costs nothing (no "paid but nothing arrived")', () => {
    const wallet = { gold: 500 };
    const out = buyItem(POTION, wallet, () => false);
    expect(out).toBe('full');
    expect(wallet.gold).toBe(500);
  });

  it('a short wallet does not even try to put the item in', () => {
    const wallet = { gold: 0 };
    let touched = false;
    const out = buyItem(POTION, wallet, () => { touched = true; return true; });
    expect(out).toBe('poor');
    expect(touched).toBe(false);
  });

  it('kind=item offers buy through the same order as potions', () => {
    const weapon = ROWS.find((r) => r.id === 'sword_white')!;
    const arrows = ROWS.find((r) => r.id === 'arrow_10')!;
    expect(offerStatus(weapon, ROWS, shopPriceOf(weapon), freshOwned())).toBe('ok');
    // 白武器 0 价可免费领取；「钱不够判 poor」的覆盖交给正价的弓箭。
    expect(offerStatus(weapon, ROWS, 0, freshOwned())).toBe('ok');
    expect(offerStatus(arrows, ROWS, 0, freshOwned())).toBe('poor');
    const wallet = { gold: shopPriceOf(weapon) + shopPriceOf(arrows) };
    expect(buyItem(weapon, wallet, () => true)).toBe('bought');
    expect(buyItem(arrows, wallet, () => true)).toBe('bought');
    expect(wallet.gold).toBe(0);
    const full = { gold: 500 };
    expect(buyItem(weapon, full, () => false)).toBe('full');
    expect(full.gold).toBe(500);
  });

  it('explicit 0 price is a free claim; a blank price is never free (2026-12-12)', () => {
    const weapon = ROWS.find((r) => r.id === 'sword_white')!;
    const wallet = { gold: 0 };
    expect(canAfford(weapon, 0)).toBe(true);
    expect(offerStatus(weapon, ROWS, 0, freshOwned())).toBe('ok');
    expect(offerLabel(weapon)).toContain('0 金');
    expect(buyItem(weapon, wallet, () => true)).toBe('bought');
    expect(wallet.gold).toBe(0);
    const blank = { ...weapon, price: Number.NaN };
    expect(canAfford(blank, 999_999)).toBe(false);
    expect(buyItem(blank, { gold: 999_999 }, () => true)).toBe('poor');
  });

  it('a capacity row never goes through buyItem', () => {
    const wallet = { gold: 200_000 };
    expect(buyItem(SAFE22, wallet, () => true)).toBe('maxed');
    expect(buyItem(BAG10, wallet, () => true)).toBe('maxed');
    expect(wallet.gold).toBe(200_000);
  });
});

describe('容器扩容（各自独立解锁）', () => {
  it('buys any safe spec in any order, once', () => {
    const wallet = { gold: 200_000 };
    let owned: OwnedCapacity = freshOwned();
    const unlock = (size: { cols: number; rows: number }) => {
      if (owned.safes.some((s) => s.cols === size.cols && s.rows === size.rows)) return false;
      owned = { ...owned, safes: [...owned.safes, size] };
      return true;
    };
    expect(buyCapacity(SAFE24, wallet, owned, unlock)).toBe('bought');
    expect(wallet.gold).toBe(200_000 - shopPriceOf(SAFE24));
    expect(buyCapacity(SAFE24, wallet, owned, unlock)).toBe('maxed');
    expect(wallet.gold).toBe(200_000 - shopPriceOf(SAFE24));
    // 另一档仍然可买，没有「下一档」限制。
    expect(buyCapacity(SAFE22, wallet, owned, unlock)).toBe('bought');
  });

  it('a bag tier expands the grid and refuses to shrink / repeat', () => {
    const wallet = { gold: 200_000 };
    let owned: OwnedCapacity = freshOwned();
    const unlock = (size: { cols: number; rows: number }) => {
      if (size.cols * size.rows <= owned.bag.cols * owned.bag.rows) return false;
      owned = { ...owned, bag: { cols: size.cols, rows: size.rows } };
      return true;
    };
    expect(buyCapacity(BAG12, wallet, owned, unlock)).toBe('bought');
    expect(owned.bag).toEqual({ cols: 12, rows: 6 });
    expect(buyCapacity(BAG10, wallet, owned, unlock)).toBe('maxed');
    expect(buyCapacity(BAG12, wallet, owned, unlock)).toBe('maxed');
    expect(wallet.gold).toBe(200_000 - shopPriceOf(BAG12));
  });

  it('a rejected unlock costs nothing', () => {
    const wallet = { gold: 200_000 };
    expect(buyCapacity(SAFE22, wallet, freshOwned(), () => false)).toBe('maxed');
    expect(wallet.gold).toBe(200_000);
  });

  it('cannot unlock capacity with no money', () => {
    const wallet = { gold: 0 };
    expect(buyCapacity(SAFE22, wallet, freshOwned(), () => { throw new Error('should not run'); })).toBe('poor');
  });
});
