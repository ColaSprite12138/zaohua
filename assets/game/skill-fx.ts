/**
 * 技能瞬发特效：注册表 + 参数化画笔（2026-11-29 重画，配置见
 * `docs/design/forgeax-技能美术风格提案.md` §7）。
 *
 * 设计要点：
 *  1. **数据驱动**：新增技能只在 `SKILL_FX_SPECS` 加一行，不改绘制分支。
 *     旧的 `drawBrandedFx` 是按 fx.kind 的 102 行 if 链，30 个技能会变 600 行。
 *  2. **零引擎依赖**：只依赖 `FxPainter`（Canvas 2D 的三个成员），不 import
 *     GameState / simulation / paint，因此可被离线预览页直接 import 同一份代码。
 *  3. **四层形状语言**：主形状 + 次级碎块 + 拖尾 + 残留；每个方块都是
 *     「dark 暗底大块 + 亮芯小块上移 1px」，露出右下暗边，对应 art-style.md
 *     的顶面亮条 / 右下暗边规则。
 *  4. **4 档色阶 + 白芯**：dark / base / hi / ember / white；命中帧（hitAt）
 *     整体跳一档白芯代替全局 hitstop —— 帧同步 24Hz 下暂停模拟会分叉。
 *  5. **确定性**：所有随机感来自 seeded hash（坐标 + reach），
 *     禁止 Math.random / Date.now；第 40 帧两端逐像素一致。
 *  6. 全部整数格 fillRect，无渐变 / 圆角 / 抗锯齿 / 位图贴图。
 */

export type FxPainter = Pick<CanvasRenderingContext2D, 'globalAlpha' | 'fillStyle' | 'fillRect'>;

/** dark / base / hi / ember / white，明度依次 L20→L95。 */
export type FxRamp = readonly [string, string, string, string, string];

export type FxShape = 'orb' | 'ring' | 'sea' | 'pillar' | 'hammer' | 'mark';

export interface FxSpec {
  readonly shape: FxShape;
  readonly ramp: FxRamp;
  /** 中文名（仅预览 / 接触表用，不进游戏 UI）。 */
  readonly label: string;
  /** 主形状最大块数（预算：单特效 ≤40）。 */
  readonly blocks: number;
  /** 命中亮芯所在的进度 0..1；也是读条预警与兑现的分界。 */
  readonly hitAt: number;
  /** 拖尾段数。 */
  readonly trail: number;
  /** 读条期画收缩预警环。 */
  readonly telegraph: boolean;
  /** 画方块边界环（可读的危险范围）。 */
  readonly boundary: boolean;
}

/** 兵燹色阶：与 `paint.ts::ZONE_PAINT.ares` 同源，白芯取 art-style 金剑高光。 */
const FIRE: FxRamp = ['#7c2d12', '#c2410c', '#fb923c', '#ffd166', '#fff3c4'];

/**
 * 注册表：键 = `SkillFxKind`。换权能时只换 ramp，不动 shape。
 * 目前 6 条覆盖兵燹 5 技能 + 它们的地面残留「emberMark」。
 */
export const SKILL_FX_SPECS: Readonly<Record<string, FxSpec>> = Object.freeze({
  emberBolt: {
    shape: 'orb', ramp: FIRE, label: '烬火弹', blocks: 24,
    hitAt: 0.42, trail: 7, telegraph: false, boundary: false,
  },
  emberRing: {
    shape: 'ring', ramp: FIRE, label: '烬火环', blocks: 24,
    hitAt: 0.35, trail: 0, telegraph: false, boundary: false,
  },
  forgeSea: {
    shape: 'sea', ramp: FIRE, label: '熔炉爆炎', blocks: 40,
    hitAt: 0.55, trail: 0, telegraph: false, boundary: true,
  },
  aresPillar: {
    shape: 'pillar', ramp: FIRE, label: '不熄战神', blocks: 40,
    hitAt: 0.62, trail: 0, telegraph: true, boundary: true,
  },
  hephaestusHammer: {
    shape: 'hammer', ramp: FIRE, label: '天火铸炉', blocks: 32,
    hitAt: 0, trail: 0, telegraph: false, boundary: true,
  },
  emberMark: {
    shape: 'mark', ramp: FIRE, label: '火色灼痕', blocks: 12,
    hitAt: 1, trail: 0, telegraph: false, boundary: false,
  },
});

export function isBrandedFx(kind: string): boolean {
  return Object.prototype.hasOwnProperty.call(SKILL_FX_SPECS, kind);
}

/** 与 `paint.ts::drawSkillFx` 传入的 fx 形状一致（结构兼容，不 import 引擎）。 */
export interface FxView {
  kind: string;
  x: number;
  y: number;
  angle: number;
  reach: number;
  life: number;
  max: number;
}

/* ------------------------------------------------------------------ 工具 */

/** 统一方块尺寸令牌（art-style.md §2：技能特效 4~7px）。禁止再用变量尺寸。 */
const BLOCK_GROUND = 4;   // 地面散块 / 边界环 / 内环 / 残留
const BLOCK_MAIN = 5;     // 主形状 / 三圈环 / 火柱
const BLOCK_ACCENT = 6;   // 命中头部 / 白芯，最多 1~2 块

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const easeOut = (t: number): number => 1 - (1 - clamp01(t)) * (1 - clamp01(t));

/** seeded hash：同一技能重复释放，形状逐帧一致。 */
function hash(n: number): number {
  const v = Math.sin(n * 12.9898 + 78.233) * 43758.5453;
  return v - Math.floor(v);
}

/**
 * 一个体素方块：dark 暗底大块 + 亮芯小块（上移 1px 露出右下暗边）。
 * tier 0=dark 1=base 2=hi 3=ember 4=white。
 */
