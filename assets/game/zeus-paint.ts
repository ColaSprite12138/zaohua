/**
 * 天威 V 层：单位印记 + 雷场（2026-12-01）
 *
 * 与 `skill-fx.ts` 的「一次性特效」分工：
 * - `skill-fx.ts` 只画落地 / 引爆那一瞬（由 `s.skillFx` 事件驱动）；
 * - 本文件直接读 `GameState.seals` / `ruleZones` 这两个 **S 层共享状态**，
 *   所以印记真的挂在目标身上、倒计时真的跟着剩余时间走、雷场换相真的与
 *   0.5s 伤害 tick 同源（`zone.ticks`）。规格 v2 §11 的四条新验收都落在这里。
 *
 * 全部整数格 fillRect，无渐变 / 圆角 / 抗锯齿 / 位图；随机用整数混合 hash，
 * 不引任何超越函数。绘制参数不进 GameState / hash（纯 V 层）。
 */
import { ZEUS_RAMP, type FxPainter } from './skill-fx.ts';
import type { GameState, StatusHost } from '../combat/state.ts';
// 倒计时格数与 S 层印记时长同源：以前这里硬编码 4 / 6，改 LIFE 容易漏改绘制。
import { ZEUS_SPARK_LIFE, ZEUS_EDICT_LIFE, ZEUS_FIELD_TICK } from '../combat/zeus.ts';
import { statusOf } from '../combat/status.ts';
import { cos as tcos, sin as tsin } from '../net/trig.ts';

/** 色板唯一数据源：`skill-fx.ts::ZEUS_RAMP`，不再复制 5 个色号。 */
const RAMP: readonly string[] = ZEUS_RAMP;
const DIR8: readonly (readonly [number, number])[] = [
  [1, 0], [0, 1], [-1, 0], [0, -1],
  [1, 1], [-1, 1], [-1, -1], [1, -1],
];

/** 纯整数混合 hash（零超越函数）：同一 (坐标, tick) 两端画得一模一样。 */
function hash(n: number): number {
  let v = (n | 0) ^ 0x9e3779b9;
  v = Math.imul(v ^ (v >>> 16), 0x85ebca6b);
  v = Math.imul(v ^ (v >>> 13), 0xc2b2ae35);
  return ((v ^ (v >>> 16)) >>> 0) / 4294967296;
}

function targetPos(s: GameState, key: string): { x: number; y: number } | null {
  if (key.startsWith('p:')) {
    const id = key.slice(2);
    const p = s.players.find((q) => q.id === id);
    return p === undefined || p.hp <= 0 ? null : { x: p.x, y: p.y };
  }
  const index = Number(key.slice(3));
  const sk = s.skeletons[index];
  return sk === undefined || !sk.alive ? null : { x: sk.x, y: sk.y };
}

function rect(g: FxPainter, color: string, alpha: number, x: number, y: number, w: number, h: number): void {
  g.globalAlpha = Math.max(0, Math.min(1, alpha));
  g.fillStyle = color;
  g.fillRect(Math.round(x), Math.round(y), w, h);
}

/** 印记：spark 菱形 / edict 双横杠，脚下 `y+8`，每 1s 灭 1 格倒计时。 */
function paintSeals(g: FxPainter, s: GameState): void {
  for (const seal of s.seals) {
    if (seal.life <= 0) continue;
    const pos = targetPos(s, seal.target);
    if (pos === null) continue;
    const x = pos.x;
    const y = pos.y + 8;
    const max = seal.kind === 'spark' ? ZEUS_SPARK_LIFE : ZEUS_EDICT_LIFE;
    const lit = Math.max(1, Math.ceil(seal.life));

    // 常驻期不用白芯（避免抢角色剪影）；最后 1s 整印提一档并闪一次白芯。
    const nearEnd = seal.life < 1;
    const main = nearEnd ? RAMP[3] : RAMP[2];
    const core = nearEnd ? RAMP[4] : RAMP[3];
    if (seal.kind === 'spark') {
      // 菱形楔子 4 块（不闭合成同心靶环）
      rect(g, RAMP[3], 0.9, x - 2, y - 6, 4, 4);
      rect(g, main, 0.9, x - 6, y - 2, 4, 4);
      rect(g, main, 0.9, x + 2, y - 2, 4, 4);
      rect(g, main, 0.9, x - 2, y + 2, 4, 4);
      rect(g, core, 0.9, x - 2, y - 2, 4, 4);
    } else {
      // 双横杠 + 中央方块（与菱形两两不撞）
      rect(g, main, 0.9, x - 9, y - 4, 18, 2);
      rect(g, RAMP[3], 0.9, x - 9, y + 2, 18, 2);
      rect(g, core, 0.9, x - 2, y - 2, 4, 4);
    }
    // 倒计时格：max 格，剩余整秒数点亮，熄灭态用 dark 档
    for (let i = 0; i < max; i += 1) {
      rect(g, i < lit ? RAMP[3] : RAMP[0], i < lit ? 0.9 : 0.25,
        x - (max * 4) / 2 + i * 4, y + 10, 3, 2);
    }
  }
}

