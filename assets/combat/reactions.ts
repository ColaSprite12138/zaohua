/**
 * 状态结算与反应链（设计文档 8.5 + 8.4 的运行时部分）。
 *
 * 分工：`status.ts` 只有数据和纯函数；**会掉血、会生成区域、会传导**的逻辑全在这里。
 * 这样 `attack.ts`（唯一伤害入口）可以 import `status.ts` 上状态，而不用反过来
 * import 本文件，避免「伤害入口 ↔ 反应结算」的环。
 *
 * 三条写死的规则：
 *
 * 1. **只认 8.5 的表**：6 权能、5 条反应，一条都不多。不做「任意两两组合」的 N² 判定。
 * 2. **反应消耗双方附着**：触发后两个元素状态都被清掉，所以一次反应不可能自己连爆。
 * 3. **一切伤害都走 `damageSkeleton()`**：DOT、引爆、传导、撞墙都算，否则击杀不计、
 *    掉落不滚、`lootLog` 与实际对不上（保护清单 / 不变量 29）。
 */

import { combat_rule } from '../resource/generated/combat_rule.ts';
import { damagePlayer, damageSkeleton } from './attack.ts';
import { sortedPlayers } from './players.ts';
import type { Player } from './state.ts';
import { burst, say } from './effects.ts';
import {
  ARES_RENEW_DIRECT_DAMAGE, ARES_RENEW_DIRECT_TICK, ARES_RENEW_LIFE_GAIN,
  ARES_RENEW_MAX_LIFE, ARES_RENEW_MAX_RADIUS, ARES_RENEW_RADIUS_GAIN,
  ARES_RENEW_TRIGGER_CD,
  DOT_TICK_SECONDS, REACTION_CHAIN_RADIUS, ZONE_RADIUS_MAX, ZONE_TICK_SECONDS,
  nextZoneUid, type Barrier, type ElementId, type GameState, type ReactionId,
  type StatusHost, type StatusId, type Zone,
} from './state.ts';
import { hurts, type DamageSource } from './source.ts';
import {
  ELEMENT_LABEL, ELEMENT_STATUS, STATUS, applyStatus, clearStatus, statusOf,
} from './status.ts';

/* --------------------------------------------------------------- 反应表 */

export interface ReactionDef {
  readonly id: ReactionId;
  readonly name: string;
  /** 两个元素，顺序无关。 */
  readonly elements: readonly [ElementId, ElementId];
  /** 一句话说明（toast / 文档）。 */
  readonly hint: string;
}

/**
 * 设计 8.5 的表，**一条不多**（神话叙事版，结构与初版同构）：
 * 沧溟+霜序 冥后之冬 / 沧溟+天威 海天争权 / 兵燹+双曜 疫火燎原 /
 * 神行+兵燹 风助炉焰 / 神行+双曜 神行播疫。
 *
 * 6 种权能、5 条反应 —— 这是刻意压出来的学习成本。加第 6 条之前先问：
 * 玩家能不能记住？记不住的组合等于不存在。
 */
export const REACTIONS: readonly ReactionDef[] = Object.freeze([
  Object.freeze({
    id: 'freeze', name: '冥后之冬', elements: ['poseidon', 'demeter'] as const,
    hint: '沧溟 + 霜序 → 冥后之冬：硬控 1.5 秒',
  }),
  Object.freeze({
    id: 'paralyze', name: '海天争权', elements: ['poseidon', 'zeus'] as const,
    hint: '沧溟 + 天威 → 海天争权：硬控，并向附近敌人传导',
  }),
  Object.freeze({
    id: 'detonate', name: '疫火燎原', elements: ['ares', 'apollo'] as const,
    hint: '兵燹 + 双曜 → 疫火燎原：按层数瞬间掉血',
  }),
  Object.freeze({
    id: 'forgeGale', name: '风助炉焰', elements: ['athena', 'ares'] as const,
    hint: '神行 + 兵燹 → 风助炉焰：兵燹区域扩大',
  }),
  Object.freeze({
    id: 'wanderingPlague', name: '神行播疫', elements: ['athena', 'apollo'] as const,
    hint: '神行 + 双曜 → 神行播疫：双曜区域扩大',
  }),
]);

