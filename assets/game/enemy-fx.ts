/**
 * 敌方技能专属美术 v2（精英 / Boss）—— 重做稿。
 *
 * 参照已定稿的兵燹 / 沧溟 / 天威三条线的**做法**，不复制它们的形状与色阶：
 *  · 地面区域 = 连续暗面 + 严格正圆边界 + **有方向、有独立生命周期的结构**
 *    （独立 CYCLE / 每代换位置 / 每格 temp·frame·fuel 状态机 / 按落地 y 排序）；
 *    不再是被《技能特效规范》§5.1 打回的「边界环 + 密度撒点」（LED 灯珠）。
 *  · 飞行体每条弹道一个形状，四件套沿用但不换色复用。
 *  · 同一只精英 / Boss 身上的技能美术**不许重复**（`ENEMY_SKILL_ART` 可校验）。
 *
 * 画法与硬规格照抄：整数格体素、1px 外轮廓、4~7px 方块、seeded、save/restore、
 * 严格正圆不压扁、视觉边界 == 判定边界、不做 hitstop。
 * 6 色全部取自 `docs/art-style.md` §3，0 个新色号，0 个新表字段。
 *
 * **全是 V 层**：不进 `GameState` / `SHARED_KEYS` / hash，不改判定半径与任何表。
 * 分派只靠绘制层已有的信息：飞行体 `owner === 'monster'` + `specId`、
 * 地面区域 `zone.source.owner === 'monster'` + `zone.source.id`、
 * burst 招式由 `castMonsterSkill` 推的同源 `s.skillFx` 视觉事件。
 */

export type EnemyBasePainter = Pick<CanvasRenderingContext2D,
  'globalAlpha' | 'fillStyle' | 'strokeStyle' | 'lineWidth' | 'fillRect' | 'strokeRect'>;
export type EnemyZonePainter = EnemyBasePainter & Pick<CanvasRenderingContext2D, 'save' | 'restore'>;
export type EnemyPainter = EnemyZonePainter & Pick<CanvasRenderingContext2D, 'translate' | 'rotate'>;

const C = Object.freeze({
  bone: '#e6e1cf',
  boneDark: '#9a9584',
  gold: '#a86f16',
  danger: '#ff5a5a',
  white: '#f4f9ff',
  outline: '#050a12',
});

/**
 * 元素色阶：色号与 `skill-fx.ts::ZONE_PALETTES` / `assets/combat/status.ts` 同源，
 * **0 个新色号**。视觉必须跟机制语义一致：
 *  · `tide_spear` 挂 `slow`（`STATUS[slow].element = demeter`）→ 霜序冷青；
 *  · `tide_pool` 落地生成 `poseidon` 区域、挂 `wet` → 沧溟蓝；
 *  · `fireball` / `tartarus_cinder` 等 `ares` 落地与 `tartarus_eruption` 的 `burn` → 兵燹暖橙。
 * 无元素的招式（缴械 / 沉默 / 石化 / 眩晕 / 易伤 / 敕令）才用上面的敌方档位 6 色板。
 */
const ELEMENT = Object.freeze({
  ares: ['#7c2d12', '#c2410c', '#fb923c', '#ffd166', '#fff3c4'] as const,
  poseidon: ['#172554', '#1e3a8a', '#60a5fa', '#bfdbfe', '#eff6ff'] as const,
  demeter: ['#164e63', '#0e7490', '#8be9fd', '#eaf8ff', '#ffffff'] as const,
});

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
/** seeded hash：与 `skill-fx.ts::hash` 同款，V 层允许超越函数。 */
function hash(n: number): number {
  const v = Math.sin(n * 12.9898 + 78.233) * 43758.5453;
  return v - Math.floor(v);
}

/** 一个体素方块：纯色 + 1px 外轮廓，只描外轮廓。 */
function px(g: EnemyBasePainter, x: number, y: number, w: number, h: number, color: string): void {
  g.fillStyle = color;
  g.fillRect(Math.round(x), Math.round(y), w, h);
  g.strokeStyle = C.outline;
  g.lineWidth = 1;
  g.strokeRect(Math.round(x) + 0.5, Math.round(y) + 0.5, w - 1, h - 1);
}

/** 纯色平面块（不描边）：连续暗面 / 环带用，避免「每格自带暗底亮芯」的灯珠感。 */
function flat(g: EnemyBasePainter, x: number, y: number, w: number, h: number,
  color: string, alpha: number): void {
  g.globalAlpha = alpha;
  g.fillStyle = color;
  g.fillRect(Math.round(x), Math.round(y), w, h);
}

/**
 * 连续 2px 步进方块环：按弧长动态分段，cell == step 才不留白。
 * 严格正圆、不压扁 y、无随机凹凸 / 半径抖动（规范 §5.4 #12 / §7 #6#7）。
 */
