/**
 * Player movement and input classification.
 *
 * Contract: hovering never moves; a short click on the ground sets a waypoint;
 * a short click on an enemy queues one attack; a DRAG (hold + move) is the
 * ONLY source of live cursor following and NEVER attacks. A dodge owns the
 * waypoint for its whole duration so a held cursor cannot cancel the burst.
 *
 * "Short" is decided by DISTANCE, not by duration: a press that never travels
 * more than `CLICK_DRAG_PIXELS` is a click however slowly the human releases.
 * Classifying by time alone made any deliberate click slower than 350 ms turn
 * into a follow (i.e. pure movement), even though the sword cursor promised an
 * attack -- see the 2026-11-13 entry in docs/feedback.md.
 */

import { atan2, cos, sin } from '../net/trig.ts';
import { NET_HZ } from '../net/step-clock.ts';
import { burst, setTarget, stopChase } from './effects.ts';
import {
  clearAttackOrder, dropAtPoint, hitTestEnemy, hitTestPlayer,
} from './attack.ts';
import { destructibleAtPoint, orderSmash } from './destructibles.ts';
import { CLICK_DRAG_PIXELS, DROP_PICKUP_RANGE, PLAYER_DODGE_CD, PLAYER_MOVE_SPEED, STRIDE_PIXELS, type GameState, type Player, type StepInput } from './state.ts';
import { lockedFlags, moveMultiplier, STATUS } from './status.ts';
import { sortedPlayers } from './players.ts';
import { dodgeCdMul, EXFIL_WINDOW, moveSpeedMul, noteCombat, repairTimeMul, windowMoveMul } from './passives.ts';
import { consumable } from '../resource/generated/consumable.ts';
import { BODY_RADIUS, cameraFor, canStandAt, walkable, type World } from './world.ts';
import { canPlayerSee } from './visibility.ts';
import { gearMoveSpeedOf } from './attributes.ts';