function block(
  g: FxPainter, x: number, y: number, size: number,
  ramp: FxRamp, tier: number, alpha: number,
): void {
  const cx = Math.round(x);
  const cy = Math.round(y);
  g.globalAlpha = clamp01(alpha * 0.8);
  g.fillStyle = ramp[0];
  g.fillRect(cx - (size >> 1) - 1, cy - (size >> 1) - 1, size + 1, size + 1);
  g.globalAlpha = clamp01(alpha);
  g.fillStyle = ramp[Math.min(4, Math.max(0, tier))];
  g.fillRect(cx - (size >> 1), cy - (size >> 1) - 1, size, size);
}

/** 方块边界环：给出可读的范围，不用 ctx.arc。 */
function boundaryRing(
  g: FxPainter, x: number, y: number, r: number,
  ramp: FxRamp, alpha: number, seed: number,
): void {
  const steps = Math.max(20, Math.round((Math.PI * 2 * r) / 14));
  for (let i = 0; i < steps; i += 1) {
    const ang = (Math.PI * 2 * i) / steps;
    const w = hash(i + seed);
    const rr = r - 2 - w * 3;
    block(g, x + Math.cos(ang) * rr, y + Math.sin(ang) * rr * 0.62,
      BLOCK_GROUND, ramp, w > 0.7 ? 3 : 1, alpha * (0.45 + 0.25 * w));
  }
}

/** 命中亮芯：把 tier 抬一档，代替全局 hitstop（帧同步安全）。 */
function tierOf(spec: FxSpec, u: number, base: number): number {
  return Math.abs(u - spec.hitAt) < 0.07 ? Math.min(4, base + 1) : base;
}

/* -------------------------------------------------------------- 形状原语 */

/**
 * 烬火弹 v3.3：一团火 + 水滴状拖尾（不再是「一条直线」）。
 *
 * 沿用 `paint.ts::drawProjectiles` 的 `orb` 语言：三层同心方块 + 白芯；
 * 拖尾沿 -angle 逐段递减（尺寸 9→2、颜色亮黄→橙→暗红、横向 seeded 抖动），
 * 前圆后尖 → 水滴 / 彗星形。头部随 u 沿走廊推进，判定仍是 bolt 即时命中，未改机制。
 * 轮廓用 4 个偏移小方块打散，避免「一团火」读成正方形。
 * 小光晕为去光污染后的低亮度（α0.22），命中帧白芯放大但仍不动 tick。
 */
function drawOrb(
  g: FxPainter, fx: FxView, spec: FxSpec, u: number, fade: number,
): void {
  const cosA = Math.cos(fx.angle);
  const sinA = Math.sin(fx.angle);
  const head = 16 + fx.reach * easeOut(Math.min(1, u / 0.5));
  const hx = fx.x + cosA * head;
  const hy = fx.y + sinA * head * 0.62;
  const tier = tierOf(spec, u, 3);
  const hit = tier >= 4;
  const seg = spec.trail;

  // ① 水滴拖尾：前粗后尖，逐段递减并横向抖动
  for (let k = 1; k <= seg; k += 1) {
    const back = 10 + k * 12;
    const size = Math.max(3, 17 - k * 2);
    const side = (hash(fx.x + k * 7) - 0.5) * 6;
    const px = hx - cosA * back - sinA * side;
    const py = hy - sinA * back * 0.62 + cosA * side * 0.62;
    const t = k / seg;
    block(g, px, py, size, spec.ramp,
      t < 0.35 ? 3 : t < 0.7 ? 2 : 1, fade * (0.78 - t * 0.55));
  }
  // 尾部余烬 2 颗（拖尾收成尖）
  for (let k = 0; k < 3; k += 1) {
    const back = 10 + (seg + 1 + k) * 12;
    const side = (hash(fx.y + k * 13) - 0.5) * 10;
    block(g, hx - cosA * back - sinA * side,
      hy - sinA * back * 0.62 + cosA * side * 0.62,
      2, spec.ramp, 0, fade * 0.35);
  }

  // ② 一圈小光晕（去光污染后的低亮度）
  pixelGlow(g, hx, hy, 22, 17, spec.ramp[2], fade * 0.26);

  // ③ 火团：三层同心方块 + 白芯，与飞行火球同族
  const bx = Math.round(hx);
  const by = Math.round(hy);
  g.globalAlpha = fade;
  g.fillStyle = spec.ramp[1];
  g.fillRect(bx - 11, by - 10, 22, 20);
  g.fillStyle = spec.ramp[2];
  g.fillRect(bx - 8, by - 7, 16, 14);
  g.fillStyle = spec.ramp[3];
  g.fillRect(bx - 5, by - 4, 10, 9);
  g.fillStyle = spec.ramp[4];
  g.fillRect(bx - 2, by - 2, 5, 5);

  // ④ 轮廓打散：4 个偏移小方块，让「一团火」不是正方形
  for (let i = 0; i < 6; i += 1) {
    const a = (Math.PI * 2 * i) / 6 + hash(fx.x + fx.y) * 1.5;
    const d = 11 + hash(fx.x + i * 9) * 6;
    block(g, hx + Math.cos(a) * d, hy + Math.sin(a) * d * 0.7,
      5 + (i % 2), spec.ramp, 2, fade * (0.55 + 0.2 * hash(i + fx.y)));
  }

  // ⑤ 命中帧：白芯放大 + 4 向冲击小块（纯视觉层，不动 tick）
  if (hit) {
    block(g, hx, hy, 14, spec.ramp, 4, fade);
    for (let i = 0; i < 4; i += 1) {
      const a = (Math.PI * i) / 2 + 0.4;
      block(g, hx + Math.cos(a) * 20, hy + Math.sin(a) * 14,
        BLOCK_GROUND, spec.ramp, 3, fade * 0.8);
    }
  }
}

/**
 * 缩小版火团：三层同心方块 + 白芯 + 3 个轮廓碎块。
 * 烬火环与天火铸炉共用，和烬火弹 / 飞行火球同一套语言；
 * 用状态机的 temp 决定档位，各簇可处于不同温度。
 */
