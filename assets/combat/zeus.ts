/**
 * 天威 `zeus` 五技能机制（2026-12-01）
 *
 * 正本：`docs/design/skills-mechanics-redesign.md` **v2.4 §2**（整条替换
 * `starmap-skills.md` §4.3 的旧几何）；美术规格：`forgeax-天威线技能美术规格.md` v2。
 *
 * 帧同步纪律（docs/net-sync-design.md §1.2）：
 * - 全部共享状态放 `GameState` 顶层 `seals` / `ruleZones`，进 `SHARED_KEYS` 与 hash；
 * - 目标一律按 `key` 排序遍历（玩家 `p:<id>` / 怪 `sk:<下标>`），不读 `s.me` / 相机；
 * - `updateZeus()` 在 `stepAll()` 的共享系统区**全局只跑一次**；
 * - 施法者由 `withPlayer()` 上下文里的 `s.player` 给出，与既有 `hit()` 同口径；
 * - **统一判定**（v2.4 §1.1）：PVP / PVE 同一份 resolver、同一个目标数上限，
 *   怪「无蓝 / 不读心」只体现在行为监听的结果上，不另写一套形态。
 *
 * 数值口径：表里的 `damage / reach / width` 由 `skill.xlsx` 驱动；下表常量是
 * v2.4 §2 明确写死、表里没有对应列的设计初值（印记时长 / tick / 内置 CD 等）。
 */

import { atan2 } from '../net/trig.ts';
import { damagePlayer, damageSkeleton } from './attack.ts';
import { canStand } from './movement.ts';
import { walkable } from './world.ts';
import { sortedPlayers } from './players.ts';
import { playerSource } from './source.ts';
import { applyStatus, statusOf } from './status.ts';
import type {
  GameState, Player, Skeleton, SkillFxKind, ZeusSeal, RuleZone,
} from './state.ts';

/* ------------------------------------------------------------ 设计初值常量
 * v2.4 §2 的数值白值：表里没有列可承载，集中放这里便于以后入表。
 */
/** 雷印窗口 3s（用户 2026-12-03：4→3）；绘制格数从本常量取，不再硬编码。 */
export const ZEUS_SPARK_LIFE = 3;
export const ZEUS_SPARK_CHAIN_RADIUS = 140;
export const ZEUS_FIELD_LIFE = 3;
export const ZEUS_FIELD_TICK = 0.5;
export const ZEUS_FIELD_TICK_DAMAGE = 6;
export const ZEUS_EDICT_LIFE = 6;
export const ZEUS_EDICT_CD = 1;
export const ZEUS_EDICT_CHASE = 20;
/** 带感电 / 湿身的目标额外吃的雷伤（在圆内全体基础伤之上）。 */
export const ZEUS_CURTAIN_MARK_BONUS = 20;

/** `resolveSkill()` 只需要这几列；用结构类型，避免 `skills.ts ↔ zeus.ts` 循环 import。 */
export interface ZeusDef {
  readonly id: string;
  readonly name: string;
  readonly damage: number;
  readonly reach: number;
  readonly width: number;
}

interface ZTarget {
  readonly key: string;
  readonly x: number;
  readonly y: number;
  readonly d2: number;
  readonly player: Player | null;
  readonly skIndex: number;
  readonly host: Player | Skeleton;
}

const ZEUS_COLOR = '#c084fc';

function byKey(a: ZTarget, b: ZTarget): number {
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}
function bySeal(a: ZeusSeal, b: ZeusSeal): number {
  const ak = `${a.kind}:${a.ownerId}:${a.target}`;
  const bk = `${b.kind}:${b.ownerId}:${b.target}`;
  return ak < bk ? -1 : ak > bk ? 1 : 0;
}

