/**
 * 收藏品卖出（设计 5.1）—— 只测规则：
 * 白名单 = `item.xlsx` 里 item_type 为收藏品的行、三个容器都能卖、
 * 非收藏品一件不动、卖两次第二次是 0。
 */

import { describe, expect, it } from 'vitest';
import { item as ITEM_ROWS } from '../../resource/generated/item.ts';
import { priceOf, sellTreasure, treasureCount, type TreasureHold } from '../trade.ts';

/** 手搭一份三容器状态（不走 addToBag，避免依赖物品目录注册）。 */
function hold(): TreasureHold & { all: { defId: string }[] } {
  const bag = [{ defId: '41101' }, { defId: '10001' }, { defId: '41201' }];
  const stash = [{ defId: '41301' }, { defId: '30002' }];
  const safe = [{ defId: '41101' }];
  return {
    bag, stash, safe,
    get all() { return [...bag, ...stash, ...safe]; },
  };
}

describe('priceOf', () => {
  it('只认表里的 id，表外一律 0（武器 / 药不能卖）', () => {
    expect(priceOf(ITEM_ROWS, '41101')).toBeGreaterThan(0);
    expect(priceOf(ITEM_ROWS, '10001')).toBe(0);
    expect(priceOf(ITEM_ROWS, '30002')).toBe(0);
    expect(priceOf(ITEM_ROWS, 'not_an_item')).toBe(0);
  });
});

describe('sellTreasure', () => {
  it('三个容器都卖，非收藏品一件不动', () => {
    const state = hold();
    const result = sellTreasure(state, ITEM_ROWS);
    // 背包 41101 + 41201、仓库 41301、保险格 41101
    expect(result.lines.map((l) => l.id).sort()).toEqual(['41101', '41201', '41301']);
    expect(result.gold).toBe(
      priceOf(ITEM_ROWS, '41101') * 2 + priceOf(ITEM_ROWS, '41201') + priceOf(ITEM_ROWS, '41301'),
    );
    expect(state.bag.map((i) => i.defId)).toEqual(['10001']);
    expect(state.stash.map((i) => i.defId)).toEqual(['30002']);
    expect(state.safe).toEqual([]);
  });

  it('明细按 id 汇总件数', () => {
    const state = hold();
    const result = sellTreasure(state, ITEM_ROWS);
    const coin = result.lines.find((l) => l.id === '41101')!;
    expect(coin.count).toBe(2);
    expect(coin.gold).toBe(priceOf(ITEM_ROWS, '41101') * 2);
  });

  it('幂等：卖第二次是 0，不会凭空生钱', () => {
    const state = hold();
    sellTreasure(state, ITEM_ROWS);
    const again = sellTreasure(state, ITEM_ROWS);
    expect(again.gold).toBe(0);
    expect(again.lines).toEqual([]);
  });

  it('空背包 / 没有 safe 字段都不炸', () => {
    const bare: TreasureHold = { bag: [], stash: [] };
    expect(sellTreasure(bare, ITEM_ROWS).gold).toBe(0);
    expect(treasureCount(bare, ITEM_ROWS)).toBe(0);
  });

  it('treasureCount 数的是"能卖的件数"，不是格数或总件数', () => {
    const state = hold();
    expect(treasureCount(state, ITEM_ROWS)).toBe(4);
    sellTreasure(state, ITEM_ROWS);
    expect(treasureCount(state, ITEM_ROWS)).toBe(0);
  });

  it('一叠 5 枚铜钱算 5 件、卖 5 倍价（堆叠不能把收入腰斩）', () => {
    const state: TreasureHold = {
      bag: [{ defId: '41101', count: 5 }],
      stash: [],
      safe: [],
    };
    expect(treasureCount(state, ITEM_ROWS)).toBe(5);
    const result = sellTreasure(state, ITEM_ROWS);
    expect(result.gold).toBe(priceOf(ITEM_ROWS, '41101') * 5);
    expect(result.lines[0]!.count).toBe(5);
    expect(state.bag).toEqual([]);
  });
});
