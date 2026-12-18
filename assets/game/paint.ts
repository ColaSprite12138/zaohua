/**
 * Voxel painter for the 2.5D scene. Drawn into a CanvasTexture (Engine pixels).
 *
 * Style contract (see `docs/art-style.md`): every entity is a baked voxel model
 * from `voxel.ts`, every UI plate is a hard rectangle, and nothing is drawn with
 * a gradient, a rounded corner or a soft ellipse. Feedback rings and shadows are
 * dithered 2px blocks so they belong to the same grid as the models.
 *
 * Bodies are never slid across the floor as a single billboard: each one picks
 * a FACING (front / back + mirror) from its heading and a WALK POSE from the
 * distance it actually covered, and its weapon rides a real arm limb swung
 * around the shoulder joint. `paint()` reads those facts, it never invents them.
 */

import { paintZeus } from './zeus-paint.ts';
import { damagePopStyle } from '../combat/effects.ts';
import {
  activeAmmo,
  activeWeapon,
  BODY_LIFT,
  dropLabelName,
  dropLabelRect,
  dropFlightPose,
  MINIMAP,
  MONSTER_SWING_TIME,
  PLAYER_ATTACK_CD,
  PLAYER_DODGE_CD,
  PLAYER_SWING_TIME,
  PORTAL_GUIDE_SECONDS,
  PORTAL_RADIUS,
  PORTAL_STAGE_COUNT,
  projectileProfile,
  SKILL_SLOTS,
  VIEW_H,
  VIEW_W,
  countConsumable,
  durabilityMaxOf,
  durabilityOf,
  POTION_HP_ID,
  POTION_MP_ID,
  POTION_HP_HEAL, POTION_HP_SECONDS,
  POTION_MANA, POTION_SECONDS,
  skillDef,
  statusDef,
  destructibleDef,
  zonesOf,
  zoneAt,
  zoneIndexAt,
  zoneRect,
  // 视野（2026-11-19 第四版）：`fogFieldFor` 是格子级可见度场（贴墙 + 渐变），
  // `inSight` 只用于技能特效 / 弹道的粗剔 —— 地形不剔，只压暗。
  fogFieldFor,
  FOG_MAX_SHADE,
  FOG_TEXEL,
  inSight,
  type StatusId,
  type DestructibleObj,
  type Drop,
  type GameState,
  type Player,
  type Portal,
  type Skeleton,
} from './simulation.ts';
import { SKILL_KEYS, keyLabel } from '../shared/constants.ts';
import { nextPortalOpeningIn } from '../combat/extraction.ts';
import { portalScheduleOn } from '../combat/state.ts';
import { passiveRow, skillBreakdown } from '../combat/skills.ts';
import { playerVisionRadius, repairTimeMul } from '../combat/passives.ts';
import { lineOfSight } from '../combat/fog.ts';
import { weaponSpec } from '../combat/attack-spec.ts';
import { energyOf } from '../combat/staff-energy.ts';
import type { Projectile } from '../combat/projectiles.ts';
import type { PassiveRow } from '../resource/generated/passive.ts';
import { consumable } from '../resource/generated/consumable.ts';
import {
  isBrandedFx, paintSkillFx, paintZoneFx, paintCastTelegraph, paintConeTelegraph,
  paintSurgeTelegraph, paintCageTelegraph, paintTidalTelegraph,
  paintZeusCircleTelegraph, paintZeusCorridorTelegraph,
} from './skill-fx.ts';
import { enemyShotSpec, paintEnemyShot } from './enemy-fx.ts';

import { itemArtKey, itemDef } from '../meta/inventory.ts';
import {
  atlasReady,
  drawAtlasProp,
  drawAtlasTile,
  drawAtlasWallTop,
  loadAtlas,
  propFootprint,
} from './atlas.ts';
import { drawPassiveIcon, loadPassiveIcons } from './passive-icon-atlas.ts';
import { drawSkillIcon, hasSkillIcon, loadSkillIcons } from './skill-icon-atlas.ts';
import { drawStatusIconBitmap, hasStatusIcon, loadStatusIcons } from './status-icon-atlas.ts';
import { drawCollectibleIcon, hasCollectibleIcon, loadCollectibleAtlas } from './collectible-atlas.ts';
import {
  ACCENTS,
  CORPSE,
  KNIGHT,
  KNIGHT_BY_WEAPON,
  KNIGHT_ARM,
  KNIGHT_FIST,
  bodyPoseOf,
  projectedGrip,
  type WeaponKind,
  KNIGHT_DOWN,
  PORTAL_FRAME,
  SHOULDER_X,
  SHOULDER_Y,
  aegeanKeykeeper,
  agoraCenturion,
  SKELETON,
  SKELETON_ARCHER,
  SKELETON_ARM,
  SKELETON_DRUDGE,
  SKELETON_GUARD,
  SKELETON_MAGE,
  SKELETON_PIPER,
  SKELETON_SLINGER,
  stoaPriest,
  tartarusColossus,
  vaultWarden,
  bodyHeight,
  modelHeight,
  drawBody,
  drawGroundDetail,
  drawGroundTile,
  drawLimb,
  drawPixelGlow,
  drawPixelRing,
  drawShadow,
  drawVoxel,
  drawWallBlock,
  type WallPalette,
  destructibleModel,
  itemModel,
  modelBounds,
  artModelById,
  weaponKindOfArt,
  gripPhiOfKind,
  prepareScene,
  GRIP_PHI,
  weaponBehind,
  shoulderOffset,
  shoulderOffsetY,
  skillModel,
  yawNarrow,
  yawOf,
  type Limb,
  type BodyModel,
  type VoxelModel,
  bodyWithGear,
  type GearLook,
} from './voxel.ts';
// 挥砍运动学是**纯数学**，单独成文件（`swing.ts`）并带单测：
// 弧线必须围绕目标方向，而不是围绕"屏幕向下"。详见该文件头注释。
import { ease, handPose, heldRotation } from './swing.ts';
// 阵亡姿态是纯 V 层派生（只读 hp / deathTimer）：倒地进度、要不要挂血条。
// 判据收在单独的文件里，好让「死者不画血条」这件事有单测可守。
import { downProgress, isDown, isDownHp, showsHealthBar } from './death-pose.ts';
// 状态栏的布局 / 命中 / 进度也是纯函数（`status-bar.ts`）：画出来的矩形与命中判定
// 必须是同一份数据，否则会出现「指着图标但提示不出来」。
import {
  STATUS_CATEGORY_LABEL,
  formatStatusSeconds,
  moveStatusView,
  potionStatusView,
  statusBarHit,
  statusBarLayout,
  statusGlyph,
  statusSweep,
  tideStackStatusView,
  type StatusCellView,
  type StatusIconRect,
} from './status-bar.ts';
import { moveGoalOf, moveSpeedFactors } from '../combat/movement.ts';
import { surgeFront } from '../combat/surge-math.ts';

export type Painter = CanvasRenderingContext2D;

const FONT = 'system-ui, "Segoe UI", "Microsoft YaHei", sans-serif';

/**
 * Panels are hard-edged with a 2px corner chamfer: the pixel-art answer to a
 * rounded card. `r` is kept in the signature so layout call sites stay put, but
 * it can never exceed the chamfer.
 */
function roundRect(g: Painter, x: number, y: number, w: number, h: number, r: number): void {
  const c = Math.min(3, Math.max(0, Math.round(r / 4)));
  const X = Math.round(x);
  const Y = Math.round(y);
  const W = Math.round(w);
  const H = Math.round(h);
  g.beginPath();
  if (c === 0) {
    g.rect(X, Y, W, H);
    return;
  }
  g.moveTo(X + c, Y);
  g.lineTo(X + W - c, Y);
  g.lineTo(X + W, Y + c);
  g.lineTo(X + W, Y + H - c);
  g.lineTo(X + W - c, Y + H);
  g.lineTo(X + c, Y + H);
  g.lineTo(X, Y + H - c);
  g.lineTo(X, Y + c);
  g.closePath();
}

/** 本机座位这一份视野（V 层）：全局基础 + s.player 自己的铭刻加成。 */
function myVision(s: GameState): number {
  return playerVisionRadius(s.player, s.visionRadius);
}

function text(
  g: Painter,
  value: string,
  x: number,
  y: number,
  size: number,
  color: string,
  align: CanvasTextAlign = 'left',
  weight = '600',
): void {
  g.font = `${weight} ${size}px ${FONT}`;
  g.fillStyle = color;
  g.textAlign = align;
  g.textBaseline = 'middle';
  g.fillText(value, x, y);
}

function shadow(g: Painter, x: number, y: number, rx: number, ry: number, alpha = 0.36): void {
  drawShadow(g, x, y, rx, ry, alpha);
}

/* ----------------------------------------------------- 五区五相（V 层美术） */

/**
 * 每个分区一套独立的体素色板与地面母题（2026-11-29）。
 *
 * 只按 `s.map.zoneGrid` 的逐格归属取色：不写 GameState、不进帧同步 hash、
 * 不改碰撞。没有分区的图（自动验收夹具）拿到 null，仍走原来的图集地砖。
 * 明度阶梯：四区地面 0.15~0.22 → 墙 0.30 → 正中圣库地面 0.33 → 金饰 0.90；
 * 中央是全图唯一明度峰值，高价值不靠 UI 文字。
 */
type ZonePattern = 'court' | 'gallery' | 'cavern' | 'water' | 'vault';

interface ZoneArt {
  readonly id: string;
  readonly pattern: ZonePattern;
  readonly floor: string;
  readonly floorHi: string;
  readonly floorBright: string;
  readonly floorDark: string;
  readonly voidColor: string;
  /** 已停用：地图装饰不得自发光；保留字段只为不改动五区色板的数据结构。 */
  readonly torch: string;
  readonly wall: WallPalette;
}

const ZONE_ART: Readonly<Record<string, ZoneArt>> = {
  agora: {
    id: 'agora', pattern: 'court',
    floor: '#4a3a28', floorHi: '#7a603c', floorBright: '#a88452', floorDark: '#2c2318',
    voidColor: '#0b0906', torch: '#ffc06a',
    wall: { face: '#8c6b43', seam: '#4a3a28', lip: '#c2a06a', moss: '#6b7442',
      outline: '#191912', top: '#6b5233', topHi: '#a88452' },
  },
  stoa: {
    id: 'stoa', pattern: 'gallery',
    floor: '#25343c', floorHi: '#3f5761', floorBright: '#6b8794', floorDark: '#16232a',
    voidColor: '#060c10', torch: '#9fd8d0',
    wall: { face: '#4b6570', seam: '#25343c', lip: '#8fa9b3', moss: '#4a7068',
      outline: '#0d1519', top: '#3f5761', topHi: '#6b8794' },
  },
  tartarus: {
    id: 'tartarus', pattern: 'cavern',
    floor: '#241c2c', floorHi: '#3c2f49', floorBright: '#6e557e', floorDark: '#150f1c',
    voidColor: '#0a0610', torch: '#c98a6a',
    wall: { face: '#483a57', seam: '#241c2c', lip: '#7e648f', moss: '#6a2f3a',
      outline: '#0d0912', top: '#3c2f49', topHi: '#6e557e' },
  },
  aegean: {
    id: 'aegean', pattern: 'water',
    floor: '#183842', floorHi: '#2f6a7a', floorBright: '#57a0ac', floorDark: '#0d242b',
    voidColor: '#050e14', torch: '#7fd8e8',
    wall: { face: '#356170', seam: '#183842', lip: '#7fc2cc', moss: '#2a6b5a',
      outline: '#08161b', top: '#2f6a7a', topHi: '#57a0ac' },
  },
  olympus: {
    id: 'olympus', pattern: 'vault',
    floor: '#5a4418', floorHi: '#a37c26', floorBright: '#e8b84b', floorDark: '#332709',
    voidColor: '#100c05', torch: '#ffd98a',
    wall: { face: '#8a6a22', seam: '#4a3818', lip: '#e8b84b', moss: '#b98f2e',
      outline: '#1a1305', top: '#a37c26', topHi: '#fff3c4' },
  },
};

/** 逐格分区 → 色板；不属于任何区 / 没分区的图返回 null。 */
function zoneArtAt(map: GameState['map'], c: number, r: number): ZoneArt | null {
  const index = zoneIndexAt(map, c, r);
  if (index < 0) return null;
  const zone = zonesOf(map)[index];
  return zone === undefined ? null : (ZONE_ART[zone.id] ?? null);
}

/** 虚空带染上最近分区的极暗环境色：区与区之间不再是同一片死黑。 */
function nearestZoneArt(map: GameState['map'], c: number, r: number): ZoneArt | null {
  const exact = zoneArtAt(map, c, r);
  if (exact !== null) return exact;
  const zones = zonesOf(map);
  if (zones.length === 0) return null;
  let best = -1;
  let bestD = Infinity;
  for (let i = 0; i < zones.length; i += 1) {
    const z = zones[i];
    if (z === undefined) continue;
    const dx = Math.max(0, z.col - c, c - (z.col + z.cols));
    const dy = Math.max(0, z.row - r, r - (z.row + z.rows));
    const d = dx * dx + dy * dy;
    if (d < bestD) { bestD = d; best = i; }
  }
  const pick = best >= 0 ? zones[best] : undefined;
  return pick === undefined ? null : (ZONE_ART[pick.id] ?? null);
}

/** 坐标哈希：同一张贴图每次都一致，不逐帧闪。 */
function zoneHash(a: number, b: number, salt: string): number {
  let h = 2166136261;
  for (let i = 0; i < salt.length; i += 1) h = ((h ^ salt.charCodeAt(i)) * 16777619) >>> 0;
  h = ((h ^ (a * 73856093)) * 16777619) >>> 0;
  h = ((h ^ (b * 19349663)) * 16777619) >>> 0;
  return (h % 100000) / 100000;
}

const ZONE_TILE_CELL = 8;
const zoneTileCache = new Map<string, OffscreenCanvas>();
const zoneVoidCache = new Map<string, OffscreenCanvas>();

/**
 * VOID 不再是「没有东西」，而是一种地貌（2026-11-29）。
 *
 * 每区一套 32px 体素贴图：8px 大块 + 1px 缝、低频亮块，比地面暗 2~3 档但仍
 * 看得见内容；aegean 那套直接画成深青水面 + 横向错位波纹，湖与桥外不再纯黑。
 * 全是整数格 fillRect，没有渐变 / 光晕 / 自发光 —— 亮度仍只由视野 / 迷雾决定。
 */
function zoneVoidTexture(art: ZoneArt, variant: number): OffscreenCanvas {
  const key = `${art.id}:${variant}`;
  const hit = zoneVoidCache.get(key);
  if (hit !== undefined) return hit;
  const canvas = new OffscreenCanvas(32, 32);
  const g = canvas.getContext('2d');
  if (g !== null) {
    const palette: Record<ZonePattern, readonly [string, string, string]> = {
      court: ['#191208', '#2b1e10', '#3a2a16'],
      gallery: ['#101820', '#1d2a33', '#2a3a44'],
      cavern: ['#140d1a', '#241633', '#4a1f2a'],
      water: ['#0c2730', '#17414c', '#22606b'],
      vault: ['#1a1207', '#2c1f0a', '#3d2c0c'],
    };
    const [base, hi, accent] = palette[art.pattern];
    g.imageSmoothingEnabled = false;
    g.fillStyle = base;
    g.fillRect(0, 0, 32, 32);
    const cells = 32 / ZONE_TILE_CELL;
    for (let j = 0; j < cells; j += 1) {
      for (let i = 0; i < cells; i += 1) {
        const bn = zoneHash(i + variant * 13, j + variant * 7, `${art.id}-void`);
        let color: string | null = null;
        switch (art.pattern) {
          case 'water':
            // 横向错位波纹：每行起点错开半块，亮带约三成。
            if (j % 2 === (i % 2) && bn > 0.55) color = hi;
            else if (bn > 0.94) color = accent;
            break;
          case 'cavern':
            // 碎岩 + 少量暗红熔缝，没有一条长直边。
            if (bn > 0.88) color = hi;
            else if (bn > 0.965) color = accent;
            break;
          case 'gallery':
            // 塌方断壁：横条残砖。
            if (j % 2 === 1 && bn > 0.62) color = hi;
            else if (bn > 0.95) color = accent;
            break;
          case 'court':
            // 崖下碎石坡：散点石块。
            if (bn > 0.80) color = hi;
            else if (bn > 0.95) color = accent;
            break;
          case 'vault':
            // 云海 / 暗金崖：稀疏金褐微粒。
            if (bn > 0.86) color = hi;
            else if (bn > 0.96) color = accent;
            break;
        }
        if (color !== null) {
          g.fillStyle = color;
          g.fillRect(i * ZONE_TILE_CELL, j * ZONE_TILE_CELL, ZONE_TILE_CELL, ZONE_TILE_CELL);
        }
      }
    }
    // 体素缝：1px，和地砖同一套网格语言，但更暗。
    g.fillStyle = base;
    for (let k = 1; k < cells; k += 1) {
      g.fillRect(k * ZONE_TILE_CELL - 1, 0, 1, 32);
      g.fillRect(0, k * ZONE_TILE_CELL - 1, 32, 1);
    }
  }
  if (zoneVoidCache.size > 16) zoneVoidCache.clear();
  zoneVoidCache.set(key, canvas);
  return canvas;
}

/** VOID 紧邻陆地时补一条崖壁立面：地块读成「高出深渊的台地」，不是一刀切。 */
function drawVoidCliff(
  g: Painter, tiles: ArrayLike<number>, cols: number, rows: number,
  art: ZoneArt, c: number, r: number, x: number, y: number,
): void {
  const land = (cc: number, rr: number): boolean => (
    cc >= 0 && rr >= 0 && cc < cols && rr < rows
    && (tiles[rr * cols + cc] ?? 3) !== 3
  );
  const X = Math.round(x);
  const Y = Math.round(y);
  const dark = art.floorDark;
  const lip = art.floorHi;
  if (land(c, r - 1)) {
    g.fillStyle = dark; g.fillRect(X, Y, 32, 6);
    g.fillStyle = lip; g.fillRect(X, Y, 32, 2);
  }
  if (land(c, r + 1)) {
    g.fillStyle = dark; g.fillRect(X, Y + 26, 32, 6);
    g.fillStyle = lip; g.fillRect(X, Y + 30, 32, 2);
  }
  if (land(c - 1, r)) {
    g.fillStyle = dark; g.fillRect(X, Y, 6, 32);
    g.fillStyle = lip; g.fillRect(X, Y, 2, 32);
  }
  if (land(c + 1, r)) {
    g.fillStyle = dark; g.fillRect(X + 26, Y, 6, 32);
    g.fillStyle = lip; g.fillRect(X + 30, Y, 2, 32);
  }
}

/**
 * 32px 分区地砖：**每区只有 2 张模板**（2026-11-29 收敛）。
 * 用户反馈上一版「全是地板美化、太晃眼」：逐格跳色、4px 网格和三档亮色全部去掉，
 * 改成 8px 大砖 + 1px 缝；模板 B 只多一块 8px 低频斑块。
 * 中央圣库仍留一圈金色包边，是全图唯一的亮点。
 */
function zoneFloorTexture(art: ZoneArt, variant: number): OffscreenCanvas {
  const key = `${art.id}:${variant}`;
  const hit = zoneTileCache.get(key);
  if (hit !== undefined) return hit;
  const canvas = new OffscreenCanvas(32, 32);
  const g = canvas.getContext('2d');
  if (g !== null) {
    g.imageSmoothingEnabled = false;
    g.fillStyle = art.floor;
    g.fillRect(0, 0, 32, 32);
    const cells = 32 / ZONE_TILE_CELL; // 4
    if (variant === 1) {
      const n = zoneHash(art.id.length, variant, art.id);
      const bx = Math.floor(n * cells);
      const by = Math.floor(zoneHash(Math.floor(n * 1000), 7, art.id) * cells);
      g.fillStyle = art.floorHi;
      g.fillRect(bx * ZONE_TILE_CELL, by * ZONE_TILE_CELL, ZONE_TILE_CELL, ZONE_TILE_CELL);
    }
    if (art.pattern === 'vault') {
      g.fillStyle = art.floorHi;
      g.fillRect(0, 0, 32, 2);
      g.fillRect(0, 30, 32, 2);
      g.fillRect(0, 0, 2, 32);
      g.fillRect(30, 0, 2, 32);
    }
    g.fillStyle = art.floorDark;
    for (let k = 1; k < cells; k += 1) {
      g.fillRect(k * ZONE_TILE_CELL - 1, 0, 1, 32);
      g.fillRect(0, k * ZONE_TILE_CELL - 1, 32, 1);
    }
  }
  if (zoneTileCache.size > 16) zoneTileCache.clear();
  zoneTileCache.set(key, canvas);
  return canvas;
}

/** 一件贴地体素物件。锚点 (x, y) = 落地中心，全部是整数格纯色方块。 */
function drawGroundProp(g: Painter, art: ZoneArt, shape: number, x: number, y: number): void {
  const X = Math.round(x);
  const Y = Math.round(y);
  const hi = art.floorHi;
  const bright = art.floorBright;
  const dark = art.floorDark;
  const block = (dx: number, dy: number, w: number, h: number, c: string): void => {
    g.fillStyle = c;
    g.fillRect(X + dx, Y + dy, w, h);
  };
  g.imageSmoothingEnabled = false;
  switch (shape) {
    case 0: // 陶瓮
      block(8, -4, 12, 3, dark);
      block(9, -16, 10, 12, hi);
      block(11, -19, 6, 3, bright);
      block(8, -21, 12, 2, dark);
      block(10, -14, 3, 6, bright);
      break;
    case 1: // 断柱 / 石碑
      block(7, -3, 14, 3, dark);
      block(10, -22, 8, 19, hi);
      block(8, -25, 12, 3, bright);
      block(12, -20, 2, 12, dark);
      break;
    case 2: // 木箱 / 货堆
      block(6, -3, 18, 3, dark);
      block(7, -14, 16, 11, hi);
      block(7, -10, 16, 2, dark);
      block(9, -16, 12, 2, bright);
      break;
    default: // 每区一件特色物件
      switch (art.pattern) {
        case 'court': // 庭院石灯
          block(11, -3, 8, 3, dark);
          block(13, -18, 4, 15, hi);
          block(9, -22, 12, 4, bright);
          block(12, -24, 6, 2, dark);
          break;
        case 'gallery': // 卷轴长凳
          block(5, -3, 20, 3, dark);
          block(6, -10, 18, 5, hi);
          block(8, -8, 6, 3, bright);
          block(17, -8, 5, 3, bright);
          break;
        case 'cavern': // 碎岩：只用本区色阶，不再用骨白 + 橙红（那组像阵亡骷髅）
          block(6, -3, 18, 3, dark);
          block(8, -9, 7, 6, hi);
          block(16, -7, 5, 4, bright);
          block(11, -13, 5, 4, hi);
          break;
        case 'water': // 木桶
          block(9, -3, 14, 3, dark);
          block(10, -17, 12, 14, hi);
          block(10, -14, 12, 2, dark);
          block(10, -8, 12, 2, dark);
          block(11, -19, 10, 2, bright);
          break;
        case 'vault': // 金锭堆
          block(7, -3, 16, 3, dark);
          block(9, -9, 6, 6, bright);
          block(15, -9, 6, 6, hi);
          block(11, -14, 8, 5, bright);
          block(13, -17, 4, 3, '#fff3c4');
          break;
      }
      break;
  }
}

/**
 * 分区贴地物件（2026-11-29）：五区各一套造型，按格子哈希确定性摆放。
 * 纯 V 层 —— 不进 GameState / hash、不新增实体、不碰碰撞；贴地矮件，
 * 玩家能走过去。进同一个深度排序，和角色 / 墙共用遮挡关系。
 */
function collectGroundProps(
  g: Painter,
  s: GameState,
  items: { y: number; draw: () => void }[],
): void {
  const w = s.world;
  const grid = w.grid;
  const cam = s.camera;
  const c0 = Math.max(0, Math.floor(cam.x / grid));
  const c1 = Math.min(w.cols - 1, Math.floor((cam.x + VIEW_W) / grid));
  const r0 = Math.max(0, Math.floor(cam.y / grid));
  const r1 = Math.min(w.rows - 1, Math.floor((cam.y + VIEW_H) / grid));
  for (let r = r0; r <= r1; r += 1) {
    for (let c = c0; c <= c1; c += 1) {
      const tile = w.tiles[r * w.cols + c] ?? 1;
      if (tile !== 0 && tile !== 2) continue;
      const art = zoneArtAt(s.map, c, r);
      if (art === null) continue;
      if (zoneHash(c, r, 'gprop') > 0.025) continue;
      const px = (c + 0.5) * grid;
      const py = (r + 0.5) * grid;
      // 不读本机玩家位置：物件进深度排序后被角色压住，脚边摆一件也盖不住人。
      // 本机上下文守卫对 assets/game 的玩家字段有只降不升的预算。
      const shape = Math.floor(zoneHash(c, r, 'gshape') * 4);
      items.push({
        y: py + 14,
        draw: () => drawGroundProp(g, art, shape, px - 14, py + 14),
      });
    }
  }
}

/* ----------------------------------------------------------------- terrain */

/**
 * 地面变体：由格子坐标决定，永远同一个格子同一个变体（不会逐帧闪）。铺装路（2）
 * 固定用浅石那一块，读起来像一条步道。
 */
function floorTileName(tile: number, c: number, r: number): string {
  // 低频斑块：先按 4x4 格（128px）决定"这一片是什么地面"，再在斑块内部按格微调。
  // 直接用逐格哈希会得到一堆孤立的 32px 色块，看起来像花被子。
  const patch = (((c >> 2) * 73856093) ^ ((r >> 2) * 19349663)) >>> 0;
  const cell = ((c * 83492791) ^ (r * 2654435761)) >>> 0;
  const roll = (patch % 1000) / 1000;
  if (tile === 2) return roll < 0.92 ? 'floor_0' : 'floor_1';
  if (roll < 0.82) return 'floor_0';
  if (roll < 0.92) return (cell & 15) === 0 ? 'floor_3' : 'floor_0';
  return (cell & 7) === 0 ? 'floor_3' : 'floor_2';
}

/**
 * Ground is drawn in WORLD space: paint() applies one camera translate, so every
 * entity below keeps using its world coordinates unchanged. `arena.ldtk`'s
 * IntGrid is the only ground; blocked tiles (1) become raised blocks drawn in
 * the depth pass so they can properly cover a body standing behind them.
 */
function drawGround(g: Painter, s: GameState): void {
  const w = s.world;
  const cam = s.camera;
  const grid = w.grid;
  g.fillStyle = '#050a12';
  g.fillRect(cam.x, cam.y, VIEW_W, VIEW_H);
  const c0 = Math.max(0, Math.floor(cam.x / grid));
  const c1 = Math.min(w.cols - 1, Math.floor((cam.x + VIEW_W) / grid));
  const r0 = Math.max(0, Math.floor(cam.y / grid));
  const r1 = Math.min(w.rows - 1, Math.floor((cam.y + VIEW_H) / grid));
  for (let r = r0; r <= r1; r += 1) {
    for (let c = c0; c <= c1; c += 1) {
      const tile = w.tiles[r * w.cols + c] ?? 1;
      if (tile === 1) continue;
      const x = c * grid;
      const y = r * grid;
      if (tile === 3) {
        // VOID 是地貌，不是「没有东西」：分区贴图 + 紧邻陆地处补崖壁立面。
        const art = nearestZoneArt(s.map, c, r);
        if (art !== null) {
          const patch = (((c >> 2) * 73856093) ^ ((r >> 2) * 19349663)) >>> 0;
          const variant = (patch >>> 5) & 1;
          g.imageSmoothingEnabled = false;
          g.drawImage(zoneVoidTexture(art, variant), Math.round(x), Math.round(y));
          drawVoidCliff(g, w.tiles, w.cols, w.rows, art, c, r, x, y);
        } else {
          g.fillStyle = '#050a12';
          g.fillRect(x, y, grid, grid);
        }
        continue;
      }
      // 有分区：五区各用自己的 32px 体素地砖（4px 格 + 1px 砖缝）。
      const art = zoneArtAt(s.map, c, r);
      if (art !== null) {
        // 4×4 格（128px）一片只选一次模板，区内地面是大块素面，不逐格跳色。
        const patch = (((c >> 2) * 73856093) ^ ((r >> 2) * 19349663)) >>> 0;
        const variant = (patch >>> 5) & 1;
        g.imageSmoothingEnabled = false;
        g.drawImage(zoneFloorTexture(art, variant), Math.round(x), Math.round(y));
        continue;
      }
      // 没分区的图（自动验收夹具）：保留原来的图集 / 程序化地砖，行为不变。
      if (atlasReady() && drawAtlasTile(g, floorTileName(tile, c, r), x, y)) continue;
      drawGroundTile(g, tile, x, y);
      drawGroundDetail(g, x, y, c, r);
    }
  }
}

/* 地图装饰不得自发光（2026-11-29 用户口径）：亮度只由视野 / 迷雾决定。
 * 原来的 drawTorchGlow 在香炉实例缺失时会按视口格撒虚拟火盆，而 c0/r0 随相机
 * 变化 → 走路时整组火盆跳变、看着像蜡烛疯狂闪；自发光块还会被误读成
 * 「这里在视野内」。整段已删除，**不要再按视口坐标生成任何地图光源**。
 * 玩法反馈类发光（技能区域 / 传送门 / 掉落 / 施法）不在此列。 */

/**
 * 地面区域（火墙 / 毒池 / 冰面 / 水洼）—— 设计 8.4 的「状态必须看得见」。
 *
 * 画在**地板之上、所有实体之下**：区域是地面的东西，站在里面的人必须压住它。
 * 形状全部是 8~12px 的方块，边缘用确定性的低哈希挖掉一部分（不规则边），
 * 不用渐变、不用圆。
 */
/**
 * 地面区域：画法统一收在 skill-fx.ts::paintZoneFx（预览页 import 同一份代码）。
 * ⚠ paintZoneFx 会按 zone.life 设 globalAlpha；**必须 save/restore**，
 *   否则区域淡出时 alpha 会泄漏给后面画的角色 / 地图 / HUD（2026-11-29 实测事故）。
 */
function drawZones(g: Painter, s: GameState): void {
  g.save();
  try {
    for (const zone of s.zones) paintZoneFx(g, zone, s.t);
  } finally {
    g.restore();
  }
}

/**
 * 地形底图（缓存）：把墙 / 虚空烘成一张小画布，小地图与大地图共用。
 *
 * 为什么要缓存：地图从 128×96 扩到 256×160 之后是 **40960 格**，每帧逐格
 * `fillRect` 会把 60fps 吃掉一半。地形是静态的，按「地图 id + 目标像素尺寸」
 * 缓存一次就够；换图 / 换尺寸自然会重新烘。
 */
const terrainCache = new Map<string, OffscreenCanvas>();

