/**
 * Monster behaviour: skeletons path around walls and strike the player.
 * The route is cached per skeleton and refreshed on a timer, so a seven-monster
 * pack does not run seven A* searches on every frame.
 *
 * Presentation hooks live here too, because only this module knows when a
 * monster is WALKING (advance `stride` by the ground covered), which way it is
 * FACING (`face`), and that it just struck (`swing`). The painter only reads
 * them -- it never guesses motion from a velocity it cannot see.
 */

import { atan2 } from '../net/trig.ts';
import { combat_rule } from '../resource/generated/combat_rule.ts';
import { monsterSpec } from './attack-spec.ts';
import { damagePlayer } from './attack.ts';
import { burst } from './effects.ts';
import { monsterRow } from './loot.ts';
import { castMonsterSkill, monsterSkillsOf, pickMonsterSkill } from './monster-skills.ts';
import { nearestPlayer } from './players.ts';
import { fireProjectile } from './projectile-runtime.ts';
import { monsterSource } from './source.ts';
import {
  MONSTER_SWING_TIME, STRIDE_PIXELS, type GameState, type Skeleton,
} from './state.ts';
import {
  attackIntervalMultiplier, lockedFlags, moveMultiplier,
} from './status.ts';
import { canStandAt, findPath, lineOfSight, walkable, type Vec, type World } from './world.ts';

const REPATH_SECONDS = 0.7;
const BODY_RADIUS = 8;
/** A* 路点的到达判据；脱战归位到家也用它。 */
const WAYPOINT_ARRIVE_PX = 12;
/**
 * 脱战滞回倍数（2026-12-12）：追击态要跑出 `sense_radius * 1.5` 才掉头回家；
 * 归位态只要玩家重新走进 `sense_radius`（＝惊醒范围）就立刻恢复追击。
 * 两个阈值之间是滞回带，保持当前状态，边界上不会反复唤醒 / 归位。
 * 这是机制系数（与 `engage = range * 0.9` 同类），表里的数值仍只有 `sense_radius` 一份。
 */
const DISENGAGE_RADIUS_MUL = 1.5;
/**
 * Below this distance the monster stops and strikes instead of charging.
 * 来自 `tables/combat_rule.xlsx::monster_strike_range`（所有怪共用）。
 */
const STRIKE_RANGE = combat_rule[0].monster_strike_range;

/**
 * 每只怪的手感数值（走速 / 出刀间隔 / 每刀伤害 / 感知半径）来自
 * `tables/monster.xlsx`，一列一个字段。表缺行时退回夹具默认值，避免「加了一只
 * 没配表的怪 → 它站着不动」这种难查的空转（`monsterRow()` 由 `loot.ts` 提供，
 * 两处不各读一份表）。
 */
const MONSTER_DEFAULTS = {
  walkSpeed: 62, attackInterval: 1.15, attackDamage: 6, senseRadius: 700,
} as const;

interface MonsterCombat {
  readonly walkSpeed: number;
  readonly attackInterval: number;
  readonly attackDamage: number;
  /** 感知半径：玩家走进来、被砍、或附近被砸开，它就醒。 */
  readonly senseRadius: number;
}

function combatOf(monsterId: string): MonsterCombat {
  const row = monsterRow(monsterId);
  if (row === undefined) return MONSTER_DEFAULTS;
  return {
    walkSpeed: row.walk_speed,
    attackInterval: row.attack_interval,
    attackDamage: row.attack_damage,
    senseRadius: row.sense_radius ?? MONSTER_DEFAULTS.senseRadius,
  };
}

/**
 * 声响惊醒（设计 10.5「破坏会惊醒周围的怪」）：砸开箱子 / 触发事件时，
 * 半径内的沉睡怪全部醒来。返回被惊醒的数量（调用方拿去写 toast）。
 *
 * 醒来的怪**不会**立刻知道你在哪：它们只是不再发呆，之后照常追最近的活人 ——
 * 这就是「破坏有代价」，而不是一个全图透视。若最近活人已经跑出脱战范围
 * （`sense_radius * 1.5`），它会先走回出生地重新睡下，再从感知圈被唤醒。
 */
