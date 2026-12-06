/**
 * 弹道运行时 —— 把纯飞行逻辑（`projectiles.ts`）接到战局状态上。
 *
 * **两类远程攻击在这里共用一条管道**（用户 2026-11-16 的要求）：
 *
 * | 形态 | 谁在用 | 行为 |
 * |:--|:--|:--|
 * | 指向性 `locked` | 法杖能量球（点中的那一只 / 那个人） | 飞行中朝目标转向、一直追踪；撞墙才失手 |
 * | 非指向性 `directional` | 普通攻击弓箭、怪物弓手、火球 | 只认起手角度，之后不修正；走位能躲、打空是合法结果 |
 *
 * 普攻弓箭 2026-12-06 从 `locked` 改成 `directional`（用户「箭的不能追踪，法杖的可以追踪」）：
 * 只动 `attack-spec.ts::RANGED_WEAPON` 与 `projectile.xlsx::arrow` 这两处，
 * 指向性技能（`ult_artemis` 的月狩箭等）各自读自己的表行，一行都没碰。
 *
 * 「形态」与「弹道原型」是两件事：`attack-spec.ts` 决定 targeting，本模块按
 * `projectile.xlsx` 的一行决定 速度 / 射程 / 碰撞半径 / 溅射 / 穿透 / 追踪率 /
 * 元素 / 落地留什么。加一种弹（毒箭、冰锥、追踪飞弹）= 表里加一行 + 引用它的
 * 地方写一个 id，**不用改本文件**。
 *
 * 伤害仍然只有一个出口：打怪走 `damageSkeleton()`（击杀 / 掉落 / 撞墙 / 经验全在
 * 那一条路上），打人走 `damagePlayer()`（和怪物出刀、DOT 共用一套无敌帧与耐久）。
 */

import { atan2 } from '../net/trig.ts';
import { projectile as projectileRows } from '../resource/generated/projectile.ts';
import { countOf, takeOneFromBag } from '../meta/inventory.ts';
import { ARROW_ID, ENERGY_ORB_ID, type AttackOwner } from './attack-spec.ts';
import { damagePlayer, damageSkeleton } from './attack.ts';
import { wearWeapon } from './durability.ts';
import { burst } from './effects.ts';
import {
  advanceProjectiles, makeProjectile,
  type CollisionQuery, type HitTarget, type Projectile, type ProjectileHit, type ProjectileImpact,
} from './projectiles.ts';
import { applyElement, spawnZone } from './reactions.ts';
import { APOLLO_MARK_TICKS, APOLLO_REVEAL_TICKS } from './skills.ts';
import { monsterSource, playerSource, type DamageSource } from './source.ts';
import { applyStatus, ELEMENT_STATUS, STATUS, statusOf } from './status.ts';
import { playerById, sortedPlayers } from './players.ts';
import { blocks, inBounds } from './world.ts';
import type { ElementId, GameState, Player, StatusId } from './state.ts';

/**
 * 弹道在**躯干高度**飞，不在地上爬：`y` 用脚底坐标减掉这个抬升，
 * 所以一支箭看起来是「从弓上射出去」而不是「贴地面滑过去」。
 * 命中判定与绘制读的是同一个抬升，不会出现「画在身上、判定在脚下」。
 */
export const BODY_LIFT = 26;

/** 命中判定用的身体半径（目标半径 + 弹道自身 hit_radius 才是最终容错）。 */
const MONSTER_BODY_RADIUS = 18;
const PLAYER_BODY_RADIUS = 20;

/** `energy_orb` 是法杖普攻专属视觉（独立能量球，见 `paint.ts::drawEnergyOrb`）。 */
export type ProjectileVisual = 'arrow' | 'orb' | 'energy_orb';

/** 玩家普通攻击的弹道原型：铭刻「直接命中」与「不推怪」都按它判别。 */
function isBasicShot(specId: string): boolean {
  return specId === ARROW_ID || specId === ENERGY_ORB_ID;
}