function terrainRaster(s: GameState, pxW: number, pxH: number): OffscreenCanvas {
  const key = `${s.map.id}:${s.world.cols}x${s.world.rows}:${pxW}x${pxH}`;
  const hit = terrainCache.get(key);
  if (hit !== undefined) return hit;
  const canvas = new OffscreenCanvas(Math.max(1, pxW), Math.max(1, pxH));
  const layer = canvas.getContext('2d');
  if (layer === null) return canvas;
  layer.fillStyle = '#16232e';
  layer.fillRect(0, 0, pxW, pxH);
  const wd = s.world;
  const sx = pxW / s.map.pxWid;
  const sy = pxH / s.map.pxHei;
  const cellW = Math.max(1, wd.grid * sx);
  const cellH = Math.max(1, wd.grid * sy);
  // **按行合并连续的同值段**：地图 720×448 = 322560 格，逐格 fillRect 要跑 30 万次，
  // 第一次开大地图会明显卡一下。墙是成片的，合并之后只剩几千段。
  for (let r = 0; r < wd.rows; r += 1) {
    let c = 0;
    while (c < wd.cols) {
      const tile = wd.tiles[r * wd.cols + c] ?? 1;
      if (tile !== 1 && tile !== 3) {
        c += 1;
        continue;
      }
      let end = c;
      while (end + 1 < wd.cols && (wd.tiles[r * wd.cols + end + 1] ?? 1) === tile) end += 1;
      layer.fillStyle = tile === 1 ? '#5a7080' : '#04090f';
      layer.fillRect(c * wd.grid * sx, r * wd.grid * sy, cellW * (end - c + 1), cellH);
      c = end + 1;
    }
  }
  // 缓存别无限长：换图 / 换尺寸只会有几份。
  if (terrainCache.size > 6) terrainCache.clear();
  terrainCache.set(key, canvas);
  return canvas;
}

/**
 * 分区色块（逐格上色，1 格 = 1 像素，缩放画到大地图上）。
 *
 * 为什么不再按矩形描边：分区已经是不规则地块（2026-11-18 重做），
 * 矩形框会把"半岛 / 凹湾"涂成一个方块，等于把真实形状说错。
 */
const zoneTintCache = new Map<string, OffscreenCanvas>();
/** 与 ZONE_ART 同源：分区 id 希腊化后的键，缺一个就会整片退回灰色。 */
const ZONE_RGB: Record<string, readonly [number, number, number]> = {
  agora: [168, 132, 82],
  stoa: [107, 135, 148],
  tartarus: [110, 85, 126],
  aegean: [87, 160, 172],
  olympus: [232, 184, 75],
};

function zoneRaster(map: GameState['map'], highlight: string | null): OffscreenCanvas | null {
  const grid = map.zoneGrid;
  if (grid === undefined) return null;
  const key = `${map.id}:${map.cols}x${map.rows}:${highlight ?? ''}`;
  const hit = zoneTintCache.get(key);
  if (hit !== undefined) return hit;
  const canvas = new OffscreenCanvas(map.cols, map.rows);
  const ctx = canvas.getContext('2d');
  if (ctx === null) return null;
  const img = ctx.createImageData(map.cols, map.rows);
  const zones = zonesOf(map);
  const data = img.data;
  for (let r = 0; r < map.rows; r += 1) {
    const line = grid[r] ?? '';
    for (let c = 0; c < map.cols; c += 1) {
      const ch = line[c];
      if (ch === undefined || ch === '.') continue;
      const zone = zones[ch.charCodeAt(0) - 48];
      if (zone === undefined) continue;
      const rgb = ZONE_RGB[zone.id] ?? [150, 170, 190];
      const i = (r * map.cols + c) * 4;
      data[i] = rgb[0];
      data[i + 1] = rgb[1];
      data[i + 2] = rgb[2];
      // 正中圣库始终比四区亮：它是全图唯一的高价值区，大地图上要一眼看见。
      data[i + 3] = highlight === zone.id ? 96
        : zone.id === 'olympus' ? 88
          : highlight === null ? 46 : 30;
    }
  }
  ctx.putImageData(img, 0, 0);
  if (zoneTintCache.size > 6) zoneTintCache.clear();
  zoneTintCache.set(key, canvas);
  return canvas;
}

/** 雾的夜色（RGB 三段）。压暗视野外的地形，但**不遮死** —— 地形始终可见。 */
const FOG_R = 7;
const FOG_G = 11;
const FOG_B = 18;
/**
 * 上屏时糊多少 px。**0 = 不糊**：位图已经是"5 次项卷积 + 子格双线性"，边界本身就
 * 是两格宽的连续梯度；再在 1856×1344 的放大图上做高斯，实测把 FPS 从 60 打到 52，
 * 收益却看不出。真要让边缘更软，就调 `fog.ts` 的卷积核，别加回来。
 */
const FOG_BLUR = 0;

/** 离屏位图（世界格 → 暗度）。尺寸随窗口变，够用就复用。 */
let fogTex: OffscreenCanvas | null = null;
let fogTexCtx: OffscreenCanvasRenderingContext2D | null = null;
let fogTexImg: ImageData | null = null;
/** 位图刚重建过：像素还没写，必须重写一次。 */
let fogTexFresh = true;

function fogTexture(width: number, height: number): OffscreenCanvasRenderingContext2D | null {
  if (fogTexCtx !== null && fogTex !== null && fogTex.width === width && fogTex.height === height) {
    return fogTexCtx;
  }
  fogTex = new OffscreenCanvas(width, height);
  fogTexCtx = fogTex.getContext('2d');
  fogTexImg = fogTexCtx === null ? null : fogTexCtx.createImageData(width, height);
  fogTexFresh = true;
  return fogTexCtx;
}

/**
 * 战争迷雾（设计 11，2026-11-19 第四版）。
 *
 * 前三版是"射线多边形 + evenodd 遮罩"，三个病治不好（用户三轮反馈都指向同一处）：
 * 边缘有毛刺且走动时会抖、阴影不贴墙、视野丢失是一帧黑掉。
 *
 * 这一版换成 RTS 的格子做法，数据在 `combat/fog.ts`：
 *  1. **可见度按世界格存**（`FogField.shade`），每格 0 亮 → 1 暗。判定是格子级
 *     DDA，**墙格自己亮、墙后第一格就暗** —— 阴影天然贴住墙面，不需要任何拟合。
 *  2. **不对玩家做亚像素采样**：射线起点是玩家所在格的中心，所以玩家在同一格里
 *     挪动时整张场逐格不变 —— 画面零抖动。跨格才更新一格，且被渐变与 3×3 平滑
 *     吃掉。上一版的"毛刺随人抖动"就是射线端点跟着亚像素位置跳造成的。
 *  3. **渐变**：每格按 `dt` 向目标逼近（见 `approachShade`），丢视野 0.6 秒暗下去、
 *     新探索 0.22 秒亮起来，不是一帧切换。
 *
 * 渲染两步：格 → 位图（每格 `FOG_TEXEL` 像素，按世界格对齐）→ 双线性放大上屏。
 * 上屏位置取整到 1px，位图原点又焊在世界格上，所以相机移动不会让纹理"呼吸"。
 */
function drawFog(g: Painter, s: GameState, dt: number): void {
  const radius = myVision(s);
  const field = fogFieldFor(s.world);
  // 静止时 `advance` 会返回 false：位图内容一格没变，不必重写 4 万个 texel。
  const me = s.player;
  const dirty = field.advance(me.x, me.y, radius, dt);

  const grid = s.world.grid;
  const camX = Math.round(s.camera.x);
  const camY = Math.round(s.camera.y);
  const texW = field.viewCols * FOG_TEXEL;
  const texH = field.viewRows * FOG_TEXEL;
  if (texW <= 0 || texH <= 0) return;

  const dx = Math.round(field.viewCol0 * grid - camX);
  const dy = Math.round(field.viewRow0 * grid - camY);

  const ctx = fogTexture(texW, texH);
  if (ctx !== null && fogTexImg !== null && (dirty || fogTexFresh)) {
    const img = fogTexImg;
    const data = img.data;
    // 在**子格坐标**上双线性采样：位图每 texel 对 1/4 格，采样点落在格与格之间，
    // 于是阴影边界是斜的平滑过渡，而不是一级一级的 32px 台阶（用户说的"锯齿"）。
    const soft = field.soft;
    const cols = field.viewCols;
    const rows = field.viewRows;
    const alphaScale = FOG_MAX_SHADE * 255;
    for (let ty = 0; ty < texH; ty += 1) {
      const v = (ty + 0.5) / FOG_TEXEL - 0.5;
      let r0i = Math.floor(v);
      const fr = v - r0i;
      if (r0i < 0) r0i = 0;
      else if (r0i > rows - 1) r0i = rows - 1;
      const r1i = r0i + 1 < rows ? r0i + 1 : r0i;
      const rowA = r0i * cols;
      const rowB = r1i * cols;
      let p = ty * texW * 4;
      for (let tx = 0; tx < texW; tx += 1) {
        const u = (tx + 0.5) / FOG_TEXEL - 0.5;
        let c0i = Math.floor(u);
        const fc = u - c0i;
        if (c0i < 0) c0i = 0;
        else if (c0i > cols - 1) c0i = cols - 1;
        const c1i = c0i + 1 < cols ? c0i + 1 : c0i;
        const top = (soft[rowA + c0i] ?? 1) * (1 - fc) + (soft[rowA + c1i] ?? 1) * fc;
        const bot = (soft[rowB + c0i] ?? 1) * (1 - fc) + (soft[rowB + c1i] ?? 1) * fc;
        const a = (top * (1 - fr) + bot * fr) * alphaScale;
        data[p] = FOG_R;
        data[p + 1] = FOG_G;
        data[p + 2] = FOG_B;
        // 直通 alpha（putImageData 不做预乘）；夹一下防止平滑溢出。
        data[p + 3] = a < 0 ? 0 : a > 255 ? 255 : a;
        p += 4;
      }
    }
    ctx.putImageData(img, 0, 0);
    fogTexFresh = false;
  }

  if (fogTex !== null) {
    // 位图没盖到的屏幕边条（只有地图边缘把窗口钳住时才会出现）：先铺满纯暗色，
    // 和位图里的最暗处一致，不会出现一条突兀的亮边。
    const right = dx + field.viewCols * grid;
    const bottom = dy + field.viewRows * grid;
    g.save();
    g.fillStyle = `rgba(${FOG_R},${FOG_G},${FOG_B},${FOG_MAX_SHADE})`;
    if (dx > 0) g.fillRect(0, 0, dx, VIEW_H);
    if (right < VIEW_W) g.fillRect(right, 0, VIEW_W - right, VIEW_H);
    if (dy > 0) g.fillRect(0, 0, VIEW_W, dy);
    if (bottom < VIEW_H) g.fillRect(0, bottom, VIEW_W, VIEW_H - bottom);

    // 只把**屏幕内**那一块贴上去：窗口比屏幕大（它还要覆盖视野圆），整张贴会
    // 白白光栅化几百万像素 —— 实测这是掉帧的主因。
    const x0 = Math.max(0, dx);
    const y0 = Math.max(0, dy);
    const x1 = Math.min(VIEW_W, right);
    const y1 = Math.min(VIEW_H, bottom);
    if (x1 > x0 && y1 > y0) {
      const sx = ((x0 - dx) / grid) * FOG_TEXEL;
      const sy = ((y0 - dy) / grid) * FOG_TEXEL;
      const sw = ((x1 - x0) / grid) * FOG_TEXEL;
      const sh = ((y1 - y0) / grid) * FOG_TEXEL;
      g.imageSmoothingEnabled = true;
      if (FOG_BLUR > 0) {
        try {
          g.filter = `blur(${FOG_BLUR}px)`;
        } catch {
          // 不支持 filter 的引擎：双线性本身已经有过渡，硬一点但不崩。
        }
      }
      g.drawImage(fogTex, sx, sy, sw, sh, x0, y0, x1 - x0, y1 - y0);
      g.filter = 'none';
    }
    g.restore();
  }

  // 火光衰减：视野内也不是"一样亮"，中心清楚、边缘只剩轮廓。这一层只加在
  // **看得见**的一侧（暗区已经是最大暗度，再加就浪费了）。
  const meX = s.player.x - camX;
  const meY = s.player.y - camY;
  const glow = g.createRadialGradient(
    meX, meY, radius * 0.3,
    meX, meY, radius * 1.05,
  );
  glow.addColorStop(0, `rgba(${FOG_R},${FOG_G},${FOG_B},0)`);
  glow.addColorStop(0.6, `rgba(${FOG_R},${FOG_G},${FOG_B},0.05)`);
  glow.addColorStop(0.88, `rgba(${FOG_R},${FOG_G},${FOG_B},0.14)`);
  glow.addColorStop(1, `rgba(${FOG_R},${FOG_G},${FOG_B},0.04)`);
  // 裁到视野圆内：暗区已经是最大暗度，再叠一层会让地形彻底看不见。
  g.save();
  g.beginPath();
  g.arc(meX, meY, radius * 1.05, 0, Math.PI * 2);
  g.clip();
  g.fillStyle = glow;
  g.fillRect(0, 0, VIEW_W, VIEW_H);
  g.restore();
}

/**
 * 大地图（M，设计 11「需要大地图查看功能」）。
 *
 * 只读覆盖层：地形 + 五个分区（不规则色块 + 名字 + 当前区金框）+ 传送门 +
 * 玩家位置与朝向。**不暂停世界**（时间与怪照常走），打开时点击落在覆盖层上会
 * 被引擎当成 HUD 而丢掉 —— 看地图不是一次误操作。
 *
 * 2026-11-18：**只有玩家与传送门**。这是整张图唯一能看到"全貌"的地方（场景里
 * 有战争迷雾），所以它给的是地形信息，不是怪物 / 战利品情报。
 */
function drawBigMap(g: Painter, s: GameState): void {
  g.save();
  g.fillStyle = 'rgba(4,9,15,0.86)';
  g.fillRect(0, 0, VIEW_W, VIEW_H);

  // 面板：1280×600 的可见区只到 y≈704，所以底部留白按 HUD_BOTTOM 算。
  const px = 40;
  const py = 36;
  const pw = VIEW_W - px * 2;
  const ph = VIEW_H - HUD_BOTTOM - 20 - py;
  g.fillStyle = 'rgba(10,20,30,0.96)';
  roundRect(g, px, py, pw, ph, 14);
  g.fill();
  g.strokeStyle = 'rgba(150,180,205,0.5)';
  g.lineWidth = 2;
  roundRect(g, px, py, pw, ph, 14);
  g.stroke();

  text(g, '大地图', px + 20, py + 26, 16, '#e8f4ff', 'left', '800');
  const zones = zonesOf(s.map);
  text(g, zones.length > 0
    ? `四区环形 · 正中${zones.find((z) => z.id === 'olympus')?.name ?? '奥林匹斯圣库'}（高价值）`
    : '这张图没有分区', px + 96, py + 25, 12, '#8fb3c9', 'left', '600');
  text(g, 'M 关闭 · 世界不会暂停', px + pw - 20, py + 25, 12, '#ffd166', 'right', '700');

  // 地图区：按世界长宽比塞进面板，居中。
  const areaX = px + 18;
  const areaY = py + 44;
  const areaW = pw - 36;
  const areaH = ph - 44 - 46;
  const scale = Math.min(areaW / s.map.pxWid, areaH / s.map.pxHei);
  const mapW = Math.round(s.map.pxWid * scale);
  const mapH = Math.round(s.map.pxHei * scale);
  const ox = Math.round(areaX + (areaW - mapW) / 2);
  const oy = Math.round(areaY + (areaH - mapH) / 2);

  g.drawImage(terrainRaster(s, mapW, mapH), ox, oy);
  // 分区色块（不规则地块的真实形状）。当前所在区更亮。
  const here = zoneAt(s.map, s.player.x, s.player.y);
  const tint = zoneRaster(s.map, here?.id ?? null);
  if (tint !== null) {
    g.imageSmoothingEnabled = false;
    g.drawImage(tint, ox, oy, mapW, mapH);
    g.imageSmoothingEnabled = true;
  }
  g.strokeStyle = 'rgba(103,232,249,0.55)';
  g.lineWidth = 1;
  g.strokeRect(ox + 0.5, oy + 0.5, mapW - 1, mapH - 1);

  const toMap = (wx: number, wy: number) => ({
    x: ox + wx * scale,
    y: oy + wy * scale,
  });

  // 分区名字：压在包围盒中心（形状本身由色块说，文字只负责"这块叫什么"）。
  for (const zone of zones) {
    const r = zoneRect(zone, s.map.gridSize);
    const p0 = toMap(r.x, r.y);
    const w = r.w * scale;
    const h = r.h * scale;
    const label = zone.name;
    const tw = Math.max(52, Array.from(label).length * 14 + 16);
    const lx = Math.round(p0.x + w / 2 - tw / 2);
    const ly = Math.round(p0.y + h / 2 - 10);
    g.fillStyle = 'rgba(8,16,24,0.78)';
    g.fillRect(lx, ly, tw, 20);
    g.strokeStyle = zone.id === (here?.id ?? '')
      ? 'rgba(255,209,102,0.95)'
      : 'rgba(150,180,205,0.4)';
    g.lineWidth = 1;
    g.strokeRect(lx + 0.5, ly + 0.5, tw - 1, 19);
    text(g, label, p0.x + w / 2, ly + 10, 12, '#dbeafe', 'center', '700');
  }

  // 传送门（门 = 出口，是大地图最重要的信息）
  for (const portal of s.portals) {
    const p = toMap(portal.x, portal.y);
    g.fillStyle = portal.state === 'spent' ? '#5a7080' : '#f0abfc';
    const size = portal.state === 'spent' ? 6 : 9;
    g.fillRect(Math.round(p.x - size / 2), Math.round(p.y - size / 2), size, size);
    if (portal.state !== 'spent') {
      g.strokeStyle = 'rgba(240,171,252,0.55)';
      g.lineWidth = 1;
      g.strokeRect(Math.round(p.x - size), Math.round(p.y - size), size * 2, size * 2);
    }
  }
  // 设计 11 / 2026-11-18：大地图上**只画玩家与传送门**。可破坏物、
  // 怪物一律不画 —— 这些是"要用腿去换"的信息，标在图上等于给玩家开透视。

  // 玩家：白点 + 朝向短线（俯视角里"面朝哪"是玩家最常问的一句）
  const me = toMap(s.player.x, s.player.y);
  g.fillStyle = '#67e8f9';
  g.fillRect(Math.round(me.x - 3), Math.round(me.y - 3), 7, 7);
  g.strokeStyle = '#67e8f9';
  g.lineWidth = 2;
  g.beginPath();
  g.moveTo(me.x, me.y);
  g.lineTo(me.x + Math.cos(s.player.face) * 12, me.y + Math.sin(s.player.face) * 12);
  g.stroke();

  // 底部图例
  const legendY = py + ph - 26;
  const legend: readonly (readonly [string, string])[] = [
    ['#67e8f9', '你'], ['#f0abfc', '传送门'], ['#5a7080', '墙'], ['#04090f', '深水 / 虚空'],
  ];
  let lx = areaX;
  for (const [color, label] of legend) {
    g.fillStyle = color;
    g.fillRect(lx, legendY - 6, 8, 8);
    text(g, label, lx + 14, legendY, 11, '#a9c4d6', 'left', '600');
    lx += 14 + Array.from(label).length * 12 + 22;
  }
  g.restore();
}

/**
 * 小地图（左上角，只读）。
 *
 * 2026-11-18 改版：**不再画整张地图**。以前是把 840×544 的图缩成 220×165 塞进去，
 * 等于白送一张全图 —— 玩家不用走路就知道哪边有路。现在它是一个**跟随玩家滚动
 * 的窗口**：只画以玩家为中心约 40×26 格（≈ 视野半径的 1.4 倍），走出这个范围就
 * 滚出画面。想看全图只能按 `M`（大地图，那颗"展开手上的图"的按钮）。
 *
 * 图面上只有三样东西：地形、**传送门**、**你自己**。怪、可破坏物、掉落
 * 都不画 —— 搜打撤的信息优势必须靠腿和眼去换，不是靠左上角一个雷达。
 *
 * 地形是每帧按行合并同值段重画的（窗口 1000 格出头，合并后几十段），不做缓存：
 * 缓存 key 要跟着玩家走，命中率低，反而更贵。
 */
function drawMinimap(g: Painter, s: GameState): void {
  const { x, y, w, h } = MINIMAP;
  g.save();
  g.fillStyle = 'rgba(8,16,24,0.9)';
  roundRect(g, x, y, w, h, 12);
  g.fill();
  g.strokeStyle = 'rgba(150,180,205,0.45)';
  g.lineWidth = 2;
  roundRect(g, x, y, w, h, 12);
  g.stroke();
  text(g, '地图 · 只读', x + 12, y + 15, 11, '#a9c4d6', 'left', '600');
  text(g, 'M 查看全图', x + w - 12, y + 15, 11, '#7f9bb0', 'right', '600');

  const innerX = x + 8;
  const innerY = y + 22;
  const innerW = w - 16;
  const innerH = h - 30;
  const wd = s.world;
  const grid = wd.grid;
  // 窗口格数由**视野半径**决定：视线多远，图上就给多远 + 一点余量。
  const radiusCells = myVision(s) / grid;
  // 窗口取视野直径的 1.05 倍：视野圆能**完整**落在小地图里（玩家一眼就知道
  // "圈外是黑的"），而且窗口本身就跟着视野半径走 —— 天赋缩视野时窗口一起缩。
  const rows = Math.max(18, Math.min(52, Math.ceil(radiusCells * 2.05)));
  const cellPx = innerH / rows;
  const cols = Math.max(12, Math.floor(innerW / cellPx));
  const c0 = s.player.x / grid - cols / 2;
  const r0 = s.player.y / grid - rows / 2;

  g.save();
  roundRect(g, innerX, innerY, innerW, innerH, 8);
  g.clip();
  g.fillStyle = '#16232e';
  g.fillRect(innerX, innerY, innerW, innerH);

  // 地形：只画墙与虚空（地面留底色）。按行合并连续同值段，一次 fillRect 画一段。
  const baseC = Math.floor(c0);
  const baseR = Math.floor(r0);
  for (let rr = 0; rr < rows; rr += 1) {
    const row = baseR + rr;
    if (row < 0 || row >= wd.rows) continue;
    const py = innerY + rr * cellPx;
    let cc = 0;
    while (cc < cols) {
      const col = baseC + cc;
      if (col < 0 || col >= wd.cols) { cc += 1; continue; }
      const tile = wd.tiles[row * wd.cols + col] ?? 3;
      if (tile !== 1 && tile !== 3) { cc += 1; continue; }
      let endc = cc;
      while (endc + 1 < cols) {
        const nc = baseC + endc + 1;
        if (nc < 0 || nc >= wd.cols) break;
        if ((wd.tiles[row * wd.cols + nc] ?? 3) !== tile) break;
        endc += 1;
      }
      g.fillStyle = tile === 1 ? '#64798b' : '#050a10';
      g.fillRect(innerX + cc * cellPx, py, cellPx * (endc - cc + 1) + 0.5, cellPx + 0.5);
      cc = endc + 1;
    }
  }

  const toMini = (wx: number, wy: number) => ({
    x: innerX + (wx - c0 * grid) * (cellPx / grid),
    y: innerY + (wy - r0 * grid) * (cellPx / grid),
  });

  // 视野圈：和场景里那团黑对得上（半径改了，这里跟着改）。
  const me = toMini(s.player.x, s.player.y);
  g.strokeStyle = 'rgba(103,232,249,0.5)';
  g.lineWidth = 1;
  g.beginPath();
  g.arc(me.x, me.y, (myVision(s) / grid) * cellPx, 0, Math.PI * 2);
  g.stroke();

  // 传送门：小地图上唯一的"目标物"。窗口外的门不画 —— 走到附近才看得到。
  for (const portal of s.portals) {
    const p = toMini(portal.x, portal.y);
    if (p.x < innerX - 4 || p.x > innerX + innerW + 4) continue;
    if (p.y < innerY - 4 || p.y > innerY + innerH + 4) continue;
    g.fillStyle = portal.state === 'spent'
      ? '#5a7080'
      : portal.inRange ? '#ffd166' : '#f0abfc';
    const size = portal.state === 'spent' ? 4 : 6;
    g.fillRect(Math.round(p.x - size / 2), Math.round(p.y - size / 2), size, size);
  }

  // 玩家：白点 + 朝向短线（俯视角里"我朝哪"是最常问的一句）。
  g.fillStyle = '#67e8f9';
  g.fillRect(Math.round(me.x - 3), Math.round(me.y - 3), 6, 6);
  g.strokeStyle = '#67e8f9';
  g.lineWidth = 2;
  g.beginPath();
  g.moveTo(me.x, me.y);
  g.lineTo(me.x + Math.cos(s.player.face) * 11, me.y + Math.sin(s.player.face) * 11);
  g.stroke();
  g.restore();

  // 边框压在裁切区上（clip 里画会被切掉一半）
  g.strokeStyle = 'rgba(150,180,205,0.35)';
  g.lineWidth = 1;
  roundRect(g, innerX + 0.5, innerY + 0.5, innerW - 1, innerH - 1, 8);
  g.stroke();
  g.restore();
}

/* ---------------------------------------------------------------- entities */

/**
 * Heading -> which baked body to draw.
 *
 * 以前这里只有「前 / 后 + 水平翻转」四种状态 —— 往左下 5° 和往下左 5° 会画出
 * 同一个人（用户 2026-11-16 报的问题）。现在量化成 16 个朝向（22.5° 一档），
 * 身体模型按角度烘焙，`flip` 只用来取左半圈那份镜像。
 *
 * 绘制层和手臂共用这一份结果：要翻一起翻，否则会出现「人朝左走、剑挥向右」。
 */
const facingOf = yawOf;

/** Fit a model inside a HUD plate, preferring its authored size (cap 1.6x). */
function fitScale(model: VoxelModel, maxW: number, maxH: number): number {
  const b = modelBounds(model);
  return Math.min(maxW / b.w, maxH / b.h, 1.6);
}

/** Resolve an authored item id to its voxel art key, with a sword fallback. */
function itemArtOf(defId: string | null | undefined, quality?: string): string {
  if (defId === null || defId === undefined) return '10001';
  // 三类六档武器不走 shape:accent 工厂：物品 id 本身就是模型表的键。
  if (artModelById(defId) !== null) return defId;
  // 演示装备 longsword 不是物品表 id，归一到 10001，进游戏即可看到新白剑。
  if (defId === 'longsword') return '10001';
  try {
    return itemDef(defId).art;
  } catch {
    return itemArtKey(defId, quality);
  }
}

/** 装备武器 → 骨骼姿态种类；与 voxel.ts::weaponKindOfArt 同源，别另写一套前缀判断。 */
function weaponKindOf(weaponId: string | null): WeaponKind {
  if (weaponId === null) return 'bare';
  return weaponKindOfArt(itemArtOf(weaponId));
}

/** 持握方位 φ 由骨骼 / 美术种类决定：剑 45°、弓与法杖 0°、空手按右手。 */
function gripPhiOf(weaponId: string | null): number {
  return gripPhiOfKind(weaponKindOf(weaponId));
}

/**
 * 装备槽 → 外观签名（2026-11-28）。五类可见槽各取物品 art 的 ":accent" 段，
 * 与长剑 itemArtKey / ACCENTS 同源：同一个形状不同品质换配色，不逐件建模。
 * 戒指 / 项链在 1px 尺度下读不出来，不生成外观层。槽位索引与 EQUIP_SLOTS 对应。
 */
const GEAR_SLOTS: readonly (readonly [number, keyof GearLook])[] = [
  [5, 'gloves'], [6, 'helmet'], [7, 'chest'], [8, 'pants'], [9, 'boots'],
];

function gearLookOf(
  equipped: readonly ({ readonly defId: string } | null)[] | undefined,
): GearLook {
  const gear: { -readonly [K in keyof GearLook]?: string } = {};
  if (equipped === undefined) return gear;
  for (const [idx, key] of GEAR_SLOTS) {
    const it = equipped[idx];
    if (it === null || it === undefined) continue;
    let accent = 'steel';
    try {
      const art = itemDef(it.defId).art;
      if (art.includes(':')) accent = art.split(':')[1] ?? 'steel';
    } catch {
      // 表里没有这件物品时回落钢色，不因为外观让画面挂掉。
    }
    gear[key] = accent;
  }
  return gear;
}

/** 按武器选骨骼 + 按穿戴装备叠外观层；外观签名缓存，绝不每帧重建 11 套 pose。 */
const BODY_CACHE = new Map<string, BodyModel>();

function knightBodyOf(weaponId: string | null, gear: GearLook = {}): BodyModel {
  const kind = weaponKindOf(weaponId);
  const bare = !gear.helmet && !gear.chest && !gear.pants && !gear.boots && !gear.gloves;
  if (bare) return KNIGHT_BY_WEAPON[kind];
  const key = `${kind}|${gear.helmet ?? ''}|${gear.chest ?? ''}|${gear.pants ?? ''}|${gear.boots ?? ''}|${gear.gloves ?? ''}`;
  let model = BODY_CACHE.get(key);
  if (model === undefined) {
    model = bodyWithGear(kind, gear);
    BODY_CACHE.set(key, model);
  }
  return model;
}

/**
 * 当前姿态里持械手相对脚锚点的**屏幕位置**。
 *
 * 旧做法把 handPose 的挥砍弧线当剑柄坐标、再补一个站姿 grip 差值：打上方
 * 目标时 swingArmAngle 会把「手」抬到脚上方约 47px（接近头顶 56px），剑柄
 * 跟着飞上去、剑刃再向上 40px —— 用户 2026-11-28 实机报的「剑飞到空中」。
 * 现在位置只由这一帧的 BodyModel pose 决定（pose 带 handL 的 grip 体素），
 * handPose 退回去只驱动剑的腕角和残影，两套运动学不再互相打架。
 */
function gripScreenOf(
  body: BodyModel,
  face: number,
  frame: number,
  action: 'run' | 'swing',
): { x: number; y: number } {
  return projectedGrip(bodyPoseOf(body, frame, action), yawOf(face).yaw);
}

/**
 * Draw the held weapon: motion ghosts, the model, then a fist stamped on the
 * grip so the weapon reads as held. `x/y` is the feet anchor of the body.
 *
 * `grip` 给定时（主角）：握把钉在 bodyPoseOf 选出的**这一帧**模型手上，
 * handPose 只决定腕角；不传时（骷髅）沿用旧的纯屏幕 handPose 坐标。
 * `kind` 决定旋转：剑走挥砍腕角 + 残影，弓 / 法杖竖直举着（见 swing.ts）。
 */
function drawWeaponArm(
  g: Painter,
  limb: Limb,
  blade: VoxelModel | null,
  x: number,
  y: number,
  face: number,
  swing: number,
  flash: boolean,
  scale: number,
  _showLimb = true,
  grip?: { x: number; y: number },
  kind: WeaponKind = 'sword',
  stampFist = true,
): void {
  const hand = handPose(x, y, face, swing);
  // 主角：位置取当前姿态模型手的投影；骷髅：保持旧屏幕坐标，不受影响。
  const gx = grip !== undefined ? x + grip.x : hand.x;
  const gy = grip !== undefined ? y + grip.y : hand.y;
  if (blade !== null) {
    // 弓握在弓臂中段、法杖握在皮革段中部：模型下移 gripOffset，握把才落在拳头上。
    const hold = (blade.gripOffset ?? 0) * scale;
    const py = gy + hold;
    // Arc trail: same grip, earlier wrist angles -- a fan of blade ghosts,
    // never a sword that leaves the hand. 拉弦 / 举杖不是抡砍，不许出残影。
    if (swing > 0.1 && kind === 'sword') {
      for (let i = 3; i >= 1; i -= 1) {
        const past = handPose(x, y, face, Math.max(0, swing - i * 0.12));
        drawVoxel(g, blade,
          grip !== undefined ? gx : past.x,
          grip !== undefined ? gy : past.y, {
            rotation: heldRotation(kind, past, face),
            scale,
            alpha: 0.1 * (4 - i),
          });
      }
    }
    drawVoxel(g, blade, gx, py, {
      rotation: heldRotation(kind, hand, face),
      scale,
    });
    // 握拳盖在握把上：KNIGHT_FIST 定义了很久却从未被绘制，函数注释写着
    // "fist stamped on the grip" 而实现里没有 —— 视觉上一直像武器贴在手边。
    // 只有主角路径才画玩家拳头；骷髅也用 grip 定位，但手由 pose 的 handL 画。
    if (grip !== undefined && stampFist) {
      drawVoxel(g, KNIGHT_FIST, gx, gy, {
        yaw: yawOf(face).yaw,
        flash,
        scale,
      });
    }
  }
}

