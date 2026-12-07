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

import { skill as SKILL_TABLE } from '../resource/generated/skill.ts';
import { paintEnemyZone } from './enemy-fx.ts';

/**
 * 神权敕令走廊真半宽：与 `zeus.ts::inCorridor(..., def.width + 18)` 同源。
 * 表是唯一真值；绘制层不再用 `reach × 0.15` 这类形状系数猜判定范围。
 * 56 是表缺行时的现行值兜底（正常路径永远命中 `divine_edict` 行）。
 */
const EDICT_HALF_WIDTH = (SKILL_TABLE.find((r) => r.id === 'divine_edict')?.width ?? 56) + 18;

/** 敌方壳界区域也要画 1px 轮廓并自带 save/restore，故补全纯 V 层需要的成员。 */
export type FxPainter = Pick<CanvasRenderingContext2D,
  'globalAlpha' | 'fillStyle' | 'fillRect' | 'strokeStyle' | 'lineWidth'
  | 'strokeRect' | 'save' | 'restore'>;

/** dark / base / hi / ember / white，明度依次 L20→L95。 */
export type FxRamp = readonly [string, string, string, string, string];

export type FxShape =
  | 'orb' | 'ring' | 'sea' | 'pillar' | 'hammer' | 'mark'
  /** 沧溟：顶点扇形 / 宽浪墙 / 上浮泡沫池 / 竖栅囚笼（2026-11-30）。 */
  | 'fan' | 'wave' | 'foam' | 'cage'
  /** 怒海吞天：向前翻涌的长方形大浪（不是扇形、不是圆）。 */
  | 'surge'
  /** 天威五技能（2026-12-01，规格 v2）：印记 / 雷场 / 雷契 / 雷幕 / 拉拽。 */
  | 'seal' | 'field' | 'rails' | 'curtain' | 'pull'
  /** 雷幕逐目标落雷（美术优化方案 v1）：复用 zeusChain + 三层同心，不新增画笔原语。 */
  | 'bolt';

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
/** 沧溟色阶：与 `ZONE_PALETTES.poseidon` 同源，不新造色号。 */
const WATER: FxRamp = ['#172554', '#1e3a8a', '#60a5fa', '#bfdbfe', '#eff6ff'];
/**
 * 天威色阶（唯一数据源）：`voxel.ts::C.bolt` 已确认的品质紫 + 派生四档。
 * `zeus-paint.ts` 与预警环都引用这一份，不再各自复制 5 个色号。
 */