/** 命中这对元素有什么反应；没有就返回 null（正常情况，不做 N² 判定）。 */
export function reactionFor(a: ElementId, b: ElementId): ReactionDef | null {
  for (const def of REACTIONS) {
    const [x, y] = def.elements;
    if ((x === a && y === b) || (x === b && y === a)) return def;
  }
  return null;
}

/** 每个元素对应的「地面区域状态」（风没有地面区域，它只吹旺别人）。 */
const ZONE_STATUS: Partial<Record<ElementId, StatusId>> = {
  ares: 'burn',
  apollo: 'poison',
  demeter: 'slow',
  poseidon: 'wet',
};

/* --------------------------------------------------------- 元素附着入口 */

/**
 * 给一只怪挂上元素附着（技能命中 / 区域续状态都走这里）。
 *
 * 顺序：先查身上已有的、与本元素成对的附着 → 有就触发反应并消耗双方 →
 * 没有就把这一层附着挂上去。**先反应、后挂载**，这样「引爆」读得到毒层数，
 * 而不会先被自己的新附着污染。
 */
interface ElementOptions {
  duration?: number; stacks?: number; dot?: number;
  /** 谁上的这个元素（技能 / 弹道 / 区域）。反应的伤害归属到它。 */
  source?: DamageSource;
}

/**
 * 反应结算目标：怪 / 玩家共用**同一份** findReactionPartner + runReaction，
 * 只有伤害出口与麻痹传导对象不同（starmap-skills.md §2.5 #2/#3）。
 */
interface ReactionTarget {
  readonly host: StatusHost;
  readonly x: number;
  readonly y: number;
  readonly hit: (amount: number, color: string, source: DamageSource | undefined) => void;
  readonly chain: (radius: number, source: DamageSource | undefined) => void;
}

/** 怪物版：签名与行为保持原样，PVE 反应链零回归。 */
export function applyElement(
  s: GameState,
  index: number,
  element: ElementId,
  options: ElementOptions = {},
): void {
  const sk = s.skeletons[index];
  if (sk === undefined || !sk.alive) return;
  const target: ReactionTarget = {
    host: sk, x: sk.x, y: sk.y,
    hit: (amount, color, source) => damageSkeleton(s, index, amount,
      { knockback: 0, color, source }),
    chain: (radius, source) => {
      // 向附近怪传导：半时长、不连锁（原行为逐字保留）。
      for (let i = 0; i < s.skeletons.length; i += 1) {
        if (i === index) continue;
        const other = s.skeletons[i];
        if (other === undefined || !other.alive) continue;
        const dx = other.x - sk.x;
        const dy = other.y - sk.y;
        if (Math.sqrt(dx * dx + dy * dy) > radius) continue;
        applyStatus(other, 'paralyze', { duration: STATUS.paralyze.duration * 0.5, source });
        burst(s, other.x, other.y - 20, '#c084fc', 8, 140);
      }
    },
  };
  applyElementToHost(s, target, element, options);
}

/**
 * 玩家版元素附着（2026-11-30，§2.5 #1/#2）。反应伤害走 damagePlayer，
 * 麻痹传导遍历 sortedPlayers(s)（按 id 排序，两端逐位一致）。
 */
export function applyElementToPlayer(
  s: GameState,
  player: Player,
  element: ElementId,
  options: ElementOptions = {},
): void {
  if (player.hp <= 0) return;
  const target: ReactionTarget = {
    host: player, x: player.x, y: player.y,
    hit: (amount, color, source) => damagePlayer(s, amount,
      { color, source, invuln: false, deathText: '你被元素反应击倒了' }, player),
    chain: (radius, source) => {
      for (const other of sortedPlayers(s)) {
        if (other.id === player.id || other.hp <= 0) continue;
        const dx = other.x - player.x;
        const dy = other.y - player.y;
        if (Math.sqrt(dx * dx + dy * dy) > radius) continue;
        applyStatus(other, 'paralyze', { duration: STATUS.paralyze.duration * 0.5, source });
        burst(s, other.x, other.y - 20, '#c084fc', 8, 140);
      }
    },
  };
  applyElementToHost(s, target, element, options);
}