/**
 * 持械手是不是在身体的**远侧**（背对镜头时）。
 *
 * 判据是相机空间的 yaw：`cos(yaw) < 0` 表示身体已经转过去超过 90°，右手
 * 落在身体的另一侧，屏幕上应该被身体挡住 —— 此时手臂要先画。
 * 侧身（cos ≈ 0）时手在身体轮廓边缘，画在前面不会穿帮。
 */

/**
 * 阵亡玩家：横躺的甲胄 + 灰色名字，**不画血条**。
 *
 * 联机 PVP 阵亡按玩家独立结算、不置 `s.gameOver`（见 `attack.ts::damagePlayer`），
 * 死者会一直留在场上等活人捡装备。以前绘制层只有站立 KNIGHT + 恒画的血条底框，
 * 于是「血条 0/100 但人还站着」会一直挂着 —— PVE 被全屏结束遮罩盖住了，
 * PVP 一按玩家结算就露出来（用户 2026-11-25 实测）。
 *
 * `deathTimer` 两端同一帧递减，前 0.28 秒是站立身体下沉 / 右倾 / 淡出、
 * 躺姿淡入的倒下过程，之后保持躺姿。整段是纯 V 层表现，不写 `S`、不进 hash。
 */
function drawDownedKnight(g: Painter, p: Player, progress: number): void {
  shadow(g, p.x, p.y + 2, 26, 9, 0.34);
  if (progress < 1) {
    drawVoxel(g, KNIGHT.poses[0]!, p.x, p.y + 2 + progress * 6, {
      yaw: yawOf(p.face).yaw,
      rotation: progress * 0.5,
      alpha: 1 - progress,
      // 阵亡过渡里也不画 pose 内烘的刚性剑：装备剑由 drawWeaponArm 单独管。
    });
  }
  drawVoxel(g, KNIGHT_DOWN, p.x, p.y + 2, { alpha: 0.55 + 0.4 * progress });
}

/** 尸体只留一个灰名字：认得出是谁，但不再冒充「还有血量的人」。 */
function drawDownedName(g: Painter, p: Player): void {
  const top = p.y - 20;
  g.save();
  g.font = '12px "Microsoft YaHei", "PingFang SC", sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'alphabetic';
  g.lineWidth = 3;
  g.strokeStyle = 'rgba(6, 10, 18, 0.88)';
  g.strokeText(p.name ?? '', p.x, top);
  g.fillStyle = '#8d9aa8';
  g.fillText(p.name ?? '', p.x, top);
  g.restore();
}

/**
 * 联机的远端玩家。
 *
 * 和 `drawPlayer` 共用同一份装备来源：`weaponSlots[activeWeaponSlot]` 由
 * `createRemotePlayer()` 从 CVM 装备快照展开、进帧同步 hash，两端一模一样。
 * 这里直接读它画武器，不再「挥的那一下凭空塞一把旧钢剑」。
 * 以前远端是 P2 影子角色，只有位置；现在 `s.remotes` 就是 `s.players` 里
 * 除我之外的真玩家，装备外观也该跟着真人走。头顶名字仍用金色，与怪的白色名板分开。
 */
function drawRemoteActor(g: Painter, actor: Player): void {
  if (isDown(actor)) {
    drawDownedKnight(g, actor, downProgress(actor));
    drawDownedName(g, actor);
    return;
  }
  const frame = Math.floor(actor.stride);
  const moving = Math.abs(actor.vx) + Math.abs(actor.vy) > 12;
  const bob = moving && frame % 2 === 1 ? 1 : 0;
  shadow(g, actor.x, actor.y + 2, 24, 9, 0.45);
  // 挥砍进度由 `attackFx` 派生（砸箱 / 出手都会写它），绘制层只负责读数。
  const swing = actor.attackFx > 0 ? 1 - actor.attackFx / PLAYER_SWING_TIME : 0;
  // 空槽 = 徒手：不画刀，也不因为一次挥砍就凭空长出来一把钢剑。
  const weaponId = actor.weaponSlots?.[actor.activeWeaponSlot] ?? null;
  const armed = weaponId !== null;
  const knightBody = knightBodyOf(weaponId, gearLookOf(actor.runInventory?.equipped));
  const knightFrame = swing > 0 ? Math.floor(swing * 3) : (moving ? frame : 0);
  const knightAction: 'run' | 'swing' = swing > 0 ? 'swing' : 'run';
  const paintBody = (): void => {
    drawBody(g, knightBody, actor.x, actor.y - bob, {
      frame: knightFrame,
      face: actor.face,
      flash: actor.hurt > 0,
      action: knightAction,
    });
  };
  const paintArm = (): void => {
    drawWeaponArm(
      g,
      KNIGHT_ARM,
      armed ? itemModel(itemArtOf(weaponId)) : null,
      actor.x,
      actor.y - bob,
      actor.face,
      swing,
      actor.hurt > 0,
      1,
      true,
      gripScreenOf(knightBody, actor.face, knightFrame, knightAction),
      weaponKindOf(weaponId),
    );
  };
  // 与本地玩家同一条 φ 遮挡规则：武器握点在身体远侧时先画武器。
  if (weaponBehind(actor.face, gripPhiOf(weaponId))) {
    paintArm();
    paintBody();
  } else {
    paintBody();
    paintArm();
  }
  const top = actor.y - bodyHeight(KNIGHT) - 12;
  g.save();
  // 血条：远端不再是「没血量的影子」，`hp / maxHp` 来自共享状态、两端一致。
  // 打得到人却看不见掉血，是 PVP 里最难自查的一类假 bug。
  // 阵亡者已在函数开头 return，这里只给活人画：绝不留一条 `0 / maxHp` 的空槽。
  const barW = 44;
  const barTop = Math.round(top - 18);
  const ratio = Math.max(0, Math.min(1, actor.hp / (actor.maxHp || 1)));
  g.fillStyle = 'rgba(6,12,18,0.85)';
  g.fillRect(Math.round(actor.x) - barW / 2 - 2, barTop, barW + 4, 8);
  g.fillStyle = '#ff6b6b';
  g.fillRect(Math.round(actor.x) - barW / 2, barTop + 2, barW * ratio, 4);
  g.font = '12px "Microsoft YaHei", "PingFang SC", sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'alphabetic';
  g.lineWidth = 3;
  g.strokeStyle = 'rgba(6, 10, 18, 0.88)';
  g.strokeText(actor.name ?? '', actor.x, top);
  g.fillStyle = '#f0b429';
  g.fillText(actor.name ?? '', actor.x, top);
  g.restore();
}

function drawPlayer(g: Painter, s: GameState): void {
  const p = s.player;
  // 联机撤离成功后本人从世界里消失，等结算面板带回大厅；不画倒地尸体。
  if (p.extracted) return;
  // 霜序旋转技：V 层按 15fps / 12 帧 / 30° 档位算朝向，不写回 p.face（S 层进 hash）。
  const spinFace = p.spin === null ? p.face : (Math.floor(s.t * 15) % 12) * (Math.PI / 6);
  // 本机阵亡同样要倒地：PVP 里死者还留在场上，全屏结束遮罩只有 PVE 才有。
  // 残影 / 无敌环 / 武器 / 施法球 / 状态标记全都不该跟着尸体走。
  if (isDown(p)) {
    drawDownedKnight(g, p, downProgress(p));
    return;
  }
  // `weaponSlots` holds authored item ids ("10006"), never the visual category,
  // so comparing against 'longsword' made an equipped weapon still draw as
  // bare hands (short grey sword). Any weapon in the active slot is armed.
  const weaponId = activeWeapon(s);
  const armed = weaponId !== null;
  const moving = Math.sqrt((p.vx) * (p.vx) + (p.vy) * (p.vy)) > 20;
  // Walk pose and pixel bob both come from the DISTANCE walked, so the feet
  // never slide and a standing body never treads in place.
  const frame = Math.floor(p.stride);
  const bob = moving && frame % 2 === 1 ? 1 : 0;
  const rig = facingOf(spinFace);
  // 霜刃：V 层读 frostSlash 事件驱动本体挥剑（不是凭空生成一把冰剑）。
  // 只认主 fx（0.85s）：frostMark 残留通道 max=3.2s，不能让它驱动本体挥剑 3 秒。
  const bladeFx = s.skillFx.find((f) => f.kind === 'frostSlash' && f.max <= 1);
  const bladeU = bladeFx === undefined ? 0
    : Math.min(1, 1 - bladeFx.life / Math.max(0.001, bladeFx.max));
  const swing = p.attackFx > 0 ? 1 - p.attackFx / PLAYER_SWING_TIME
    : (p.spin !== null ? 1 - (Math.floor(s.t * 15) % 6) / 6
      : (bladeFx !== undefined ? 1 - bladeU : 0));
  // 施法中：手臂一直举着（读条姿态），不跟挥砍动画；冲锋中：整体抬起 2px，读作「扑出去」。
  const casting = p.castPose > 0;
  // 霜锋秘仪：读条期角色跃起并举剑，落地帧正好是劈下（V 层 y 偏移，不进 hash）。
  const verdictCast = p.cast?.id === 'ult_dionysus';
  const vl = p.verdictLeap;
  // 先高高跃起（46px）再一下砸过去：S 层 p.x/p.y 由 updateVerdictLeap 逐帧推进，
  // 相机跟随逻辑坐标，这里只做竖直方向的跃起偏移，不做任何平移插值。
  const leap = vl === null ? 0
    : (vl.ticks > 6 ? ((12 - vl.ticks) / 6) * 46 : Math.max(0, vl.ticks / 6) * 46);
  const armSwing = (verdictCast || vl !== null) ? 0.9 : (casting ? 0.12 : swing);
  const lunge = p.dash === null ? 0 : 2;
  const drawX = p.x;
  const drawY = p.y - leap;

  for (const mark of p.trail) {
    g.save();
    g.globalAlpha = Math.max(0, mark.life / 0.42) * 0.3;
    g.fillStyle = '#67e8f9';
    const size = 6;
    g.fillRect(Math.round(mark.x) - size, Math.round(mark.y) - 30, size * 2, size * 5);
    g.restore();
  }

  shadow(g, drawX, drawY + 2, 24, 9, 0.45);

  if (p.invuln > 0 && p.dodge > 0) {
    drawPixelRing(g, drawX, drawY + 2, 26, 11, '#67e8f9', { alpha: 0.85, lineWidth: 2 });
  }

  const knightBody = knightBodyOf(weaponId, gearLookOf(p.runInventory?.equipped));
  const knightFrame = swing > 0 ? Math.floor(swing * 3) : (moving ? frame : 0);
  const knightAction: 'run' | 'swing' = swing > 0 ? 'swing' : 'run';
  const paintBody = (): void => {
    drawBody(g, knightBody, drawX, drawY - bob - lunge, {
      frame: knightFrame,
      face: spinFace,
      flash: p.hurt > 0,
      action: knightAction,
    });
  };
  // 持械手臂画在身体的**近侧**：正对 / 侧身时在身体前面（看得见握柄），
  // 背对时手已经转到身体另一侧，必须先画、让身体盖住它 —— 否则剑会"穿过"
  // 后背（用户 2026-11-17 的截图：向上走时剑挡在人物前面）。
  const paintArm = (showLimb = true): void => {
    drawWeaponArm(
      g,
      KNIGHT_ARM,
      armed ? itemModel(itemArtOf(weaponId)) : null,
      drawX,
      drawY - bob - lunge,
      spinFace,
      armSwing,
      p.hurt > 0,
      armed ? 1 : 1,
      showLimb,
      gripScreenOf(knightBody, spinFace, knightFrame, knightAction),
      weaponKindOf(weaponId),
    );
  };
  // 遮挡按「右手侧方位 φ + 朝向」算：sin(face+φ)<0 时武器在身体远侧，先画武器、
  // 后画身体让它被盖住。三类武器统一 φ=+45°（被挡 135°–315°）；弓 / 法杖曾用
  // 0°，朝左正好落在切换点 ⇒ 远侧的武器盖在身前（2026-12-06 实机），见 voxel.ts。
  if (weaponBehind(spinFace, gripPhiOf(weaponId))) {
    paintArm();
    paintBody();
  } else {
    paintBody();
    paintArm();
  }

  // 举杖：拳头上托一颗发光的法力球（读条时它一直在，越接近完成越大）。
  if (casting) {
    const hand = handPose(drawX, drawY - bob - lunge, spinFace, 0.12);
    const pulse = 0.5 + 0.5 * Math.sin(s.t * 14);
    drawPixelGlow(g, hand.x, hand.y, 11 + pulse * 4, 9 + pulse * 3, '#8be9fd', 0.34);
    g.fillStyle = '#cfe8ff';
    g.fillRect(Math.round(hand.x) - 3, Math.round(hand.y) - 3, 6, 6);
    g.fillStyle = '#8be9fd';
    g.fillRect(Math.round(hand.x) - 1, Math.round(hand.y) - 7, 2, 4);
  }

  // 玩家也会中状态（踩到自己的火墙、被减速…）：头顶同样给一排标记，
  // 否则「我为什么走不动了」在画面上完全读不出来。
  drawStatusMarks(g, drawX, drawY, p.statuses, bodyHeight(KNIGHT));
}

/**
 * 怪物的身体与手上的东西 —— 这里必须按 `monster.xlsx` 的 id 分开。
 *
 * 2026-11-18 之前只有一个 `monsterId === '200001'` 的分支，剩下的全给钢剑：
 * 于是骷髅法师（100002）站在地图上和剑士长得一模一样，玩家看不出「这只马上
 * 要丢火球」。三种怪三种剪影：剑士 = 剑、弓手 = 弓、法师 = 法杖 + 紫袍。
 *
 * 弓手是**非指向性**射箭（`monster-skills.ts` 的决定），所以弓要读得出来：
 * 「站着不动的那只在瞄你」是唯一的躲闪预告。
 */
const ARCHER_ID = '200001';
const MAGE_ID = '100002';

/** 按 monsterId 表驱动分派身体 / 识别件，不再只认两个特例（名录 §3）。 */
const MONSTER_BODY_LOADERS: Record<string, () => BodyModel> = {
  '100002': () => SKELETON_MAGE,
  '200001': () => SKELETON_ARCHER,
  '100003': () => SKELETON_DRUDGE,
  '100004': () => SKELETON_GUARD,
  '200002': () => SKELETON_SLINGER,
  '200003': () => SKELETON_PIPER,
  // 大体型模型惰性构建，打包 Worker 校验阶段不组装 11 套 pose。
  '300001': agoraCenturion,
  '300002': stoaPriest,
  '300003': tartarusColossus,
  '300004': aegeanKeykeeper,
  '900001': vaultWarden,
};
const MONSTER_WEAPONS: Record<string, string> = {
  // 法师回归（2026-12-10）：3d37fef「三种怪三种剪影」里法师竖举 staff:gem，
  // 名录表驱动改造换成这张表时漏了 100002，回落到默认 '10001' 钢剑，
  // 于是紫袍法师拿剑丢暗影弹。挂 'staff:gem' 才会走 drawMageStaff 竖举姿态。
  '100002': 'staff:gem',
  '200001': 'bow:steel',
  '100003': 'pick:steel',
  '100004': 'spear:steel',
  '200002': 'slag:orange',
  '200003': 'flute:gem',
  // 精英 / Boss（2026-12-07 用户）：远程拿法杖、近战拿剑，不再清一色全是剑。
  // 精英 / Boss 不再拿最低阶 `10001`（blade 16、无纹无宝石）：
  // 精英用 `10005`（blade 34、橙金 + 符文 + 翼），Boss 用 `10006`（blade 38、冰色
  // + 7 符文 + 5 翼 + 锯齿 + 尖刺 + 穗）。再按 0.9×auraScale 随体型放大，
  // 84 / 112 格的怪分别拿到约 46 / 68 格的剑，不再是最低级短剑放大版。
  '300001': '10005',
  '300002': 'staff:gem',
  '300003': '10005',
  '300004': 'staff:gem',
  '900001': '10006',
};

/** 由武器键决定挂持方式：法杖竖直举、弓站定瞄准、其余走挥砍腕角。 */
function skeletonWeaponKind(sk: Skeleton): 'bow' | 'staff' | 'sword' {
  const key = MONSTER_WEAPONS[sk.monsterId] ?? '10001';
  if (key.startsWith('bow')) return 'bow';
  if (key.startsWith('staff')) return 'staff';
  return 'sword';
}

function skeletonBody(sk: Skeleton): BodyModel {
  const load = MONSTER_BODY_LOADERS[sk.monsterId];
  return load === undefined ? SKELETON : load();
}

function skeletonWeapon(sk: Skeleton): VoxelModel {
  return itemModel(MONSTER_WEAPONS[sk.monsterId] ?? '10001');
}

/**
 * 法师的法杖**单独画、竖直举着**。
 *
 * 不能复用 `drawWeaponArm` 的挥砍旋转：那套旋转把武器的 +y 轴转到腕角方向，
 * 一根细杆顶个球被转到斜下方，立刻读成「拄着扫帚的老头」。竖直是法杖唯一的
 * 识别剪影 —— 它不需要挥砍动画，只有举着。
 */
function drawMageStaff(
  g: Painter, sk: Skeleton, x: number, y: number, showLimb: boolean,
  grip?: { x: number; y: number }, scale = 0.9, blade: VoxelModel = itemModel('staff:gem'),
): void {
  // 与主角 / 其他骷髅同源：握点取当前 pose 的 handL 投影，不再用旧屏幕 handPose。
  const raw = handPose(x, y, sk.face, 0);
  const hand = grip !== undefined ? { x: x + grip.x, y: y + grip.y, arm: raw.arm } : raw;
  const k = scale / 0.9;
  // 与 `drawWeaponArm` 同源：模型下移 `gripOffset*scale`，皮革握把才落在拳头上。
  // 旧版 `hand.y - 22*k` 把整根法杖上提（体型放大后 33 / 44px），读成悬浮在头顶。
  const hold = (blade.gripOffset ?? 0) * scale;
  const drawY = hand.y + hold;
  const tilt = Math.cos(sk.face) * 0.1;
  drawVoxel(g, blade, hand.x, drawY, {
    rotation: tilt,
    scale,
    flash: sk.hit > 0,
  });
  // 法力球的光晕跟着法杖顶端算，不再在锚点上再叠一次 -22*k。
  const top = drawY - (modelHeight(blade, scale) - hold);
  drawPixelGlow(g, hand.x - Math.sin(tilt) * 12 * k, top, 12 * k, 11 * k, '#a7f3ff', 0.42);
  if (showLimb) {
    drawLimb(
      g,
      SKELETON_ARM,
      x + shoulderOffset(sk.face),
      y - SHOULDER_Y * k + shoulderOffsetY(sk.face),
      hand.arm,
      { flash: sk.hit > 0, scale: k },
    );
  }
}

/**
 * 头顶的状态条（设计 8.8「debuff 在画面上看不见就等于不存在」）。
 *
 * 一行小方块，每个状态一块：颜色来自注册表，硬控件上盖一道横杠（读作「被禁住」），
 * 叠层的（毒）右下角点一个白点。位置在血条上方，不抢血条的位置。
 */
function drawStatusMarks(
  g: Painter,
  x: number,
  y: number,
  statuses: readonly { id: StatusId; stacks: number }[],
  heightPx: number,
): void {
  if (statuses.length === 0) return;
  const cell = 10;
  const shown = statuses.slice(0, 6);
  const top = Math.round(y) - heightPx - 22;
  const startX = Math.round(x) - (shown.length * cell) / 2 + 1;
  for (let i = 0; i < shown.length; i += 1) {
    const st = shown[i]!;
    const def = statusDef(st.id);
    const x = startX + i * cell;
    g.fillStyle = 'rgba(6,12,18,0.78)';
    g.fillRect(x, top, 8, 8);
    g.fillStyle = def.color;
    g.fillRect(x + 1, top + 1, 6, 6);
    if (def.category === 'hard') {
      g.fillStyle = '#050a12';
      g.fillRect(x + 1, top + 3, 6, 2);
    }
    if (st.stacks > 1) {
      g.fillStyle = '#ffffff';
      g.fillRect(x + 5, top + 5, 2, 2);
    }
  }
}

/**
 * 状态的身体表现：冻结结冰、石化褪色、点燃冒火、中毒冒绿泡、流血滴地。
 *
 * 全部由 `s.t` 与状态剩余时长驱动，绘制层不自己存动画帧 —— 截图与录像里
 * 「他确实被冻住了」必须看得出来。
 */
function drawStatusAura(g: Painter, s: GameState, sk: Skeleton, scale = 1): void {
  if (sk.statuses.length === 0) return;
  // 等距怪高一档：状态特效整体按同一倍率放大，方块仍是整数倍硬边。
  g.save();
  if (scale !== 1) {
    g.translate(Math.round(sk.x), Math.round(sk.y));
    g.scale(scale, scale);
    g.translate(-Math.round(sk.x), -Math.round(sk.y));
  }
  for (const st of sk.statuses) {
    const def = statusDef(st.id);
    if (st.id === 'freeze' || st.id === 'slow') {
      // 脚下冰环 + 三块立起来的冰晶。
      drawPixelRing(g, sk.x, sk.y, 22, 9, '#8be9fd', { alpha: 0.55, lineWidth: 2 });
      for (let i = 0; i < 3; i += 1) {
        const ang = st.left * 1.2 + i * 2.1;
        g.fillStyle = i % 2 === 0 ? '#cfe8ff' : '#8be9fd';
        g.fillRect(
          Math.round(sk.x + Math.cos(ang) * 16) - 2,
          Math.round(sk.y - 6 - Math.abs(Math.sin(ang)) * 10) - 4,
          5, 8,
        );
      }
    } else if (st.id === 'burn') {
      // 火苗：三簇按时间往上跳的橙块。
      for (let i = 0; i < 3; i += 1) {
        const phase = (s.t * 3 + i / 3) % 1;
        g.globalAlpha = 0.85 * (1 - phase);
        g.fillStyle = i === 1 ? '#ffd166' : '#fb923c';
        g.fillRect(
          Math.round(sk.x - 10 + i * 9) - 2,
          Math.round(sk.y - 20 - phase * 24) - 3,
          5, 6,
        );
        g.globalAlpha = 1;
      }
    } else if (st.id === 'poison') {
      // 绿气泡：按剩余时间错开，层数越多越密。
      for (let i = 0; i < Math.min(5, st.stacks + 1); i += 1) {
        const phase = (s.t * 1.3 + i * 0.31) % 1;
        g.globalAlpha = 0.8 * (1 - phase);
        g.fillStyle = '#4ade80';
        g.fillRect(Math.round(sk.x - 12 + i * 6) - 2, Math.round(sk.y - 14 - phase * 26) - 2, 4, 4);
        g.globalAlpha = 1;
      }
    } else if (st.id === 'bleed') {
      // 血滴：脚下两块暗红，随时间闪。
      g.globalAlpha = 0.55 + 0.3 * Math.sin(s.t * 9);
      g.fillStyle = '#a01b1b';
      g.fillRect(Math.round(sk.x) - 9, Math.round(sk.y) - 3, 7, 3);
      g.fillRect(Math.round(sk.x) + 3, Math.round(sk.y) - 1, 5, 2);
      g.globalAlpha = 1;
    } else if (def.category === 'element') {
      // 其它元素附着：身上绕一圈该色的小方块。
      for (let i = 0; i < 4; i += 1) {
        const ang = s.t * 2 + i * Math.PI / 2;
        g.fillStyle = def.color;
        g.fillRect(
          Math.round(sk.x + Math.cos(ang) * 18) - 2,
          Math.round(sk.y - 24 + Math.sin(ang) * 12) - 2,
          4, 4,
        );
      }
    }
  }
  g.restore();
}

function drawSkeleton(g: Painter, s: GameState, sk: Skeleton): void {
  if (!sk.alive) {
    drawShadow(g, sk.x, sk.y, 24, 9, 0.28);
    drawVoxel(g, CORPSE, sk.x, sk.y + 2, { alpha: 0.55 });
    return;
  }

  // 石化：动作停止（固定站姿）+ 色调转灰（设计 8.8「灰化 + 动画停止」）。
  const petrified = sk.statuses.some((st) => st.id === 'petrify');
  const frozen = sk.statuses.some((st) => st.id === 'freeze');
  const rig = facingOf(sk.face);
  const frame = Math.floor(sk.stride);
  const bob = sk.moving && !petrified && frame % 2 === 1 ? 1 : 0;
  // A strike leans the whole body in; the arm does the rest.
  const swing = sk.swing > 0 ? 1 - sk.swing / MONSTER_SWING_TIME : 0;
  const lean = swing > 0 ? Math.cos(sk.face) * 4 * Math.sin(swing * Math.PI) : 0;

  // 体型阶梯（2026-12-07）：普通 56 / 精英 84 / Boss 112 格，V 层环 / 影子 /
  // 武器尺寸与握点按同一倍率派生，否则大怪的剑会挂在腰上、脚下环小一圈。
  const body = skeletonBody(sk);
  const auraScale = bodyHeight(body) / 56;
  shadow(g, sk.x, sk.y + 2, 21 * auraScale, 8 * auraScale, 0.42);
  drawStatusAura(g, s, sk, auraScale);
  const paintBody = (): void => {
    // 全部怪与主角同一条 bake(yaw) 真投影，只换骨皮装饰与体型。
    drawBody(g, body, sk.x + lean, sk.y - bob, {
      frame: sk.moving && !petrified ? frame : 0,
      face: sk.face,
      flash: sk.hit > 0 || frozen,
    });
  };
  // 与玩家同一条规则：背对时武器在身后的那一侧，先画再让身体盖住。
  // 握点改为当前 pose 的 handL 投影（与主角同源），不再是旧屏幕 handPose，
  // 否则武器浮在手边；武器尺寸按体型倍率放大。
  const footY = sk.y - bob;
  const grip = gripScreenOf(body, sk.face, sk.moving && !petrified ? frame : 0, 'run');
  const kind = skeletonWeaponKind(sk);
  const paintArm = (showLimb = true): void => {
    if (kind === 'staff') {
      drawMageStaff(g, sk, sk.x + lean, footY, showLimb, grip, 0.9 * auraScale, skeletonWeapon(sk));
      return;
    }
    drawWeaponArm(
      g,
      SKELETON_ARM,
      skeletonWeapon(sk),
      sk.x + lean,
      footY,
      sk.face,
      // 弓手是竖直举弓瞄准，拉弦不是抡砍：别让剑式挥砍弧线把弓甩出去。
      kind === 'bow' ? 0 : swing,
      sk.hit > 0,
      0.9 * auraScale,
      showLimb,
      grip,
      kind === 'bow' ? 'bow' : 'sword',
      false,
    );
  };
  if (weaponBehind(sk.face, GRIP_PHI[kind])) {
    paintArm();
    paintBody();
  } else {
    paintBody();
    paintArm();
  }

  // 石化 / 冻结的覆盖层：几块半透明的方块，不是整屏滤镜（体素红线：不用渐变）。
  if (petrified) {
    g.save();
    g.globalAlpha = 0.35;
    g.fillStyle = '#9a9584';
    for (let i = 0; i < 4; i += 1) {
      g.fillRect(Math.round(sk.x) - 12 + i * 7, Math.round(sk.y) - bodyHeight(body) + 6, 6, bodyHeight(body) - 8);
    }
    g.restore();
  }

  // Health bar above the head: hard blocks, no rounded pill.
  const w = 44;
  const top = Math.round(sk.y) - bodyHeight(body) - 10;
  g.fillStyle = 'rgba(6,12,18,0.85)';
  g.fillRect(Math.round(sk.x) - w / 2 - 2, top, w + 4, 8);
  g.fillStyle = '#ff6b6b';
  g.fillRect(Math.round(sk.x) - w / 2, top + 2, (w * Math.max(0, sk.hp / sk.maxHp)), 4);
  g.fillStyle = 'rgba(255,255,255,0.18)';
  g.fillRect(Math.round(sk.x) - w / 2, top + 2, (w * Math.max(0, sk.hp / sk.maxHp)), 2);
  // 状态标记画在血条之上：先读「他中了什么」，再读「还剩多少血」。
  drawStatusMarks(g, sk.x, sk.y, sk.statuses, bodyHeight(body));
}

/**
 * Authored quality → name colour. The plate is the only place the item's
 * identity is readable, so the colour has to come from the drop, not from a
 * hard-coded sword label.
 */
const QUALITY_COLOR: Record<string, string> = {
  白: '#e8eef5',
  绿: '#4ade80',
  蓝: '#60a5fa',
  紫: '#c084fc',
  橙: '#fb923c',
};

function qualityColor(quality?: string): string {
  return quality !== undefined && QUALITY_COLOR[quality] !== undefined
    ? QUALITY_COLOR[quality]!
    : '#ffd166';
}

/**
 * 传送门。地面光环 + 石门 + 门顶的三段进度。
 *
 * 亮起来就是「正在被引导」：门洞光幕换 `PORTAL_OPEN`，头顶三段条一段段填满。
 * 这不是装饰 —— 玩家要能在被怪追的时候一眼读出还剩多久。
 */
function drawPortal(g: Painter, portal: Portal): void {
  if (portal.state === 'spent') {
    // 次数耗尽的死门：没有光，只剩一座灰掉的石框。
    drawVoxel(g, PORTAL_FRAME, portal.x, portal.y, { alpha: 0.45 });
    return;
  }
  const channeling = portal.progress > 0;
  const ringColor = portal.inRange ? '#ffd166' : '#67e8f9';
  drawPixelRing(g, portal.x, portal.y, PORTAL_RADIUS * 0.6, PORTAL_RADIUS * 0.28, ringColor, {
    alpha: portal.inRange ? 0.85 : 0.32,
    fill: portal.inRange ? 0.28 : 0,
  });
  // 门洞里的能量场：两层像素抖动光（外层淡、内层亮）。引导越满越亮，
  // 但封顶在 0.62，免得把石框和进度条压没了。
  const energy = channeling ? 0.62 : 0.24;
  drawPixelGlow(g, portal.x, portal.y - 28, 30, 26, '#67e8f9', energy * 0.55);
  drawPixelGlow(g, portal.x, portal.y - 28, 17, 16, '#a7f3ff', energy);
  drawVoxel(g, PORTAL_FRAME, portal.x, portal.y);

  if (!channeling) return;
  const w = 66;
  const h = 8;
  const x = portal.x - w / 2;
  const y = portal.y - 78;
  g.fillStyle = 'rgba(8,16,24,0.88)';
  g.fillRect(x - 2, y - 2, w + 4, h + 4);
  const seg = w / PORTAL_STAGE_COUNT;
  const filled = portal.progress * w;
  for (let i = 0; i < PORTAL_STAGE_COUNT; i += 1) {
    const sw = Math.max(0, Math.min(seg - 2, filled - i * seg));
    // 填满一段就点亮一段：三段 = 音效 / 光效的三个节点。
    g.fillStyle = sw >= seg - 2 ? '#67e8f9' : '#2b6d80';
    g.fillRect(Math.round(x + i * seg + 1), y, Math.max(2, Math.round(sw)), h);
  }
}

