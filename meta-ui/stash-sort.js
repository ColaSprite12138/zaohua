/* GENERATED FILE — DO NOT EDIT.
 * Source of truth: assets/meta/stash-sort.ts
 * Regenerate: node scripts/build-meta-ui.mjs
 * Source SHA-256: 8a357124cf7dd5856a3e5412a4db770cd241db28b30b1ad0aa2664a1b60842b8
 */
(function (root) {
"use strict";
var module = { exports: {} };
var exports = module.exports;
"use strict";
/**
 * 「整理仓库」的紧凑装箱规则（零 import，页面与单测共用同一份）。
 *
 * 用户口径（2026-12-11）：**优先把当前页从 (0,0) 起、按行优先连续填满**，
 * 在填满的前提下再让高品质尽量靠前；允许把物品转 90° 来填满空格。
 *
 * 为什么不能用旧的「按品质排序 + findFirstFit」：大件先占掉多行的整块，
 * 后面按品质排队的小件形状填不进被切碎的洞，前缀里就留下黑块。这里改成
 * **反过来扫空格**：每次只看行优先最靠前的空格，从所有还没放的物品里挑
 * 一个能覆盖它的（含旋转朝向），放下去再找下一个空格。只要有任何物品能
 * 覆盖这个空格，它就不会变成洞。
 *
 * 单一启发式会在「大件先还是小件先」上各有胜负，所以跑几组确定性偏好
 * （贴行右边界 / 面积 / 高 / 宽 / 品质）× 两种旋转口径，最后按
 *   ① 从 (0,0) 起连续被填满的格数最多 ② 放入件数最多 ③ 品质序列字典序最靠前
 * 选唯一结果；全程无随机数、无时间依赖，同样输入必得同样布局。
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.compactStash = compactStash;
const STRATEGIES = [
    // 贴住行右边界最不容易留竖条碎洞；同分先要高的（一次吃掉更多行）。
    (a, b, col, _row, spec) => Number(col + a.c !== spec.cols) - Number(col + b.c !== spec.cols) || b.r - a.r || b.area - a.area,
    // 大件先放（旧 GM 发放的经验：小件先放会把整块空位切碎）。
    (a, b) => b.area - a.area || b.r - a.r || b.c - a.c,
    // 高件先放：竖长物品最容易在行尾卡住。
    (a, b) => b.r - a.r || b.c - a.c || b.area - a.area,
    // 宽件先放：横向铺满一整行。
    (a, b) => b.c - a.c || a.r - b.r || b.area - a.area,
    // 扁件先放：行带式堆叠。
    (a, b) => a.r - b.r || b.c - a.c || b.area - a.area,
    // 纯品质优先（旧口径留作候选；只有它同样零空洞时才会被选中）。
    (a, b) => b.q - a.q || b.area - a.area || b.r - a.r,
];
function freeAt(blocked, cover, spec, col, row, c, r) {
    if (col < 0 || row < 0 || c < 1 || r < 1 || col + c > spec.cols || row + r > spec.rows)
        return false;
    for (let y = row; y < row + r; y += 1) {
        for (let x = col; x < col + c; x += 1) {
            if (blocked[y * spec.cols + x] || cover[y * spec.cols + x])
                return false;
        }
    }
    return true;
}
function occupy(cover, spec, col, row, c, r) {
    for (let y = row; y < row + r; y += 1) {
        for (let x = col; x < col + c; x += 1)
            cover[y * spec.cols + x] = 1;
    }
}
function prefixOf(cover) {
    let i = 0;
    while (i < cover.length && cover[i])
        i += 1;
    return i;
}
function countHoles(cover) {
    let last = -1;
    for (let i = 0; i < cover.length; i += 1)
        if (cover[i])
            last = i;
    let holes = 0;
    for (let i = 0; i <= last; i += 1)
        if (!cover[i])
            holes += 1;
    return holes;
}
function qualitySeqOf(placements, spec, q) {
    return placements.slice()
        .sort((a, b) => (a.row * spec.cols + a.col) - (b.row * spec.cols + b.col))
        .map((p) => q.get(p.item.uid) ?? -1);
}
/** 品质序列字典序：越靠前品质越高越好（长度相同时逐位比）。 */
function betterQuality(a, b) {
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i += 1) {
        if (a[i] !== b[i])
            return a[i] > b[i];
    }
    return a.length > b.length;
}
function runStrategy(items, defOf, spec, qualityOrder, strategy, allowRotate) {
    const total = spec.cols * spec.rows;
    const blocked = new Uint8Array(total); // 已被物品占用，或已判定为填不上的死格
    const cover = new Uint8Array(total); // 只记物品实际覆盖，用来算前缀空洞
    const q = new Map();
    const defs = new Map();
    for (const it of items) {
        const def = defOf(it.defId);
        defs.set(it.uid, def);
        q.set(it.uid, qualityOrder.indexOf(def.quality ?? ''));
    }
    const left = items.slice();
    const placements = [];
    for (let i = 0; i < total; i += 1) {
        if (blocked[i] || cover[i])
            continue;
        const col = i % spec.cols, row = Math.floor(i / spec.cols);
        const cands = [];
        for (const it of left) {
            const def = defs.get(it.uid);
            const c0 = Math.max(1, Math.floor(def.cols)), r0 = Math.max(1, Math.floor(def.rows));
            if (c0 > spec.cols || r0 > spec.rows)
                continue;
            const forms = allowRotate && c0 !== r0
                ? [{ c: c0, r: r0, rot: false }, { c: r0, r: c0, rot: true }]
                : [{ c: c0, r: r0, rot: false }];
            for (const f of forms) {
                if (freeAt(blocked, cover, spec, col, row, f.c, f.r)) {
                    cands.push({ item: it, c: f.c, r: f.r, rot: f.rot, q: q.get(it.uid), area: f.c * f.r });
                }
            }
        }
        if (cands.length === 0) {
            blocked[i] = 1;
            continue;
        } // 没有任何形状能填：只留这一格
        cands.sort((a, b) => strategy(a, b, col, row, spec)
            || b.q - a.q || b.area - a.area
            || String(a.item.uid).localeCompare(String(b.item.uid))
            || Number(a.rot) - Number(b.rot));
        const pick = cands[0];
        occupy(cover, spec, col, row, pick.c, pick.r);
        placements.push({ item: pick.item, col, row, rotated: pick.rot });
        left.splice(left.indexOf(pick.item), 1);
        if (left.length === 0 && placements.length === items.length) {
            // 全部放完即可停；剩下的格子本来就是尾部空白，不影响前缀判定。
            break;
        }
    }
    return {
        placements, leftovers: left, prefix: prefixOf(cover), holes: countHoles(cover),
        qualitySeq: qualitySeqOf(placements, spec, q),
    };
}
/**
 * 紧凑整理一页仓库。`defOf` 由页面传 `M.itemDef`，`qualityOrder` 传
 * `MetaTrade.QUALITY_ORDER`；本模块不持有第二份数值副本。
 */
function compactStash(items, defOf, spec, qualityOrder, allowRotate = true) {
    if (!Number.isInteger(spec.cols) || !Number.isInteger(spec.rows) || spec.cols < 1 || spec.rows < 1) {
        return { placements: [], leftovers: items.slice(), holes: 0 };
    }
    let best = null;
    // 允许旋转时也保留「全部不旋转」的一组候选：超大批量下旋转小件会把整块
    // 空位切碎，反而不如原朝向放得多（评分②会把放得更多的那组选出来）。
    const modes = allowRotate ? [true, false] : [false];
    for (const strategy of STRATEGIES)
        for (const rotate of modes) {
            const l = runStrategy(items, defOf, spec, qualityOrder, strategy, rotate);
            if (!best || l.prefix > best.prefix
                || (l.prefix === best.prefix && l.placements.length > best.placements.length)
                || (l.prefix === best.prefix && l.placements.length === best.placements.length
                    && betterQuality(l.qualitySeq, best.qualitySeq))) {
                best = l;
            }
        }
    const b = best;
    return { placements: b.placements, leftovers: b.leftovers, holes: b.holes };
}

root.MetaStashSort = module.exports;
})(typeof window !== 'undefined' ? window : globalThis);