export function wakeNoise(s: GameState, x: number, y: number, radius: number): number {
  let woke = 0;
  for (const sk of s.skeletons) {
    if (!sk.alive || sk.awake) continue;
    if (Math.sqrt((sk.x - x) * (sk.x - x) + (sk.y - y) * (sk.y - y)) > radius) continue;
    sk.awake = true;
    woke += 1;
  }
  return woke;
}

function canStand(w: World, x: number, y: number): boolean {
  // 与玩家共用一份判定（以前怪只查左右，同样的墙对人查得严、对怪查得松）。
  return canStandAt(w, x, y, BODY_RADIUS);
}

/** Axis-separated step so a monster slides along a wall instead of freezing. */
function advance(w: World, x: number, y: number, dx: number, dy: number): { x: number; y: number } {
  if (canStand(w, x + dx, y + dy)) return { x: x + dx, y: y + dy };
  let nx = x;
  let ny = y;
  if (dx !== 0 && canStand(w, x + dx, y)) nx = x + dx;
  if (dy !== 0 && canStand(w, nx, y + dy)) ny = y + dy;
  return { x: nx, y: ny };
}

/**
 * 追击与脱战归位**共用同一份走法**：A* 路径缓存 + 分轴滑动 + 距离驱动步态。
 * `target` 只决定路径终点，不参与索敌（索敌恒为 `nearestPlayer`）；
 * 切目标时由调用方把 `path` / `repath` 清空，避免沿用上一条路走 0.7 秒。
 */
function walkTo(s: GameState, sk: Skeleton, target: Vec, speed: number, dt: number): void {
  if (sk.repath <= 0 || sk.path.length === 0) {
    sk.path = findPath(s.world, { x: sk.x, y: sk.y }, target, BODY_RADIUS);
    sk.repath = REPATH_SECONDS;
  }
  const waypoint = sk.path[0] ?? target;
  const gdx = waypoint.x - sk.x;
  const gdy = waypoint.y - sk.y;
  const gd = Math.sqrt(gdx * gdx + gdy * gdy) || 1;
  // 减速状态直接压在步长上：追不上就是追不上，不去动 A* 或目标点。
  const stepLength = Math.min(speed * dt, gd);
  const fromX = sk.x;
  const fromY = sk.y;
  const next = advance(s.world, sk.x, sk.y, (gdx / gd) * stepLength, (gdy / gd) * stepLength);
  sk.x = next.x;
  sk.y = next.y;
  // Distance-driven foot cycle: a pinned monster does not tread in place.
  const covered = Math.sqrt((sk.x - fromX) * (sk.x - fromX) + (sk.y - fromY) * (sk.y - fromY));
  sk.stride += covered / STRIDE_PIXELS;
  sk.moving = covered > 0.05;
  if (sk.path.length > 0 && Math.sqrt((waypoint.x - sk.x) * (waypoint.x - sk.x) + (waypoint.y - sk.y) * (waypoint.y - sk.y)) < WAYPOINT_ARRIVE_PX) {
    sk.path.shift();
  }
}