export function classifyPointer(s: GameState, input: StepInput): void {
  // 当前按 id 迭代的玩家（`withPlayer()` 绑定）：点击分类、相机换算、排除自己
  // 全用它一个对象，不引入任何「本机座位」概念。
  const self = s.player;
  if (self.dodge > 0) return;
  /**
   * 视图原点按**当前迭代玩家**的位置现算，不读 `s.camera`。
   *
   * `s.camera` 是本机座位的 V 层状态：联机时 A、B 各跟随自己，若判定层读它，
   * B 模拟 A 的点击就会用 B 的视角去算拖拽，两端必然分叉。这里改成纯函数
   * `cameraFor(world, p.x, p.y)`，同一玩家在两端算出完全相同的值。
   */
  const cam = cameraFor(s.world, self.x, self.y);
  // View space = world minus camera. Deriving it HERE (instead of trusting an
  // extra screen-space input) keeps the engine contract at "world coordinates
  // only" and makes the "did the pointer move?" test camera-independent: while
  // the player walks the camera scrolls, so a perfectly still cursor changes
  // its WORLD position every frame, and a world-space drag test would call
  // every such click a drag (= a move order instead of an attack).
  const view = input.mouse
    ? { x: input.mouse.x - cam.x, y: input.mouse.y - cam.y }
    : undefined;
  if (input.pointerDown && view) {
    s.press = {
      vx: view.x,
      vy: view.y,
      wx: input.mouse?.x ?? cam.x + view.x,
      wy: input.mouse?.y ?? cam.y + view.y,
      hold: false,
    };
  }
  if (s.press) {
    /**
     * **只有按住的帧才允许把 press 升级成拖拽**（用户 2026-12-08 真机定位）。
     *
     * 松手帧的 `input.mouse` 来自锁存的 `h.mouse`（每渲染帧最新的当前鼠标），
     * 不是按下帧锁存的落点。快速连点时鼠标已移向下一个落点、相机也在滚动，
     * 于是 `view` 与 `s.press.vx/vy` 相差超过 12px，一次短点击被判成拖拽；
     * 但这一帧 `pointerHeld=false`，既走不了下面的 follow 分支，
     * `pointerUp` 分支又因 `hold=true` 跳过 `setTarget` ⇒ **静默吞掉**。
     * 实测 29 次点击只有 11 次下达指令（约 38%，恰好是 down/up 落在同一
     * 逻辑步的比例）。真拖动会连续若干帧 `pointerHeld=true`，仍由这些帧置位，
     * 行为完全不变。
     */
    if (view && input.pointerHeld) {
      // Distance in VIEW space, never world space: a walking player scrolls the
      // camera, which moved a stationary cursor's world point far enough to be
      // misread as a drag (and every such click became a move order).
      const drag = Math.sqrt((view.x - s.press.vx) * (view.x - s.press.vx) + (view.y - s.press.vy) * (view.y - s.press.vy));
      // Only an actual drag promotes a press to "follow"; staying still keeps
      // it a click so the release can attack the enemy under the cursor.
      if (drag > CLICK_DRAG_PIXELS) s.press.hold = true;
    }
    if (input.pointerHeld && s.press.hold) {
      clearAttackOrder(s);
      s.pickupTarget = null;
      // 拖动 = 我要走路：放弃之前点出来的「砸这个箱子」意图。
      s.smashTarget = null;
      if (input.mouse) setTarget(s, input.mouse.x, input.mouse.y);
      s.moveMode = 'follow';
    } else if (s.moveMode === 'follow') {
      // Follow ends on release: keep the last cursor position as a waypoint.
      s.moveMode = 'point';
    }
    if (input.pointerUp) {
      if (!s.press.hold) {
        // Resolve the click at the WORLD point captured when the button went
        // down -- that is the place/skeleton the player aimed at. Using the
        // release frame's world point is wrong as soon as the camera scrolls:
        // while walking, the world under a still cursor drifts ~0.2 px/ms
        // (54 px over a 250 ms press here), so the release point lands well
        // past the target and the click reads as a plain ground move.
        const cx = s.press.wx;
        const cy = s.press.wy;
        /**
         * 视野之外只能下达移动命令（用户 2026-12-06）：看不见的地区里怪 /
         * 对方玩家 / 箱子 / 掉落一律不识别，四个命中盒全哑 ⇒ 落到最后的
         * `setTarget(cx, cy)` 分支，只产生一次地面移动。视野按**当前迭代玩家**
         * 从 S 现算（`visibility.ts`），两端同一份 S 得出同一份结论；不读
         * 本机座位 / 相机 / 探索记忆。
         *
         * **名牌例外（用户 2026-12-12）**：名牌只是浮在物品上方的点击盒，
         * `layoutDrops()` 可能把它错开到墙 / 虚空 / 地图外，画得出来却按点击点
         * 判 `canPlayerSee` 必被 `inSight` 的墙体视线挡掉 —— 点得到名牌也下不了
         * 拾取命令。所以命中名牌后按**掉落落点**判可见，并直接 `setTarget(落点)`
         * 寻路走过去；落点仍在视野外时按原口径不识别。两端同读一份 S，无分叉。
         */
        const visible = canPlayerSee(s, self.id, cx, cy);
        const plate = dropAtPoint(s, cx, cy);
        const drop = plate !== null && canPlayerSee(s, self.id, plate.x, plate.y)
          ? plate : null;
        // 可破坏物在敌人之前判：它的点击盒是一个 26×44 的精确矩形，而怪的
        // 命中盒带 46px 容错。箱子旁边站着一只怪时，指向箱子的那一下必须是
        // 「砸」，不能被容错吃掉。点在名牌上的这一下只属于那件散落物。
        const crate = plate === null && visible ? destructibleAtPoint(s, cx, cy) : null;
        // 对方玩家排在敌人之前：它只认精确身体盒，不该被怪的 46px near-miss
        // 容错吃掉（否则「明明点在人身上」却锁了一只旁边的怪）。
        const foe = plate !== null || drop !== null || crate !== null || !visible
          ? null
          : hitTestPlayer(s, cx, cy, self.id);
        const enemy = plate !== null || drop !== null || crate !== null
          || foe !== null || !visible
          ? null
          : hitTestEnemy(s, cx, cy);
        clearAttackOrder(s);
        // 本帧是否「已下令但不再走位」：拾取半径内点掉落物，只留拾取指令。
        let stayPut = false;
        // A short click ON a drop's NAME PLATE is the ONLY thing that orders a
        // pickup; walking past a drop (or clicking its tiny model) never does.
        s.pickupTarget = drop ? drop.uid : null;
        if (crate !== null) {
          orderSmash(s, crate);
        } else if (foe !== null) {
          s.smashTarget = null;
          s.targetPlayerId = foe.id;
          s.attackOrder = true;
          setTarget(s, foe.x, foe.y);
        } else if (enemy !== null) {
          s.smashTarget = null;
          s.targetEnemy = enemy;
          s.attackOrder = true;
          const sk = s.skeletons[enemy];
          if (sk) setTarget(s, sk.x, sk.y);
        } else if (drop) {
          // Walk to the ITEM, not to the plate: the plate floats above the
          // ground, so aiming at its far edge must not send the player to an
          // unwalkable spot behind the drop.
          s.smashTarget = null;
          const dx = drop.x - self.x;
          const dy = drop.y - self.y;
          if (Math.sqrt(dx * dx + dy * dy) < DROP_PICKUP_RANGE) {
            /**
             * 已经在拾取范围内：**只下单拾取，不走位**。
             * 旧的写法照例 setTarget(drop) 并点亮 moveMode，于是 `updateDrops()`
             * 当帧就把东西捡走、走位目标却还钉在掉落点上，玩家会继续走到
             * 那个空位置。半径与 `updateDrops()` 的结算判据同源。
             * stopChase 在 withPlayer 上下文里作用于当前迭代玩家，两端一致。
             */
            stopChase(s, self);
            stayPut = true;
          } else {
            setTarget(s, drop.x, drop.y);
          }
        } else {
          s.smashTarget = null;
          setTarget(s, cx, cy);
        }
        if (!stayPut) s.moveMode = 'point';
      }
      s.press = null;
    }
  } else if (s.moveMode === 'follow') {
    s.moveMode = 'point';
  }
}