/** 弹道原型（`projectile.xlsx` 一行 + 类型收窄）。 */
export interface ProjectileProfile {
  readonly id: string;
  readonly name: string;
  readonly speed: number;
  readonly range: number;
  readonly hitRadius: number;
  readonly splashRadius: number;
  readonly pierce: number;
  /** 每秒最大转向弧度；0 = 不追踪（非指向性）。 */
  readonly homing: number;
  readonly element: ElementId | null;
  readonly status: StatusId | null;
  readonly zoneRadius: number;
  readonly zoneLife: number;
  readonly visual: ProjectileVisual;
  readonly hint: string;
}

/**
 * 表 → 运行时的**唯一 join 点**。元素 / 状态写成表里的字符串，所以拼错不是
 * 「悄悄没有效果」，而是启动就抛错 —— 和 `skills.ts` / `status.ts` 同一套纪律。
 */
function buildProfiles(): Record<string, ProjectileProfile> {
  const out: Record<string, ProjectileProfile> = {};
  for (const row of projectileRows) {
    const id = String(row.id);
    const element = row.element === '' ? null : (row.element as ElementId);
    if (element !== null && ELEMENT_STATUS[element] === undefined) {
      throw new Error(`projectile.xlsx::${id} 的 element=${row.element} 不是六权能之一`);
    }
    const status = row.status === '' ? null : (row.status as StatusId);
    if (status !== null && STATUS[status] === undefined) {
      throw new Error(`projectile.xlsx::${id} 的 status=${row.status} 不在 status.xlsx 里`);
    }
    const visual: ProjectileVisual = row.visual === 'arrow' ? 'arrow'
      : row.visual === 'energy_orb' ? 'energy_orb' : 'orb';
    out[id] = Object.freeze({
      id,
      name: row.name,
      speed: row.speed,
      range: row.range,
      hitRadius: row.hit_radius,
      splashRadius: row.splash_radius,
      pierce: row.pierce,
      homing: row.homing,
      element,
      status,
      zoneRadius: row.zone_radius,
      zoneLife: row.zone_life,
      visual,
      hint: row.hint,
    });
  }
  return out;
}

export const PROJECTILES: Readonly<Record<string, ProjectileProfile>> = Object.freeze(buildProfiles());

export function projectileProfile(id: string): ProjectileProfile {
  const profile = PROJECTILES[id];
  if (profile === undefined) {
    throw new Error(`projectile.xlsx 里没有 id=${id}，弹道没有数值可用`);
  }
  return profile;
}

/* ------------------------------------------------------------ 发射 */

export interface FireOptions {
  readonly owner: AttackOwner;
  /**
   * 发射者玩家 id。省略时按 `s.player.id` 取 —— 所有发射点都在 `withPlayer()`
   * 上下文里，两端对同一个玩家算出同一个 id。命中结算要用它找武器主人。
   */
  readonly ownerId?: string;
  readonly projectileId: string;
  readonly damage: number;
  /** 出手点（脚底世界坐标；函数内部抬到躯干高度）。 */
  readonly from: { x: number; y: number };
  /** 指向性：锁定的怪物下标。null / 省略 = 非指向性。 */
  readonly targetIndex?: number | null;
  /** 指向性：锁定的**另一个玩家** id（法杖普攻）；与 `targetIndex` 互斥。 */
  readonly targetPlayerId?: string | null;
  /** 非指向性：朝这个世界坐标飞。省略时用 `angle`。 */
  readonly aim?: { x: number; y: number } | null;
  /** 非指向性且没有 `aim` 时的角度（弧度）。 */
  readonly angle?: number;
  /**
   * 「在光标那一点就收」的飞行距离上限（世界像素）。
   *
   * 地面瞄准的弹道法术（火球）需要它：玩家点的是**落点**，不是方向。
   * 不给这个值时弹道飞到原型射程尽头才消散 —— 那是弓箭的行为（直着穿过去），
   * 不是「往那儿丢一颗球」。
   */
  readonly aimRange?: number;
  /** 来源标签（技能 id / 武器 id），只用于表现与投影。 */
  readonly sourceId: string;
}