/** 先反应、后挂载：反应判定逻辑只留这一份，怪与玩家共用。 */
function applyElementToHost(
  s: GameState,
  target: ReactionTarget,
  element: ElementId,
  options: ElementOptions,
): void {
  const own = ELEMENT_STATUS[element];
  const pair = findReactionPartner(target.host, element);
  if (pair !== null) {
    runReaction(s, target, pair.def, pair.otherStatus, own, options.source);
    return;
  }
  applyStatus(target.host, own, options);
}

/** 身上有没有「与新元素成对」的附着；返回那对反应和对方的状态 id。 */
function findReactionPartner(
  host: StatusHost,
  element: ElementId,
): { def: ReactionDef; otherStatus: StatusId } | null {
  for (const st of host.statuses) {
    const other = STATUS[st.id].element;
    if (other === undefined || other === element) continue;
    const def = reactionFor(element, other);
    if (def !== null) return { def, otherStatus: st.id };
  }
  return null;
}

/**
 * 触发一条反应。**双方附着一起清掉**（设计 8.5 的组合是「一次性」的），
 * 然后按反应 id 结算。伤害一律走 target.hit（怪 damageSkeleton / 玩家 damagePlayer）。
 */
function runReaction(
  s: GameState,
  target: ReactionTarget,
  def: ReactionDef,
  otherStatus: StatusId,
  ownStatus: StatusId,
  source: DamageSource | undefined,
): void {
  const host = target.host;
  const color = def.id === 'detonate' ? '#fb923c' : def.id === 'freeze' ? '#8be9fd' : '#c084fc';
  // 引爆必须在清掉毒层之前读层数。
  const poisonStacks = def.id === 'detonate' ? (statusOf(host, 'poison')?.stacks ?? 0) : 0;

  clearStatus(host, otherStatus);
  clearStatus(host, ownStatus);
  s.reactions.push({ id: def.id, x: target.x, y: target.y, t: s.t });
  if (s.reactions.length > 8) s.reactions.shift();
  burst(s, target.x, target.y - 24, color, 18, 210);
  say(s, `${def.name} · ${def.hint}`);

  switch (def.id) {
    case 'freeze':
      applyStatus(host, 'freeze', { source });
      break;
    case 'paralyze':
      applyStatus(host, 'paralyze', { source });
      // 传导对象由 target 决定：PVE 附近怪 / PVP 其他玩家，半时长且不连锁。
      target.chain(REACTION_CHAIN_RADIUS, source);
      break;
    case 'detonate': {
      // 每层毒的引爆伤害在 `tables/combat_rule.xlsx`：5 层满毒 ≈ 一发大招的量级。
      const rule = combat_rule[0];
      const damage = Math.max(rule.detonate_min, poisonStacks * rule.detonate_per_stack);
      target.hit(damage, '#ffd166', source);
      break;
    }
    case 'forgeGale':
      growZones(s, target.x, target.y, ['ares']);
      break;
    case 'wanderingPlague':
      growZones(s, target.x, target.y, ['apollo']);
      break;
  }
}

/* ------------------------------------------------------------------ 区域 */

/** 放一片地面区域（兵燹 / 双曜 / 霜序 / 沧溟）。 */
export function spawnZone(
  s: GameState,
  element: ElementId,
  x: number,
  y: number,
  radius: number,
  life: number,
  source: DamageSource,
  /** 不熄战神火海：带「自身直伤 + 续期」出口（设计 §3.1 定案 A）。 */
  renewable = false,
): Zone | null {
  const status = ZONE_STATUS[element];
  if (status === undefined) return null;
  const zone: Zone = {
    uid: nextZoneUid(s),
    element,
    status,
    x,
    y,
    radius,
    life,
    max: life,
    next: ZONE_TICK_SECONDS,
    ...(renewable ? {
      renew: {
        directNext: ARES_RENEW_DIRECT_TICK,
        triggerCd: 0,
        budget: ARES_RENEW_MAX_LIFE,
      },
    } : {}),
    source,
  };
  s.zones.push(zone);
  return zone;
}