function fireCluster(
  g: FxPainter, cx: number, cy: number, size: number,
  ramp: FxRamp, alpha: number, temp: number, seed: number,
): void {
  const bx = Math.round(cx);
  const by = Math.round(cy);
  const w = Math.max(4, Math.round(size));
  const tier = Math.min(4, Math.max(1, Math.round(temp)));
  g.globalAlpha = alpha;
  g.fillStyle = ramp[Math.max(1, tier - 1)];
  g.fillRect(bx - (w >> 1), by - (w >> 1), w, w - 1);
  g.fillStyle = ramp[tier];
  g.fillRect(bx - (w >> 1) + 2, by - (w >> 1) + 1,
    Math.max(2, w - 4), Math.max(2, w - 4));
  g.fillStyle = ramp[Math.min(4, tier + 1)];
  const c = Math.max(2, Math.round(w * 0.35));
  g.fillRect(bx - (c >> 1), by - (c >> 1), c, c);
  for (let i = 0; i < 3; i += 1) {
    const ang = (Math.PI * 2 * i) / 3 + hash(seed) * 1.5;
    const d = w * 0.55 + hash(seed + i) * 3;
    block(g, cx + Math.cos(ang) * d, cy + Math.sin(ang) * d,
      3 + (i % 2), ramp, tier, alpha * 0.7);
  }
}

/**
 * 烬火环 v3.5：以自身为圆心炸开的**正圆火环**。
 * 旧版是「压扁椭圆上 32 个孤立小方块」—— 既与 sweep 的正圆判定
 * (`sqrt(dx²+dy²) > reach+20`) 不符，又读成一圈 LED 灯点。
 * 新版沿正圆排布小火团簇（三层同心方块 + 白芯 + 轮廓碎块），
 * 每簇用状态机取温度、带 2 段向外径向拖尾，内圈留空。
 * 半径由 fx.reach 驱动（来自 skill.xlsx::reach=175），不压扁 y。
 */
function drawRing(
  g: FxPainter, fx: FxView, spec: FxSpec, u: number, fade: number, spread: number,
): void {
  const r = 18 + fx.reach * spread;
  const seed = fx.x + fx.y;
  const steps = Math.min(48, Math.max(16, Math.round((Math.PI * 2 * r) / 14)));
  for (let i = 0; i < steps; i += 1) {
    const ang = (Math.PI * 2 * i) / steps;
    const cs = flameCellState(i, 0, u, seed);   // 各簇独立温度（相位用特效进度）
    const px = fx.x + Math.cos(ang) * r;
    const py = fx.y + Math.sin(ang) * r;        // 正圆
    const size = 8 + Math.round(4 * cs.fuel);
    fireCluster(g, px, py, size, spec.ramp,
      fade * (0.55 + 0.35 * Math.max(1, cs.temp) / 4),
      Math.max(1, cs.temp), i + seed);
    for (let k = 1; k <= 2; k += 1) {
      const d = r + 8 + k * 7;
      block(g, fx.x + Math.cos(ang) * d, fx.y + Math.sin(ang) * d,
        Math.max(2, 5 - k), spec.ramp, k === 1 ? 3 : 1, fade * (0.4 - k * 0.12));
    }
  }
}

function drawSea(
  g: FxPainter, fx: FxView, spec: FxSpec, u: number, fade: number,
): void {
  const r = fx.reach;
  const seed = fx.x + fx.y + r;
  const tier = tierOf(spec, u, 2);
  if (spec.boundary) boundaryRing(g, fx.x, fx.y, r, spec.ramp, fade, seed);
  // 三圈按进度依次点亮（节奏，不是一次性铺满）。
  for (let ring = 0; ring < 3; ring += 1) {
    const lit = Math.max(0, Math.min(1, (u - ring * 0.16) / 0.3));
    if (lit <= 0) continue;
    const rr = r * (0.3 + ring * 0.3);
    // 相邻块中心距 >= 3x 块宽，绝不粘连成团。
    const steps = Math.max(12, Math.round((Math.PI * 2 * rr) / (BLOCK_MAIN * 3)));
    for (let i = 0; i < steps; i += 1) {
      const a = (Math.PI * 2 * i) / steps;
      block(g, fx.x + Math.cos(a) * rr, fx.y + Math.sin(a) * rr * 0.62,
        BLOCK_MAIN, spec.ramp, ring === 2 ? tier : 2, fade * lit * 0.72);
    }
  }
  // 密度梯度散块：内 55% / 中 30% / 外 12%，地面透出来，不再是实心地毯。
  for (let dy = -r; dy <= r; dy += 20) {
    for (let dx = -r; dx <= r; dx += 20) {
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d > r - 8) continue;
      const h = hash(dx + dy * 0.37 + seed);
      const t = d / Math.max(1, r);
      const keep = t < 0.45 ? 0.55 : t < 0.8 ? 0.3 : 0.12;
      if (h > keep) continue;
      block(g, fx.x + dx, fx.y + dy * 0.62, BLOCK_GROUND, spec.ramp,
        h < 0.12 ? 3 : 1, fade * (0.6 + 0.3 * (1 - t)));
    }
  }
  // 上窜火苗：每簇主体 + 尾随两块。
  for (let i = 0; i < 6; i += 1) {
    const phase = (u * 1.6 + i / 6) % 1;
    const a = i * 2.399 + hash(seed) * 6;
    const cx = fx.x + Math.cos(a) * r * 0.45;
    const cy = fx.y + Math.sin(a) * r * 0.3 - phase * 30;
    block(g, cx, cy, BLOCK_ACCENT, spec.ramp, 4, fade * (1 - phase) * 0.9);
    block(g, cx, cy + 7, BLOCK_GROUND, spec.ramp, 1, fade * (1 - phase) * 0.45);
  }
}

