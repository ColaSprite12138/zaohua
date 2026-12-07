/**
 * 敌方技能专属美术（精英 / Boss）—— 提案 `docs/design/forgeax-敌方技能美术风格提案.md` v1。
 *
 * 与玩家技能的三条权能色阶、18 种 `FxShape` **完全分家**：
 * 画法与硬规格照抄（整数格体素、1px 外轮廓、4~7px 方块、seeded、save/restore），
 * 形状与色阶另起炉灶。6 色全部取自 `docs/art-style.md` §3，0 个新色号。
 *
 * **全是 V 层**：不进 `GameState` / `SHARED_KEYS` / hash，不改判定半径与任何表。
 * 分派只靠绘制层已有的信息：飞行体 `owner === 'monster'` + `specId`，
 * 地面区域 `zone.source.owner === 'monster'`。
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

/**
 * 连续 2px 步进方块环：按弧长动态分段，cell == step 才不留白。
 * 严格正圆、不压扁 y、无随机凹凸 / 半径抖动（规范 §5.4 #12 / §7 #6#7）。
 */
function ring(g: EnemyBasePainter, cx: number, cy: number, r: number, color: string, alpha: number): void {
  const step = 6;
  const n = Math.max(16, Math.round((2 * Math.PI * r) / step));
  g.globalAlpha = alpha;
  for (let i = 0; i < n; i++) {
    const a = (2 * Math.PI * i) / n;
    px(g, cx + r * Math.cos(a) - 2, cy + r * Math.sin(a) - 2, 6, 4, color);
  }
  g.globalAlpha = 1;
}

/* ------------------------------------------------------------ 飞行体 */

export type EnemyShotShape = 'slat' | 'tether' | 'crustShot';

export interface EnemyShotSpec {
  readonly shape: EnemyShotShape;
  /** `slat` 的竖片数，同原语不同技能只改这一项。 */
  readonly slats: number;
  /** Boss 档位暗金，不加新色相。 */
  readonly gold: boolean;
}

/** 只有精英 / Boss 技能弹道入表；普通怪普攻弹道一律不进（它们只保留普通攻击）。 */
export const ENEMY_SHOTS: Readonly<Record<string, EnemyShotSpec>> = Object.freeze({
  silence_orb: { shape: 'slat', slats: 3, gold: false },
  petrify_gaze: { shape: 'slat', slats: 4, gold: false },
  vault_decree_orb: { shape: 'slat', slats: 5, gold: true },
  tide_spear: { shape: 'tether', slats: 0, gold: false },
  tide_pool: { shape: 'crustShot', slats: 0, gold: false },
  fireball: { shape: 'crustShot', slats: 0, gold: false },
});

export function enemyShotSpec(specId: string): EnemyShotSpec | undefined {
  return ENEMY_SHOTS[specId];
}

export interface EnemyShotView {
  readonly specId: string;
  readonly x: number;
  readonly y: number;
}

/** `slat`：错位竖栅 + 中间空断；拖尾是尾随碎片，不是水滴、不是球、不是箭。 */
function slat(g: EnemyPainter, spec: EnemyShotSpec): void {
  const n = spec.slats;
  for (let i = 0; i < n; i++) {
    const x = -20 + i * 14;
    const y = -16 + (i % 2) * 8 - (i === 1 ? 6 : 0);
    const h = i === 1 ? 20 : 28;
    px(g, x, y, 6, h, spec.gold ? C.gold : (i % 2 ? C.boneDark : C.bone));
    px(g, x + 6, y + 8, 6, 6, C.boneDark);
  }
  for (let i = 0; i < 3; i++) {
    px(g, -36 - i * 10, 10 + (i % 2) * 6, 5 - i, 5 - i, C.boneDark);
  }
  px(g, 24, -18, 6, 6, C.white);
}

/** `tether` 飞行段：命中端短块群 + 中间断续点表示因果，不是连线。 */
function tetherShot(g: EnemyPainter): void {
  for (let layer = 0; layer < 3; layer++) {
    const w = 18 - layer * 5;
    px(g, 6 - w / 2, -w / 2 - layer * 2, w, w, layer === 0 ? C.outline : (layer === 1 ? C.bone : C.boneDark));
  }
  px(g, 3, -5, 5, 5, C.white);
  for (let i = 0; i < 3; i++) px(g, -12 - i * 12, (i % 2) * 6 - 2, 6, 6, i === 2 ? C.bone : C.gold);
}

/** `crust` 紧凑壳片：落地后由 `paintEnemyCrustZone` 接手，不画范围圈。 */
function crustShot(g: EnemyPainter): void {
  px(g, -10, -9, 20, 18, C.outline);
  px(g, -8, -9, 16, 16, C.boneDark);
  px(g, -5, -11, 11, 11, C.bone);
  px(g, -2, -13, 5, 5, C.white);
  for (let i = 0; i < 4; i++) {
    const a = (i / 4) * Math.PI * 2;
    px(g, Math.cos(a) * 14 - 2, Math.sin(a) * 14 - 2, 5, 5, C.boneDark);
  }
  for (let i = 0; i < 3; i++) px(g, -22 - i * 9, (i % 2) * 6 - 2, 5 - i, 5 - i, C.boneDark);
}