/** 怪物在 `HitTarget` 里的 id 约定：`m<下标>`。玩家恒为 `player`。 */
export function monsterTargetId(index: number): string {
  return `m${index}`;
}

export function monsterIndexOf(id: string): number | null {
  if (!id.startsWith('m')) return null;
  const n = Number(id.slice(1));
  return Number.isInteger(n) ? n : null;
}

/**
 * 发射一发。指向性要求目标活着；目标已经死了就退化成「朝它最后的位置直飞」
 * （不凭空吞掉一次出手，玩家不会觉得「按了没反应」）。
 */
export function fireProjectile(s: GameState, options: FireOptions): Projectile | null {
  const profile = projectileProfile(options.projectileId);
  const from = { x: options.from.x, y: options.from.y - BODY_LIFT };

  let targetId: string | null = null;
  let angle = options.angle ?? 0;
  const index = options.targetIndex ?? null;
  const target = index === null ? undefined : s.skeletons[index];
  if (target !== undefined && target.alive) {
    targetId = monsterTargetId(index as number);
    angle = atan2(target.y - BODY_LIFT - from.y, target.x - from.x);
  } else if (options.targetPlayerId !== undefined && options.targetPlayerId !== null) {
    // 法杖能量球打另一个玩家：`collectTargets()` 里玩家的 id 就是实体 id，
    // 所以 homing 每子步追的是同一个人，两端读同一份 S 得到同一条弹道。
    const foe = playerById(s, options.targetPlayerId);
    if (foe !== null && foe.hp > 0) {
      targetId = foe.id;
      angle = atan2(foe.y - BODY_LIFT - from.y, foe.x - from.x);
    }
  } else if (options.aim !== undefined && options.aim !== null) {
    angle = atan2(options.aim.y - BODY_LIFT - from.y, options.aim.x - from.x);
  }

  s.projectileSeq += 1;
  const wanted = options.aimRange !== undefined && options.aimRange > 0
    ? options.aimRange
    : profile.range;
  // 月狩穿云是指定目标释放：从命中目标集里取离 aim 最近的敌对目标，
  // 让 homing 每子步都追这个人（可被障碍阻挡，不穿墙）。
  if (targetId === null && options.sourceId === 'ult_artemis' && options.aim !== undefined && options.aim !== null) {
    const aim2 = options.aim;
    let best: string | null = null;
    let bestD2 = Infinity;
    for (const t of collectTargets(s)) {
      const dx = t.x - aim2.x;
      const dy = t.y - aim2.y;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestD2) { bestD2 = d2; best = t.id; }
    }
    targetId = best;
  }
  const made = makeProjectile({
    id: `shot-${s.projectileSeq}`,
    specId: profile.id,
    owner: options.owner,
    ownerId: options.owner === 'player' ? (options.ownerId ?? s.player.id) : null,
    x: from.x,
    y: from.y,
    angle,
    speed: profile.speed,
    damage: options.damage,
    targetId,
    homing: profile.homing,
    pierce: profile.pierce,
    range: Math.min(profile.range, wanted),
    hitRadius: profile.hitRadius,
  });
  s.projectiles.push(made);
  s.projectileStats.fired += 1;
  if (options.owner === 'player') s.projectileStats.playerFired += 1;
  // 出手的一小簇火花：远程攻击必须「看得见从哪出去的」，否则读成凭空掉血。
  burst(s, from.x, from.y,
    profile.visual === 'energy_orb' ? '#7de3ff'
      : profile.visual === 'orb' ? '#fb923c' : '#e8e4d8', 5, 80);
  return made;
}