export function applyDodge(s: GameState, dodge: boolean): void {
  const p = s.player;
  // 霜序旋转技（设计稿 v2）：旋转期间不可闪避，玩家仍可正常走路与碰撞。
  if (!dodge || p.dodgeCd > 0 || p.spin !== null) return;
  // 禁锢 / 硬控：设计 8.4 明确「禁锢禁止闪避」（闪避也是一次位移）。
  if (lockedFlags(p).noDodge) return;
  p.dodge = 0.24;
  p.invuln = 0.36;
  // 闪避也算参战：脱战计时从这里重新开始。
  noteCombat(p);
  // 口径 B：闪避冷却固定为基础值，不再有 `dodge_cd_pct` 减法词条。
  p.dodgeCd = PLAYER_DODGE_CD * dodgeCdMul(p);
  const dir = Math.sqrt((p.vx) * (p.vx) + (p.vy) * (p.vy)) > 4 ? atan2(p.vy, p.vx) : p.face;
  setTarget(s, p.x + cos(dir) * 185, p.y + sin(dir) * 130);
  s.moveMode = 'point';
  p.trail.push({ x: p.x, y: p.y, life: 0.42 });
  burst(s, p.x, p.y, '#67e8f9', 12, 130);
}

/**
 * 转身收敛速率（1/秒）。`dt * TURN_RATE` 是这一帧追赶剩余角差的上限。
 * 18 ≈ 0.15 秒转完 90°，读作"转身"但不会让武器瞬移。
 */
const TURN_RATE = 18;

/**
 * A body may stand only if its centre and four extremities are walkable.
 * 实现收敛到 `world.ts::canStandAt` —— 寻路拉直也要用同一份判定，否则
 * 「路径说能过、身体过不去」会在墙角上打转。半径也住在 world.ts。
 */
export function canStand(w: World, x: number, y: number): boolean {
  return canStandAt(w, x, y, BODY_RADIUS);
}

/** Axis-separated movement so a wall slides the body instead of freezing it. */
function moveWithCollision(s: GameState, dx: number, dy: number): void {  const p = s.player;
  const nx = p.x + dx;
  const ny = p.y + dy;
  if (canStand(s.world, nx, ny)) {
    p.x = nx;
    p.y = ny;
    return;
  }
  if (dx !== 0 && canStand(s.world, nx, p.y)) p.x = nx;
  if (dy !== 0 && canStand(s.world, p.x, ny)) p.y = ny;
}/**
 * Follow the A* waypoints (or the final target once the route is consumed).
 * World coordinates, world bounds and tile collision all live here now; the
 * old one-screen clamp is gone.
 */