function ring(g: EnemyBasePainter, cx: number, cy: number, r: number, color: string, alpha: number): void {
  const step = 6;
  const n = Math.max(16, Math.round((2 * Math.PI * r) / step));
  for (let i = 0; i < n; i++) {
    const a = (2 * Math.PI * i) / n;
    g.globalAlpha = alpha;
    px(g, cx + r * Math.cos(a) - 2, cy + r * Math.sin(a) - 2, 6, 4, color);
  }
  g.globalAlpha = 1;
}

/** 连续暗面：12px 格拼一整片，严格 `d <= r`、不分格描边、不压扁 y。 */
function groundDisc(g: EnemyBasePainter, cx: number, cy: number, r: number,
  color: string, alpha: number): void {
  for (let dy = -r; dy <= r; dy += 12) {
    for (let dx = -r; dx <= r; dx += 12) {
      if (dx * dx + dy * dy > r * r) continue;
      flat(g, cx + dx - 6, cy + dy - 6, 12, 12, color, alpha);
    }
  }
  g.globalAlpha = 1;
}

/** 每格独立状态机：先量化成 6 帧，再映射 5 档明度（像素感来自数据结构，不是后期降采样）。 */
function cellState(col: number, row: number, t: number, uid: number): { temp: number; frame: number; fuel: number } {
  const off = hash(col * 12.9898 + row * 78.233 + uid);
  const cycle = 1.1 + off * 0.6;
  const gen = Math.floor((t + off * cycle) / cycle);
  const phase = ((t + off * cycle) % cycle) / cycle;
  const fuel = 0.4 + 0.6 * hash(gen * 31 + col * 7 + row * 13 + uid);
  const burn = Math.min(1, phase / Math.max(0.35, fuel));
  const temp = burn < 0.15 ? 4 : burn < 0.38 ? 3 : burn < 0.62 ? 2 : burn < 0.82 ? 1 : 0;
  return { temp, frame: Math.min(5, Math.floor(phase * 6)), fuel };
}

/** 落地影子：离地靠影子，不靠透视。 */
function shadow(g: EnemyBasePainter, x: number, y: number, w: number, alpha: number): void {
  flat(g, x - w / 2, y, w, 3, C.outline, alpha);
  g.globalAlpha = 1;
}

/* ============================================================ 星图技能同源画笔（v4） ============================================================
 * 参考 docs/design/starmap-skills.md §4.7 的 pixelfx 借鉴边界与 skill-fx.ts 的定稿原语：
 * 统一 draw 契约 / seeded 确定性 / palette ramp / acting timing / contact sheet 可借鉴，
 * additive glow、渐变、blur、ctx.arc、ImageData 不可搬。
 * 下面三个原语与 `skill-fx.ts::block/tierOf/pixelGlow` 同算法，形状仍由 12 招各自的函数给。
 */

/** 4px 方块抖动光晕：与 voxel.ts::drawPixelGlow 同算法，alpha×(1−d×0.75)，不用 rgba / 径向渐变。 */
function pixelGlow(g: EnemyBasePainter, x: number, y: number,
  rx: number, ry: number, color: string, alpha: number): void {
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
  g.globalAlpha = 1;
}

/** 暗底 + ramp[tier] 亮芯（上移 1px 露出右下暗边），与 skill-fx.ts::block 同源。 */
function fxBlock(g: EnemyBasePainter, x: number, y: number, size: number,
  ramp: EnemyRamp, tier: number, alpha: number): void {
  const cx = Math.round(x);
  const cy = Math.round(y);
  g.globalAlpha = clamp01(alpha * 0.8);
  g.fillStyle = ramp[0];
  g.fillRect(cx - (size >> 1) - 1, cy - (size >> 1) - 1, size + 1, size + 1);
  g.globalAlpha = clamp01(alpha);
  g.fillStyle = ramp[Math.min(4, Math.max(0, tier))] ?? ramp[2];
  g.fillRect(cx - (size >> 1), cy - (size >> 1) - 1, size, size);
  g.globalAlpha = 1;
}

/** 命中亮芯把 tier 抬一档，代替全局 hitstop（帧同步 24Hz 安全），与 skill-fx.ts::tierOf 同源。 */
function tierOf(spec: EnemyFxSpec, u: number, base: number): number {
  return Math.abs(u - spec.hitAt) < 0.07 ? Math.min(4, base + 1) : base;
}

export type EnemyRamp = readonly [string, string, string, string, string];

/** 敌方档位 5 档：全部取自 art-style.md §3 已确认色号，0 个新色号。 */
const TIER_RAMP: EnemyRamp = ['#050a12', '#a86f16', '#9a9584', '#e6e1cf', '#f4f9ff'];

export interface EnemyFxSpec {
  readonly ramp: EnemyRamp;
  /** 命中亮芯所在的进度 0..1（与 SkillFx.hitAt 同义）。 */
  readonly hitAt: number;
  readonly trail: number;
  /** 光晕 alpha 上限；遵守「去光污染」口径 ≤0.22。 */
  readonly glow: number;
}