function drawPillar(
  g: FxPainter, fx: FxView, spec: FxSpec, u: number, fade: number,
): void {
  const r = fx.reach;
  const seed = fx.x + fx.y + r;
  if (spec.boundary) boundaryRing(g, fx.x, fx.y, r, spec.ramp, fade * 0.7, seed);
  if (spec.telegraph && u < spec.hitAt) {
    // 读条期：三道外圈向内收缩，给对手反应窗口。
    const k = u / spec.hitAt;
    for (let ring = 0; ring < 3; ring += 1) {
      const rr = r * (1 - k) + ring * 16;
      const steps = 24;
      for (let i = 0; i < steps; i += 1) {
        const a = (Math.PI * 2 * i) / steps;
        block(g, fx.x + Math.cos(a) * rr, fx.y + Math.sin(a) * rr * 0.62,
          BLOCK_GROUND, spec.ramp, ring === 0 ? 3 : 0, fade * 0.55);
      }
    }
    return;
  }
  // 兑现期：火柱分层（下粗上细）+ 命中帧白芯 + 外扩环。
  const k = Math.max(0, (u - spec.hitAt) / Math.max(0.01, 1 - spec.hitAt));
  const tier = tierOf(spec, u, 3);
  for (let y = 0; y < 8; y += 1) {
    block(g, fx.x, fx.y - y * 9, BLOCK_MAIN, spec.ramp,
      y < 3 ? tier : y < 6 ? 2 : 1, fade * (1 - k * 0.5));
  }
  const rr = r * easeOut(Math.min(1, k / 0.4));
  for (let i = 0; i < 20; i += 1) {
    const a = (Math.PI * 2 * i) / 20;
    block(g, fx.x + Math.cos(a) * rr, fx.y + Math.sin(a) * rr * 0.62,
      BLOCK_MAIN, spec.ramp, 2, fade * 0.62);
  }
}

/**
 * 天火铸炉 v3.5：读条落点预警 → 火球从上方砸下 → 落地火团冲击环。
 * 旧版是「8 点方框 + 竖方块柱 + 8 向方形炸点」，读成方块锤子。
 * 新版全部正圆、不压扁 y：判定半径来自 skill.xlsx::width=90
 * （strike resolver 用 `sqrt(dx²+dy²) > def.width`，spawnFx 传 def.width），
 * 施法距离来自 reach=330（落点钳到 reach 内），两者都在表里。
 * 火球沿用烬火弹的三层同心方块 + 水滴拖尾语言。
 */
/**
 * 天火铸炉 v3.6：读条落点范围提示 → 陨石式大火球砸下 → 落地冲击环。
 * 半径来自 `skill.xlsx::width`（本轮 90→120），strike 判定 `sqrt(dx²+dy²) > def.width`，
 * spawnFx 传 def.width，所以视觉自动跟着表走；施法距离 reach=330 钳制落点。
 * 全部正圆、不压扁 y；读条期给出「该躲出哪个圈」的明确提示。
 */
