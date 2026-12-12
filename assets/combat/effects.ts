/** Visual feedback, waypoint clamping and particle ticking. Pure state helpers. */

import { cos, sin } from '../net/trig.ts';
import { clamp } from '../shared/constants.ts';
import type { DamagePop, GameState, Player } from './state.ts';
import { BODY_RADIUS, findPath, nearestWalkable } from './world.ts';

export function burst(
  s: GameState, x: number, y: number, color: string, count: number, power: number,
): void {
  for (let i = 0; i < count; i += 1) {
    // determinism-ok: 粒子散布纯表现，不进状态、不进 hash、不参与判定
    const a = (Math.PI * 2 * i) / count + Math.random() * 0.5;
    // determinism-ok: 同上（粒子速度）
    const speed = power * (0.55 + Math.random() * 0.7);
    s.particles.push({
      x,
      y,
      vx: cos(a) * speed,
      vy: sin(a) * speed - 30,
      // determinism-ok: 粒子寿命，纯表现
      life: 0.45 + Math.random() * 0.35,
      max: 0.8,
      // determinism-ok: 粒子大小，纯表现
      size: 2 + Math.random() * 3,
      color,
    });
  }
}

/**
 * 屏幕中间那条横幅的唯一写入口（纯 V 层，不进 `S` / hash）。
 *
 * 联机 `step()` 对全体玩家各跑一遍，`withPlayer()` 把 `s.toastActorId` 绑成
 * 当前按 id 迭代的玩家：不是本机座位就丢掉这条提示，否则 A 切武器槽 / 喝药 /
 * 放技能时，B 端也会弹「已切换」「法力不足」这类别人的事件。共享系统在循环外
 * 调用时该字段为 null，传送门开启 / 时间耗尽等对全体同时发生的公共事件照常播报。
 * 两端仍跑同一份 `F`，这里只决定本机「看不看得见」。
 */
export function say(s: GameState, text: string): void {
  // view-only: toast 不进 hash、不参与判定，按本机座位 id 过滤只影响显示。
  if (s.toastActorId !== null && s.toastActorId !== s.me) return;
  s.toast = { text, life: 2.4 };
}

/**
 * 击杀 / 阵亡横幅的写入口（纯 V 层，不进 `S` / hash，2026-12-13）。
 *
 * 这两条提示由 `updateSkeletons` / `updateProjectiles` / `updateZones` /
 * `tickStatuses` 这类共享系统全局只跑一次地触发，此时 `withPlayer()` 已还原，
 * `toastActorId === null` —— 走 `say()` 会被当成「公共事件」，地图另一头也弹。
 *
 * 联机 PVP 改按伤害来源的 `fromPlayerId`（共享状态里的施法者 id，不含本机
 * 身份，两端一致）只给击杀者本人播；来源缺省（环境伤害 / 主动放弃）谁都不播。
 * 单机 / 非 PVP 沿用 `say()` 的原判据，行为不变。
 */
export function sayToKiller(s: GameState, text: string, killerId: string | undefined): void {
  // view-only: 只决定本机「看不看得见」，两端仍跑同一份 F。
  if (s.online && s.runKind === 'pvpve') {
    if (killerId === undefined || killerId !== s.me) return;
  } else if (s.toastActorId !== null && s.toastActorId !== s.me) return;
  s.toast = { text, life: 2.4 };
}

/**
 * Set a WORLD waypoint. The old one-screen clamp is gone: x/y are clamped to
 * the map bounds, an unwalkable target snaps to the nearest walkable cell, and
 * A* produces the route. Re-targeting the same cell reuses the existing path
 * so the attack-chase loop does not run A* on every frame.
 */
export function setTarget(s: GameState, x: number, y: number): void {
  const margin = 16;
  const px = clamp(x, margin, s.map.pxWid - margin);
  const py = clamp(y, margin, s.map.pxHei - margin);
  const spot = nearestWalkable(s.world, px, py);
  const moved = Math.sqrt((spot.x - s.target.x) * (spot.x - s.target.x) + (spot.y - s.target.y) * (spot.y - s.target.y)) >= 12;
  s.target.x = spot.x;
  s.target.y = spot.y;
  if (moved || s.path.length === 0) {
    // 传玩家的真实碰撞半径：拉直时要按"身体过不过得去"判，不能只判中心线。
    s.path = findPath(s.world, { x: s.player.x, y: s.player.y }, spot, BODY_RADIUS);
  }
}

/**
 * 站桩：清掉落点 / 攻击指令、速度归零。
 *
 * 三处「站桩」共用它 —— 引导传送门（`extraction.ts`）、读条技能、砸可破坏物
 * （`destructibles.ts`）。抽在这里是因为规则完全一样：站桩期间玩家既不能走、
 * 也不能攻击，只能等或者挨打。
 */
export function pinPlayer(s: GameState): void {
  s.moveMode = 'idle';
  s.path = [];
  s.target = { x: s.player.x, y: s.player.y };
  s.attackOrder = false;
  s.targetEnemy = null;
  s.targetPlayerId = null;
  s.pickupTarget = null;
  s.player.vx = 0;
  s.player.vy = 0;
}