export const ZEUS_RAMP: FxRamp = ['#3b1d63', '#6d28d9', '#c084fc', '#e9d5ff', '#faf5ff'];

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
  // 沧溟五技能（2026-11-30）：只有 foamPool 与 foamCage 画范围边界，
  // 其余三个不出现圆环；换权能只换 ramp，形状各自独立。
  tideFan: {
    shape: 'fan', ramp: WATER, label: '潮拍', blocks: 27,
    hitAt: 0.30, trail: 3, telegraph: false, boundary: false,
  },
  surgeWall: {
    shape: 'wave', ramp: WATER, label: '怒涛', blocks: 20,
    hitAt: 0.35, trail: 7, telegraph: false, boundary: false,
  },
  foamPool: {
    shape: 'foam', ramp: WATER, label: '海沫缚', blocks: 40,
    hitAt: 0.55, trail: 0, telegraph: false, boundary: true,
  },
  tideDeluge: {
    shape: 'surge', ramp: WATER, label: '怒海吞天', blocks: 40,
    hitAt: 0.30, trail: 0, telegraph: false, boundary: false,
  },
  foamCage: {
    shape: 'cage', ramp: WATER, label: '海沫囚笼', blocks: 27,
    hitAt: 0.32, trail: 0, telegraph: false, boundary: true,
  },
  // 沧溟 bolt 技能的残留：冷色湿痕，替掉通用的冰霜痕（frostMark）。
  wetMark: {
    shape: 'mark', ramp: WATER, label: '湿痕', blocks: 12,
    hitAt: 1, trail: 0, telegraph: false, boundary: false,
  },
  // 天威五技能（2026-12-01 规格 v2；2026-12-04 美术优化方案 v1 调整）：
  // 挂印 / 引爆分形、雷幕逐目标落雷；数值仍由现行表驱动，色板统一 ZEUS_RAMP。
  zeusSealApply: {
    shape: 'seal', ramp: ZEUS_RAMP, label: '雷印挂印', blocks: 12,
    hitAt: 0.20, trail: 4, telegraph: false, boundary: false,
  },
  zeusSealBurst: {
    shape: 'seal', ramp: ZEUS_RAMP, label: '雷印引爆', blocks: 24,
    hitAt: 0.15, trail: 4, telegraph: false, boundary: false,
  },
  /** 旧路径兜底（BRANDED_FX 曾引用），与 zeusSealApply 同形。 */
  zeusSeal: {
    shape: 'seal', ramp: ZEUS_RAMP, label: '雷印', blocks: 12,
    hitAt: 0.20, trail: 4, telegraph: false, boundary: false,
  },
  thunderField: {
    shape: 'field', ramp: ZEUS_RAMP, label: '雷场', blocks: 40,
    hitAt: 0.25, trail: 0, telegraph: false, boundary: false,
  },
  edictContract: {
    shape: 'rails', ramp: ZEUS_RAMP, label: '雷契', blocks: 24,
    hitAt: 0.25, trail: 6, telegraph: false, boundary: false,
  },
  thunderCurtain: {
    shape: 'curtain', ramp: ZEUS_RAMP, label: '雷幕雷域', blocks: 48,
    hitAt: 0.20, trail: 0, telegraph: true, boundary: true,
  },
  thunderBolt: {
    shape: 'bolt', ramp: ZEUS_RAMP, label: '雷幕落雷', blocks: 12,
    hitAt: 0.20, trail: 5, telegraph: false, boundary: false,
  },
  heraPull: {
    shape: 'pull', ramp: ZEUS_RAMP, label: '判决拉拽', blocks: 28,
    hitAt: 0.20, trail: 6, telegraph: true, boundary: false,
  },
  zeusMark: {
    shape: 'mark', ramp: ZEUS_RAMP, label: '雷痕', blocks: 12,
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
  /** 仅离线接触表用：把 surge 的视觉半宽也按预览比例缩放；游戏内缺省 110（与表 width 同源）。 */
  half?: number;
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

/**
 * 浪头推进曲线：与 `assets/combat/surge-math.ts` **逐字一致**。
 * 这里刻意不 import —— 保住本文件零依赖，离线预览页才能单文件 tsc 编译
 * （多一个跨目录 import 会让 tsc 的 rootDir 上移、产物路径变化，预览页加载不到）。
 * 改公式必须两处同步，否则「浪头位置」与「伤害位置」会错开。
 */
const SURGE_DRIVE = 0.82;
function surgeDrive(u: number): number {
  if (u <= 0) return 0;
  if (u >= SURGE_DRIVE) return 1;
  return u / SURGE_DRIVE;
}
function surgeFront(reach: number, u: number): number {
  return reach * surgeDrive(u);
}

/* ------------------------------------------ 沧溟五技能：水的形状（2026-11-30）
 * 规格：docs/design/forgeax-沧溟线技能美术规格.md。
 * 沿用四件套，只把三层同心的「逐层上移 2px」改成「逐层向推进方向前移 2px」：
 * 火向上烧、水向前推。只有 foam / cage 画范围边界，且严格正圆 / 方框。
 * determinism-ok: 纯 V 层绘制，全部随机走 seeded hash，状态不进 GameState / hash。
 */

/**
 * 边界三层（《海沫缚美术评审报告》§4.3）：
 *  ① 内环 rr=r−2 连续等半径、6×4、不留白、不压扁 y；
 *  ② 内侧 12px **连续泡沫带**（是填充面，不是同心环线，§5.1 #3）；
 *  ③ 外侧 22 颗 4px 飞沫。
 * hash 只影响明暗与飞沫相位，不决定边界是否出现、不改边界位置（§7 #12）。
 */
function foamBoundary(
  g: FxPainter, x: number, y: number, r: number,
  ramp: FxRamp, alpha: number, seed: number,
): void {
  const steps = Math.min(168, Math.max(48, Math.round((Math.PI * 2 * r) / 6)));
  g.globalAlpha = clamp01(alpha * 0.72);
  g.fillStyle = ramp[3];
  for (let i = 0; i < steps; i += 1) {
    const a = (Math.PI * 2 * i) / steps;
    g.fillRect(Math.round(x + Math.cos(a) * (r - 2)) - 3,
      Math.round(y + Math.sin(a) * (r - 2)) - 2, 6, 4);
  }
  const band = 6;
  for (let dy = -r; dy <= r; dy += band) {
    for (let dx = -r; dx <= r; dx += band) {
      const d2 = dx * dx + dy * dy;
      const h = hash(seed + dx * 0.7 + dy * 0.3);
      // 内侧带宽 8~14px 抖动（外沿仍严格 r−2），避免读成一圈整齐的白色 UI 环
      const innerEdge = r - 14 + h * 6;
      if (d2 > (r - 2) * (r - 2) || d2 < innerEdge * innerEdge) continue;
      g.globalAlpha = clamp01(alpha * (h > 0.5 ? 0.78 : 0.58));
      g.fillStyle = h > 0.8 ? ramp[4] : ramp[3];
      g.fillRect(Math.round(x + dx) - 2, Math.round(y + dy) - 2, 5, 5);
    }
  }
  for (let c = 0; c < 22; c += 1) {
    const a = hash(seed + c * 61) * Math.PI * 2;
    const rad = r + 2 + hash(seed + c * 67) * 8;
    g.globalAlpha = clamp01(alpha * 0.6);
    g.fillStyle = ramp[2];
    g.fillRect(Math.round(x + Math.cos(a) * rad) - 2,
      Math.round(y + Math.sin(a) * rad) - 2, 4, 4);
  }
}

/** 三层同心方块的水版：中心逐层向推进方向前移 2px（火向上、水向前）。 */
function waveHead(
  g: FxPainter, x: number, y: number, size: number,
  dx: number, dy: number, ramp: FxRamp, alpha: number, tier: number,
): void {
  const sizes = [size, Math.round(size * 0.72), Math.round(size * 0.46),
    Math.max(3, Math.round(size * 0.22))];
  for (let k = 0; k < sizes.length; k += 1) {
    const s = sizes[k];
    const px = Math.round(x + dx * k * 2);
    const py = Math.round(y + dy * k * 2);
    g.globalAlpha = clamp01(alpha * 0.55);
    g.fillStyle = ramp[0];
    g.fillRect(px - (s >> 1) - 1, py - (s >> 1) - 1, s + 1, s + 1);
    g.globalAlpha = clamp01(alpha);
    g.fillStyle = ramp[Math.min(4, tier + 1 + (k > 1 ? 1 : 0))];
    g.fillRect(px - (s >> 1), py - (s >> 1) - 1, s, s);
  }
}

/**
 * 连续方块带：沿 (dx,dy) 铺成实面（5px 块紧密相接），不是散点弧线。
 * 前宽后窄、边缘 seeded 破碎，避免读成「整齐的扁矩形砖阵列」。
 */
function waterBand(
  g: FxPainter, x: number, y: number, dx: number, dy: number,
  len: number, width: number, ramp: FxRamp, alpha: number,
  tier: number, seed: number,
): void {
  const nx = -dy;
  const ny = dx;
  const cols = Math.max(2, Math.round(len / 5));
  const rows = Math.max(2, Math.round(width / 5));
  for (let i = 0; i < cols; i += 1) {
    const t = i / cols;
    for (let j = 0; j < rows; j += 1) {
      const edge = Math.abs(j - (rows - 1) / 2) / Math.max(1, rows / 2);
      if (hash(seed + i * 7 + j * 13) > 0.92 - t * 0.28 - edge * 0.22) continue;
      const off = (j - (rows - 1) / 2) * 5;
      const px = x + dx * i * 5 + nx * off;
      const py = y + dy * i * 5 + ny * off;
      g.globalAlpha = clamp01(alpha * (0.95 - t * 0.25));
      g.fillStyle = ramp[Math.min(4, tier + (j === 0 ? 1 : 0))];
      g.fillRect(Math.round(px) - 2, Math.round(py) - 2, 5, 5);
    }
  }
}

/** 潮拍 / 怒海吞天：顶点扇形 + 推进浪头；大招额外有三叉浪冠与扇形外缘收缩预警。 */
function drawFan(
  g: FxPainter, fx: FxView, spec: FxSpec, u: number, fade: number, spread: number,
): void {
  const big = spec.telegraph;
  const r = fx.reach * (big
    ? 0.35 + 0.65 * easeOut(Math.min(1, u / 0.7))
    : 0.3 + 0.7 * spread);
  const half = big ? 0.55 : 0.45;
  const steps = Math.min(30, Math.max(7, Math.round((r * half * 2) / 14)));
  const seed = fx.x + fx.y;
  // 预警期：扇形外缘 3 道逐圈收缩，不是圆环
  if (big && u < spec.hitAt) {
    const k = u / spec.hitAt;
    for (let ring = 0; ring < 3; ring += 1) {
      const rr = r * (0.95 - ring * 0.18) * (1 - k * 0.35);
      for (let i = 0; i < steps; i += 1) {
        const a = fx.angle - half + (half * 2 * i) / Math.max(1, steps - 1);
        block(g, fx.x + Math.cos(a) * rr, fx.y + Math.sin(a) * rr,
          BLOCK_MAIN, spec.ramp, ring === 0 ? 3 : 2, fade * (0.55 + 0.25 * k));
      }
    }
    // 预警期也给 5 个浪头，避免只读成三道细弧线
    for (let h = 0; h < 5; h += 1) {
      const a = fx.angle - half * 0.7 + (half * 1.4 * h) / 4;
      waveHead(g, fx.x + Math.cos(a) * r * 0.55, fx.y + Math.sin(a) * r * 0.55,
        14, Math.cos(a), Math.sin(a), spec.ramp, fade * (0.4 + 0.4 * k), 2);
    }
    return;
  }
  // 华丽化 L0：扇形湿痕（8px 格连续暗面），用点积判扇形，不引入 atan2。
  const cosF = Math.cos(fx.angle);
  const sinF = Math.sin(fx.angle);
  const cosHalf = Math.cos(half);
  for (let dy = -r; dy <= r; dy += 8) {
    for (let dx = -r; dx <= r; dx += 8) {
      const d2 = dx * dx + dy * dy;
      if (d2 > r * r || d2 < 144) continue;
      if ((dx * cosF + dy * sinF) / Math.sqrt(d2) < cosHalf) continue;
      // 连续中调底要够亮：α0.25 的 ramp[0] 在地板上看不见，扇面会读回散点阵
      g.globalAlpha = clamp01(fade * 0.5);
      g.fillStyle = spec.ramp[1];
      g.fillRect(Math.round(fx.x + dx) - 4, Math.round(fx.y + dy) - 4, 8, 8);
    }
  }
  // 兑现：多条连续水带从顶点铺满扇面 —— 一片扇形水浪，不是两道点阵弧线。
  const bands = big ? 16 : 12;
  for (let k = 0; k < bands; k += 1) {
    const a = fx.angle - half + (half * 2 * k) / Math.max(1, bands - 1);
    const dx = Math.cos(a);
    const dy = Math.sin(a);
    waterBand(g, fx.x + dx * 12, fx.y + dy * 12, dx, dy,
      r - 12, big ? 14 : 10, spec.ramp, fade * 0.9,
      tierOf(spec, u, 2), seed + k * 23);
  }
  // 浪尖：外沿连续亮块 + 6 个三层同心水头给体积
  for (let i = 0; i < steps * 2; i += 1) {
    const a = fx.angle - half + (half * 2 * i) / Math.max(1, steps * 2 - 1);
    g.globalAlpha = clamp01(fade * 0.9);
    g.fillStyle = spec.ramp[3];
    g.fillRect(Math.round(fx.x + Math.cos(a) * r) - 3,
      Math.round(fx.y + Math.sin(a) * r) - 3, 6, 6);
  }
  for (let k = 0; k < 6; k += 1) {
    const a = fx.angle - half * 0.8 + (half * 1.6 * k) / 5;
    waveHead(g, fx.x + Math.cos(a) * r * 0.82, fx.y + Math.sin(a) * r * 0.82,
      big ? 22 : 18, Math.cos(a), Math.sin(a), spec.ramp, fade * 0.95, 3);
  }
  // 大招专属剪影：顶部三分叉外张（与高火柱的向上收窄相反）
  if (big) {
    for (let k = -1; k <= 1; k += 1) {
      const a = fx.angle + k * 0.3;
      const d = r * 0.82;
      for (let row = 0; row < (k === 0 ? 4 : 2); row += 1) {
        block(g, fx.x + Math.cos(a) * d + k * 6, fx.y + Math.sin(a) * d - row * 6,
          BLOCK_MAIN, spec.ramp, row === 0 ? 3 : 2, fade * 0.8);
      }
    }
  }
  // 华丽化 L2：三叉浪冠（小技能也给，剪影与圆形技能区分）
  for (let k = -1; k <= 1; k += 1) {
    const a = fx.angle + k * 0.22;
    const d = r * 0.86;
    for (let row = 0; row < (k === 0 ? 3 : 2); row += 1) {
      block(g, fx.x + Math.cos(a) * d + k * 4,
        fx.y + Math.sin(a) * d - row * 5,
        BLOCK_MAIN, spec.ramp, row === 0 ? 3 : 2, fade * 0.75);
    }
  }
  // 华丽化 L3：前沿白沫（亮尖只占弧长的一小段，≤8% 面积）
  g.globalAlpha = clamp01(fade * 0.9);
  g.fillStyle = spec.ramp[4];
  for (let i = 0; i < steps * 2; i += 3) {
    const a = fx.angle - half + (half * 2 * i) / Math.max(1, steps * 2 - 1);
    g.fillRect(Math.round(fx.x + Math.cos(a) * r) - 2,
      Math.round(fx.y + Math.sin(a) * r) - 5, 4, 4);
  }
  // 华丽化 L4：落地影子（扇贝外沿 2px 抖动带）
  g.globalAlpha = clamp01(fade * 0.3);
  g.fillStyle = spec.ramp[0];
  for (let i = 0; i < steps * 2; i += 2) {
    const a = fx.angle - half + (half * 2 * i) / Math.max(1, steps * 2 - 1);
    g.fillRect(Math.round(fx.x + Math.cos(a) * r) + 2,
      Math.round(fx.y + Math.sin(a) * r) + 3, 3, 2);
  }
  // 华丽化 L5：飞沫 8 颗（4px、seeded 抖动），不做圆点阵列
  for (let k = 0; k < 8; k += 1) {
    const a = fx.angle - half + hash(seed + k * 13) * half * 2;
    const d = r * (0.5 + hash(seed + k * 17) * 0.55);
    block(g, fx.x + Math.cos(a) * d, fx.y + Math.sin(a) * d,
      BLOCK_GROUND, spec.ramp, 3, fade * 0.5);
  }
}

/** 怒涛：横向宽浪墙走廊 + 3 段递减拖尾 + 飞沫，不画圆环。 */
function drawWave(
  g: FxPainter, fx: FxView, spec: FxSpec, u: number, fade: number,
): void {
  const cosA = Math.cos(fx.angle);
  const sinA = Math.sin(fx.angle);
  const nx = -sinA;
  const ny = cosA;
  const seed = fx.x + fx.y;
  const d = 20 + fx.reach * easeOut(Math.min(1, u / 0.6));
  const cx = fx.x + cosA * d;
  const cy = fx.y + sinA * d;
  pixelGlow(g, cx, cy, 34, 18, spec.ramp[2], fade * 0.20);
  // 华丽化 L0：走廊湿痕（8px 格连续暗面），垫在水带之下
  for (let along = 0; along <= d; along += 8) {
    for (let side = -40; side <= 40; side += 8) {
      g.globalAlpha = clamp01(fade * 0.22);
      g.fillStyle = spec.ramp[0];
      g.fillRect(Math.round(fx.x + cosA * along + nx * side) - 4,
        Math.round(fx.y + sinA * along + ny * side) - 4, 8, 8);
    }
  }
  // 走廊：一条 42px 宽的连续水带沿推进方向铺开（不是三个孤立竖条）
  waterBand(g, fx.x + cosA * 8, fx.y + sinA * 8, cosA, sinA,
    d, 80, spec.ramp, fade * 0.92, tierOf(spec, u, 2), seed);
  // 前端浪头：三层同心大块 + 两条侧卷边，给推进方向一个头
  waveHead(g, cx, cy, 24, cosA, sinA, spec.ramp, fade, 3);
  for (const side of [-1, 1]) {
    waterBand(g, cx + nx * side * 20, cy + ny * side * 20,
      cosA, sinA, 34, 8, spec.ramp, fade * 0.8, 3, seed + side * 31);
  }
  // 横向递减拖尾（12→5px），段数由 spec.trail 给
  const seg = Math.max(3, spec.trail);
  for (let k = 1; k <= seg; k += 1) {
    const back = 8 + k * 12;
    const size = Math.max(3, 13 - k);
    const side = (hash(seed + k * 11) - 0.5) * 10;
    block(g, cx - cosA * back + nx * side, cy - sinA * back + ny * side,
      size, spec.ramp, k < seg / 2 ? 3 : 1, fade * (0.7 - k * 0.06));
  }
  // 华丽化 L4：落地影子（走廊两侧底边 2px 抖动带）
  g.globalAlpha = clamp01(fade * 0.3);
  g.fillStyle = spec.ramp[0];
  for (let along = 0; along <= d; along += 10) {
    for (const sd of [-1, 1]) {
      g.fillRect(Math.round(fx.x + cosA * along + nx * sd * 40),
        Math.round(fx.y + sinA * along + ny * sd * 40) + 3, 3, 2);
    }
  }
  // 华丽化 L5：飞沫 10 颗 + 命中帧白芯（最多 2 块）
  for (let k = 0; k < 10; k += 1) {
    const side = (hash(seed + k * 23) - 0.5) * 54;
    const back = hash(seed + k * 29) * 34;
    block(g, cx - cosA * back + nx * side, cy - sinA * back + ny * side,
      BLOCK_GROUND, spec.ramp, k % 2 === 0 ? 3 : 2, fade * 0.45);
  }
  if (Math.abs(u - spec.hitAt) < 0.08) {
    g.globalAlpha = clamp01(fade);
    g.fillStyle = spec.ramp[4];
    g.fillRect(Math.round(cx) - 3, Math.round(cy) - 3, 6, 6);
    g.fillRect(Math.round(cx + cosA * 10) - 2, Math.round(cy + sinA * 10) - 2, 4, 4);
  }
}

/**
 * 潮汐池共用画法 v2（2026-12-01，按《forgeax-沧溟线海沫缚-美术评审报告》重做）。
 * 前一版是「α0.18 极淡湿痕 + 12 条断续潮线 + 8 根水汽柱」，10% 缩略图只剩暗圆与亮点。
 * 现在四层连续结构：
 *  - L0/L1 连续实心面（8px 格按半径分区，是面不是同心环带）
 *  - L2 5 道弧段推进浪线（60~110°，非整圈，每代换缺口）
 *  - L3 30 簇上浮气泡（每层 2 个错位小块、顶层分叉、按落地 y 排序）+ 22 飞沫（在边界层）
 *  - 边界三层由 foamBoundary 画
 * base=true 由 5s 地皮画连续面与边界；base=false 由 0.85s 兑现 fx 只画动态层，避免重复铺面。
 * 判定仍是 sqrt(dx²+dy²) <= r 严格正圆。
 */
function drawTidalPool(
  g: FxPainter, cx: number, cy: number, r: number,
  ramp: FxRamp, alpha: number, t: number, seed: number, base: boolean,
): void {
  // ① L0/L1：连续实心面，单遍按半径分区（暗底 → 中调水面 → 中心深水）
  if (base) {
    const outer = (r - 2) * (r - 2);
    const midR = r * 0.72;
    const mid2 = midR * midR;
    const innerR = r * 0.38;
    const inner2 = innerR * innerR;
    const cell = 8;
    for (let dy = -r; dy <= r; dy += cell) {
      for (let dx = -r; dx <= r; dx += cell) {
        const d2 = dx * dx + dy * dy;
        if (d2 > outer) continue;
        // 分区阈值做 seeded 抖动：中心/中层边界不是圆规画的同心圆（§5.1 #3），
        // 但外边界仍严格 outer，hash 只影响明度档位、不影响块是否出现（§7 #12）。
        const h = hash(seed + dx * 0.11 + dy * 0.07);
        const jitter = (h - 0.5) * 0.16;
        let color = ramp[0];
        let a = 0.30;
        if (d2 <= mid2 * (1 + jitter)) { color = ramp[1]; a = 0.55; }
        if (d2 <= inner2 * (1 + jitter)) { color = ramp[2]; a = 0.62; }
        g.globalAlpha = clamp01(alpha * a);
        g.fillStyle = color;
        g.fillRect(Math.round(cx + dx) - 4, Math.round(cy + dy) - 4, cell, cell);
      }
    }
    foamBoundary(g, cx, cy, r, ramp, alpha, seed);
  }
  // ② L2：5 道弧段浪线，由内向外推进（不是三圈同心环带，§5.1 #3）
  const WAVE_CYCLE = 1.2;
  for (let band = 0; band < 5; band += 1) {
    const off = hash(seed + band * 17) * WAVE_CYCLE;
    const gen = Math.floor((t + off) / WAVE_CYCLE);
    const phase = ((t + off) % WAVE_CYCLE) / WAVE_CYCLE;
    const rad = r * (0.16 + 0.72 * phase);
    if (rad > r - 16) continue;
    const start = hash(seed + gen * 31 + band * 13) * Math.PI * 2;
    const span = (60 + hash(seed + gen * 41 + band * 7) * 50) * Math.PI / 180;
    const n = Math.max(8, Math.round((rad * span) / 5));
    // 每道弧段的圆心沿各自起始方向偏心 10~26px：读成水波，不是同心靶环。
    const ox = Math.cos(start) * (10 + band * 4);
    const oy = Math.sin(start) * (10 + band * 4);
    g.globalAlpha = clamp01(alpha * (0.45 + 0.35 * (1 - phase)));
    g.fillStyle = ramp[3];
    for (let i = 0; i < n; i += 1) {
      const a = start + (span * i) / Math.max(1, n);
      g.fillRect(Math.round(cx + ox + Math.cos(a) * rad) - 2,
        Math.round(cy + oy + Math.sin(a) * rad) - 2, 5, 5);
    }
  }
  // ③ L3：30 簇上浮气泡，按落地 y 深度排序
  const BUBBLE_CYCLE = 1.35;
  const bubbles: Array<{
    px: number; py: number; rise: number; phase: number;
    w: number; tier: number; c: number;
  }> = [];
  for (let c = 0; c < 30; c += 1) {
    const off = hash(seed + c * 17) * BUBBLE_CYCLE;
    const gen = Math.floor((t + off) / BUBBLE_CYCLE);
    const phase = ((t + off) % BUBBLE_CYCLE) / BUBBLE_CYCLE;
    const ang = hash(seed + c * 31 + gen * 11) * Math.PI * 2;
    const rad = Math.sqrt(hash(seed + c * 41 + gen * 13)) * (r - 24);
    bubbles.push({
      px: cx + Math.cos(ang) * rad,
      py: cy + Math.sin(ang) * rad,
      rise: phase * 14,
      phase,
      w: phase < 0.18 ? 4 : phase < 0.62 ? 7 : 5,
      tier: phase < 0.18 ? 2 : phase < 0.62 ? 3 : 4,
      c,
    });
  }
  bubbles.sort((a, b) => a.py - b.py);
  for (const b of bubbles) {
    for (let row = 0; row < 3; row += 1) {
      const w = Math.max(3, b.w - row);
      for (let k = 0; k < 2; k += 1) {
        const jx = (hash(seed + b.c * 53 + row * 7 + k * 3) - 0.5) * 4;
        const jy = row * 5 + (k === 1 ? 1 : 0);
        g.globalAlpha = clamp01(alpha * (0.85 - row * 0.18) * (1 - b.phase * 0.25));
        g.fillStyle = ramp[Math.min(4, b.tier + (row === 2 ? 1 : 0))];
        g.fillRect(Math.round(b.px + jx) - (w >> 1),
          Math.round(b.py) - jy - b.rise, w, 4);
      }
    }
    // 白点仅顶层 3 格，控制亮尖总量 ≤8%
    if (b.c % 10 === 0) {
      g.globalAlpha = clamp01(alpha);
      g.fillStyle = ramp[4];
      g.fillRect(Math.round(b.px) - 1, Math.round(b.py) - 10 - b.rise, 3, 3);
    }
  }
  // ④ 华丽化 L4：中心水芯脉动（1.2s 呼吸，稀疏 6px 点，不形成同心圆）
  const beat = Math.floor(t / 0.6);
  const lit = beat % 2 === 0 ? ramp[4] : ramp[3];
  const coreR = r * 0.2;
  for (let dy = -coreR; dy <= coreR; dy += 6) {
    for (let dx = -coreR; dx <= coreR; dx += 6) {
      if (dx * dx + dy * dy > coreR * coreR) continue;
      if (hash(seed + dx * 0.3 + dy * 0.2 + beat) > 0.55) continue;
      g.globalAlpha = clamp01(alpha * 0.6);
      g.fillStyle = lit;
      g.fillRect(Math.round(cx + dx) - 3, Math.round(cy + dy) - 3, 6, 6);
    }
  }
  // ⑤ 华丽化 L5：收招涟漪回响（仅地皮 fade 进入收招段，2 道弧段非整圈）
  if (base && alpha < 0.999) {
    for (let band = 0; band < 2; band += 1) {
      const rad = r * (0.3 + 0.3 * band);
      const start = hash(seed + band * 97) * Math.PI * 2;
      const span = (70 + hash(seed + band * 101) * 40) * Math.PI / 180;
      const n = Math.max(10, Math.round((rad * span) / 5));
      g.globalAlpha = clamp01(alpha * 0.6);
      g.fillStyle = ramp[3];
      for (let i = 0; i < n; i += 1) {
        const a = start + (span * i) / Math.max(1, n);
        g.fillRect(Math.round(cx + Math.cos(a) * rad) - 2,
          Math.round(cy + Math.sin(a) * rad) - 2, 5, 5);
      }
    }
  }
  // ⑥ 华丽化 L6：碗沿溅起（6 处 4px 白块，seeded 位置 + 上跳）
  for (let k = 0; k < 6; k += 1) {
    const a = hash(seed + k * 83) * Math.PI * 2;
    const rad = r - 10;
    const jump = (t * 8 + k) % 6;
    g.globalAlpha = clamp01(alpha * 0.8);
    g.fillStyle = ramp[4];
    g.fillRect(Math.round(cx + Math.cos(a) * rad) - 2,
      Math.round(cy + Math.sin(a) * rad) - 6 - jump, 4, 4);
  }
}

/** 海沫缚兑现 fx：只画动态层（L2/L3），连续面与边界由 5s 地皮提供，避免重复铺面。 */
function drawFoam(
  g: FxPainter, fx: FxView, spec: FxSpec, u: number, fade: number,
): void {
  const r = fx.reach;
  const seed = fx.x + fx.y + r;
  drawTidalPool(g, fx.x, fx.y, r, spec.ramp, fade, u * 1.8, seed, false);
}

/** 海沫囚笼：落点方框 + 竖栅从上方落下 + 顶盖 / 锁扣 + 命中白芯。 */
function drawCage(
  g: FxPainter, fx: FxView, spec: FxSpec, u: number, fade: number,
): void {
  // 机制是 5s 边界钳制（skills.ts::CAGE_BARRIER_SECONDS），fx 寿命 = 5 + 0.25s 收尾。
  // 外层 drawSkillFx 的 fade = life/(max*0.55) 会让长特效从过半就淡掉；这里改用只管
  // 最后 0.25s 的 visible，保证「亮着」的方框 / 竖栅覆盖整个机制时长。
  // 落地动作仍按原来的 1.8s 节奏播完，之后进入稳态保持，不把动作拖慢 2.8 倍。
  const CAGE_ACTION_SECONDS = 1.8;
  const CAGE_FADE_SECONDS = 0.25;
  const elapsed = Math.max(0, fx.max - fx.life);
  const phaseU = Math.min(1, elapsed / CAGE_ACTION_SECONDS);
  const visible = Math.min(1, fx.life / CAGE_FADE_SECONDS);
  const w = Math.max(24, fx.reach);
  // 落点方框：严格正方形边界，不压扁 y、不加随机凹凸
  if (spec.boundary) {
    // 华丽化：双层边界（外框连续 + 内框 12px 处断续），是方框两层不是同心圆靶
    for (let i = -w; i <= w; i += 6) {
      g.globalAlpha = clamp01(visible * 0.72);
      g.fillStyle = spec.ramp[2];
      g.fillRect(Math.round(fx.x + i) - 2, Math.round(fx.y - w) - 2, 4, 3);
      g.fillRect(Math.round(fx.x + i) - 2, Math.round(fx.y + w) - 2, 4, 3);
      g.fillRect(Math.round(fx.x - w) - 2, Math.round(fx.y + i) - 2, 3, 4);
      g.fillRect(Math.round(fx.x + w) - 2, Math.round(fx.y + i) - 2, 3, 4);
      if (Math.abs(i) <= w - 12) {
        g.globalAlpha = clamp01(visible * 0.4);
        g.fillStyle = spec.ramp[1];
        g.fillRect(Math.round(fx.x + i) - 2, Math.round(fx.y - w + 12) - 2, 4, 3);
        g.fillRect(Math.round(fx.x + i) - 2, Math.round(fx.y + w - 12) - 2, 4, 3);
        g.fillRect(Math.round(fx.x - w + 12) - 2, Math.round(fx.y + i) - 2, 3, 4);
        g.fillRect(Math.round(fx.x + w - 12) - 2, Math.round(fx.y + i) - 2, 3, 4);
      }
    }
  }
  // 竖栅 5 根 × 3 层，兑现时从上方落下
  const drop = (1 - easeOut(Math.min(1, phaseU / 0.35))) * 70;
  // 华丽化：5 根竖栅按 ~0.5 帧间隔依次落下（错峰 0.02 进度），落地后正好填满判定框
  for (let c = 0; c < 5; c += 1) {
    const dropC = (1 - easeOut(Math.min(1, Math.max(0, phaseU - c * 0.02) / 0.35))) * 70;
    const x = fx.x - w * 0.8 + (c * w * 1.6) / 4;
    for (let col = 0; col < 2; col += 1) {
      const bx = Math.round(x + (col ? 4 : 0));
      const by = Math.round(fx.y - w - dropC);
      const bh = Math.round(w * 2);
      g.globalAlpha = clamp01(visible * 0.95);
      g.fillStyle = spec.ramp[col ? 3 : 2];
      g.fillRect(bx, by, 5, bh);
      // 顶面亮条只给一次，逐层亮线会读成台阶
      g.fillStyle = spec.ramp[4];
      g.fillRect(bx, by, 5, 2);
      g.globalAlpha = clamp01(visible * 0.55);
      g.fillStyle = spec.ramp[0];
      g.fillRect(bx + 4, by, 1, bh);
    }
  }
  // 顶盖：暗底 + 顶面亮条，读成「盖下来」而不是一根横线
  g.globalAlpha = clamp01(visible);
  g.fillStyle = spec.ramp[1];
  g.fillRect(Math.round(fx.x - w * 0.9), Math.round(fx.y - 28 - drop),
    Math.round(w * 1.8), 6);
  g.fillStyle = spec.ramp[3];
  g.fillRect(Math.round(fx.x - w * 0.9), Math.round(fx.y - 28 - drop),
    Math.round(w * 1.8), 2);
  g.fillStyle = spec.ramp[2];
  g.fillRect(Math.round(fx.x - w * 0.55), Math.round(fx.y - 8 - drop),
    Math.round(w * 1.1), 3);
  // 落地冲击：4 向实块（不是细线圈）
  if (phaseU >= spec.hitAt) {
    for (let k = 0; k < 4; k += 1) {
      const a = (Math.PI * k) / 2 + 0.4;
      block(g, fx.x + Math.cos(a) * w * 0.55, fx.y + Math.sin(a) * w * 0.55,
        BLOCK_ACCENT, spec.ramp, 3, visible * 0.85);
    }
  }
  // 命中帧白芯（最多 1~2 块）
  if (Math.abs(phaseU - spec.hitAt) < 0.07) {
    g.globalAlpha = clamp01(visible);
    g.fillStyle = spec.ramp[4];
    g.fillRect(Math.round(fx.x) - 5, Math.round(fx.y) - 5, 10, 10);
  }
  // 华丽化：顶盖两端高光（≤2 块）
  g.globalAlpha = clamp01(visible);
  g.fillStyle = spec.ramp[4];
  g.fillRect(Math.round(fx.x - w * 0.9), Math.round(fx.y - 28 - drop), 6, 2);
  g.fillRect(Math.round(fx.x + w * 0.9 - 6), Math.round(fx.y - 28 - drop), 6, 2);
  // 华丽化：四角水花（落地帧向外 4~8px）
  if (phaseU >= spec.hitAt && elapsed < CAGE_ACTION_SECONDS) {
    for (const sx of [-1, 1]) {
      for (const sy of [-1, 1]) {
        for (let k = 0; k < 3; k += 1) {
          const off = 8 + k * 5;
          g.globalAlpha = clamp01(visible * (0.75 - k * 0.15));
          g.fillStyle = spec.ramp[3];
          g.fillRect(Math.round(fx.x + sx * (w + off)) - 2,
            Math.round(fx.y + sy * (w + off)) - 2, 4, 4);
        }
      }
    }
    // 华丽化：root 格状扣合（4×4 格点，每 0.05 进度亮一行）
    const rowsLit = Math.min(4, Math.floor((phaseU - spec.hitAt) / 0.05));
    for (let row = 0; row < rowsLit; row += 1) {
      for (let col = 0; col < 4; col += 1) {
        const px = fx.x - w * 0.6 + (col * w * 1.2) / 3;
        const py = fx.y - w * 0.6 + (row * w * 1.2) / 3;
        g.globalAlpha = clamp01(visible * 0.5);
        g.fillStyle = spec.ramp[2];
        g.fillRect(Math.round(px) - 2, Math.round(py) - 2, 4, 4);
      }
    }
  }
  // 华丽化：落地影子（方框底边 2px 抖动带）
  g.globalAlpha = clamp01(visible * 0.3);
  g.fillStyle = spec.ramp[0];
  for (let i = -w; i <= w; i += 6) {
    g.fillRect(Math.round(fx.x + i), Math.round(fx.y + w) + 3, 3, 2);
  }
}

/**
 * 怒海吞天：一股**长方形**大浪沿走廊向前翻涌。
 * 关键是「推进」——三道浪脊先后前移、浪头带白沫、身后留湿痕，
 * 不是一帧铺满的扇形，也不是充能期的弧形点阵。
 * 半宽与 `skill.xlsx::width=110` 同源近似（FxView 不带 width，按 reach 比例取）。
 */
function drawSurge(
  g: FxPainter, fx: FxView, spec: FxSpec, u: number, _fade: number,
): void {
  const cosA = Math.cos(fx.angle);
  const sinA = Math.sin(fx.angle);
  const nx = -sinA;
  const ny = cosA;
  const reach = fx.reach;
  // 与 `skill.xlsx::width=110` 同源：视觉半宽 == 判定半宽，不靠 reach 比例猜。
  const half = fx.half ?? 110;
  const seed = fx.x + fx.y;
  // 前 82% 的时间线性推进到最远端；之后才进入收招淡出。
  // 外部传入的两段式 fade 在 u=0.45 就开始衰减，会盖住还没推到终点的浪
  // （2026-11-30 真机反馈）→ 这里改用 localFade，等浪到终点再淡出。
  const drive = surgeDrive(u);
  // 与 updateWaves() 的伤害 front 同一个数值：u=0 时 front=0，谁都不受伤。
  const front = surgeFront(reach, u);
  const localFade = drive < 1 ? 1
    : Math.max(0.3, 1 - (u - SURGE_DRIVE) / (1 - SURGE_DRIVE));
  const step = 5;
  const cols = Math.max(1, Math.round(front / step));
  const rows = Math.max(2, Math.round((half * 2) / step));
  const offAt = (j: number): number => (j - (rows - 1) / 2) * step;
  // ① 长方形水体：**连续** 5px 方块面，只有最外缘轻微破碎。
  //    水体与浪唇用同一套方块，不再出现「破碎蓝块 + 整齐白条」两种材质分离。
  for (let i = 0; i < cols; i += 1) {
    const d = i * step;
    const t = i / Math.max(1, cols);
    for (let j = 0; j < rows; j += 1) {
      const edge = Math.abs(j - (rows - 1) / 2) / Math.max(1, rows / 2);
      if (edge > 0.82 && hash(seed + i * 7 + j * 13) > 0.72) continue;
      g.globalAlpha = clamp01(localFade * (0.52 + 0.24 * (1 - t)));
      g.fillStyle = spec.ramp[edge > 0.7 ? 2 : 1];
      g.fillRect(Math.round(fx.x + cosA * d + nx * offAt(j)) - 2,
        Math.round(fx.y + sinA * d + ny * offAt(j)) - 2, step, step);
    }
  }
  // ② 三道浪唇：从水体前端「长出来」的加亮加厚层（同语言、同坐标），依次递减
  for (let band = 0; band < 3; band += 1) {
    // 华丽化：三道浪脊改不等距（0 / 46 / 104px），亮度 1.0 / 0.78 / 0.56，打破平行条感
    const at = front - (band === 0 ? 0 : band === 1 ? 46 : 104);
    if (at < 12) continue;
    const a = localFade * (1 - band * 0.22);
    const lipRows = band === 0 ? 4 : 2;
    for (let row = 0; row < lipRows; row += 1) {
      const depth = at - row * 5;
      const tier = row === 0 ? 3 : row === 1 ? 2 : 1;
      g.globalAlpha = clamp01(a * (0.95 - row * 0.12));
      g.fillStyle = spec.ramp[tier];
      for (let j = 0; j < rows; j += 1) {
        g.fillRect(Math.round(fx.x + cosA * depth + nx * offAt(j)) - 2,
          Math.round(fx.y + sinA * depth + ny * offAt(j)) - 2 - row * 3, step, step);
      }
    }
    // 白沫：稀疏贴在最前浪唇顶沿，不排成独立的一条白线
    if (band === 0) {
      // 华丽化：浪头白沫冠（横向连续 + 中间前凸弧形卷边），不再是一排稀疏白点
      g.globalAlpha = clamp01(a);
      g.fillStyle = spec.ramp[4];
      for (let j = 0; j < rows; j += 2) {
        const tt = (j / Math.max(1, rows - 1)) * 2 - 1;
        const curl = (1 - tt * tt) * 10;
        g.fillRect(Math.round(fx.x + cosA * (at + curl) + nx * offAt(j)) - 2,
          Math.round(fx.y + sinA * (at + curl) + ny * offAt(j)) - 7, 5, 4);
      }
    }
  }
  // ③ 浪过之后的长方形湿痕（淡，不是圆、不是焦痕密铺）
  g.globalAlpha = clamp01(localFade * 0.22);
  g.fillStyle = spec.ramp[1];
  for (let d = 0; d < front * 0.6; d += 12) {
    for (let s = -half; s <= half; s += 16) {
      if (hash(seed + d * 0.37 + s * 0.11) > 0.5) continue;
      g.fillRect(Math.round(fx.x + cosA * d + nx * s) - 3,
        Math.round(fx.y + sinA * d + ny * s) - 2, 6, 4);
    }
  }
  // 华丽化：侧向卷边（两侧各 1 列 6px，随 front 前移，向后递减 3 段）
  for (const sd of [-1, 1]) {
    for (let back = 0; back < 3; back += 1) {
      const at = front - back * 8;
      if (at < 0) continue;
      g.globalAlpha = clamp01(localFade * (0.7 - back * 0.15));
      g.fillStyle = spec.ramp[3];
      g.fillRect(Math.round(fx.x + cosA * at + nx * sd * half) - 3,
        Math.round(fx.y + sinA * at + ny * sd * half) - 3, 6, 6);
    }
  }
  // 华丽化：湿痕双层（中调层之上再垫一层错峰暗格，不叠成实心）
  g.globalAlpha = clamp01(localFade * 0.18);
  g.fillStyle = spec.ramp[0];
  for (let d = 6; d < front * 0.6; d += 12) {
    for (let s = -half; s <= half; s += 16) {
      if (hash(seed + d * 0.53 + s * 0.19) > 0.55) continue;
      g.fillRect(Math.round(fx.x + cosA * d + nx * s) - 3,
        Math.round(fx.y + sinA * d + ny * s) - 2, 6, 4);
    }
  }
  // ④ 飞沫（少量、向后递减，不做圆点阵列）
  for (let k = 0; k < 6; k += 1) {
    const back = 18 + k * 14;
    const side = (hash(seed + k * 29) - 0.5) * half * 1.6;
    block(g, fx.x - cosA * back + nx * side,
      fx.y - sinA * back + ny * side,
      Math.max(3, 6 - k), spec.ramp, k < 2 ? 4 : 3, localFade * (0.5 - k * 0.05));
  }
}

/* ------------------------------------------ 读条预警（按技能身份分，2026-11-30）
 * 背景：drawCastTelegraphs 原先把所有 strike / zone 都画成同一个火色落点圈，
 * 沧溟两个终极因此读成「天火铸炉」。这里按 cast.id 换身份图案，
 * 但**严格保留正圆边界** —— 机制没改，判定仍是 sqrt(dx²+dy²) > width，
 * 画成扇形 / 方框会让玩家躲错位置（《技能特效规范》§7 #6/#7）。
 * determinism-ok: 纯 V 层，seeded hash，不写 GameState、不进 hash。
 */
export interface CastTelegraphView {
  id: string;
  x: number;
  y: number;
  radius: number;
  /** 读条进度 0..1。 */
  k: number;
}

export function paintCastTelegraph(g: FxPainter, v: CastTelegraphView): void {
  const water = v.id === 'ult_poseidon' || v.id === 'ult_aphrodite';
  const frost = v.id === 'ult_dionysus' || v.id === 'frost_field' || v.id === 'ult_demeter';
  const athena = v.id === 'tactical_wall' || v.id === 'ult_athena';
  const apollo = v.id === 'ult_apollo' || v.id === 'ult_artemis';
  const edgeColor = apollo ? '#4ade80' : athena ? '#a7f3d0' : frost ? '#8be9fd' : water ? '#60a5fa' : '#ffd166';
  const innerColor = apollo ? '#eafff0' : athena ? '#ecfdf5' : frost ? '#eaf8ff' : water ? '#bfdbfe' : '#fb923c';
  const edge = Math.max(28, Math.round((Math.PI * 2 * v.radius) / 8));
  // ① 严格正圆边界：位置固定、无 hash 凹凸、不压扁 y
  g.globalAlpha = 0.72;
  g.fillStyle = edgeColor;
  for (let i = 0; i < edge; i += 1) {
    const a = (Math.PI * 2 * i) / edge;
    g.fillRect(Math.round(v.x + Math.cos(a) * v.radius) - 5,
      Math.round(v.y + Math.sin(a) * v.radius) - 3, 10, 6);
  }
  // ② 收缩倒计时环（形状相同、只换色阶，读条节奏不变）
  const rr = v.radius * (0.92 - 0.78 * v.k);
  const steps = Math.max(20, Math.round((Math.PI * 2 * rr) / 10));
  g.fillStyle = innerColor;
  for (let i = 0; i < steps; i += 1) {
    const a = (Math.PI * 2 * i) / steps;
    g.globalAlpha = 0.25 + 0.35 * v.k;
    g.fillRect(Math.round(v.x + Math.cos(a) * rr) - 2,
      Math.round(v.y + Math.sin(a) * rr) - 2, 4, 4);
  }
  if (v.id === 'ult_dionysus') {
    // 霜锋秘仪：圈内预告一把竖剑 + 中心十字，读条结束就是它劈下来。
    g.globalAlpha = 0.55 + 0.35 * v.k;
    g.fillStyle = '#8be9fd';
    g.fillRect(Math.round(v.x) - 5, Math.round(v.y) - v.radius * 0.72, 10, Math.round(v.radius * 1.1));
    g.fillStyle = '#eaf8ff';
    g.fillRect(Math.round(v.x) - 5, Math.round(v.y) - v.radius * 0.72, 10, 6);
    g.fillStyle = '#164e63';
    g.fillRect(Math.round(v.x) - 11, Math.round(v.y) + v.radius * 0.32, 22, 5);
    g.globalAlpha = 0.7;
    g.fillStyle = '#eaf8ff';
    g.fillRect(Math.round(v.x) - 1, Math.round(v.y) - 12, 3, 24);
    g.fillRect(Math.round(v.x) - 12, Math.round(v.y) - 1, 24, 3);
  } else if (v.id === 'ult_aphrodite') {
    // ③ 囚笼预告：圆内 5 根竖栅，剪影固定（不随倒计时环收缩变短）
    const halfW = v.radius * 0.6;
    const top = v.y - v.radius * 0.72;
    const h = v.radius * 1.44;
    for (let c = 0; c < 5; c += 1) {
      const x = v.x - halfW + (c * halfW * 2) / 4;
      g.fillStyle = c % 2 === 0 ? '#bfdbfe' : '#60a5fa';
      g.globalAlpha = 0.55 + 0.35 * v.k;
      g.fillRect(Math.round(x) - 2, Math.round(top), 5, Math.round(h));
    }
    g.globalAlpha = 0.85;
    g.fillStyle = '#eff6ff';
    g.fillRect(Math.round(v.x - halfW), Math.round(top), Math.round(halfW * 2), 3);
  } else if (v.id === 'ult_poseidon') {
    // ③ 气泡散布圆内（不是三圈靶环），seeded 位置 + 随读条上浮
    for (let c = 0; c < 42; c += 1) {
      const a = hash(v.x + c * 31) * Math.PI * 2;
      const rad = Math.sqrt(hash(v.y + c * 47)) * (v.radius - 12);
      const rise = (v.k * 10 + hash(c * 13) * 6) % 14;
      g.fillStyle = c % 5 === 0 ? '#eff6ff' : c % 2 === 0 ? '#bfdbfe' : '#60a5fa';
      g.globalAlpha = 0.45 + 0.4 * v.k;
      g.fillRect(Math.round(v.x + Math.cos(a) * rad) - 2,
        Math.round(v.y + Math.sin(a) * rad - rise) - 2, 5, 4);
    }
    // 中心水芯（十字是火系的语言，这里不用）
    g.globalAlpha = 0.85;
    g.fillStyle = '#eff6ff';
    g.fillRect(Math.round(v.x) - 6, Math.round(v.y) - 3, 12, 5);
  } else {
    g.globalAlpha = 0.8;
    // 天火铸炉：原十字，零回归
    g.fillStyle = '#ffd166';
    for (let i = 0; i < 4; i += 1) {
      const a = (Math.PI * i) / 2;
      g.fillRect(Math.round(v.x + Math.cos(a) * 12) - 2,
        Math.round(v.y + Math.sin(a) * 12) - 2, 4, 4);
    }
  }
}

/* ---------------------------------------- 天威读条预警（2026-12-01）
 * 不复用天火铸炉的火色圈，也不复用沧溟的水色圈：按技能身份给紫色 ramp + 自己的形状。
 * 严格正圆 / 真走廊（不压扁 y），视觉边界与判定同源。
 * determinism-ok: 纯 V 层绘制，seeded，不写 GameState / hash。
 */
export interface ZeusCircleTelegraphView {
  x: number;
  y: number;
  radius: number;
  k: number;
  /** field 雷场落点 / curtain 自身雷域 / pull 自身拉拽域。 */
  kind: 'field' | 'curtain' | 'pull';
}

/** 预警与兑现共用同一份色板，不再复制色号。 */
const ZEUS_TELEGRAPH: readonly string[] = ZEUS_RAMP;

export function paintZeusCircleTelegraph(g: FxPainter, v: ZeusCircleTelegraphView): void {
  // 美术优化方案 v1：按弧长分段并钳到 48 段，避免 r=320 时 251 段粗亮环占满屏。
  const edge = Math.max(16, Math.min(96, Math.round((Math.PI * 2 * v.radius) / 9)));
  g.globalAlpha = 0.55;
  g.fillStyle = ZEUS_TELEGRAPH[2];
  for (let i = 0; i < edge; i += 1) {
    const a = (Math.PI * 2 * i) / edge; // determinism-ok: V 层预警环，不进 hash
    g.fillRect(Math.round(v.x + Math.cos(a) * v.radius) - 3,
      Math.round(v.y + Math.sin(a) * v.radius) - 2, 6, 4);
  }
  const rr = v.radius * (0.92 - 0.78 * v.k);
  const steps = Math.max(16, Math.min(96, Math.round((Math.PI * 2 * rr) / 10)));
  for (let i = 0; i < steps; i += 1) {
    const a = (Math.PI * 2 * i) / steps; // determinism-ok: V 层收缩环，不进 hash
    g.globalAlpha = 0.25 + 0.35 * v.k;
    g.fillStyle = ZEUS_TELEGRAPH[3];
    g.fillRect(Math.round(v.x + Math.cos(a) * rr) - 2,
      Math.round(v.y + Math.sin(a) * rr) - 2, 4, 4);
  }
  // 中心菱形（雷印语言），不用火系十字
  g.globalAlpha = 0.85;
  g.fillStyle = ZEUS_TELEGRAPH[4];
  g.fillRect(Math.round(v.x) - 3, Math.round(v.y) - 6, 6, 3);
  g.fillRect(Math.round(v.x) - 6, Math.round(v.y) - 3, 3, 6);
  g.fillRect(Math.round(v.x) + 3, Math.round(v.y) - 3, 3, 6);
  g.fillRect(Math.round(v.x) - 3, Math.round(v.y) + 3, 6, 3);
  if (v.kind === 'curtain' || v.kind === 'pull') {
    for (let i = 0; i < 8; i += 1) {
      const a = (Math.PI * 2 * i) / 8;
      const rx = v.x + Math.cos(a) * v.radius * 0.55;
      const ry = v.y + Math.sin(a) * v.radius * 0.55;
      g.globalAlpha = 0.45 + 0.3 * v.k;
      g.fillStyle = ZEUS_TELEGRAPH[2];
      for (let k = 0; k < 3; k += 1) {
        g.fillRect(Math.round(rx) - 2, Math.round(ry) - 2 - k * 8, 4, 4);
      }
    }
  }
}

export interface ZeusCorridorTelegraphView {
  x: number;
  y: number;
  angle: number;
  reach: number;
  halfWidth: number;
  k: number;
}

/** 雷契走廊预警：真长方形走廊（不压扁 y），与 bolt 的 along/side 判定同源。 */
export function paintZeusCorridorTelegraph(g: FxPainter, v: ZeusCorridorTelegraphView): void {
  const ca = Math.cos(v.angle);
  const sa = Math.sin(v.angle);
  for (let d = 8; d <= v.reach; d += 10) {
    for (const side of [-v.halfWidth - 18, v.halfWidth + 18]) {
      g.globalAlpha = 0.55 + 0.3 * v.k;
      g.fillStyle = ZEUS_TELEGRAPH[2];
      g.fillRect(Math.round(v.x + ca * d - sa * side) - 3,
        Math.round(v.y + sa * d + ca * side) - 2, 6, 4);
    }
  }
  const front = v.reach * (0.35 + 0.65 * v.k);
  for (let s = -v.halfWidth - 18; s <= v.halfWidth + 18; s += 6) {
    g.globalAlpha = 0.8;
    g.fillStyle = ZEUS_TELEGRAPH[3];
    g.fillRect(Math.round(v.x + ca * front - sa * s) - 2,
      Math.round(v.y + sa * front + ca * s) - 2, 4, 4);
  }
}

/** cone 形态的读条预警：扇形边界与 `cone()` 的判定完全同源（reach+20 / |diff|<=halfAngle）。 */
export interface ConeTelegraphView {
  x: number;
  y: number;
  angle: number;
  reach: number;
  /** 半角（弧度），就是 `skill.xlsx::width`。 */
  halfAngle: number;
  /** 读条进度 0..1。 */
  k: number;
}

export function paintConeTelegraph(g: FxPainter, v: ConeTelegraphView): void {
  const r = v.reach + 20;
  const arcSteps = Math.max(12, Math.round((r * v.halfAngle * 2) / 10));
  // ① 外沿弧（严格按 reach+20，不压扁、不加随机凹凸）
  g.globalAlpha = 0.72;
  g.fillStyle = '#60a5fa';
  for (let i = 0; i <= arcSteps; i += 1) {
    const a = v.angle - v.halfAngle + (v.halfAngle * 2 * i) / arcSteps;
    g.fillRect(Math.round(v.x + Math.cos(a) * r) - 5,
      Math.round(v.y + Math.sin(a) * r) - 3, 10, 6);
  }
  // ② 两条边界射线（每 12px 一块），角度就是判定用的 halfAngle
  for (const side of [-1, 1]) {
    const a = v.angle + side * v.halfAngle;
    for (let d = 12; d <= r; d += 12) {
      g.fillRect(Math.round(v.x + Math.cos(a) * d) - 2,
        Math.round(v.y + Math.sin(a) * d) - 2, 5, 4);
    }
  }
  // ③ 收缩倒计时内弧（形状仍是扇形，不是圆）
  const rr = r * (0.92 - 0.78 * v.k);
  g.globalAlpha = 0.3 + 0.4 * v.k;
  g.fillStyle = '#bfdbfe';
  for (let i = 0; i <= arcSteps; i += 1) {
    const a = v.angle - v.halfAngle + (v.halfAngle * 2 * i) / arcSteps;
    g.fillRect(Math.round(v.x + Math.cos(a) * rr) - 2,
      Math.round(v.y + Math.sin(a) * rr) - 2, 4, 4);
  }
  // ④ 中心水芯
  g.globalAlpha = 0.85;
  g.fillStyle = '#eff6ff';
  g.fillRect(Math.round(v.x) - 6, Math.round(v.y) - 3, 12, 5);
}

/** 长方形大浪的读条预警：四条边 + 随进度向前聚的蓄浪块，不是弧形虚线点阵。 */
export interface SurgeTelegraphView {
  x: number; y: number; angle: number; reach: number; halfWidth: number; k: number;
}

export function paintSurgeTelegraph(g: FxPainter, v: SurgeTelegraphView): void {
  const ux = Math.cos(v.angle);
  const uy = Math.sin(v.angle);
  const nx = -uy;
  const ny = ux;
  // ① 长方形四条边（长 reach、宽 2×halfWidth，与 surge() 判定同源）
  g.globalAlpha = 0.72;
  g.fillStyle = '#60a5fa';
  for (let d = 0; d <= v.reach; d += 10) {
    for (const side of [-1, 1]) {
      g.fillRect(Math.round(v.x + ux * d + nx * side * v.halfWidth) - 5,
        Math.round(v.y + uy * d + ny * side * v.halfWidth) - 3, 10, 6);
    }
  }
  for (let s = -v.halfWidth; s <= v.halfWidth; s += 10) {
    g.fillRect(Math.round(v.x + ux * v.reach + nx * s) - 5,
      Math.round(v.y + uy * v.reach + ny * s) - 3, 10, 6);
    g.fillRect(Math.round(v.x + nx * s) - 3,
      Math.round(v.y + ny * s) - 2, 6, 4);
  }
  // ② 蓄浪：3 排水块随 k 从后往前聚（充能期就能看出「浪要推过去」）
  for (let band = 0; band < 3; band += 1) {
    const at = v.reach * (0.16 + band * 0.24) * (0.35 + 0.65 * v.k);
    g.globalAlpha = 0.35 + 0.45 * v.k;
    g.fillStyle = band === 2 ? '#eff6ff' : '#bfdbfe';
    for (let s = -v.halfWidth; s <= v.halfWidth; s += 14) {
      const j = (hash(v.x + band * 37 + s * 0.13) - 0.5) * 6;
      g.fillRect(Math.round(v.x + ux * at + nx * (s + j)) - 3,
        Math.round(v.y + uy * at + ny * (s + j)) - 2, 6, 5);
    }
  }
  // ③ 前沿亮浪头
  g.globalAlpha = 0.85;
  g.fillStyle = '#eff6ff';
  for (let s = -v.halfWidth; s <= v.halfWidth; s += 10) {
    g.fillRect(Math.round(v.x + ux * v.reach * (0.35 + 0.65 * v.k) + nx * s) - 3,
      Math.round(v.y + uy * v.reach * (0.35 + 0.65 * v.k) + ny * s) - 3, 6, 6);
  }
}

/** 方形囚笼的读条预警：方框边界 + 竖栅 + 收缩内框，与 cage() 的方形判定同源。 */
export interface CageTelegraphView {
  x: number; y: number; half: number; k: number;
}

export function paintCageTelegraph(g: FxPainter, v: CageTelegraphView): void {
  // ① 方框四条边
  g.globalAlpha = 0.72;
  g.fillStyle = '#60a5fa';
  for (let i = -v.half; i <= v.half; i += 8) {
    g.fillRect(Math.round(v.x + i) - 5, Math.round(v.y - v.half) - 3, 10, 6);
    g.fillRect(Math.round(v.x + i) - 5, Math.round(v.y + v.half) - 3, 10, 6);
    g.fillRect(Math.round(v.x - v.half) - 3, Math.round(v.y + i) - 2, 6, 8);
    g.fillRect(Math.round(v.x + v.half) - 3, Math.round(v.y + i) - 2, 6, 8);
  }
  // ② 5 根竖栅（剪影固定，不随倒计时收缩变短）
  for (let c = 0; c < 5; c += 1) {
    const x = v.x - v.half * 0.8 + (c * v.half * 1.6) / 4;
    g.globalAlpha = 0.55 + 0.35 * v.k;
    g.fillStyle = c % 2 === 0 ? '#bfdbfe' : '#60a5fa';
    g.fillRect(Math.round(x) - 2, Math.round(v.y - v.half), 5, Math.round(v.half * 2));
  }
  // ③ 方形收缩内框（倒计时，形状仍是方框）
  const h = v.half * (0.92 - 0.78 * v.k);
  g.globalAlpha = 0.3 + 0.4 * v.k;
  g.fillStyle = '#eff6ff';
  for (let i = -h; i <= h; i += 8) {
    g.fillRect(Math.round(v.x + i) - 2, Math.round(v.y - h) - 2, 4, 4);
    g.fillRect(Math.round(v.x + i) - 2, Math.round(v.y + h) - 2, 4, 4);
    g.fillRect(Math.round(v.x - h) - 2, Math.round(v.y + i) - 2, 4, 4);
    g.fillRect(Math.round(v.x + h) - 2, Math.round(v.y + i) - 2, 4, 4);
  }
}

/**
 * 海沫缚的读条预警：冷蓝正圆边界 + 圆内放射潮线随进度向外推进。
 * 替掉 zone 技能通用的**火色**落点圈（`#ffd166` 边界 + `#fb923c` 收缩环 + 十字）——
 * 那套是天火铸炉的语言，水系不该复用。
 */
export interface TidalTelegraphView {
  x: number; y: number; radius: number; k: number;
}

export function paintTidalTelegraph(g: FxPainter, v: TidalTelegraphView): void {
  const r = v.radius;
  // ① 冷蓝严格正圆边界（rr 固定、不压扁、无随机凹凸），与 zone 判定同源
  const edge = Math.min(96, Math.max(24, Math.round((Math.PI * 2 * r) / 6)));
  g.globalAlpha = 0.72;
  g.fillStyle = '#60a5fa';
  for (let i = 0; i < edge; i += 1) {
    const a = (Math.PI * 2 * i) / edge;
    g.fillRect(Math.round(v.x + Math.cos(a) * (r - 2)) - 5,
      Math.round(v.y + Math.sin(a) * (r - 2)) - 3, 10, 6);
  }
  // ② 12 条放射潮线：随读条从中心向外铺（不是橙色收缩圈、不是十字）
  for (let k = 0; k < 12; k += 1) {
    const a = (Math.PI * 2 * k) / 12 + hash(v.x + k * 13) * 0.12;
    for (let j = 0; j < 10; j += 1) {
      const rad = r * (0.12 + j * 0.085) * (0.4 + 0.6 * v.k);
      if (rad > r - 8) continue;
      if (hash(v.y + k * 31 + j * 7) > 0.82) continue;
      g.globalAlpha = 0.28 + 0.52 * v.k;
      g.fillStyle = j < 3 ? '#eff6ff' : '#bfdbfe';
      g.fillRect(Math.round(v.x + Math.cos(a) * rad) - 2,
        Math.round(v.y + Math.sin(a) * rad) - 2, 5, 4);
    }
  }
  // ③ 中心水芯（十字留给火系）
  g.globalAlpha = 0.85;
  g.fillStyle = '#eff6ff';
  g.fillRect(Math.round(v.x) - 6, Math.round(v.y) - 3, 12, 5);
}

/* ---------------------------------------------- 天威五技能：雷的形状（2026-12-01）
 * 规格：docs/design/forgeax-天威线技能美术规格.md v2
 * 机制正本：docs/design/skills-mechanics-redesign.md v2.4 §2
 * 只画 V 层：判定 / 表 / GameState / hash / RULESET 全不动。
 *
 * 【本版数据源限制（如实登记，别当成已完成）】
 * v2.4 的雷印计时 / 雷场 0.5s tick / 雷幕目标坐标 / 拉拽落点都还没有 S 层事件。
 * 本版：印记与倒计时用 fx 进度 u 表达、雷场换相由 u 与 fx.max 推导、
 * 雷幕落点用 seeded 方向占位。机制落地后按各函数里的 TODO 接 S 层数据。
 * determinism-ok: 全部随机走 seeded hash，纯表现层，不进 GameState / hash。
 */

/** 8 个整数方向：方位刻度 / 圆弧分布共用，避免新增超越函数。 */
const ZEUS_DIR8: readonly (readonly [number, number])[] = [
  [1, 0], [0, 1], [-1, 0], [0, -1],
  [1, 1], [-1, 1], [-1, -1], [1, -1],
];

/** 折线方块链：4~7 段，段距 12px、横向 seeded 抖 ±4px，尺寸 6→3px 递减。 */
function zeusChain(
  g: FxPainter, x: number, y: number, dx: number, dy: number,
  segs: number, spec: FxSpec, tier: number, alpha: number, seed: number,
): void {
  for (let k = 0; k < segs; k += 1) {
    const jitter = (hash(seed + k * 17) - 0.5) * 8;
    const px = x + dx * k * 12 - dy * jitter;
    const py = y + dy * k * 12 + dx * jitter * 0.62;
    const size = Math.max(3, 6 - (k >> 1));
    block(g, px, py, size, spec.ramp, k === 0 ? Math.min(4, tier + 1) : tier,
      alpha * (1 - k * 0.08));
  }
}

/** 严格正圆边界环：按弧长分段并钳到 48 段，不压扁 y、无 hash 凹凸、无随机留白。 */
function zeusRing(
  g: FxPainter, x: number, y: number, r: number, spec: FxSpec, alpha: number,
): void {
  // v2：r=320 时 96 段（间距 21px）才读成连续环；48 段间距 42px 会散成孤立点。
  const steps = Math.max(16, Math.min(96, Math.round((Math.PI * 2 * r) / 9)));
  const rr = Math.max(0, r - 2);
  g.fillStyle = spec.ramp[2];
  for (let i = 0; i < steps; i += 1) {
    const a = (Math.PI * 2 * i) / steps; // determinism-ok: V 层边界环，不进 hash
    g.globalAlpha = clamp01(alpha);
    g.fillRect(Math.round(x + Math.cos(a) * rr) - 3,
      Math.round(y + Math.sin(a) * rr) - 2, 6, 4);
  }
}

/** 引雷：挂印 / 引爆 / 雷契追雷三态分形（美术优化方案 v1 §5 #3）。 */
function drawZeusSeal(
  g: FxPainter, fx: FxView, spec: FxSpec, u: number, fade: number,
): void {
  const seed = fx.x + fx.y;
  const burst = fx.kind === 'zeusSealBurst';
  // 追雷是引爆的缩小版（fx.max 0.25 / reach 20），不新增形状原语。
  const compact = burst && fx.max < 0.4;
  if (!burst) {
    // 挂印：4 段短折线 + 4 块菱形楔子，无爆闪白芯（印记本体由 zeus-paint.ts 常驻画）。
    zeusChain(g, fx.x, fx.y - 28, 0, 1, 4, spec, 2, fade, seed);
    block(g, fx.x, fx.y - 6, BLOCK_GROUND, spec.ramp, 3, fade * 0.9);
    block(g, fx.x - 6, fx.y - 2, BLOCK_GROUND, spec.ramp, 2, fade * 0.9);
    block(g, fx.x + 6, fx.y - 2, BLOCK_GROUND, spec.ramp, 2, fade * 0.9);
    block(g, fx.x, fx.y + 2, BLOCK_GROUND, spec.ramp, 2, fade * 0.9);
  } else {
    // 引爆：菱形碎成 6 颗（半径 12px、中心距 ≥3× 块宽）+ 折线 + 1 块 6px 白芯。
    const radius = compact ? 8 : 12;
    for (let i = 0; i < 6; i += 1) {
      const idx = Math.floor((i * ZEUS_DIR8.length) / 6);
      const pair = ZEUS_DIR8[idx];
      if (pair === undefined) continue;
      block(g, fx.x + pair[0] * radius, fx.y + pair[1] * radius,
        BLOCK_GROUND, spec.ramp, i % 2 === 0 ? 3 : 2, fade * (1 - u * 0.5));
    }
    zeusChain(g, fx.x, fx.y - 28, 0, 1, compact ? 3 : 4, spec, 3, fade, seed);
    block(g, fx.x, fx.y, BLOCK_ACCENT, spec.ramp, 4, fade);
  }
  g.globalAlpha = fade * 0.30;
  g.fillStyle = '#050a12';
  g.fillRect(Math.round(fx.x) - 12, Math.round(fx.y) + 14, 24, 3);
}

/** 天雷贯落 · 雷场：正圆焦痕 + 严格边界环 + 每 0.5s 换相的 8 条电弧。 */
function drawThunderField(
  g: FxPainter, fx: FxView, spec: FxSpec, u: number, fade: number,
): void {
  // 3s 雷场本体由 zeus-paint.ts::paintZeus() 读 s.ruleZones 画（换相与 0.5s
  // 伤害 tick 同源）；这里只画落地那一下的雷柱与严格正圆范围环。
  // fx.reach 由 zeus.ts::skyBolt() 传 zone.radius（= skill.xlsx::width）。
  // 边界环只由 zeus-paint.ts::paintRuleZones 常驻层画，落地 fx 不再叠第二层（避免 α0.70 过曝）。
  const seed = fx.x + fx.y;
  for (let col = -1; col <= 1; col += 2) {
    zeusChain(g, fx.x + col * 3, fx.y - 48, 0, 1, 6, spec, 2, fade, seed + col * 17);
  }
  for (let layer = 0; layer < 3; layer += 1) {
    const w = 22 - layer * 6;
    const hh = 20 - layer * 5;
    g.globalAlpha = fade;
    g.fillStyle = spec.ramp[Math.min(4, 1 + layer)];
    g.fillRect(Math.round(fx.x) - (w >> 1), Math.round(fx.y) - (hh >> 1) - layer * 2, w, hh);
  }
  block(g, fx.x, fx.y, BLOCK_ACCENT, spec.ramp, 4, fade);
  g.globalAlpha = fade * 0.30;
  g.fillStyle = '#050a12';
  g.fillRect(Math.round(fx.x) - 16, Math.round(fx.y) + 12, 32, 3);
}

/**
 * 神权敕令 · 雷契：真长方形走廊 + 5 道雷暴落雷 + 地面残留（v5 拉长余辉）。
 *
 * `zeus.ts::divineEdict()` 在施法那一帧就对走廊内全体目标一次性结算；旧版
 * 「雷契浪头」却是个沿走廊推进 0.94s 的发光球，视觉读成单体弹道。现在改成
 * 同一条 fx 内按确定性几何铺 5 道竖直落雷，同帧点亮、覆盖整条判定区。
 * v4 按「雷电感」评审加强：三层明度 + 冷白蓝白芯 + 岔枝 + 长短错位 +
 * 二次闪与逐帧换相 + 落地冲击环；峰值 468 次 fillRect/帧（旧稿 ≈690，低 32%）。
 * v5 修「一闪而过」：雷体可见从 u<0.15（0.225s）拉到 u<0.62（0.93s），
 * 余辉线性渐隐 + 每 3 帧换相，地面焦痕提前到 u>0.28 接住，中间无空窗。
 * 落点只在 V 层算：不新增 pushFx，`skillFx` 不产生新的 S 层状态。
 */
function drawEdictRails(
  g: FxPainter, fx: FxView, spec: FxSpec, u: number, fade: number,
): void {
  const cosA = Math.cos(fx.angle); // determinism-ok: V 层雷轨方向，不进 hash
  const sinA = Math.sin(fx.angle); // determinism-ok: V 层雷轨方向，不进 hash
  const seed = fx.x + fx.y;
  const half = EDICT_HALF_WIDTH;
  // 走廊是判定范围：不压扁 y，与 inCorridor / paintZeusCorridorTelegraph 同一份几何。
  // ① 两条连续边带（24px 步进）：色阶提一档、alpha 0.20→0.42，不再融进地板。
  g.globalAlpha = fade * 0.42;
  g.fillStyle = spec.ramp[1];
  for (let d = 12; d < fx.reach; d += 24) {
    for (const side of [-half, half]) {
      g.fillRect(Math.round(fx.x + cosA * d - sinA * side) - 6,
        Math.round(fx.y + sinA * d + cosA * side) - 3, 12, 6);
    }
  }
  // ② 中段刻度：0.12→0.35，读得出走廊中线。
  g.globalAlpha = fade * 0.35;
  g.fillStyle = spec.ramp[0];
  for (let d = 24; d < fx.reach; d += 72) {
    g.fillRect(Math.round(fx.x + cosA * d) - 3, Math.round(fx.y + sinA * d) - 2, 6, 4);
  }
  // ③ 两条平行雷轨，各 6 段 5px；不再错帧推进（推进感 = 弹道感）。
  for (let rail = -1; rail <= 1; rail += 2) {
    const ox = fx.x - sinA * rail * half * 0.5;
    const oy = fx.y + cosA * rail * half * 0.5;
    for (let k = 0; k < 6; k += 1) {
      const d = 12 + (k * fx.reach) / 8;
      const j = (hash(seed + k * 13 + rail) - 0.5) * 8;
      block(g, ox + cosA * d - sinA * j, oy + sinA * d + cosA * j,
        BLOCK_MAIN, spec.ramp, 2, fade * (0.85 - k * 0.07));
    }
  }
  // ④ 区域落雷（v5 拉长）：5 道长短不一、带岔枝、三层明度的竖直雷同帧落下，
  //    落点全在 reach × 2×half 判定矩形内。主闪 → 暗 → 二次闪 → 长余辉，
  //    折线按帧换相，落地给冲击环，读成「电」而不是 5 根光柱。
  //    冷白蓝高光是本技能局部常量，不动 ZEUS_RAMP / voxel.ts 全局色板。
  //    1.5s 的 fx 窗口不变（改 fx.max 属 S 层，会动 SHARED_KEYS / RULESET）；
  //    v4 雷体只活 u<0.15 ≈0.225s，v5 把余辉拉到 u<0.62 ≈0.93s 并消掉空窗。
  const boltCore = '#dff3ff';
  const flash = u < 0.03 || (u >= 0.05 && u < 0.07);
  const dim = u >= 0.03 && u < 0.05;
  const after = Math.max(0, (0.62 - u) / 0.55); // 余辉亮度：u=0.07 满、u=0.62 归零
  const phase = Math.floor(u * (u < 0.07 ? 60 : 20)); // 主闪每帧换相，余辉每 3 帧
  const boltVisible = u < 0.62;
  if (boltVisible) {
    const lit = flash ? 1 : dim ? 0.35 : after * 0.7;
    for (let k = 0; k < 5; k += 1) {
      if (u < k * 0.004) continue; // 道间错峰 ≤2 帧，保持「瞬发」
      const d = 50 + k * 70;
      const side = (hash(seed + k * 37) - 0.5) * half * 1.4;
      const bx = fx.x + cosA * d - sinA * side;
      const by = fx.y + sinA * d + cosA * side;
      const boltSeed = seed + k * 41;
      const segs = 9 + (k % 3);                    // 9/10/11 段，长短不一
      const height = 78 + hash(boltSeed) * 54;    // 78~132px，不再等长
      const step = height / segs;
      for (let n = 0; n < segs; n += 1) {
        const jitter = (hash(boltSeed + n * 17 + phase * 7) - 0.5) * 14; // ±7px 锐锯齿
        const px = bx + jitter;
        const py = by - height + n * step;
        // 三层明度：外晕 ramp[1] → 亮通道 ramp[2] → 冷白蓝白芯（沿干断续）。
        if (n % 3 === 0) block(g, px - 2, py, 8, spec.ramp, 1, fade * lit * 0.30);
        block(g, px, py, Math.max(3, 6 - (n >> 2)), spec.ramp, 2, fade * lit * 0.90);
        if (n % 3 === 1) {
          g.globalAlpha = clamp01(fade * lit * 0.95);
          g.fillStyle = boltCore;
          g.fillRect(Math.round(px) - 1, Math.round(py) - 1, 3, 3);
        }
        // 岔枝：第 3、6 段各 1 条，左右交替，3 段 4→3px，末端不收回。
        if (n === 2 || n === 5) {
          const dir = n === 2 ? -1 : 1;
          for (let q = 1; q <= 3; q += 1) {
            const jx = px + dir * q * 7 + (hash(boltSeed + n * 31 + q * 13) - 0.5) * 4;
            const jy = py + q * 8;
            block(g, jx, jy, Math.max(3, 5 - q), spec.ramp,
              q === 3 ? 3 : 2, fade * lit * (0.85 - q * 0.15));
          }
        }
      }
      // 落地冲击环：主闪全亮，余辉期留一圈淡环到 u<0.35，接住雷柱渐隐。
      if (u < 0.35) {
        const ringAlpha = flash ? fade * 0.75
          : fade * 0.20 * Math.max(0, (0.35 - u) / 0.28);
        g.globalAlpha = clamp01(ringAlpha);
        g.fillStyle = spec.ramp[3];
        for (let i = 0; i < 12; i += 1) {
          const a = (Math.PI * 2 * i) / 12; // determinism-ok: V 层冲击环，不进 hash
          g.fillRect(Math.round(bx + Math.cos(a) * 18) - 3,
            Math.round(by + Math.sin(a) * 18) - 2, 6, 4);
        }
      }
      // 6px 冷白蓝白芯 + 4 颗抛物线余电只在两次主闪出现，不拖成常亮。
      if (flash) {
        g.globalAlpha = clamp01(fade * lit);
        g.fillStyle = boltCore;
        g.fillRect(Math.round(bx) - 3, Math.round(by) - 3, 6, 6);
        for (let i = 0; i < 4; i += 1) {
          const h = hash(boltSeed + i * 19);
          block(g, bx + (h - 0.5) * 28, by - 8 - h * 20,
            BLOCK_GROUND, spec.ramp, 3, fade * lit * 0.7);
        }
      }
      // 十字裂保留：不画同心球头，避免又读成小球。
      for (let i = 0; i < 4; i += 1) {
        const pair = ZEUS_DIR8[i];
        if (pair === undefined) continue;
        for (let n = 1; n <= 2; n += 1) {
          block(g, bx + pair[0] * n * 8, by + pair[1] * n * 8,
            BLOCK_GROUND, spec.ramp, 2, fade * lit * (1 - n * 0.25));
        }
      }
    }
  }
  // ⑤ 地面残留：u>0.28 就沿走廊留雷痕，与余辉雷柱重叠接住渐隐（不留空窗）。
  if (u > 0.28) {
    g.globalAlpha = fade * 0.25;
    g.fillStyle = spec.ramp[0];
    for (let d = 24; d < fx.reach; d += 48) {
      g.fillRect(Math.round(fx.x + cosA * d) - 6,
        Math.round(fx.y + sinA * d + 8) - 2, 12, 4);
    }
  }
  // 雷契追雷：由 S 层 onZeusHit() 对每个带印目标另 spawn 一条 zeusSealBurst fx。
  zeusChain(g, fx.x, fx.y - 12, 1, 0, 2, spec, 1, fade * 0.5, seed + 71);
  // ⑥ 落地影子沿走廊方向的断续方块带。
  g.globalAlpha = fade * 0.30;
  g.fillStyle = '#050a12';
  for (let d = 12; d < fx.reach; d += 48) {
    g.fillRect(Math.round(fx.x + cosA * d) - 3,
      Math.round(fx.y + sinA * d + 6) - 2, 6, 4);
  }
}

/** 诸神雷狱 · 雷域：96 段正圆环 + 24px 连续环带 + 8 条中心放射雷轨（v2 加回体积）。 */
function drawThunderCurtain(
  g: FxPainter, fx: FxView, spec: FxSpec, u: number, fade: number,
): void {
  const r = Math.max(24, Math.round(fx.reach));
  const seed = fx.x + fx.y;
  // ① 24px 宽连续环带：占屏 2πr×24 / 921600 ≈ 5.2%，不碰 30% 红线。
  // 最外一层给 ramp[2] 亮边，内三层 ramp[1] 暗面，读成有厚度的雷域而不是一圈线。
  for (let layerIdx = 0; layerIdx < 4; layerIdx += 1) {
    const rr = Math.max(0, r - 2 - layerIdx * 6);
    const steps = Math.max(16, Math.min(96, Math.round((Math.PI * 2 * rr) / 9)));
    g.globalAlpha = fade * (layerIdx === 0 ? 0.55 : 0.30);
    g.fillStyle = layerIdx === 0 ? spec.ramp[2] : spec.ramp[1];
    for (let i = 0; i < steps; i += 1) {
      const a = (Math.PI * 2 * i) / steps; // determinism-ok: V 层环带，不进 hash
      g.fillRect(Math.round(fx.x + Math.cos(a) * rr) - 3,
        Math.round(fx.y + Math.sin(a) * rr) - 2, 6, 4);
    }
  }
  // ② 严格正圆边界环（96 段上限）。
  if (spec.boundary) zeusRing(g, fx.x, fx.y, r, spec, fade * 0.70);
  // ③ 8 条中心放射雷轨：每条 8 段 6px，覆盖到 ≈0.89r，读成「雷域」。
  for (let i = 0; i < ZEUS_DIR8.length; i += 1) {
    const pair = ZEUS_DIR8[i];
    if (pair === undefined) continue;
    for (let k = 1; k <= 8; k += 1) {
      const d = (k * r) / 9;
      const j = (hash(seed + i * 29 + k * 13) - 0.5) * 8;
      block(g, fx.x + pair[0] * d - pair[1] * j,
        fx.y + pair[1] * d + pair[0] * j,
        BLOCK_MAIN, spec.ramp, k < 3 ? 3 : 2, fade * (0.9 - k * 0.07));
    }
  }
  // ④ 中心判决柱（三层同心）+ 8 段方位刻度。
  for (let layerIdx = 0; layerIdx < 3; layerIdx += 1) {
    const w = 22 - layerIdx * 6;
    const hh = 20 - layerIdx * 5;
    g.globalAlpha = fade;
    g.fillStyle = spec.ramp[Math.min(4, 1 + layerIdx)];
    g.fillRect(Math.round(fx.x) - (w >> 1), Math.round(fx.y) - (hh >> 1) - layerIdx * 2, w, hh);
  }
  for (let i = 0; i < ZEUS_DIR8.length; i += 1) {
    const pair = ZEUS_DIR8[i];
    if (pair === undefined) continue;
    block(g, fx.x + pair[0] * r, fx.y + pair[1] * r,
      BLOCK_ACCENT, spec.ramp, 1, fade * 0.55);
  }
  g.globalAlpha = fade * 0.30;
  g.fillStyle = '#050a12';
  g.fillRect(Math.round(fx.x) - 20, Math.round(fx.y + r) - 4, 40, 3);
}

/** 雷幕单道落雷：落点 = 结算目标真实坐标，22×20 四层头 + 8 段折线 + 双层冲击环（v2 放大）。 */
function drawThunderBolt(
  g: FxPainter, fx: FxView, spec: FxSpec, u: number, fade: number,
): void {
  const seed = fx.x + fx.y;
  const on = u >= 0.05 * (Math.abs(Math.round(seed)) % 4);
  if (!on) return;
  zeusChain(g, fx.x, fx.y - 96, 0, 1, 8, spec, 2, fade, seed);
  // 头部四层同心 22×20 / 16×14 / 10×9 / 5×5，中心逐层下移 2px（雷自上而下砸）。
  const sizes: readonly (readonly [number, number])[] = [[22, 20], [16, 14], [10, 9], [5, 5]];
  for (let layer = 0; layer < sizes.length; layer += 1) {
    const pair = sizes[layer];
    if (pair === undefined) continue;
    g.globalAlpha = fade;
    g.fillStyle = spec.ramp[Math.min(4, 1 + layer)];
    g.fillRect(Math.round(fx.x) - (pair[0] >> 1),
      Math.round(fx.y) - (pair[1] >> 1) - layer * 2, pair[0], pair[1]);
  }
  // 4 向 ×3 段十字裂。
  for (let i = 0; i < 4; i += 1) {
    const pair = ZEUS_DIR8[i];
    if (pair === undefined) continue;
    for (let k = 1; k <= 3; k += 1) {
      block(g, fx.x + pair[0] * k * 8, fx.y + pair[1] * k * 8,
        BLOCK_GROUND, spec.ramp, 2, fade * (1 - k * 0.2));
    }
  }
  // 双层 14×9 粗亮冲击环（按弧长分段，不压扁判定范围）。
  for (let ring = 0; ring < 2; ring += 1) {
    const rr = ring === 0 ? 18 : 30;
    const steps = Math.max(12, Math.min(32, Math.round((Math.PI * 2 * rr) / 9)));
    g.globalAlpha = fade * (ring === 0 ? 0.90 : 0.60);
    g.fillStyle = spec.ramp[ring === 0 ? 3 : 2];
    for (let i = 0; i < steps; i += 1) {
      const a = (Math.PI * 2 * i) / steps; // determinism-ok: V 层冲击环，不进 hash
      g.fillRect(Math.round(fx.x + Math.cos(a) * rr) - 7,
        Math.round(fx.y + Math.sin(a) * rr) - 4, 14, 9);
    }
  }
  block(g, fx.x, fx.y, BLOCK_ACCENT, spec.ramp, 4, fade);
  // 6 颗抛物线余电。
  for (let i = 0; i < 6; i += 1) {
    const h = hash(seed + i * 19);
    block(g, fx.x + (h - 0.5) * 32, fx.y - 8 - h * 20,
      BLOCK_GROUND, spec.ramp, 3, fade * 0.7);
  }
  g.globalAlpha = fade * 0.30;
  g.fillStyle = '#050a12';
  g.fillRect(Math.round(fx.x) - 12, Math.round(fx.y) + 12, 24, 3);
}

/** 天后威罚 · 判决拉拽：判决雷柱 + 8 段粗拖链 + 双层冲击环 + 放射裂痕（v2 加回体积）。 */
function drawHeraPull(
  g: FxPainter, fx: FxView, spec: FxSpec, u: number, fade: number,
): void {
  // fx.angle = 目标 → 施法者方向；fx.reach = 钳位后实际拉拽距离（撞墙停在墙边）。
  // ×0.62 只表拖链的形状节奏，不是判定范围（规范 §7.1）。
  const cosA = Math.cos(fx.angle); // determinism-ok: V 层拖链方向，不进 hash
  const sinA = Math.sin(fx.angle); // determinism-ok: V 层拖链方向，不进 hash
  const drive = Math.max(0.2, Math.min(1, u * 3));
  // ① 拖链：8 段 6px + 两侧 4px 亮边（原 6 颗 3~5px 小点，大招看着像没有）。
  for (let k = 0; k < 8; k += 1) {
    const t = k / 7;
    const d = fx.reach * (1 - t) * drive;
    const bx = fx.x + cosA * d;
    const by = fx.y + sinA * d * 0.62;
    block(g, bx, by, BLOCK_ACCENT, spec.ramp, k < 3 ? 3 : 2, fade * (0.95 - t * 0.45));
    g.globalAlpha = fade * 0.70;
    g.fillStyle = spec.ramp[3];
    g.fillRect(Math.round(bx - sinA * 6) - 2, Math.round(by + cosA * 6 * 0.62) - 2, 4, 4);
    g.fillRect(Math.round(bx + sinA * 6) - 2, Math.round(by - cosA * 6 * 0.62) - 2, 4, 4);
  }
  const ex = fx.x + cosA * fx.reach;
  const ey = fx.y + sinA * fx.reach * 0.62;
  // ② 判决雷柱：双列 6 段 6px + 三层同心头部（复用既有折线与四件套①）。
  for (let col = -1; col <= 1; col += 2) {
    zeusChain(g, ex + col * 5, ey - 72, 0, 1, 6, spec, 2, fade * 0.85, fx.x + fx.y + col);
  }
  for (let layer = 0; layer < 3; layer += 1) {
    const w = 22 - layer * 6;
    const hh = 20 - layer * 5;
    g.globalAlpha = fade;
    g.fillStyle = spec.ramp[Math.min(4, 1 + layer)];
    g.fillRect(Math.round(ex) - (w >> 1), Math.round(ey) - (hh >> 1) - layer * 2, w, hh);
  }
  // ③ 双层 14×9 落地冲击环 + 8 条放射裂痕（厚重感靠实块，不靠细线圈）。
  for (let ring = 0; ring < 2; ring += 1) {
    const rr = ring === 0 ? 20 : 34;
    const steps = Math.max(12, Math.min(32, Math.round((Math.PI * 2 * rr) / 9)));
    g.globalAlpha = fade * (ring === 0 ? 0.90 : 0.60);
    g.fillStyle = spec.ramp[ring === 0 ? 3 : 2];
    for (let i = 0; i < steps; i += 1) {
      const a = (Math.PI * 2 * i) / steps; // determinism-ok: V 层冲击环，不进 hash
      g.fillRect(Math.round(ex + Math.cos(a) * rr) - 7,
        Math.round(ey + Math.sin(a) * rr) - 4, 14, 9);
    }
  }
  for (let i = 0; i < ZEUS_DIR8.length; i += 1) {
    const pair = ZEUS_DIR8[i];
    if (pair === undefined) continue;
    for (let k = 1; k <= 3; k += 1) {
      block(g, ex + pair[0] * k * 12, ey + pair[1] * k * 12,
        BLOCK_GROUND, spec.ramp, 2, fade * (1 - k * 0.2));
    }
  }
  // root 锁扣由 zeus-paint.ts::paintRootLocks 从 status 现算，活满 1.5s（36 帧）。
  block(g, ex, ey - 4, BLOCK_ACCENT, spec.ramp, 4, fade);
  g.globalAlpha = fade * 0.30;
  g.fillStyle = '#050a12';
  g.fillRect(Math.round(ex) - 16, Math.round(ey) + 12, 32, 3);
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
    case 'fan': drawFan(g, fx, spec, u, fade, spread); break;
    case 'wave': drawWave(g, fx, spec, u, fade); break;
    case 'foam': drawFoam(g, fx, spec, u, fade); break;
    case 'cage': drawCage(g, fx, spec, u, fade); break;
    case 'surge': drawSurge(g, fx, spec, u, fade); break;
    case 'seal': drawZeusSeal(g, fx, spec, u, fade); break;
    case 'bolt': drawThunderBolt(g, fx, spec, u, fade); break;
    case 'field': drawThunderField(g, fx, spec, u, fade); break;
    case 'rails': drawEdictRails(g, fx, spec, u, fade); break;
    case 'curtain': drawThunderCurtain(g, fx, spec, u, fade); break;
    case 'pull': drawHeraPull(g, fx, spec, u, fade); break;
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
  /** 谁铺的这片地（`GameState.zones[].source`）；敌方区域走专属壳界画法。 */
  source?: { readonly owner?: string; readonly id?: string };
}

/** 与旧 ZONE_PAINT 同源，补成 5 档；白芯只在火舌尖端出现。 */
const ZONE_PALETTES: Readonly<Record<string, FxRamp>> = Object.freeze({
  ares: ['#7c2d12', '#c2410c', '#fb923c', '#ffd166', '#fff3c4'],
  apollo: ['#14532d', '#166534', '#4ade80', '#bbf7d0', '#eafff0'],
  demeter: ['#164e63', '#0e7490', '#8be9fd', '#eaf8ff', '#ffffff'],
  poseidon: ['#172554', '#1e3a8a', '#60a5fa', '#bfdbfe', '#eff6ff'],
});

/**
 * poseidon 地面区域：与 `drawFoam()` 共用 `drawTidalPool()`，画连续面 + 边界三层（base=true），
 * 兑现 fx 只叠动态层；两者同族，读成同一片水。
 * 判定仍是 sqrt(dx²+dy²) <= r 严格正圆。
 */
/**
 * 霜面：连续暗面 + 冰晶折线裂纹 + 连续边界环 + 静止碎霜。
 * 霜是「结晶」，不是火苗换色 —— 不许出现上窜簇 / 温度档 / 火苗生命周期。
 */
function drawFrostZone(g: FxPainter, zone: ZoneView, _t: number): void {
  const ramp = ZONE_PALETTES.demeter;
  const fade = clamp01(zone.life / Math.max(0.001, zone.max * 0.35));
  const r = zone.radius;
  const rnd = (v: number): number => Math.round(v);
  for (let dy = -r; dy <= r; dy += 12) {
    for (let dx = -r; dx <= r; dx += 12) {
      if (dx * dx + dy * dy > r * r) continue;
      g.globalAlpha = fade * 0.28;
      g.fillStyle = ramp[0];
      g.fillRect(rnd(zone.x + dx) - 6, rnd(zone.y + dy) - 6, 12, 12);
    }
  }
  const steps = Math.max(32, Math.round((Math.PI * 2 * r) / 6));
  for (let i = 0; i < steps; i += 1) {
    const a = (Math.PI * 2 * i) / steps;
    g.globalAlpha = fade * 0.72;
    g.fillStyle = ramp[2];
    g.fillRect(rnd(zone.x + Math.cos(a) * (r - 2)) - 3,
      rnd(zone.y + Math.sin(a) * (r - 2)) - 2, 6, 4);
  }
  // 6 条从中心向外分叉的冰晶裂纹：4px 方块连成折线，静止不飘。
  for (let k = 0; k < 6; k += 1) {
    const a = (k / 6) * Math.PI * 2 + hash(zone.uid + k) * 0.4;
    let px = zone.x;
    let py = zone.y;
    for (let j = 1; j <= 7; j += 1) {
      const d = (j / 7) * (r - 10);
      const wob = (hash(zone.uid * 7 + k * 13 + j) % 5) - 2;
      const nx2 = zone.x + Math.cos(a) * d - Math.sin(a) * wob;
      const ny2 = zone.y + Math.sin(a) * d + Math.cos(a) * wob;
      const dx = nx2 - px;
      const dy = ny2 - py;
      const seg = Math.max(1, Math.round(Math.sqrt(dx * dx + dy * dy) / 4));
      for (let q = 0; q <= seg; q += 1) {
        g.globalAlpha = fade * (0.5 - 0.04 * j);
        g.fillStyle = j % 3 === 0 ? ramp[3] : ramp[2];
        g.fillRect(rnd(px + dx * q / seg) - 2, rnd(py + dy * q / seg) - 2, 4, 4);
      }
      px = nx2;
      py = ny2;
    }
  }
  for (let k = 0; k < 18; k += 1) {
    const a = hash(zone.uid + k * 31) * Math.PI * 2;
    const d = Math.sqrt(hash(zone.uid + k * 47)) * (r - 10);
    g.globalAlpha = fade * 0.55;
    g.fillStyle = k % 4 === 0 ? ramp[3] : ramp[1];
    g.fillRect(rnd(zone.x + Math.cos(a) * d) - 2, rnd(zone.y + Math.sin(a) * d) - 2, 4, 4);
  }
}

/**
 * 毒池（双曜 apollo）：连续暗面 + 边界环 + 静止毒泡裂纹 + 少量碎屑。
 * 毒是「积液」，不是火苗换色 —— 不许出现上窜簇 / 温度档 / 火苗生命周期。
 */
/**
 * 毒池（双曜 apollo）v2：液面波纹 + 毒泡簇 + 放射裂纹 + 粗边界。
 * 不借用火苗簇 / 温度档，也不做「一圈边框 + 几颗碎点」的空池。
 * 静止积液，所有块按落地 y 升序画；预算 ≈360 次 fillRect @ r150。
 */
/**
 * 毒池（双曜 apollo）v2：液面波纹 + 毒泡簇 + 放射裂纹 + 粗边界。
 * 不借用火苗簇 / 温度档，也不做「一圈边框 + 几颗碎点」的空池。
 * 静止积液；预算 ≈310 次 fillRect @ r150（同屏两个池 ≈490）。
 */
export function drawApolloZone(g: FxPainter, zone: ZoneView, _t: number): void {
  const ramp = ZONE_PALETTES.apollo;
  const fade = clamp01(zone.life / Math.max(0.001, zone.max * 0.35));
  const r = zone.radius;
  const rnd = (v: number): number => Math.round(v);
  // ① 连续液面暗底（24px 格，严格正圆裁切）。
  for (let dy = -r; dy <= r; dy += 24) {
    for (let dx = -r; dx <= r; dx += 24) {
      if (dx * dx + dy * dy > r * r) continue;
      g.globalAlpha = fade * 0.34;
      g.fillStyle = ramp[0];
      g.fillRect(rnd(zone.x + dx) - 12, rnd(zone.y + dy) - 12, 24, 24);
    }
  }
  // ② 两圈同心毒液波纹：连续等半径方块环，给液面纵深。
  for (const [frac, tier, size] of [[0.42, 1, 5], [0.72, 2, 6]] as const) {
    const rr = r * frac;
    const steps = Math.max(20, Math.min(32, Math.round((Math.PI * 2 * rr) / 14)));
    for (let i = 0; i < steps; i += 1) {
      const a = (Math.PI * 2 * i) / steps;
      g.globalAlpha = fade * (tier === 2 ? 0.5 : 0.34);
      g.fillStyle = ramp[tier];
      g.fillRect(rnd(zone.x + Math.cos(a) * rr) - (size >> 1),
        rnd(zone.y + Math.sin(a) * rr) - (size >> 1), size, size);
    }
  }
  // ③ 6 组毒泡簇：每组 2 块立方（顶面亮条 + 右下暗边），静止不飘。
  for (let k = 0; k < 6; k += 1) {
    const a = (k / 6) * Math.PI * 2 + hash(zone.uid + k) * 0.3;
    const rad = r * (0.36 + 0.1 * (k % 3));
    const cx = zone.x + Math.cos(a) * rad;
    const cy = zone.y + Math.sin(a) * rad;
    for (let j = 0; j < 2; j += 1) {
      const w = [12, 8][j];
      const h = [9, 6][j];
      const bx = rnd(cx + (j - 1) * 7);
      const by = rnd(cy + (j % 2) * 5);
      g.globalAlpha = fade * 0.85;
      g.fillStyle = '#050a12';
      g.fillRect(bx - 1, by - 1, w + 2, h + 2);
      g.fillStyle = ramp[1];
      g.fillRect(bx, by, w, h);
      g.fillStyle = ramp[3];
      g.fillRect(bx, by, w, 3);
      g.fillStyle = ramp[0];
      g.fillRect(bx + w - 3, by + 3, 3, h - 3);
    }
  }
  // ④ 6 向放射裂纹，把毒泡簇连成一片液面。
  for (let k = 0; k < 6; k += 1) {
    const a = (k / 6) * Math.PI * 2;
    for (let j = 1; j <= 4; j += 1) {
      const d = (j / 4) * (r - 12);
      const wob = (hash(zone.uid * 7 + k * 13 + j) % 5) - 2;
      g.globalAlpha = fade * (0.6 - 0.06 * j);
      g.fillStyle = j % 2 === 0 ? ramp[3] : ramp[2];
      g.fillRect(rnd(zone.x + Math.cos(a) * d - Math.sin(a) * wob) - 2,
        rnd(zone.y + Math.sin(a) * d + Math.cos(a) * wob) - 2, 4, 4);
    }
  }
  // ⑤ 粗边界环（48 段上限）+ 4 处液面短高光。
  const steps = Math.max(24, Math.min(48, Math.round((Math.PI * 2 * r) / 14)));
  for (let i = 0; i < steps; i += 1) {
    const a = (Math.PI * 2 * i) / steps;
    g.globalAlpha = fade * 0.78;
    g.fillStyle = i % 8 === 0 ? ramp[3] : ramp[2];
    g.fillRect(rnd(zone.x + Math.cos(a) * (r - 2)) - 4,
      rnd(zone.y + Math.sin(a) * (r - 2)) - 3, 8, 6);
  }
  for (let k = 0; k < 4; k += 1) {
    const a = hash(zone.uid + k * 31) * Math.PI * 2;
    const d = Math.sqrt(hash(zone.uid + k * 47)) * (r - 18);
    g.globalAlpha = fade * 0.4;
    g.fillStyle = ramp[3];
    g.fillRect(rnd(zone.x + Math.cos(a) * d) - 5, rnd(zone.y + Math.sin(a) * d) - 1, 10, 2);
  }
}



function drawFoamZone(g: FxPainter, zone: ZoneView, t: number): void {
  const ramp = ZONE_PALETTES.poseidon;
  const fade = clamp01(zone.life / Math.max(0.001, zone.max * 0.35));
  const r = zone.radius;
  drawTidalPool(g, zone.x, zone.y, r, ramp, fade, t, zone.uid, true);
}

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
  // 敌方精英 / Boss 铺的地面区域走专属连续面 + 生灭结构；玩家 / world 区域一条不改。
  // source.id 是弹道 id（fireball / tide_pool），两类区域各有独立画法。
  if (zone.source?.owner === 'monster') {
    paintEnemyZone(g, { ...zone, sourceId: zone.source?.id }, t);
    return;
  }
  // poseidon 走水洼画法，不再借用火苗形状（技能 fx 与地皮必须同族）。
  if (zone.element === 'poseidon') {
    drawFoamZone(g, zone, t);
    return;
  }
  // demeter 走霜面画法，不再借用火苗簇形状（换色不换形 = 「冰着火」）。
  if (zone.element === 'demeter') {
    drawFrostZone(g, zone, t);
    return;
  }
  // apollo 走毒池画法，不借绿色火苗（换色不换形 = 「绿色火焰」）。
  if (zone.element === 'apollo') {
    drawApolloZone(g, zone, t);
    return;
  }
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