/** 按 key 排序收集半径内的敌对目标（玩家 + 活怪）。距离用 d²，破平用 key。 */
function collectTargets(
  s: GameState, x: number, y: number, radius: number, actorId: string,
): ZTarget[] {
  const out: ZTarget[] = [];
  const r2 = radius * radius;
  for (const p of sortedPlayers(s)) {
    if (p.id === actorId || p.hp <= 0) continue;
    const dx = p.x - x;
    const dy = p.y - y;
    const d2 = dx * dx + dy * dy;
    if (d2 > r2) continue;
    out.push({ key: `p:${p.id}`, x: p.x, y: p.y, d2, player: p, skIndex: -1, host: p });
  }
  for (let i = 0; i < s.skeletons.length; i += 1) {
    const sk = s.skeletons[i];
    if (sk === undefined || !sk.alive) continue;
    const dx = sk.x - x;
    const dy = sk.y - y;
    const d2 = dx * dx + dy * dy;
    if (d2 > r2) continue;
    out.push({ key: `sk:${i}`, x: sk.x, y: sk.y, d2, player: null, skIndex: i, host: sk });
  }
  out.sort(byKey);
  return out;
}

function findTarget(s: GameState, key: string): ZTarget | null {
  if (key.startsWith('p:')) {
    const id = key.slice(2);
    const p = sortedPlayers(s).find((q) => q.id === id);
    if (p === undefined || p.hp <= 0) return null;
    return { key, x: p.x, y: p.y, d2: 0, player: p, skIndex: -1, host: p };
  }
  const index = Number(key.slice(3));
  const sk = s.skeletons[index];
  if (sk === undefined || !sk.alive) return null;
  return { key, x: sk.x, y: sk.y, d2: 0, player: null, skIndex: index, host: sk };
}

/** `bolt()` 的走廊判据逐字一致：along ∈ [0, reach]，side ≤ width + 18。 */
function inCorridor(
  actor: Player, t: ZTarget, aim: { x: number; y: number },
  reach: number, half: number,
): boolean {
  const dx = aim.x - actor.x;
  const dy = aim.y - actor.y;
  const d = Math.sqrt(dx * dx + dy * dy) || 1;
  const ux = dx / d;
  const uy = dy / d;
  const rx = t.x - actor.x;
  const ry = t.y - actor.y;
  const along = rx * ux + ry * uy;
  const side = Math.abs(rx * uy - ry * ux);
  return along >= 0 && along <= reach && side <= half;
}

function damageTarget(
  s: GameState, t: ZTarget, amount: number,
  source: ReturnType<typeof playerSource>, breaksCast = false,
  /**
   * 引雷引爆无视无敌帧（用户 2026-12-03）。默认 false = 攻击类伤害照常吃
   * 闪避 / 受击硬直；只有 spark 引爆与它的到期传导传 true。怪没有无敌帧，
   * 这一路对 `damageSkeleton` 无影响。
   */
  ignoreInvuln = false,
): void {
  if (t.player !== null) {
    damagePlayer(s, amount, {
      color: ZEUS_COLOR, source, breaksCast, invuln: !ignoreInvuln,
    }, t.player);
  } else {
    damageSkeleton(s, t.skIndex, amount, { source, color: ZEUS_COLOR, knockback: 0 });
  }
}

/** 视觉事件只写不读；落点用真实目标坐标，绘制层不再 seeded 占位。 */
function pushFx(
  s: GameState, kind: SkillFxKind, x: number, y: number,
  angle: number, reach: number, max: number,
): void {
  s.skillFx.push({ kind, x, y, angle, reach, life: max, max });
}

/* ------------------------------------------------------------------ 五个技能 */

/** 引雷：挂感电 + 4s 雷印；施法 / 闪避 / 位移引爆（见 updateZeus），到期也炸一次。 */
function sparkCall(
  s: GameState, def: ZeusDef, aim: { x: number; y: number }, damage: number,
): void {
  const actor = s.player;
  const source = playerSource(def.id, def.name, actor.id);
  const targets = collectTargets(s, actor.x, actor.y, def.reach + def.width + 18, actor.id)
    .filter((t) => inCorridor(actor, t, aim, def.reach, def.width + 18));
  for (const t of targets) {
    applyStatus(t.host, 'shock', { source });
    // 内置 8s CD 已去掉（用户 2026-12-03）：同一施法者对同一目标仍只留一颗印，
    // 但引爆后可以立刻再挂，不再有「8 秒内不能对他刷引爆」的限制。
    s.seals = s.seals.filter((se) => !(se.kind === 'spark' && se.target === t.key
      && se.ownerId === actor.id));
    s.seals.push({
      kind: 'spark', ownerId: actor.id, target: t.key,
      // 口径 B：引爆伤害吃法术系数加成，与判定层 / 悬停框同一份 breakdown 结果。
      life: ZEUS_SPARK_LIFE, cd: 0, damage,
    });
    pushFx(s, 'zeusSealApply', t.x, t.y, 0, 40, 1.2);
  }
}