/* ------------------------------------------------------------ 推进 */

function terrainQuery(s: GameState): CollisionQuery {
  const w = s.world;
  return {
    // 月华穿云：可穿墙的探测箭（§4.1）；其余弹道按地形正常阻挡。
    blocks: (x, y, p) => p.specId === 'moon_piercer_arrow' ? false : blocks(w, x, y),
    inBounds: (x, y) => inBounds(w, x, y),
  };
}

/**
 * 本帧可被命中的身体：**所有玩家** + 全部活着的怪（都在躯干高度）。
 *
 * 只收本机玩家是错的：同一支箭在 A 的机器上打中 A、在 B 的机器上打中 B，
 * 两端的血就不是一个故事了。命中集合必须来自共享状态。
 */
function collectTargets(s: GameState): HitTarget[] {
  const targets: HitTarget[] = [];
  for (const p of sortedPlayers(s)) {
    if (p.hp <= 0) continue;
    targets.push({
      kind: 'player', id: p.id,
      x: p.x, y: p.y - BODY_LIFT, radius: PLAYER_BODY_RADIUS,
    });
  }
  for (let i = 0; i < s.skeletons.length; i += 1) {
    const sk = s.skeletons[i];
    if (sk === undefined || !sk.alive) continue;
    targets.push({
      kind: 'monster', id: monsterTargetId(i),
      x: sk.x, y: sk.y - BODY_LIFT, radius: MONSTER_BODY_RADIUS,
    });
  }
  return targets;
}

/** 每帧推进全部飞行体，并结算命中 / 落地。 */
export function updateProjectiles(s: GameState, dt: number): void {
  if (s.projectiles.length === 0) return;
  const frame = advanceProjectiles(s.projectiles, dt, terrainQuery(s), collectTargets(s));
  s.projectiles = frame.projectiles;
  // 月华穿云探测：飞行途中 80px 内的敌对目标**只写共享高亮、不结算伤害**；
  // 伤害只由下面 resolveHit() 的命中帧产生（命中半径 16 + 目标半径）。
  // 探测箭 pierce=16，穿过目标后继续飞，所以后续敌人也能被扫到。
  for (const pr of s.projectiles) {
    if (pr.specId !== 'moon_piercer_arrow' || !pr.alive) continue;
    for (const t of collectTargets(s)) {
      if (t.id === pr.ownerId) continue;
      const dx = t.x - pr.x;
      const dy = t.y - pr.y;
      if (dx * dx + dy * dy > 80 * 80) continue;
      const code = t.kind === 'monster' ? `sk:${monsterIndexOf(t.id)}` : `p:${t.id}`;
      const existing = s.apolloRevealed.find((r) => r.targetCode === code);
      if (existing !== undefined) existing.ticks = APOLLO_REVEAL_TICKS;
      else s.apolloRevealed.push({ targetCode: code, ticks: APOLLO_REVEAL_TICKS });
    }
  }
  // 霜封大地的霜墙阻挡弹道（设计 §4.2）：撞墙的弹直接销毁，不结算后续命中。
  if (s.walls.length > 0) {
    const alive = s.projectiles.filter((pr) => {
      for (const w of s.walls) {
        const rx = pr.x - w.x;
        const ry = pr.y - w.y;
        if (Math.abs(rx * w.dirX + ry * w.dirY) > w.half) continue;
        if (Math.abs(rx * -w.dirY + ry * w.dirX) <= w.thick + 4) return false;
      }
      return true;
    });
    s.projectileStats.blocked += s.projectiles.length - alive.length;
    s.projectiles = alive;
  }
  s.projectileStats.hits += frame.hits.length;
  s.projectileStats.blocked += frame.blocked;
  s.projectileStats.outOfBounds += frame.outOfBounds;
  s.projectileStats.fizzled += frame.fizzled;
  for (const hit of frame.hits) {
    resolveHit(s, hit);
    // 月华穿云：命中帧必写探测高亮，不能只靠飞行途中 56px 的邻近扫描。
    if (hit.projectile.specId === 'moon_piercer_arrow') {
      const idx = hit.target.kind === 'monster' ? monsterIndexOf(hit.target.id) : null;
      const code2 = idx !== null ? `sk:${idx}` : `p:${hit.target.id}`;
      const found = s.apolloRevealed.find((r) => r.targetCode === code2);
      if (found !== undefined) found.ticks = APOLLO_REVEAL_TICKS;
      else s.apolloRevealed.push({ targetCode: code2, ticks: APOLLO_REVEAL_TICKS });
    }
    // 月狩穿云：箭命中后停在目标身上 4s（共享标记，进 SHARED_KEYS / hash）。
    if (hit.projectile.specId === 'hunt_arrow') {
      const idx = hit.target.kind === 'monster' ? monsterIndexOf(hit.target.id) : null;
      const code = idx !== null ? `sk:${idx}` : `p:${hit.target.id}`;
      s.apolloMarks.push({ ownerId: hit.projectile.ownerId ?? '', targetCode: code,
        ticks: APOLLO_MARK_TICKS, damage: 40 });
    }
  }
  for (const impact of frame.impacts) resolveImpact(s, impact);
}