/**
 * 12 招统一注册表：形状仍由各自的函数给，但**色阶、命中节奏、拖尾、光晕**由数据驱动，
 * 与 `skill-fx.ts::SKILL_FX_SPECS` 同一套纪律，不再每个函数各自硬编码参数。
 */
export const ENEMY_FX_SPECS: Readonly<Record<string, EnemyFxSpec>> = Object.freeze({
  // 300001
  sunder: { ramp: TIER_RAMP, hitAt: 0.30, trail: 3, glow: 0.20 },
  mage_fireball: { ramp: ELEMENT.ares, hitAt: 0.42, trail: 7, glow: 0.22 },
  // 300002
  mage_silence: { ramp: TIER_RAMP, hitAt: 0.38, trail: 7, glow: 0.20 },
  mage_petrify: { ramp: TIER_RAMP, hitAt: 0.34, trail: 3, glow: 0.18 },
  // 300003
  tartarus_eruption: { ramp: ELEMENT.ares, hitAt: 0.35, trail: 0, glow: 0.22 },
  tartarus_cinder: { ramp: ELEMENT.ares, hitAt: 0.42, trail: 7, glow: 0.22 },
  // 300004
  aegean_lash: { ramp: ELEMENT.demeter, hitAt: 0.30, trail: 8, glow: 0.20 },
  aegean_pool: { ramp: ELEMENT.poseidon, hitAt: 0.40, trail: 3, glow: 0.20 },
  // 900001
  vault_volley: { ramp: ELEMENT.ares, hitAt: 0.42, trail: 7, glow: 0.22 },
  vault_brand: { ramp: TIER_RAMP, hitAt: 0.30, trail: 0, glow: 0.18 },
  vault_quake: { ramp: TIER_RAMP, hitAt: 0.28, trail: 0, glow: 0.20 },
  vault_decree: { ramp: TIER_RAMP, hitAt: 0.36, trail: 3, glow: 0.18 },
});

/** 弹道 specId → 技能 id（一条弹道可能被多招共用，取首个注册项的光晕/色阶）。 */
const SHOT_TO_SKILL: Readonly<Record<string, string>> = Object.freeze({
  silence_orb: 'mage_silence',
  petrify_gaze: 'mage_petrify',
  vault_decree_orb: 'vault_decree',
  tide_spear: 'aegean_lash',
  tide_pool: 'aegean_pool',
  fireball: 'mage_fireball',
});

/** 统一「魔法感」层：低亮度方块抖动光晕 + 命中帧抬一档白芯。三个入口共用。 */
function paintMagicLayer(g: EnemyBasePainter, spec: EnemyFxSpec,
  x: number, y: number, u: number, fade: number, reach: number): void {
  const glow = spec.glow;
  pixelGlow(g, x, y, Math.min(28, reach * 0.30), Math.min(22, reach * 0.24),
    spec.ramp[3], glow * fade);
  const tier = tierOf(spec, u, 3);
  if (tier >= 4) {
    fxBlock(g, x, y, 6, spec.ramp, 4, fade);
    pixelGlow(g, x, y, 14, 11, spec.ramp[4], glow * fade * 0.8);
  }
}

/* ============================================================ 飞行体（6 条各一形） */

export interface EnemyShotView {
  readonly specId: string;
  readonly x: number;
  readonly y: number;
}

type ShotPainter = (g: EnemyPainter) => void;

/**
 * 禁魔弹：竖栅弹头 + 前端尖芯 + **7 段递减拖尾** + 落地影子。仅 `mage_silence`。
 * 保留「断栅」这个独特剪影，但按飞弹四件套给方向与离地感，不再读成一簇短棒。
 */
function shotSlat(g: EnemyPainter): void {
  // 拖尾在前：递减方块、横向 seeded 抖动，前粗后细，读得出飞行方向。
  for (let k = 1; k <= 7; k++) {
    const w = Math.max(3, 12 - k);
    px(g, -12 - k * 8, (hash(k * 17.7) - 0.5) * 6 - w / 2, w, w,
      k < 3 ? C.bone : (k < 5 ? C.boneDark : C.gold));
  }
  // 弹头：3 片错位竖栅 + 中间空断，仍是这一招的识别件。
  for (let i = 0; i < 3; i++) {
    const x = -6 + i * 8;
    const y = -13 + (i % 2) * 4 - (i === 1 ? 5 : 0);
    px(g, x, y, 6, i === 1 ? 20 : 26, i % 2 ? C.boneDark : C.bone);
    px(g, x + 6, y + 8, 5, 5, C.outline);
  }
  // 前端尖芯：飞弹的「头」，白芯最多 1 块。
  px(g, 18, -4, 6, 6, C.white);
  px(g, 12, -2, 5, 5, C.bone);
  shadow(g, 0, 16, 22, 0.30);
}

