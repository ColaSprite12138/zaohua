/* GENERATED FILE — DO NOT EDIT.
 * Source of truth: assets/meta/main-stat.ts
 * Regenerate: node scripts/build-meta-ui.mjs
 * Source SHA-256: 930551ca59ab271c8f528248c96ab1be6be3d741b9c469251325c22002919b48
 */
(function (root) {
"use strict";
var module = { exports: {} };
var exports = module.exports;
"use strict";
/**
 * META — 主词条 / 词条掷值的**唯一规则库**（2026-12-08）。
 *
 * PURE LOGIC, zero imports. 与 `affix.ts` / `inventory.ts` 同一条约定：
 * `scripts/build-meta-ui.mjs` 把它逐字转译成 `meta-ui/main-stat.js`，
 * 所以不能 import 引擎，也不能直接读 generated 表 —— 表行由调用方注入。
 *
 * 为什么要两份入口共用一份：局内掉落只发生在 Engine Worker
 * （`combat/loot.ts::rollMainStat` 用 `GameState.rng`），而 GM 一键发装备在
 * 主窗口局外页，没有 `s.rng`。以前 GM 发的是裸实例；现在两端都调这里的
 * `rollMainStatFrom` / `affixEquipKindOf`，加上 `affix.ts::rollAffixes` 与
 * 同一份 `makeRng`，「快速测词条随机」才测得到真实规则。
 *
 * 唯一的差异是**熵源**：局内用 seed 固定的 `s.rng`（同 seed 可复现），
 * 局外 GM 每次点击用 crypto 新种子（跨次 / 跨登录都不一样）。PRNG 本身同源。
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.makeRng = makeRng;
exports.affixEquipKindOf = affixEquipKindOf;
exports.rollMainStatFrom = rollMainStatFrom;
/** Mulberry32：与局内掉落 / 帧状态用的是同一份 PRNG，种子随机则序列无规律。 */
function makeRng(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
const EQUIP_KINDS = [
    'weapon', 'ring', 'necklace', 'gloves', 'helmet', 'chest', 'pants', 'boots',
];
function affixEquipKindOf(itemType, equip) {
    if (equip !== undefined && equip !== null && EQUIP_KINDS.includes(equip)) {
        return equip;
    }
    return itemType === '武器' ? 'weapon' : null;
}
/**
 * 一件物品的**主词条**掷值：武器按 `weapon_subtype` 落到攻击力 / 法术强度，
 * 防具 / 首饰按 `equip_main.xlsx::kind` 落到 `main`。
 *
 * draw 次数口径（与旧 `rollWeaponStat` 一致，同 seed 的局内序列不移位）：
 *   · 武器区间有效 → 1 次 draw；
 *   · 非武器区间有效 → 1 次 draw（白装已全部开区间；区间相等时仍 0 次）；
 *   · `random_attr` 再多 1 次 draw 选属性（池 = `attribute.xlsx` 的 id）。
 * 没有表行 / 区间非法返回 null，不消耗 draw。
 */
function rollMainStatFrom(weapon, equipMain, attrIds, rng) {
    if (weapon !== undefined) {
        const spell = weapon.weapon_subtype === '法术';
        const min = spell ? (weapon.spell_min ?? 0) : (weapon.damage_min ?? 0);
        const max = spell ? (weapon.spell_max ?? 0) : (weapon.damage_max ?? 0);
        if (max > min) {
            return { target: spell ? 'spell' : 'attack', value: Math.round(min + (max - min) * rng()) };
        }
    }
    if (equipMain === undefined || equipMain.value_max < equipMain.value_min)
        return null;
    if (equipMain.kind === 'random_attr' && attrIds.length === 0)
        return null;
    const raw = equipMain.value_max === equipMain.value_min
        ? equipMain.value_min
        : equipMain.value_min + (equipMain.value_max - equipMain.value_min) * rng();
    // 用户 2026-12-08：**仅**防具主词条的伤害减免带一位小数（展示成 +4.3%）；
    // 靴子移速、首饰属性点数、武器攻击力 / 法术强度一律整数。
    const value = equipMain.kind === 'reduction' ? Math.round(raw * 10) / 10 : Math.round(raw);
    const main = equipMain.kind === 'random_attr'
        ? { kind: 'random_attr', stat: attrIds[Math.floor(rng() * attrIds.length)], value }
        : { kind: equipMain.kind, value };
    return { target: 'main', value, main };
}

root.MetaMainStat = module.exports;
})(typeof window !== 'undefined' ? window : globalThis);