/** 天雷贯落：r70 落地伤害 + slow，并留 3s 雷场（每 0.5s 6 伤 + 续感电）。 */
function skyBolt(
  s: GameState, def: ZeusDef, aim: { x: number; y: number }, damage: number,
): void {
  const actor = s.player;
  const source = playerSource(def.id, def.name, actor.id);
  const radius = def.width;
  for (const t of collectTargets(s, aim.x, aim.y, radius, actor.id)) {
    damageTarget(s, t, damage, source);
    applyStatus(t.host, 'slow', { source });
    applyStatus(t.host, 'shock', { source });
  }
  s.zoneSeq += 1;
  const zone: RuleZone = {
    uid: s.zoneSeq, x: aim.x, y: aim.y, radius,
    life: ZEUS_FIELD_LIFE, max: ZEUS_FIELD_LIFE,
    next: ZEUS_FIELD_TICK, ticks: 0, ownerId: actor.id,
  };
  s.ruleZones.push(zone);
  pushFx(s, 'thunderField', aim.x, aim.y, -Math.PI / 2, radius, 1.2);
}

/** 神权敕令：300px 雷走廊 32 伤 + 6s 敕令印；其它技能命中追 20 雷伤。 */
function divineEdict(
  s: GameState, def: ZeusDef, aim: { x: number; y: number }, damage: number,
): void {
  const actor = s.player;
  const source = playerSource(def.id, def.name, actor.id);
  const targets = collectTargets(s, actor.x, actor.y, def.reach + def.width + 18, actor.id)
    .filter((t) => inCorridor(actor, t, aim, def.reach, def.width + 18));
  for (const t of targets) {
    damageTarget(s, t, damage, source);
    applyStatus(t.host, 'shock', { source });
    s.seals = s.seals.filter((se) => !(se.kind === 'edict' && se.target === t.key
      && se.ownerId === actor.id));
    s.seals.push({
      kind: 'edict', ownerId: actor.id, target: t.key,
      life: ZEUS_EDICT_LIFE, cd: 0, damage: ZEUS_EDICT_CHASE,
    });
  }
  pushFx(s, 'edictContract', actor.x, actor.y,
    atan2(aim.y - actor.y, aim.x - actor.x), def.reach, 1.5);
}

/**
 * 诸神雷狱：**以自己为中心的圆**，圆内所有敌人都受伤；带 `shock` / `wet` 的目标额外吃 20。
 * 美术优化方案 v1（2026-12-04）：一条圆域 fx 只画严格正圆边界环，再按结算目标
 * 逐个 spawn 落雷 fx —— **视觉落点数 == 结算目标数**（沿用 heraPull 的逐目标 pushFx 口径）。
 */
function thunderCurtain(s: GameState, def: ZeusDef, damage: number): void {
  const actor = s.player;
  const source = playerSource(def.id, def.name, actor.id);
  const radius = def.reach;
  for (const t of collectTargets(s, actor.x, actor.y, radius, actor.id)) {
    const marked = statusOf(t.host, 'shock') !== null || statusOf(t.host, 'wet') !== null;
    damageTarget(s, t, damage + (marked ? ZEUS_CURTAIN_MARK_BONUS : 0), source);
    pushFx(s, 'thunderBolt', t.x, t.y, -Math.PI / 2, 40, 1.8);
  }
  pushFx(s, 'thunderCurtain', actor.x, actor.y, -Math.PI / 2, radius, 1.8);
}