/** 灰化棱晶：5 层阶梯方块群、每层上下错 1px，不是竖栅也不是球。仅 `mage_petrify`。 */
function shotPrism(g: EnemyPainter): void {
  for (let layer = 0; layer < 5; layer++) {
    const w = 22 - layer * 4;
    const x = -2 - w / 2 + (layer % 2) * 2;
    const y = -14 + layer * 6;
    px(g, x, y, w, 5, layer % 2 ? C.boneDark : C.bone);
    if (layer === 0) px(g, x + 4, y - 3, 6, 3, C.gold);
  }
  for (let i = 0; i < 3; i++) px(g, -26 - i * 8, (i % 2) * 5, 4, 4, C.boneDark);
  px(g, 4, -16, 5, 5, C.white);
  shadow(g, 0, 18, 18, 0.30);
}

/** 暗金刻痕弹：4 段短横刻痕沿轴向 + 暗金边框。仅 `vault_decree`。 */
function shotDecree(g: EnemyPainter): void {
  px(g, -18, -10, 36, 20, C.gold);
  px(g, -16, -8, 32, 16, C.outline);
  for (let i = 0; i < 4; i++) {
    px(g, -12 + i * 4, -5 - (i % 2) * 2, 18 - i * 3, 4, i === 0 ? C.bone : C.gold);
  }
  px(g, 14, -4, 5, 5, C.white);
  for (let i = 0; i < 3; i++) px(g, -26 - i * 8, (i % 2) * 6, 5, 4, C.boneDark);
}

/** 长鞭链：8 段递减方块沿轴 + seeded 横向抖动。仅 `aegean_lash`（挂 slow → 霜序冷青）。 */
function shotLash(g: EnemyPainter): void {
  const R = ELEMENT.demeter;
  for (let k = 0; k < 8; k++) {
    const w = 10 - k;
    const jitter = (hash(k * 17.3) - 0.5) * 7 * (k / 8);
    px(g, 12 - k * 6, jitter - w / 2 - k * 0.5, Math.max(3, w), Math.max(3, w - 2),
      k < 2 ? R[2] : (k < 5 ? R[1] : R[0]));
  }
  px(g, 14, -4, 5, 5, R[3]);   // 亮芯；白档只在命中帧给 1 块
  shadow(g, 0, 14, 22, 0.28);
}

/** 水滴簇：三层同心（中心前移 2px，水版四件套）+ 3 颗上浮小泡。仅 `aegean_pool`（沧溟蓝）。 */
function shotDroplet(g: EnemyPainter): void {
  const R = ELEMENT.poseidon;
  px(g, -11, -9, 22, 18, R[0]);
  px(g, -9, -9, 18, 16, R[1]);
  px(g, -4, -8, 12, 11, R[2]);
  px(g, 1, -7, 5, 5, R[3]);
  for (let i = 0; i < 3; i++) px(g, -18 - i * 7, -6 - i * 5, 4, 4, R[2]);
  shadow(g, 0, 12, 20, 0.30);
}

/** 熔渣火团：三层同心 + 6 轮廓碎块 + 7 段递减拖尾。fireball 系 3 招共用（兵燹暖橙）。 */
function shotEmber(g: EnemyPainter): void {
  const R = ELEMENT.ares;
  for (let k = 1; k <= 7; k++) {
    const w = Math.max(3, 13 - k);
    px(g, -12 - k * 7, (hash(k * 9.1) - 0.5) * 5 - w / 2, w, w,
      k < 3 ? R[3] : (k < 5 ? R[2] : R[1]));
  }
  px(g, -11, -10, 22, 20, R[0]);
  px(g, -9, -11, 18, 18, R[1]);
  px(g, -6, -13, 12, 11, R[2]);
  px(g, -2, -15, 5, 5, R[4]);
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    px(g, Math.cos(a) * 14 - 2, Math.sin(a) * 14 - 2, 5, 5, i % 2 ? R[2] : R[3]);
  }
  shadow(g, 0, 16, 22, 0.30);
}

/** 只有精英 / Boss 技能弹道入表；普通怪普攻弹道一律不进。 */
export const ENEMY_SHOTS: Readonly<Record<string, ShotPainter>> = Object.freeze({
  silence_orb: shotSlat,
  petrify_gaze: shotPrism,
  vault_decree_orb: shotDecree,
  tide_spear: shotLash,
  tide_pool: shotDroplet,
  fireball: shotEmber,
});

export function enemyShotSpec(specId: string): ShotPainter | undefined {
  return ENEMY_SHOTS[specId];
}

/** 按 `specId` 画敌方技能飞行体；调用方负责先判 `owner === 'monster'`。 */
export function paintEnemyShot(g: EnemyPainter, p: EnemyShotView, angle: number): void {
  const paint = ENEMY_SHOTS[p.specId];
  if (paint === undefined) return;
  const spec = ENEMY_FX_SPECS[SHOT_TO_SKILL[p.specId] ?? ''] ?? ENEMY_FX_SPECS.mage_silence!;
  g.save();
  try {
    // 光晕在旋转坐标系之外，用绝对坐标画才不会被弹道朝向带歪。
    // 与 drawOrb 的 22×17 低亮光晕同量级（α≤0.22），弹头才像「发着光」而不是硬方块。
    paintMagicLayer(g, spec, p.x, p.y, -1, 1, 60);
    g.translate(Math.round(p.x), Math.round(p.y));
    g.rotate(angle);
    g.globalAlpha = 1;
    paint(g);
  } finally {
    g.restore();
  }
}