/**
 * 可破坏物（设计 10.5）。
 *
 * 三件事必须在画面里读出来：① 这是个能砸的东西（模型 + 悬停白圈 + 名字）；
 * ② 砸到哪儿了（头顶进度条，和读条 / 引导门同一套画法）；
 * ③ 已经砸过了（残骸，随时间淡出；淡完就什么都不画）。
 *
 * 判「砸开没有」只看 `obj.broken`：残骸倒计时归零**不代表**箱子回来了
 * （2026-11-16 的 bug 就是拿残骸秒数当状态，6 秒后木箱原地复活）。
 */
function drawDestructible(g: Painter, s: GameState, obj: DestructibleObj): void {
  const def = destructibleDef(obj.kind);
  if (obj.broken) {
    if (obj.rubble <= 0) return;   // 残骸已经散尽：地上什么都没有
    // 残骸：几块散落的木板，2 秒内淡出。留在地上就是为了「这里被我砸过」这一步可读。
    const alpha = Math.min(1, obj.rubble / 2);
    g.globalAlpha = alpha;
    shadow(g, obj.x, obj.y + 2, 16, 6, 0.28);
    const bits: readonly (readonly [number, number, number, number, string])[] = [
      [-15, -3, 8, 4, '#5c3a18'], [6, -5, 9, 5, '#8a5a2b'],
      [-6, 1, 10, 3, '#6b3f0e'], [2, -12, 5, 4, '#b07a3f'],
    ];
    for (const [dx, dy, bw, bh, color] of bits) {
      g.fillStyle = color;
      g.fillRect(Math.round(obj.x + dx), Math.round(obj.y + dy), bw, bh);
    }
    g.globalAlpha = 1;
    return;
  }

  const hovered = s.hoverDestructible === obj.uid;
  shadow(g, obj.x, obj.y + 2, 18, 7, 0.34);
  if (hovered || obj.smashing) {
    drawPixelRing(g, obj.x, obj.y + 2, 26, 11, '#f8fafc', { alpha: 0.7, lineWidth: 1 });
  }
  const model = destructibleModel(obj.kind);
  if (model !== null) {
    drawVoxel(g, model, obj.x, obj.y, { alpha: 1 });
  } else {
    // 没登记模型的 kind：画个占位方块，而不是借别人的模型（骗人比不画更糟）。
    g.fillStyle = '#8a5a2b';
    g.fillRect(Math.round(obj.x) - 20, Math.round(obj.y) - 34, 40, 34);
  }

  if (obj.smashing && obj.progress > 0) {
    const w = 62;
    const h = 7;
    const x = Math.round(obj.x - w / 2);
    const y = Math.round(obj.y - 58);
    g.fillStyle = 'rgba(8,16,24,0.88)';
    g.fillRect(x - 2, y - 2, w + 4, h + 4);
    g.fillStyle = '#ffd166';
    g.fillRect(x, y, Math.round(w * Math.min(1, obj.progress)), h);
    text(g, `${def.name} ${Math.round(obj.progress * 100)}%`, obj.x, y - 10, 11, '#ffd166', 'center', '700');
  } else if (hovered) {
    text(g, def.name, obj.x, obj.y - 48, 11, '#f8fafc', 'center', '700');
  }
}

/* 正中圣库同样不发光：只靠金色地砖 / 金檐做「高价值」读法。
 * 原来的常驻金光柱已随「地图装饰不得自发光」一起删除。 */

function drawDrop(g: Painter, drop: Drop, hovered: boolean): void {
  // Quantise the float to whole pixels: a voxel item hovers in 1px steps.
  const float = Math.round(Math.sin(drop.t * 3) * 3);
  const color = qualityColor(drop.quality);
  // 喷射式掉落（2026-11-17）：物品本体沿抛物线飞，影子始终贴着它的地面投影。
  // 落点 / 名牌 / 拾取判定都不读这里 —— 纯表现，点名字牌走过去落地即拾取。
  const pose = dropFlightPose(drop);
  shadow(g, pose.x, pose.groundY + 2, hovered ? 13 : 10, hovered ? 5 : 4, 0.34);
  // 尸体遗物（设计 4）：脚下一圈冷白虚线。普通战利品没有这圈，
  // 所以「地上这堆是我上一局掉的」一眼就能读出来 —— 不用靠名字牌去猜。
  if (drop.fromDeathDrop === true) {
    drawPixelRing(g, pose.x, pose.groundY + 2, 22, 10, '#dff1ff', { alpha: hovered ? 0.75 : 0.45, lineWidth: 1 });
  }
  // Blocky aura instead of a radial gradient: same read, same grid.
  const bodyY = (pose.airborne ? pose.y : drop.y + 4) + float;
  drawPixelGlow(g, pose.x, bodyY - 8, hovered ? 26 : 20, hovered ? 22 : 17, color,
    hovered ? 0.34 : 0.22);

  // 收藏品优先画内嵌图集的 AI 位图（等比居中、短边留白）。图集未解码好时
  // **留白**（光晕 / 影子 / 名字牌仍在，玩家知道地上有东西），下一帧 paint 自然补上；
  // 绝不落回 treasure:accent 的彩色体素方块。只有非收藏品才画体素模型。
  // 浮动、影子、品质色方块光晕、悬停圈两种画法共用，判据仍是 drop 本体。
  const ICON_BOX = 36;
  const iconX = pose.x - ICON_BOX / 2;
  const iconY = bodyY - ICON_BOX;
  // 爆出飞行的 0.58s 里位图也要翻滚：与体素支路共用 `flight.t * 9` 的旋转量
  // 和侧压扁，落地后回到静态图标（常驻慢转只给体素）。
  // 此处 canvas 还挂着相机 translate，旋转必须在 save/restore 内绕图标盒中心做。
  const tumble = pose.airborne;
  if (tumble) {
    g.imageSmoothingEnabled = false;
    g.save();
    g.translate(pose.x, iconY + ICON_BOX / 2);
    g.rotate(drop.flight!.t * 9);
    g.scale(Math.max(0.55, Math.abs(Math.cos(drop.t * 1.3))), 1);
    g.translate(-pose.x, -(iconY + ICON_BOX / 2));
  }
  const drawn = drawCollectibleIcon(g, drop.itemId ?? '', iconX, iconY, ICON_BOX, ICON_BOX);
  if (tumble) g.restore();
  if (!drawn && !hasCollectibleIcon(drop.itemId ?? '')) {
    // 落地后静止立在地面上：不歪、不挤压，只剩上面共用的整像素上下浮动。
    // 喷出飞行期仍保留翻滚 + 侧压扁（与位图支路的 tumble 同源）。
    const art = itemArtOf(drop.itemId, drop.quality);
    drawVoxel(g, itemModel(art), pose.x, bodyY, {
      ...(pose.airborne
        ? { rotation: drop.flight!.t * 9, squash: Math.max(0.55, Math.abs(Math.cos(drop.t * 1.3))) }
        : {}),
      scale: 0.95,
    });
  }
  if (hovered) {
    drawPixelRing(g, pose.x, pose.groundY + 2, 17, 7, color, { alpha: 0.85, lineWidth: 2 });
  }
}

/**
 * Name plates are drawn AFTER every body, so a monster standing on the loot
 * can never hide the name the player is meant to click. `layoutDrops()` keeps
 * every plate above its OWN drop and only lifts / shifts it when plates would
 * overlap; the plate still on its own anchor (index 0, column 0) keeps the
 * connector notch pointing at that drop.
 *
 * Presentation only -- `dropAtPoint()` hit-tests the very same boxes.
 */
function drawDropLabels(g: Painter, s: GameState): void {
  for (const drop of s.drops) {
    const rect = dropLabelRect(drop);
    if (rect === null) continue;
    const active = s.hoverDrop === drop.uid;
    const color = qualityColor(drop.quality);
    const cx = rect.x + rect.w / 2;

    g.save();
    // 没被错开的牌才正对着自己的散落物，小尖角只画在这种牌下面。
    if (rect.index === 0 && rect.column === 0) {
      g.globalAlpha = active ? 0.95 : 0.6;
      g.fillStyle = active ? '#ffffff' : 'rgba(160,182,200,0.9)';
      g.fillRect(Math.round(cx) - 3, Math.round(rect.y + rect.h), 6, 3);
      g.fillRect(Math.round(cx) - 1, Math.round(rect.y + rect.h) + 3, 2, 2);
    }

    g.globalAlpha = active ? 1 : 0.9;
    g.fillStyle = active ? 'rgba(26,38,50,0.97)' : 'rgba(8,16,24,0.86)';
    roundRect(g, rect.x, rect.y, rect.w, rect.h, rect.h / 2);
    g.fill();
    g.strokeStyle = active ? '#ffffff' : color;
    g.lineWidth = active ? 2 : 1;
    roundRect(g, rect.x, rect.y, rect.w, rect.h, rect.h / 2);
    g.stroke();
    text(g, dropLabelName(drop), cx, rect.y + rect.h / 2 + 0.5, 12,
      active ? '#ffffff' : color, 'center', '700');
    g.restore();
  }
}

function drawParticles(g: Painter, s: GameState): void {
  for (const part of s.particles) {
    g.save();
    g.globalAlpha = Math.max(0, Math.min(1, part.life / part.max));
    g.fillStyle = part.color;
    const size = Math.max(2, Math.round(part.size));
    g.fillRect(Math.round(part.x) - size, Math.round(part.y) - size, size * 2, size * 2);
    g.restore();
  }
}

/** Ground marker for the active move order (click waypoint / held-cursor follow). */
/**
 * 伤害跳字（纯 V 层）。事件由两个伤害出口在 S 上生成，`damagePopStyle()` 只按
 * 本机座位决定「画不画、多大、什么颜色」：与我无关的一律不画，玩家交锋大字、
 * 怪物交锋小字。数字画在受击者头顶、向上飘并淡出，硬描边保证在亮地砖上读得清。
 */
function drawDamagePops(g: Painter, s: GameState, me: string): void {
  for (const pop of s.damagePops) {
    const style = damagePopStyle(pop, me);
    if (style === null) continue;
    const age = 1 - Math.max(0, pop.life) / pop.max;
    const x = Math.round(pop.x + pop.drift);
    const y = Math.round(pop.y - age * 26);
    const value = String(Math.max(1, Math.round(pop.amount)));
    g.save();
    g.globalAlpha = Math.max(0, Math.min(1, (1 - age) * 1.8));
    g.font = `800 ${style.size}px ${FONT}`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.lineWidth = Math.max(2, Math.round(style.size / 6));
    g.strokeStyle = '#12161d';
    g.strokeText(value, x, y);
    g.fillStyle = style.color;
    g.fillText(value, x, y);
    g.restore();
  }
}

function drawMoveTarget(g: Painter, s: GameState): void {
  // 阵亡者已经不行动了（`stepAll` 跳过 hp<=0 的玩家），别再给尸体留一条
  // 「目的地」引导线 —— PVP 不置 gameOver，光靠上面三个条件会一直挂着。
  if (s.moveMode === 'idle' || s.gameOver || s.cleared || isDownHp(s.hp)) return;
  const follow = s.moveMode === 'follow';
  const color = follow ? '#ffd166' : '#67e8f9';
  const pulse = 0.5 + 0.5 * Math.sin(s.t * 8);
  const r = Math.round((follow ? 16 : 13) + pulse * 3);
  const { x, y } = s.target;

  g.save();
  // Dashed guide from the player to the active waypoint -- stepped, not smooth.
  g.globalAlpha = 0.4;
  g.fillStyle = color;
  const dx = x - s.player.x;
  const dy = y - s.player.y;
  const dist = Math.sqrt((dx) * (dx) + (dy) * (dy));
  const steps = Math.max(1, Math.floor(dist / 14));
  for (let i = 0; i < steps; i += 2) {
    const t = i / steps;
    g.fillRect(
      Math.round(s.player.x + dx * t) - 1,
      Math.round(s.player.y + dy * t) - 1,
      3, 3,
    );
  }

  drawPixelRing(g, x, y, r + 8, (r + 8) * 0.5, color, { alpha: 0.35, lineWidth: 2 });
  drawPixelRing(g, x, y, r, r * 0.5, color, { alpha: follow ? 0.95 : 0.8, lineWidth: 2 });
  g.fillStyle = color;
  g.fillRect(Math.round(x) - 4, Math.round(y) - 1, 9, 2);
  g.fillRect(Math.round(x) - 1, Math.round(y) - 4, 2, 9);
  g.restore();
}

/** Highlight the single enemy OR rival player locked by a pending attack order. */
function drawTargetLock(g: Painter, s: GameState): void {
  if (!s.attackOrder) return;
  const pulse = 0.5 + 0.5 * Math.sin(s.t * 9);
  // PVP：锁的是另一个玩家。用与怪同一个红环，玩家一眼知道这一刀会落在谁身上。
  if (s.targetPlayerId !== null) {
    const foe = s.remotes.find((p) => p.id === s.targetPlayerId);
    if (foe === undefined || foe.hp <= 0) return;
    drawPixelRing(g, foe.x, foe.y + 2, 28 + pulse * 3, 11 + pulse, '#ff6b6b', { alpha: 0.85, lineWidth: 3 });
    drawPixelRing(g, foe.x, foe.y + 2, 36 + pulse * 4, 15 + pulse * 1.5, '#ff6b6b', { alpha: 0.5, lineWidth: 2 });
    text(g, '目标', foe.x, foe.y - bodyHeight(KNIGHT) - 22, 11, '#ff9b9b', 'center', '700');
    return;
  }
  if (s.targetEnemy === null) return;
  const sk = s.skeletons[s.targetEnemy];
  if (sk === undefined || !sk.alive) return;
  // 环按体型阶梯派生（普通 56 / 精英 72 / Boss 88 格）。
  const aura = bodyHeight(skeletonBody(sk)) / 56;
  drawPixelRing(g, sk.x, sk.y + 2, (28 + pulse * 3) * aura, (11 + pulse) * aura, '#ff6b6b', { alpha: 0.85, lineWidth: 3 });
  drawPixelRing(g, sk.x, sk.y + 2, (36 + pulse * 4) * aura, (15 + pulse * 1.5) * aura, '#ff6b6b', { alpha: 0.5, lineWidth: 2 });
  text(g, '目标', sk.x, sk.y - bodyHeight(skeletonBody(sk)) - 22, 11, '#ff9b9b', 'center', '700');
}

/**
 * Hover feedback: the living skeleton under the free cursor gets a soft ring
 * at its feet. The page ALSO switches the mouse pointer to a sword for the
 * same index (meta-ui/shell-bridge.js), so "can I click this one?" is answered
 * twice. Pure presentation -- it never orders anything.
 */
function drawHoverMark(g: Painter, s: GameState): void {
  if (s.hoverEnemy === null || s.gameOver || s.cleared || isDownHp(s.hp)) return;
  const sk = s.skeletons[s.hoverEnemy];
  if (sk === undefined || !sk.alive) return;
  // A locked target already owns the red ring + 「目标」 label; do not double up.
  if (s.attackOrder && s.targetEnemy === s.hoverEnemy) return;
  const pulse = 0.5 + 0.5 * Math.sin(s.t * 7);
  // 环按体型阶梯派生（普通 56 / 精英 72 / Boss 88 格）。
  const aura = bodyHeight(skeletonBody(sk)) / 56;
  drawPixelGlow(g, sk.x, sk.y + 2, (26 + pulse * 2) * aura, (12 + pulse) * aura, '#eaf8ff', 0.14);
  drawPixelRing(g, sk.x, sk.y + 2, (23 + pulse * 2) * aura, (9 + pulse) * aura, '#eaf8ff', {
    alpha: 0.55 + pulse * 0.3,
    lineWidth: 2,
  });
}

/* --------------------------------------------------------------------- hud */

/** 快捷栏格边长 / 间距。技能、闪避、武器槽共用同一套网格（用户 2026-11-15 指定）。 */
const HUD_SLOT = 46;
const HUD_GAP = 4;
/**
 * 底部留白：球底 / 格子底都停在 `VIEW_H - HUD_BOTTOM`，下面那一行放蓝药瓶数。
 * 留 52 而不是贴边：引擎的画布在 1280×600 下会吃掉底部约 16 逻辑像素（实测可见区到
 * 逻辑 y≈704），贴着底边写字的最后一行会被切掉。
 */
const HUD_BOTTOM = 52;

/**
 * 底部左侧（2026-11-15 第二轮）：**上面一行血条、下面一行法力条**。
 *
 * 用户先要传奇式的球，看过之后改回条状 —— 理由说得很清楚：「更符合像素风格」。
 * 所以这里是 20 段方块拼的分段条（每段 11px + 3.4px 缝），数字压在条里，
 * 和场景里的 4px 体素同一套像素语言，不是抗锯齿的圆角血槽。
 */
function drawVitalBars(g: Painter, s: GameState, x: number, y: number, w: number): void {
  const cap = (v: number, max: number): number => (max > 0 ? Math.max(0, Math.min(1, v / max)) : 0);
  const barW = w - 32;
  const segs = 20;
  const step = barW / segs;
  g.fillStyle = 'rgba(8,16,24,0.66)';
  roundRect(g, x, y, w, 72, 12);
  g.fill();
  g.strokeStyle = 'rgba(120,170,200,0.28)';
  g.lineWidth = 1;
  roundRect(g, x, y, w, 72, 12);
  g.stroke();

  // 参数不能叫 `text`：会把模块级的 `text()` 画字函数遮住。
  const row = (ry: number, ratio: number, color: string, label: string): void => {
    g.fillStyle = 'rgba(255,255,255,0.12)';
    roundRect(g, x + 16, ry, barW, 16, 8);
    g.fill();
    g.fillStyle = color;
    const on = Math.max(0, Math.ceil(ratio * segs));
    for (let i = 0; i < on; i += 1) g.fillRect(x + 16 + i * step, ry, step - 2.4, 16);
    // 数字压在条上：条是实色，所以用深色字，和旧血条读法一致。
    text(g, label, x + w / 2, ry + 8, 11, '#08131c', 'center', '800');
  };

  if (showsHealthBar(s.hp)) {
    const hp = cap(s.hp, s.maxHp);
    row(y + 10, hp, hp > 0.5 ? '#4ade80' : hp > 0.25 ? '#fbbf24' : '#ff6b6b',
      `${Math.round(s.hp)} / ${s.maxHp}`);
  } else {
    // 阵亡：一条「0 / 100」的空血槽等于在说「还活着，只是没血了」。
    // 血条整块撤掉，换成明确的阵亡标记；法力条与药水数量保持原位不动。
    g.fillStyle = 'rgba(96, 26, 32, 0.72)';
    roundRect(g, x + 16, y + 10, barW, 16, 8);
    g.fill();
    g.strokeStyle = 'rgba(255,107,107,0.55)';
    g.lineWidth = 1;
    roundRect(g, x + 16, y + 10, barW, 16, 8);
    g.stroke();
    text(g, '已阵亡', x + w / 2, y + 18, 11, '#ff9b9b', 'center', '800');
  }
  row(y + 32, cap(s.mana, s.maxMana), s.manaSurge > 0 ? '#8be9fd' : '#60a5fa',
    `${Math.round(s.mana)} / ${s.maxMana}`);
  // 药：消耗品是背包物品（设计 8.3），所以数字直接读局内背包 —— 没有第二份计数器。
  // 法力不自动恢复，蓝药剩余必须一直看得见；红药同理（不然玩家会忘了自己带没带）。
  const blue = countConsumable(s.runInventory, POTION_MP_ID);
  const red = countConsumable(s.runInventory, POTION_HP_ID);
  text(g, 'X 蓝药', x + 16, y + 60, 9, '#8fa9bb', 'left', '700');
  text(g, `×${blue}`, x + 16 + 46, y + 60, 9, '#9fc6ff', 'left', '800');
  text(g, 'Z 红药', x + 16 + 84, y + 60, 9, '#8fa9bb', 'left', '700');
  text(g, `×${red}`, x + 16 + 130, y + 60, 9, '#ff9a8d', 'left', '800');
}

/**
 * 技能框边缘的一圈剩余时间进度条（用户 2026-12-12：疾行二段窗口不再叠数字）。
 *
 * 参考 LOL 技能框的金色边框：暗色轨道绕倒角矩形一周，亮色段从上边偏左的路径
 * 起点顺时针铺到 `ratio` 处，剩余时间越少亮段越短；图标、按键角标都不被盖住。
 * 纯 V 层，`ratio` 由 S 层 `anchor.ticks` 现算，不进帧同步、不读墙钟。
 */
function drawEdgeProgress(g: Painter, bx: number, by: number, size: number, ratio: number): void {
  const inset = 1;
  const c = 2; // roundRect(..., 8) 的倒角长度，周长要按同一条路径算
  const side = size - inset * 2 - 2 * c;
  const perimeter = 4 * side + 4 * Math.SQRT2 * c;
  const remain = Math.max(0, Math.min(1, ratio)) * perimeter;
  const w = size - inset * 2;
  g.save();
  g.lineWidth = 3;
  g.lineDashOffset = 0;
  // 轨道整圈压住原有的细蓝框，避免「蓝框 + 金进度」两种边框同时抢读法。
  roundRect(g, bx + inset, by + inset, w, w, 8);
  g.strokeStyle = 'rgba(255,209,102,0.22)';
  g.setLineDash([]);
  g.stroke();
  if (remain > 0) {
    // 一段 dash 从路径起点顺时针铺 remain 长度；第二段比整圈长，绝不会重复起段。
    roundRect(g, bx + inset, by + inset, w, w, 8);
    g.strokeStyle = '#ffd166';
    g.setLineDash([remain, perimeter + 1]);
    g.stroke();
  }
  g.restore();
}

/**
 * 一格快捷栏：底、框、角标、体素图标、冷却遮罩。技能与闪避共用这一个画法 ——
 * 用户要求「闪避当成一个人人都有的小技能」，那它在视觉上就不该是另一种控件。
 */
function drawActionCell(
  g: Painter,
  s: GameState,
  bx: number,
  by: number,
  o: {
    key: string;
    icon: VoxelModel | null;
    /** 技能图标 id（32 键技能图集）；有值时图标牌铺满整格。 */
    iconId?: string;
    /** 被动铭刻 id（12 键被动图集）；与 iconId 互斥。 */
    bitmapId?: string;
    /** 蓝耗；null = 这个格子不吃法力（闪避）。 */
    cost: number | null;
    cooldown: number;
    cooldownMax: number;
    ready: boolean;
    casting: boolean;
    /** 二段窗口剩余比例（0..1）：有值时沿框边画一圈递减进度条，替代冷却遮罩/数字。 */
    edgeProgress?: number;
  },
): void {
  const cell = HUD_SLOT;
  g.fillStyle = o.icon === null
    ? 'rgba(8,16,24,0.55)'
    : o.ready ? 'rgba(96,165,250,0.16)' : 'rgba(8,16,24,0.55)';
  roundRect(g, bx, by, cell, cell, 8);
  g.fill();
  g.strokeStyle = o.casting ? '#8be9fd' : o.ready ? 'rgba(150,200,255,0.62)' : 'rgba(150,180,205,0.42)';
  g.lineWidth = o.casting || o.ready ? 2 : 1;
  roundRect(g, bx, by, cell, cell, 8);
  g.stroke();
  // 图标牌**铺满整格**：主动技能 / 闪避 / 疾行回程走 32 键技能图集，
  // 被动铭刻走 12 键被动图集（外观与主动格一致，不再有「被」字角标）。
  // 图集未解码好时留白、下一帧 paint 自然补上，绝不回退体素方块。
  const drawn = o.iconId !== undefined
    ? drawSkillIcon(g, o.iconId, bx, by, cell)
    : (o.bitmapId === undefined ? false : drawPassiveIcon(g, o.bitmapId, bx, by, cell));
  const hasBitmap = o.iconId !== undefined ? hasSkillIcon(o.iconId) : o.bitmapId !== undefined;
  if (!drawn && !hasBitmap && o.icon !== null) {
    // 图标压在中间偏下：顶上一行留给按键角标与蓝耗，文字永远不盖模型。
    const bounds = modelBounds(o.icon);
    const scale = fitScale(o.icon, cell - 14, cell - 20);
    drawVoxel(
      g,
      o.icon,
      bx + cell / 2 + (bounds.ax - bounds.w / 2) * scale,
      by + cell / 2 + 5 + (bounds.ay - bounds.h / 2) * scale,
      { scale },
    );
  }
  if (o.cooldown > 0 && o.cooldownMax > 0) {
    // 冷却遮罩从顶部往下退，秒数盖在遮罩上 —— 和武器槽 / 技能栏读法一致。
    const ratio = Math.min(1, o.cooldown / o.cooldownMax);
    g.fillStyle = 'rgba(4,10,16,0.74)';
    g.fillRect(bx + 1, by + 1, cell - 2, Math.round((cell - 2) * ratio));
  }
  // 顶上一行：左按键、右蓝耗。都在图标上方，互不重叠。
  text(g, o.key, bx + 5, by + 9, 9, o.ready ? '#cfe8ff' : '#6f8798', 'left', '800');
  if (o.cost !== null) {
    text(
      g,
      String(o.cost),
      bx + cell - 5, by + 9, 9,
      s.mana >= o.cost ? '#60a5fa' : '#ff9b9b', 'right', '700',
    );
  }
  if (o.cooldown > 0) {
    text(g, o.cooldown.toFixed(1), bx + cell / 2, by + cell / 2, 13, '#dbe9f5', 'center', '800');
  }
  if (o.edgeProgress !== undefined) drawEdgeProgress(g, bx, by, cell, o.edgeProgress);
}

/**
 * 底部的技能栏：**第一格固定是闪避**（空格，角色自带、不占 7 格名额），
 * 后面 7 格是 `skillBar`（设计 8.2）。用户 2026-11-15：闪避不要和血量放一起，
 * 当成人人都有的小技能放进技能栏。
 */
function drawSkillBar(
  g: Painter,
  s: GameState,
  x: number,
  y: number,
  pointer?: { x: number; y: number },
): void {
  const spent = s.gameOver || s.extracted || s.timedOut;
  const p = s.player;
  const dodgeCd = p.dodgeCd;
  drawActionCell(g, s, x, y, {
    key: '空格',
    icon: skillModel('dodge'),
    iconId: 'dodge',
    cost: null,
    cooldown: dodgeCd,
    cooldownMax: PLAYER_DODGE_CD,
    ready: dodgeCd <= 0 && !spent,
    casting: false,
  });
  let tip: {
    def: SkillDefView;
    slot: SkillSlotView;
    rect: { x: number; y: number; size: number };
  } | null = null;
  let markTip: {
    row: PassiveRow;
    rect: { x: number; y: number; size: number };
  } | null = null;
  for (let i = 0; i < SKILL_SLOTS; i += 1) {
    const slot = s.skillBar[i];
    const mark = slot === undefined ? null : passiveRow(slot.id);
    const def = mark === null && slot !== undefined ? skillDef(slot.id) : null;
    const bx = x + (i + 1) * (HUD_SLOT + HUD_GAP);
    const cooling = slot !== undefined && slot.cooldown > 0;
    // 疾行回程：锚点在 3s 内，图标换成「返回」，在**技能框边缘**画一圈递减进度条。
    // 用户 2026-12-12：不许再在原技能上叠 3.0 这种秒数和暗色遮罩，否则会被
    // 读成「技能还没准备好」；窗口结束（anchor=null）后槽位自己的 5s CD 照常接管。
    const anchor = slot !== undefined && slot.id === 'quick_step'
      ? s.player.athena.anchor : null;
    drawActionCell(g, s, bx, y, {
      key: keyLabel(SKILL_KEYS[i] ?? ''),
      icon: anchor !== null ? skillModel('quick_step_return')
        : (mark !== null ? skillModel(mark.icon) : (def === null ? null : skillModel(def.icon))),
      iconId: anchor !== null ? 'quick_step_return'
        : (mark !== null || def === null ? undefined : def.icon),
      bitmapId: anchor === null && mark !== null ? mark.id : undefined,
      cost: def === null ? null : def.cost,
      cooldown: anchor !== null ? 0
        : (mark !== null ? markCooldown(p, mark) : (cooling ? slot!.cooldown : 0)),
      cooldownMax: anchor !== null ? 0
        : (mark !== null ? markCooldownMax(mark) : (def === null ? 0 : def.cooldown)),
      ready: mark === null && (anchor !== null
        || (def !== null && !cooling && !spent && s.mana >= def.cost)),
      casting: mark === null && s.cast !== null && s.cast.slot === i,
      // ATHENA_ANCHOR_TICKS = 3s × 24Hz = 72，与 skills.ts 同一份口径。
      edgeProgress: anchor === null ? undefined : anchor.ticks / (3 * 24),
    });
    // 命中判定和格子矩形用同一份数据；空格子与闪避格不出说明框。
    const hovered = pointer !== undefined
      && pointer.x >= bx && pointer.x <= bx + HUD_SLOT
      && pointer.y >= y && pointer.y <= y + HUD_SLOT;
    if (hovered && slot !== undefined && mark !== null) {
      markTip = { row: mark, rect: { x: bx, y, size: HUD_SLOT } };
    } else if (hovered && def !== null && slot !== undefined) {
      tip = { def, slot, rect: { x: bx, y, size: HUD_SLOT } };
    }
  }
  // 说明框最后画，否则会被后面的格子压掉（与状态行 tooltip 同一条规则）。
  if (tip !== null) drawSkillTooltip(g, s, tip.def, tip.slot, tip.rect);
  if (markTip !== null) drawPassiveTooltip(g, markTip.row, markTip.rect);
}

/**
 * 底部左侧的武器槽：**只有 1 / 2 角标 + 武器本体图形**，不再写「武器槽 · 长剑」
 * 这类文字（用户 2026-11-15）。激活槽底部有一条 3px 普攻冷却细条。
 */