/** 严格正圆边界环：按弧长分段并钳到 48 段，不压扁 y、无 hash 凹凸、无随机留白。 */
function fieldRing(g: FxPainter, x: number, y: number, r: number, alpha: number): void {
  // 天雷贯落半径 70→110 后仍按弧长分段；上限提到 96 与雷幕圆域同口径。
  const steps = Math.max(16, Math.min(96, Math.round((Math.PI * 2 * r) / 9)));
  const rr = Math.max(0, r - 2);
  for (let i = 0; i < steps; i += 1) {
    const a = (Math.PI * 2 * i) / steps;
    rect(g, RAMP[2], alpha, x + tcos(a) * rr - 3, y + tsin(a) * rr - 2, 6, 4);
  }
}

/** 雷场：连续暗面 + 严格边界环 + 8 条折线电弧（换相读 zone.ticks，与伤害 tick 同源）。 */
function paintRuleZones(g: FxPainter, s: GameState): void {
  for (const zone of s.ruleZones) {
    if (zone.life <= 0) continue;
    const r = Math.round(zone.radius);
    const x = zone.x;
    const y = zone.y;
    const seed = (zone.uid * 131) | 0;

    // ① 连续暗面（12px 格；ramp[1] α0.18 提一档明度，ramp[0] 与地板同为 L20–28 会融掉）
    for (let dy = -r; dy <= r; dy += 12) {
      for (let dx = -r; dx <= r; dx += 12) {
        if (dx * dx + dy * dy > r * r) continue;
        rect(g, RAMP[1], 0.18, x + dx - 6, y + dy - 6, 12, 12);
      }
    }
    // ② 严格正圆边界环（48 段上限）
    fieldRing(g, x, y, r, 0.70);
    // ③ 8 条折线电弧，每次伤害 tick 整组换相；不压扁 y（与正圆边界同心）
    for (let i = 0; i < DIR8.length; i += 1) {
      const pair = DIR8[i];
      if (pair === undefined) continue;
      const h = hash(seed + zone.ticks * 53 + i * 11);
      const off = r * (0.18 + h * 0.34);
      const ox = x + pair[0] * off;
      const oy = y + pair[1] * off;
      for (let k = 0; k < 3; k += 1) {
        const jitter = (hash(seed + zone.ticks * 97 + i * 7 + k * 17) - 0.5) * 8;
        rect(g, k === 0 ? RAMP[3] : RAMP[2], 0.80 * (1 - k * 0.12),
          ox + pair[0] * k * 12 - pair[1] * jitter - 2,
          oy + pair[1] * k * 12 + pair[0] * jitter - 2,
          Math.max(3, 6 - k), Math.max(3, 6 - k));
      }
    }
    // ④ tick 白芯：每次 0.5s 伤害跳后的 0.2s 内给 1~2 块 6px，表达「这一跳掉血了」。
    if (zone.ticks > 0 && zone.next > ZEUS_FIELD_TICK - 0.2) {
      const h = hash(seed + zone.ticks * 31);
      rect(g, RAMP[4], 0.9, x + (h - 0.5) * r - 3, y - 3, 6, 6);
      rect(g, RAMP[4], 0.7, x + (0.5 - h) * r - 3, y + 6, 6, 6);
    }
    // ⑤ 落地影子：40×3 扁块，不画 2r 宽连续横条。
    rect(g, '#050a12', 0.30, x - 20, y + r - 4, 40, 3);
  }
}

/**
 * `root` 锁扣：由 status 现算，活满 1.5s（36 帧），只钉脚下、不包裹身体。
 * 以前只在 0.35s 的 heraPull fx 里活 8 帧，剩下 28 帧玩家看不到自己被禁锢。
 * 与印记错开到 y+14 避免叠画；最后 0.25s 逐角熄灭。
 */
function paintRootLocks(g: FxPainter, s: GameState): void {
  const hosts: Array<StatusHost & { x: number; y: number }> = [];
  for (const p of s.players) {
    if (p.hp > 0) hosts.push({ x: p.x, y: p.y, statuses: p.statuses });
  }
  for (const sk of s.skeletons) {
    if (sk.alive) hosts.push({ x: sk.x, y: sk.y, statuses: sk.statuses });
  }
  const corners: readonly (readonly [number, number])[] = [[-10, -6], [10, -6], [-10, 8], [10, 8]];
  for (const host of hosts) {
    const root = statusOf(host, 'root');
    if (root === null) continue;
    const x = host.x;
    const y = host.y + 14;
    const fade = root.left < 0.25 ? root.left / 0.25 : 1;
    // 0.5s 呼吸脉冲：纯算术从 root.left 现算，V 层、不进 hash。
    const pulse = 0.72 + 0.28 * (1 - (root.left % 0.5) / 0.5);
    for (let i = 0; i < corners.length; i += 1) {
      const p = corners[i];
      if (p === undefined || fade < (i + 1) / corners.length) continue;
      // 每角 5 块（共 20 块），比 v1 的 12 块更能读出「被钉住」。
      for (let q = 0; q < 5; q += 1) {
        const sx = p[0] < 0 ? q * 3 : -q * 3;
        rect(g, RAMP[3], 0.80 * fade * pulse, x + p[0] + sx - 2,
          y + p[1] + (q === 4 ? -3 : 0) - 2, 5, 5);
      }
    }
  }
}

/**
 * 由 `paint.ts::paint()` 在 `drawSkillFx()` 之后调用一次。
 * 结束时把 globalAlpha 复位，避免污染后续 HUD 绘制。
 */
export function paintZeus(g: FxPainter, s: GameState): void {
  paintRuleZones(g, s);
  paintSeals(g, s);
  paintRootLocks(g, s);
  g.globalAlpha = 1;
}