/**
 * 火海自身伤害触发一次续期（设计 §3.1 定案 A）。
 *
 * **调用方只有两处**：落地 44 伤（`skills.ts::zone()`）与区域自身直伤 tick
 * （本文件 `updateZones()`）。`burn` DOT 每跳、其它技能 / 普攻 / 反应伤害
 * 都不经过这里 —— 这是「排除 DOT」的实现，不靠事后过滤。
 *
 * 靠上限收敛：`budget` 归零后不再续命也不再扩圈，只按剩余寿命自然熄灭。
 */
export function renewZone(zone: Zone): boolean {
  const renew = zone.renew;
  if (renew === undefined || renew.triggerCd > 0 || renew.budget <= 0) return false;
  renew.triggerCd = ARES_RENEW_TRIGGER_CD;
  zone.life = Math.min(renew.budget, zone.life + ARES_RENEW_LIFE_GAIN);
  zone.radius = Math.min(ARES_RENEW_MAX_RADIUS, zone.radius + ARES_RENEW_RADIUS_GAIN);
  return true;
}

/**
 * 风把同元素的地面区域吹大（设计 8.5：火势蔓延 / 毒雾扩散）。
 *
 * 只认 `elements` 里列出的元素，且只长半径 + 续命，不改伤害 ——
 * 否则「风一吹伤害翻倍」会变成第二个伤害来源。
 *
 * **只吹大、不缩小**（2026-12-01 半径方案 B）：`ZONE_RADIUS_MAX=220` 是风蔓延
 * 的封顶，不是全局区域半径上限。不熄战神续期可以把半径涨到 260，此时再来
 * 一次风反应不能被 `min(220, …)` 压回去。`budget` 也在这里一起钳住，
 * 保证风反应不能把火海的总寿命顶过 12s。
 */
export function growZones(s: GameState, x: number, y: number, elements: readonly ElementId[]): number {
  let grown = 0;
  for (const zone of s.zones) {
    if (!elements.includes(zone.element)) continue;
    if (Math.sqrt((zone.x - x) * (zone.x - x) + (zone.y - y) * (zone.y - y)) > zone.radius + REACTION_CHAIN_RADIUS) continue;
    zone.radius = Math.max(zone.radius, Math.min(ZONE_RADIUS_MAX, zone.radius * 1.5));
    zone.life = Math.min(zone.renew?.budget ?? Infinity, zone.max * 2, zone.life + 1.2);
    grown += 1;
    burst(s, zone.x, zone.y, ELEMENT_LABEL[zone.element].color, 14, 130);
  }
  return grown;
}

/**
 * 区域每帧推进：给圈内的活体续状态，自己掉寿命。
 *
 * 只续状态、**不直接扣血** —— 伤害一律由 DOT 跳（两套伤害会互相打架，
 * 而且「站在火里就一直在烧」本身已经读得很清楚）。
 *
 * **阵营由 `source` 决定**（2026-11-16 修正）：自己的火墙不烧自己、怪铺的火墙不烧
 * 放火的怪，`world` 的（地图自带毒池）伤所有阵营。这里跳过同方宿主，所以不会出现
 * 「先挂上点燃、再由 DOT 扣血」的二次绕路 —— 状态都不该被续上。
 */