function drawHammer(
  g: FxPainter, fx: FxView, spec: FxSpec, u: number, fade: number,
): void {
  const r = Math.max(24, fx.reach);
  const seed = fx.x + fx.y + r;
  const telegraph = u < spec.hitAt;

  // 读条期预警由 paint.ts::drawCastTelegraphs 负责（画在地面层、两端可见），
  // 这里只保留兑现后的淡落点余痕，不再重复画一套亮黄预警环。
  if (!telegraph) {
    const edgeSteps = Math.max(32, Math.round((Math.PI * 2 * r) / 7));
    for (let i = 0; i < edgeSteps; i += 1) {
      const ang = (Math.PI * 2 * i) / edgeSteps;
      g.globalAlpha = fade * 0.25;
      g.fillStyle = spec.ramp[2];
      g.fillRect(Math.round(fx.x + Math.cos(ang) * r) - 3,
        Math.round(fx.y + Math.sin(ang) * r) - 2, 6, 4);
    }
  }

  // ⑤ 兑现：陨石砸地 —— 爆闪 + 双层冲击波 + 放射裂痕 + 碎块飞溅 + 中心大火团。
  // 旧版只有「中心一个小火团 + 一圈 8px 火花」，读成小石子带起灰尘，没有重量。
  const k = (u - spec.hitAt) / Math.max(0.01, 1 - spec.hitAt);
  const hitK = Math.min(1, k / 0.28);                 // 冲击集中在前 28%
  const ease = 1 - (1 - hitK) * (1 - hitK);          // 扩张先慢后快：纯 V 层的重量感
  const alpha = fade * (1 - k * 0.55);

  // ⓪ 中心冲击坑：暗色大实块，给「砸进地面」的重量（不是一圈细线）
  g.globalAlpha = alpha * 0.72;
  g.fillStyle = spec.ramp[0];
  g.fillRect(Math.round(fx.x) - 32, Math.round(fx.y) - 26, 64, 52);

  // ① 命中爆闪：大白芯 + 四向冲击十字（只在前 20% 出现）
  if (k < 0.2) {
    const flash = 1 - k / 0.2;
    g.globalAlpha = alpha * flash;
    g.fillStyle = spec.ramp[4];
    g.fillStyle = spec.ramp[3];
    g.fillRect(Math.round(fx.x) - 30, Math.round(fx.y) - 26, 60, 52);
    g.fillStyle = spec.ramp[4];
    g.fillRect(Math.round(fx.x) - 26, Math.round(fx.y) - 22, 52, 44);
    for (let i = 0; i < 4; i += 1) {
      const ang = (Math.PI * i) / 2 + 0.35;
      const d = 22 + 26 * ease;
      block(g, fx.x + Math.cos(ang) * d, fx.y + Math.sin(ang) * d,
        14, spec.ramp, 4, alpha * flash);
    }
  }

  // ② 双层冲击波环：正圆、粗亮方块，内环 0.62r / 外环 1.0r
  for (let ring = 0; ring < 2; ring += 1) {
    const rr = 12 + r * (ring === 0 ? 0.62 : 1.0) * ease;
    const steps = Math.max(28, Math.round((Math.PI * 2 * rr) / 9));
    for (let i = 0; i < steps; i += 1) {
      const ang = (Math.PI * 2 * i) / steps;
      g.globalAlpha = alpha * (ring === 0 ? 0.8 : 0.55) * (1 - k * 0.5);
      g.fillStyle = spec.ramp[ring === 0 ? 4 : 3];
      g.fillRect(Math.round(fx.x + Math.cos(ang) * rr) - 7,
        Math.round(fx.y + Math.sin(ang) * rr) - 5, 14, 9);
    }
  }

  // ③ 放射状地面裂痕：8 条方块链，越远越暗
  for (let i = 0; i < 8; i += 1) {
    const ang = (Math.PI * 2 * i) / 8 + hash(seed) * 0.4;
    for (let seg = 1; seg <= 10; seg += 1) {
      const d = seg * (r * 0.9 / 10);
      const wob = (hash(i * 17 + seg) - 0.5) * 6;
      g.globalAlpha = alpha * Math.max(0.15, 0.7 - seg * 0.05);
      g.fillStyle = seg < 4 ? spec.ramp[3] : spec.ramp[0];
      g.fillRect(Math.round(fx.x + Math.cos(ang) * d - Math.sin(ang) * wob) - 3,
        Math.round(fx.y + Math.sin(ang) * d + Math.cos(ang) * wob) - 3, 9, 6);
    }
  }

  // ④ 碎块飞溅：20 颗，径向飞出 + 抛物线回落
  for (let i = 0; i < 20; i += 1) {
    const ang = (Math.PI * 2 * i) / 20 + hash(i + seed) * 0.6;
    const speed = 40 + hash(i * 3 + seed) * 70;
    const d = speed * hitK;
    const lift = 30 * hitK - 46 * hitK * hitK;
    const sz = 3 + Math.round(hash(i * 7 + seed) * 4);
    g.globalAlpha = alpha * (1 - hitK * 0.8);
    g.fillStyle = spec.ramp[i % 3 === 0 ? 4 : i % 3 === 1 ? 3 : 2];
    g.fillRect(Math.round(fx.x + Math.cos(ang) * d) - (sz >> 1),
      Math.round(fx.y + Math.sin(ang) * d * 0.7 - lift), sz, sz);
  }

  // ⑤ 中心大火团 + 原有小火团外扩环
  fireCluster(g, fx.x, fx.y, 52, spec.ramp, alpha, 4, seed);
  const ringSteps = Math.min(28, Math.max(12, Math.round((Math.PI * 2 * r) / 16)));
  for (let i = 0; i < ringSteps; i += 1) {
    const ang = (Math.PI * 2 * i) / ringSteps;
    const d = 10 + r * k * 0.85;
    const px = fx.x + Math.cos(ang) * d;
    const py = fx.y + Math.sin(ang) * d;
    const cs = flameCellState(i, 1, u, seed);
    fireCluster(g, px, py, 8, spec.ramp, fade * (1 - k * 0.7),
      Math.max(1, cs.temp), i + seed);
    block(g, fx.x + Math.cos(ang) * (d + 10), fx.y + Math.sin(ang) * (d + 10),
      3, spec.ramp, 2, fade * (1 - k) * 0.4);
  }

}

function drawMark(
  g: FxPainter, fx: FxView, spec: FxSpec, fade: number,
): void {
  const cosA = Math.cos(fx.angle);
  const sinA = Math.sin(fx.angle);
  for (let d = 10; d < fx.reach; d += 18) {
    const h = hash(d + fx.x + fx.y);
    block(g, fx.x + cosA * d, fx.y + sinA * d * 0.62, BLOCK_GROUND, spec.ramp,
      h > 0.7 ? 1 : 0, fade * 0.34);
    block(g, fx.x + cosA * d - sinA * 10, fx.y + sinA * d * 0.62 + cosA * 6,
      BLOCK_GROUND, spec.ramp, 0, fade * 0.24);
  }
}

/* -------------------------------------------------------------- 统一入口 */

/**
 * 画一条特效。由 `paint.ts::drawSkillFx` 调用，也可被离线预览页直接 import
 * —— 预览与游戏用的是同一份代码，不是另写的"示意图"。
 */
export function paintSkillFx(
  g: FxPainter, fx: FxView, u: number, fade: number, spread: number,
): void {
  const spec = SKILL_FX_SPECS[fx.kind];
  if (spec === undefined) return;
  switch (spec.shape) {
    case 'orb': drawOrb(g, fx, spec, u, fade); break;
    case 'ring': drawRing(g, fx, spec, u, fade, spread); break;
    case 'sea': drawSea(g, fx, spec, u, fade); break;
    case 'pillar': drawPillar(g, fx, spec, u, fade); break;
    case 'hammer': drawHammer(g, fx, spec, u, fade); break;
    case 'mark': drawMark(g, fx, spec, fade); break;
  }
}


/* ------------------------------------------------------------ 地面区域地皮 */

export interface ZoneView {
  uid: number;
  element: string;
  x: number;
  y: number;
  radius: number;
  life: number;
  max: number;
}

/** 与旧 ZONE_PAINT 同源，补成 5 档；白芯只在火舌尖端出现。 */
const ZONE_PALETTES: Readonly<Record<string, FxRamp>> = Object.freeze({
  ares: ['#7c2d12', '#c2410c', '#fb923c', '#ffd166', '#fff3c4'],
  apollo: ['#14532d', '#166534', '#4ade80', '#bbf7d0', '#eafff0'],
  demeter: ['#164e63', '#0e7490', '#8be9fd', '#eaf8ff', '#ffffff'],
  poseidon: ['#172554', '#1e3a8a', '#60a5fa', '#bfdbfe', '#eff6ff'],
});