/* ============================================================ 地面区域（2 类，各有结构） */

export interface EnemyZoneView {
  readonly uid: number;
  readonly x: number;
  readonly y: number;
  readonly radius: number;
  readonly life: number;
  readonly max: number;
  /** `GameState.zones[].source.id`，即弹道 id。 */
  readonly sourceId?: string;
}

type ZonePainter = (g: EnemyZonePainter, zone: EnemyZoneView, t: number) => void;

/**
 * 熔渣场（fireball 系落地）：连续熔面 + 严格边界 + **30 簇上窜熔渣**。
 * 每簇独立 CYCLE=1.35s、每代换位置、破碎错位小块簇（每层 2~3 块、上下错 1px）、
 * 宽度用 `p*(0.55+0.45*p)` 纯算术收窄、每格独立 temp/frame/fuel、按落地 y 排序。
 * 不撒点、不铺灯珠、不压扁 y；随机数只影响明暗与位置，不影响是否出现。
 */
function zoneEmberField(g: EnemyZonePainter, zone: EnemyZoneView, t: number): void {
  const R = ELEMENT.ares;
  const fade = clamp01(zone.life / Math.max(0.001, zone.max * 0.35));
  const r = zone.radius;
  groundDisc(g, zone.x, zone.y, r, R[0], fade * 0.30);
  // 三圈从外到内渐亮的连续环带（块首尾相接，不是密度撒点）
  for (let layer = 0; layer < 3; layer++) {
    const rr = r - 8 - layer * (r / 4);
    const n = Math.max(20, Math.round((2 * Math.PI * rr) / 8));
    for (let i = 0; i < n; i++) {
      const a = (2 * Math.PI * i) / n;
      flat(g, zone.x + rr * Math.cos(a) - 3, zone.y + rr * Math.sin(a) - 3, 6, 6,
        layer === 0 ? R[2] : R[1], fade * (0.20 + layer * 0.07));
    }
  }
  ring(g, zone.x, zone.y, r - 2, R[3], fade * 0.85);

  // 30 簇熔渣：先收集再按 y 排序，远的先画、近的遮挡远的。
  const clusters: Array<{ x: number; y: number; seed: number }> = [];
  for (let k = 0; k < 30; k++) {
    const seed = hash(k * 31.7 + zone.uid);
    const cycle = 1.35 + seed * 0.5;
    const gen = Math.floor((t + seed * cycle) / cycle);
    const gs = hash(gen * 13 + k * 7 + zone.uid);
    const a = gs * Math.PI * 2;
    const rad = Math.sqrt(hash(gen * 29 + k * 11 + zone.uid)) * (r - 12);
    clusters.push({
      x: zone.x + Math.cos(a) * rad,
      y: zone.y + Math.sin(a) * rad,
      seed: k * 17 + gen,
    });
  }
  clusters.sort((p, q) => p.y - q.y);
  for (const cl of clusters) {
    const phase = ((t + hash(cl.seed) * 1.35) % 1.35) / 1.35;
    // 出生 0–0.18 / 旺盛 0.18–0.62 摇摆 / 熄灭 0.62–1 收缩上飘
    const grow = phase < 0.18 ? phase / 0.18 : phase > 0.62 ? Math.max(0, (1 - phase) / 0.38) : 1;
    if (grow <= 0.02) continue;
    const sway = (hash(cl.seed * 3 + Math.floor(t * 4)) - 0.5) * 4;
    const st = cellState(Math.round(cl.x / 8), Math.round(cl.y / 8), t, zone.uid);
    for (let layer = 0; layer < 4; layer++) {
      const p = (layer + 1) / 4;
      const w = (10 - layer * 2) * (p * (0.55 + 0.45 * p)) * grow;
      const yy = cl.y - layer * 5 - (1 - grow) * 8 + (st.frame % 2);
      for (let j = 0; j < 2 + (layer % 2); j++) {
        const xx = cl.x + (j - 0.5) * 4 + sway + (layer % 2) * 2;
        // 每格独立温度档直接映射兵燹 5 档色阶（暗红→橙→亮橙→金→白芯）。
        const color = R[st.temp] ?? R[2];
        g.globalAlpha = fade * grow * (0.95 - layer * 0.12);
        px(g, xx - w / 2, yy - 2, Math.max(3, Math.round(w)), 4, color);
      }
    }
    if (st.temp === 4) px(g, cl.x - 2, cl.y - 20 - (st.frame % 3), 5, 5, R[4]);
  }
  shadow(g, zone.x, zone.y + r - 4, 40, fade * 0.30);
  g.globalAlpha = 1;
}