export function updateZones(s: GameState, dt: number): void {
  for (const zone of s.zones) {
    zone.life -= dt;
    zone.next -= dt;

    // 火海自身直伤出口（设计 §3.1 定案 A）：独立于 `burn` DOT 的 0.5s 一跳，
    // 也独立于上面 `ZONE_TICK_SECONDS=0.4` 的状态续附着。它是唯一能驱动续期的出口。
    const renew = zone.renew;
    if (renew !== undefined) {
      renew.budget = Math.max(0, renew.budget - dt);
      zone.life = Math.min(zone.life, renew.budget);
      renew.triggerCd = Math.max(0, renew.triggerCd - dt);
      renew.directNext -= dt;
      if (renew.directNext <= 0) {
        renew.directNext += ARES_RENEW_DIRECT_TICK;
        let hitAny = false;
        for (let i = 0; i < s.skeletons.length; i += 1) {
          const sk = s.skeletons[i];
          if (sk === undefined || !sk.alive) continue;
          if (!hurts(zone.source, 'monster')) continue;
          if (Math.sqrt((sk.x - zone.x) * (sk.x - zone.x) + (sk.y - zone.y) * (sk.y - zone.y)) > zone.radius) continue;
          damageSkeleton(s, i, ARES_RENEW_DIRECT_DAMAGE, {
            source: zone.source, knockback: 0, color: '#fb923c',
          });
          hitAny = true;
        }
        // 圈内每个玩家各问一次 hurts()：自己的火海不烧自己，别人的会。
        for (const p of sortedPlayers(s)) {
          if (p.hp <= 0 || !hurts(zone.source, 'player', p.id)) continue;
          if (Math.sqrt((p.x - zone.x) * (p.x - zone.x) + (p.y - zone.y) * (p.y - zone.y)) > zone.radius) continue;
          damagePlayer(s, ARES_RENEW_DIRECT_DAMAGE, {
            source: zone.source, color: '#fb923c',
            // 每 0.5s 一跳：不能给 0.7s 无敌帧（下一跳会被吃掉），也不重复磨武器。
            invuln: false, wear: false,
          }, p);
          hitAny = true;
        }
        if (hitAny) renewZone(zone);
      }
    }

    if (zone.next > 0) continue;
    // 双曜毒池按设计 §4.1「池内每 1s 叠 1 层毒」，其余元素维持 0.4s 一跳。
    const tick = zone.element === 'apollo' ? 1 : ZONE_TICK_SECONDS;
    zone.next += tick;
    // 状态被续成 2 跳的长度：走出区域后还会烧一小会儿，不会一离开就瞬停。
    const duration = tick * 2.4;
    for (let i = 0; i < s.skeletons.length; i += 1) {
      const sk = s.skeletons[i];
      if (sk === undefined || !sk.alive) continue;
      if (!hurts(zone.source, 'monster')) continue;
      if (Math.sqrt((sk.x - zone.x) * (sk.x - zone.x) + (sk.y - zone.y) * (sk.y - zone.y)) > zone.radius) continue;
      // 区域续状态是「附着」，也会触发反应（火区里踩进毒池 = 引爆）。
      // 来源一路带下去：反应伤害也算这片地的主人打的。
      applyElement(s, i, zone.element, { duration, source: zone.source });
    }
    // 圈内**每个玩家**都要各问一次 `hurts()`：判定从「玩家阵营」细化到
    // 「哪个玩家」，所以自己的火墙不烧自己、别人铺的会烧我（PVP 互砍）。
    // 只判一次 `s.player` 会让「B 站在 A 的火里」在 A 的机器上完全不发生 ——
    // 同一个 zone 一边续了状态一边没续，是典型的两端分叉。
    for (const p of sortedPlayers(s)) {
      if (!hurts(zone.source, 'player', p.id)) continue;
      if (Math.sqrt((p.x - zone.x) * (p.x - zone.x) + (p.y - zone.y) * (p.y - zone.y)) > zone.radius) continue;
      // §2.5 #4：玩家踩进区域也走元素附着（会触发反应），不是直接塞状态。
      applyElementToPlayer(s, p, zone.element, { duration, source: zone.source });
    }
  }
  s.zones = s.zones.filter((zone) => zone.life > 0);
}

/* --------------------------------------------- 边界钳制（海沫囚笼 §3.4） */

/**
 * 落地时生成方框钳制。`targets` 是**被命中那一刻**在方框内的敌对目标快照
 * （玩家 + 怪），按字典序排好进 `SHARED_KEYS` / hash，两端逐位一致。
 * 施法者自己不在其中，也不受钳制。
 */
export function spawnBarrier(
  s: GameState, ownerId: string, x: number, y: number,
  half: number, life: number, targets: readonly string[],
): void {
  s.barriers.push({ ownerId, x, y, half, life, targets: [...targets].sort() });
}