/**
 * 地面区域（火海 / 毒池 / 霜面 / 水洼）v1.2。
 *
 * 用户评审：v1.1 的「每格暗底亮芯 + hash 密度撒点」读成**地板上的 LED 灯珠**，
 * 没有火焰该有的连续面与向上烧的形状。本版四层全部改成连续 / 有方向的结构：
 *  ① 连续环带底（块首尾相接，从外到内渐亮）—— 一片火，不是一排灯点；
 *  ② 中心火芯：小片连续亮块，不自带立体暗边；
 *  ③ 竖向火舌：向上收窄的三段短柱，seeded 位置 + 时间呼吸 ——「烧」的读法来源；
 *  ④ 连续边界带：清晰可读的范围轮廓。
 * 方块一律 2~8px（旧版 12×8），纯色平面，无渐变 / 圆角 / 抗锯齿。
 * ⚠ 不压扁 y：spawnZone() 用 sqrt(dx²+dy²) 圆形判定，压扁会造成「看着圈外、实际掉血」。
 */
/* --------------------- 项目既有的体素语言：分层方块 + 方块抖动光晕 + 拖尾 */

/**
 * 与 `voxel.ts::drawPixelGlow` 同算法的 4px 方块抖动光晕（alpha 随距离衰减）。
 * 用 globalAlpha 而不是 rgba 字符串，保持零引擎依赖；无渐变、无 blur。
 */
function pixelGlow(
  g: FxPainter, x: number, y: number, rx: number, ry: number,
  color: string, alpha: number,
): void {
  if (rx <= 0 || ry <= 0) return;
  const cell = 4;
  const cx = Math.round(x);
  const cy = Math.round(y);
  for (let j = -Math.ceil(ry / cell) * cell; j <= ry; j += cell) {
    for (let i = -Math.ceil(rx / cell) * cell; i <= rx; i += cell) {
      const d = Math.sqrt((i / rx) * (i / rx) + (j / ry) * (j / ry));
      if (d > 1) continue;
      g.globalAlpha = clamp01(alpha * (1 - d * 0.75));
      g.fillStyle = color;
      g.fillRect(cx + i, cy + j, cell, cell);
    }
  }
}

/* --------------------------- 火焰方块状态机（P0，纯 V 层现算） ---------------------------
 * 用户 2026-11-30 确认：火苗状态是纯动画表现，不用存档、不要求不同客户端一致。
 * 因此三整数状态（温度 / 寿命 / 燃料）**不写 GameState、不进 SHARED_KEYS、不进 hash**，
 * 每帧从 (格坐标, s.t, uid) 确定性现算；内存 0、包体 0、无 two-seat-parity 闭环成本。
 * 仍用 seeded hash 而非 Math.random：check-determinism 是全项目守卫，且接触表要可复现。
 * 「先量化再出图案」借自被否掉的方案 3 的方法论：phase 先量化成 6 帧，再映射状态，
 * 不是画完再降采样加马赛克。
 */
interface CellState {
  /** 4 白黄 / 3 橙 / 2 红 / 1 暗红 / 0 烟灰 */
  temp: number;
  /** 0..5，6 帧图案循环（24Hz 下 250ms 一轮） */
  frame: number;
  /** 0.4..1，本代燃料，决定这格烧多久、多宽 */
  fuel: number;
}

function flameCellState(col: number, row: number, t: number, uid: number): CellState {
  const off = hash(col * 12.9898 + row * 78.233 + uid);
  const cycle = 1.1 + off * 0.6;                       // 每格独立周期
  const gen = Math.floor((t + off * cycle) / cycle);    // 每代换燃料
  const phase = ((t + off * cycle) % cycle) / cycle;
  const gs = hash(gen * 31 + col * 7 + row * 13 + uid);
  const fuel = 0.4 + 0.6 * gs;
  // 燃料少则提前烧尽：burn 比 phase 跑得快
  const burn = Math.min(1, phase / Math.max(0.35, fuel));
  const temp = burn < 0.15 ? 4 : burn < 0.38 ? 3
    : burn < 0.62 ? 2 : burn < 0.82 ? 1 : 0;
  const frame = Math.min(5, Math.floor(phase * 6));     // 先量化
  return { temp, frame, fuel };
}

interface FlameItem {
  y: number; x: number; h: number; w: number; alpha: number; seed: number;
}

/**
 * 地面区域 v1.7：**沿用 `paint.ts::drawProjectiles` 的既有体素语言**，
 * 不自己发明斜投影 / 等距立方体 / 长方体柱。
 *
 * 与飞行火球完全同族的四件套：
 *  ① 三层同心方块（暗底 ramp[1] → 主色 ramp[2] → 亮芯 ramp[3] → 白点 ramp[4]），
 *     尺寸逐层递减、中心逐层上移，读成「往上烧」而不是柱子；
 *  ② `pixelGlow` 4px 方块抖动光晕（替代径向渐变）；
 *  ③ 3 段向上递减方块拖尾（火球是向后 4 段，这里改为向上）；
 *  ④ 落地影子（10×3 深色扁块，alpha 0.3）——「离地」靠影子，不靠透视。
 * 区域底 = 严格正圆的连续暗面（纯色、不分格、不描边、无随机凹凸），
 * 边界 = 固定半径的连续方块环（不压扁 y），两者与判定范围完全一致；
 * 火苗按落地 y 升序排序，远的先画、近的遮挡远的。
 *
 * 全部整数格 fillRect、纯色、无渐变 / 圆角 / 抗锯齿 / 位图贴图；
 * 圆形判定不压扁 y（spawnZone 用 sqrt(dx²+dy²)）。
 */