/** 走速公式与面板展示共用的方向来源：跟随 A* 路点或最终落点。纯只读。 */
export function moveGoalOf(
  s: GameState, p: Player,
): { goal: { x: number; y: number }; dx: number; dy: number; dist: number } {
  const goal = s.path.length > 0 ? s.path[0]! : s.target;
  const dx = goal.x - p.x;
  const dy = goal.y - p.y;
  return { goal, dx, dy, dist: Math.sqrt(dx * dx + dy * dy) };
}

/** 月狩穿云追猎许可：标记还在且当前移动方向大致朝向被标记目标时生效。 */
function apolloHuntActive(
  s: GameState, p: Player, dx: number, dy: number, dist: number,
): boolean {
  if (dist <= 0) return false;
  for (const mark of s.apolloMarks) {
    if (mark.ownerId !== p.id) continue;
    const at = mark.targetCode.startsWith('sk:')
      ? s.skeletons[Number(mark.targetCode.slice(3))]
      : s.players.find((q) => q.id === mark.targetCode.slice(2));
    if (at === undefined || at === null) continue;
    if (mark.targetCode.startsWith('sk:') && !('alive' in at ? at.alive : true)) continue;
    const tx = at.x - p.x;
    const ty = at.y - p.y;
    const td = Math.sqrt(tx * tx + ty * ty) || 1;
    if ((dx * tx + dy * ty) / (dist * td) > 0.3) return true;
  }
  return false;
}

/** 一段有明确剩余时长的状态（给状态栏的时针阴影用，纯 V 层观察）。 */
export interface MoveSpeedTiming { readonly left: number; readonly total: number }

/**
 * 走速的**五个乘区 + 状态栏派生数据**，与 `moveSpeedOf` 同一份数学。
 *
 * 状态栏要显示「移速加成 / 移速减少」两格（用户 2026-12-12）：判据不能让 V 层
 * 自己再算一遍倍率，否则「面板说 +20%、图标说常驻」这种事迟早出现。所以乘区
 * 集中在这里，`moveSpeedOf` 按**原来的顺序**逐个相乘（浮点结合律不改动 ⇒
 * `vx/vy` 与 hash 逐位不变），`mul` 只给 V 层比较 `>1 / <1` 用。
 *
 * `timing` = 生效来源里剩余秒数最长的那段；只要掺了一个常驻来源（铭刻常驻提速）
 * 就返回 null —— 合成格的到期时间不是任何一个钟说了算，此时画「常驻」不画阴影。
 * 全程只读 S，不写帧、不进 hash。
 */
export function moveSpeedFactors(
  s: GameState, p: Player, dx: number, dy: number, dist: number,
): {
  readonly status: number;
  readonly athena: number;
  readonly apollo: number;
  readonly mark: number;
  readonly repair: number;
  readonly mul: number;
  readonly locked: boolean;
  readonly timing: MoveSpeedTiming | null;
} {
  // 禁锢 / 硬控：钉在原地，展示值也必须是 0（walk() 会在同一条件下早退）。
  const locked = lockedFlags(p).noMove;
  // 减速状态压在走速上（闪避的爆发不受影响：闪避是固定位移，不吃移速加成）。
  const status = moveMultiplier(p);
  // 神行风隙相位 / 双蛇疾影换位后提速：同一份 S 层 tick 驱动，两端一致。
  const athena = p.athena.phaseTicks > 0 || p.athena.hasteTicks > 0 ? 1.2 : 1;
  // 双曜月狩穿云：命中标记 4s 内，朝被标记目标移动时移速 +20%（§4.1 统一口径）。
  const apollo = apolloHuntActive(s, p, dx, dy, dist) ? 1.2 : 1;
  // 铭刻：疾影常驻提速、润泽脱战窗口提速（同轴取最强不相乘，故直接相乘两轴）。
  // 闪避的爆发是固定位移，不吃任何移速加成。
  const markConst = moveSpeedMul(p);
  const window = p.passiveState.window;
  const mark = markConst * (window > 0 ? windowMoveMul(p) : 1);
  // 局内维修引导：走速 -70%，但**可以自由移动**（用户 2026-12-09）。
  const repair = p.repair !== null ? 0.3 : 1;

  const timed: MoveSpeedTiming[] = [];
  for (const st of p.statuses) {
    const m = STATUS[st.id].moveMul;
    if (m !== undefined && m < 1) timed.push({ left: st.left, total: st.total });
  }
  const athenaTicks = Math.max(p.athena.phaseTicks, p.athena.hasteTicks);
  if (athenaTicks > 0) {
    // skills.ts::ATHENA_PHASE_TICKS(72=3s) / ATHENA_HASTE_TICKS(36=1.5s)，
    // 由 net/step-clock.ts::NET_HZ 统一换算（movement 不能反引 skills，会成环）。
    const total = p.athena.phaseTicks >= p.athena.hasteTicks ? 3 : 1.5;
    timed.push({ left: athenaTicks / NET_HZ, total });
  }
  if (apollo > 1) {
    let ticks = 0;
    for (const mk of s.apolloMarks) if (mk.ownerId === p.id) ticks = Math.max(ticks, mk.ticks);
    if (ticks > 0) timed.push({ left: ticks / NET_HZ, total: 4 }); // skills.ts::APOLLO_MARK_TICKS
  }
  if (window > 0) timed.push({ left: window, total: EXFIL_WINDOW });
  if (p.repair !== null) {
    // consumable.xlsx::repair_seconds（三档同为 5）；RepairState 只存剩余秒数。
    // 冬藏把起手时长按铭刻倍率压短，total 与 V 层读条同源，展示比例才对得上。
    let total = 0;
    for (const row of consumable) total = Math.max(total, row.repair_seconds);
    timed.push({ left: p.repair.seconds, total: total * repairTimeMul(p) });
  }
  let longest: MoveSpeedTiming | null = null;
  for (const t of timed) {
    if (!(t.left > 0) || !(t.total > 0)) continue;
    if (longest === null || t.left > longest.left) longest = t;
  }
  const timing = markConst !== 1 ? null : longest;
  return {
    status, athena, apollo, mark, repair,
    mul: status * athena * apollo * mark * repair,
    locked, timing,
  };
}