export function updateSkeletons(s: GameState, dt: number): void {
  for (const sk of s.skeletons) {
    if (!sk.alive) continue;
    // 计时器与待机姿态先无条件推进：全员阵亡 / 名单为空时怪也要自然收招、
    // 站定，而不是定格在最后一帧的挥刀姿势。这段不读目标，两端逐位一致。
    sk.attackCd = Math.max(0, sk.attackCd - dt);
    sk.hit = Math.max(0, sk.hit - dt);
    sk.swing = Math.max(0, sk.swing - dt);
    sk.bob += dt * 3.4;
    sk.repath = Math.max(0, sk.repath - dt);
    // 技能冷却：数组是按 `monster.xlsx::skills` 的顺序建的（稀疏，未写过的当 0）。
    if (sk.skillCd !== undefined && sk.skillCd.length > 0) {
      sk.skillCd = sk.skillCd.map((cd) => Math.max(0, cd - dt));
    }
    // 索敌：**离它最近的活着的玩家**，不是「本机玩家」，也不是尸体。
    //
    // 曾经这里写的是 `const p = s.player`，于是两端各自把怪拉向自己 ——
    // 同一个怪在 A 屏幕上追 A、在 B 屏幕上追 B，两张画面永远是两个世界。
    // `nearestPlayer` 用「距离平方 + id 破平」，两端算出同一个人；现在它还会
    // 跳过 `hp<=0` 的阵亡者，否则怪会永远锁着一具不躲不走的尸体持续挥刀 /
    // 放箭（下游 `damagePlayer` 只挡住扣血，画面上就是「血不掉但怪一直打」）。
    const p = nearestPlayer(s, sk.x, sk.y);
    // 没有活人可打就收招站定：**绝不 `?? s.player` 兜底** —— 那是本机玩家，
    // A、B 两端会各自拿自己当目标，同一个怪就追向两个不同的人。
    if (p === null) {
      sk.path = [];
      sk.moving = false;
      sk.goal = 'none';
      continue;
    }
    const sdx = p.x - sk.x;
    const sdy = p.y - sk.y;
    const sd = Math.sqrt((sdx) * (sdx) + (sdy) * (sdy));
    // A skeleton always looks at its prey, even while standing still: that is
    // what makes it read as a creature instead of a sliding billboard.
    if (sd > 0.001) sk.face = atan2(sdy, sdx);
    // 硬控 / 禁锢 / 减速：全部读状态注册表，AI 里不写第二套判定。
    const stats = combatOf(sk.monsterId);

    // 沉睡（设计 10.2「无强制战斗」/ 10.5「破坏会惊醒」）：玩家走进感知圈、
    // 挨伤害、或者被砸箱子的声响点名，就醒；脱战归位到家会重新睡下（见下）。
    // 局内不区分阶段，不再有任何「按阶段强制全图唤醒」的入口。
    if (!sk.awake && sd <= stats.senseRadius) sk.awake = true;
    if (!sk.awake) {
      sk.path = [];
      sk.moving = false;
      sk.goal = 'none';
      continue;
    }

    const locks = lockedFlags(sk);
    // 脱战滞回（2026-12-12）：「离怪物足够远」按最近活人 `sd` 算，两端同一个值。
    // 追击态跑出 1.5 倍感知半径才掉头回家；**归位态只要玩家重新走进感知圈
    // （＝惊醒范围）就立刻回头追**，中间那段缓冲带保持归位，不会来回抖。
    const returning = sk.goal === 'home';
    const leaveRange = stats.senseRadius * (returning ? 1 : DISENGAGE_RADIUS_MUL);
    if (sd > leaveRange) {
      const hdx = sk.homeX - sk.x;
      const hdy = sk.homeY - sk.y;
      const hd = Math.sqrt(hdx * hdx + hdy * hdy);
      if (hd <= WAYPOINT_ARRIVE_PX) {
        // 到家重新睡下：只清路径与移动姿态，血量 / 状态 / 攻击与技能冷却都不复位。
        sk.path = [];
        sk.repath = 0;
        sk.moving = false;
        sk.awake = false;
        sk.goal = 'none';
        continue;
      }
      // 刚从追击切到归位：强制重算路径，别拿通向玩家的那条路往家走。
      if (!returning) { sk.path = []; sk.repath = 0; }
      sk.goal = 'home';
      if (locks.noMove) {
        sk.path = [];
        sk.moving = false;
      } else {
        walkTo(s, sk, { x: sk.homeX, y: sk.homeY }, stats.walkSpeed * moveMultiplier(sk), dt);
      }
      // face 仍按既有口径朝最近玩家：归位时是「盯着你退回家」，不改朝向契约。
      continue;
    }
    // 目标恒为最近的活人；从归位态被拉回来时强制重算，不等 repath 计时器。
    if (returning) { sk.path = []; sk.repath = 0; }
    sk.goal = 'player';

    // 出手形态决定「多近才该停下来」：近战贴到 40px 出刀，远程站在射程内就放箭。
    // 取 0.9 倍射程而不是贴着极限：站在极限边缘时目标一晃就出射程，
    // 箭全部飞到一半消散，看起来像「弓手在乱射」。
    const spec = monsterSpec(sk.monsterId);
    const engage = spec.kind === 'projectile' ? spec.range * 0.9 : STRIKE_RANGE;

    // 技能优先于普攻（2026-11-18）：射程内、CD 好、没被控住就放，放完这一帧
    // 不再走也不再砍 —— 一次出手只结算一件事，读起来才不会像"同时挥刀又施法"。
    // 沉默 / 缴械同样封住怪物：它们和玩家读同一张状态表（`lockedFlags`）。
    const skills = monsterSkillsOf(sk.monsterId);
    if (skills.length > 0) {
      const cds = sk.skillCd ?? (sk.skillCd = []);
      for (let i = 0; i < skills.length; i += 1) {
        // 第一次见到这只怪：**技能一进场就在冷却中**。否则剑士看见你就缴械，
        // 玩家一刀都砍不出来，也读不到任何预兆 —— 起手该先是一次普攻。
        if (cds[i] === undefined) cds[i] = skills[i]!.cooldown;
      }
    }
    if (skills.length > 0 && !locks.noSkill && !locks.noAttack) {
      const at = pickMonsterSkill(sk, skills, sd);
      if (at >= 0) {
        const def = skills[at]!;
        if (castMonsterSkill(s, sk, def, p)) {
          const cds = sk.skillCd ?? (sk.skillCd = []);
          cds[at] = def.cooldown;
          sk.path = [];
          sk.moving = false;
          continue;
        }
      }
    }

    if (locks.noMove) {
      // 动不了（晕眩 / 冻结 / 麻痹 / 禁锢 / 石化 / 睡眠）：不走路、不绕路，
      // 但仍要维持「面朝玩家」的姿势，否则画面上一只会被冻成背对。
      sk.path = [];
      sk.moving = false;
    } else if (sd > engage) {
      walkTo(s, sk, { x: p.x, y: p.y }, stats.walkSpeed * moveMultiplier(sk), dt);
    } else {
      sk.path = [];
      sk.moving = false;
      if (sk.attackCd <= 0 && !locks.noAttack) {
        // 攻击间隔倍率：>1 时出刀更慢，读的是状态表同一列（当前全表为 1）。
        sk.attackCd = stats.attackInterval * attackIntervalMultiplier(sk);
        // The lunge plays whether or not it connects: a whiff still reads.
        sk.swing = MONSTER_SWING_TIME;
        if (spec.kind === 'projectile') {
          // 弓手：**非指向性**。朝玩家此刻站的位置放箭，不追踪 —— 走位能躲开，
          // 这就是「远程压制」和「纯数值对轰」的区别。看不见人就不放（省得墙后乱射）。
          if (lineOfSight(s.world, { x: sk.x, y: sk.y }, { x: p.x, y: p.y })) {
            fireProjectile(s, {
              owner: 'monster',
              projectileId: spec.projectileId ?? 'monster_arrow',
              damage: stats.attackDamage,
              from: { x: sk.x, y: sk.y },
              targetIndex: spec.targeting === 'locked' ? 0 : null,
              aim: { x: p.x, y: p.y },
              angle: atan2(p.y - sk.y, p.x - sk.x),
              sourceId: sk.monsterId,
            });
          }
        } else if (p.invuln <= 0) {
          // 近战：易伤（软控）同样作用于玩家，伤害入口只有一个。
          // 来源是「这一只怪」，阵营判定据此区分敌我（自己的怪不会误伤自己）。
          damagePlayer(s, stats.attackDamage, { source: monsterSource(sk.monsterId) }, p);
        }
      }
    }
  }
}