/**
 * 地面区域 v1.9：**高密度火焰 / 光污染**（用户 2026-11-30 明确要求）。
 *
 * 沿用既有弹道语言，只把「数量、尺寸、亮度、光晕范围」拉满：
 *  · 30 簇火苗 + 22 颗余烬（v1.8 是 9 + 8），每簇三层同心方块 + 白芯 + 5 段拖尾；
 *  · 新增**区域级稀疏方块光晕**（12px cell）铺满整个正圆，制造整片光污染；
 *  · 焦痕、边界环、火芯整体提一档明度；每簇自带小光晕。
 * 硬约束保持：焦痕 `d > r` 严格裁切、边界 `rr=r-2` 连续不压扁、火苗正圆分布、
 * 按落地 y 深度排序、全部整数格纯色 fillRect、无渐变 / 圆角 / 抗锯齿 / 位图贴图。
 *
 * ⚠ 预算：按 r=140 估算约 2650 次 fillRect / 区域 / 帧（v1.8 约 1100），
 *    同屏 2 区域 ≈5300。需真机实测 FPS；若掉帧，优先砍区域光晕与焦痕格数，
 *    不砍火苗数量（那是玩家要的观感）。
 */
/**
 * 地面区域 v2.1：**去光污染 + 火苗生灭循环**。
 *
 * ① 去掉 v1.9 的区域级方块光晕、把每簇小光晕缩回一圈、色阶与边界环回落，
 *    但**保留 30 簇 / 22 余烬的火苗数量**（用户上一轮明确要「更多的火焰更多的火苗」）。
 * ② 修「火苗从始至终只在一个地方变大变小、太程序化」：v1.9~v2.0 每簇位置固定、
 *    只按 phase 缩放尺寸。现在每簇有独立生命周期 CYCLE，
 *    `gen = floor((t+offset)/CYCLE)` 每代**换一个位置**（seeded），
 *    phase 走「出生 0–0.18 → 旺盛 0.18–0.62（带摇摆）→ 熄灭 0.62–1（收缩 + 上飘淡出）」，
 *    横向随生命推进飘动，形状 seed 每代也变 —— 不再钉在原地呼吸。
 *
 * 硬约束：焦痕 `d > r` 严格正圆、边界 `rr=r−2` 连续不压扁、火苗正圆分布、
 * 按落地 y 深度排序、全部整数格纯色 fillRect、无渐变 / 圆角 / 抗锯齿 / 位图贴图、
 * 全程 seeded（无 Math.random / Date.now）、`drawZones` 的 save/restore。
 *
 * 预算：去掉区域光晕后约 **2000 次 fillRect / 区域 / 帧**（v1.9 约 2650），同屏 2 区域 ≈4000。
 */