/**
 * 只停走位，不动其它意图（2026-12-03）。
 *
 * 与 `pinPlayer()` 的区别：后者是「站桩」，会连攻击指令 / 锁定目标 / 拾取
 * 一起清掉；这里只是「不再追这个目标」，玩家可能还有别的指令，不能顺手清。
 *
 * 指向性技能在释放或取消时调用：追击帧每帧 `setTarget(目标坐标)` 点亮
 * `moveMode='point'`，只把 `castTarget` 置空的话，`walk()` 下一帧仍会朝
 * 残留落点走 —— 释放后继续追人、丢失视野后走到目标消失的位置。
 *
 * **必须在 `withPlayer(s, p)` 上下文里调**：`s.target/path/moveMode` 全是
 * `s.player.intent` 的代理，共享系统按 `sortedPlayers` 遍历时不能写错人。
 * `p` 由调用方显式传入（就是当前按 id 迭代的那个玩家），不读 `s.player`
 * 本机上下文 —— 判定层的 `s.player` 读取有只许降的预算。
 */
export function stopChase(s: GameState, p: Player): void {
  s.target = { x: p.x, y: p.y };
  s.path = [];
  s.moveMode = 'idle';
  p.vx = 0;
  p.vy = 0;
}

export function tickToast(s: GameState, dt: number): void {
  if (!s.toast) return;
  s.toast.life -= dt;
  if (s.toast.life <= 0) s.toast = null;
}

export function tickParticles(s: GameState, dt: number): void {
  for (const part of s.particles) {
    part.life -= dt;
    part.x += part.vx * dt;
    part.y += part.vy * dt;
    part.vy += 300 * dt;
  }
  s.particles = s.particles.filter((part) => part.life > 0);
}

/* ---------------------------------------------------------------- 伤害跳字 */

/** 跳字存活秒数；与粒子同一条 `dt` 时间轴，追帧多步时自然一起衰减。 */
export const DAMAGE_POP_LIFE = 0.85;
/** 与玩家交锋的字号（我打其他玩家 / 其他玩家打我）。 */
export const DAMAGE_POP_SIZE_PLAYER = 22;
/** 与怪物交锋的字号（我打怪物 / 怪物打我）。 */
export const DAMAGE_POP_SIZE_MONSTER = 14;
/** 我打出去的白黄 / 我挨打的红。 */
export const DAMAGE_POP_COLOR_OUTGOING = '#fff3c4';
export const DAMAGE_POP_COLOR_INCOMING = '#ff6b6b';
/** 队列上限：一次大范围溅射可以打出很多段伤害，别让表现队列无限涨。 */
const DAMAGE_POP_MAX = 48;

/**
 * 两个伤害出口在**扣血当帧**调用。记录的是「这一击的事实」（谁打谁、扣了多少），
 * 不含任何本机身份判断；要不要显示、显示多大，交给 `damagePopStyle()` 在 V 层决定。
 */
export function pushDamagePop(
  s: GameState,
  info: Omit<DamagePop, 'drift' | 'life' | 'max'>,
): void {
  // 同帧多段伤害按队列长度错列，不用 Math.random：判定层禁随机，这里也不必。
  const drift = ((s.damagePops.length % 3) - 1) * 11;
  s.damagePops.push({ ...info, drift, life: DAMAGE_POP_LIFE, max: DAMAGE_POP_LIFE });
  if (s.damagePops.length > DAMAGE_POP_MAX) {
    s.damagePops.splice(0, s.damagePops.length - DAMAGE_POP_MAX);
  }
}

export function tickDamagePops(s: GameState, dt: number): void {
  for (const pop of s.damagePops) pop.life -= dt;
  s.damagePops = s.damagePops.filter((pop) => pop.life > 0);
}

export interface DamagePopStyle {
  readonly size: number;
  readonly color: string;
}

/**
 * **V 层规则**：这条跳字该不该画在本机画面上、该多大。
 *
 * 只画与「我」相关的四类：我打其他玩家 / 我打怪（`fromPlayerId === me`）、
 * 其他玩家打我 / 怪打我（`targetPlayerId === me` 且施加方是玩家或怪）。
 * 与我无关的互殴、环境伤害一律不画。字号按**对手类型**：对手是玩家 = 大，
 * 对手是怪 = 小。判定层不调用本函数，`me` 由绘制层传入。
 */
export function damagePopStyle(pop: DamagePop, me: string): DamagePopStyle | null {
  const outgoing = pop.fromPlayerId === me
    && !(pop.target === 'player' && pop.targetPlayerId === me);
  const incoming = pop.target === 'player' && pop.targetPlayerId === me
    && (pop.sourceOwner === 'player' || pop.sourceOwner === 'monster');
  if (!outgoing && !incoming) return null;
  const versusPlayer = outgoing
    ? pop.target === 'player'
    : pop.sourceOwner === 'player';
  return {
    size: versusPlayer ? DAMAGE_POP_SIZE_PLAYER : DAMAGE_POP_SIZE_MONSTER,
    color: incoming ? DAMAGE_POP_COLOR_INCOMING : DAMAGE_POP_COLOR_OUTGOING,
  };
}
