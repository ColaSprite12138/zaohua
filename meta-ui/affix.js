/* GENERATED FILE — DO NOT EDIT.
 * Source of truth: assets/meta/affix.ts
 * Regenerate: node scripts/build-meta-ui.mjs
 * Source SHA-256: 1536aaf7e3241589b79a41f61abb917fd5292eaa7d4dcf630397ac9383e01847
 */
(function (root) {
"use strict";
var module = { exports: {} };
var exports = module.exports;
"use strict";
/**
 * META — 装备词条（设计 7.1 / 7.2 第一批）。
 *
 * PURE LOGIC, zero imports. Same rule as `inventory.ts` / `talent/index.ts`:
 * `scripts/build-meta-ui.mjs` transpiles this file verbatim into
 * `meta-ui/affix.js`, so it must not reach for the engine or the generated
 * tables. The rows are INJECTED (`MetaShell.affix / affixSlot`, or
 * `resource/generated/affix.ts` on the Worker side).
 *
 * 三条硬约束（写在这里就是别处不要再判一次）：
 *
 * 1. **词条只属于「物品实例」，不属于 defId**。同一把 `10003` 可以是锋锐 +6%，
 *    也可以是坚韧 +8% —— 所以词条跟着 `ItemInstance.affixes` 走，不写进
 *    `weapon.xlsx`，也不能在别处按 id 反查。
 * 2. **同一条 stat 在一件装备上最多出现一次**。设计 7.2 用「锁部位」防止不同装备
 *    叠同一个效果；同一件上再叠一次 = 绕过这条约束。
 * 3. **白装没有词条**（`affix_slot.xlsx` 白 = 0）。白装是「入场无装备时的兜底」
 *    （决策 5：不可带出 / 不可拾取），给词条等于白送强度。
 *
 * 2026-12-08 口径：**词条数值没有档位，只有随机范围**。
 * `affix.xlsx` 只放词条种类（5 个 `attr_*`，无 quality_min / 区间列），
 * 条数与随机范围放在 `affix_slot.xlsx`，按 **品质 × 部位(scope)** 各配一行；
 * 掉落时抽 stat、再按这件的 slot 行掷值，不再有「·绿/·蓝/·紫」档位行。
 * 长臂 / `range_px` 词条已删（从来没有这个设计）；星图的 `range_px` 是另一套，不受影响。
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.qualityTier = qualityTier;
exports.scopeForEquip = scopeForEquip;
exports.affixSlotFor = affixSlotFor;
exports.affixCountFor = affixCountFor;
exports.affixPoolFor = affixPoolFor;
exports.affixValueText = affixValueText;
exports.affixText = affixText;
exports.affixTotal = affixTotal;
exports.gearAffixTotal = gearAffixTotal;
exports.rollAffixes = rollAffixes;
exports.sanitizeAffixes = sanitizeAffixes;
/**
 * 品质阶梯。顺序即强弱，**不是数值**：
 * 设计 7.1 的「品质越高词条越好」由 `affix_slot.xlsx` 每品质每部位的随机范围表达。
 */
const QUALITY_ORDER = ['白', '绿', '蓝', '紫', '橙', '暗金'];
/** 白 = 1 … 暗金 = 6；未知品质按 1（最保守，出不了任何有门槛的词条）。 */
function qualityTier(quality) {
    const i = QUALITY_ORDER.indexOf(quality ?? '');
    return i < 0 ? 1 : i + 1;
}
/** 装备栏 → 词条范围。武器槽和护甲、首饰各自一套池子（设计 7.2 的「锁部位」）。 */
function scopeForEquip(equip) {
    switch (equip) {
        case 'weapon': return 'weapon';
        case 'ring':
        case 'necklace': return 'jewelry';
        case 'gloves':
        case 'helmet':
        case 'chest':
        case 'pants':
        case 'boots': return 'armor';
        default: return 'any';
    }
}
/** 品质 × 部位的那一行 slot；没有对应行 → 0 条（宁可少给，不可乱给）。 */
function affixSlotFor(slots, quality, scope) {
    return slots.find((s) => s.quality === quality && s.scope === scope);
}
/** 这个品质 + 部位能出几条词条。 */
function affixCountFor(slots, quality, equip) {
    const row = affixSlotFor(slots, quality, scopeForEquip(equip));
    if (row === undefined)
        return 0;
    return Math.max(0, Math.floor(row.count));
}
/** 该部位可以出现的词条行（数值范围不在这里，词条没有品质档位）。 */
function affixPoolFor(rows, scope) {
    return rows.filter((r) => {
        if (r.scope !== 'any' && r.scope !== scope)
            return false;
        return r.weight > 0;
    });
}
/** 一条词条的展示数值：属性点数是整数绝对值。 */
function affixValueText(_stat, value) {
    return `${Math.round(value)}`;
}
const STAT_LABEL = {
    attr_strength: '力量',
    attr_intellect: '智慧',
    attr_faith: '信仰',
    attr_stamina: '耐力',
    attr_will: '意志',
};
/**
 * 「+4 力量」（2026-12-08 用户口径）：**不带词条名前缀**，
 * 直接写 `+X 属性`。品质档已在 `affix_slot.xlsx` 的随机范围里，不需要在文案里重复。
 * `rows` 保留是为了兼容既有调用方，规则库不再按 id 反查名字。
 */
function affixText(a, _rows) {
    return `+${affixValueText(a.stat, a.value)} ${STAT_LABEL[a.stat] ?? a.stat}`;
}
/** 把百分比 / 像素按 stat 加总。缺省 0；调用方决定「1 + total」还是「base + total」。 */
function affixTotal(affixes, stat) {
    if (!affixes)
        return 0;
    let total = 0;
    for (const a of affixes)
        if (a.stat === stat)
            total += a.value;
    return total;
}
/**
 * 穿戴中的词条合计（设计 7.2）：**双武器槽只有激活的那把生效**，
 * 其余 8 个槽全算。副手那件哪怕刻着"强化火球"也不生效 —— 否则两把武器
 * 就能绕过「同一技能的效果锁一个部位」这条约束。
 *
 * 只算 `equipped`，**背包 / 仓库里的东西不算**（穿在身上才有效果）。
 */
function gearAffixTotal(gear, stat) {
    let total = 0;
    gear.equipped.forEach((item, i) => {
        if (!item)
            return;
        const isWeaponSlot = i === 0 || i === 1;
        if (isWeaponSlot && i !== gear.activeWeaponSlot)
            return;
        total += affixTotal(item.affixes, stat);
    });
    return total;
}
/**
 * 掷一件装备的词条。
 *
 * - 条数与随机范围来自 `affix_slot.xlsx` 的「品质 × 部位」行（白装 0，暗金 4）。
 * - 同一条 stat 只出一次：抽中某个 stat 后，其余同 stat 的行从候选里剔除。
 * - 候选池只按 `weight` 加权（词条种类无品质档位）；池子空了提前结束（**不补位**）。
 * - 数值 = `slot.value_min + (slot.value_max - slot.value_min) * rng()`，取整；
 *   draw 次数与旧口径一致（每条 stat 一次抽、一次掷值），同 seed 序列不移位。
 * - 输出按 stat 固定顺序（`STAT_ORDER`）排列，避免随机顺序污染存档 diff。
 */
const STAT_ORDER = [
    'attr_strength', 'attr_intellect', 'attr_faith',
    'attr_stamina', 'attr_will',
];
function rollAffixes(rows, slots, quality, equip, rng) {
    const scope = scopeForEquip(equip);
    const slot = affixSlotFor(slots, quality, scope);
    const want = affixCountFor(slots, quality, equip);
    if (want <= 0 || slot === undefined || slot.value_max < slot.value_min)
        return [];
    const candidates = [...affixPoolFor(rows, scope)];
    const picked = [];
    while (picked.length < want && candidates.length > 0) {
        const total = candidates.reduce((n, r) => n + r.weight, 0);
        if (total <= 0)
            break;
        let cursor = rng() * total;
        let chosen = candidates[candidates.length - 1];
        for (const row of candidates) {
            cursor -= row.weight;
            if (cursor < 0) {
                chosen = row;
                break;
            }
        }
        const value = slot.value_min
            + (slot.value_max - slot.value_min) * rng();
        picked.push({
            id: chosen.id,
            stat: chosen.stat,
            // 属性点数取整数绝对值，存档与断言都稳定。
            value: Math.round(value),
        });
        // 同 stat 的行全部剔除（约束 2）。
        for (let i = candidates.length - 1; i >= 0; i -= 1) {
            if (candidates[i].stat === chosen.stat)
                candidates.splice(i, 1);
        }
    }
    picked.sort((a, b) => STAT_ORDER.indexOf(a.stat) - STAT_ORDER.indexOf(b.stat));
    return picked;
}
/**
 * 读存档 / 收跨堆消息时的清洗：丢掉未知 id、未知 stat、非有限值，
 * 并把同 stat 的重复项裁到第一条。**不重掷**（那是拿不到随机源时的事，
 * 重铸才有资格改词条）。
 */
function sanitizeAffixes(rows, value) {
    if (!Array.isArray(value))
        return [];
    const seen = new Set();
    const out = [];
    for (const raw of value) {
        if (raw === null || typeof raw !== 'object')
            continue;
        const item = raw;
        const row = rows.find((r) => r.id === item.id);
        if (row === undefined)
            continue;
        if (typeof item.value !== 'number' || !Number.isFinite(item.value))
            continue;
        if (seen.has(row.stat))
            continue;
        seen.add(row.stat);
        out.push({ id: row.id, stat: row.stat, value: item.value });
    }
    out.sort((a, b) => STAT_ORDER.indexOf(a.stat) - STAT_ORDER.indexOf(b.stat));
    return out;
}

root.MetaAffix = module.exports;
})(typeof window !== 'undefined' ? window : globalThis);