function drawWeaponSlots(g: Painter, s: GameState, x: number, y: number): void {
  // HUD 是 V 层：本机玩家实体在这里取一次，冷却与能量条读同一份。
  const me = s.player;
  for (let i = 0; i < 2; i += 1) {
    const bx = x + i * (HUD_SLOT + HUD_GAP);
    const active = s.activeWeaponSlot === i;
    const weapon = s.weaponSlots[i];
    g.fillStyle = active
      ? 'rgba(255,209,102,0.16)'
      : 'rgba(8,16,24,0.55)';
    roundRect(g, bx, y, HUD_SLOT, HUD_SLOT, 8);
    g.fill();
    g.strokeStyle = active ? '#ffd166' : 'rgba(150,180,205,0.42)';
    g.lineWidth = active ? 2 : 1;
    roundRect(g, bx, y, HUD_SLOT, HUD_SLOT, 8);
    g.stroke();
    if (weapon) {
      // 槽里放的是**物品本身**（形状 + 品质配色），HUD 和背包不可能对不上。
      // 武器模型都是「窄而高」（巨剑 ~1:2.7），角标又在左上角，所以可以放心用满格高度：
      // 剑身居中，左上角的 1 / 2 压不到它。
      const model = itemModel(itemArtOf(weapon));
      const bounds = modelBounds(model);
      const scale = fitScale(model, HUD_SLOT - 10, HUD_SLOT - 8);
      drawVoxel(
        g,
        model,
        bx + HUD_SLOT / 2 + (bounds.ax - bounds.w / 2) * scale,
        y + HUD_SLOT / 2 + 1 + (bounds.ay - bounds.h / 2) * scale,
        { scale },
      );
    } else {
      text(g, '—', bx + HUD_SLOT / 2, y + HUD_SLOT / 2 + 2, 16, '#41576a', 'center', '700');
    }
    text(g, String(i + 1), bx + 5, y + 9, 9, active ? '#ffd166' : '#6f8798', 'left', '800');
    const barW = HUD_SLOT - 8;
    if (active) {
      // 普攻冷却：3px 细条压在槽顶（0.4 秒很快，扫一眼就知道下一刀好没好）。
      const ready = 1 - Math.max(0, Math.min(1, me.attackCd / PLAYER_ATTACK_CD));
      g.fillStyle = 'rgba(255,255,255,0.12)';
      g.fillRect(bx + 4, y + 3, barW, 3);
      g.fillStyle = '#ffb454';
      g.fillRect(bx + 4, y + 3, Math.round(barW * ready), 3);
    }
    // 法杖能量条（用户 2026-12-06）：**只有法杖槽**才有这一条，两个槽各读自己
    // 那个实例的 uid，所以离手的杖也能看见它在慢慢回能量。压在耐久条上方 3px，
    // 青色与耐久绿 / 冷却橙不同族；不足一发时变色，玩家一眼知道为什么点不动。
    const staffItem = s.runInventory.equipped[i] ?? null;
    const staffRule = staffItem === null ? undefined : weaponSpec(staffItem.defId).staffEnergy;
    if (staffRule !== undefined && staffItem !== null) {
      const current = energyOf(me, staffItem.uid, staffRule.max);
      const ratio = Math.max(0, Math.min(1, current / staffRule.max));
      const short = current < staffRule.cost;
      g.fillStyle = 'rgba(255,255,255,0.12)';
      g.fillRect(bx + 4, y + HUD_SLOT - 11, barW, 3);
      g.fillStyle = short ? '#ff6b6b' : '#7de3ff';
      g.fillRect(bx + 4, y + HUD_SLOT - 11, Math.round(barW * ratio), 3);
      // 每发的消耗刻度：一小段竖线标出「够不够这一发」。
      const tick = Math.round(barW * (staffRule.cost / staffRule.max));
      g.fillStyle = 'rgba(8,16,24,0.8)';
      g.fillRect(bx + 4 + tick, y + HUD_SLOT - 12, 1, 5);
    }
    // 耐久（设计 5.2 / 7.4）：3px 细条压在槽底。损坏时整条变红 + 角标「坏」。
    const item = s.runInventory.equipped[i] ?? null;
    // 上限读实例（修过的东西更短）：用出厂上限当分母会让"修过的武器"永远显示满格。
    const dmax = durabilityMaxOf(item);
    if (dmax > 0) {
      const dcur = durabilityOf(item);
      const ratio = Math.max(0, Math.min(1, dcur / dmax));
      g.fillStyle = 'rgba(255,255,255,0.12)';
      g.fillRect(bx + 4, y + HUD_SLOT - 6, barW, 3);
      g.fillStyle = ratio <= 0 ? '#ff6b6b' : ratio < 0.3 ? '#fbbf24' : '#7ddc7d';
      g.fillRect(bx + 4, y + HUD_SLOT - 6, Math.round(barW * (ratio <= 0 ? 1 : ratio)), 3);
      if (ratio <= 0) text(g, '坏', bx + HUD_SLOT - 9, y + HUD_SLOT - 12, 9, '#ff6b6b', 'center', '800');
    }
  }
  // 弹药（远程武器）：槽上方一行「箭 N」。打空了变红 —— 否则「按了没反应」
  // 会被读成掉帧或卡输入，而这其实是设计里的「没箭了」。
  const ammo = activeAmmo(s);
  if (ammo !== null) {
    const empty = ammo.count <= 0;
    text(g, `箭 ${ammo.count}`, x + 2, y - 9, 11, empty ? '#ff6b6b' : '#e8e4d8', 'left', '700');
    if (empty) text(g, '没箭了', x + 46, y - 9, 10, '#ff6b6b', 'left', '700');
  }
}

/**
 * 法杖普攻**能量球**的独立美术（2026-12-06，用户「做一套独立能量球」）。
 *
 * 与火球（橙、水滴拖尾）、暗影弹（紫）、箭矢（杆 + 羽）不同族：青蓝色
 * 同心实块 + 四枚轮流点亮的棱片 + 断续方块拖尾，读作「一颗被约束着的能量」。
 * 视觉边界 == 判定边界：主体外包络 18px 与 `energy_orb.hit_radius=18` 同量级，
 * 光晕是 dithering 光晕而非危险范围，不是范围提示、不压扁 y、不留白。
 * 相位只取 `travelled` 的整数分段（禁 `Math.random` / 墙钟），两端看到同一颗球。
 */
function drawEnergyOrb(g: Painter, p: Projectile, ux: number, uy: number): void {
  const phase = Math.floor(p.travelled / 12) % 4;
  // 拖尾：沿速度反方向逐段变细，横向交错两列，速度感来自长度而不是粒子数。
  for (let k = 1; k <= 6; k += 1) {
    const w = Math.max(2, 9 - k);
    const back = 6 + k * 7;
    const side = k % 2 === 0 ? 2 : -2;
    g.save();
    g.globalAlpha = 0.55 - k * 0.07;
    g.fillStyle = k % 3 === 0 ? '#e0f7ff' : '#38bdf8';
    g.fillRect(
      Math.round(p.x - ux * back - uy * side) - (w >> 1),
      Math.round(p.y - uy * back + ux * side) - (w >> 1),
      w, w,
    );
    g.restore();
  }
  drawPixelGlow(g, p.x, p.y, 18, 16, '#38bdf8', 0.5);
  const cx = Math.round(p.x);
  const cy = Math.round(p.y);
  // 三层同心实块：外框 / 能量层 / 亮芯，全部硬边方块（体素语言）。
  g.fillStyle = '#0e7490';
  g.fillRect(cx - 9, cy - 9, 18, 18);
  g.fillStyle = '#38bdf8';
  g.fillRect(cx - 6, cy - 6, 12, 12);
  g.fillStyle = '#7de3ff';
  g.fillRect(cx - 3, cy - 3, 6, 6);
  g.fillStyle = '#eaffff';
  g.fillRect(cx - 1, cy - 1, 3, 3);
  // 四枚棱片按相位轮流亮：对称、不压扁 y，不表达任何范围。
  const prongs = [[0, -12], [12, 0], [0, 12], [-12, 0]] as const;
  for (let i = 0; i < 4; i += 1) {
    const [dx, dy] = prongs[i]!;
    g.fillStyle = i === phase ? '#eaffff' : '#22d3ee';
    g.fillRect(cx + dx - 2, cy + dy - 2, 4, 4);
  }
}

/**
 * 弹道（箭矢 / 火球 / 骷髅箭）。
 *
 * 画的是**飞行体本身**，所以必须读它的实时位置与速度方向：一支箭如果总是
 * 竖直朝上，玩家读不出它是从哪个方向射来的，也读不出它是不是在追着自己拐。
 * 玩家与怪物的弹用不同配色（金羽 / 暗红羽），一眼分得清该躲哪一发。
 */
export function drawProjectiles(g: Painter, s: GameState): void {
  const sightR = myVision(s);
  for (const p of s.projectiles) {
    // 弹道也是"东西"：从墙后飞来的一支亮箭会从迷雾里透出来，破坏"看不见"的承诺。
    // 月华穿云是穿透箭：判定已跳过地形阻挡，绘制也不能被视野裁剪，
    // 否则「箭能隔墙伤人但箭没穿过去」，读起来像凭空掉血。
    if (p.specId !== 'moon_piercer_arrow'
      && !inSight(s.world, s.player.x, s.player.y, p.x, p.y, sightR)) continue;
    const profile = projectileProfile(p.specId);
    const angle = Math.atan2(p.vy, p.vx);
    // 地面影子：飞行体也是「离地的东西」，没有影子会读成贴在地板上的贴图。
    g.save();
    g.globalAlpha = 0.26;
    g.fillStyle = '#050a12';
    g.fillRect(Math.round(p.x) - 5, Math.round(p.y + BODY_LIFT) - 2, 10, 4);
    g.restore();

    const ux2 = Math.cos(angle);
    const uy2 = Math.sin(angle);
    // 法杖能量球：整套独立美术，不与箭 / 火球共用绘制路径。
    if (profile.visual === 'energy_orb') {
      drawEnergyOrb(g, p, ux2, uy2);
      continue;
    }
    // 敌方精英 / Boss 技能弹道：专属形状语汇（提案 v1）。玩家用同一条弹道时
    // 走原路径，普通怪普攻弹道不在注册表里 —— 分派只看 owner + specId，纯 V 层。
    if (p.owner === 'monster' && enemyShotSpec(p.specId) !== undefined) {
      paintEnemyShot(g, p, angle);
      continue;
    }
    // 月华穿云：直线贯穿光轨 + 半透双层箭身 + 前方穿透锥。
    // 形状语言是「一束穿过去的直线」，与月狩的弯折追踪尾迹完全不同族。
    if (p.specId === 'moon_piercer_arrow') {
      for (let k = 1; k <= 9; k += 1) {
        const w = Math.max(3, 11 - k);
        g.globalAlpha = 0.62 - k * 0.055;
        g.fillStyle = k % 3 === 0 ? '#eafff0' : '#bbf7d0';
        g.fillRect(Math.round(p.x - ux2 * k * 7) - (w >> 1),
          Math.round(p.y - uy2 * k * 7) - (w >> 1), w, w);
      }
      for (let k = 1; k <= 3; k += 1) {
        g.globalAlpha = 0.5 - k * 0.12;
        g.fillStyle = '#eafff0';
        g.fillRect(Math.round(p.x + ux2 * k * 7) - 2, Math.round(p.y + uy2 * k * 7) - 2, 4, 4);
      }
      g.save();
      g.translate(Math.round(p.x), Math.round(p.y));
      g.rotate(angle);
      g.globalAlpha = 0.35;
      g.fillStyle = '#4ade80';
      g.fillRect(-20, -5, 30, 10);   // 半透穿透层
      g.globalAlpha = 0.95;
      g.fillStyle = '#eafff0';
      g.fillRect(-16, -1, 24, 3);    // 实心箭杆
      g.fillRect(8, -3, 8, 7);       // 亮箭头
      g.restore();
      continue;
    }
    // 月狩穿云：弯折追踪尾迹 + 月牙箭头 + 指向锁定目标的细线，
    // 不再硬贴一个孤立月牙环当标记。
    if (p.specId === 'hunt_arrow') {
      const nx3 = -uy2;
      const ny3 = ux2;
      for (let k = 1; k <= 8; k += 1) {
        const bend = Math.sin(k * 0.7) * 9;
        const w = Math.max(3, 7 - (k >> 1));
        g.globalAlpha = 0.7 - k * 0.07;
        g.fillStyle = k % 2 === 0 ? '#eafff0' : '#4ade80';
        g.fillRect(Math.round(p.x - ux2 * k * 7 + nx3 * bend) - (w >> 1),
          Math.round(p.y - uy2 * k * 7 + ny3 * bend) - (w >> 1), w, w);
      }
      const mark = p.targetId === null ? null
        : (s.players.find((q) => q.id === p.targetId)
          ?? s.skeletons[Number(String(p.targetId).slice(1))] ?? null);
      if (mark !== null) {
        const ddx = mark.x - p.x;
        const ddy = (mark.y - 20) - p.y;
        const dd = Math.sqrt(ddx * ddx + ddy * ddy) || 1;
        for (let k = 1; k <= 6; k += 1) {
          g.globalAlpha = 0.35 - k * 0.045;
          g.fillStyle = '#bbf7d0';
          g.fillRect(Math.round(p.x + (ddx / dd) * k * 9) - 1,
            Math.round(p.y + (ddy / dd) * k * 9) - 1, 3, 3);
        }
      }
      g.save();
      g.translate(Math.round(p.x), Math.round(p.y));
      g.rotate(angle);
      g.fillStyle = '#bbf7d0';
      g.fillRect(-14, -1, 20, 3);
      g.fillStyle = '#eafff0';
      g.fillRect(6, -4, 4, 9);      // 月牙箭头：上下两撇
      g.fillRect(9, -3, 3, 7);
      g.restore();
      continue;
    }

    // 日矢：亮金同心日轮芯 + 8 向放射短线 + 短促光芒拖尾。
    // 与普通攻击的金羽箭（杆+箭头+尾羽）和双曜其余绿箭都不同族。
    if (p.specId === 'sun_arrow') {
      for (let k = 1; k <= 6; k += 1) {
        g.globalAlpha = 0.6 - k * 0.08;
        g.fillStyle = k % 2 === 0 ? '#fff3c4' : '#ffd166';
        g.fillRect(Math.round(p.x - ux2 * k * 7) - 2,
          Math.round(p.y - uy2 * k * 7) - 2, 4, 4);
      }
      for (let k = 0; k < 8; k += 1) {
        const a = (k / 8) * Math.PI * 2;
        g.globalAlpha = 0.85;
        g.fillStyle = '#ffd166';
        g.fillRect(Math.round(p.x + Math.cos(a) * 11) - 1,
          Math.round(p.y + Math.sin(a) * 11) - 1, 3, 3);
      }
      g.save();
      g.translate(Math.round(p.x), Math.round(p.y));
      g.rotate(angle);
      g.globalAlpha = 0.95;
      g.fillStyle = '#ffd166';
      g.fillRect(-14, -1, 20, 2);
      g.fillStyle = '#fff3c4';
      g.fillRect(6, -3, 6, 6);
      g.fillStyle = '#ffd166';
      g.fillRect(8, -1, 7, 2);
      g.restore();
      continue;
    }
    // 瘟疫银箭：深绿箭杆 + 前端毒囊（顶面亮条/右下暗边/白芯）+
    // 向后两侧散开并下滴的毒雾拖尾；与月华的直线贯穿光轨、月狩的弯折尾迹不同族。
    if (p.specId === 'plague_arrow') {
      const nx4 = -uy2;
      const ny4 = ux2;
      for (let k = 1; k <= 7; k += 1) {
        for (const side of [-1, 1]) {
          g.globalAlpha = 0.62 - k * 0.07;
          g.fillStyle = k % 3 === 0 ? '#bbf7d0' : '#4ade80';
          g.fillRect(Math.round(p.x - ux2 * k * 8 + nx4 * side * (4 + k)) - 2,
            Math.round(p.y - uy2 * k * 8 + ny4 * side * (4 + k) + k * 2) - 2, 4, 4);
        }
      }
      g.save();
      g.translate(Math.round(p.x), Math.round(p.y));
      g.rotate(angle);
      g.globalAlpha = 0.95;
      g.fillStyle = '#166534';
      g.fillRect(-16, -2, 24, 4);
      g.fillStyle = '#4ade80';
      g.fillRect(-19, -4, 5, 8);
      g.fillStyle = '#050a12';
      g.fillRect(6, -7, 14, 14);
      g.fillStyle = '#4ade80';
      g.fillRect(7, -6, 12, 12);
      g.fillStyle = '#eafff0';
      g.fillRect(7, -6, 12, 3);
      g.fillStyle = '#14532d';
      g.fillRect(16, -3, 3, 9);
      g.fillStyle = '#bbf7d0';
      g.fillRect(15, -3, 4, 5);
      g.restore();
      continue;
    }

    if (profile.visual === 'arrow') {
      const fletch = p.owner === 'player' ? '#ffd166' : '#a33c3c';
      // 射向玩家的箭必须比射出去的箭更扎眼：一支 22px 的浅色小箭在沙地上会「看漏」，
      // 而看漏一支正在飞来的箭是致命的。给它一圈暗红光晕（同一套像素方块）。
      if (p.owner === 'monster') drawPixelGlow(g, p.x, p.y, 14, 10, '#a33c3c', 0.45);
      g.save();
      g.translate(Math.round(p.x), Math.round(p.y));
      g.rotate(angle);
      // 杆 → 箭头 → 尾羽，三段都要有，否则 20px 的箭读成一颗飞行的点。
      g.fillStyle = '#c9b48a';
      g.fillRect(-15, -1, 19, 2);
      g.fillStyle = '#f2efe6';
      g.fillRect(4, -2, 7, 4);
      g.fillStyle = fletch;
      g.fillRect(-17, -3, 5, 2);
      g.fillRect(-17, 1, 5, 2);
      g.restore();
      continue;
    }

    // 法术弹：光晕 + 一条越来越短的拖尾（速度感来自拖尾，不是粒子数）。
    for (let i = 1; i <= 4; i += 1) {
      const back = 8 + i * 7;
      g.save();
      g.globalAlpha = 0.5 - i * 0.1;
      g.fillStyle = i < 3 ? '#ffd166' : '#c2410c';
      const size = Math.max(2, 8 - i * 1.5);
      g.fillRect(
        Math.round(p.x - Math.cos(angle) * back) - size / 2,
        Math.round(p.y - Math.sin(angle) * back) - size / 2,
        size, size,
      );
      g.restore();
    }
    drawPixelGlow(g, p.x, p.y, 16, 14, '#fb923c', 0.5);
    g.fillStyle = '#fb923c';
    g.fillRect(Math.round(p.x) - 4, Math.round(p.y) - 5, 9, 10);
    g.fillStyle = '#ffd166';
    g.fillRect(Math.round(p.x) - 2, Math.round(p.y) - 3, 5, 6);
    g.fillStyle = '#fff7d6';
    g.fillRect(Math.round(p.x) - 1, Math.round(p.y) - 1, 3, 3);
  }
}

/* ---------------------------------------------------------- skill effects */

/**
 * 技能特效（2026-11-15 第二批，用户：「看不出放的是什么技能」）。
 *
 * 全部由 4~10px 的**方块**构成，没有渐变、没有圆弧 —— 和场景同一套像素语言。
 * 形状是刻意分开的，一眼就能分辨：
 * - `sweep`  **扇形刀光**：13 列方块沿 ±1.1rad 扫出去，扫到哪边看得见
 * - `dash`   **起手尘土**：脚下炸开一圈（过程中的人影由 `drawDashTrail` 画）
 * - `bolt`   **射出去的冰晶**：一颗亮晶体沿走廊飞出去 + 两侧霜痕
 * - `cast`   **脚下法阵**：两圈方块 + 上升火花，读条期间一直在
 * - `impact` **命中炸点**：放射碎块 + 一圈冲击环
 */
/* 兵燹五技能的独立形状已迁到 assets/game/skill-fx.ts（数据注册表 + 参数化画笔）。
 * 新增技能只改 SKILL_FX_SPECS，不再往这里加 if 分支。 */

/* ------------------------------------------------------- 霜序 V 层（2026-12-05）
 * 规格：docs/design/forgeax-霜序线技能美术规格.md §4 / §6。
 * 全部是整数格 fillRect，色板四档复用已确认色号，零渐变 / 零圆角 / 零位图。
 * 常驻层直接读 S 层共享状态现算，不写 GameState、不进 hash、不新增 fx kind。
 */
const DEM_RAMP = ['#164e63', '#0e7490', '#8be9fd', '#eaf8ff'] as const;
/** 视觉半径一律从 skill.xlsx 现读，禁止绘制层另写常量（规范 §8）。 */
function demSpinRadius(): number { return skillDef('rend_formation')?.reach ?? 120; }
function demFrontHalf(): number { return skillDef('ult_demeter')?.width ?? 110; }
function demVerdictRadius(): number { return skillDef('ult_dionysus')?.width ?? 100; }
function demZoneRadius(): number { return skillDef('frost_field')?.zone?.radius ?? 80; }
const ATH_RAMP = ['#134e4a', '#0f766e', '#a7f3d0', '#ecfdf5'] as const;
/** 双曜色板：取 ZONE_PALETTES.apollo 已确认的四档，零新色号。 */
const APO_RAMP = ['#14532d', '#166534', '#4ade80', '#eafff0'] as const;
/** 霜序 + 神行的独立形状（两线各自剪影互斥，不与通用粒子换色复用）。 */
const DEM_FX_KINDS: readonly string[] = ['frostSlash', 'frostTell', 'frostWall',
  'iceFront', 'frostVerdict', 'frostLeap',
  'athenaDash', 'athenaRift', 'athenaChain', 'athenaVerdict', 'athenaSwap', 'athenaReturn',
  'apolloSun', 'apolloPlague', 'apolloMoon', 'apolloRain', 'apolloHunt', 'apolloTrace'];

function isDemeterFx(kind: string): boolean {
  return DEM_FX_KINDS.indexOf(kind) >= 0;
}

type DemeterFx = {
  kind: string; x: number; y: number; angle: number;
  reach: number; life: number; max: number;
};

/** 严格正圆边界环：弧长动态分段 16~48，不压扁 y、不留白、无 hash 凹凸。 */
function demRing(
  g: Painter, cx: number, cy: number, r: number,
  alpha: number, color: string, size = 4,
): void {
  const steps = Math.max(16, Math.min(48, Math.round((Math.PI * 2 * r) / 6)));
  for (let i = 0; i < steps; i += 1) {
    const a = (i / steps) * Math.PI * 2;
    g.globalAlpha = alpha;
    g.fillStyle = color;
    g.fillRect(
      Math.round(cx + Math.cos(a) * r) - (size >> 1),
      Math.round(cy + Math.sin(a) * r) - (size >> 1), size, size,
    );
  }
}

/** 长方形边界：与 reach / width 判定同源，禁止 ×0.62 压扁与猜半宽。 */
function demRect(
  g: Painter, x: number, y: number, dirX: number, dirY: number,
  half: number, width: number, alpha: number, color: string,
): void {
  const nx = -dirY;
  const ny = dirX;
  for (let i = 0; i <= 24; i += 1) {
    const t = (i / 24) * 2 - 1;
    for (const side of [-1, 1]) {
      g.globalAlpha = alpha;
      g.fillStyle = color;
      g.fillRect(
        Math.round(x + dirX * half * t + nx * width * side) - 2,
        Math.round(y + dirY * half * t + ny * width * side) - 2, 4, 4,
      );
    }
  }
  for (const end of [-1, 1]) {
    for (let j = -4; j <= 4; j += 1) {
      g.globalAlpha = alpha;
      g.fillStyle = color;
      g.fillRect(
        Math.round(x + dirX * half * end + nx * (width / 4) * j) - 2,
        Math.round(y + dirY * half * end + ny * (width / 4) * j) - 2, 4, 4,
      );
    }
  }
}

/** 一次性 FX 的五个剪影。 */
/** 一段有体积的冰立方：1px 深色外轮廓 + 主体 + 顶面亮条 + 右下暗边。 */
function demBlock(
  g: Painter, x: number, y: number, w: number, h: number, alpha: number, tier = 1,
): void {
  const bx = Math.round(x);
  const by = Math.round(y);
  g.globalAlpha = alpha;
  g.fillStyle = '#050a12';
  g.fillRect(bx - 1, by - 1, w + 2, h + 2);
  g.fillStyle = DEM_RAMP[Math.min(3, tier)];
  g.fillRect(bx, by, w, h);
  g.globalAlpha = alpha;
  g.fillStyle = DEM_RAMP[3];
  g.fillRect(bx, by, w, Math.max(3, h >> 2));
  g.fillStyle = DEM_RAMP[0];
  g.fillRect(bx + w - 4, by + Math.max(3, h >> 2), 4, h - Math.max(3, h >> 2));
}

/**
 * 错落碎冰板块：横向厚板 + 只在部分块给顶面亮条 + 右下暗边 + 斜向裂纹。
 * 等距竖柱 + 顶部尖头会读成蜡烛，这里一律不给尖头。
 */
/**
 * 【冰墙专用】连续整面冰壁：静态、等高、有顶面与厚度。
 * 剪影是「一面横着的实体墙」，靠参差冰脊与裂纹做体积，不是一排块 / 蜡烛。
 * 冰锋不得调用本函数（机制不同：静止障碍 vs 动态推进）。
 */
export function paintFrostWallFace(
  g: Painter, x: number, y: number, dirX: number, dirY: number,
  half: number, height: number, alpha: number, progress = 1, seed = 0,
): void {
  const span = half * 2 * Math.max(0, Math.min(1, progress));
  const from = -span / 2;
  const to = span / 2;
  // ① 连续主体：同高同色，段段紧贴；1px 深色外轮廓只在整体上下沿与两端。
  for (let d = from; d <= to; d += 6) {
    const px = Math.round(x + dirX * d);
    const py = Math.round(y + dirY * d);
    g.globalAlpha = alpha;
    g.fillStyle = DEM_RAMP[1];
    g.fillRect(px - 3, py - height, 6, height);
    // ② 整条顶面亮条（不是每块一条尖）
    g.fillStyle = DEM_RAMP[3];
    g.fillRect(px - 3, py - height, 6, 5);
  }
  g.globalAlpha = alpha;
  g.fillStyle = '#050a12';
  for (let d = from; d <= to; d += 6) {
    g.fillRect(Math.round(x + dirX * d) - 3, Math.round(y + dirY * d) - height - 1, 6, 1);
    g.fillRect(Math.round(x + dirX * d) - 3, Math.round(y + dirY * d), 6, 2);
  }
  // ③ 参差冰脊：沿墙每 24px 一段相接的矮台阶，形成不规则上沿（非孤立尖头）。
  for (let i = 0; i * 24 <= span; i += 1) {
    const d = from + i * 24;
    const rise = 5 + ((i * 7 + seed * 3) % 7);
    const px = Math.round(x + dirX * d);
    const py = Math.round(y + dirY * d);
    g.globalAlpha = alpha * 0.9;
    g.fillStyle = i % 3 === 0 ? DEM_RAMP[3] : DEM_RAMP[2];
    g.fillRect(px - 9, py - height - rise, 18, rise);
  }
  // ④ 面内 3 条斜向裂纹（4px 方块连成折线），不影响轮廓。
  for (let c = 0; c < 3; c += 1) {
    const d0 = from + (span * (c + 1)) / 4;
    for (let j = 0; j <= 5; j += 1) {
      g.globalAlpha = alpha * 0.75;
      g.fillStyle = DEM_RAMP[0];
      g.fillRect(Math.round(x + dirX * (d0 + j * 5) - dirY * j * 3) - 2,
        Math.round(y + dirY * (d0 + j * 5) + dirX * j * 3) - height + 9 + j * 2, 4, 4);
    }
  }
  // ⑤ 右下暗边 + 落地影子：固定不动，读作「立在地上的墙」。
  g.globalAlpha = alpha;
  g.fillStyle = DEM_RAMP[0];
  g.fillRect(Math.round(x + dirX * to) - 4, Math.round(y + dirY * to) - height + 5, 4, height - 5);
  demShadow(g, x, y + 2, Math.round(span * 0.8), alpha);
}

/**
 * 【冰锋专用】朝推进方向倾斜的 V 字锋刃 + 身后随 front 渐长的霜痕轨迹。
 * 剪影是「一道推过去的锋」，随时间平移；冰墙不得调用本函数。
 */
export function paintIceFrontEdge(
  g: Painter, x: number, y: number, dirX: number, dirY: number,
  front: number, width: number, alpha: number,
): void {
  const nx = -dirY;
  const ny = dirX;
  // ① 身后轨迹：两条侧边亮线 + 中央稀疏暗面，长度 = front，随推进渐长。
  for (let d = 0; d <= front; d += 8) {
    const t = d / Math.max(1, front);
    const halfW = Math.round(width * (0.92 - 0.12 * t));
    const px = x + dirX * d;
    const py = y + dirY * d;
    g.globalAlpha = alpha * (0.25 + 0.2 * t);
    g.fillStyle = DEM_RAMP[0];
    g.fillRect(Math.round(px) - 4, Math.round(py) - 4, 8, 8);
    g.globalAlpha = alpha * (0.5 - 0.25 * t);
    g.fillStyle = DEM_RAMP[2];
    g.fillRect(Math.round(px + nx * halfW) - 3, Math.round(py + ny * halfW) - 3, 6, 6);
    g.fillRect(Math.round(px - nx * halfW) - 3, Math.round(py - ny * halfW) - 3, 6, 6);
  }
  // ② 斜刃：中央最前、两侧后退，高度中央高两侧低 → V 字刀锋剪影。
  for (let o = -width; o <= width; o += 8) {
    const lead = front - Math.abs(o) * 0.28;
    const px = x + dirX * lead + nx * o;
    const py = y + dirY * lead + ny * o;
    const h = 10 + Math.round(8 * (1 - Math.abs(o) / Math.max(1, width)));
    g.globalAlpha = alpha;
    g.fillStyle = '#050a12';
    g.fillRect(Math.round(px) - 5, Math.round(py) - h - 1, 10, h + 2);
    g.fillStyle = DEM_RAMP[2];
    g.fillRect(Math.round(px) - 4, Math.round(py) - h, 8, h);
    g.fillStyle = DEM_RAMP[3];
    g.fillRect(Math.round(px + dirX * 4) - 4, Math.round(py + dirY * 4) - h, 8, 4);
  }
}

/** 落地影子：离地感靠它，不靠透视。 */
function demShadow(g: Painter, x: number, y: number, w: number, alpha: number): void {
  g.globalAlpha = alpha * 0.3;
  g.fillStyle = '#050a12';
  g.fillRect(Math.round(x) - (w >> 1), Math.round(y), w, 3);
}

/** 连续方块带：沿角度每 6px 一段，段段紧贴，读成「剑刃 / 冰脊」而不是散点。 */
function demBand(
  g: Painter, x: number, y: number, angle: number,
  from: number, to: number, thick: number, alpha: number, tier = 2,
): void {
  const ux = Math.cos(angle);
  const uy = Math.sin(angle);
  for (let d = from; d <= to; d += 6) {
    demBlock(g, x + ux * d - 3, y + uy * d - (thick >> 1), 6, thick, alpha, tier);
  }
}

/** 命中兑现：白芯 + 4 向粗亮冲击块 + 碎霜，2~3 帧内读完。 */
function demImpact(g: Painter, x: number, y: number, alpha: number, r = 30): void {
  for (let k = 0; k < 4; k += 1) {
    const a = (k / 4) * Math.PI * 2;
    demBlock(g, x + Math.cos(a) * r - 7, y + Math.sin(a) * r - 5, 14, 9, alpha, 3);
  }
  g.globalAlpha = alpha;
  g.fillStyle = DEM_RAMP[3];
  g.fillRect(Math.round(x) - 3, Math.round(y) - 3, 6, 6);
  for (let k = 0; k < 10; k += 1) {
    const a = (k * 2.399) % (Math.PI * 2);
    const d = r * 0.5 + (k * 7) % 22;
    g.globalAlpha = alpha * (1 - k * 0.07);
    g.fillStyle = k % 3 === 0 ? DEM_RAMP[3] : DEM_RAMP[2];
    g.fillRect(Math.round(x + Math.cos(a) * d) - 2, Math.round(y + Math.sin(a) * d) - 2, 5, 5);
  }
}

/**
 * 霜序五技能一次性 FX：全部是连续体素块 + 角色动作 + 兑现节奏。
 * u 是 fx 生命进度（0→1），所有「动画」由 u 驱动，不用 Date.now / random。
 */