/**
 * 涌泉盆（tide_pool 落地）：连续水面 + 边界 + **24 簇上浮气泡**。
 * 水面是 3 层连续环带（不是散点），气泡每层 2~3 个错位小块、顶层分叉、独立生命周期。
 */
function zoneTideBasin(g: EnemyZonePainter, zone: EnemyZoneView, t: number): void {
  const R = ELEMENT.poseidon;
  const fade = clamp01(zone.life / Math.max(0.001, zone.max * 0.35));
  const r = zone.radius;
  groundDisc(g, zone.x, zone.y, r, R[0], fade * 0.32);
  for (let layer = 0; layer < 3; layer++) {
    const rr = r - 6 - layer * (r / 3.5);
    const n = Math.max(20, Math.round((2 * Math.PI * rr) / 7));
    for (let i = 0; i < n; i++) {
      const a = (2 * Math.PI * i) / n;
      flat(g, zone.x + rr * Math.cos(a) - 3, zone.y + rr * Math.sin(a) - 2, 6, 4,
        layer === 0 ? R[2] : R[1], fade * (0.22 + layer * 0.08));
    }
  }
  ring(g, zone.x, zone.y, r - 2, R[3], fade * 0.80);

  const bubbles: Array<{ x: number; y: number; seed: number; phase: number }> = [];
  for (let k = 0; k < 24; k++) {
    const seed = hash(k * 19.3 + zone.uid);
    const cycle = 1.1 + seed * 0.6;
    const gen = Math.floor((t + seed * cycle) / cycle);
    const gs = hash(gen * 41 + k * 5 + zone.uid);
    const a = gs * Math.PI * 2;
    const rad = Math.sqrt(hash(gen * 53 + k * 3 + zone.uid)) * (r - 10);
    const phase = ((t + seed * cycle) % cycle) / cycle;
    bubbles.push({
      x: zone.x + Math.cos(a) * rad,
      y: zone.y + Math.sin(a) * rad,
      seed: k * 23 + gen,
      phase,
    });
  }
  bubbles.sort((p, q) => p.y - q.y);
  for (const b of bubbles) {
    const grow = b.phase < 0.18 ? b.phase / 0.18 : b.phase > 0.7 ? Math.max(0, (1 - b.phase) / 0.3) : 1;
    if (grow <= 0.02) continue;
    const lift = b.phase * 14;
    const sway = (hash(b.seed * 7 + Math.floor(t * 3)) - 0.5) * 3;
    for (let layer = 0; layer < 3; layer++) {
      const w = (8 - layer * 2) * grow;
      for (let j = 0; j < 2 + (layer % 2); j++) {
        g.globalAlpha = fade * grow * (0.9 - layer * 0.15);
        px(g, b.x + (j - 0.5) * 4 + sway + layer - 2, b.y - lift - layer * 4,
          Math.max(3, Math.round(w)), 4, layer === 0 ? R[3] : (layer === 1 ? R[2] : R[1]));
      }
    }
    if (b.phase > 0.4 && b.phase < 0.55) px(g, b.x - 2, b.y - lift - 14, 4, 4, R[4]);
  }
  shadow(g, zone.x, zone.y + r - 4, 36, fade * 0.30);
  g.globalAlpha = 1;
}

const ZONE_ART: Readonly<Record<string, ZonePainter>> = Object.freeze({
  fireball: zoneEmberField,
  tide_pool: zoneTideBasin,
});

/** `paintZoneFx` 的敌方分派入口；`paintEnemyCrustZone` 是兼容旧调用的别名。 */
export function paintEnemyZone(g: EnemyZonePainter, zone: EnemyZoneView, t: number): void {
  g.save();
  try {
    (ZONE_ART[zone.sourceId ?? ''] ?? zoneEmberField)(g, zone, t);
    const skill = zone.sourceId === 'tide_pool' ? 'aegean_pool' : 'mage_fireball';
    const spec = ENEMY_FX_SPECS[skill]!;
    const fade = clamp01(zone.life / Math.max(0.001, zone.max * 0.35));
    const u = clamp01(1 - zone.life / Math.max(0.001, zone.max));
    // 区域核心的低亮度光晕 + 命中档白芯，与星图技能同一套节奏。
    paintMagicLayer(g, spec, zone.x, zone.y - 8, u, fade, zone.radius);
  } finally {
    g.restore();
  }
}
export const paintEnemyCrustZone = paintEnemyZone;

/* ============================================================ burst 招式（4 条各一形） */

export interface EnemyBurstView {
  readonly kind: string;
  readonly x: number;
  readonly y: number;
  readonly angle: number;
  readonly reach: number;
  readonly life: number;
  readonly max: number;
}

type BurstPainter = (g: EnemyZonePainter, fx: EnemyBurstView, u: number, fade: number) => void;

/**
 * 短楔裂痕（sunder）：3 段斜列楔子 + 正圆内短裂痕。
 * burst 伤害是起手一次性结算，形状**不随时间推进**，只做两段式亮度与淡出。
 */