/** 天后威罚：最近 1 个目标拉到身前 120px + root 1.5s；撞墙停在墙边。 */
/**
 * 天后威罚：**以自己为中心**，引导后把圆内所有敌人（玩家 + 怪）拉到身前，
 * 保留落地伤害与 `root` 1.5s。多目标按 key 顺序在身前排开（垂直方向错 24px），
 * 目标已在身前时仍按 0.55 倍距离继续拉近，绝不会把近处目标推远。
 * 逐段 8px 推进，撞墙停在墙边（纯算术，不用 Math.cos/sin）。
 */
function heraPull(s: GameState, def: ZeusDef, damage: number): void {
  const actor = s.player;
  const source = playerSource(def.id, def.name, actor.id);
  const targets = collectTargets(s, actor.x, actor.y, def.reach, actor.id);
  const n = targets.length;
  for (let i = 0; i < n; i += 1) {
    const t = targets[i];
    if (t === undefined) continue;
    damageTarget(s, t, damage, source, true);
    applyStatus(t.host, 'root', { source });

    const vx = t.x - actor.x;
    const vy = t.y - actor.y;
    const vd = Math.sqrt(vx * vx + vy * vy) || 1;
    const ux = vx / vd;
    const uy = vy / vd;
    const goalDist = vd > def.width ? def.width : vd * 0.55;
    const sideOff = n > 1 ? (i - (n - 1) / 2) * 24 : 0;
    const goalX = actor.x + ux * goalDist - uy * sideOff;
    const goalY = actor.y + uy * goalDist + ux * sideOff;

    const can = (x: number, y: number): boolean => (t.player !== null
      ? canStand(s.world, x, y)
      : walkable(s.world, x, y));
    let cx = t.x;
    let cy = t.y;
    for (let step = 0; step < 60; step += 1) {
      const dx = goalX - cx;
      const dy = goalY - cy;
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d <= 8) break;
      const nx = cx + (dx / d) * 8;
      const ny = cy + (dy / d) * 8;
      if (!can(nx, ny)) break;
      cx = nx;
      cy = ny;
    }
    const mdx = cx - t.x;
    const mdy = cy - t.y;
    const moved = Math.sqrt(mdx * mdx + mdy * mdy);
    if (t.player !== null) {
      t.player.x = cx;
      t.player.y = cy;
    } else {
      const sk = s.skeletons[t.skIndex];
      if (sk !== undefined) { sk.x = cx; sk.y = cy; }
    }
    pushFx(s, 'heraPull', t.x, t.y,
      atan2(actor.y - t.y, actor.x - t.x), moved, 1.2);
  }
}

/**
 * `resolveSkill()` 的唯一早退入口。返回 true = 天威新机制已经结算完，
 * 不要再跑旧的几何伤害；false = 交给原有 bolt / strike 分派（零回归）。
 */
export function resolveZeusSkill(
  s: GameState, def: ZeusDef, aim: { x: number; y: number }, damage: number,
): boolean {
  switch (def.id) {
    case 'spark_call': sparkCall(s, def, aim, damage); break;
    case 'sky_bolt': skyBolt(s, def, aim, damage); break;
    case 'divine_edict': divineEdict(s, def, aim, damage); break;
    case 'ult_zeus': thunderCurtain(s, def, damage); break;
    case 'ult_hera': heraPull(s, def, damage); break;
    default: return false;
  }
  return true;
}

/* ------------------------------------------------------------ 共享系统（全局一次） */

/** 目标在窗口里「做了动作」：玩家施法 / 闪避 / 位移；怪出刀 / 移动。普通走位不算。 */
function targetActed(s: GameState, t: ZTarget): boolean {
  if (t.player !== null) {
    return t.player.cast !== null || t.player.dodge > 0 || t.player.dash !== null;
  }
  const sk = s.skeletons[t.skIndex];
  return sk !== undefined && (sk.swing > 0 || sk.moving);
}