/**
 * 霜序五技能一次性 FX。
 * 角色挥剑 / 跃起 / 劈下全部由 drawPlayer 的本体动作完成，这里**不画第二把剑**，
 * 只画剑刃轨迹、冰体、落地兑现与命中反馈。u 是 fx 生命进度，动画全由 u 驱动。
 */
export function paintDemeterFx(g: Painter, fx: DemeterFx, u: number, fade: number): void {  const ux = Math.cos(fx.angle);
  const uy = Math.sin(fx.angle);
  const nx = -uy;
  const ny = ux;

  // 疾行回程：只画落点的一圈风屑，不画任何沿路径的拖影。
  if (fx.kind === 'athenaReturn') {
    for (let i = 0; i < 10; i += 1) {
      const a = (i / 10) * Math.PI * 2;
      g.globalAlpha = fade * 0.8;
      g.fillStyle = i % 3 === 0 ? ATH_RAMP[3] : ATH_RAMP[2];
      g.fillRect(Math.round(fx.x + Math.cos(a) * 22) - 2,
        Math.round(fx.y + Math.sin(a) * 22) - 2, 5, 5);
    }
    demShadow(g, fx.x, fx.y + 3, 26, fade);
    return;
  }

  /* ---- 双曜五技能：静态瞬时剪影，不画沿路径推进的飞行体（铁律） ---- */
  // ① 日矢：单支长箭（窄箭杆 + 三角箭头 + V 形尾羽）。
  if (fx.kind === 'apolloSun') {
    for (let d = 8; d <= fx.reach; d += 6) {
      g.globalAlpha = fade * 0.85;
      g.fillStyle = APO_RAMP[2];
      g.fillRect(Math.round(fx.x + ux * d) - 2, Math.round(fx.y + uy * d) - 2, 5, 4);
    }
    for (let j = 0; j < 3; j += 1) {
      const w = 14 - j * 4;
      demBlock(g, fx.x + ux * (fx.reach + j * 5) - (w >> 1),
        fx.y + uy * (fx.reach + j * 5) - (w >> 1), w, w, fade, 3);
    }
    for (const side of [-1, 1]) {
      for (let j = 0; j < 3; j += 1) {
        g.globalAlpha = fade * 0.7;
        g.fillStyle = APO_RAMP[3];
        g.fillRect(Math.round(fx.x + nx * side * (4 + j * 3) - ux * j * 4) - 2,
          Math.round(fx.y + ny * side * (4 + j * 3) - uy * j * 4) - 2, 4, 4);
      }
    }
    demShadow(g, fx.x + ux * fx.reach * 0.5, fx.y + uy * fx.reach * 0.5 + 4, 20, fade);
    return;
  }
  // ② 瘟疫银箭：三支并列箭廊 + 6 颗毒雾粒（走廊半宽 def.width+18）。
  if (fx.kind === 'apolloPlague') {
    for (const off of [-22, 0, 22]) {
      for (let d = 8; d <= fx.reach; d += 8) {
        g.globalAlpha = fade * (off === 0 ? 0.9 : 0.65);
        g.fillStyle = off === 0 ? APO_RAMP[3] : APO_RAMP[2];
        g.fillRect(Math.round(fx.x + ux * d + nx * off) - 2,
          Math.round(fx.y + uy * d + ny * off) - 2, 5, 4);
      }
      demBlock(g, fx.x + ux * fx.reach + nx * off - 5,
        fx.y + uy * fx.reach + ny * off - 5, 10, 10, fade, 3);
    }
    for (let k = 0; k < 6; k += 1) {
      const d = 30 + k * (fx.reach / 8);
      const off = ((k * 13) % 45) - 22;
      g.globalAlpha = fade * 0.55;
      g.fillStyle = k % 2 === 0 ? APO_RAMP[3] : APO_RAMP[2];
      g.fillRect(Math.round(fx.x + ux * d + nx * off) - 2,
        Math.round(fx.y + uy * d + ny * off) - 2, 4, 4);
    }
    return;
  }
  // ③ 月华穿云：月牙实体缺口 + 一支贯穿箭（不是一圈点）。
  if (fx.kind === 'apolloMoon') {
    for (let k = 0; k <= 14; k += 1) {
      const a = -1.2 + (k / 14) * 2.4;
      const r = 34;
      g.globalAlpha = fade * 0.8;
      g.fillStyle = k % 3 === 0 ? APO_RAMP[3] : APO_RAMP[2];
      g.fillRect(Math.round(fx.x + Math.cos(a) * r) - 3,
        Math.round(fx.y - 24 + Math.sin(a) * r) - 3, 7, 7);
    }
    for (let d = 0; d <= fx.reach; d += 8) {
      g.globalAlpha = fade * 0.9;
      g.fillStyle = APO_RAMP[3];
      g.fillRect(Math.round(fx.x + ux * d) - 2, Math.round(fx.y + uy * d) - 2, 5, 5);
    }
    demBlock(g, fx.x + ux * fx.reach - 7, fx.y + uy * fx.reach - 7, 14, 14, fade, 3);
    return;
  }
  // ④ 日轮疫雨：r=def.width 正圆内 8 支下坠箭 + 中心日轮亮芯。
  if (fx.kind === 'apolloRain') {
    demRing(g, fx.x, fx.y, fx.reach, fade * 0.7, APO_RAMP[2], 6);
    for (let i = 0; i < 8; i += 1) {
      const a = (i / 8) * Math.PI * 2;
      const d = fx.reach * 0.55;
      const bx2 = fx.x + Math.cos(a) * d;
      const by2 = fx.y + Math.sin(a) * d;
      g.globalAlpha = fade * 0.9;
      g.fillStyle = APO_RAMP[2];
      g.fillRect(Math.round(bx2) - 2, Math.round(by2) - 14, 4, 16);
      g.fillStyle = APO_RAMP[3];
      g.fillRect(Math.round(bx2) - 3, Math.round(by2) + 1, 6, 4);
    }
    for (let j = 0; j < 3; j += 1) {
      const w = 26 - j * 8;
      demBlock(g, fx.x - (w >> 1), fx.y - (w >> 1), w, w, fade, 3);
    }
    demShadow(g, fx.x, fx.y + 6, fx.reach, fade);
    return;
  }
  // ⑤ 月狩穿云：月牙 + 单支追猎箭 + 星点，不画圆域（预警圈负责范围）。
  if (fx.kind === 'apolloHunt') {
    for (let k = 0; k <= 12; k += 1) {
      const a = -1.1 + (k / 12) * 2.2;
      g.globalAlpha = fade * 0.8;
      g.fillStyle = k % 3 === 0 ? APO_RAMP[3] : APO_RAMP[2];
      g.fillRect(Math.round(fx.x + Math.cos(a) * 30) - 3,
        Math.round(fx.y + Math.sin(a) * 30) - 3, 6, 6);
    }
    for (let d = 0; d <= fx.reach; d += 7) {
      g.globalAlpha = fade * 0.85;
      g.fillStyle = APO_RAMP[3];
      g.fillRect(Math.round(fx.x + ux * d) - 2, Math.round(fx.y + uy * d) - 2, 5, 5);
    }
    demImpact(g, fx.x + ux * fx.reach * 0.7, fx.y + uy * fx.reach * 0.7, fade * 0.6, 18);
    return;
  }
  // 起手/残留层：沿走廊稀疏箭痕刻度，低存在感，不堆碎块。
  if (fx.kind === 'apolloTrace') {
    for (let k = 0; k < 6; k += 1) {
      const d = 12 + k * (fx.reach / 6);
      g.globalAlpha = fade * 0.3;
      g.fillStyle = k % 2 === 0 ? APO_RAMP[2] : APO_RAMP[1];
      g.fillRect(Math.round(fx.x + ux * d) - 2, Math.round(fx.y + uy * d) - 2, 4, 4);
    }
    return;
  }

  /* ---- 神行五技能：形状按 forgeax-神行线技能美术规格.md §4，两两不撞 ---- */
  // ① 疾行：单向残影（三层同心头 + 5 段断续羽片拖尾 + 4 颗风屑）
  if (fx.kind === 'athenaDash') {
    const travel = Math.min(1, u / 0.5) * fx.reach;
    for (let k = 0; k < 3; k += 1) {
      const w = 16 - k * 5;
      demBlock(g, fx.x + ux * (travel - k * 6) - (w >> 1),
        fx.y + uy * (travel - k * 6) - (w >> 1), w, w, fade * (1 - k * 0.2), 2);
    }
    for (let k = 1; k <= 5; k += 1) {
      const w = 6 - (k >> 1);
      g.globalAlpha = fade * (1 - k * 0.14);
      g.fillStyle = k % 2 === 0 ? ATH_RAMP[3] : ATH_RAMP[2];
      g.fillRect(Math.round(fx.x + ux * (travel - k * 12)) - 2,
        Math.round(fx.y + uy * (travel - k * 12)) - 2, w, w);
    }
    demShadow(g, fx.x + ux * travel, fx.y + uy * travel + 6, 22, fade);
    return;
  }
  // ② 风隙：双层粗亮外扩环 + 12 组径向羽片 + 风屑与落地影子，中心留空。
  if (fx.kind === 'athenaRift') {
    const k = Math.min(1, u / 0.35);
    const r = Math.round(fx.reach * k);
    demRing(g, fx.x, fx.y, r, fade * 0.85, ATH_RAMP[2], 6);
    demRing(g, fx.x, fx.y, Math.round(r * 0.62), fade * 0.55, ATH_RAMP[3], 5);
    for (let i = 0; i < 12; i += 1) {
      const a = (i / 12) * Math.PI * 2;
      for (let j = 1; j <= 3; j += 1) {
        const w = 5 + (j === 3 ? 2 : 0);
        g.globalAlpha = fade * (0.9 - j * 0.2);
        g.fillStyle = j % 2 === 0 ? ATH_RAMP[3] : ATH_RAMP[2];
        g.fillRect(Math.round(fx.x + Math.cos(a) * (24 + j * 26)) - (w >> 1),
          Math.round(fx.y + Math.sin(a) * (24 + j * 26)) - (w >> 1), w, w);
      }
    }
    for (let i = 0; i < 12; i += 1) {
      const a = (i / 12) * Math.PI * 2 + 0.26;
      g.globalAlpha = fade * 0.55;
      g.fillStyle = ATH_RAMP[3];
      g.fillRect(Math.round(fx.x + Math.cos(a) * (r * 0.35)) - 2,
        Math.round(fx.y + Math.sin(a) * (r * 0.35)) - 2, 4, 4);
    }
    demShadow(g, fx.x, fx.y + 4, 44, fade);
    return;
  }

  // ③ 信使疾影：单链托运（一条 6 段拖链 + 两端三层同心，不画范围圈）
  if (fx.kind === 'athenaChain') {
    for (let k = 0; k <= 6; k += 1) {
      const t = k / 6;
      const w = Math.round(5 - 2 * t);
      const ox = ((k * 7) % 5) - 2;
      g.globalAlpha = fade * (0.55 + 0.4 * t);
      g.fillStyle = k % 2 === 0 ? ATH_RAMP[3] : ATH_RAMP[2];
      g.fillRect(Math.round(fx.x + ux * fx.reach * t + nx * ox) - (w >> 1),
        Math.round(fx.y + uy * fx.reach * t + ny * ox) - (w >> 1), w, w);
    }
    for (const d of [0, fx.reach]) {
      for (let k = 0; k < 3; k += 1) {
        const w = 16 - k * 5;
        demBlock(g, fx.x + ux * d - (w >> 1), fx.y + uy * d - (w >> 1), w, w, fade, 2);
      }
    }
    return;
  }
  // ④ 神锋裁决：粗亮边界环 + 双层 14×9 冲击环 + 边界摆位角标 +
  // 圆心竖向亮刃光柱 + 8 向放射裂纹，兑现段按 k 外扩。
  if (fx.kind === 'athenaVerdict') {
    const k = Math.min(1, u / 0.5);
    demRing(g, fx.x, fx.y, fx.reach, fade * 0.8, ATH_RAMP[2], 10);
    for (const frac of [0.62, 1]) {
      const r = Math.round(fx.reach * frac * k);
      demRing(g, fx.x, fx.y, r, fade * 0.7, frac === 1 ? ATH_RAMP[2] : ATH_RAMP[3], 8);
    }
    // 边界上 8 处摆位角标（L 形），给「把人摆到环上」一个可读标记。
    for (let i = 0; i < 8; i += 1) {
      const a = (i / 8) * Math.PI * 2;
      const bx = fx.x + Math.cos(a) * (fx.reach - 2);
      const by = fx.y + Math.sin(a) * (fx.reach - 2);
      g.globalAlpha = fade * 0.9;
      g.fillStyle = ATH_RAMP[3];
      g.fillRect(Math.round(bx) - 5, Math.round(by) - 5, 10, 3);
      g.fillRect(Math.round(bx) - 5, Math.round(by) - 5, 3, 10);
    }
    // 圆心竖刃：三层同心 + 一道竖向亮刃光柱（不是方块堆）。
    for (let j = 0; j < 3; j += 1) {
      const w = 22 - j * 6;
      demBlock(g, fx.x - (w >> 1), fx.y - 20 + j * 2, w, w >> 1,
        fade * (1 - j * 0.12), 3 - (j % 2));
    }
    g.globalAlpha = fade * 0.9;
    g.fillStyle = ATH_RAMP[3];
    g.fillRect(Math.round(fx.x) - 2, Math.round(fx.y) - 74, 4, 62);
    // 8 向放射裂纹
    for (let i = 0; i < 8; i += 1) {
      const a = (i / 8) * Math.PI * 2;
      for (let j = 1; j <= 4; j += 1) {
        g.globalAlpha = fade * (0.75 - j * 0.13);
        g.fillStyle = j % 2 === 0 ? ATH_RAMP[3] : ATH_RAMP[2];
        g.fillRect(Math.round(fx.x + Math.cos(a) * (30 + j * 22)) - 3,
          Math.round(fx.y + Math.sin(a) * (30 + j * 22)) - 3, 6, 6);
      }
    }
    demShadow(g, fx.x, fx.y + 6, 70, fade);
    return;
  }

  // ⑤ 双蛇疾影：两条 S 形链在 midpoint 交叉 + 交叉点白芯，严禁画范围圈
  if (fx.kind === 'athenaSwap') {
    for (let chain = 0; chain < 2; chain += 1) {
      for (let k = 0; k <= 6; k += 1) {
        const t = k / 6;
        const bend = Math.sin(t * Math.PI) * 14 * (chain === 0 ? 1 : -1);
        const w = Math.round(5 - 2 * t);
        g.globalAlpha = fade * (0.55 + 0.4 * t);
        g.fillStyle = chain === 0 ? ATH_RAMP[2] : ATH_RAMP[3];
        g.fillRect(Math.round(fx.x + ux * fx.reach * t + nx * bend) - (w >> 1),
          Math.round(fx.y + uy * fx.reach * t + ny * bend) - (w >> 1), w, w);
      }
    }
    g.globalAlpha = fade;
    g.fillStyle = ATH_RAMP[3];
    g.fillRect(Math.round(fx.x + ux * fx.reach / 2) - 3,
      Math.round(fx.y + uy * fx.reach / 2) - 3, 6, 6);
    return;
  }


  // ① 霜刃：扇形刀光 → 楔形剑气（前宽后窄）→ 命中兑现。
/** 霜刃：删掉凭空的蓝色圆弧；剑气由角色挥剑产生（drawPlayer 驱 swing），
 *  这里只画从手部沿挥剑方向展开的楔形刀光，不生成第二把剑。 */
  if (fx.kind === 'frostSlash') {
    if (fx.max > 1) {
      // frostMark 残留通道：贴地短霜痕，低亮度，不画圆弧、不画剑。
      for (let k = 0; k < 5; k += 1) {
        g.globalAlpha = fade * 0.35;
        g.fillStyle = DEM_RAMP[1];
        g.fillRect(Math.round(fx.x + ux * (16 + k * 14)) - 2,
          Math.round(fx.y + uy * (16 + k * 14)) - 2, 4, 4);
      }
      return;
    }
    // 与 updateWaves() 的判定完全同源：同一份 surgeFront、同一个 u。
    const len = surgeFront(fx.reach, u);
    for (let d = 0; d <= len; d += 6) {
      const t = d / Math.max(1, len);
      const thick = Math.round(4 + 14 * t);
      demBlock(g, fx.x + ux * d - 3, fx.y + uy * d - (thick >> 1), 6, thick,
        fade * (0.5 + 0.5 * t), 2);
    }
    g.globalAlpha = fade;
    g.fillStyle = DEM_RAMP[3];
    g.fillRect(Math.round(fx.x + ux * len) - 3, Math.round(fx.y + uy * len) - 3, 6, 6);
    if (u > 0.3) demImpact(g, fx.x + ux * len * 0.8, fx.y + uy * len * 0.8, fade * 0.7, 18);
    demShadow(g, fx.x, fx.y + 4, 26, fade);
    return;
  }

  // 霜封大地起手：只在角色脚下的霜雾，不画墙（墙由落点通道画）。
  if (fx.kind === 'frostTell') {
    for (let k = 0; k < 8; k += 1) {
      const a = (k / 8) * Math.PI * 2;
      g.globalAlpha = fade * 0.4;
      g.fillStyle = k % 3 === 0 ? DEM_RAMP[3] : DEM_RAMP[2];
      g.fillRect(Math.round(fx.x + Math.cos(a) * (10 + u * 14)) - 2,
        Math.round(fx.y + Math.sin(a) * (10 + u * 14)) - 2, 4, 4);
    }
    demShadow(g, fx.x, fx.y + 3, 24, fade);
    return;
  }

  // ② 霜封大地：错落碎冰板拼成的墙，按 u 从中心向两端立起，无顶部尖头。
  if (fx.kind === 'frostWall') {
    // 与 walls.dir 同源：墙垂直于角色→光标方向，角色面对一整面墙。
    const wux = -uy;
    const wuy = ux;
    const rise = Math.min(1, u / 0.22);
    paintFrostWallFace(g, fx.x, fx.y, wux, wuy, fx.reach / 2, 20, fade, rise);
    if (u > 0.3) demImpact(g, fx.x, fx.y, fade * 0.7, 26);
    return;
  }

  // ④ 万物霜寂：推进的碎冰板前缘 + 连续霜痕，与沧溟浪脊不同族。
  if (fx.kind === 'iceFront') {
    const front = Math.min(1, u) * fx.reach;
    demRect(g, fx.x, fx.y, ux, uy, fx.reach / 2, demFrontHalf(), fade * 0.32, DEM_RAMP[1]);
    paintIceFrontEdge(g, fx.x, fx.y, ux, uy, front, demFrontHalf(), fade);
    return;
  }

  // ⑤a 霜锋秘仪起点：只给脚下跃起气流，剑由角色本体举。
  if (fx.kind === 'frostLeap') {
    const rise = Math.min(1, u / 0.8);
    demShadow(g, fx.x, fx.y + 4, 30, fade);
    for (let k = 0; k < 6; k += 1) {
      const a = (k / 6) * Math.PI * 2;
      g.globalAlpha = fade * (0.5 - rise * 0.2);
      g.fillStyle = DEM_RAMP[2];
      g.fillRect(Math.round(fx.x + Math.cos(a) * (10 + rise * 12)) - 2,
        Math.round(fx.y + Math.sin(a) * (10 + rise * 12)) - 2, 4, 4);
    }
    return;
  }

  // ⑤b 霜锋秘仪落点：落地帧（u=0）就有兑现，不再等 u>0.35。
  const drop = 0.25 + 0.75 * Math.min(1, u / 0.25);
  demRing(g, fx.x, fx.y, demVerdictRadius(), fade * (0.4 + 0.4 * drop), DEM_RAMP[2], 6);
  if (drop > 0) {
    const k = Math.min(1, drop * 2.2);
    // 中心不再是 64×52 纯色冰块：三层同心亮芯 + 8 组错落冰棱 + 放射冰晶裂纹。
    for (let j = 0; j < 3; j += 1) {
      const w = 22 - j * 6;
      demBlock(g, fx.x - (w >> 1), fx.y - (w >> 1), w, w >> 1,
        fade * k * (1 - j * 0.12), 3 - (j % 2));
    }
    for (let i = 0; i < 8; i += 1) {
      const a = (i / 8) * Math.PI * 2;
      const d = 20 + ((i * 7) % 3) * 8;
      const w = [12, 16, 10, 14][i % 4];
      const h = [14, 18, 12, 16][i % 4];
      demBlock(g, fx.x + Math.cos(a) * d - (w >> 1),
        fx.y + Math.sin(a) * d - h, w, h, fade * k * 0.9, 2);
      // 冰晶折线：4px 方块向外连成裂纹，静止不上飘。
      for (let j = 1; j <= 5; j += 1) {
        const wob = ((i * 3 + j * 5) % 5) - 2;
        const dd = 26 + j * 9;
        g.globalAlpha = fade * k * (0.7 - j * 0.09);
        g.fillStyle = j % 2 === 0 ? DEM_RAMP[3] : DEM_RAMP[2];
        g.fillRect(Math.round(fx.x + Math.cos(a) * dd - Math.sin(a) * wob) - 2,
          Math.round(fx.y + Math.sin(a) * dd + Math.cos(a) * wob) - 2, 4, 4);
      }
    }
    demRing(g, fx.x, fx.y, Math.round(demVerdictRadius() * 0.62), fade * k, DEM_RAMP[3], 6);
    for (let r = 0; r < 8; r += 1) {
      const a = (r / 8) * Math.PI * 2;
      for (let j = 1; j <= 4; j += 1) {
        demBlock(g, fx.x + Math.cos(a) * (24 + j * 16) - 4,
          fx.y + Math.sin(a) * (24 + j * 16) - 4, 9, 6, fade * k * (1 - j * 0.18), 3);
      }
    }
    demImpact(g, fx.x, fx.y, fade * k, 30);
    demShadow(g, fx.x, fx.y + 8, 70, fade);
  }
}

/**
 * 霜序常驻层：直接读 S 层共享状态现算，两端各自画，不进 hash。
 * 不画独立剑（角色本体在 drawPlayer 里挥），冰墙与冰锋各用独立原语，不共用任何绘制函数。
 */
function drawDemeterLayers(g: Painter, s: GameState): void {
  g.save();
  for (const p of s.players) {
    if (p.extracted) continue;
    if (p.spin !== null) {
      const flash = p.spin.ticks % 12 === 0 ? 0.72 : 0.42;
      demRing(g, p.x, p.y, demSpinRadius(), flash, DEM_RAMP[2], 4);
      const phase = (s.t * 9) % (Math.PI * 2);
      for (let ring = 0; ring < 2; ring += 1) {
        const rr = 56 + ring * 30;
        for (let k = 0; k < 16; k += 1) {
          const a = phase + ring * 0.8 + (k / 16) * Math.PI * 1.1;
          g.globalAlpha = 0.3 + 0.4 * (1 - k / 16);
          g.fillStyle = ring === 1 ? DEM_RAMP[3] : DEM_RAMP[2];
          g.fillRect(Math.round(p.x + Math.cos(a) * rr) - 3,
            Math.round(p.y + Math.sin(a) * rr) - 3, 6, 6);
        }
      }
      demShadow(g, p.x, p.y + 4, 30, 0.6);
    }
    if (p.statuses.some((st) => st.id === 'petrify')) {
      for (let k = 0; k < 8; k += 1) {
        const a = (k / 8) * Math.PI * 2;
        demBlock(g, p.x + Math.cos(a) * 12 - 3, p.y - 26 + Math.sin(a) * 14 - 3,
          6, 8, 0.85, 1);
      }
    }
  }
  for (const w of s.walls) {
    // 4s 到期前 0.6s 从两端向中间收束（life 是 S 层共享状态，两端一致）。
    paintFrostWallFace(g, w.x, w.y, w.dirX, w.dirY, w.half, 20, 0.9,
      Math.min(1, w.life / 0.6));
    demRing(g, w.x, w.y, demZoneRadius(), 0.3, DEM_RAMP[1], 4);
  }
  for (const wave of s.waves) {
    if (wave.defId !== 'ult_demeter') continue;
    const ux = wave.dirX;
    const uy = wave.dirY;
    const nx = -uy;
    const ny = ux;
    demRect(g, wave.x, wave.y, ux, uy, wave.reach / 2, wave.width, 0.3, DEM_RAMP[1]);
    // front 由 updateWaves 逐帧推进，锋刃随时间平移，绝不画成静止横墙。
    paintIceFrontEdge(g, wave.x, wave.y, ux, uy, wave.front, wave.width, 0.8);
  }
  g.restore();
}

/** 神行常驻状态层：读 p.athena 现算，不进 hash、不建 fx 实例。 */
function drawAthenaLayers(g: Painter, s: GameState): void {
  g.save();
  for (const p of s.players) {
    if (p.extracted) continue;
    const a = p.athena;
    if (a === undefined || a === null) continue;
    if (a.anchor !== null) {
      const { x, y } = a.anchor;
      for (const [ox, oy] of [[-14, -14], [10, -14], [-14, 10], [10, 10]]) {
        g.globalAlpha = 0.75;
        g.fillStyle = ATH_RAMP[2];
        g.fillRect(Math.round(x + ox), Math.round(y + oy), 6, 2);
        g.fillRect(Math.round(x + ox), Math.round(y + oy), 2, 6);
      }
      for (let k = 0; k < 3; k += 1) {
        g.globalAlpha = 0.5;
        g.fillStyle = ATH_RAMP[3];
        g.fillRect(Math.round(x - 6 + k * 6), Math.round(y), 4, 4);
      }
    }
    if (a.phaseTicks > 0) {
      const ph = Math.floor(s.t * 6) % 4;
      for (let k = 0; k < 8; k += 1) {
        const ang = (k / 8) * Math.PI * 2 + ph;
        g.globalAlpha = 0.45;
        g.fillStyle = ATH_RAMP[2];
        g.fillRect(Math.round(p.x + Math.cos(ang) * 20) - 2,
          Math.round(p.y - 24 + Math.sin(ang) * 18) - 2, 4, 4);
      }
    }
    if (a.hasteTicks > 0) {
      for (let k = 0; k < 2; k += 1) {
        g.globalAlpha = 0.6;
        g.fillStyle = ATH_RAMP[3];
        g.fillRect(Math.round(p.x - 10 + k * 12), Math.round(p.y), 8, 3);
      }
    }
    if (p.statuses.some((st) => st.id === 'vulnerable')) {
      for (let k = 0; k < 3; k += 1) {
        demBlock(g, p.x - 8 + k * 8, p.y - 34 - (k % 2) * 6, 4, 8, 0.8, 3);
      }
    }
  }
  g.restore();
}

/** 月狩穿云追猎标记：读 s.apolloMarks 现算，两端一致，不进 fx 队列。 */
function apolloTargetPos(s: GameState, code: string): { x: number; y: number } | null {
  if (code.startsWith('sk:')) {
    const sk = s.skeletons[Number(code.slice(3))];
    return sk === undefined || !sk.alive ? null : { x: sk.x, y: sk.y };
  }
  const foe = s.players.find((p) => p.id === code.slice(2));
  return foe === undefined || foe.hp <= 0 ? null : { x: foe.x, y: foe.y };
}

export function drawApolloLayers(g: Painter, s: GameState): void {
  // 月华穿云探测高亮：目标躯干四周的连续描边框 + 头顶亮条，跟着目标坐标现算。
  // 画在实体之上（paint() 的深度排序之后），否则会被角色/怪整个盖住。
  for (const mark of s.apolloRevealed) {
    const at = apolloTargetPos(s, mark.targetCode);
    if (at === null) continue;
    const x = Math.round(at.x);
    const y = Math.round(at.y) - 44;   // 躯干上沿
    for (let i = 0; i <= 9; i += 1) {
      g.globalAlpha = 0.9;
      g.fillStyle = APO_RAMP[3];
      g.fillRect(x - 15 + i * 3, y, 3, 3);          // 上边
      g.fillRect(x - 15 + i * 3, y + 41, 3, 3);     // 下边
    }
    for (let i = 0; i <= 13; i += 1) {
      g.globalAlpha = 0.85;
      g.fillStyle = APO_RAMP[2];
      g.fillRect(x - 15, y + i * 3, 3, 3);          // 左边
      g.fillRect(x + 12, y + i * 3, 3, 3);          // 右边
    }
    g.globalAlpha = 0.95;
    g.fillStyle = APO_RAMP[3];
    g.fillRect(x - 4, y - 8, 8, 4);                 // 头顶亮条
  }
  if (s.apolloMarks.length === 0) return;
  g.save();
  for (const mark of s.apolloMarks) {
    let x = 0;
    let y = 0;
    if (mark.targetCode.startsWith('sk:')) {
      const sk = s.skeletons[Number(mark.targetCode.slice(3))];
      if (sk === undefined || !sk.alive) continue;
      x = sk.x; y = sk.y;
    } else {
      const foe = s.players.find((p) => p.id === mark.targetCode.slice(2));
      if (foe === undefined || foe.hp <= 0) continue;
      x = foe.x; y = foe.y;
    }
    // 头顶一支停住的绿箭 + 4 格倒计时刻度。
    g.globalAlpha = 0.9;
    g.fillStyle = APO_RAMP[2];
    g.fillRect(Math.round(x) - 2, Math.round(y) - 76, 4, 18);
    g.fillStyle = APO_RAMP[3];
    g.fillRect(Math.round(x) - 4, Math.round(y) - 58, 8, 6);
    for (let k = 0; k < 4; k += 1) {
      g.globalAlpha = k < Math.ceil(mark.ticks / 24) ? 0.85 : 0.25;
      g.fillStyle = APO_RAMP[3];
      g.fillRect(Math.round(x) - 10 + k * 6, Math.round(y) - 82, 4, 3);
    }
  }
  g.restore();
}