function burstCleave(g: EnemyZonePainter, fx: EnemyBurstView, _u: number, fade: number): void {
  const { x: cx, y: cy, reach: r } = fx;
  groundDisc(g, cx, cy, r, C.gold, fade * 0.24);
  ring(g, cx, cy, r - 2, C.danger, fade * 0.80);
  for (let i = 0; i < 5; i++) {
    const t = i / 4;
    const s = 1 - 0.45 * t;
    px(g, cx - r * 0.45 + t * r * 0.8, cy - r * 0.4 + t * r * 0.7,
      Math.round(22 * s), Math.round(16 * s), i >= 3 ? C.bone : C.outline);
    px(g, cx - r * 0.45 + t * r * 0.8 + 3, cy - r * 0.4 + t * r * 0.7 - 2,
      Math.round(12 * s), 5, i % 2 ? C.boneDark : C.gold);
  }
  for (let i = 0; i < 10; i++) {
    const x = cx - r * 0.4 + i * (r * 0.09);
    const y = cy + r * 0.24 + (i % 2) * 8;
    if ((x - cx) * (x - cx) + (y - cy) * (y - cy) <= (r - 8) * (r - 8)) {
      px(g, x, y, 6, 5, i % 3 === 0 ? C.bone : C.boneDark);
    }
  }
  px(g, cx + r * 0.35, cy + r * 0.3, 6, 6, C.white);
  px(g, cx - r * 0.42, cy - r * 0.36, 5, 5, C.white);
}

/** 炉心熔池（tartarus_eruption）：连续熔面 + 8 簇静止上窜块（换相，不推进）。 */
function burstEruption(g: EnemyZonePainter, fx: EnemyBurstView, u: number, fade: number): void {
  const R = ELEMENT.ares;   // 挂 burn（兵燹）
  const { x: cx, y: cy, reach: r } = fx;
  groundDisc(g, cx, cy, r, R[0], fade * 0.32);
  ring(g, cx, cy, r - 2, R[3], fade * 0.85);
  const phase = Math.floor(u * 6);
  for (let i = 0; i < 8; i++) {
    const a = (2 * Math.PI * i) / 8;
    const rr = r * 0.62;
    const bx = cx + Math.cos(a) * rr;
    const by = cy + Math.sin(a) * rr;
    for (let layer = 0; layer < 3; layer++) {
      const w = 9 - layer * 2;
      const jitter = (hash(i * 13 + phase * 7 + layer) - 0.5) * 4;
      px(g, bx + jitter - w / 2, by - layer * 5 - (phase % 3), w, 4,
        layer === 0 ? R[3] : (layer === 1 ? R[2] : R[1]));
    }
  }
  // 中心熔芯：三层同心缩小版，中心逐层上移 2px
  for (let layer = 0; layer < 3; layer++) {
    const w = 24 - layer * 7;
    px(g, cx - w / 2, cy - w / 2 - layer * 2, w, w, layer === 0 ? R[0] : (layer === 1 ? R[1] : R[2]));
  }
  px(g, cx - 2, cy - 12, 5, 5, R[4]);
}

/** 震落阶梯（vault_quake）：同心阶梯方块 + 8 向短裂，静态兑现。 */
function burstQuake(g: EnemyZonePainter, fx: EnemyBurstView, _u: number, fade: number): void {
  const { x: cx, y: cy, reach: r } = fx;
  groundDisc(g, cx, cy, r, C.outline, fade * 0.30);
  ring(g, cx, cy, r - 2, C.danger, fade * 0.85);
  // 3 圈**按弧长分段的 6px 断续方块环**：范围由边界环表达，
  // 内部不再把 reach 当成方块边长画巨型方框（会盖住角色与判定信息）。
  for (let layer = 0; layer < 3; layer++) {
    const rr = r * (0.78 - layer * 0.24);
    const n = Math.max(16, Math.min(64, Math.round((2 * Math.PI * rr) / 10)));
    for (let i = 0; i < n; i++) {
      const a = (2 * Math.PI * i) / n + layer * 0.12;
      px(g, cx + rr * Math.cos(a) - 3, cy + rr * Math.sin(a) - 3, 6, 6,
        layer === 0 ? C.gold : (layer === 1 ? C.boneDark : C.bone));
    }
  }
  for (let i = 0; i < 8; i++) {
    const a = (2 * Math.PI * i) / 8;
    for (let k = 0; k < 3; k++) {
      const rr = r * 0.42 + k * (r * 0.22);
      px(g, cx + Math.cos(a) * rr - 3, cy + Math.sin(a) * rr - 3, 7, 6,
        k === 0 ? C.bone : (k === 1 ? C.boneDark : C.gold));
    }
  }
  px(g, cx - 3, cy - 3, 6, 6, C.white);
}