function resolveHit(s: GameState, hit: ProjectileHit): void {
  const profile = projectileProfile(hit.projectile.specId);
  // 铭刻注入只认主动起手的直接命中：溅射 / DOT / 区域不叠层、不耗醉眼冷却。
  // 普攻弹按原型判别（工程既有口径，不给进 hash 的 Projectile 加字段）：
  // 弓箭与法杖能量球都是「普通攻击」，只有它们算 basic。
  const attacker = hit.projectile.ownerId !== null
    ? playerById(s, hit.projectile.ownerId) : null;
  const direct = attacker === null || hit.projectile.owner !== 'player'
    ? undefined
    : { attacker, basic: isBasicShot(hit.projectile.specId) };
  // 月华穿云：命中按目标当前毒层数追加伤害（24+4×层数），不消耗毒层。
  const host = hit.target.kind === 'monster'
    ? s.skeletons[monsterIndexOf(hit.target.id) ?? -1] : playerById(s, hit.target.id);
  const bonus = host === undefined || host === null ? 0 : 4 * (statusOf(host, 'poison')?.stacks ?? 0);
  const damage = hit.projectile.damage + (hit.projectile.specId === 'moon_piercer_arrow' ? bonus : 0);
  if (hit.target.kind === 'monster') {
    const index = monsterIndexOf(hit.target.id);
    /**
     * 玩家**普通攻击**不再推怪（用户 2026-12-03），法杖能量球同样「仅造成伤害」。
     *
     * 普攻弹只有两支原型：`ARROW_ID` 与 `ENERGY_ORB_ID`（见 `isBasicShot()`）。
     * 技能弹（火球等）与怪物弹各有自己的表行，击退保持原值；这两支
     * `splash_radius=0`，不会走 `explode()` 的 1.4 倍溅射推力。这里按原型
     * 判别，不给进 hash 的 `Projectile` 加字段。
     */
    const knockback = hit.projectile.owner === 'player'
      && isBasicShot(hit.projectile.specId) ? 0 : 1;
    if (index !== null) damageMonster(s, index, damage, hit.projectile, profile, knockback, direct);
  } else {
    // 无敌帧（闪避 / 受击硬直）在这里生效：翻滚躲开一支箭是设计允许的答案。
    const src = sourceOf(hit.projectile, profile);
    // 目标离场 / 找不到就**不结算**，绝不 `?? s.player` 兜底：那会把伤害
    // 落到各端自己的本机玩家身上，两端算出的世界状态立刻分叉。
    const target = playerById(s, hit.target.id);
    if (target !== null) {
      const hpBefore = target.hp;
      damagePlayer(s, damage, { color: '#ff6b6b', source: src, direct }, target);
      s.projectileStats.playerHits += 1;
      // 弹道自带的状态（`projectile.xlsx::status`，例如禁魔弹 / 石化凝视）：
      // 扣到血才挂，翻滚躲开的那一发不该留下 debuff。玩家侧没有元素反应链，
      // 所以这里**只上状态**，不调 `applyElement`（那是给怪挂附着用的）。
      if (profile.status !== null && target.hp < hpBefore && target.hp > 0) {
        applyStatus(target, profile.status, { source: src });
      }
    }
  }
  explode(
    s, profile, hit.projectile, hit.x, hit.y,
    hit.target.kind === 'monster' ? monsterIndexOf(hit.target.id) : null,
    hit.target.kind === 'player' ? hit.target.id : null,
  );
}