/**
 * 当前玩家的实际走速（px/s）：`walk()` 与局内属性面板共用同一份数学，
 * 判定与显示不会各算一份。纯只读；V 层拿本机实体调用只作展示，
 * 不写 S、不进帧、不进 hash。
 */
export function moveSpeedOf(
  s: GameState, p: Player, dx: number, dy: number, dist: number,
): number {
  const f = moveSpeedFactors(s, p, dx, dy, dist);
  if (f.locked) return 0;
  // 靴子主词条是绝对 px/s，加在基础走速上（不吃闪避的爆发位移）。
  return p.dodge > 0 ? 560
    : (PLAYER_MOVE_SPEED + gearMoveSpeedOf(p.runInventory))
      * f.status * f.athena * f.apollo * f.mark * f.repair;
}

export function walk(s: GameState, dt: number): void {
  const p = s.player;
  // 禁锢 / 硬控：钉在原地。落点与指令都保留（禁锢解除后会接着走），只是这一帧不动。
  if (lockedFlags(p).noMove) {
    p.vx = 0;
    p.vy = 0;
    for (const mark of p.trail) mark.life -= dt;
    p.trail = p.trail.filter((mark) => mark.life > 0);
    return;
  }
  const { goal, dx, dy, dist } = moveGoalOf(s, p);
  const speed = moveSpeedOf(s, p, dx, dy, dist);
  if (s.moveMode !== 'idle' && dist > 6) {
    const nx = dx / dist;
    const ny = dy / dist;
    p.vx = nx * speed;
    p.vy = ny * speed;
    // **朝向平滑过渡，不是直接赋值。** 直接 `p.face = atan2(...)` 会让转弯在
    // 一帧内跳 90°，持械手臂（离身体中心 14px）跟着瞬移 —— 用户 2026-11-17 报的
    // 「武器转向不连贯、会瞬移」。移动方向仍然立即生效，只有"看哪边"在追。
    const want = atan2(ny, nx);
    const turn = atan2(sin(want - p.face), cos(want - p.face));
    p.face += turn * Math.min(1, dt * TURN_RATE);
    const fromX = p.x;
    const fromY = p.y;
    moveWithCollision(s, p.vx * dt, p.vy * dt);
    // The walk cycle is driven by the ground actually covered (not by time and
    // not by the intended velocity): pushing into a wall must not tread in
    // place, and a dodge must step twice as fast as a walk.
    p.stride += Math.sqrt((p.x - fromX) * (p.x - fromX) + (p.y - fromY) * (p.y - fromY)) / STRIDE_PIXELS;
    if (s.path.length > 0 && Math.sqrt((goal.x - p.x) * (goal.x - p.x) + (goal.y - p.y) * (goal.y - p.y)) < 12) {
      s.path.shift();
    }
  } else {
    p.vx *= 0.72;
    p.vy *= 0.72;
    if (s.path.length > 0) s.path.shift();
    else if (s.moveMode === 'point') s.moveMode = 'idle';
  }
  for (const mark of p.trail) mark.life -= dt;
  p.trail = p.trail.filter((mark) => mark.life > 0);
  // determinism-ok: 冲刺残影是纯表现，不落帧状态、不进 hash
  if (p.dodge > 0 && Math.random() < 0.5) p.trail.push({ x: p.x, y: p.y, life: 0.32 });
}