function detonate(s: GameState, seal: ZeusSeal, t: ZTarget | null, expired: boolean): void {
  const source = playerSource('spark_call', '引雷', seal.ownerId);
  if (t !== null) {
    // 引爆（含到期那一炸）与其传导都无视无敌帧：闪避不再是无伤解印。
    damageTarget(s, t, seal.damage, source, false, true);
    if (t.player !== null) {
      // 引爆打断读条：直接清 cast，不依赖 castBreak 的座位上下文。
      t.player.cast = null;
      t.player.castPose = 0;
    }
    pushFx(s, 'zeusSealBurst', t.x, t.y, 0, 40, 0.6);
    if (expired) {
      // 同一套判定作用在怪身上：到期未触发也自动引爆 + 140px 传导 18 伤。
      for (const other of collectTargets(s, t.x, t.y, ZEUS_SPARK_CHAIN_RADIUS, seal.ownerId)) {
        if (other.key === t.key) continue;
        damageTarget(s, other, seal.damage, source, false, true);
      }
    }
  }
  // 引爆即移除印：不再留 life=0 / cd=8 的残留记录（内置 CD 已去掉）。
  // 两端同一 tick 判引爆、同一 tick 移除，seals 进 hash 仍逐位一致。
  s.seals = s.seals.filter((x) => x !== seal);
}

/**
 * 其它技能命中带敕令印的目标时追一道雷。由 `skills.ts::hit() / hitPlayer()`
 * 在技能命中的公共出口调用；`bySkillId === 'divine_edict'` 自己不触发。
 */
export function onZeusHit(
  s: GameState, actorId: string, targetKey: string, bySkillId: string,
): void {
  if (bySkillId === 'divine_edict') return;
  const source = playerSource('divine_edict', '神权敕令', actorId);
  for (const seal of s.seals) {
    if (seal.kind !== 'edict' || seal.ownerId !== actorId
      || seal.target !== targetKey || seal.life <= 0 || seal.cd > 0) continue;
    const t = findTarget(s, targetKey);
    if (t === null) continue;
    damageTarget(s, t, seal.damage, source);
    applyStatus(t.host, 'shock', { source });
    seal.cd = ZEUS_EDICT_CD;
    pushFx(s, 'zeusSealBurst', t.x, t.y, 0, 20, 0.25);
  }
}

/**
 * 由 `stepAll()` 在共享系统区调用一次：印记倒计时 / 行为引爆 / 雷场 tick。
 * 每次先按稳定键排序，保证两端数组顺序逐位一致（hash 按数组下标序列化）。
 */
export function updateZeus(s: GameState, dt: number): void {
  s.seals.sort(bySeal);
  s.ruleZones.sort((a, b) => a.uid - b.uid);

  for (const seal of [...s.seals]) {
    if (seal.kind === 'edict') {
      if (seal.cd > 0) seal.cd -= dt;
      seal.life -= dt;
      if (seal.life <= 0) s.seals = s.seals.filter((x) => x !== seal);
      continue;
    }
    // spark 印只可能处于「倒计时中」：引爆时 detonate 已把它从 seals 移除，
    // 不再有 life<=0 / cd>0 的残留记录要等冷却结束才回收。
    seal.life -= dt;
    const t = findTarget(s, seal.target);
    const acted = t !== null && targetActed(s, t);
    if (acted || seal.life <= 0) detonate(s, seal, t, seal.life <= 0);
  }

  for (const zone of [...s.ruleZones]) {
    zone.life -= dt;
    zone.next -= dt;
    if (zone.next <= 0 && zone.life > 0) {
      zone.next += ZEUS_FIELD_TICK;
      zone.ticks += 1;
      const source = playerSource('sky_bolt', '天雷贯落', zone.ownerId);
      for (const t of collectTargets(s, zone.x, zone.y, zone.radius, zone.ownerId)) {
        damageTarget(s, t, ZEUS_FIELD_TICK_DAMAGE, source);
        applyStatus(t.host, 'shock', { source });
      }
    }
    if (zone.life <= 0) s.ruleZones = s.ruleZones.filter((x) => x !== zone);
  }
}