/**
 * 一发弹道的**伤害来源**：阵营来自 `owner`，身份用弹道原型 id。
 *
 * 有了它，「玩家火球落地留下的火」就算玩家造成的 —— 自己站在上面不会被烧
 * （`hurts()` 在同阵营直接返回 false）。怪的箭同理，只是换个阵营。
 */
function sourceOf(p: Projectile, profile: ProjectileProfile): DamageSource {
  return p.owner === 'player'
    ? playerSource(profile.id, profile.name, p.ownerId ?? undefined)
    : monsterSource(profile.id, profile.name);
}

function resolveImpact(s: GameState, impact: ProjectileImpact): void {
  const profile = projectileProfile(impact.projectile.specId);
  if (profile.zoneRadius > 0 || profile.splashRadius > 0) {
    explode(s, profile, impact.projectile, impact.x, impact.y, null, null);
    return;
  }
  // 一支箭钉在墙上 / 飞满射程：只有一点点碎屑，不需要保留。
  burst(s, impact.x, impact.y, '#9fb3c8', 4, 70);
}

/**
 * 命中一个怪 + 元素 / 状态附着。顺序是刻意的：先扣血（可能在 `damageSkeleton`
 * 里触发撞墙 / 石化碎裂 / 睡眠加伤），再上状态 —— 被这一发打死的怪不该再挂点燃，
 * 否则尸体带着 DOT 继续跳伤害，击杀数会莫名其妙地涨。
 */
function damageMonster(
  s: GameState,
  index: number,
  damage: number,
  source: Projectile,
  profile: ProjectileProfile,
  knockback: number,
  direct?: { attacker: Player; basic: boolean },
): void {
  const sk = s.skeletons[index];
  if (sk === undefined || !sk.alive) return;
  const speed = Math.sqrt((source.vx) * (source.vx) + (source.vy) * (source.vy)) || 1;
  const aliveBefore = sk.alive;
  const src = sourceOf(source, profile);
  damageSkeleton(s, index, damage, {
    dirX: source.vx / speed,
    dirY: source.vy / speed,
    knockback,
    color: profile.element === 'ares' ? '#fb923c' : '#ffd166',
    source: src,
    direct,
  });
  // 造成伤害才磨武器（设计 7.4）：打空只丢一支箭，不额外扣耐久。
  // 磨的是**发射者**那把：结算发生在按玩家循环之外，读 `s.player` 会磨到
  // 各端本机玩家的武器，两端背包当场分叉。找不到主人（已离场）就不磨。
  if (aliveBefore && source.ownerId !== null) {
    const owner = playerById(s, source.ownerId);
    if (owner !== null) wearWeapon(s, damage, 0, owner);
  }
  const after = s.skeletons[index];
  if (after === undefined || !after.alive) return;
  if (profile.status !== null) applyStatus(after, profile.status, { source: src });
  if (profile.element !== null) applyElement(s, index, profile.element, { source: src });
}

