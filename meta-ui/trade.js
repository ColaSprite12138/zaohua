/* GENERATED FILE — DO NOT EDIT.
 * Source of truth: assets/meta/trade.ts
 * Regenerate: node scripts/build-meta-ui.mjs
 * Source SHA-256: 5222b19fbe0b01fbc94058101a1d9dab34bd7431a2b818d48d1724a14e1c5a83
 */
(function (root) {
"use strict";
var module = { exports: {} };
var exports = module.exports;
"use strict";
/**
 * META — 收藏品卖出（设计 5.1 / 5.2 的金币入水口）。
 *
 * 设计 5.1 把收藏品定义成**纯换金道具**：不占装备槽、占背包格、不可堆叠，
 * 而且是"极其稀有的收藏品是搜打撤的核心贪婪驱动之一"。所以它不是"另一种货币"，
 * 它就是一件**能卖的东西** —— 玩家得把它带回来，才有钱。
 *
 * PURE LOGIC, zero imports（与 `inventory.ts` / `affix.ts` 同一条规则）：
 * 物品目录由调用方注入（`item.xlsx` 的注入行），这里不写任何数字。
 *
 * 2026-12-09 口径（用户拍板）：卖出分两条独立链路。
 * - **单件出售**：`unitPriceOf` 的白名单是 `收藏品 | 武器 | 护甲`，
 *   点击仓库里的物品弹「出售」按钮时按 `item.xlsx::sell_price` 结算；
 *   **药 / 弹药不在白名单**（背包里的补给不能被一键清掉）。
 * - **一键卖出**：`sellStashBelow` 只收**当前仓库页**的收藏品，且品质**严格低于**
 *   下拉框选的档位；`previewStashSale` 与实际卖出同源，弹框里的金币不是另算一遍。
 *   旧的 `sellTreasure` 保留给历史护栏/调用方，但 UI 不再挂它。
 *
 * 三条不变式：
 * 1. 价格与品质只读注入的目录行，这里不写任何数字。
 * 2. **原地 `splice`**：调用方传进来的是唯一权威状态，重建对象会让页面指向旧空壳。
 * 3. 返回的 `lines` 只用于日志，幂等：卖两次第二次是 0。
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.QUALITY_ORDER = void 0;
exports.qualityRank = qualityRank;
exports.priceOf = priceOf;
exports.unitPriceOf = unitPriceOf;
exports.sellTreasure = sellTreasure;
exports.treasureCount = treasureCount;
exports.previewStashSale = previewStashSale;
exports.sellStashBelow = sellStashBelow;
/** 品质阶梯，顺序即强弱；未知品质 = -1（保守地永远不满足"低于"）。 */
exports.QUALITY_ORDER = ['白', '绿', '蓝', '紫', '橙', '暗金'];
function qualityRank(quality) {
    return exports.QUALITY_ORDER.indexOf(quality ?? '');
}
/**
 * 这一格有几件。**故意和 `inventory.ts::itemCount()` 同一条规则**：本文件零 import
 * 才能被转成独立页脚本，所以读法照着抄一行；两处不一致会让"卖出后金币少了"
 * 这种错永远查不出来（`trade.test.ts` 里钉了 5 件 = 5 倍价）。
 */
function stackCount(item) {
    const n = item.count;
    return Number.isFinite(n) && n >= 1 ? Math.round(n) : 1;
}
/** 容器顺序固定（背包 → 保险格 → 仓库各页），明细顺序才不会跳。 */
function containersOf(hold) {
    const pages = hold.stashPages && hold.stashPages.length > 0 ? hold.stashPages : [hold.stash];
    return [hold.bag, hold.safe ?? [], ...pages];
}
/** 这个 id 的单价；不是收藏品 / 不在目录里 / 无价 = 0（不可卖）。 */
function priceOf(rows, defId) {
    const row = rows.find((r) => r.id === defId);
    if (row === undefined || row.item_type !== '收藏品')
        return 0;
    return Number.isFinite(row.sell_price) && row.sell_price > 0 ? row.sell_price : 0;
}
/** 单件出售的单价。装备（武器 / 护甲）与收藏品能卖，药 / 弹药一律 0。 */
function unitPriceOf(rows, defId) {
    const row = rows.find((r) => r.id === defId);
    if (row === undefined)
        return 0;
    if (row.item_type !== '收藏品' && row.item_type !== '武器' && row.item_type !== '护甲')
        return 0;
    return Number.isFinite(row.sell_price) && row.sell_price > 0 ? row.sell_price : 0;
}
/**
 * 把所有收藏品卖掉，原地删掉它们，返回金币与明细。
 *
 * **原地修改**（`splice`）而不是重新赋值，这样调用方传进来的仍是同一个
 * `InventoryState` 对象 —— 局外只有这一份权威状态，重建对象会让页面的
 * `state` 引用指向旧的空壳。
 */
function sellTreasure(hold, rows) {
    const counts = new Map();
    const containers = containersOf(hold);
    for (const list of containers) {
        for (let i = list.length - 1; i >= 0; i -= 1) {
            const item = list[i];
            if (priceOf(rows, item.defId) <= 0)
                continue;
            // 老存档里一叠 5 件 = 5 件，不是 1 件；否则堆叠态会让金币收入腰斩。
            counts.set(item.defId, (counts.get(item.defId) ?? 0) + stackCount(item));
            list.splice(i, 1);
        }
    }
    const lines = [];
    let gold = 0;
    for (const [id, count] of counts) {
        const value = priceOf(rows, id) * count;
        gold += value;
        lines.push({ id, count, gold: value });
    }
    return { gold, lines };
}
/** 背包里还剩多少**件**能卖的（UI 用它决定按钮是否可点）。堆叠按件数算。 */
function treasureCount(hold, rows) {
    let n = 0;
    for (const list of containersOf(hold)) {
        for (const item of list)
            if (priceOf(rows, item.defId) > 0)
                n += stackCount(item);
    }
    return n;
}
/** 预览与实际卖出的**唯一**筛选口径：收藏品 + 品质严格低于阈值 + 有价。 */
function stashHits(hold, rows, belowQuality) {
    const limit = qualityRank(belowQuality);
    if (limit < 0)
        return [];
    const out = [];
    for (let i = 0; i < hold.stash.length; i += 1) {
        const item = hold.stash[i];
        const row = rows.find((r) => r.id === item.defId);
        if (row === undefined)
            continue;
        const rank = qualityRank(row.quality);
        if (rank < 0 || rank >= limit)
            continue;
        const price = priceOf(rows, item.defId);
        if (price <= 0)
            continue;
        out.push({ index: i, id: item.defId, price, count: stackCount(item) });
    }
    return out;
}
function sumHits(hits) {
    const order = [];
    const byId = new Map();
    for (const hit of hits) {
        if (!byId.has(hit.id)) {
            byId.set(hit.id, { count: 0, gold: 0 });
            order.push(hit.id);
        }
        const acc = byId.get(hit.id);
        acc.count += hit.count;
        acc.gold += hit.price * hit.count;
    }
    const lines = order.map((id) => ({ id, ...byId.get(id) }));
    return { gold: lines.reduce((n, l) => n + l.gold, 0), lines };
}
/** 弹框用的预览：不动状态，金额与 `sellStashBelow` 完全同源。 */
function previewStashSale(hold, rows, belowQuality) {
    return sumHits(stashHits(hold, rows, belowQuality));
}
/** 确认后执行：原地删掉当前仓库页里命中的收藏品，返回金币与明细。 */
function sellStashBelow(hold, rows, belowQuality) {
    const hits = stashHits(hold, rows, belowQuality);
    const result = sumHits(hits);
    // 倒序 splice，下标才不会因为前面的删除而漂移。
    for (let i = hits.length - 1; i >= 0; i -= 1)
        hold.stash.splice(hits[i].index, 1);
    return result;
}

root.MetaTrade = module.exports;
})(typeof window !== 'undefined' ? window : globalThis);