/** 按 `specId` 画敌方技能飞行体；调用方负责先判 `owner === 'monster'`。 */
export function paintEnemyShot(g: EnemyPainter, p: EnemyShotView, angle: number): void {
  const spec = ENEMY_SHOTS[p.specId];
  if (spec === undefined) return;
  g.save();
  try {
    g.translate(Math.round(p.x), Math.round(p.y));
    g.rotate(angle);
    g.globalAlpha = 1;
    if (spec.shape === 'slat') slat(g, spec);
    else if (spec.shape === 'tether') tetherShot(g);
    else crustShot(g);
  } finally {
    g.restore();
  }
}

/* ------------------------------------------------------------ 地面区域 */

export interface EnemyZoneView {
  readonly uid: number;
  readonly x: number;
  readonly y: number;
  readonly radius: number;
  readonly life: number;
  readonly max: number;
}

/**
 * `crust` 有向裂纹壳界：连续正圆边界 + 从边界向内生长的径向裂纹。
 * 内部不撒点、无火苗、无逐格状态机；焦痕是严格 `d <= r` 的连续暗面。
 * 每 1.35s 换一代裂纹 seed（V 层现算），不写 `S`。
 */
export function paintEnemyCrustZone(g: EnemyZonePainter, zone: EnemyZoneView, t: number): void {
  g.save();
  try {
    const fade = clamp01(zone.life / Math.max(0.001, zone.max * 0.35));
    const r = zone.radius;
    const gen = Math.floor((t + zone.uid * 0.37) / 1.35);

    // ① 焦痕：12px 格拼连续暗面，严格正圆、不分格描边、不压扁 y
    for (let dy = -r; dy <= r; dy += 12) {
      for (let dx = -r; dx <= r; dx += 12) {
        if (Math.sqrt(dx * dx + dy * dy) > r) continue;
        g.globalAlpha = fade * 0.30;
        g.fillStyle = C.outline;
        g.fillRect(Math.round(zone.x + dx) - 6, Math.round(zone.y + dy) - 6, 12, 12);
      }
    }
    // ② 危险边界：rr = r−2 连续等半径方块环
    ring(g, zone.x, zone.y, r - 2, C.danger, fade * 0.85);
    // ③ 径向裂纹：每条 4 段、尺寸递减、破碎错位，只沿半径不长成火苗
    const n = 8 + (zone.uid % 3) * 2;
    for (let k = 0; k < n; k++) {
      const a = (2 * Math.PI * k) / n + (hash(zone.uid * 7 + gen) - 0.5) * 0.12;
      for (let j = 0; j < 5; j++) {
        // 段间距 ≈ 块宽，读成「有向裂纹」而不是一圈撒点。
        const rr = r - 8 - j * 7;
        if (rr <= 0) continue;
        const jitter = (hash(zone.uid * 31 + gen * 13 + k * 5 + j) - 0.5) * 2;
        const size = 6 - Math.min(j, 2);
        g.globalAlpha = fade * (0.9 - j * 0.15);
        px(g,
          zone.x + rr * Math.cos(a) - size / 2 + jitter,
          zone.y + rr * Math.sin(a) - size / 2 - (j % 2) * 3,
          size, size,
          j === 0 ? C.bone : (j === 1 ? C.boneDark : C.gold));
      }
    }
  } finally {
    g.restore();
  }
}

/* ------------------------------------------------------------ 后续接入用（本版不接运行时） */

/**
 * `cleave` 斜列楔子：4 条 `burst` 招式在绘制层没有技能来源，本版先不挂运行时，
 * 函数落地供接触表与下一步接入；调用方须自己保证 `radius` 来自表值。
 */
export function paintEnemyCleave(
  g: EnemyZonePainter, cx: number, cy: number, radius: number, u: number,
): void {
  g.save();
  try {
    const fade = 1 - clamp01((u - 0.45) / 0.55);
    ring(g, cx, cy, radius, C.danger, fade * 0.85);
    const n = 5;
    for (let i = 0; i < n; i++) {
      const t = i / (n - 1);
      const s = 1 - 0.55 * t;
      px(g, cx - 40 + t * 76, cy - 34 + t * 62, Math.round(18 * s), Math.round(14 * s),
        i === n - 1 ? C.bone : (i % 2 ? C.boneDark : C.bone));
      if (i === n - 1) px(g, cx + 40, cy + 30, 5, 5, C.white);
    }
    for (let i = 0; i < 6; i++) {
      const x = cx - 20 + i * 9;
      const y = cy + 14 + (i % 2) * 7;
      if (Math.sqrt((x - cx) ** 2 + (y - cy) ** 2) <= radius - 8) {
        g.globalAlpha = fade;
        px(g, x, y, 6, 5, C.gold);
      }
    }
  } finally {
    g.restore();
  }
}

/** `tally` 四段刻痕：档位提示，绝不画成收缩预警环。 */
export function paintEnemyTally(g: EnemyZonePainter, cx: number, cy: number, lit: number): void {
  g.save();
  try {
    g.globalAlpha = 1;
    for (let i = 0; i < 4; i++) {
      const y = cy - 30 + i * 16;
      px(g, cx - 40, y, 80 - i * 14, 6, i < lit ? C.gold : C.boneDark);
      if (i < lit) px(g, cx + 34 - i * 14, y, 6, 6, C.bone);
    }
  } finally {
    g.restore();
  }
}