export function paintZoneFx(g: FxPainter, zone: ZoneView, t: number): void {
  const ramp = ZONE_PALETTES[zone.element];
  if (ramp === undefined) return;
  const fade = clamp01(zone.life / Math.max(0.001, zone.max * 0.35));
  const r = zone.radius;
  const seed = zone.uid;
  const rnd = (v: number): number => Math.round(v);

  // ① 焦痕：严格正圆、暗色低 alpha（无区域级光晕、无过曝色块）
  for (let dy = -r; dy <= r; dy += 12) {
    for (let dx = -r; dx <= r; dx += 12) {
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d > r) continue;
      g.globalAlpha = fade * 0.30;
      g.fillStyle = ramp[0];
      g.fillRect(rnd(zone.x + dx) - 6, rnd(zone.y + dy) - 6, 12, 12);
    }
  }

  // ② 连续方块边界环：固定 r-2、不压扁、不留白，亮度回落
  const edgeSteps = Math.max(32, Math.round((Math.PI * 2 * r) / 6));
  for (let i = 0; i < edgeSteps; i += 1) {
    const h = hash(i * 2.7 + seed);
    const ang = (Math.PI * 2 * i) / edgeSteps;
    const rr = r - 2;
    g.globalAlpha = fade * (0.32 + 0.14 * h);
    g.fillStyle = ramp[h > 0.82 ? 3 : 2];
    g.fillRect(rnd(zone.x + Math.cos(ang) * rr) - 3,
      rnd(zone.y + Math.sin(ang) * rr) - 2, 6, 4);
  }

  const items: FlameItem[] = [];
  const rise = zone.element === 'ares' ? 1.0 : zone.element === 'apollo' ? 0.6 : 0.4;
  const CYCLE = 1.35;

  // ③ 30 簇火苗：每簇独立生灭，每代换位置
  const CLUSTERS = 30;
  for (let c = 0; c < CLUSTERS; c += 1) {
    const offset = hash(c * 17 + seed) * CYCLE;
    const tt = t * rise + offset;
    const gen = Math.floor(tt / CYCLE);
    const phase = (tt % CYCLE) / CYCLE;
    const ps = c * 13 + gen * 7 + seed;            // 每代一套新 seed
    const ca = c * 2.399 + hash(ps) * 6.28;
    const cr = r * (0.06 + 0.9 * Math.sqrt(hash(ps + 3)));
    const bx = zone.x + Math.cos(ca) * cr;
    const by = zone.y + Math.sin(ca) * cr;

    // 三段生命曲线：出生 → 旺盛（带小幅摇摆）→ 熄灭收缩
    let grow: number;
    if (phase < 0.18) grow = phase / 0.18;
    else if (phase < 0.62) grow = 1 - 0.12 * Math.abs(Math.sin(phase * 14));
    else grow = Math.max(0, 1 - (phase - 0.62) / 0.38);
    // 横向飘动 + 熄灭时向上飘散
    const drift = (hash(ps + 11) - 0.5) * 12 * phase
      + Math.sin(phase * 6 + hash(ps)) * 3;
    const lift = phase > 0.62 ? (phase - 0.62) * 24 : 0;
    const h = Math.round((22 + 26 * hash(ps + 5)) * grow) + 3;
    const w = Math.round((14 + 10 * hash(ps + 9)) * (0.6 + 0.4 * grow));
    const born = phase < 0.10 ? phase / 0.10 : 1;
    const alpha = fade * (0.55 + 0.3 * grow) * born * (phase > 0.9 ? (1 - phase) / 0.1 : 1);
    items.push({ x: bx + drift, y: by - lift, h, w, alpha, seed: ps });
  }

  // ④ 22 颗余烬：同样有独立生灭与每代换位置，向上飘更远
  const EMBERS = 22;
  for (let i = 0; i < EMBERS; i += 1) {
    const offset = hash(i * 23 + seed * 2) * CYCLE;
    const tt = t * rise * 1.4 + offset;
    const gen = Math.floor(tt / CYCLE);
    const phase = (tt % CYCLE) / CYCLE;
    const ps = i * 29 + gen * 11 + seed;
    const a = i * 2.399 + hash(ps) * 6.28;
    const rad = r * (0.1 + 0.85 * Math.sqrt(hash(ps + 3)));
    items.push({
      x: zone.x + Math.cos(a) * rad + (hash(ps + 7) - 0.5) * 8 * phase,
      y: zone.y + Math.sin(a) * rad - phase * 30,
      h: 6, w: 5,
      alpha: fade * (1 - phase) * 0.75,
      seed: ps,
    });
  }

  // 深度排序：落地 y 小的（远）先画
  items.sort((a, b) => a.y - b.y);
  for (const it of items) {
    const cx = rnd(it.x);
    const cy = rnd(it.y);
    const h = it.h;
    const w = it.w;
    if (it.alpha <= 0.01) continue;
    // 落地影子
    g.globalAlpha = it.alpha * 0.30;
    g.fillStyle = ramp[0];
    g.fillRect(cx - (w >> 1) - 2, cy, w + 4, 3);
    // 一圈小光晕（v2.1 去光污染后的低亮度，保持）
    // 尺寸放大后光晕系数反向收一点，守住 v2.1 去光污染后的亮度，不重新过曝。
    pixelGlow(g, cx, cy - h * 0.4, w * 1.0, h * 0.6, ramp[2], it.alpha * 0.2);

    // 火苗 v3.2：破碎的错位小方块簇，不再读成「层叠小塔 / 方块簇」。
    // 四个改动：① 每层拆成 2~3 个错位小块（上下错 1px、左右抖 ±2px），边缘破碎；
    // ② 顶面亮条只给部分小块，避免每层一条水平亮线；
    // ③ 去掉逐层底部暗边（台阶横线的主要来源），整簇只在最底部画一次；
    // ④ 宽度按 t^0.72 非线性收窄 + 随高度累积倾斜 lean，顶层分叉。
    const layers = 3 + Math.round(h / 11);
    const unit = Math.max(3, Math.round(h / layers));
    const lean = (hash(it.seed + 5) - 0.5) * 12;
    for (let k = 0; k < layers; k += 1) {
      const cs = flameCellState(it.seed, k, t, seed);
      const t02 = k / Math.max(1, layers - 1);
      // 纯算术的非线性收窄（近似 t^0.72，不用 Math.pow：确定性守卫禁超越函数）
      const taper = t02 * (0.55 + 0.45 * t02);
      const lw = Math.max(3, Math.round(w * (1 - taper * 0.72)
        * (0.78 + 0.42 * hash(it.seed + k * 3))));
      const drift = (hash(it.seed + k * 7) - 0.5) * 9
        + (cs.frame - 2.5) * 1.2 + lean * t02;
      const bx = cx + Math.round(drift);
      const by = cy - k * unit;
      if (cs.temp === 0) {
        // 烟灰终态：烧尽的暗炭方块，随帧上飘
        g.globalAlpha = it.alpha * 0.35;
        g.fillStyle = ramp[0];
        g.fillRect(bx - 2, by - unit - cs.frame, 4, 3);
        continue;
      }
      const tier = Math.min(4, cs.temp);
      g.globalAlpha = it.alpha;
      const parts = k >= layers - 2 ? 3 : 2;
      const pw = Math.max(2, Math.round(lw / parts));
      for (let j = 0; j < parts; j += 1) {
        const jitter = (hash(it.seed + k * 17 + j) - 0.5) * 4;
        const px = bx - (lw >> 1) + j * pw + Math.round(jitter);
        const py = by - unit + (hash(it.seed + k * 23 + j) > 0.6 ? -1 : 1);
        g.fillStyle = ramp[tier];
        g.fillRect(px, py, pw, unit - 1);
        if (hash(it.seed + k * 11 + j) > 0.45) {
          g.fillStyle = ramp[Math.min(4, tier + 1)];
          g.fillRect(px + 1, py - 2, Math.max(2, pw - 2), 2);
        }
        if (j === parts - 1) {
          g.fillStyle = ramp[0];
          g.fillRect(px + pw - 2, py, 2, unit - 1);
        }
      }
      if (cs.temp === 4) {
        g.fillStyle = ramp[4];
        g.fillRect(bx - 1, by - unit - 3, 3, 3);
      }
    }
    // 整簇只在最底部画一次暗边（不再逐层画，消除台阶横线）
    g.globalAlpha = it.alpha;
    g.fillStyle = ramp[0];
    g.fillRect(cx - (w >> 1), cy - 1, w, 1);
    // 3 段向上递减拖尾（保留 v2.1）
    for (let k = 1; k <= 3; k += 1) {
      const sz = Math.max(2, 5 - k);
      g.globalAlpha = it.alpha * Math.max(0, 0.36 - k * 0.08);
      g.fillStyle = k < 2 ? ramp[3] : ramp[2];
      const dx = (hash(it.seed + k) - 0.5) * 8;
      g.fillRect(cx + rnd(dx) - (sz >> 1), cy - h - 4 - k * 6, sz, sz);
    }
  }
}
