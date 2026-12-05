/* GENERATED FILE — DO NOT EDIT.
 * Source of truth: assets/talent/index.ts
 * Regenerate: node scripts/build-meta-ui.mjs
 * Source SHA-256: a978a60c0597037bfb471ceb379a85a5c2ac496b309f129b3f9ecd5118a6ddff
 */
(function (root) {
"use strict";
var module = { exports: {} };
var exports = module.exports;
"use strict";
/**
 * TALENT — 星图（设计文档 6.3 v7，2026-11-15 重做）
 *
 * ## 一句话规则
 * **亲和（affinity）只累积、不消耗；星座按自己的颜色亲和开锁；节点之间没有前置、
 * 没有连线。** 想开高阶星座，就得先在不那么想要的星座里攒够颜色 —— 取舍来自这里。
 *
 * 四条硬规则（改之前先读设计 6.3，别在这里发明）：
 *
 * 1. **只有一种成长货币**：星图点（等级 / 主线首通 / 探索事件给）。亲和不是货币，是门槛。
 * 2. **没有节点前置**：`canPick()` 只看「星座开没开 + 点数够不够」。星座里先点哪个都一样 ——
 *    这是与 Grim Dawn 一致的读法：GD 星座内部的连线只是排布，真正卡人的是颜色亲和。
 * 3. **被动不为某个主动技能服务**：`effect` 只有四种通用乘区（伤害 / 生命 / 法力 / 距离），
 *    技能节点只负责「解锁这个技能」。数值由 `combat/modifiers.ts` 读同一张表解释，
 *    本模块**永远不出现伤害数字**。
 * 4. **免费洗点，而且只能在局外**：`respec()` 只清 `picks`；局内 Worker 根本没有本模块。
 *
 * ## 为什么零 import
 * 节点表 / 星座表 / 等级表都由调用方传进来（局外页面从 `MetaShell` 注入），
 * 所以 `scripts/build-meta-ui.mjs` 能把它转译成普通脚本 `meta-ui/talent.js`，
 * 可双击的独立页与 4174 注入壳层共用同一份规则；它也因此在结构上无法私藏一份数值。
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.AFFINITIES = void 0;
exports.createStarState = createStarState;
exports.emptyAffinity = emptyAffinity;
exports.createStarMap = createStarMap;
exports.constellationDone = constellationDone;
exports.affinityOf = affinityOf;
exports.constellationOpen = constellationOpen;
exports.affinityMissing = affinityMissing;
exports.levelCap = levelCap;
exports.levelRow = levelRow;
exports.xpToNext = xpToNext;
exports.pointsFromLevel = pointsFromLevel;
exports.pointsFromClears = pointsFromClears;
exports.pointsEarned = pointsEarned;
exports.pointsSpent = pointsSpent;
exports.pointsLeft = pointsLeft;
exports.ultimateCount = ultimateCount;
exports.canPick = canPick;
exports.pickNode = pickNode;
exports.canUndo = canUndo;
exports.undoNode = undoNode;
exports.respec = respec;
exports.unlockedSkills = unlockedSkills;
exports.effectsOf = effectsOf;
exports.grantXp = grantXp;
exports.awardClear = awardClear;
exports.awardExplore = awardExplore;
exports.sanitizeProgress = sanitizeProgress;
/**
 * 六亲和＝六权能。权威定义在 `shared/constants.ts::DOMAIN_IDS`；
 * 本文件零 import（要转译成浏览器脚本），故保留镜像，由 `starmap-data.test.ts` 断言防漂移。
 */
exports.AFFINITIES = ['ares', 'demeter', 'poseidon', 'apollo', 'zeus', 'athena'];
function createStarState(level = 1) {
    return { level, xp: 0, picks: [], cleared: [], explored: [] };
}
/* ------------------------------ 星座 / 节点 ----------------------------- */
function emptyAffinity() {
    return { ares: 0, demeter: 0, poseidon: 0, apollo: 0, zeus: 0, athena: 0 };
}
function isAffinity(value) {
    return exports.AFFINITIES.includes(value);
}
/** 表 → 星图。未知星座、未知亲和色、重复 id、技能缺 `skill_id` 都直接抛错。 */
function createStarMap(nodeRows, constellationRows) {
    const constellationById = {};
    const constellations = [];
    for (const row of constellationRows) {
        if (constellationById[row.id] !== undefined) {
            throw new Error(`starmap: duplicate constellation ${row.id}`);
        }
        if (!isAffinity(row.color)) {
            throw new Error(`starmap: constellation ${row.id} has unknown color ${row.color}`);
        }
        const constellation = { ...row, color: row.color, nodes: [] };
        constellationById[row.id] = constellation;
        constellations.push(constellation);
    }
    const byId = {};
    const nodes = [];
    for (const row of nodeRows) {
        if (byId[row.id] !== undefined)
            throw new Error(`starmap: duplicate node ${row.id}`);
        const constellation = constellationById[row.constellation];
        if (constellation === undefined) {
            throw new Error(`starmap: node ${row.id} belongs to unknown constellation ${row.constellation}`);
        }
        if ((row.kind === 'skill' || row.kind === 'ult') && row.skill_id === '') {
            throw new Error(`starmap: node ${row.id} is a ${row.kind} without skill_id`);
        }
        if (row.kind === 'passive' && row.passive_id === '') {
            throw new Error(`starmap: node ${row.id} is a passive without passive_id`);
        }
        if (row.kind !== 'passive' && row.passive_id !== '') {
            throw new Error(`starmap: node ${row.id} is not a passive but has passive_id`);
        }
        if (row.order < 1)
            throw new Error(`starmap: node ${row.id} has invalid order ${row.order}`);
        const node = { ...row, grants: {} };
        byId[node.id] = node;
        nodes.push(node);
        constellation.nodes.push(node);
    }
    // 星座内按 order 排序，并把「点满星座一次性给的亲和」挂到最后一个节点上。
    for (const c of constellations) {
        c.nodes.sort((a, b) => a.order - b.order);
        for (let i = 0; i < c.nodes.length; i += 1) {
            if (c.nodes[i].order !== i + 1) {
                throw new Error(`starmap: constellation ${c.id} has non-contiguous order`);
            }
        }
        const last = c.nodes[c.nodes.length - 1];
        if (last === undefined)
            throw new Error(`starmap: constellation ${c.id} has no nodes`);
        if (c.grant_amount > 0 && isAffinity(c.grant_color)) {
            last.grants[c.grant_color] = c.grant_amount;
        }
        // 终极点满给三个配合色各 3 点。
        if (c.tier === 'ult') {
            for (const key of [c.combo_a, c.combo_b, c.combo_c]) {
                if (isAffinity(key))
                    last.grants[key] = (last.grants[key] ?? 0) + 3;
            }
        }
    }
    if (nodes.length === 0)
        throw new Error('starmap: no nodes');
    return { nodes, byId, constellations, constellationById };
}
/** 星座是否点满（全部节点都在 picks 里）。 */
function constellationDone(state, map, id) {
    const c = map.constellationById[id];
    if (c === undefined || c.nodes.length === 0)
        return false;
    return c.nodes.every((n) => state.picks.includes(n.id));
}
/** 当前亲和：只由**已点满**的星座决定，点满才给、洗点即归零。 */
function affinityOf(state, map) {
    const affinity = emptyAffinity();
    for (const id of state.picks) {
        const node = map.byId[id];
        if (node === undefined)
            continue;
        // 亲和挂在星座最后一个节点上；只有该星座点满时那个节点才可能被点到。
        for (const color of exports.AFFINITIES) {
            const amount = node.grants[color];
            if (amount !== undefined)
                affinity[color] += amount;
        }
    }
    return affinity;
}
/** 星座开没开：只看它自己的颜色亲和（设计 6.3，没有节点前置）。 */
function constellationOpen(state, map, constellationId) {
    const constellation = map.constellationById[constellationId];
    if (constellation === undefined)
        return false;
    if (constellation.requirement <= 0)
        return true;
    return affinityOf(state, map)[constellation.color] >= constellation.requirement;
}
/** 还差多少亲和才开（0 = 已开）。UI 用来显示「还差 N 点火亲和」。 */
function affinityMissing(state, map, constellationId) {
    const constellation = map.constellationById[constellationId];
    if (constellation === undefined)
        return 0;
    const have = affinityOf(state, map)[constellation.color];
    return Math.max(0, constellation.requirement - have);
}
/* -------------------------------- 点数 --------------------------------- */
/** 等级上限（表里最高的一行）。 */
function levelCap(levels) {
    return levels.reduce((max, row) => (row.level > max ? row.level : max), 1);
}
function levelRow(levels, level) {
    return levels.find((row) => row.level === level) ?? null;
}
/** 当前等级升下一级还差多少经验；0 = 已满级。 */
function xpToNext(levels, level) {
    const row = levelRow(levels, level);
    return row === null ? 0 : row.xp_to_next;
}
/** 等级给的点数：逐级累加（每级 1 点，表里可改）。 */
function pointsFromLevel(levels, level) {
    return levels.reduce((sum, row) => (row.level <= level ? sum + row.star_points : sum), 0);
}
/** 一次性来源给的点数（主线首通 / 探索事件）。 */
function pointsFromClears(state, rule) {
    return state.cleared.length * rule.mainline_star_points
        + state.explored.length * rule.explore_star_points;
}
function pointsEarned(state, levels, rule) {
    return pointsFromLevel(levels, state.level) + pointsFromClears(state, rule);
}
function pointsSpent(state, map) {
    let total = 0;
    for (const id of state.picks)
        total += map.byId[id]?.cost ?? 0;
    return total;
}
function pointsLeft(state, map, levels, rule) {
    return Math.max(0, pointsEarned(state, levels, rule) - pointsSpent(state, map));
}
/* ------------------------------- 选点 ---------------------------------- */
/** 全局已点亮的终极数量（一个 build 只允许 1 个）。 */
function ultimateCount(state, map) {
    let n = 0;
    for (const id of state.picks) {
        if (map.byId[id]?.kind === 'ult')
            n += 1;
    }
    return n;
}
/**
 * 能不能点：未知 / 重复 / 星座未开 / 星座内非顺序 / 终极重复 / 点数不够 → false。
 * 星座内必须按 order 逐点点亮（GD 式：前面的点给属性，最后一点给技能）。
 */
function canPick(state, map, levels, rule, id) {
    const node = map.byId[id];
    if (node === undefined)
        return false;
    if (state.picks.includes(id))
        return false;
    if (!constellationOpen(state, map, node.constellation))
        return false;
    // 星座内顺序：前一个 order 必须已点亮。
    if (node.order > 1) {
        const c = map.constellationById[node.constellation];
        const prev = c?.nodes[node.order - 2];
        if (prev === undefined || !state.picks.includes(prev.id))
            return false;
    }
    // 终极全局互斥。
    if (node.kind === 'ult' && ultimateCount(state, map) > 0)
        return false;
    return pointsLeft(state, map, levels, rule) >= node.cost;
}
/** 点亮一个节点。失败时状态完全不变（局外 UI 直接按返回值提示）。 */
function pickNode(state, map, levels, rule, id) {
    if (!canPick(state, map, levels, rule, id))
        return false;
    state.picks.push(id);
    return true;
}
/**
 * 能不能单独撤销一个已点亮的节点：**把「移除它之后的 picks」按原顺序重放一遍**。
 * 重放用的是同一份 `canPick`（星座内 order 前置 / 亲和门槛 / 终极互斥 / 点数），
 * 只要有任何一条不再合法，就说明这次撤销会影响其它节点，典型两种：
 *   - 它是同星座后续节点的前置，撤掉会留下跳过的空洞；
 *   - 它承载星座点满时产出的亲和，别的已开星座会因此失去门槛。
 * 与 `sanitizeProgress` 同一套重放口径，不另立一套「可撤销」规则。
 */
function canUndo(state, map, levels, rule, id) {
    if (!state.picks.includes(id))
        return false;
    const rest = state.picks.filter((pick) => pick !== id);
    const probe = { ...state, picks: [] };
    for (const pick of rest) {
        if (!canPick(probe, map, levels, rule, pick))
            return false;
        probe.picks.push(pick);
    }
    return probe.picks.length === rest.length;
}
/** 撤销一个节点。不安全时状态完全不变（与 `pickNode` 对称）。 */
function undoNode(state, map, levels, rule, id) {
    if (!canUndo(state, map, levels, rule, id))
        return false;
    state.picks = state.picks.filter((pick) => pick !== id);
    return true;
}
/**
 * 免费洗点（设计 6.4：完全免费、无消耗、无冷却）。
 * 只清 `picks`，等级 / 经验 / 首通记录都不动 —— 亲和自然归零，因为它是算出来的。
 */
function respec(state) {
    const refunded = state.picks.length;
    state.picks = [];
    return refunded;
}
/* ------------------------------ 输出给战斗 ------------------------------ */
/**
 * 点亮顺序的技能 id（技能栏前几格）。v4 起同时输出 `passive` 节点的 `passive_id`：
 * 被动占 1 格技能栏，插在它点亮的位置，不固定末格。没点技能就是空手。
 * 挂起行（blocked_by）由 `createSkillBar()` 读注册表过滤，本模块保持零 import。
 */
function unlockedSkills(state, map) {
    const out = [];
    for (const id of state.picks) {
        const node = map.byId[id];
        if (node === undefined)
            continue;
        const key = (node.kind === 'skill' || node.kind === 'ult') ? node.skill_id
            : node.kind === 'passive' ? node.passive_id : '';
        if (key !== '' && !out.includes(key))
            out.push(key);
    }
    return out;
}
/** 点亮顺序的节点 id —— `combat/modifiers.ts` 按这份列表把数值加总。 */
function effectsOf(state) {
    return [...state.picks];
}
/**
 * 加经验并结算升级。满级后经验不再累积（`xp_to_next = 0`），
 * 所以「等级有上限 → 不推主线就拿不满全部星图点」这条结构性约束自然成立。
 */
function grantXp(state, amount, levels) {
    const cap = levelCap(levels);
    if (!Number.isFinite(amount) || amount <= 0 || state.level >= cap) {
        return { levelUps: 0, level: state.level, xp: state.level >= cap ? 0 : state.xp };
    }
    state.xp += amount;
    let levelUps = 0;
    let need = xpToNext(levels, state.level);
    while (need > 0 && state.level < cap && state.xp >= need) {
        state.xp -= need;
        state.level += 1;
        levelUps += 1;
        need = xpToNext(levels, state.level);
    }
    if (state.level >= cap)
        state.xp = 0;
    return { levelUps, level: state.level, xp: state.xp };
}
/** 主线首通：同一关卡只给一次点（重复刷不进点数经济）。 */
function awardClear(state, stageId) {
    if (stageId === '' || state.cleared.includes(stageId))
        return false;
    state.cleared.push(stageId);
    return true;
}
/** 探索事件（修复神龛 / 隐藏区域…）：同一事件只算一次。 */
function awardExplore(state, eventId) {
    if (eventId === '' || state.explored.includes(eventId))
        return false;
    state.explored.push(eventId);
    return true;
}
/* --------------------------- 存档容错 ---------------------------------- */
function stringList(raw) {
    if (!Array.isArray(raw))
        return [];
    const out = [];
    for (const value of raw) {
        if (typeof value === 'string' && value !== '' && !out.includes(value))
            out.push(value);
    }
    return out;
}
/**
 * 存档里的 progress 可能是旧版 / 手改 / 未来版本。能修就修，修不了返回 null。
 * **顺序重放**：每一条按当时的亲和与预算校验，所以手改存档里「跳过星座门槛」的
 * 节点会被丢掉，而不是让人凭空多出亲和。坏存档绝不该让局外页面白屏。
 */
function sanitizeProgress(raw, map, levels, rule) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw))
        return null;
    const src = raw;
    const cap = levelCap(levels);
    const level = typeof src.level === 'number' && Number.isFinite(src.level)
        ? Math.min(cap, Math.max(1, Math.floor(src.level)))
        : 1;
    const state = createStarState(level);
    state.xp = typeof src.xp === 'number' && Number.isFinite(src.xp) && src.xp > 0
        ? Math.floor(src.xp)
        : 0;
    state.cleared = stringList(src.cleared);
    state.explored = stringList(src.explored);
    // 顺序重放：亲和与点数都按「当时」的账算，所以跳过门槛或超预算的节点会被丢掉。
    for (const id of stringList(src.picks)) {
        if (!canPick(state, map, levels, rule, id))
            continue;
        state.picks.push(id);
    }
    return state;
}

root.MetaTalent = module.exports;
})(typeof window !== 'undefined' ? window : globalThis);