function drawSkillFx(g: Painter, s: GameState): void {
  for (const fx of s.skillFx) {
    const u = Math.max(0, Math.min(1, 1 - fx.life / fx.max));
    // 两段式：先「亮」着扩散，再把剩下的时间用来淡出。
    // 一直线性淡出的话，特效只活 0.3 秒，截图和玩家都看不到（用户就是抱怨这个）。
    const fade = Math.max(0, Math.min(1, fx.life / (fx.max * 0.55)));
    const spread = ease(Math.min(1, u / 0.35));
    g.save();
    if (isDemeterFx(fx.kind)) {
      // 霜序五技能：独立剪影，不与兵燹 / 沧溟 / 天威换色复用。
      paintDemeterFx(g, fx, u, fade);
      g.restore();
      continue;
    }
    if (isBrandedFx(fx.kind)) {
      // 兵燹五技能走独立形状，不再和同形态的其它技能共用一种粒子。
      paintSkillFx(g, fx, u, fade, spread);
      g.restore();
      continue;
    }
    if (fx.kind === 'sweep') {
      // 扇形刀光：外沿亮 + 内沿更亮，边缘那一列最实，扫过的方向一目了然。
      const r = 34 + (fx.reach - 34) * spread;
      for (let i = 0; i < 13; i += 1) {
        const ang = fx.angle + (i / 12 - 0.5) * 2.2;
        // 中间最实、两端渐隐 —— 这就是「挥过去」的方向感。
        const weight = 1 - Math.abs(i / 12 - 0.5) * 1.7;
        g.globalAlpha = fade * Math.max(0, weight);
        g.fillStyle = '#ffd166';
        const px = fx.x + Math.cos(ang) * r;
        const py = fx.y + Math.sin(ang) * r * 0.62;
        g.fillRect(Math.round(px) - 3, Math.round(py) - 3, 6, 6);
        // 内侧一层更亮的短刀光，让扇形有厚度
        g.fillStyle = '#fff3c4';
        const px2 = fx.x + Math.cos(ang) * (r - 16);
        const py2 = fx.y + Math.sin(ang) * (r - 16) * 0.62;
        g.fillRect(Math.round(px2) - 2, Math.round(py2) - 2, 4, 4);
      }
    } else if (fx.kind === 'bolt') {
      // 两侧霜痕：整条走廊都结霜，越远越淡。
      g.fillStyle = '#8be9fd';
      for (let d = 24; d < fx.reach; d += 22) {
        g.globalAlpha = fade * 0.22;
        const nx = -Math.sin(fx.angle) * 16;
        const ny = Math.cos(fx.angle) * 16 * 0.62;
        const px = fx.x + Math.cos(fx.angle) * d;
        const py = fx.y + Math.sin(fx.angle) * d * 0.62;
        g.fillRect(Math.round(px + nx) - 2, Math.round(py + ny) - 2, 4, 4);
        g.fillRect(Math.round(px - nx) - 2, Math.round(py - ny) - 2, 4, 4);
      }
      // 飞出去的晶体：头大尾小，位置随进度推进。
      const d = 20 + (fx.reach - 20) * ease(Math.min(1, u / 0.4));
      const hx = fx.x + Math.cos(fx.angle) * d;
      const hy = fx.y + Math.sin(fx.angle) * d * 0.62;
      g.globalAlpha = fade;
      g.fillStyle = '#cfe8ff';
      g.fillRect(Math.round(hx) - 5, Math.round(hy) - 7, 10, 14);
      g.fillStyle = '#8be9fd';
      g.fillRect(Math.round(hx) - 2, Math.round(hy) - 10, 4, 6);
      for (let t = 1; t <= 4; t += 1) {
        g.globalAlpha = fade * (0.55 - t * 0.1);
        const tx = hx - Math.cos(fx.angle) * 16 * t;
        const ty = hy - Math.sin(fx.angle) * 10 * t;
        g.fillStyle = '#8be9fd';
        g.fillRect(Math.round(tx) - 2, Math.round(ty) - 2, 4, 4);
      }
    } else if (fx.kind === 'cast') {
      // 脚下法阵：两圈方块 + 上升火花，读条全程都在，越接近完成越亮。
      const r1 = 26 + 8 * Math.sin(s.t * 6);
      const r2 = 40 + 10 * u;
      g.globalAlpha = fade * 0.75;
      for (let i = 0; i < 12; i += 1) {
        const ang = (Math.PI * 2 * i) / 12 + s.t * 0.8;
        g.fillStyle = '#8be9fd';
        g.fillRect(Math.round(fx.x + Math.cos(ang) * r1) - 2, Math.round(fx.y + Math.sin(ang) * r1 * 0.5) - 2, 4, 4);
        g.fillStyle = '#cfe8ff';
        g.fillRect(Math.round(fx.x + Math.cos(-ang) * r2) - 2, Math.round(fx.y + Math.sin(-ang) * r2 * 0.5) - 2, 4, 4);
      }
      for (let i = 0; i < 6; i += 1) {
        const t = (s.t * 1.6 + i / 6) % 1;
        g.globalAlpha = fade * (1 - t) * 0.7;
        g.fillStyle = '#8be9fd';
        g.fillRect(Math.round(fx.x + Math.cos(i * 2.1) * 14) - 2, Math.round(fx.y - 8 - t * 46) - 2, 4, 4);
      }
    } else if (fx.kind === 'dash') {
      // 起手尘土：脚下的 6 个碎块向外散开（冲刺本身的人影在 drawDashTrail 里）。
      g.globalAlpha = fade * 0.8;
      g.fillStyle = '#cfe8ff';
      for (let i = 0; i < 6; i += 1) {
        const ang = fx.angle + Math.PI + (i / 5 - 0.5) * 1.6;
        const d = 10 + 20 * spread;
        g.fillRect(Math.round(fx.x + Math.cos(ang) * d) - 2, Math.round(fx.y + Math.sin(ang) * d * 0.5) - 2, 4, 4);
      }
    } else if (fx.kind === 'fire' || fx.kind === 'venom') {
      // 火墙 / 毒池的落地表现：一圈方块环由内向外铺开 + 竖起的火苗 / 气泡。
      // 和 `impact` 的区别是**大**：这是「地上多了一片东西」，不是「打中了一下」。
      const fire = fx.kind === 'fire';
      const base = fire ? '#fb923c' : '#4ade80';
      const hi = fire ? '#ffd166' : '#bbf7d0';
      const r = 16 + fx.reach * spread;
      g.globalAlpha = fade * 0.5;
      for (let i = 0; i < 16; i += 1) {
        const ang = (Math.PI * 2 * i) / 16;
        g.fillStyle = base;
        g.fillRect(
          Math.round(fx.x + Math.cos(ang) * r) - 4,
          Math.round(fx.y + Math.sin(ang) * r * 0.55) - 3,
          9, 6,
        );
      }
      for (let i = 0; i < 9; i += 1) {
        const phase = (u * 2.4 + i / 9) % 1;
        g.globalAlpha = fade * (1 - phase) * 0.95;
        g.fillStyle = hi;
        const ang = i * 2.399;
        g.fillRect(
          Math.round(fx.x + Math.cos(ang) * fx.reach * 0.45) - 2,
          Math.round(fx.y + Math.sin(ang) * fx.reach * 0.26 - phase * 40) - 3,
          5, fire ? 7 : 5,
        );
      }
    } else if (fx.kind === 'tide') {
      // 水浪：三道沿扇形推出去的水脊，前沿一道亮边。
      for (let layer = 0; layer < 3; layer += 1) {
        const d = (fx.reach * spread) * (0.45 + layer * 0.28);
        g.globalAlpha = fade * (0.75 - layer * 0.18);
        for (let i = 0; i < 11; i += 1) {
          const ang = fx.angle + (i / 10 - 0.5) * 1.1;
          g.fillStyle = layer === 0 ? '#bfdbfe' : '#60a5fa';
          g.fillRect(
            Math.round(fx.x + Math.cos(ang) * d) - 4,
            Math.round(fx.y + Math.sin(ang) * d * 0.58) - 3,
            9, 6,
          );
        }
      }
    } else if (fx.kind === 'shock') {
      // 落雷：从天上劈下来的折线 + 落地的一圈紫环。
      g.globalAlpha = fade;
      for (let i = 0; i < 10; i += 1) {
        const y = fx.y - 8 - i * 14;
        const jitter = Math.sin(i * 2.1 + u * 12) * 7;
        g.fillStyle = i % 2 === 0 ? '#e9d5ff' : '#c084fc';
        g.fillRect(Math.round(fx.x + jitter) - 3, Math.round(y), 6, 15);
      }
      g.globalAlpha = fade * 0.6;
      drawPixelRing(g, fx.x, fx.y, 14 + fx.reach * spread * 0.9, 7 + fx.reach * 0.4 * spread, '#c084fc', { lineWidth: 2 });
    } else if (fx.kind === 'sweepMark') {
      // 地面灼痕：两道同心的弧线留在原地，慢慢淡掉（比闪光长一倍寿命）。
      g.globalAlpha = fade * 0.62;
      for (let i = 0; i < 15; i += 1) {
        const ang = fx.angle + (i / 14 - 0.5) * 2.2;
        const weight = 1 - Math.abs(i / 14 - 0.5) * 1.2;
        if (weight <= 0) continue;
        g.fillStyle = '#ffb454';
        const px = fx.x + Math.cos(ang) * (fx.reach - 12);
        const py = fx.y + Math.sin(ang) * (fx.reach - 12) * 0.62;
        g.fillRect(Math.round(px) - 3, Math.round(py) - 2, 7, 5);
        g.fillStyle = '#ffd166';
        const px2 = fx.x + Math.cos(ang) * (fx.reach - 40);
        const py2 = fx.y + Math.sin(ang) * (fx.reach - 40) * 0.62;
        g.fillRect(Math.round(px2) - 3, Math.round(py2) - 1, 5, 4);
      }
    } else if (fx.kind === 'frostMark') {
      // 霜痕：走廊两侧各一排冰蓝碎块，能读出「往哪边射的」。
      g.globalAlpha = fade * 0.62;
      for (let d = 22; d < fx.reach; d += 14) {
        const nx = -Math.sin(fx.angle) * 18;
        const ny = Math.cos(fx.angle) * 18 * 0.62;
        const px = fx.x + Math.cos(fx.angle) * d;
        const py = fx.y + Math.sin(fx.angle) * d * 0.62;
        g.fillStyle = '#8be9fd';
        g.fillRect(Math.round(px + nx) - 3, Math.round(py + ny) - 2, 6, 4);
        g.fillRect(Math.round(px - nx) - 3, Math.round(py - ny) - 2, 6, 4);
        if ((d - 22) % 28 === 0) {
          g.fillStyle = '#cfe8ff';
          g.fillRect(Math.round(px) - 2, Math.round(py) - 1, 5, 3);
        }
      }
    } else {
      // impact：放射碎块 + 一圈冲击环（方块环，不是椭圆）。
      g.globalAlpha = fade;
      g.fillStyle = '#eaf8ff';
      for (let i = 0; i < 8; i += 1) {
        const ang = (Math.PI * 2 * i) / 8 + fx.angle;
        const d = 6 + fx.reach * spread;
        g.fillRect(Math.round(fx.x + Math.cos(ang) * d) - 2, Math.round(fx.y + Math.sin(ang) * d * 0.6) - 2, 4, 4);
      }
      g.globalAlpha = fade * 0.55;
      drawPixelRing(g, fx.x, fx.y, 14 + fx.reach * spread, 7 + fx.reach * 0.4 * spread, '#8be9fd', { lineWidth: 2 });
    }
    g.restore();
  }
}

/** 冲锋过程中的人影：身后连排的方块拖影 + 脚下速度线（这就是「冲过去的过程」）。 */
function drawDashTrail(g: Painter, s: GameState): void {
  const dash = s.player.dash;
  if (dash === null) return;
  const p = s.player;
  g.save();
  for (let k = 1; k <= 5; k += 1) {
    g.globalAlpha = 0.26 - k * 0.04;
    g.fillStyle = '#8be9fd';
    const bx = p.x - dash.ux * k * 13;
    const by = p.y - dash.uy * k * 9;
    g.fillRect(Math.round(bx) - 7, Math.round(by) - 46, 14, 44);
  }
  g.restore();
}

/**
 * 读条提示（设计 8.4：引导类技能必须有极显眼的引导动作，让对手能反应、能打断）。
 *
 * 画在**世界空间**、跟着玩家走：头顶一条进度条 + 名号，脚下套一圈方块环。
 * 对手看见「他在读条、还剩多久」才有打断的动机，这比 HUD 角落里的一个数字有用。
 */
/**
 * 读条期落点范围预警（2026-11-30 真机实测事故修复）。
 * 之前把预警画在兑现后 0.85 秒的 fx（drawHammer）里，startCast 只 spawn 脚下法阵，
 * 天火铸炉 1.4 秒引导期间完全没有范围提示，对方不知道往哪躲。
 * 现在纯 V 层读 `s.players[].cast`（PLAYER_KEYS 里进 hash，两端一致），
 * 对 strike / zone 在落点画：粗亮正圆边界环 + 圈内收缩倒计时环 + 中心十字。
 */
function drawCastTelegraphs(g: Painter, s: GameState, viewer: Player): void {
  const sightR = myVision(s);
  g.save();
  // 引导状态优先取每个玩家实体上的 cast；联机下尚未同步时用全局 s.cast 兜底，
  // 保证引导期一定有范围提示（2026-11-30 真机反馈「囚笼引导期看不到」）。
  const casts: Array<{ p: Player; cast: NonNullable<Player['cast']> }> = [];
  for (const p of s.players) {
    if (p.extracted) continue;
    if (p.cast !== null && p.cast !== undefined) casts.push({ p, cast: p.cast });
  }
  if (casts.length === 0 && s.cast !== null) casts.push({ p: s.player, cast: s.cast });
  for (const { p, cast } of casts) {
    const def = skillDef(cast.id);
    if (def === null) continue;
    const x = cast.aimX;
    const y = cast.aimY;
    // cage 的判定落点会被钳到 reach 内：可见性判断也必须用钳位后的点，
    // 否则点在视野外 / 超距时整段跳过，钳位后明明看得见的方框却不画。
    const ddx0 = x - p.x;
    const ddy0 = y - p.y;
    const dist0 = Math.sqrt(ddx0 * ddx0 + ddy0 * ddy0) || 1;
    const scale0 = def.kind === 'cage' && dist0 > def.reach ? def.reach / dist0 : 1;
    const sightX = p.x + ddx0 * scale0;
    const sightY = p.y + ddy0 * scale0;
    if (!inSight(s.world, viewer.x, viewer.y, sightX, sightY, sightR)) continue;
    const k = Math.max(0, Math.min(1, cast.t / Math.max(0.001, cast.total)));
    // 天威五技能按 id 用专用紫色预警（圆 / 走廊），不落到通用火色兜底。
    // bolt 类（sky_bolt / divine_edict）也要画，所以分派放在 strike/zone 过滤之前。
    if (cast.id === 'sky_bolt') {
      paintZeusCircleTelegraph(g, { x, y, radius: def.width, k, kind: 'field' });
      continue;
    }
    if (cast.id === 'divine_edict') {
      paintZeusCorridorTelegraph(g, {
        x: p.x, y: p.y, angle: Math.atan2(y - p.y, x - p.x),
        reach: def.reach, halfWidth: def.width, k,
      });
      continue;
    }
    if (cast.id === 'ult_zeus' || cast.id === 'ult_hera') {
      paintZeusCircleTelegraph(g, {
        x: p.x, y: p.y, radius: def.reach, k,
        kind: cast.id === 'ult_zeus' ? 'curtain' : 'pull',
      });
      continue;
    }
    // 霜封大地：220×28 长方形墙位预警，与 walls 判定同源，不画圆环。
    if (cast.id === 'frost_field') {
      // 与 resolveDemeterSkill 生成 walls 用同一份钳位公式 / 同一对 dir，
      // 不许用未钳位的 sightX/sightY（光标超出 reach 时预警会与墙错位）。
      const wdx = x - p.x;
      const wdy = y - p.y;
      const wd = Math.sqrt(wdx * wdx + wdy * wdy) || 1;
      const wnx = wdx / wd;
      const wny = wdy / wd;
      const wdist = Math.min(wd, def.reach);
      const wallX = p.x + wnx * wdist;
      const wallY = p.y + wny * wdist;
      const wux = -wny;
      const wuy = wnx;
      paintFrostWallFace(g, wallX, wallY, wux, wuy, Math.trunc(def.reach / 2),
        Math.round(8 + k * 12), 0.35 + k * 0.5);
      demRing(g, wallX, wallY, def.zone?.radius ?? demZoneRadius(), 0.3, DEM_RAMP[1], 4);
      continue;
    }
    // 神行：风隙 r175 / 神锋裁决 r240 的青绿正圆预警 + 收缩倒计时 + 中心十字，
    // 不落到 paintCastTelegraph 的通用火色兜底，也不画范围圈误导成 AOE。
    if (cast.id === 'tactical_wall' || cast.id === 'ult_athena') {
      demRing(g, p.x, p.y, def.reach, 0.72, ATH_RAMP[2], 6);
      demRing(g, p.x, p.y, def.reach * (0.92 - 0.78 * k), 0.25 + 0.35 * k, ATH_RAMP[3], 4);
      g.globalAlpha = 0.7;
      g.fillStyle = ATH_RAMP[3];
      g.fillRect(Math.round(p.x) - 1, Math.round(p.y) - 12, 3, 24);
      g.fillRect(Math.round(p.x) - 12, Math.round(p.y) - 1, 24, 3);
      continue;
    }
    // determinism-ok: 纯 V 层预警绘制，角度 / 钳位不进判定 / hash。
    // 瞬发 cone（潮拍）不画预警；其余 cone 仍用扇形。
    if (def.kind === 'cone') {
      if (cast.total > 0) {
        paintConeTelegraph(g, {
          x: p.x, y: p.y, angle: Math.atan2(y - p.y, x - p.x),
          reach: def.reach, halfAngle: def.width, k,
        });
      }
      continue;
    }
    // 万物霜寂：冰锋走廊预警，不复用沧溟的 paintSurgeTelegraph（避免照搬浪脊）。
    if (cast.id === 'ult_demeter') {
      const a = Math.atan2(y - p.y, x - p.x);
      const iux = Math.cos(a);
      const iuy = Math.sin(a);
      demRect(g, p.x, p.y, iux, iuy, def.reach / 2, def.width,
        0.45 + k * 0.35, DEM_RAMP[2]);
      // 预警期锋刃随读条进度 k 向前推进，与落地后的推进方向同一套形状。
      paintIceFrontEdge(g, p.x, p.y, iux, iuy,
        def.reach * k, def.width, 0.35 + k * 0.5);
      continue;
    }
    // 怒海吞天：长方形大浪预警（不是扇形 / 圆），与 surge() 的矩形判定同源。
    if (def.kind === 'surge') {
      if (cast.total > 0) {
        paintSurgeTelegraph(g, {
          x: p.x, y: p.y, angle: Math.atan2(y - p.y, x - p.x),
          reach: def.reach, halfWidth: def.width, k,
        });
      }
      continue;
    }
    // 海沫囚笼：方框预警；落点按 reach 钳位，与 cage() 的判定落点逐字一致。
    if (def.kind === 'cage') {
      paintCageTelegraph(g, { x: sightX, y: sightY, half: def.width, k });
      continue;
    }
    if (def.kind !== 'strike' && def.kind !== 'zone') continue;
    const radius = def.kind === 'strike'
      ? def.width
      : (def.zone !== undefined ? def.zone.radius : def.width);
    if (radius <= 0) continue;
    // 海沫缚：冷蓝潮汐圈（半径直接取 zone.radius），不再复用天火铸炉的火色落点圈。
    if (cast.id === 'foam_bind') {
      paintTidalTelegraph(g, { x, y, radius, k });
      continue;
    }
    // 天火铸炉保留原身份图案；其余圆形落点技能仍走通用火色圈。
    if (cast.id === 'ult_hephaestus') {
      paintCastTelegraph(g, { id: cast.id, x, y, radius, k });
      continue;
    }
    // 其余圆形落点技能按 id 走 paintCastTelegraph（内含沧溟水色 / 天火铸炉十字）。
    // 内联的硬编码火色兜底已删除：天威在上面按 id 分派，不会再落到这里。
    paintCastTelegraph(g, { id: cast.id, x, y, radius, k });
  }
  g.restore();
}

/**
 * 预警期陨石（2026-11-30 时序修复）。
 * 旧版陨石下落画在兑现后的 fx 里，而 fx 是伤害结算之后才 spawn 的 →
 * 玩家看到「读条一结束就掉血，陨石才刚从天上冒出来」。
 * 现在按 `s.players[].cast` 的进度画：预警前 50% 只有落点圈；
 * 后 50% 陨石出现并下落，`k=1` 时 hy 正好等于落点 y —— 与 advanceCast
 * 结算伤害同帧。画在弹道之后 / 技能特效之前（实体之上、飞在空中的东西）。
 */
function drawCastMeteors(g: Painter, s: GameState, viewer: Player): void {
  const sightR = myVision(s);
  const ramp = ['#7c2d12', '#c2410c', '#fb923c', '#ffd166', '#fff3c4'] as const;
  g.save();
  for (const p of s.players) {
    if (p.extracted) continue;
    const cast = p.cast;
    if (cast === null || cast === undefined || cast.id !== 'ult_hephaestus') continue;
    const k = Math.max(0, Math.min(1, cast.t / Math.max(0.001, cast.total)));
    if (k < 0.5) continue;
    const x = cast.aimX;
    const y = cast.aimY;
    if (!inSight(s.world, viewer.x, viewer.y, x, y, sightR)) continue;
    const fall = (k - 0.5) / 0.5;
    const hy = y - (1 - fall) * 150;
    const bx = Math.round(x);
    const by = Math.round(hy);
    // 三层同心方块火团
    g.globalAlpha = 1;
    g.fillStyle = ramp[1]; g.fillRect(bx - 17, by - 16, 34, 33);
    g.fillStyle = ramp[2]; g.fillRect(bx - 12, by - 11, 24, 22);
    g.fillStyle = ramp[3]; g.fillRect(bx - 7, by - 6, 14, 13);
    g.fillStyle = ramp[4]; g.fillRect(bx - 3, by - 3, 6, 6);
    // 向上递减的水滴拖尾（seeded 摆动，不用 Math.random）
    for (let i = 1; i <= 8; i += 1) {
      const sz = Math.max(3, Math.round(16 - i * 1.6));
      g.globalAlpha = 0.72 - i * 0.07;
      g.fillStyle = i < 3 ? ramp[4] : i < 6 ? ramp[3] : ramp[2];
      const dx = Math.sin(i * 12.9898 + x) * 5;
      g.fillRect(Math.round(bx + dx - sz / 2), by - i * 14, sz, sz);
    }
    // 外圈碎块
    for (let i = 0; i < 6; i += 1) {
      const a = (Math.PI * 2 * i) / 6 + Math.sin(x + y) * 2;
      const d = 20 + Math.abs(Math.sin(i * 7.3 + y)) * 8;
      g.globalAlpha = 0.65;
      g.fillStyle = ramp[3];
      g.fillRect(Math.round(x + Math.cos(a) * d) - 2,
        Math.round(hy + Math.sin(a) * d) - 2, 5, 5);
    }
  }
  g.restore();
}

function drawCastBar(g: Painter, s: GameState): void {
  const cast = s.cast;
  if (cast === null) return;
  const def = skillDef(cast.id);
  // 天火铸炉是「落点预警」不是引导：不画读条条 / 脚下蓝环，倒计时交给世界里的收缩环。
  if (def?.id === 'ult_hephaestus') return;
  const p = s.player;
  const ratio = cast.total > 0 ? Math.min(1, cast.t / cast.total) : 1;
  const w = 76;
  const x = Math.round(p.x - w / 2);
  const y = Math.round(p.y - bodyHeight(KNIGHT) - 34);
  drawPixelRing(g, p.x, p.y + 2, 26, 11, '#8be9fd', { alpha: 0.45, lineWidth: 2 });
  g.fillStyle = 'rgba(8,16,24,0.88)';
  g.fillRect(x - 2, y - 2, w + 4, 12);
  g.fillStyle = '#8be9fd';
  g.fillRect(x, y, Math.round(w * ratio), 8);
  text(g, def?.name ?? '读条', p.x, y - 12, 11, '#8be9fd', 'center', '700');
}

/**
 * 档位点数 → 引导总秒数，唯一来源是 `consumable.xlsx::repair_amount / repair_seconds`。
 * 同一档的 6 个品质秒数相同；取该档最大值，表以后按品质分档也不会算错进度。
 * 只在模块加载时建一次，绘制每帧不扫表。
 */
const REPAIR_SECONDS = new Map<number, number>();
for (const row of consumable) {
  if (row.repair_amount <= 0) continue;
  REPAIR_SECONDS.set(
    row.repair_amount,
    Math.max(REPAIR_SECONDS.get(row.repair_amount) ?? 0, row.repair_seconds),
  );
}

/**
 * 局内维修读条（世界空间、跟着人物头顶走）。
 *
 * 状态只认 `Player.repair`（起手 / 逐帧衰减都在判定层，且进 PLAYER_KEYS / hash，
 * 两端一致），所以本机和远端玩家只要在视野里都能读出「他在修装备、还剩多久」。
 * 总时长由起手锁定的档位点数 `amount` 查上面那份表，再乘冬藏倍率（`repairTimeMul`，
 * 与 `beginRepair()` 写入 `seconds` 的倍率同源），不写死秒数、不读本机背包。
 * 绘制层只读 S 与表，不写回、不进帧、不进 hash。
 */
function drawRepairBars(g: Painter, s: GameState, sees: (x: number, y: number) => boolean): void {
  for (const p of s.players) {
    if (p.extracted) continue;
    const r = p.repair;
    if (r === null || r === undefined || isDown(p)) continue;
    if (!sees(p.x, p.y)) continue;
    const total = (REPAIR_SECONDS.get(r.amount) ?? 0) * repairTimeMul(p);
    const ratio = total > 0 ? Math.max(0, Math.min(1, 1 - r.seconds / total)) : 0;
    // 头顶血条 / 状态标记占 -30..-14，技能读条在 -34；修复条再往上让一行，
    // 同一个人也在施法时继续上移，免得压住技能读条的名字。
    const lift = (p.cast !== null && p.cast !== undefined) ? 70 : 50;
    const w = 76;
    const x = Math.round(p.x - w / 2);
    const y = Math.round(p.y - bodyHeight(KNIGHT) - lift);
    g.fillStyle = 'rgba(8,16,24,0.88)';
    g.fillRect(x - 2, y - 2, w + 4, 12);
    g.fillStyle = '#ffd166';
    g.fillRect(x, y, Math.round(w * ratio), 8);
    text(g, '修复中', p.x, y - 12, 11, '#ffd166', 'center', '700');
  }
}

/**
 * 一格状态图标：正方形底板 + 图标 + 顺时针时针阴影 + 层数角标。
 *
 * 阴影画在图标**上面**：「已经过去多久」要能一眼盖住字形，否则 3 秒的硬控和刚上身的
 * 硬控看起来一模一样。时针那条边单独描一条 1px 亮线，没有它扇形边缘会读成「糊了」。
 * `art` 非空 = 药效格：画与背包 / 掉落同一份体素药瓶，不落状态图集 / 汉字兜底。
 */
function drawStatusIcon(
  g: Painter,
  rect: StatusIconRect,
  inst: StatusCellView,
  color: string,
  hovered: boolean,
  art: string | null = null,
): void {
  const x = Math.round(rect.x);
  const y = Math.round(rect.y);
  const size = rect.size;
  const cx = x + size / 2;
  const cy = y + size / 2;
  // 底板要够亮，阴影才读得出来：深灰底 + 黑阴影 = 两团黑，等于没画。
  g.fillStyle = 'rgba(28,42,56,0.92)';
  g.fillRect(x, y, size, size);
  // 方块图标牌铺满整格，替代原来的单字汉字（晕 / 冻 / 麻 …）。
  // 图集未解码好时留白、下一帧 paint 自然补上；只有图集里没登记的 id 才落回字形兜底。
  // 时针阴影 / 边框 / 层数角标照旧画在图标上层，功能读法不变。
  if (art !== null) {
    // 红 / 蓝药效格：与 HUD 武器槽同一份 fitScale + modelBounds 居中算法，
    // 药瓶模型直接复用背包 / 掉落里的 `potion:hp` / `potion:mana`。
    const model = itemModel(art);
    const bounds = modelBounds(model);
    const scale = fitScale(model, size - 6, size - 6);
    drawVoxel(g, model,
      x + size / 2 + (bounds.ax - bounds.w / 2) * scale,
      y + size / 2 + (bounds.ay - bounds.h / 2) * scale,
      { scale });
  } else {
    const drawn = drawStatusIconBitmap(g, inst.id, x, y, size);
    if (!drawn && !hasStatusIcon(inst.id)) {
      text(g, statusGlyph(inst.id), cx, cy + 1, Math.round(size * 0.5), color, 'center', '800');
    }
  }

  // 已流逝的比例 → 从 12 点顺时针扫过的扇形。扫满 = 到点。
  // 阴影**常显**（用户 2026-12-11）：悬停出说明框时时钟也不许停 —— 玩家要读的是
  // 「还剩多久」，不能因为指针停在格子上就丢掉进度。时钟与说明两种读法共存，
  // 精确剩余时间仍由上面那块面板补上。
  // 常驻 / 无固定到期时间的派生格不画钟（叠潮层数、常驻铭刻提速等）：
  // 它们不会在某个点「扫满」，画一个不走的钟反而骗人。
  const frac = inst.permanent === true ? 0 : statusSweep(inst.left, inst.total);
  if (frac > 0.0001) {
    const a0 = -Math.PI / 2;
    const a1 = a0 + frac * Math.PI * 2;
    g.save();
    g.beginPath();
    g.rect(x, y, size, size);
    g.clip();
    g.beginPath();
    g.moveTo(cx, cy);
    // 半径取整个边长：扇形要盖到四角，否则正方形四角永远亮着
    g.arc(cx, cy, size, a0, a1);
    g.closePath();
    g.fillStyle = 'rgba(0,0,0,0.68)';
    g.fill();
    g.beginPath();
    g.moveTo(cx, cy);
    g.lineTo(cx + Math.cos(a1) * size, cy + Math.sin(a1) * size);
    g.strokeStyle = color;
    g.globalAlpha = 0.95;
    g.lineWidth = 1;
    g.stroke();
    g.restore();
  }

  // 边框：平时半透明，悬停实色 + 2px —— 指针在图标上必须一眼看出「我在说的是它」。
  g.globalAlpha = hovered ? 1 : 0.5;
  g.strokeStyle = color;
  g.lineWidth = hovered ? 2 : 1;
  g.strokeRect(x + 0.5, y + 0.5, size - 1, size - 1);
  g.globalAlpha = 1;

  if (inst.stacks > 1) {
    text(g, `×${inst.stacks}`, x + size - 4, y + size - 7, 9, color, 'right', '800');
  }
}

/** 悬停时的说明框：名字 + 剩余秒数 + 「分类 · 一句人话」。画在图标上方。 */
function drawStatusTooltip(
  g: Painter,
  rect: StatusIconRect,
  inst: StatusCellView,
  def: { name: string; category: string; hint: string; color: string },
): void {
  const title = inst.stacks > 1 ? `${def.name} ×${inst.stacks}` : def.name;
  const time = inst.permanent === true ? '常驻' : `剩 ${formatStatusSeconds(inst.left)} 秒`;
  const cat = STATUS_CATEGORY_LABEL[def.category] ?? '';
  const body = cat === '' ? def.hint : `${cat} · ${def.hint}`;
  g.font = `600 11px ${FONT}`;
  const bodyW = g.measureText(body).width;
  g.font = `800 13px ${FONT}`;
  const titleW = g.measureText(title).width;
  g.font = `700 11px ${FONT}`;
  const timeW = g.measureText(time).width;
  const w = Math.round(Math.max(184, bodyW + 24, titleW + timeW + 44));
  const h = 56;
  let tx = Math.round(rect.x + rect.size / 2 - w / 2);
  tx = Math.max(12, Math.min(VIEW_W - 12 - w, tx));
  const ty = Math.max(12, Math.round(rect.y - 8 - h));
  g.fillStyle = 'rgba(6,12,18,0.94)';
  g.fillRect(tx, ty, w, h);
  g.globalAlpha = 0.8;
  g.strokeStyle = def.color;
  g.lineWidth = 1;
  g.strokeRect(tx + 0.5, ty + 0.5, w - 1, h - 1);
  g.globalAlpha = 1;
  // 顶部 2px 类型色：和图标同一套配色，扫一眼就知道是哪一条
  g.fillStyle = def.color;
  g.fillRect(tx, ty, w, 2);
  text(g, title, tx + 10, ty + 18, 13, def.color, 'left', '800');
  text(g, time, tx + w - 10, ty + 18, 11, '#e8f4ff', 'right', '700');
  text(g, body, tx + 10, ty + 40, 11, '#a9c4d6', 'left', '600');
}