/** 烙印方印（vault_brand）：4 段横刻痕 + 中心三层方印 + 危险边框。 */
function burstBrand(g: EnemyZonePainter, fx: EnemyBurstView, u: number, fade: number): void {
  const { x: cx, y: cy, reach: r } = fx;
  groundDisc(g, cx, cy, r, C.outline, fade * 0.22);
  ring(g, cx, cy, r - 2, C.danger, fade * 0.80);
  const lit = Math.min(4, Math.floor(u * 5) + 1);
  // 4 组**短**横刻（24~36px）分布在圆内四处，不再横贯整个判定圈。
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 2 + 0.35;
    const rr = r * 0.55;
    const bx = cx + Math.cos(a) * rr;
    const by = cy + Math.sin(a) * rr;
    const w = 36 - i * 4;
    px(g, bx - w / 2, by, w, 6, i < lit ? C.gold : C.boneDark);
    if (i < lit) px(g, bx + w / 2 - 6, by, 6, 6, C.bone);
    // 刻痕周围的印屑：小块、错位、不连成横条
    for (let k = 0; k < 3; k++) {
      px(g, bx - w / 2 + k * 8, by + 9 + (k % 2) * 5, 5, 4,
        k === 1 ? C.boneDark : C.gold);
    }
  }
  for (let layer = 0; layer < 3; layer++) {
    const w = 26 - layer * 8;
    px(g, cx - w / 2, cy - w / 2 - layer * 2, w, w,
      layer === 0 ? C.danger : (layer === 1 ? C.gold : C.bone));
  }
  px(g, cx - 2, cy - 10, 5, 5, C.white);
}

const BURST_ART: Readonly<Record<string, BurstPainter>> = Object.freeze({
  sunder: burstCleave,
  tartarus_eruption: burstEruption,
  vault_quake: burstQuake,
  vault_brand: burstBrand,
});

export function isEnemyBurstFx(kind: string): boolean {
  return Object.prototype.hasOwnProperty.call(BURST_ART, kind);
}

/** `drawSkillFx` 的敌方分派入口；`reach` 来自 `monster_skill.range`（表值）。 */
export function paintEnemyBurst(g: EnemyZonePainter, fx: EnemyBurstView, u: number, fade: number): void {
  const paint = BURST_ART[fx.kind];
  if (paint === undefined) return;
  g.save();
  try {
    paint(g, fx, u, fade);
    // 命中帧抬一档白芯 + 方块抖动光晕：与星图技能同款「魔法感」，不做 hitstop。
    paintMagicLayer(g, ENEMY_FX_SPECS[fx.kind] ?? ENEMY_FX_SPECS.sunder!,
      fx.x, fx.y, u, fade, fx.reach);
  } finally {
    g.restore();
  }
}

/* ============================================================ 同怪不重复注册表 */

/**
 * 12 条技能的美术分派总表。`zone` / `shot` 是形状键，同一 `owner` 下不得重复。
 * `fireball` 的三招分别在 300001 / 300003 / 900001 身上，绘制层只有 specId，
 * 所以共用 `shot:ember`，但不违反「同一只怪身上不重复」。
 */
export const ENEMY_SKILL_ART = Object.freeze({
  // 300001 执盾百夫长
  sunder: { owner: '300001', shot: '', zone: '', burst: 'cleave' },
  mage_fireball: { owner: '300001', shot: 'ember', zone: 'emberField', burst: '' },
  // 300002 回廊祭司
  mage_silence: { owner: '300002', shot: 'slat', zone: '', burst: '' },
  mage_petrify: { owner: '300002', shot: 'prism', zone: '', burst: '' },
  // 300003 铸炉巨像
  tartarus_eruption: { owner: '300003', shot: '', zone: '', burst: 'eruption' },
  tartarus_cinder: { owner: '300003', shot: 'ember', zone: 'emberField', burst: '' },
  // 300004 潮汐司钥
  aegean_lash: { owner: '300004', shot: 'lash', zone: '', burst: '' },
  aegean_pool: { owner: '300004', shot: 'droplet', zone: 'tideBasin', burst: '' },
  // 900001 奥林匹斯守库者
  vault_volley: { owner: '900001', shot: 'ember', zone: 'emberField', burst: '' },
  vault_brand: { owner: '900001', shot: '', zone: '', burst: 'brand' },
  vault_quake: { owner: '900001', shot: '', zone: '', burst: 'quake' },
  vault_decree: { owner: '900001', shot: 'decree', zone: '', burst: '' },
} as const);

/** 同怪不重复：返回冲突描述数组，空 = 通过。供接触表 / 单测 / 启动自检调用。 */
export function enemyArtConflicts(): string[] {
  const seen = new Map<string, Set<string>>();
  const bad: string[] = [];
  for (const [id, art] of Object.entries(ENEMY_SKILL_ART)) {
    const key = `${art.shot}|${art.zone}|${art.burst}`;
    const set = seen.get(art.owner) ?? new Set<string>();
    if (set.has(key)) bad.push(`${art.owner} 的技能 ${id} 与其它技能美术重复`);
    set.add(key);
    seen.set(art.owner, set);
  }
  return bad;
}