/**
 * 爆炸 / 落地的统一收尾：溅射（同一份伤害，不衰减）+ 地面区域 + 表现。
 *
 * `skipIndex` 是刚刚被直击的那一只怪，`skipPlayerId` 是刚被直击的那个玩家：
 * 它们已经吃过一次伤害，溅射不能再打一遍，否则「命中 + 溅射」变成双倍。
 */
function explode(
  s: GameState,
  profile: ProjectileProfile,
  source: Projectile,
  x: number,
  y: number,
  skipIndex: number | null,
  skipPlayerId: string | null,
): void {
  // 能量球命中的碎光：只是「能量散了」的表现，不挂状态 / 不留区域 / 不溅射。
  if (profile.visual === 'energy_orb') burst(s, x, y, '#7de3ff', 10, 150);
  if (profile.splashRadius > 0) {
    for (let i = 0; i < s.skeletons.length; i += 1) {
      if (i === skipIndex) continue;
      const sk = s.skeletons[i];
      if (sk === undefined || !sk.alive) continue;
      if (Math.sqrt((sk.x - x) * (sk.x - x) + ((sk.y - BODY_LIFT) - y) * ((sk.y - BODY_LIFT) - y)) > profile.splashRadius) continue;
      damageMonster(s, i, source.damage, source, profile, 1.4);
    }
    // 溅射同样打其他玩家。按 id 排序遍历、不读本机座位；`damagePlayer` 里的
    // `hurts()` 会拒绝「发射者自己」，所以这里不需要再写一份友军判断。
    const src = sourceOf(source, profile);
    for (const p of sortedPlayers(s)) {
      if (p.hp <= 0 || p.id === skipPlayerId) continue;
      if (Math.sqrt((p.x - x) * (p.x - x) + ((p.y - BODY_LIFT) - y) * ((p.y - BODY_LIFT) - y)) > profile.splashRadius) continue;
      damagePlayer(s, source.damage, {
        color: profile.element === 'ares' ? '#fb923c' : '#cfe8ff', source: src,
      }, p);
    }
    s.projectileStats.splashes += 1;
    burst(s, x, y, profile.element === 'ares' ? '#fb923c' : '#cfe8ff', 18, 220);
  }
  if (profile.zoneRadius > 0 && profile.element !== null) {
    spawnZone(
      s, profile.element, x, y + BODY_LIFT * 0.6,
      profile.zoneRadius, profile.zoneLife, sourceOf(source, profile),
    );
  }
}

/* ------------------------------------------------------------ 弹药 */

/** 背包里的弹药数量（弹药和药一样是**物品**，不是计数器）。按件数算，一叠 10 支 = 10。 */
export function ammoCount(s: GameState, ammoId: string): number {
  return countOf(s.runInventory.bag, ammoId);
}

/**
 * 取走一件弹药。没有就返回 false，状态不变。
 *
 * 堆叠（设计 5.1）之后"一件"是**一叠里的一支**：扣到 0 才把那一格删掉。
 * 以前这里是 `splice(index, 1)`，叠起来以后一箭就会打掉一整叠 10 支。
 */
export function takeAmmo(s: GameState, ammoId: string): boolean {
  return takeOneFromBag(s.runInventory, ammoId);
}

/** 当前武器是不是「按发数打」的远程武器（HUD 与出手前检查共用）。 */
export function needsAmmo(spec: { ammoId?: string }): boolean {
  return spec.ammoId !== undefined;
}

/** 投影用：飞行体的屏幕无关事实（世界坐标，绘制与验收共用）。 */
export function projectileSnapshot(s: GameState): {
  id: string; specId: string; owner: AttackOwner; x: number; y: number;
  angle: number; travelled: number; locked: boolean;
}[] {
  return s.projectiles.map((p) => ({
    id: p.id,
    specId: p.specId,
    owner: p.owner,
    x: p.x,
    y: p.y,
    angle: atan2(p.vy, p.vx),
    travelled: Math.round(p.travelled),
    locked: p.targetId !== null,
  }));
}