/** 中文说明按像素宽度折行（canvas 的 text() 不会自动换行）。 */
function wrapHint(g: Painter, body: string, maxW: number): string[] {
  const lines: string[] = [];
  let line = '';
  g.font = `600 11px ${FONT}`;
  for (const ch of body) {
    if (line !== '' && g.measureText(line + ch).width > maxW) {
      lines.push(line);
      line = ch;
    } else {
      line += ch;
    }
  }
  if (line !== '') lines.push(line);
  return lines;
}

type SkillDefView = NonNullable<ReturnType<typeof skillDef>>;
type SkillSlotView = GameState['skillBar'][number];

/**
 * 技能栏悬停说明框：名字 / 冷却（剩余 / 总） / 法力消耗 / 基础伤害 / 技能效果。
 * 画在 canvas 里、悬停格上方，与 drawStatusTooltip 同一套矩形 + 顶部色条语言；
 * 不引入 DOM 浮层，避免视图坐标与窗口像素在 2× 渲染下对不齐。
 */
function drawSkillTooltip(
  g: Painter,
  s: GameState,
  def: SkillDefView,
  slot: SkillSlotView,
  rect: { x: number; y: number; size: number },
): void {
  // 物理 / 法术一眼分色。
  const theme = def.school === 'spell' ? '#c084fc' : '#cfdcea';
  const cd = slot.cooldown > 0
    ? `冷却 ${slot.cooldown.toFixed(1)} / ${def.cooldown.toFixed(1)} 秒`
    : `冷却 ${def.cooldown.toFixed(1)} 秒 · 就绪`;
  // 口径 B：技能具体数值 + 三类属性加成，全部由判定层同一份公式给出。
  const b = skillBreakdown(s, def);
  // 口径：所有数值只保留整数位，不四舍五入。
  const fmt = (v: number): string => String(Math.trunc(v));
  const stats = `${def.cost} 点法力 · 基础值 ${fmt(b.base)}`;
  // 口径：技能不吃某一类加成（系数为 0）就不显示那一类公式，
  // 避免出现「法术强度 60 × 0.00 = +0」这种没有意义的乘法行。
  const rows = [
    ...(def.atkScale !== 0
      ? [{ text: `普通攻击伤害 ${fmt(b.attackPower)} × ${def.atkScale.toFixed(2)} = +${fmt(b.atkBonus)}`, color: '#ffd166' }]
      : []),
    ...(def.spellScale !== 0
      ? [{ text: `法术强度 ${fmt(b.spellPower)} × ${def.spellScale.toFixed(2)} = +${fmt(b.spellBonus)}`, color: '#c084fc' }]
      : []),
    ...(def.healScale !== 0
      ? [{ text: `治疗强度 ${fmt(b.healPower)} × ${def.healScale.toFixed(2)} = +${fmt(b.healBonus)}`, color: '#7ddc7d' }]
      : []),
    { text: `最终效果 ${fmt(b.total)}`, color: '#e8f4ff' },
  ];
  const lines = wrapHint(g, def.hint, 250);
  const w = 274;
  const h = 62 + rows.length * 15 + lines.length * 16;
  let tx = Math.round(rect.x + rect.size / 2 - w / 2);
  tx = Math.max(12, Math.min(VIEW_W - 12 - w, tx));
  const ty = Math.max(12, Math.round(rect.y - 8 - h));
  g.fillStyle = 'rgba(6,12,18,0.94)';
  g.fillRect(tx, ty, w, h);
  g.globalAlpha = 0.8;
  g.strokeStyle = theme;
  g.lineWidth = 1;
  g.strokeRect(tx + 0.5, ty + 0.5, w - 1, h - 1);
  g.globalAlpha = 1;
  g.fillStyle = theme;
  g.fillRect(tx, ty, w, 2);
  text(g, def.name, tx + 10, ty + 20, 13, theme, 'left', '800');
  text(g, cd, tx + w - 10, ty + 20, 11,
    slot.cooldown > 0 ? '#ffd166' : '#a9c4d6', 'right', '700');
  text(g, stats, tx + 10, ty + 40, 11, '#e8f4ff', 'left', '700');
  rows.forEach((row, i) => {
    text(g, row.text, tx + 10, ty + 60 + i * 15, 11, row.color, 'left', '600');
  });
  lines.forEach((line, i) => {
    text(g, line, tx + 10, ty + 60 + rows.length * 15 + i * 16, 11, '#a9c4d6', 'left', '600');
  });
}

/** 铭刻格有逐帧状态时才画冷却环：醉眼按目标冷却、润泽窗口。 */
function markCooldown(p: Player, row: PassiveRow): number {
  const st = p.passiveState;
  if (row.state === 'cooldown_table') {
    return st.firstStrikeCd.reduce((m, e) => Math.max(m, e.left), 0);
  }
  return row.state === 'window' ? st.window : 0;
}

function markCooldownMax(row: PassiveRow): number {
  return row.state === 'cooldown_table' ? 10 : row.state === 'window' ? 3 : 0;
}

/** 铭刻格说明框：名字 / 效果 / 自动生效，与技能说明框同一套矩形语言。 */
function drawPassiveTooltip(
  g: Painter, row: PassiveRow, rect: { x: number; y: number; size: number },
): void {
  const lines = wrapHint(g, row.hint, 250);
  const w = 274;
  const h = 58 + lines.length * 16;
  let tx = Math.round(rect.x + rect.size / 2 - w / 2);
  tx = Math.max(12, Math.min(VIEW_W - 12 - w, tx));
  const ty = Math.max(12, Math.round(rect.y - 8 - h));
  g.fillStyle = 'rgba(6,12,18,0.94)';
  g.fillRect(tx, ty, w, h);
  g.globalAlpha = 0.8;
  g.strokeStyle = '#d2a351';
  g.lineWidth = 1;
  g.strokeRect(tx + 0.5, ty + 0.5, w - 1, h - 1);
  g.globalAlpha = 1;
  g.fillStyle = '#d2a351';
  g.fillRect(tx, ty, w, 2);
  text(g, row.name, tx + 10, ty + 20, 13, '#d2a351', 'left', '800');
  text(g, '自动生效 · 无需按键', tx + w - 10, ty + 20, 11, '#a9c4d6', 'right', '700');
  lines.forEach((line, i) => {
    text(g, line, tx + 10, ty + 44 + i * 16, 11, '#e8f4ff', 'left', '600');
  });
}

/** 状态栏的一格：视图数据 + 提示文案 + 可选的体素物品图标（药效格）。 */
interface StatusCell {
  readonly inst: StatusCellView;
  readonly def: { name: string; category: string; hint: string; color: string };
  readonly art: string | null;
}

/** 红 / 蓝药效格的文案与配色，全部来自 `consumable.xlsx` 与 `voxel.ts::ACCENTS`。 */
const POTION_HP_STATUS = Object.freeze({
  name: '生命恢复',
  category: 'buff',
  color: ACCENTS.hp,
  hint: `${POTION_HP_SECONDS} 秒内缓慢回复 ${POTION_HP_HEAL} 点生命`,
});
const POTION_MP_STATUS = Object.freeze({
  name: '法力恢复',
  category: 'buff',
  color: ACCENTS.mana,
  hint: `${POTION_SECONDS} 秒内缓慢回复 ${POTION_MANA} 点法力`,
});

/**
 * 三格派生状态（用户 2026-12-12）：叠潮层数 / 移速加成 / 移速减少。
 * 图标走同一张状态图集（`status-icon-<id>_v1.png`），文案与配色只在这里定义。
 * 三格都**纯 V 层派生**：只读 S 里本来就进 hash 的字段，不写帧、不改 step。
 */
const TIDE_STACK_STATUS = Object.freeze({
  name: '叠潮',
  category: 'buff',
  color: '#60a5fa',
  hint: '连续命中叠层，同时提升物理与法术伤害；3 秒未命中后开始掉层',
});
const MOVE_UP_STATUS = Object.freeze({
  name: '移速加成',
  category: 'buff',
  color: '#4ade80',
  hint: '技能 / 铭刻 / 状态合成的提速',
});
const MOVE_DOWN_STATUS = Object.freeze({
  name: '移速减少',
  category: 'soft',
  color: '#fb923c',
  hint: '减速状态 / 维修引导合成的减速',
});

/** 把当前合成倍率写进说明：读到的「+20%」来自判定层同一份乘区，不是 V 层另算。 */
function moveStatusDef(id: string, mul: number): StatusCell['def'] {
  const pct = Math.round((mul - 1) * 100);
  const base = id === 'move_up' ? MOVE_UP_STATUS : MOVE_DOWN_STATUS;
  return { ...base, hint: `当前走速 ${pct > 0 ? '+' : ''}${pct}% · ${base.hint}` };
}

/**
 * 技能栏上方一行：当前身上的**全部**状态（增益 / 减益 / 元素附着 / 药效），正方形图标。
 *
 * 这一行的存在理由是 8.8 那条红线「看不见的 debuff 等于不存在」。此前只有怪物头顶
 * 有状态标记，玩家自己中了沉默 / 石化 / 缴械只能从「按技能没反应」倒推。
 *
 * 每格常显「时钟」：阴影从 12 点顺时针扫过来，扫满就该没了；**悬停也照扫**
 * （用户 2026-12-11），不因为出说明框就把进度藏掉。悬停时在图标**上方**额外读
 * 「说明」：名字 + 分类 + 一句人话 + 剩余秒数；文字不塞进格子，两者各占各的位置。
 *
 * 喝下红 / 蓝药后追加一格：图标就是背包 / 掉落里那瓶药（`potion:hp` / `potion:mana`），
 * 钟表按表配的 10s / 5s 扫满。
 *
 * 另外三格是 2026-12-12 的派生状态：叠潮层数、移速加成、移速减少。前两格与药效格
 * 一样是**纯 V 层派生**：只读 `hpSurge` / `manaSurge` / `passiveState` / 移速乘区
 * （本来就在 PLAYER_KEYS / hash 里），不写 S、不改 step，帧同步两端仍是同一份 F。
 * 有明确到期时间才走时针阴影；常驻 / 无固定时长的格不画钟，提示写「常驻」。
 */
function drawStatusBar(
  g: Painter,
  s: GameState,
  barX: number,
  skillTopY: number,
  barW: number,
  pointer: { x: number; y: number } | undefined,
): void {
  const me = s.player;
  const cells: StatusCell[] = me.statuses.map((inst) => ({
    inst, def: statusDef(inst.id), art: null,
  }));
  // 叠潮层数（铭刻 S 层状态，进 PLAYER_KEYS / hash）：只在真的叠了层时占一格。
  const tide = tideStackStatusView(me.passiveState.stacks);
  if (tide !== null) cells.push({ inst: tide, def: TIDE_STACK_STATUS, art: null });
  // 移速合成格：与 walk() / 局内属性面板同一份乘区（movement.ts::moveSpeedFactors），
  // >1 加成、<1 减少，两格互斥；禁锢 / 硬控时已有硬控格，不再补一个减速格。
  const goal = moveGoalOf(s, me);
  const factors = moveSpeedFactors(s, me, goal.dx, goal.dy, goal.dist);
  const move = factors.locked ? null : moveStatusView(factors.mul, factors.timing);
  if (move !== null) {
    cells.push({ inst: move, def: moveStatusDef(move.id, factors.mul), art: null });
  }
  const hp = potionStatusView('potion:hp', me.hpSurge, POTION_HP_SECONDS);
  if (hp !== null) cells.push({ inst: hp, def: POTION_HP_STATUS, art: itemArtOf(POTION_HP_ID) });
  const mp = potionStatusView('potion:mana', me.manaSurge, POTION_SECONDS);
  if (mp !== null) cells.push({ inst: mp, def: POTION_MP_STATUS, art: itemArtOf(POTION_MP_ID) });
  if (cells.length === 0) return;
  const layout = statusBarLayout(barX, skillTopY, cells.length, barW);
  const hovered = pointer === undefined
    ? null
    : statusBarHit(layout.icons, pointer.x, pointer.y);
  let tip: { rect: StatusIconRect; inst: StatusCellView; def: StatusCell['def'] } | null = null;
  for (const rect of layout.icons) {
    const cell = cells[rect.index];
    if (cell === undefined) continue;
    drawStatusIcon(g, rect, cell.inst, cell.def.color, hovered === rect.index, cell.art);
    if (hovered === rect.index) tip = { rect, inst: cell.inst, def: cell.def };
  }
  // 提示框最后画：它可能盖到相邻图标，先画就会被后面的格子压掉。
  if (tip !== null) drawStatusTooltip(g, tip.rect, tip.inst, tip.def);
}

function hud(g: Painter, s: GameState, pointer?: { x: number; y: number }): void {
  /**
   * 底部一条：**武器槽 ← 双液面球 → 技能栏**（用户 2026-11-15 指定的传奇式布局）。
   * 左上角的血条面板、左下角的冷却条、右下角的操作说明都已经删掉：
   * 血量 / 法力在球里，闪避冷却在技能栏第一格，操作说明不该长期盖住画面。
   */
  // 左下角：血条在上、法力条在下。
  drawVitalBars(g, s, 24, VIEW_H - HUD_BOTTOM - 72, 300);
  // 球已经拿掉，武器槽与技能栏作为一组在屏幕底部居中：武器槽在左、技能在右。
  const rowY = VIEW_H - HUD_BOTTOM - HUD_SLOT;
  const weaponW = 2 * HUD_SLOT + HUD_GAP;
  const skillW = (SKILL_SLOTS + 1) * HUD_SLOT + SKILL_SLOTS * HUD_GAP;
  const groupX = (VIEW_W - (weaponW + 28 + skillW)) / 2;
  drawWeaponSlots(g, s, groupX, rowY);
  const skillX = groupX + weaponW + 28;
  drawSkillBar(g, s, skillX, rowY, pointer);
  // 状态行贴在技能栏上沿、左端对齐技能栏左端：它是「我现在身上有什么」，
  // 和「我能按什么」是同一块信息，不该分到屏幕两头。
  drawStatusBar(g, s, skillX, rowY, skillW, pointer);

  // 本局剩余时间：局内不区分阶段，胶囊里只显示倒计时。
  const secs = Math.max(0, Math.ceil(s.runSeconds));
  const clock = `${String(Math.floor(secs / 60)).padStart(2, '0')}:${String(secs % 60).padStart(2, '0')}`;
  const clockW = 176;
  const clockX = VIEW_W / 2 - 92 - clockW - 8;
  g.fillStyle = 'rgba(8,16,24,0.78)';
  roundRect(g, clockX, 22, clockW, 30, 15);
  g.fill();
  g.strokeStyle = 'rgba(120,170,200,0.28)';
  g.lineWidth = 1;
  roundRect(g, clockX, 22, clockW, 30, 15);
  g.stroke();
  text(g, clock, clockX + clockW - 14, 37, 15, secs <= 60 ? '#ff9b9b' : '#e8f4ff', 'right', '800');

  /**
   * 区域名 + 「M 地图」提示（设计 11）：一局只走 1/3 张图，玩家必须随时知道自己在哪。
   * 位置紧贴计时胶囊右侧，两者同一条 y 带 —— 1280×600 下这一带不会撞到底部留白。
   */
  const zone = zoneAt(s.map, s.player.x, s.player.y);
  const zoneLabel = zone?.name ?? '未分区';
  const zoneW = Math.max(86, Array.from(zoneLabel).length * 13 + 44);
  // 顶部一带：胶囊(→548) | 区域名(740..)；小地图另在左上角(24..244)
  const zoneX = VIEW_W / 2 + 92 + 8;
  g.fillStyle = 'rgba(8,16,24,0.78)';
  roundRect(g, zoneX, 22, zoneW, 30, 15);
  g.fill();
  g.strokeStyle = 'rgba(167,139,250,0.45)';
  g.lineWidth = 1;
  roundRect(g, zoneX, 22, zoneW, 30, 15);
  g.stroke();
  text(g, zoneLabel, zoneX + 12, 37, 12, '#dbeafe', 'left', '700');
  text(g, 'M', zoneX + zoneW - 12, 37, 11, '#a9c4d6', 'right', '700');

  /**
   * 计时胶囊与区域名之间的中央一带：距下一档开门的倒计时（2026-12-12 外显）。
   * 只在正式图玩家局显示；夹具 / 剧情 / 验收固定 seed 开局全门可用，不显示。
   * 纯 V 层读 `runSeconds`，档位口径与 `extraction.ts::updatePortalSchedule()` 同源。
   */
  if (portalScheduleOn(s.map, s.runSeed)) {
    const next = nextPortalOpeningIn(s.runSeconds);
    const label = next === null
      ? '传送门已全部开启'
      : `下次传送门 ${Math.floor(next / 60)}分${String(next % 60).padStart(2, '0')}秒`;
    const portalW = 184;
    const portalX = VIEW_W / 2 - portalW / 2;
    g.fillStyle = 'rgba(8,16,24,0.78)';
    roundRect(g, portalX, 22, portalW, 30, 15);
    g.fill();
    g.strokeStyle = 'rgba(103,232,249,0.45)';
    g.lineWidth = 1;
    roundRect(g, portalX, 22, portalW, 30, 15);
    g.stroke();
    text(g, label, VIEW_W / 2, 37, 12, next === null ? '#a9c4d6' : '#67e8f9', 'center', '700');
  }

  // 传送门：站在圈里提示按 E；引导中显示三段进度（与门顶那条是同一份数据）。
  const reach = s.portals.find((p) => p.inRange) ?? null;
  const channelPortal = s.channel === null
    ? null
    : s.portals.find((p) => p.id === s.channel) ?? null;
  if (channelPortal !== null) {
    // 顶部中央：技能栏占了底部中央那条，引导进度改挂到计时胶囊下方。
    const w = 340;
    const x = VIEW_W / 2 - w / 2;
    const y = 62;
    g.fillStyle = 'rgba(8,16,24,0.9)';
    roundRect(g, x, y, w, 48, 10);
    g.fill();
    g.strokeStyle = 'rgba(103,232,249,0.55)';
    g.lineWidth = 2;
    roundRect(g, x, y, w, 48, 10);
    g.stroke();
    const stage = Math.min(
      PORTAL_STAGE_COUNT,
      Math.floor(channelPortal.progress * PORTAL_STAGE_COUNT) + 1,
    );
    text(g, `引导传送门 ${stage} / ${PORTAL_STAGE_COUNT} · 保持不动`, VIEW_W / 2, y + 19, 12, '#67e8f9', 'center', '700');
    const bw = w - 32;
    const seg = bw / PORTAL_STAGE_COUNT;
    const filled = channelPortal.progress * bw;
    for (let i = 0; i < PORTAL_STAGE_COUNT; i += 1) {
      const sw = Math.max(0, Math.min(seg - 3, filled - i * seg));
      g.fillStyle = 'rgba(255,255,255,0.10)';
      g.fillRect(Math.round(x + 16 + i * seg), y + 30, Math.round(seg - 3), 8);
      g.fillStyle = sw >= seg - 3 ? '#67e8f9' : '#2b6d80';
      g.fillRect(Math.round(x + 16 + i * seg), y + 30, Math.max(2, Math.round(sw)), 8);
    }
  } else if (reach !== null && !s.gameOver && !s.extracted && !s.timedOut) {
    // 主线才说完整规则；副本 / 搜打撤只留按键，不弹「去撤离」这类任务指引。
    const hint = s.runKind === 'story'
      ? `按 E 引导传送门 · ${PORTAL_GUIDE_SECONDS} 秒 · 受击或离开会清空进度`
      : '按 E 引导';
    // 球上方一行：不压球、不压技能格，也不与顶部引导面板打架。
    text(g, hint, VIEW_W / 2, VIEW_H - 196, 13, '#ffd166', 'center', '700');
  }

  // Centre toast.
  if (s.toast) {
    g.save();
    g.globalAlpha = Math.min(1, s.toast.life * 1.6);
    const width = Math.max(260, s.toast.text.length * 17 + 60);
    g.fillStyle = 'rgba(10,20,30,0.92)';
    roundRect(g, VIEW_W / 2 - width / 2, 124, width, 44, 12);
    g.fill();
    g.strokeStyle = 'rgba(255,209,102,0.5)';
    g.lineWidth = 2;
    roundRect(g, VIEW_W / 2 - width / 2, 124, width, 44, 12);
    g.stroke();
    text(g, s.toast.text, VIEW_W / 2, 146, 15, '#ffd166', 'center', '700');
    g.restore();
  }

  // 结束态的结算面板由壳层统一承载（成功「撤离成功」/ 失败「撤离失败」+
  // 返回大厅按钮与 10s 倒计时），画布不再另画一张红卡，避免两套叠着。
  // 主线清场（`cleared`）只是「目标达成」，玩家还要走向传送门回城，
  // 所以只留一条常驻提示。
  if (s.cleared && s.channel === null) {
    // 正在引导时不画 —— 顶部那一条引导进度面板已经在说同一件事。
    text(g, '目标达成 · 走向传送门撤离', VIEW_W / 2, 70, 12, '#ffd166', 'center', '700');
  }
}

/**
 * One complete frame: world-space scene first, screen-space HUD on top.
 *
 * `pointer` 是**视图坐标**（0..VIEW_W × 0..VIEW_H）下的自由光标位置，只有 HUD 用它
 * （状态图标的悬停提示）。它缺省时按「没指着任何东西」处理 —— 无头截图 / 单测不需要
 * 造一个假指针出来。
 */
export function paint(
  g: Painter,
  s: GameState,
  pointer?: { x: number; y: number },
  // 帧时长（秒）：只有迷雾的淡入淡出读它。缺省按 60fps —— 单测 / 截图不传也能动。
  dt = 1 / 60,
  /**
   * **纯本地视图状态**（`V` 层，各随本机座位）：不属于 `GameState` / `S`，
   * 不进帧、不进对账。大地图只是一层模态查看覆盖层，按 M 只影响本机画面。
   */
  view?: { readonly bigMap: boolean },
): void {
  /**
   * 本机实体在 V 层只读一次，显式传给需要「本机视野原点」的绘制子函数。
   * view-only: paint 是纯绘制层，相机 / 血条 / 悬停环各随本机座位；
   * 这里不写回 S、不进帧、不进 hash。把 `s.player` 收敛到一处也让
   * `check-local-context.mjs` 的迭代上下文预算只降不升。
   */
  const viewer: Player = s.player;
  prepareScene(g);
  loadAtlas();
  loadPassiveIcons();
  loadSkillIcons();
  loadStatusIcons();
  loadCollectibleAtlas();
  g.clearRect(0, 0, VIEW_W, VIEW_H);
  g.save();
  g.translate(-Math.round(s.camera.x), -Math.round(s.camera.y));
  drawGround(g, s);
  // 地图装饰不自发光：亮度只由视野 / 迷雾决定（2026-11-29 用户口径）。
  // 地面区域（火墙 / 毒池 / 冰面）压在地板上、所有实体之下。
  drawZones(g, s);
  // 霜序常驻层：旋转范围环 / 霜墙 / 减速域 / 冰锋走廊 / 石化霜壳，地面层、实体之下。
  drawDemeterLayers(g, s);
  // 神行常驻状态层：锚点 / 相位残边 / 易伤裂纹 / 提速刻度。
  drawAthenaLayers(g, s);
  // 读条期落点范围预警：地面层、实体之下。
  drawCastTelegraphs(g, s, viewer);
  drawMoveTarget(g, s);
  drawTargetLock(g, s);
  drawHoverMark(g, s);
  // Depth sort: everything standing on the ground shares one y order. Raised
  // wall blocks join the same list, so they cover the bodies behind them.
  const items: { y: number; draw: () => void }[] = [];
  const w = s.world;
  const cam = s.camera;
  const grid = w.grid;
  const c0 = Math.max(0, Math.floor(cam.x / grid));
  const c1 = Math.min(w.cols - 1, Math.floor((cam.x + VIEW_W) / grid));
  const r0 = Math.max(0, Math.floor(cam.y / grid));
  const r1 = Math.min(w.rows - 1, Math.floor((cam.y + VIEW_H) / grid));
  // 视野（2026-11-19 第三版）：**地形不再按视野剔除**。视野外只是压暗
  // （`drawFog` 的 0.34 + 网点 + 两级实色），地砖 / 墙体 / 装饰仍然要画出来 ——
  // 用户要的是"看不见东西，不是看不见地方"。墙块只按**视口**裁剪，不做距离粗筛。
  //
  // 但视口裁剪必须留余量：drawWallBlock 向上溢出 34px（屋脊 / 顶檐），只画
  // r0..r1 会在屏幕边缘把相邻行墙该补上的立面切掉，露出下面的地砖 ——
  // 2026-11-29 用户报的「墙接近屏幕边缘时中间缺一块」。多画 2 行 / 1 列，
  // 排序键仍用真实 y，多出来的行先画、自然被视口内的墙盖住，不改变正常观感。
  const wallR0 = Math.max(0, r0 - 2);
  const wallR1 = Math.min(w.rows - 1, r1 + 1);
  const wallC0 = Math.max(0, c0 - 1);
  const wallC1 = Math.min(w.cols - 1, c1 + 1);
  for (let r = wallR0; r <= wallR1; r += 1) {
    for (let c = wallC0; c <= wallC1; c += 1) {
      if ((w.tiles[r * w.cols + c] ?? 1) !== 1) continue;
      const x = c * grid;
      const y = r * grid;
      const art = zoneArtAt(s.map, c, r);
      items.push({
        y: y + grid + 0.5,
        draw: () => drawWallBlock(g, x, y, drawAtlasWallTop, art?.wall),
      });
    }
  }
  // 贴地物件和墙 / 角色共用一套深度排序，站在后面会被正确盖住。
  collectGroundProps(g, s, items);
  /**
   * 看得见才画：地形之外的东西（怪 / 掉落 / 门 / 可破坏物）不进迷雾。
   *
   * **剔除口径与迷雾同源（2026-12-12 宝箱闪烁修复）**：`paintWithInterp` 每渲染帧
   * 把 `s.player.x/y` 临时换成视觉追随器的连续坐标，直接喂 `inSight()` 会让
   * 17.6px 步进的 LOS 采样点逐帧漂移 —— 视野圆 / 墙角临界带上的箱子一帧画、
   * 一帧不画（真机报「整只箱子一直在闪烁」），而脚下的雾是格中心 + 格遍历
   * + 渐变，完全不动。这里把射线起点与半径判定一起量化到玩家所在格中心，
   * LOS 复用 `fog.ts::lineOfSight` 的格遍历：同一格内挪动结论逐位不变，
   * 跨格才更新一次，与 `FogField.advance()` 同拍。纯 V 层，不写 S / 不进 hash。
   */
  const sightR = myVision(s);
  const pcol = Math.max(0, Math.min(w.cols - 1, Math.floor(viewer.x / grid)));
  const prow = Math.max(0, Math.min(w.rows - 1, Math.floor(viewer.y / grid)));
  const ox = (pcol + 0.5) * grid;
  const oy = (prow + 0.5) * grid;
  const sees = (x: number, y: number): boolean => {
    const dx = x - ox;
    const dy = y - oy;
    if (dx * dx + dy * dy > sightR * sightR) return false;
    const tcol = Math.max(0, Math.min(w.cols - 1, Math.floor(x / grid)));
    const trow = Math.max(0, Math.min(w.rows - 1, Math.floor(y / grid)));
    return lineOfSight(w, pcol, prow, tcol, trow);
  };
  // 装饰层（院墙段 / 香炉 / 高台）是**地形的一部分**：不按视野剔，和墙一样常驻。
  for (const prop of s.map.props ?? []) {
    const footprint = propFootprint(prop.kind);
    const px = (prop.col + footprint.w / 2) * grid;
    const py = (prop.row + footprint.h) * grid;
    items.push({ y: py, draw: () => { drawAtlasProp(g, prop.kind, px, py); } });
  }
  for (const sk of s.skeletons) {
    if (!sees(sk.x, sk.y)) continue;        // 视野外的怪连模型都不建
    items.push({ y: sk.y, draw: () => drawSkeleton(g, s, sk) });
  }
  // 联机的远端玩家（P2 影子角色）：和怪、门、掉落共用同一套深度排序，
  // 所以「站在他身后」与「站在他身前」的遮挡关系和真人一样。
  for (const actor of s.remotes) {
    if (!sees(actor.x, actor.y)) continue;
    // 倒下的人是「贴地物」：同坐标时先画，让活人 / 掉落压在它上面（和 CORPSE 同理）。
    items.push({
      y: actor.y - (isDown(actor) ? 0.25 : 0),
      draw: () => drawRemoteActor(g, actor),
    });
  }
  // 传送门是「站在地上的建筑」：和角色共用一套深度排序，玩家走到门后会被门挡住。
  for (const portal of s.portals) {
    if (!sees(portal.x, portal.y)) continue;
    items.push({ y: portal.y, draw: () => drawPortal(g, portal) });
  }
  // 可破坏物也是「站在地上的东西」：和角色、门共用一个深度排序。
  for (const obj of s.destructibles) {
    if (!sees(obj.x, obj.y)) continue;
    items.push({ y: obj.y, draw: () => drawDestructible(g, s, obj) });
  }
  for (const drop of s.drops) {
    if (!sees(drop.x, drop.y)) continue;
    // A drop sits in FRONT of a corpse at the same spot, but behind a body
    // standing south of it -- the same rule as any other ground object.
    items.push({ y: drop.y + 0.5, draw: () => drawDrop(g, drop, s.hoverDrop === drop.uid) });
  }
  items.push({
    y: viewer.y - (isDownHp(s.hp) ? 0.25 : 0),
    draw: () => drawPlayer(g, s),
  });
  items.sort((a, b) => a.y - b.y);
  for (const item of items) item.draw();

  // Name plates last: a body can cover the tiny model, never the clickable name.
  drawDropLabels(g, s);
  drawParticles(g, s);
  // 弹道压在实体之上（飞在空中的东西要被看见），但在技能特效之下。
  drawProjectiles(g, s);
  // 双曜：探测轮廓 / 追猎标记画在实体之上，不能被深度排序的实体盖掉。
  drawApolloLayers(g, s);
  // 预警期陨石：实体之上、技能特效之下。
  drawCastMeteors(g, s, viewer);
  // 技能特效与冲刺残影：都在世界空间，画在粒子上方（技能表现要被看见）。
  drawSkillFx(g, s);
  paintZeus(g, s);
  drawDashTrail(g, s);
  // 读条提示盖在场景之上（它必须比头顶的粒子更显眼），但仍然属于世界空间。
  drawCastBar(g, s);
  // 维修中的头顶读条：与技能读条同一套硬边画法、暖黄区分，只画视野内的人。
  drawRepairBars(g, s, sees);
  // 伤害数字盖在所有世界层之上（含读条提示），但仍属于世界空间、跟着相机走。
  drawDamagePops(g, s, viewer.id);
  g.restore();
  // 战争迷雾：视野之外压暗（地形仍可见），实体已在上面的 `sees()` 里剔掉。
  // **大地图打开时不画** —— 看地图就是把"手上的图"摊开，那是唯一能看到全图
  // 地形的时候（设计 11）。
  if (!view?.bigMap) drawFog(g, s, dt);
  hud(g, s, pointer);
  drawMinimap(g, s);
  // 大地图**盖在最上层**（包括 HUD 与小地图）：它是模态查看层。
  if (view?.bigMap) drawBigMap(g, s);
}