/**
 * Body footprints for BODY vs BODY separation only. Walls keep using the 10px
 * probe in `canStand`; these are the standing footprints two characters may
 * not share.
 */
export const PLAYER_FOOT_RADIUS = 12;
export const MONSTER_FOOT_RADIUS = 10;
/** Two passes settle a crowd: the second pass cleans up the first one's pushes. */
const SEPARATION_PASSES = 2;

interface Body {
  x: number;
  y: number;
}

/** Offsetting a body is itself collision-checked, so nobody is pushed into a wall. */
function nudge(s: GameState, body: Body, dx: number, dy: number): boolean {
  const nx = body.x + dx;
  const ny = body.y + dy;
  if (!canStand(s.world, nx, ny)) return false;
  body.x = nx;
  body.y = ny;
  return true;
}

/** Shove two overlapping bodies apart, half the overlap each. */
function separate(s: GameState, a: Body, b: Body, minDist: number): void {
  let dx = b.x - a.x;
  let dy = b.y - a.y;
  let d = Math.sqrt((dx) * (dx) + (dy) * (dy));
  if (d >= minDist) return;
  if (d < 1e-4) {
    // Exactly fused: pick a stable axis so the two do not oscillate forever.
    dx = 1;
    dy = 0;
    d = 1;
  }
  const ux = dx / d;
  const uy = dy / d;
  let remaining = minDist - d;
  const half = remaining / 2;
  if (nudge(s, b, ux * half, uy * half)) remaining -= half;
  const take = Math.min(half, remaining);
  if (take > 0 && nudge(s, a, -ux * take, -uy * take)) remaining -= take;
  // A body pinned by a wall hands its whole share to the other one.
  if (remaining > 0.01 && !nudge(s, b, ux * remaining, uy * remaining)) {
    nudge(s, a, -ux * remaining, -uy * remaining);
  }
}

/**
 * Bodies never interpenetrate: player vs monster, monster vs monster,
 * player vs player.
 *
 * Runs AFTER both sides have moved and after swing knockback, as a soft
 * push-out. A hard "stop at contact" rule would let a monster freeze the
 * player against a wall instead of sliding past, so both sides give way.
 */
export function resolveBodyOverlap(s: GameState): void {
  for (let pass = 0; pass < SEPARATION_PASSES; pass += 1) {
    const live = s.skeletons.filter((sk) => sk.alive);
    const players = sortedPlayers(s);
    // 每个玩家都要被推开：只推本机玩家会让远端玩家的坐标在两端不同，
    // 而坐标进 hash，下一帧就是一次确定的分叉。
    for (const p of players) {
      // 神行风隙：相位期间忽略单位碰撞，自己不被推离；两端按同一份 athena 状态判定。
      if (p.athena.phaseTicks > 0) continue;
      for (const sk of live) {
        separate(s, p, sk, PLAYER_FOOT_RADIUS + MONSTER_FOOT_RADIUS);
      }
    }
    for (let i = 0; i < live.length; i += 1) {
      for (let j = i + 1; j < live.length; j += 1) {
        separate(s, live[i]!, live[j]!, MONSTER_FOOT_RADIUS * 2);
      }
    }
    // 玩家与玩家：PVP 里两个人原本能一路走到模型完全重合。按 id 排序
    // 两两推，两端用同一份名单 / 同一份顺序，坐标进 hash 也逐位一致。
    for (let i = 0; i < players.length; i += 1) {
      for (let j = i + 1; j < players.length; j += 1) {
        // 神行风隙：相位玩家不与任何单位做分离（两端同一份 S 层判定）。
        if (players[i]!.athena.phaseTicks > 0 || players[j]!.athena.phaseTicks > 0) continue;
        separate(s, players[i]!, players[j]!, PLAYER_FOOT_RADIUS * 2);
      }
    }
  }
}