/** 撞边界即停：只钳坐标，不改速度、不叠眩晕、不禁闪避 / 喝药 / 出手。 */
function clampToBarrier(body: { x: number; y: number }, b: Barrier): void {
  if (body.x > b.x + b.half) body.x = b.x + b.half;
  else if (body.x < b.x - b.half) body.x = b.x - b.half;
  if (body.y > b.y + b.half) body.y = b.y + b.half;
  else if (body.y < b.y - b.half) body.y = b.y - b.half;
}

/**
 * 每帧推进所有钳制（**全局只跑一次**，挂在 `stepAll` 的共享系统里）。
 *
 * 放在两边都动完之后，所以玩家走位 / 闪避 / 击退 / 怪寻路造成的越界都在
 * 同一帧被钳回，不会出现「先越界一帧再拉回」的抖动。目标一律按
 * `sortedPlayers()` 与 skeletons 下标顺序遍历，两端顺序逐位一致。
 */
export function updateBarriers(s: GameState, dt: number): void {
  if (s.barriers.length === 0) return;
  const alive: Barrier[] = [];
  for (const b of s.barriers) {
    b.life -= dt;
    if (b.life <= 0) continue;
    const targets = new Set(b.targets);
    for (const p of sortedPlayers(s)) {
      if (p.id === b.ownerId || p.hp <= 0) continue;
      if (!targets.has(`p:${p.id}`)) continue;
      clampToBarrier(p, b);
    }
    for (let i = 0; i < s.skeletons.length; i += 1) {
      const sk = s.skeletons[i];
      if (sk === undefined || !sk.alive) continue;
      if (!targets.has(`sk:${i}`)) continue;
      clampToBarrier(sk, b);
    }
    alive.push(b);
  }
  s.barriers = alive;
}

/* ------------------------------------------------------- DOT 与状态计时 */

/**
 * 全部状态的计时与 DOT 结算（每帧一次，唯一入口）。
 *
 * 顺序固定：推进计时 → DOT 跳伤（走 `damageSkeleton`）→ 到期移除。
 * 跳伤放在移除之前，所以「最后一跳」不会因为状态剩 0.01 秒而丢掉。
 */
export function tickStatuses(s: GameState, dt: number): void {
  for (let i = 0; i < s.skeletons.length; i += 1) {
    const sk = s.skeletons[i];
    if (sk === undefined || !sk.alive) continue;
    tickHost(sk, dt, (amount, color, source) => {
      damageSkeleton(s, i, amount, { knockback: 0, color, source });
    });
  }
  // DOT 挂在**每个玩家自己的 statuses** 上，谁挂着谁掉血。
  // 只 tick `s.player` 会让「怪给 B 上的点燃」在 A 的机器上永远不结算。
  for (const p of sortedPlayers(s)) {
    tickHost(p, dt, (amount, color, source) => {
      hurtPlayer(s, amount, color, source, p);
    });
  }
}

/** 单个宿主的计时 + DOT。`hit` 由调用方注入（怪走 damageSkeleton，玩家走 hurtPlayer）。 */
function tickHost(
  host: StatusHost,
  dt: number,
  hit: (amount: number, color: string, source: DamageSource | undefined) => void,
): void {
  for (const st of host.statuses) {
    st.left -= dt;
    const def = STATUS[st.id];
    if (def.dot === undefined) continue;
    st.next -= dt;
    if (st.next > 0) continue;
    st.next += DOT_TICK_SECONDS;
    // 每跳伤害 = 定义值 × 层数 × 跳间隔（数值按「每秒」配，跳间隔换算一次）。
    // 状态记住的 `source` 一起交出去：自己的火墙给的点燃不会扣自己的血。
    hit(st.dot * st.stacks * DOT_TICK_SECONDS, def.color, st.source);
  }
  const alive = host.statuses.filter((st) => st.left > 0);
  host.statuses.length = 0;
  host.statuses.push(...alive);
}

/** 玩家掉血：走 `attack.ts::damagePlayer()`，和怪物出刀 / 弹道共用同一条路。 */
function hurtPlayer(
  s: GameState, amount: number, color: string, source: DamageSource | undefined,
  target: Player,
): void {
  damagePlayer(s, amount, {
    color,
    source,
    invuln: false,     // DOT 不吃无敌帧：站在火里翻滚不该免疫灼烧
    deathText: '你被持续伤害击倒了',
  }, target);
}
