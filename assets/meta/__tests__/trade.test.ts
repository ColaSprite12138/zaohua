/**
 * 收藏品卖出（设计 5.1）—— 只测规则：
 * 白名单 = `item.xlsx` 里 item_type 为收藏品的行、三个容器都能卖、
 * 非收藏品一件不动、卖两次第二次是 0。
 */

import { describe, expect, it } from 'vitest';
import { item as ITEM_ROWS } from '../../resource/generated/item.ts';
import {
  priceOf, sellTreasure, treasureCount, unitPriceOf, canSellUnit, qualityRank,
  previewStashSale, sellStashBelow, QUALITY_ORDER, type TreasureHold,
} from '../trade.ts';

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

describe('单件出售与一键卖出（2026-12-09 用户拍板）', () => {
  it('unitPriceOf：收藏品 / 武器 / 护甲 + 弓箭 / 药水 / 锉刀都能卖，价读 sell_price', () => {
    const rowPrice = (id: string) => ITEM_ROWS.find((r) => r.id === id)!.sell_price;
    expect(unitPriceOf(ITEM_ROWS, '41101')).toBe(priceOf(ITEM_ROWS, '41101'));
    expect(unitPriceOf(ITEM_ROWS, '10001')).toBe(rowPrice('10001'));
    expect(unitPriceOf(ITEM_ROWS, '51001')).toBe(rowPrice('51001'));
    // 2026-12-10：弹药（弓箭）、消耗品（红蓝药 / 三档六品质维修锉刀）也能单件出售。
    for (const id of ['30001', '30002', '30003', '30004', '30012', '30021']) {
      expect(unitPriceOf(ITEM_ROWS, id), id).toBe(rowPrice(id));
      expect(unitPriceOf(ITEM_ROWS, id), id).toBeGreaterThan(0);
    }
    expect(unitPriceOf(ITEM_ROWS, 'not_an_item')).toBe(0);
    // 一键卖出仍只认收藏品：补给的 priceOf 必须是 0，否则会被一键清掉。
    expect(priceOf(ITEM_ROWS, '30001')).toBe(0);
    expect(priceOf(ITEM_ROWS, '30002')).toBe(0);
    expect(priceOf(ITEM_ROWS, '30021')).toBe(0);
  });

  it('0 价白武器仍可单件出售（清仓出口），表外 / 非白名单 / 缺价一律不可卖', () => {
    for (const id of ['10001', '20001', '60001']) {
      expect(canSellUnit(ITEM_ROWS, id), id).toBe(true);
      expect(unitPriceOf(ITEM_ROWS, id), id).toBe(0);
      // 一键卖出只收收藏品，0 价白武器不能被批量清掉。
      expect(priceOf(ITEM_ROWS, id), id).toBe(0);
    }
    expect(canSellUnit(ITEM_ROWS, '41101')).toBe(true);
    expect(canSellUnit(ITEM_ROWS, 'not_an_item')).toBe(false);
    expect(canSellUnit([{ id: 'x', item_type: '未知类型', sell_price: 0 }], 'x')).toBe(false);
    expect(canSellUnit([{ id: 'x', item_type: '武器' }], 'x')).toBe(false);
  });

  it('qualityRank 六档连续，未知品质 = -1', () => {
    expect(QUALITY_ORDER).toEqual(['白', '绿', '蓝', '紫', '橙', '暗金']);
    expect(QUALITY_ORDER.map((q) => qualityRank(q))).toEqual([0, 1, 2, 3, 4, 5]);
    expect(qualityRank(undefined)).toBe(-1);
  });

  it('一键卖出：只当前页、只收藏品、品质严格低于阈值，预览与实际同源', () => {
    // 41101 白 / 41201 绿 / 41301 蓝 / 41401 紫；10001 是白武器、30002 是白药。
    const state: TreasureHold = {
      bag: [{ defId: '41101' }, { defId: '10001' }],
      safe: [{ defId: '41301' }],
      stash: [
        { defId: '41101' }, { defId: '41201' }, { defId: '41301' },
        { defId: '41401' }, { defId: '10001' }, { defId: '30002' },
      ],
    };
    const preview = previewStashSale(state, ITEM_ROWS, '蓝');
    expect(preview.lines.map((l) => l.id)).toEqual(['41101', '41201']);
    expect(preview.gold).toBe(priceOf(ITEM_ROWS, '41101') + priceOf(ITEM_ROWS, '41201'));
    // 预览绝不改状态。
    expect(state.stash).toHaveLength(6);
    const result = sellStashBelow(state, ITEM_ROWS, '蓝');
    expect(result).toEqual(preview);
    expect(state.stash.map((i) => i.defId))
      .toEqual(['41301', '41401', '10001', '30002']);
    // 背包 / 保险格 / 装备一律不动。
    expect(state.bag.map((i) => i.defId)).toEqual(['41101', '10001']);
    expect(state.safe!.map((i) => i.defId)).toEqual(['41301']);
    expect(sellStashBelow(state, ITEM_ROWS, '蓝').gold).toBe(0);
  });

  it('未知阈值 / 目录行缺 quality 都不卖，暗金档位能卖到橙', () => {
    const state: TreasureHold = { bag: [], safe: [], stash: [{ defId: '41101' }, { defId: '41501' }] };
    expect(previewStashSale(state, ITEM_ROWS, '不存在').gold).toBe(0);
    expect(previewStashSale(state, [{ id: '41101', item_type: '收藏品', sell_price: 6 }], '蓝').gold).toBe(0);
    expect(sellStashBelow(state, ITEM_ROWS, '暗金').lines.map((l) => l.id)).toEqual(['41101', '41501']);
  });
});
