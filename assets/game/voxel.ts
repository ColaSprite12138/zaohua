/**
 * Voxel art: block models authored on an integer grid, then BAKED once into
 * pixel sprites.
 *
 * Grid convention (model space): x = right, y = up, z = toward the camera.
 * A block is one unit cube and is drawn as three hard-edged faces --
 *
 *     top face   (light)   raised by one unit, so a column of N blocks reads
 *     front face (mid)     as N+1 faces tall and each block keeps its own seam
 *     seam line  (dark)    1px, on the top edge of the front face
 *
 * Everything is integer-aligned, `imageSmoothingEnabled` is off, and the sprite
 * gets a 1px dark outline, so the result never anti-aliases: it stays voxel /
 * pixel art at 1280x720. Models are authored below; the rules for adding more
 * live in `docs/art-style.md`.
 *
 * Three families live here:
 *
 * 1. `BodyModel` — a character (knight / skeleton) baked once per FACING
 *    (front / back) and per WALK POSE, so the scene can turn and step without
 *    ever redrawing blocks. Limbs are separate models (`Limb`) so a held weapon
 *    can be swung around a real shoulder joint.
 * 2. `Limb` — an arm authored upward from its shoulder anchor. Rotating it
 *    around that anchor is how the sword is held and how a swing reads.
 * 3. Items — one model per (shape, accent) so the same blade art serves the
 *    hand, the ground drop, the HUD slot and the bag / stash / equipment grid
 *    of the meta UI (which reuses this very file, see `scripts/build-meta-ui`).
 */

export type Painter = CanvasRenderingContext2D;

export interface Voxel {
  x: number;
  y: number;
  z: number;
  /** Palette colour of this block (`#rrggbb`). */
  c: string;
  /** 可选分件标记：刚性武器用它挂到手上，游戏单独画装备剑时可整体隐藏。 */
  part?: string;
  /** 顶面豁免：bake 的表面检测不给该格画顶面亮条（主角头顶与两侧同色用）。 */
  flatTop?: boolean;
}

export interface VoxelModel {
  name: string;
  /** Screen pixels per block. Every model in one silhouette class shares it. */
  unit: number;
  voxels: Voxel[];
  /**
   * 固定地面锚点：多帧姿态共用同一个 maxY/minZ/maxZ 基准。
   * 否则 bake 的 ay 与透视偏移会随姿态里 z 跨度变化，前伸的脚被压到地面
   * 以下甚至画到精灵画布外，整只人还会上下漂。
   */
  anchor?: { maxY: number; minZ: number; maxZ: number };
  /**
   * 本姿态里持械手（handL）的代表体素，模型空间。主角骨架的每个 pose 都带，
   * 绘制层据此把剑柄投影到**这一帧真实的手**上；不写就会退回站姿握点，
   * 挥砍时剑柄仍按旧弧线飞到头顶（2026-11-28 用户实机报的「剑飞起来」）。
   */
  grip?: { x: number; y: number; z: number };
  /**
   * 手持武器「握把中心」距模型 y=0 的屏幕像素数。剑的握把就在底端（0），
   * 弓握在弓臂中段、法杖握在皮革段中部；绘制层把模型下移这么多，握把才
   * 正好落在当前帧的拳头上，而不是整根竖在手上方。
   */
  gripOffset?: number;
}

/** Which side of a body the camera sees. Only the two authored extremes exist
 * (`back` = facing away); every angle in between comes from rotating the
 * volume at bake time, not from another hand-drawn model. */
export type Facing = 'front' | 'back';

/**
 * 角色厚度（z 方向层数）。4 层 = 16px 深：正看 20px、侧看 16px，接近真人
 * 侧影的比例（约 8 成）。3 层时侧看只有 12px，读起来还是一根柱子。
 */
export const BODY_DEPTH = 4;

/**
 * 全屏最小方块 = 2px（2026-11-25 规格升级，方案 B）。
 *
 * 旧模型仍按 4px 格书写，由 `Builder.model()` 自动展开成 2×2 个 2px 格：
 * 屏幕尺寸不变、全屏统一到 2px 网格。`z` 是深度层不是屏幕轴，不展开。
 * 主角是唯一原生按 2px 书写的模型，所以只有它真正获得了加倍的造型细节。
 *
 * 为什么不是改一个全局常量：`unit` 是**每个模型自己的属性**，`bake()` /
 * `extentOf()` / `modelBounds()` 都读 `m.unit`，30 个工厂各自显式传 4。
 */
export const VOXEL_UNIT = 2;

/**
 * 烘焙朝向的量化步长：7.5° 一档。360 个角度不可能每个都留一张 sprite，
 * ±3.75° 的误差在这个体素尺度上读不出来；缓存只装真正遇到过的档位。
 */
const YAW_QUANT = Math.PI / 24;

/**
 * A character: three walk poses, each a **solid volume**（正面 / 中间 / 背面三层
 * 合成），任意朝向由 `bake(model, ..., yaw)` 在烘焙时真投影出来。
 *
 * 演进史（别退回去）：先是 front / back 两张平面图，身上只有四个状态；后来
 * 改成半圈烘焙 9 档平面图，能做 16 个朝向，但转身全靠"横向压扁"——用户看到
 * 的是「人都扁了」。现在每个 pose 是一块**真有厚度**的体积：转 45° 看到的是
 * 侧面，包络宽度反而接近正面，不再靠压扁假装转身。
 */
export interface BodyModel {
  readonly name: string;
  readonly unit: number;
  /** Height in blocks (sprite height = blocks * unit). */
  readonly blocks: number;
  /** 三个步态，每个都是有厚度的体积（z 从背面到正面）。 */
  readonly poses: readonly VoxelModel[];
  /** 可选的帧→pose 映射，用多于 3 帧的跑步循环覆盖默认 4 帧步态。 */
  readonly frameMap?: readonly number[];
  /** 可选的动作姿态池（挥剑等），由 drawBody 的 action 选择。 */
  readonly swingPoses?: readonly VoxelModel[];
}

/** 一个朝向下的「透视参数」，所有部件的横坐标都过它换算。 */
interface Turn {
  /** cos(yaw)：1 = 正对相机，0 = 完全侧身，-1 = 背对。 */
  readonly c: number;
  /** sin(yaw)：0 = 正 / 背，1 = 完全侧身；符号 = 转向屏幕的哪一侧。 */
  readonly s: number;
  /** 把正面的 x 换算到这个朝向下屏幕上的列（横向收窄 + 取整）。 */
  readonly x: (v: number) => number;
  /** 宽度收窄（至少 1 块，禁止出现 0 宽）。 */
  readonly w: (n: number) => number;
}

/**
 * 「离正面的角度」→ 横向收窄系数（1 = 正对相机，0.55 = 完全侧身）。
 *
 * 走**角度线性**的三角波，不是 `cos` —— `cos` 在 0° 附近太平，22.5° 时它还有
 * 0.92，取整后和正对相机一模一样，于是「每隔一档长得相同」，用户要的「各个
 * 角度」就打了折扣。
 *
 * 身体和**肩关节**必须共用它：身体的横坐标收窄了，肩宽却还是原来的 14px，
 * 侧身时手臂就会飘在身体外面。
 */
export function yawNarrow(face: number): number {
  const rel = Math.abs(
    Math.atan2(Math.sin(face - Math.PI / 2), Math.cos(face - Math.PI / 2)),
  );
  return narrowOf(rel);
}

/**
 * 持械肩关节的**屏幕横向偏移**（世界像素，右为正），随朝向连续变化。
 *
 * 肩在"角色的右手侧"，所以偏移 = SHOULDER_X · cos(yaw) · 收窄系数：
 * 正对镜头在右边（+14）、完全侧身落到中线（0）、背对换到左边（−14）。
 *
 * **这里必须是连续量。** 旧实现是 `flip ? -1 : 1` 的二值判断，转身经过正下方
 * 时 cos 变号，肩膀两帧之间从 +14 跳到 −14，武器看起来"瞬移"（用户 2026-11-17
 * 报的「武器转向不连贯」）。单测直接扫一圈检查最大跳变。
 */
export function shoulderOffset(face: number): number {
  // 肩在"角色右手侧"，而右手方向是**绕身体转圈**的：
  //   面朝上（背对）→ 右手在屏幕右；面朝右 → 右手在屏幕下方（近侧）；
  //   面朝下（正对）→ 右手在屏幕左；面朝左 → 右手在屏幕上方（远侧，被身体挡住）。
  // 所以横向分量是 -sin(face)、纵向分量是 +cos(face)（见 shoulderOffsetY）。
  // 之前只算了横向，手就永远贴在身体左右两侧，面朝左时该被挡的手跑到了前面。
  return -Math.sin(face) * SHOULDER_X;
}

/**
 * 肩位的**纵向**分量（屏幕像素，向下为正）。
 *
 * 和 `shoulderOffset` 组成一个半径恒定的圆：右手绕身体转一圈。**正值 = 屏幕
 * 下方 = 靠近镜头**（角色朝右时右手朝观察者），负值 = 屏幕上方 = 远离镜头
 * （角色朝左时右手在身体正后方，会被躯干挡住）。
 */
export function shoulderOffsetY(face: number): number {
  return Math.cos(face) * SHOULDER_X;
}

/**
 * 遮挡方位 φ：`weaponBehind()` 用「朝向 + φ」判断握点落在身体远侧还是近侧
 * （屏幕弧度，顺时针为正）。**它只管绘制层序，不管握点坐标** —— 握点由
 * `projectedGrip()` 取当前帧模型手的体素投影，与这里的 φ 是两套东西。
 *
 * 用户 2026-11-26 定案的「单手剑右手斜前 45°、弓/搭箭身体正前方 0°」说的是
 * **姿态**：姿态仍由 `KNIGHT_BY_WEAPON` 的骨骼与握把位置表达，不在这里。
 *
 * 2026-12-06 实机修正：弓 / 法杖的 φ 曾是 0°，朝左（face=180°）时
 * `sin(180°+0°)≈0` 正好落在切换点、被容差判成近侧 ⇒ 右手在身体远侧的弓 /
 * 法杖却画在身体前面（与剑早年的「剑穿过后背」同源）。三类武器统一按右手侧
 * +45° 判，切换点 135° / 315°，避开四个正交朝向；`hand` 仍是旧判据的等价特例。
 */
export const GRIP_PHI = Object.freeze({
  sword: Math.PI / 4,
  bow: Math.PI / 4,
  staff: Math.PI / 4,
  hand: Math.PI / 2,
});

/**
 * 武器是否被身体挡住：相机在屏幕下方，握点落在身体远侧半圈即被挡。
 * 遮挡是「持握方位 + 朝向」旋转一周的投影结果，不是「背对就盖住」的二值规则。
 */
export function weaponBehind(face: number, phi: number): boolean {
  // 容差避免 sin(π) 的浮点残值把「正好在切换点」判成被挡。
  return Math.sin(face + phi) < -1e-9;
}

/** 兼容旧调用：sin(face + π/2) = cos(face)，等价于 φ=+90°（右手正侧）特例。 */
export function shoulderBehind(face: number): boolean {
  return weaponBehind(face, GRIP_PHI.hand);
}

/**
 * 手落在躯干中段（会被身体完全盖住）的横向阈值，世界像素。
 *
 * 正侧身时手臂绕到身体的中线上，屏幕横坐标 ≈ 0 —— 这时它不管画在身体前还是
 * 后，观众都只能看到"身体挡住了手"。用它来决定**干脆不画**，就不会出现
 * "侧面长出两只手"（用户 2026-11-17 的截图）。
 */
export const HAND_HIDDEN_PX = 5;

/**
 * 这只手在屏幕上还看得见吗：横坐标离开身体中线足够远才画。
 *
 * 正对（在左外侧）、背对（在右外侧）都可见；正侧身时手在躯干正中，被挡住。
 */
export function handVisible(face: number): boolean {
  return Math.abs(shoulderOffset(face)) >= HAND_HIDDEN_PX;
}

/**
 * 「离正面的角度」（0..π）→ 收窄系数。
 *
 * **前 45° 不收窄**：斜着走（45°）在 2.5D 里是「四分之三视角」，看起来应该
 * 和正面差不多宽；只有真的侧过去（67.5°/90°）才收。第一版从 0° 就开始线性
 * 收窄，斜向移动的人物被压成一片 —— 用户直接反馈「人都扁了」。
 */
function narrowOf(mag: number): number {
  const half = Math.PI / 2;
  const t = mag <= half ? mag / half : (Math.PI - mag) / half;
  return 1 - 0.45 * Math.pow(t, 1.6);
}

/**
 * 朝向 → 透视参数。
 *
 * 只缩横轴、不缩高度，也不做真旋转 —— 模型是 1 块厚的纸片，真绕 y 轴转会
 * 在 90° 塌成一条线；这里的做法是「同一套 rig 按角度重排」，所以每一档都
 * 还是轴对齐的整数方块，硬边和像素颗粒一点没变。
 */
function turnOf(yaw: number): Turn {
  const c = Math.cos(yaw);
  const s = Math.sin(yaw);
  const k = narrowOf(yaw);
  const x = (v: number): number => (v < 0 ? -Math.round(-v * k) : Math.round(v * k));
  const w = (n: number): number => Math.max(1, Math.round(n * k));
  return { c, s, x, w };
}

/** A single limb authored UPWARD from its joint, drawn rotated around it. */
export interface Limb {
  readonly name: string;
  readonly unit: number;
  readonly model: VoxelModel;
}

/* ------------------------------------------------------------------ colour */

function channels(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/**
 * 输出 **#rrggbb**，不是 `rgb(...)`。
 *
 * `channels()` 只解析 `#rrggbb`，所以颜色一旦变成 `rgb()` 就再也不能参与
 * 下一次 `shade()` —— `parseInt('gb(23,...)', 16)` 得到 NaN，画出来是纯黑。
 * 体积合成正好是"调色后再调色"（背面压暗 → 烘焙时加噪/压暗边），踩了这个坑。
 */
function css(r: number, g: number, b: number): string {
  const clamp = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));
  const hex = (v: number): string => clamp(v).toString(16).padStart(2, '0');
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

/** Multiply a hex colour; >1 lightens toward white, <1 darkens. */
function shade(hex: string, f: number): string {
  const [r, g, b] = channels(hex);
  if (f >= 1) {
    const t = Math.min(1, f - 1) * 0.65;
    return css(r + (255 - r) * t, g + (255 - g) * t, b + (255 - b) * t);
  }
  return css(r * f, g * f, b * f);
}

/** Stable per-block grain so a wall of one colour still reads as blocks. */
function grain(x: number, y: number, z: number): number {
  let h = (x * 374761393 + y * 668265263 + z * 2147483647) | 0;
  h = (h ^ (h >>> 13)) * 1274126177;
  h = h ^ (h >>> 16);
  return ((h >>> 0) % 1000) / 1000;
}

/* ------------------------------------------------------------------ models */

class Builder {
  private readonly cells = new Map<string, Voxel>();
  private readonly unit: number;
  private readonly name: string;

  constructor(name: string, unit = 4) {
    this.name = name;
    this.unit = unit;
  }

  /** Fill a solid box: `w` blocks along x, `h` up, `d` toward the camera. */
  box(x: number, y: number, z: number, w: number, h: number, d: number, c: string): this {
    for (let i = 0; i < w; i += 1) {
      for (let j = 0; j < h; j += 1) {
        for (let k = 0; k < d; k += 1) {
          const vx = x + i;
          const vy = y + j;
          const vz = z + k;
          this.cells.set(`${vx},${vy},${vz}`, { x: vx, y: vy, z: vz, c });
        }
      }
    }
    return this;
  }

  /**
   * Mirror a box across the body's centre column (x = 0). Symmetric limbs are
   * authored once, which keeps every model readable and impossible to
   * accidentally lop-sided.
   */
  sym(x: number, y: number, z: number, w: number, h: number, d: number, c: string): this {
    this.box(x, y, z, w, h, d, c);
    return this.box(-(x + w - 1), y, z, w, h, d, c);
  }

  model(): VoxelModel {
    // unit <= VOXEL_UNIT are native grids (2px or the knight's 1px study);
    // only legacy 4px authoring needs expanding into 2x2 cells.
    if (this.unit <= VOXEL_UNIT) {
      return { name: this.name, unit: this.unit, voxels: [...this.cells.values()] };
    }
    // Legacy 4px authoring: expand every block into a 2x2 patch of 2px cells.
    // Screen size is unchanged (4 * 4px == 8 * 2px), but the whole scene now
    // shares one 2px grid. z stays as-is: it indexes depth layers for the
    // volume composer, expanding it would double the projected depth.
    const k = this.unit / VOXEL_UNIT;
    const cells = new Map<string, Voxel>();
    for (const v of this.cells.values()) {
      for (let dx = 0; dx < k; dx += 1) {
        for (let dy = 0; dy < k; dy += 1) {
          const x = v.x * k + dx;
          const y = v.y * k + dy;
          cells.set(`${x},${y},${v.z}`, { x, y, z: v.z, c: v.c });
        }
      }
    }
    return { name: this.name, unit: VOXEL_UNIT, voxels: [...cells.values()] };
  }
}

// Shared palette. The arena is a cold blue stone room, so armour reads in two
// blues (mid body / light helm), bone and steel stay neutral, and the only
// saturated accents are the cyan visor eyes and the red plume / sockets.
const C = {
  armor: '#3d7ec9',
  armorHi: '#7cb4ee',
  armorDark: '#22497a',
  plate: '#0e2540',
  boot: '#1b2c3a',
  skin: '#eec39a',
  glow: '#67e8f9',
  plume: '#e0453f',
  bone: '#e6e1cf',
  boneDark: '#9a9584',
  socket: '#ff5a5a',
  grip: '#6b3f0e',
  wood: '#8a5a2b',
  leather: '#7a4a26',
  iron: '#3a4a58',
  steel: '#cfdcea',
  steelHi: '#f4f9ff',
  gold: '#ffcf5c',
  goldHi: '#fff3c4',
  goldDark: '#a86f16',
  gem: '#67e8f9',
  /* 元素色（设计 8.5 的 6 种元素各有一档主色 + 一档高光，技能图标共用） */
  fire: '#fb923c',
  fireHi: '#ffd166',
  ember: '#c2410c',
  venom: '#4ade80',
  venomHi: '#bbf7d0',
  water: '#60a5fa',
  waterHi: '#bfdbfe',
  bolt: '#c084fc',
  boltHi: '#e9d5ff',
  /* 骷髅法师的法袍（2026-11-18）：暗紫三档，靠明度差读布料褶皱，不是渐变。 */
  robe: '#3f2a5c',
  robeHi: '#6b47a0',
  robeDark: '#241636',
  /* 2026-11-25 主角重设计：Dungeonborne 的布 / 头发 / 暗铁，不再是通体亮蓝甲 */
  cloth: '#33323e',
  clothHi: '#4c4b5c',
  clothDark: '#1e1e29',
  hair: '#2b211c',
  leatherDark: '#3f2c1c',
  /* 2026-11-25 GLB 落地版：紫红短发 + 皮肤明/暗两档 */
  hairWine: '#4a2a3c',
  skinShade: '#c89a72',
} as const;

/* ------------------------------------------------------- characters (rigs) */

/**
 * One leg column. `lift` = 1 shortens the leg by a block, i.e. the foot comes
 * off the ground -- that is the whole walk cycle at this scale, and it keeps
 * every block on the grid (no sub-pixel sliding, no half-block gaps).
 */
function leg(b: Builder, x: number, width: number, lift: number, upper: string, boot: string): void {
  b.box(x, lift, 0, width, 1, 1, boot);
  // 3 格腿身（总高 4 格）。以前只有 2 格，14 格高的人腿只占 21%，"腿短"很明显。
  b.box(x, lift + 1, 0, width, 3 - lift, 1, upper);
}

/**
 * 主角：原生体素分件（2026-11-28，用户选「路线 A」）
 *
 * 上一版是 GLB 转模出来的 56 格逐格彩色网格：几千个 1px 小格 + 24 色，
 * 关节切了 15 段（颈/腰/膝/肘/腕…），远看糊成一团，细节做了也读不出来。
 * 这一版丢掉转模数据，直接搭 10 个刚性大部件：
 *   头 / 躯干 / 胳膊×2 / 手×2 / 大腿×2 / 小腿×2。
 * 每件都是低分辨率实心盒 + 少量整片色带，12 色调色板，靠色块分件不靠贴图。
 * 肩 / 腕 / 髋 / 膝各留 1 体素缝，分件永远读得清。
 * 第二轮反馈后：头胸 10 层 / 四肢 8 层深（侧面不再纸片），胳膊与手合并成
 * 一个绕肩旋转的刚性组（不再两段相对旋转扭成蛇形）。
 *
 * 动画是装配期刚性变换：每一帧把 10 件按关键帧角度**整体旋转**（不做蒙皮
 * 拉伸、不逐格插值），旋转完合成一张体素网格，再交给原有 bake()/yaw 烘焙。
 * 所以绘制层、16 朝向、φ 遮挡、挥剑运动学一行都不用改。
 */

/** 1px 原生网格：名义身高仍是 56px（bodyHeight 由 blocks 决定）。 */
const RIG_UNIT = 1;

/**
 * 分件调色板：Kenney 方块小人（2026-11-28 重做）+ 古希腊游侠骑士配色
 * （2026-12-07 用户选定）：亚麻白短袍 / 皮革褐裤 / 青铜袖口与护肩 /
 * 赭红腰带 / 暖米肤色 / 深棕整块头发。每档色都铺 ≥2×2 格，45° 旋转
 * 采样不会掉成杂点。旧盔甲 / 皮革 / 金饰键保留（道具与旧模型仍引用）。
 * BLOCK.skin 锁定 #eec39a：KNIGHT_FIST 的单测直接断言这个色值。
 */
const BLOCK = {
  skin: '#eec39a',
  skinHi: '#ffddb6',
  skinDark: '#c08a63',
  hair: '#3a2b22',
  hairHi: '#634936',
  cloth: '#e8dcc0',
  clothHi: '#f5ecd6',
  clothDark: '#b8a888',
  trousers: '#6b4a2f',
  trousersHi: '#8a6242',
  trousersDark: '#3d2a1c',
  accent: '#b87333',        // 青铜：袖口 / 护肩
  blush: '#e6904a',         // 腮红仍用暖橙，不跟布料走
  ochre: '#a33b2a',         // 赭红：腰带
  armor: '#3a4a58',
  armorHi: '#6e8092',
  armorLight: '#93a6b6',
  armorDark: '#24323e',
  leather: '#7a4a26',
  leatherDark: '#604226',
  boot: '#1b2c3a',
  gold: '#e8b84b',
  steel: '#e2efff',
} as const;

/**
 * 脸部多档色阶（2026-12-07）：全部由 `BLOCK.skin` / `BLOCK.hair` 经 `shade()`
 * 派生，仍是 `#rrggbb` 纯色、能再入 bake() 的 shade()。相邻档明度差 ≤ 0.12，
 * 靠 4~5 档层层过渡代替「一下跳到完全不同的色调」，不引入渐变 / 抗锯齿。
 */
const FACE = {
  skinHi: shade(BLOCK.skin, 1.20),
  skinLit: shade(BLOCK.skin, 1.08),
  skin: BLOCK.skin,
  skinMid: shade(BLOCK.skin, 0.92),
  skinShade: shade(BLOCK.skin, 0.80),
  skinDark: BLOCK.skinDark,
  hairHi: shade(BLOCK.hair, 1.42),
  hair: BLOCK.hair,
  hairDark: shade(BLOCK.hair, 0.70),
  eye: shade(BLOCK.hair, 0.32),   // 近黑瞳：眼睛再深一档
} as const;

export type BlockPartId =
  | 'head' | 'torso'
  | 'armL' | 'armR' | 'handL' | 'handR'
  | 'thighL' | 'thighR' | 'shinL' | 'shinR';

export interface BlockPartSpec {
  readonly id: BlockPartId;
  /** 静止布局：左下后角 + 宽高深（都是整数格）。 */
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly w: number;
  readonly h: number;
  readonly d: number;
  /** 刚性旋转的枢轴（肩 / 肘 / 髋 / 膝）。 */
  readonly pivotX: number;
  readonly pivotY: number;
  /** 部件主色。 */
  readonly color: string;
}

/**
 * 10 件静止布局，Kenney 方块小人比例（2026-11-28 重做）。
 * x=0 是身体中线、y=0 是地面、z 是深度层（-5 最远、5 最前）。
 *
 * 关键变化是**大头短身**：头从 10×10×9 放大到 14×16×11（占 56 格的 29%，
 * 宽高比 0.875 接近立方体，比躯干宽 3 格），躯干 20 格 / 腿 19 格 / 头 16 格，
 * 四肢加粗成 5 格宽方柱。头底 y=40 直接坐在躯干顶 y=39 上，肩线整片
 * 露出来 —— 这正是 Kenney 官图「大立方体脑袋坐在方块身体上」的读法。
 * 侧影仍保持上厚下薄：头 11 层 / 躯干 10 层 / 胳膊 8 层 / 腿 7 层，
 * 转 90° 不会是等宽细柱。
 *
 * 坐标契约一律不动：handL 仍覆盖 KNIGHT_GRIP(-11,22)，肩枢轴 ±8/37，
 * 8 步态 / 3 挥击 / 装备叠层全部沿用；腿的枢轴角度恒为 0，缩短腿不
 * 影响摆腿（摆腿走 z 前后错开）。
 * y 上的 1 格空隙是关节缝：腕 24、膝 8、髋 19；肩缝在 x=±6。
 */
export const BLOCK_PART_SPECS: readonly BlockPartSpec[] = [
  // 头 9 层深（原 11 层）：侧面与躯干 10 层同档，不再是一整根比身子还厚的柱。
  { id: 'head', x: -7, y: 40, z: -4, w: 14, h: 16, d: 9, pivotX: 0, pivotY: 46, color: BLOCK.skin },
  { id: 'torso', x: -5, y: 20, z: -5, w: 11, h: 20, d: 10, pivotX: 0, pivotY: 20, color: BLOCK.cloth },
  // 两侧静态胳膊 / 手都在模型里，身体才完整（运行时 Limb 只在装备武器时画，
  // 空手帧会缺半边）。handL 覆盖 KNIGHT_GRIP(-11,22)，剑柄就插在这只手里。
  // 手与胳膊**同列对齐**（2026-11-28 用户实机反馈）：旧 handL 在 x=-14..-10、
  // 胳膊在 -11..-7，手向外悬 3 格，读成「胳膊侧面外挂一块」的扭捏姿态。
  { id: 'armL', x: -11, y: 25, z: -4, w: 5, h: 13, d: 8, pivotX: -8, pivotY: 37, color: BLOCK.clothHi },
  { id: 'armR', x: 7, y: 25, z: -4, w: 5, h: 13, d: 8, pivotX: 8, pivotY: 37, color: BLOCK.clothHi },
  { id: 'handL', x: -11, y: 20, z: -2, w: 5, h: 4, d: 6, pivotX: -8, pivotY: 37, color: BLOCK.skin },
  { id: 'handR', x: 7, y: 20, z: -2, w: 5, h: 4, d: 6, pivotX: 8, pivotY: 37, color: BLOCK.skin },
  { id: 'thighL', x: -5, y: 9, z: -3, w: 5, h: 10, d: 7, pivotX: -3, pivotY: 19, color: BLOCK.trousers },
  { id: 'thighR', x: 1, y: 9, z: -3, w: 5, h: 10, d: 7, pivotX: 3, pivotY: 19, color: BLOCK.trousers },
  { id: 'shinL', x: -5, y: 0, z: -3, w: 5, h: 8, d: 7, pivotX: -3, pivotY: 9, color: BLOCK.trousers },
  { id: 'shinR', x: 1, y: 0, z: -3, w: 5, h: 8, d: 7, pivotX: 3, pivotY: 9, color: BLOCK.trousers },
];

interface BlockPart {
  readonly id: BlockPartId;
  readonly cells: readonly Voxel[];
  readonly px: number;
  readonly py: number;
}

/**
 * 六面材质（2026-11-28 重做）。旧版只在**最前一层**刷色带，转 90° 时
 * X = v.z，前层塌成一根 1 列宽的色带；45° 时那些 1 格的眼/嘴/腰扣还会
 * 变成杂色点。现在每件都是一整块**实心体积**，front / back / left / right /
 * top / bottom 各刷一档色（每层 ≥2 格厚），画家算法按相机深度自己露出
 * 对应的面：0° 露 front、90° 露 left/right、180° 露 back、45° 两面同现。
 * 于是四视角是同一块体积被相机转出来，不是四张插画。
 */
interface BlockMaterial {
  readonly core: string;
  readonly front: string;
  readonly back: string;
  readonly left: string;
  readonly right: string;
  readonly top: string;
  readonly bottom: string;
}

function materialOf(id: BlockPartId): BlockMaterial {
  switch (id) {
    case 'head':
      // 正脸露皮肤，其余五面是头发但分三档明度 → 后脑独立体积，180° 看不到脸；
      // 侧脸由 makeBlockParts 在最外两列按 y 铺肤色阶梯，不再是一整根深色柱。
      return { core: FACE.hair, front: FACE.skin, back: FACE.hairDark,
        left: FACE.hair, right: FACE.hairDark, top: FACE.hair, bottom: FACE.hairDark };
    case 'torso':
      return { core: BLOCK.cloth, front: BLOCK.clothHi, back: BLOCK.clothDark,
        left: BLOCK.cloth, right: BLOCK.clothDark, top: BLOCK.clothHi, bottom: BLOCK.clothDark };
    case 'armL':
    case 'armR':
      // 布袖，不再有盔甲 / 裸胳膊的混搭。
      return { core: BLOCK.cloth, front: BLOCK.clothHi, back: BLOCK.clothDark,
        left: BLOCK.cloth, right: BLOCK.clothDark, top: BLOCK.clothHi, bottom: BLOCK.clothDark };
    case 'handL':
    case 'handR':
      // 手是皮肤；握点最外侧 x=-11 仍是皮肤（KNIGHT_GRIP 契约）。
      return { core: BLOCK.skin, front: BLOCK.skinHi, back: BLOCK.skinDark,
        left: BLOCK.skin, right: BLOCK.skinDark, top: BLOCK.skinHi, bottom: BLOCK.skinDark };
    case 'thighL':
    case 'thighR':
      return { core: BLOCK.trousers, front: BLOCK.trousersHi, back: BLOCK.trousersDark,
        left: BLOCK.trousers, right: BLOCK.trousersDark, top: BLOCK.trousersHi, bottom: BLOCK.trousersDark };
    case 'shinL':
    case 'shinR':
      return { core: BLOCK.trousers, front: BLOCK.trousersHi, back: BLOCK.trousersDark,
        left: BLOCK.trousers, right: BLOCK.trousersDark, top: BLOCK.trousersHi, bottom: BLOCK.skinDark };
  }
}

/**
 * Kenney 方块人（2026-11-28）：部件一律是**完整矩形块**，不再裁角做肩 /
 * 腰 / 下颌 / 踝的人体起伏。造型靠「大头 + 粗短方柱四肢 + 大色块」读出来，
 * 六面材质自己给出明暗；删掉裁角后 45° 旋转也不会在边角掉出阶梯缺口。
 */

function paintSixFaces(b: Builder, s: BlockPartSpec, m: BlockMaterial): void {
  // 每层厚度按部件尺寸取比例，最少 1 格：h=4 的手也留得出正面，
  // 不会因为「顶 2 行 + 底 2 行」把整件盖满。每档色块都 ≥2–3 格。
  const zt = Math.max(1, Math.round(s.d * 0.25));
  const yt = Math.max(1, Math.round(s.h * 0.18));
  // 头要把正面整片留给脸（画五官），左右各留 1 列侧面材质即可；
  // 其余部件按 1/4 宽取，保证 90° 侧身挑中的最前列仍是侧面材质。
  const xt = s.id === 'head' ? 1 : Math.max(1, Math.round(s.w * 0.25));
  for (let k = 0; k < s.d; k += 1) {
    const faceZ = k >= s.d - zt ? m.front : k < zt ? m.back : null;
    for (let j = 0; j < s.h; j += 1) {
      const faceY = j >= s.h - yt ? m.top : j < yt ? m.bottom : null;
      for (let i = 0; i < s.w; i += 1) {
        let c = m.core;
        // 头是例外：最前 zt 层整片留给脸（额头 / 下巴都是皮肤）。否则
        // faceY 的 top/bottom 会把脸压成中间一条窄缝 —— 正是「头发裹住
        // 整张脸」的成因。左右各留 1 列侧发，90° 侧身仍不会漏出正脸。
        if (s.id === 'head' && k >= s.d - zt) {
          c = (i < xt || i >= s.w - xt) ? m.left : m.front;
        } else if (faceY !== null) c = faceY;
        else if (i < xt) c = m.left;
        else if (i >= s.w - xt) c = m.right;
        else if (faceZ !== null) c = faceZ;
        b.box(s.x + i, s.y + j, s.z + k, 1, 1, 1, c);
      }
    }
  }
}

/**
 * 10 件各画一次：六面实心材质 + Kenney 风格的整块五官 / 服装撞色，
 * 绝无 1 格碎点。所有坐标都从 spec 推导，改尺寸不用再对手算数字。
 */
function makeBlockParts(): readonly BlockPart[] {
  return BLOCK_PART_SPECS.map((spec) => {
    const b = new Builder(`knight.block.${spec.id}`, RIG_UNIT);
    paintSixFaces(b, spec, materialOf(spec.id));
    switch (spec.id) {
      case 'head': {
        // 正面最前两层才是脸；头减到 9 层深后 faceZ=3 / frontZ=4。
        const faceZ = spec.z + spec.d - 2;
        const frontZ = spec.z + spec.d - 1;
        // 正面底：整片肤色 + 两侧一档暗阶 + 额头两档亮阶，相邻档差 ≤0.12。
        // 下颌不铺横向灰阴影（2026-12-07 用户：读成一撮胡子），只留干净下巴。
        b.box(spec.x, spec.y, frontZ, spec.w, spec.h, 1, FACE.skin);
        b.box(spec.x, spec.y, frontZ, 2, spec.h, 1, FACE.skinMid);
        b.box(spec.x + spec.w - 2, spec.y, frontZ, 2, spec.h, 1, FACE.skinShade);
        b.box(spec.x + 2, spec.y + 12, frontZ, spec.w - 4, 2, 1, FACE.skinLit);
        b.box(spec.x + 2, spec.y + 10, frontZ, spec.w - 4, 2, 1, FACE.skinHi);
        // 头发框：顶发 + 通长鬓角，两档发色分出侧影层次。
        b.box(spec.x, spec.y + 13, faceZ, spec.w, 3, 2, FACE.hair);
        // 顶发与两侧同色（2026-12-07 用户）：顶面轻微明度差由 bake 的
        // 统一表面检测给出，不再单独给头顶一档灰 / 棕亮色。
        b.box(spec.x, spec.y + 14, frontZ, spec.w, 2, 1, FACE.hair);
        b.box(spec.x, spec.y, faceZ, 1, spec.h, 2, FACE.hairDark);
        b.box(spec.x + spec.w - 1, spec.y, faceZ, 1, spec.h, 2, FACE.hair);
        // 刘海已删（2026-12-07 用户）：额前只留干净的额头亮阶。
        // 眉弓：暗阶 + 上缘亮阶，不再是一条纯色横杠。
        b.box(spec.x + 2, spec.y + 9, frontZ, 4, 1, 1, FACE.skinShade);
        b.box(spec.x + spec.w - 6, spec.y + 9, frontZ, 4, 1, 1, FACE.skinShade);
        b.box(spec.x + 3, spec.y + 10, frontZ, 3, 1, 1, FACE.skinHi);
        b.box(spec.x + spec.w - 6, spec.y + 10, frontZ, 3, 1, 1, FACE.skinLit);
        // 眼窝外圈压暗一档 → 3×3 近黑瞳 → 1px 高光（2026-12-07 用户：眼再深再大）。
        b.box(spec.x + 2, spec.y + 6, frontZ, 4, 3, 1, FACE.skinShade);
        b.box(spec.x + spec.w - 6, spec.y + 6, frontZ, 4, 3, 1, FACE.skinDark);
        b.box(spec.x + 3, spec.y + 6, frontZ, 3, 3, 1, FACE.eye);
        b.box(spec.x + spec.w - 6, spec.y + 6, frontZ, 3, 3, 1, FACE.eye);
        b.box(spec.x + 3, spec.y + 8, frontZ, 1, 1, 1, FACE.skinHi);
        b.box(spec.x + spec.w - 6, spec.y + 8, frontZ, 1, 1, 1, FACE.skinHi);
        // 鼻梁亮阶 + 鼻尖暗阶；腮红已删（2026-12-07 用户），不叠颧骨灰块。
        b.box(spec.x + 6, spec.y + 4, frontZ, 2, 3, 1, FACE.skinLit);
        b.box(spec.x + 6, spec.y + 3, frontZ, 2, 1, 1, FACE.skinShade);
        // 嘴只留一条 1px 深色细线，删掉下唇亮阶与下颌灰阴影。
        b.box(spec.x + 5, spec.y + 1, frontZ, 4, 1, 1, FACE.skinDark);
        // 侧面用头发包裹（2026-12-07 用户）：最外两列不再铺肤色阶，
        // 全部走三档发色，90° 侧身不漏脸；后 4 层本来就是发色材质。
        const sideTone = (j: number, k: number): string => {
          if (j >= 13) return FACE.hairHi;
          if (j >= 9) return FACE.hair;
          if (j >= 6) return FACE.hairDark;
          if (j >= 3) {
            return k <= spec.z + 5 ? FACE.hairDark
              : k <= spec.z + 7 ? FACE.hair : FACE.hairHi;
          }
          return FACE.hairDark;
        };
        for (let k = 4; k < spec.d; k += 1) {
          for (let j = 0; j < spec.h; j += 1) {
            const c = sideTone(j, spec.z + k);
            b.box(spec.x, spec.y + j, spec.z + k, 1, 1, 1, c);
            b.box(spec.x + spec.w - 1, spec.y + j, spec.z + k, 1, 1, 1, c);
          }
        }
        // 后颈领口：头与躯干之间的衣服色转折，不是装备。
        b.box(spec.x, spec.y, spec.z, spec.w, 2, 2, BLOCK.clothDark);
        break;
      }
      case 'torso': {
        const frontZ = spec.z + spec.d - 1;
        // 领口撞色横带已删（2026-12-07 用户：读成围巾 / 胡子），只留亚麻白袍的
        // 顶面亮边；赭红腰带放在低腰、离脸很远，不抢脸部。
        b.box(spec.x, spec.y + 2, frontZ, spec.w, 2, 1, BLOCK.ochre);
        b.box(spec.x, spec.y, frontZ, spec.w, 2, 1, BLOCK.clothDark);
        break;
      }
      case 'armL':
      case 'armR':
        // 青铜袖口 + 青铜护肩，仍是整块方袖，不切出小臂收细。
        b.box(spec.x, spec.y, spec.z + spec.d - 2, spec.w, 2, 2, BLOCK.accent);
        b.box(spec.x, spec.y + spec.h - 2, spec.z, spec.w, 2, spec.d, BLOCK.accent);
        break;
      case 'shinL':
      case 'shinR':
        // 裤脚压暗 + 方块脚背（皮肤），不预置靴子。
        b.box(spec.x, spec.y + 2, spec.z, spec.w, 2, spec.d, BLOCK.trousersDark);
        b.box(spec.x, spec.y, spec.z + 1, spec.w, 2, spec.d - 2, BLOCK.skinDark);
        break;
    }
    const cells = b.model().voxels;
    return {
      id: spec.id,
      cells: spec.id === 'head' ? cells.map((v) => ({ ...v, flatTop: true })) : cells,
      px: spec.pivotX,
      py: spec.pivotY,
    };
  });
}

/**
 * 一件整体刚性旋转（绕 z 轴，屏幕平面内），z 深度层原样保留。
 *
 * 用**逆向映射**：遍历旋转后的整数格，反算源格并取最近邻颜色。这样不会
 * 在方块之间留空洞，也不会出现半格 / 抗锯齿；角度再大剪影仍是硬边方块。
 * 没有蒙皮、没有逐格渐变位移 —— 整件一起转，正是用户要的分件刚性骨骼。
 */
function rotateRigid(cells: readonly Voxel[], px: number, py: number, deg: number): Voxel[] {
  if (deg === 0) return [...cells];
  const rad = (deg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const src = new Map<string, Voxel>();
  let minZ = Infinity;
  let maxZ = -Infinity;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const v of cells) {
    src.set(`${v.x},${v.y},${v.z}`, v);
    if (v.z < minZ) minZ = v.z;
    if (v.z > maxZ) maxZ = v.z;
    const dx = v.x - px;
    const dy = v.y - py;
    const rx = px + dx * cos - dy * sin;
    const ry = py + dx * sin + dy * cos;
    if (Math.floor(rx) - 1 < minX) minX = Math.floor(rx) - 1;
    if (Math.ceil(rx) + 1 > maxX) maxX = Math.ceil(rx) + 1;
    if (Math.floor(ry) - 1 < minY) minY = Math.floor(ry) - 1;
    if (Math.ceil(ry) + 1 > maxY) maxY = Math.ceil(ry) + 1;
  }
  const out: Voxel[] = [];
  for (let x = minX; x <= maxX; x += 1) {
    for (let y = minY; y <= maxY; y += 1) {
      const dx = x - px;
      const dy = y - py;
      const sx = Math.round(px + dx * cos + dy * sin);
      const sy = Math.round(py - dx * sin + dy * cos);
      for (let z = minZ; z <= maxZ; z += 1) {
        const v = src.get(`${sx},${sy},${z}`);
        if (v !== undefined) out.push({ ...v, x, y, z });
      }
    }
  }
  return out;
}

const BLOCK_PARTS: readonly BlockPart[] = makeBlockParts();

/**
 * 骷髅皮（2026-12-07）：**同一套主角建模方法**，只换材质与表面刻线。
 *
 * 复用 `BLOCK_PART_SPECS` 的 10 件刚性部件 / 枢轴 / 8 步态 / 3 挥击，
 * 每件的深度 `d` 减 2 格、`z` 前移 1 格保持居中 ⇒ 与主角同为 56 格 ×
 * `RIG_UNIT=1` = 56px，只是侧影薄一点。色号全部由既有 `C.bone` /
 * `C.boneDark` / `C.socket` 经 `shade()` 派生明度档，不引入新色相。
 *
 * 三只普通怪共用这一副骨壳，**只有表面装饰不同**（2026-12-07）：
 * 剑士 = 裸骨壳 + 红眼窝；法师 = 暗紫袍 + 兜帽 + 紫眼（沿用名录稿
 * `#3f2a5c` / `#c084fc`）；弓手 = 骨壳 + 木色箭袋 / 挎带（`#8a5a2b`）。
 */
const BONE = {
  skin: C.bone,                    // #e6e1cf
  hi: shade(C.bone, 1.20),
  lit: shade(C.bone, 1.09),
  mid: shade(C.bone, 0.90),
  shade: shade(C.bone, 0.78),
  dark: C.boneDark,                // #9a9584
  socketShade: shade(C.boneDark, 0.82),
  deep: shade(C.boneDark, 0.66),
  socket: C.socket,                // #ff5a5a
} as const;

export const BONE_PART_SPECS: readonly BlockPartSpec[] = BLOCK_PART_SPECS.map((s) => (
  // 头与减薄后的主角同档：主角 9 层、骨壳 8 层（仍薄一点）；其余部件薄 2 格。
  s.id === 'head' ? { ...s, z: -4, d: 8, color: BONE.skin }
    : { ...s, z: s.z + 1, d: s.d - 2, color: BONE.skin }
));

/**
 * 体型阶梯（2026-12-07 用户）：普通 56 格 / 精英 72 格 / Boss 88 格。
 * 只把 10 件部件的坐标与尺寸按比例取整放大，部件仍是整数格实心块，
 * 不走缩放插值、不改 unit、不改 8 步态与 bake 链路。
 */
function scaledBoneSpecs(scale: number, target: number): readonly BlockPartSpec[] {
  const specs = BONE_PART_SPECS.map((s) => ({
    ...s,
    x: Math.round(s.x * scale), y: Math.round(s.y * scale), z: Math.round(s.z * scale),
    w: Math.round(s.w * scale), h: Math.round(s.h * scale), d: Math.round(s.d * scale),
    pivotX: Math.round(s.pivotX * scale), pivotY: Math.round(s.pivotY * scale),
  }));
  // 取整叠加会让最高点多出 1 格：削顶部件高度，把 blocks 精确钉在 target。
  const maxY = Math.max(...specs.map((s) => s.y + s.h - 1));
  // 装饰偏移 q() 与 pose 取整会再叠出 1 格，一并削掉。
  const over = maxY - (target - 1) + 1;
  if (over !== 0) {
    const top = specs.find((s) => s.y + s.h - 1 === maxY)!;
    top.h -= over;
  }
  return specs;
}

const ELITE_PART_SPECS = scaledBoneSpecs(84 / 56, 84);
const BOSS_PART_SPECS = scaledBoneSpecs(112 / 56, 112);

type BoneThemeId =
  | 'bone' | 'mage' | 'archer' | 'drudge' | 'guard' | 'slinger' | 'piper'
  | 'centurion' | 'priest' | 'colossus' | 'keykeeper' | 'warden';

/** 装饰图案沿用既有三套，新怪只换色 / 覆盖范围。 */
type BonePattern = 'bone' | 'mage' | 'archer';

interface BoneTheme {
  /** 覆盖躯干 / 四肢的布料或甲片（wrap=none 时仍是骨白骨壳）。 */
  readonly cloth: string;
  readonly clothHi: string;
  readonly clothDark: string;
  /** 覆盖范围：全袍 / 上半身甲 / 不覆盖。 */
  readonly wrap: 'none' | 'all' | 'upper';
  /** 复用哪套装饰图案。 */
  readonly pattern: BonePattern;
  /** 瞳孔色。 */
  readonly eye: string;
  /** 装饰带 / 识别件色。 */
  readonly accent: string;
  /** 肋骨横条色。 */
  readonly rib: string;
  /** 是否画兜帽。 */
  readonly hood: boolean;
}

const BONE_THEMES: Record<BoneThemeId, BoneTheme> = {
  bone: { cloth: BONE.skin, clothHi: BONE.hi, clothDark: BONE.dark,
    wrap: 'none', pattern: 'bone', eye: BONE.socket, accent: BONE.mid,
    rib: BONE.dark, hood: false },
  mage: { cloth: C.robe, clothHi: C.robeHi, clothDark: C.robeDark,
    wrap: 'all', pattern: 'mage', eye: C.bolt, accent: C.gold,
    rib: C.robeDark, hood: true },
  archer: { cloth: BONE.skin, clothHi: BONE.hi, clothDark: BONE.dark,
    wrap: 'none', pattern: 'archer', eye: BONE.socket, accent: C.wood,
    rib: BONE.dark, hood: false },
  // 100003 骸骨苦役：骨暗为主、无金属件。
  drudge: { cloth: BONE.shade, clothHi: BONE.mid, clothDark: BONE.dark,
    wrap: 'all', pattern: 'bone', eye: BONE.socket, accent: BONE.dark,
    rib: BONE.dark, hood: false },
  // 100004 断矛卫兵：暗铁肩甲 / 胸甲 + 骨暗。
  guard: { cloth: C.iron, clothHi: shade(C.iron, 1.25), clothDark: shade(C.iron, 0.72),
    wrap: 'upper', pattern: 'archer', eye: BONE.socket, accent: BONE.dark,
    rib: C.iron, hood: false },
  // 200002 灰烬投石者：炉灰 / 火橙。
  slinger: { cloth: C.ember, clothHi: C.fire, clothDark: shade(C.ember, 0.7),
    wrap: 'all', pattern: 'bone', eye: C.fire, accent: C.fire,
    rib: shade(C.ember, 0.7), hood: false },
  // 200003 骨笛哨卫：骨白 + 青光。
  piper: { cloth: BONE.skin, clothHi: BONE.hi, clothDark: BONE.dark,
    wrap: 'none', pattern: 'archer', eye: C.glow, accent: C.glow,
    rib: BONE.dark, hood: false },
  // 精英 4 只（名录 §3）：大盾金肩 / 高冠长袍 / 炉心 / 长柄钥。
  centurion: { cloth: C.iron, clothHi: shade(C.iron, 1.3), clothDark: shade(C.iron, 0.7),
    wrap: 'upper', pattern: 'archer', eye: BONE.socket, accent: '#ffcf5c',
    rib: C.iron, hood: false },
  priest: { cloth: C.robe, clothHi: C.robeHi, clothDark: C.robeDark,
    wrap: 'all', pattern: 'mage', eye: C.bolt, accent: C.gold,
    rib: C.robeDark, hood: true },
  colossus: { cloth: shade(C.ember, 0.7), clothHi: C.ember, clothDark: shade(C.ember, 0.5),
    wrap: 'all', pattern: 'bone', eye: C.fire, accent: C.fire,
    rib: shade(C.ember, 0.5), hood: false },
  keykeeper: { cloth: BONE.skin, clothHi: BONE.hi, clothDark: BONE.dark,
    wrap: 'none', pattern: 'archer', eye: C.glow, accent: '#60a5fa',
    rib: BONE.dark, hood: false },
  // Boss：三层金冠 + 深蓝面甲 + 青光。
  warden: { cloth: '#0e2540', clothHi: C.gold, clothDark: shade('#0e2540', 0.7),
    wrap: 'upper', pattern: 'mage', eye: C.glow, accent: C.gold,
    rib: '#0e2540', hood: true },
};

/** 骨壳的六面材质：正面亮骨 / 侧面中庸 / 背面与底压暗，仍是纯色分面。 */
function boneMaterialOf(id: BlockPartId, theme: BoneThemeId): BlockMaterial {
  const t = BONE_THEMES[theme];
  // 头骨与两只手始终露骨，才读得出「骷髅」；其余按主题的覆盖范围换材质。
  const clothed = t.wrap === 'all' ? (id !== 'head' && id !== 'handL' && id !== 'handR')
    : t.wrap === 'upper' ? (id === 'torso' || id === 'armL' || id === 'armR') : false;
  const bareFace = id === 'head' || id === 'handL' || id === 'handR';
  const isHead = id === 'head';
  return {
    core: clothed ? t.cloth : BONE.skin,
    front: clothed ? t.cloth : (isHead ? BONE.lit : bareFace ? BONE.hi : BONE.skin),
    back: clothed ? t.clothDark : (isHead ? BONE.shade : BONE.mid),
    left: clothed ? t.cloth : BONE.mid,
    right: clothed ? t.clothDark : (isHead ? BONE.shade : BONE.dark),
    top: clothed ? t.clothHi : BONE.hi,
    bottom: clothed ? t.clothDark : BONE.dark,
  };
}

/**
 * 精英 / Boss 的精细脸（2026-12-07）：格数放大后像素预算足，五官不再受
 * 小尺寸限制。仍是 1px 整数格纯色、多档相邻明度，无渐变 / 圆角 / 抗锯齿。
 * 只给 scale>1 的大体型用，普通怪与主角沿用原骨壳脸。
 */
function drawFineFace(
  b: Builder, spec: BlockPartSpec, t: BoneTheme, q: (n: number) => number,
  frontZ: number, faceZ: number,
): void {
  // 颅面底：整片亮骨 + 两侧暗阶 + 额头 / 颧骨 / 下颌四档过渡。
  b.box(spec.x, spec.y, frontZ, spec.w, spec.h, 1, BONE.lit);
  b.box(spec.x, spec.y, frontZ, q(2), spec.h, 1, BONE.mid);
  b.box(spec.x + spec.w - q(2), spec.y, frontZ, q(2), spec.h, 1, BONE.shade);
  b.box(spec.x + q(2), spec.y + q(12), frontZ, spec.w - q(4), q(2), 1, BONE.hi);
  b.box(spec.x + q(2), spec.y + q(10), frontZ, spec.w - q(4), q(2), 1, BONE.lit);
  b.box(spec.x + q(2), spec.y + q(2), frontZ, spec.w - q(4), q(1), 1, BONE.mid);
  b.box(spec.x + q(2), spec.y, frontZ, spec.w - q(4), q(2), 1, BONE.shade);
  // 眉：内段深 / 外段浅两段式 + 上缘亮阶。
  b.box(spec.x + q(2), spec.y + q(10), frontZ, q(4), q(1), 1, BONE.shade);
  b.box(spec.x + spec.w - q(6), spec.y + q(10), frontZ, q(4), q(1), 1, BONE.shade);
  b.box(spec.x + q(2), spec.y + q(10), frontZ, q(2), q(1), 1, BONE.deep);
  b.box(spec.x + spec.w - q(4), spec.y + q(10), frontZ, q(2), q(1), 1, BONE.deep);
  b.box(spec.x + q(3), spec.y + q(11), frontZ, q(3), q(1), 1, BONE.hi);
  b.box(spec.x + spec.w - q(6), spec.y + q(11), frontZ, q(3), q(1), 1, BONE.hi);
  // 上眼睑 1px → 外圈 → 3×3 瞳 → 1px 高光。
  b.box(spec.x + q(2), spec.y + q(9), frontZ, q(4), q(1), 1, BONE.socketShade);
  b.box(spec.x + spec.w - q(6), spec.y + q(9), frontZ, q(4), q(1), 1, BONE.socketShade);
  b.box(spec.x + q(2), spec.y + q(7), frontZ, q(4), q(3), 1, BONE.shade);
  b.box(spec.x + spec.w - q(6), spec.y + q(7), frontZ, q(4), q(3), 1, BONE.dark);
  b.box(spec.x + q(3), spec.y + q(7), frontZ, q(3), q(3), 1, t.eye);
  b.box(spec.x + spec.w - q(6), spec.y + q(7), frontZ, q(3), q(3), 1, t.eye);
  b.box(spec.x + q(3), spec.y + q(9), frontZ, q(1), q(1), 1, BONE.hi);
  b.box(spec.x + spec.w - q(6), spec.y + q(9), frontZ, q(1), q(1), 1, BONE.hi);
  // 眼下 1px 暗部 + 卧蚕亮阶 + 眼尾 1px。
  b.box(spec.x + q(3), spec.y + q(6), frontZ, q(3), q(1), 1, BONE.socketShade);
  b.box(spec.x + spec.w - q(6), spec.y + q(6), frontZ, q(3), q(1), 1, BONE.socketShade);
  b.box(spec.x + q(3), spec.y + q(5), frontZ, q(3), q(1), 1, BONE.hi);
  b.box(spec.x + spec.w - q(6), spec.y + q(5), frontZ, q(3), q(1), 1, BONE.lit);
  b.box(spec.x + q(2), spec.y + q(7), frontZ, q(1), q(2), 1, BONE.socketShade);
  b.box(spec.x + spec.w - q(3), spec.y + q(7), frontZ, q(1), q(2), 1, BONE.socketShade);
  // 鼻梁亮阶 + 鼻尖暗阶 + 双侧鼻翼。
  b.box(spec.x + q(6), spec.y + q(5), frontZ, q(2), q(3), 1, BONE.hi);
  b.box(spec.x + q(6), spec.y + q(4), frontZ, q(2), q(1), 1, BONE.shade);
  b.box(spec.x + q(5), spec.y + q(4), frontZ, q(1), q(1), 1, BONE.socketShade);
  b.box(spec.x + q(8), spec.y + q(4), frontZ, q(1), q(1), 1, BONE.socketShade);
  // 嘴：两端深棕 + 中间近黑 + 一行较浅下唇影。
  b.box(spec.x + q(5), spec.y + q(3), frontZ, q(4), q(1), 1, BONE.socketShade);
  b.box(spec.x + q(6), spec.y + q(3), frontZ, q(2), q(1), 1, BONE.deep);
  b.box(spec.x + q(5), spec.y + q(2), frontZ, q(4), q(1), 1, BONE.dark);
  // 牙列亮骨 + 牙龈线 + 竖向暗缝。
  b.box(spec.x + q(2), spec.y + q(1), faceZ, spec.w - q(4), q(2), 2, BONE.hi);
  for (let i = 0; i < 4; i += 1) {
    b.box(spec.x + q(3) + i * q(2), spec.y + q(1), frontZ, q(1), q(1), 1, BONE.deep);
  }
  if (t.hood) {
    b.box(spec.x, spec.y + spec.h - q(3), spec.z, spec.w, q(3), spec.d, C.robeDark);
    b.box(spec.x, spec.y, faceZ, q(1), spec.h, q(2), C.robeDark);
    b.box(spec.x + spec.w - q(1), spec.y, faceZ, q(1), spec.h, q(2), C.robeDark);
  } else {
    b.box(spec.x + q(2), spec.y + q(12), faceZ, spec.w - q(4), q(1), 2, BONE.mid);
  }
  // 侧面颅骨色阶（与大头同高），90° 侧身仍有起伏。
  const sideTone = (j: number, k: number): string => {
    if (j >= q(13)) return BONE.hi;
    if (j >= q(9)) return BONE.lit;
    if (j >= q(6)) return BONE.shade;
    if (j >= q(3)) {
      return k <= spec.z + q(4) ? BONE.shade
        : k <= spec.z + q(6) ? BONE.mid : BONE.lit;
    }
    return j >= q(1) ? BONE.mid : BONE.shade;
  };
  for (let k = q(3); k < spec.d; k += 1) {
    for (let j = 0; j < spec.h; j += 1) {
      const c = sideTone(j, spec.z + k);
      b.box(spec.x, spec.y + j, spec.z + k, q(1), q(1), q(1), c);
      b.box(spec.x + spec.w - q(1), spec.y + j, spec.z + k, q(1), q(1), q(1), c);
    }
  }
}

/** 5 套精英 / Boss 专属纹样：冠层、金线、盾纹、炉心、库门纹，全整数格纯色。 */
function drawEmblems(
  b: Builder, spec: BlockPartSpec, theme: BoneThemeId, t: BoneTheme,
  q: (n: number) => number, frontZ: number,
): void {
  const gold = t.accent;
  const dark = t.clothDark;
  switch (theme) {
    case 'centurion':
      if (spec.id === 'head') {
        // 冠羽：顶上一条通长金脊 + 两侧立边。
        b.box(spec.x + Math.floor(spec.w / 2) - q(1), spec.y + spec.h - q(3),
          spec.z, q(2), q(3), spec.d, gold);
        b.box(spec.x + q(1), spec.y + spec.h - q(2), frontZ, spec.w - q(2), q(1), q(2), gold);
      } else if (spec.id === 'torso') {
        // 盾纹：胸前金十字 + 外框，铺 2 层深。
        b.box(spec.x + Math.floor(spec.w / 2) - q(1), spec.y + q(4), frontZ - q(1),
          q(2), spec.h - q(8), q(2), gold);
        b.box(spec.x + q(2), spec.y + q(10), frontZ - q(1), spec.w - q(4), q(2), q(2), gold);
        b.box(spec.x + q(1), spec.y + q(4), frontZ - q(1), q(1), spec.h - q(8), q(2), dark);
      } else if (spec.id === 'armL' || spec.id === 'armR') {
        b.box(spec.x, spec.y + spec.h - q(3), spec.z, spec.w, q(2), spec.d, gold);
      }
      break;
    case 'priest':
      if (spec.id === 'head') {
        // 三层金冠带。
        for (let i = 0; i < 3; i += 1) {
          b.box(spec.x, spec.y + spec.h - q(2) - i * q(2), spec.z, spec.w, q(1), spec.d, gold);
        }
      } else if (spec.id === 'torso') {
        for (let i = 0; i < 4; i += 1) {
          b.box(spec.x + q(1) + i * q(3), spec.y + q(4), frontZ - q(1), q(2), q(2), q(2), gold);
        }
      }
      break;
    case 'colossus':
      if (spec.id === 'head') {
        b.box(spec.x + Math.floor(spec.w / 2) - q(1), spec.y + q(12), frontZ,
          q(2), q(2), q(2), C.fire);
      } else if (spec.id === 'torso') {
        // 炉心：火橙方块簇 + 两圈炉灰环。
        b.box(spec.x + Math.floor(spec.w / 2) - q(2), spec.y + q(8), frontZ - q(1),
          q(4), q(5), q(2), C.fire);
        b.box(spec.x + Math.floor(spec.w / 2) - q(1), spec.y + q(9), frontZ,
          q(2), q(3), q(1), C.ember);
        b.box(spec.x + q(1), spec.y + q(7), frontZ - q(1), q(1), q(7), q(2), dark);
        b.box(spec.x + spec.w - q(2), spec.y + q(7), frontZ - q(1), q(1), q(7), q(2), dark);
      }
      break;
    case 'keykeeper':
      if (spec.id === 'head') {
        b.box(spec.x + q(2), spec.y + q(12), frontZ - q(1), spec.w - q(4), q(1), q(2), gold);
      } else if (spec.id === 'torso') {
        // 钥形：横柄 + 竖杆 + 齿。
        b.box(spec.x + q(3), spec.y + q(12), frontZ - q(1), q(6), q(2), q(2), gold);
        b.box(spec.x + Math.floor(spec.w / 2) - q(1), spec.y + q(4), frontZ - q(1),
          q(2), q(9), q(2), gold);
        b.box(spec.x + Math.floor(spec.w / 2) + q(1), spec.y + q(4), frontZ - q(1),
          q(2), q(1), q(2), gold);
      } else if (spec.id === 'shinL' || spec.id === 'shinR') {
        b.box(spec.x, spec.y + q(3), frontZ - q(1), spec.w, q(1), q(2), gold);
      }
      break;
    case 'warden':
      if (spec.id === 'head') {
        // 三层金冠：金 / 深蓝 / 金，冠顶再加青光脊。
        b.box(spec.x, spec.y + spec.h - q(2), spec.z, spec.w, q(2), spec.d, gold);
        b.box(spec.x, spec.y + spec.h - q(4), spec.z, spec.w, q(1), spec.d, '#0e2540');
        b.box(spec.x, spec.y + spec.h - q(6), spec.z, spec.w, q(1), spec.d, gold);
        b.box(spec.x + Math.floor(spec.w / 2) - q(1), spec.y + spec.h - q(1),
          spec.z, q(2), q(1), spec.d, C.glow);
      } else if (spec.id === 'torso') {
        // 双侧库门纹 + 中央金脊。
        b.box(spec.x + q(1), spec.y + q(3), frontZ - q(1), q(2), spec.h - q(6), q(2), '#0e2540');
        b.box(spec.x + spec.w - q(3), spec.y + q(3), frontZ - q(1), q(2), spec.h - q(6), q(2), '#0e2540');
        b.box(spec.x + q(1), spec.y + q(6), frontZ, q(2), q(1), q(2), gold);
        b.box(spec.x + spec.w - q(3), spec.y + q(6), frontZ, q(2), q(1), q(2), gold);
        b.box(spec.x + Math.floor(spec.w / 2) - q(1), spec.y + q(3), frontZ,
          q(2), spec.h - q(6), q(1), gold);
      }
      break;
  }
}

/**
 * 骷髅的「皮」：不是镂空骨架，而是主角那副大头短身方块人体块外覆骨壳，
 * 正面用整片色块刻出眼窝 / 瞳 / 牙列 / 肋骨 / 骨节。每档 ≥2 格，
 * 与主角同款 Kenney 读法，45° 采样不会掉成杂色点。
 */
function makeBoneParts(
  theme: BoneThemeId, specs: readonly BlockPartSpec[] = BONE_PART_SPECS, scale = 1,
): readonly BlockPart[] {
  const t = BONE_THEMES[theme];
  const pat = t.pattern;
  /** 装饰偏移等比：普通怪 scale=1 逐位不变，精英/Boss 随体型放大。 */
  const q = (n: number): number => Math.max(1, Math.round(n * scale));
  return specs.map((spec) => {
    const b = new Builder(`skeleton.${theme}.block.${spec.id}`, RIG_UNIT);
    paintSixFaces(b, spec, boneMaterialOf(spec.id, theme));
    // 层坐标由规格推导，不参与等比（装饰偏移才用 q）。
    const frontZ = spec.z + spec.d - 1;
    const faceZ = spec.z + spec.d - 2;
    switch (spec.id) {
      case 'head': {
        if (scale > 1) {
          drawFineFace(b, spec, t, q, frontZ, faceZ);
          break;
        }
        const socket = pat === 'mage' ? C.robeDark : BONE.deep;
        // 颅面底：整片亮骨 + 两侧暗阶 + 额头 / 颧骨 / 下颌四档相邻明度，
        // 骨壳不再是「白块 + 纯黑眼窝」两级跳。
        b.box(spec.x, spec.y, frontZ, spec.w, spec.h, q(1), BONE.lit);
        b.box(spec.x, spec.y, frontZ, q(2), spec.h, q(1), BONE.mid);
        b.box(spec.x + spec.w - q(2), spec.y, frontZ, 2, spec.h, 1, BONE.shade);
        b.box(spec.x + q(2), spec.y + q(11), frontZ, spec.w - 4, 3, 1, BONE.hi);
        b.box(spec.x + q(2), spec.y + q(9), frontZ, spec.w - 4, 1, 1, BONE.lit);
        b.box(spec.x + q(2), spec.y + q(3), frontZ, spec.w - 4, 1, 1, BONE.mid);
        b.box(spec.x + q(2), spec.y, frontZ, spec.w - 4, 2, 1, BONE.shade);
        // 眉弓：暗阶 + 上缘亮阶。
        b.box(spec.x + q(2), spec.y + q(9), frontZ, 4, 1, 1, BONE.shade);
        b.box(spec.x + spec.w - q(6), spec.y + q(9), frontZ, 4, 1, 1, BONE.shade);
        b.box(spec.x + q(2), spec.y + q(10), frontZ, 4, 1, 1, BONE.hi);
        b.box(spec.x + spec.w - q(6), spec.y + q(10), frontZ, 4, 1, 1, BONE.hi);
        // 眼窝三层阶梯：暗骨外圈 → 深窝 → 2×2 瞳 + 1px 骨高光。
        b.box(spec.x + q(2), spec.y + q(6), faceZ, 4, 3, 2, BONE.socketShade);
        b.box(spec.x + spec.w - q(6), spec.y + q(6), faceZ, 4, 3, 2, BONE.socketShade);
        b.box(spec.x + q(2), spec.y + q(7), frontZ, 4, 2, 1, socket);
        b.box(spec.x + spec.w - q(6), spec.y + q(7), frontZ, 4, 2, 1, socket);
        b.box(spec.x + q(3), spec.y + q(7), frontZ, 2, 2, 1, t.eye);
        b.box(spec.x + spec.w - q(5), spec.y + q(7), frontZ, 2, 2, 1, t.eye);
        b.box(spec.x + q(3), spec.y + q(8), frontZ, 1, 1, 1, BONE.hi);
        b.box(spec.x + spec.w - q(5), spec.y + q(8), frontZ, 1, 1, 1, BONE.hi);
        // 鼻孔 + 周围一档过渡；牙列亮骨 + 牙龈线 + 竖向暗缝。
        b.box(spec.x + q(5), spec.y + q(3), frontZ, 4, 2, 1, BONE.shade);
        b.box(spec.x + q(6), spec.y + q(3), frontZ, 2, 2, 1, socket);
        b.box(spec.x + q(2), spec.y + q(1), faceZ, spec.w - 4, 2, 2, BONE.hi);
        b.box(spec.x + q(2), spec.y + q(2), frontZ, spec.w - 4, 1, 1, BONE.mid);
        for (let i = 0; i < 4; i += 1) {
          b.box(spec.x + q(3) + i * q(2), spec.y + q(1), frontZ, 1, 1, 1, BONE.deep);
        }
        if (t.hood) {
          // 兜帽：头顶整片 + 两侧通长立边，把骨白脸框在中间。
          b.box(spec.x, spec.y + spec.h - q(3), spec.z, spec.w, 3, spec.d, C.robeDark);
          b.box(spec.x, spec.y, faceZ, q(1), spec.h, q(2), C.robeDark);
          b.box(spec.x + spec.w - q(1), spec.y, faceZ, 1, spec.h, 2, C.robeDark);
        } else {
          // 颅顶一道骨缝（弓手换成木色束带），把额头与眼窝分开。
          b.box(spec.x + q(2), spec.y + q(12), faceZ, spec.w - 4, 1, 2,
            pat === 'archer' ? t.accent : BONE.mid);
        }
        // 侧面颅骨：最外两列在前 5 层 z 上按 y 铺骨色阶，后层仍压暗 ⇒
        // 90° 侧身读得出额 / 眼窝 / 颧骨 / 下颌的起伏，不是一根白柱。
        const sideTone = (j: number, k: number): string => {
          if (j >= q(13)) return BONE.hi;
          if (j >= q(9)) return BONE.lit;
          if (j >= q(6)) return BONE.shade;
          if (j >= q(3)) {
            return k <= spec.z + q(4) ? BONE.shade
              : k <= spec.z + q(6) ? BONE.mid : BONE.lit;
          }
          return j >= q(1) ? BONE.mid : BONE.shade;
        };
        for (let k = q(3); k < spec.d; k += 1) {
          for (let j = 0; j < spec.h; j += 1) {
            const c = sideTone(j, spec.z + k);
            b.box(spec.x, spec.y + j, spec.z + k, q(1), q(1), q(1), c);
            b.box(spec.x + spec.w - q(1), spec.y + j, spec.z + k, 1, 1, 1, c);
          }
        }
        break;
      }
      case 'torso': {
        // 四道肋骨横条 + 中间脊柱竖条 + 骨盆带，三套共用骨壳底子。
        for (const j of [q(4), q(8), q(12), q(16)]) {
          b.box(spec.x + q(1), spec.y + j, frontZ, spec.w - 2, 1, 1, t.rib);
        }
        b.box(spec.x + Math.floor(spec.w / 2) - 1, spec.y + q(2), frontZ, 2, spec.h - 4, 1,
          pat === 'mage' ? t.clothHi : BONE.mid);
        b.box(spec.x, spec.y, frontZ, spec.w, q(2), q(1), t.rib);
        if (pat === 'mage') {
          // 金饰领口 + 两道袍褶竖条：读成「袍子」而不是裸骨。
          b.box(spec.x + q(1), spec.y + spec.h - q(3), frontZ - q(1), spec.w - 2, 2, 2, t.accent);
          b.box(spec.x + q(1), spec.y + q(2), frontZ, 2, spec.h - 6, 1, t.clothDark);
          b.box(spec.x + spec.w - q(3), spec.y + q(2), frontZ, 2, spec.h - 6, 1, t.clothDark);
        } else if (pat === 'archer') {
          // 斜挎木带（阶梯方块）+ 腰侧箭袋，都是整片色块。
          // 装饰带铺 2~3 层深，90° 侧身时才不会塌成一根 1 格色带。
          for (let i = 0; i < 4; i += 1) {
            b.box(spec.x + q(1) + i * q(2), spec.y + q(6) + i * q(3), frontZ - q(1), 2, 3, 2, t.accent);
          }
          b.box(spec.x + spec.w - q(3), spec.y + q(5), frontZ - q(2), 3, 8, 3, t.accent);
          b.box(spec.x + spec.w - q(3), spec.y + q(13), frontZ - q(1), 3, 2, 2, BONE.dark);
        }
        break;
      }
      case 'armL':
      case 'armR':
        // 肘部一整圈骨节；法师 / 弓手另有袖口识别色。
        b.box(spec.x, spec.y + Math.floor(spec.h / 2), spec.z, spec.w, 2, spec.d,
          pat === 'mage' ? t.clothDark : BONE.mid);
        if (pat !== 'bone') {
          b.box(spec.x, spec.y, spec.z + spec.d - q(2), spec.w, 2, 2, t.accent);
        }
        break;
      case 'handL':
      case 'handR':
        for (let i = 1; i < spec.w; i += 2) {
          b.box(spec.x + i, spec.y, frontZ, q(1), spec.h, q(1), BONE.dark);
        }
        break;
      case 'thighL':
      case 'thighR':
      case 'shinL':
      case 'shinR':
        // 长骨正面高光 + 关节端压暗；法师袍摆、弓手绑带各一档。
        b.box(spec.x + q(1), spec.y + q(2), frontZ, 2, spec.h - 4, 1,
          pat === 'mage' ? t.clothHi : BONE.hi);
        b.box(spec.x, spec.y + spec.h - q(2), spec.z, spec.w, 2, spec.d,
          pat === 'mage' ? t.clothDark : pat === 'archer' ? t.accent : BONE.mid);
        break;
    }
    if (scale > 1) drawEmblems(b, spec, theme, t, q, frontZ);
    return { id: spec.id, cells: b.model().voxels, px: spec.pivotX, py: spec.pivotY };
  });
}

const BONE_PARTS: readonly BlockPart[] = makeBoneParts('bone');
const MAGE_PARTS: readonly BlockPart[] = makeBoneParts('mage');
const ARCHER_PARTS: readonly BlockPart[] = makeBoneParts('archer');
const DRUDGE_PARTS: readonly BlockPart[] = makeBoneParts('drudge');
const GUARD_PARTS: readonly BlockPart[] = makeBoneParts('guard');
const SLINGER_PARTS: readonly BlockPart[] = makeBoneParts('slinger');
const PIPER_PARTS: readonly BlockPart[] = makeBoneParts('piper');
const CENTURION_PARTS: readonly BlockPart[] = makeBoneParts('centurion', ELITE_PART_SPECS, 84 / 56);
const PRIEST_PARTS: readonly BlockPart[] = makeBoneParts('priest', ELITE_PART_SPECS, 84 / 56);
const COLOSSUS_PARTS: readonly BlockPart[] = makeBoneParts('colossus', ELITE_PART_SPECS, 84 / 56);
const KEYKEEPER_PARTS: readonly BlockPart[] = makeBoneParts('keykeeper', ELITE_PART_SPECS, 84 / 56);
const WARDEN_PARTS: readonly BlockPart[] = makeBoneParts('warden', BOSS_PART_SPECS, 112 / 56);

/**
 * 模型坐标下的持械拳心；数值与 SHOULDER_X / SHOULDER_Y - ARM_REACH 由单测钉死。
 * 分件网格里手是挂在胳膊末端的独立方块（覆盖 x=-11），下面这枚 KNIGHT_FIST
 * 压在剑柄上作为同一只手的指节，不是另算一套肩位的第二只手。
 */
export const KNIGHT_GRIP = Object.freeze({ x: -11, y: 22 });

/**
 * 烘入模型的刚性剑已删除（2026-11-28 第六轮）。它和模型里的持械手方块、
 * paint.ts 用 handPose 画的装备剑 / 握拳是**两套坐标**，所以实机里出现
 * 「两个拳头垂在胳膊下面、剑柄上还浮着第三只手」。现在武器统一由
 * `paint.ts::drawWeaponArm` 画：整条持械臂(Limb) + 握拳 + 六档品质装备剑，
 * 三者共用 handPose 一套坐标，模型只负责躯干 / 头 / 副手臂 / 双腿。
 */

/** 压在剑柄上的握拳。画在 handPose 的握点而不是另算肩位。 */
function knightFist(): VoxelModel {
  const b = new Builder('knight.fist', RIG_UNIT);
  // 与模型里的方块手同色：袖口一截布 + 整块皮肤，不再套旧皮革护手。
  b.box(-2, 0, -1, 5, 2, 3, BLOCK.clothDark);
  b.box(-2, 2, -1, 5, 4, 3, BLOCK.skin);
  b.box(-2, 5, -1, 5, 1, 3, BLOCK.skinHi);
  b.box(-2, 2, 2, 5, 2, 1, BLOCK.skinDark);
  return b.model();
}

export const KNIGHT_FIST = knightFist();

/**
 * 持械手臂 Limb：从肩关节**向上**竖起，共 14 格（y=0..13）。
 * drawLimb 以 (肩, angle+π/2) 绕肩旋转，静止 angle=π/2 时整条翻转朝下，
 * 末端正好落在 ARM_REACH=14 的握点；拳头与装备剑都画在那一点，三者连成
 * 一条手臂。配色与分件同源，不再引用已删除的 15 段关节骨架。
 */
function knightArmLimb(): VoxelModel {
  const b = new Builder('knight-arm', RIG_UNIT);
  b.box(-2, 0, -1, 4, 5, 3, BLOCK.leather);   // 前臂
  b.box(-2, 5, -1, 4, 2, 3, BLOCK.armorHi);   // 护腕
  b.box(-2, 7, -1, 4, 5, 3, BLOCK.skin);      // 上臂
  b.box(-2, 12, -1, 4, 2, 3, BLOCK.armorHi);  // 肩甲
  return b.model();
}

/** 骷髅，12 格高（48px）。腿同样加到 4 格（旧 3 格），整体上移一格。 */
/**
 * 普通怪的 **48 格真 3D 分层网格**（2026-12-06，等距通道专用）。
 *
 * 与旧的 front/back 平面契约不同：这里用 `Builder.box` 直接写 x/y/z 六层深度，
 * 每层形状都不一样（脚 / 骨盆 / 核心柱 / 五条肋骨 / 护翼 / 头骨 / 冠），
 * 由 `bakeIsometric()` 按 (2,1) 阶梯投影成「一层层堆叠起来」的等距体素。
 * 仍是大块纯色 + 1px 外轮廓，肋骨是整片色阶横条而非写实内部描边。
 *
 * 48 格 × `RIG_UNIT=1` = 48px，与普通怪原有屏幕尺寸、主角尺度一致；格数不变、
 * 单元从 2px 降到 1px 换来加倍的细节密度（等价于「先做精细再等比例缩小」）。
 * 抬腿一格 / 副手反摆 / front-back 面部切换沿用旧契约。
 */
function stackedPose(
  kind: 'bone' | 'mage',
  back: boolean,
  leftLift: number,
  rightLift: number,
  offLift: number,
  name: string,
): VoxelModel {
  const b = new Builder(name, VOXEL_UNIT);
  const bone = kind === 'bone';
  // 一比一复刻三视图：骨白主色 + 骨暗灰阶斑块 + 红眼窝，法师只把躯干与兜帽换紫袍。
  const torso = bone ? C.bone : C.robe;
  const torsoDark = bone ? C.boneDark : C.robeDark;
  const eye = bone ? C.socket : C.bolt;
  const B = C.bone;

  // 脚 y=0..2：阶梯方脚 + 踝块（三视图里脚是明显的方块底座）。
  b.box(-4, 0, -1, 3, 1, 3, B);
  b.box(2, 0, -1, 3, 1, 3, B);
  b.box(-3, 1, 0, 2, 1, 2, B);
  b.box(2, 1, 0, 2, 1, 2, B);
  // 腿 y=3..17：细长骨柱 + 凸出的膝方块；抬腿一格沿用旧契约。
  const legCol = (x: number, lift: number): void => {
    b.box(x, 3 + lift, -1, 2, 12 - lift, 2, B);
    b.box(x, 8 + lift, -1, 2, 2, 2, B);
    b.box(x, 8 + lift, 1, 2, 2, 1, C.boneDark);
  };
  legCol(-3, leftLift);
  legCol(2, rightLift);
  // 骨盆 y=18..22：左右髋骨方块 + 中间骶骨，留缝读得出骨盆。
  b.box(-4, 18, -1, 3, 5, 3, torso);
  b.box(2, 18, -1, 3, 5, 3, torso);
  b.box(-1, 20, -1, 2, 3, 2, torsoDark);
  b.box(-4, 18, 2, 3, 2, 1, torsoDark);
  b.box(2, 18, 2, 3, 2, 1, torsoDark);
  // 胸廓 y=23..36：左右竖骨柱 + 四条前后横肋，中间镂空；脊柱在后层。
  b.box(-4, 23, -1, 2, 14, 3, torso);
  b.box(3, 23, -1, 2, 14, 3, torso);
  for (const y of [25, 28, 31, 34]) {
    b.box(-2, y, 1, 5, 2, 1, torso);
    b.box(-2, y, -2, 5, 2, 1, torsoDark);
  }
  b.box(-1, 23, -2, 2, 14, 1, torso);
  b.box(-3, 35, 0, 7, 2, 2, torso);
  // 肩关节方块（左右各一），手臂挂在它下面。
  b.box(-6, 34, -1, 2, 2, 3, B);
  b.box(5, 34, -1, 2, 2, 3, B);
  const armCol = (x: number, lift: number): void => {
    b.box(x, 25 + lift, -1, 2, 8, 2, B);
    b.box(x, 25 + lift, -1, 2, 2, 2, C.boneDark);
    b.box(x, 22 + lift, -1, 2, 3, 2, B);
    b.box(x, 20 + lift, -1, 2, 2, 2, B);
    b.box(x + 1, 19 + lift, 0, 2, 1, 1, B); // 指骨
  };
  armCol(-7, 0);
  armCol(6, offLift);
  // 颈 y=37。
  b.box(-1, 37, -1, 2, 2, 2, B);
  // 方头 y=38..47：6 宽 × 10 高 × 6 深，少量灰阶斑块、红眼窝、下颌牙齿。
  b.box(-3, 38, -3, 6, 10, 6, B);
  b.box(-2, 46, -2, 2, 1, 2, C.boneDark);
  b.box(1, 44, 1, 1, 1, 1, C.boneDark);
  b.box(-3, 40, 1, 1, 1, 1, C.boneDark);
  if (!bone) b.box(-3, 46, -3, 6, 2, 6, C.robe); // 法师兜帽
  if (back) {
    b.box(-2, 39, -4, 4, 7, 1, torsoDark);
  } else {
    b.box(-2, 43, 3, 1, 2, 1, eye);
    b.box(1, 43, 3, 1, 2, 1, eye);
    b.box(-2, 39, 3, 4, 1, 1, torsoDark);
    for (const x of [-2, 0, 2]) b.box(x, 39, 3, 1, 1, 1, B);
    b.box(0, 41, 3, 1, 1, 1, C.boneDark);
  }
  return b.model();
}

function skeletonPose(
  back: boolean, leftLift: number, rightLift: number, offLift: number, name: string,
): VoxelModel {
  return stackedPose('bone', back, leftLift, rightLift, offLift, name);
}

function skeletonMagePose(
  back: boolean, leftLift: number, rightLift: number, offLift: number, name: string,
): VoxelModel {
  return stackedPose('mage', back, leftLift, rightLift, offLift, name);
}

function corpse(): VoxelModel {
  const b = new Builder('corpse', 4);
  b.box(-3, 0, 0, 4, 1, 1, C.bone);
  b.box(1, 0, 0, 3, 1, 1, C.boneDark);
  b.box(-1, 1, 0, 2, 1, 1, C.bone);
  b.box(2, 1, 0, 1, 1, 1, C.socket);
  return b.model();
}

/**
 * 阵亡的骑士：**横躺的甲胄**，不是 `CORPSE` 那堆骷髅骨头（那是给怪用的）。
 *
 * 站立 KNIGHT 是 7×14 格，这里换成 15×4 格：头在左、脚在右，只有 16px 高，
 * 贴着地面画，和站立的人一眼分得开。护目镜从发光的 `C.glow` 换成 `C.plate`
 * 的暗板 —— 眼睛灭了也是「这个人已经不在局里」的一部分。
 *
 * 2026-11-25：联机 PVP 阵亡不置 `s.gameOver`（其他人还要继续抢装备），所以
 * 死者会一直留在场上。以前绘制层只画站立 KNIGHT，于是「血条 0 但人还站着」。
 * 这个模型是纯 V 层资产，不进帧、不进 hash。
 */
function knightDown(): VoxelModel {
  const b = new Builder('knight-down', 4);
  // 两条腿错开一格高度（中间留缝），读作侧躺而不是一块板子。
  b.box(3, 0, 0, 5, 1, 1, C.armorDark);
  b.box(6, 0, 0, 2, 1, 1, C.boot);
  b.box(3, 2, 0, 5, 1, 1, C.armorDark);
  b.box(6, 2, 0, 2, 1, 1, C.boot);
  // 腰 / 躯干 / 胸甲高光。
  b.box(1, 0, 0, 2, 3, 1, C.plate);
  b.box(-2, 0, 0, 3, 3, 1, C.armor);
  b.box(-1, 2, 0, 2, 1, 1, C.armorHi);
  // 摊开的手臂与垂下的手。
  b.box(-2, 3, 0, 5, 1, 1, C.armorDark);
  b.box(-3, 3, 0, 1, 1, 1, C.skin);
  // 头盔（左端）：面甲熄灭，盔缨垂在最外侧。
  b.box(-6, 0, 0, 4, 3, 1, C.armorHi);
  b.box(-6, 1, 0, 3, 1, 1, C.plate);
  b.box(-7, 0, 0, 1, 2, 1, C.plume);
  return b.model();
}

/**
 * 传送门：**只有石框**（基座 + 两根柱子 + 顶拱，18×15 块 = 72×60px），
 * 门洞里不封体素 —— 光幕由绘制层用像素抖动光填。
 *
 * 为什么不在模型里封一块门洞：一整片体素每格都自带「顶面亮条 + 右下暗边」，
 * 14×11 拼起来会变成一条条横纹，远看像百叶窗而不是门。
 */
function portalFrame(): VoxelModel {
  const b = new Builder('portal-frame', 4);
  b.box(-9, 0, 0, 18, 1, 1, C.plate);
  b.box(-9, 1, 0, 2, 12, 1, C.iron);
  b.box(7, 1, 0, 2, 12, 1, C.iron);
  b.box(-9, 12, 0, 2, 1, 1, C.steel);
  b.box(7, 12, 0, 2, 1, 1, C.steel);
  b.box(-9, 13, 0, 18, 2, 1, C.steel);
  return b.model();
}

export const PORTAL_FRAME = portalFrame();

/**
 * A weapon arm: authored UPWARD from the shoulder joint, so `drawVoxel`'s
 * rotation spins it around a real shoulder. Two blocks wide = a gauntleted arm
 * that a fist can wrap the grip with; the last block IS the fist.
 */
function armModel(name: string, sleeve: string, fist: string): VoxelModel {
  const b = new Builder(name, 4);
  b.box(-1, 0, 0, 2, 3, 1, sleeve);
  b.box(-1, 3, 0, 2, 1, 1, fist);
  return b.model();
}

const POSE_COUNT = 3;
/** frame % 4 -> baked pose. Classic 4-frame cycle: step, pass, step, pass. */
const POSE_OF_FRAME = [0, 1, 0, 2] as const;

/**
 * 把正面 / 背面两张平面模型合成一块**有厚度的体积**。
 *
 * 层序（z 从远到近）：`back`（最远，压暗）→ 中间层（跟随正面轮廓，越深越暗）
 * → `front`（最前，原色）。
 *
 * 中间层跟正面轮廓：体素人物的侧面没有独立细节，用正面轮廓拉出纵深就够了 ——
 * 侧看是一条有明暗层次的柱体，比一张纸强得多。
 *
 * 背面必须用 `back` 模型而不是"正面涂暗"：脸和背是两种画法（护目镜 vs 后颈、
 * 眼窝 vs 整块头骨）。真转过去要看到后脑，不能看到一张暗掉的正面。
 */
function volumeOf(front: VoxelModel, back: VoxelModel, name: string): VoxelModel {
  // 等距通道的 pose 自己写了多层 z：直接合并、尊重每层形状，不再复制同轮廓。
  // 旧的单层 front/back 平面契约仍走下面的兼容分支，主角走 bodyOfParts 不经这里。
  const layers = new Set([...front.voxels, ...back.voxels].map((v) => v.z));
  if (layers.size > 1) {
    const cells = new Map<string, Voxel>();
    for (const v of front.voxels) cells.set(`${v.x},${v.y},${v.z}`, v);
    for (const v of back.voxels) {
      cells.set(`${v.x},${v.y},${v.z}`, { ...v, c: shade(v.c, 0.86) });
    }
    return { name, unit: front.unit, voxels: [...cells.values()] };
  }
  const cells = new Map<string, Voxel>();
  const put = (x: number, y: number, z: number, c: string): void => {
    cells.set(`${x},${y},${z}`, { x, y, z, c });
  };
  // 按高度给一个深度基准：头略前、腿略后。侧看时这条弧线就是"站姿轮廓"，
  // 没有它，身体在正侧身时会缩成一根等宽的柱子。
  // **整体垂直，不做按高度的深度错位。** 试过"头 +1 / 腿 -1"：腿后移会变成
  // "撅屁股"，头前移在斜看时变成横向偏移（X = x·cos + z·sin），45°–67° 像歪脖子。
  // 两个都是用户看出来的，所以站姿就是一根笔直的柱子，立体感交给厚度。
  const leanZ = (_y: number): number => 0;
  for (const v of front.voxels) put(v.x, v.y, leanZ(v.y) + 1, v.c);
  const backZ = 1 - (BODY_DEPTH - 1);
  for (const v of back.voxels) put(v.x, v.y, leanZ(v.y) + backZ, shade(v.c, 0.86));
  for (let k = 1; k < BODY_DEPTH - 1; k += 1) {
    // 中间层略暗：转身时侧面的块要读成"体侧"，不能和正面同一块颜色。
    for (const v of front.voxels) put(v.x, v.y, leanZ(v.y) + 1 - k, shade(v.c, 1 - k * 0.07));
  }
  return { name, unit: front.unit, voxels: [...cells.values()] };
}

function bodyOf(
  name: string,
  blocks: number,
  pose: (
    back: boolean, leftLift: number, rightLift: number, offLift: number, name: string,
  ) => VoxelModel,
): BodyModel {
  const poses: VoxelModel[] = [];
  for (let i = 0; i < POSE_COUNT; i += 1) {
    const leftLift = i === 1 ? 1 : 0;
    const rightLift = i === 2 ? 1 : 0;
    // Arms counter-swing against the leading leg.
    const offLift = i === 1 ? 0 : i === 2 ? 1 : 0;
    // yaw = 0 是正对相机的那一套，yaw = π 是背对的那一套（pose 函数本来就在
    // 处理这两个极端），中间角度交给几何。
    const front = pose(false, leftLift, rightLift, offLift, `${name}.${i}.front`);
    const back = pose(true, leftLift, rightLift, offLift, `${name}.${i}.back`);
    poses.push(volumeOf(front, back, `${name}.${i}`));
  }
  // `blocks` is always the count in VOXEL_UNIT cells, so bodyHeight() keeps
  // returning the same screen height (28 * 2 == 14 * 4 == 56px).
  return { name, unit: poses[0]?.unit ?? VOXEL_UNIT, blocks, poses };
}

/**
 * 装配期刚性动画（2026-11-28 重做）：**上下半身一起演**。旧版只有腿动，
 * 双臂所有步态帧 + 三帧挥剑永远一个姿势、躯干不起伏不扭转、头永远水平，
 * 抬腿时靴子还跟大腿整段斜过去像折断。现在：走路摆臂 / 摆腿都改绕肩髋的
 * z 前后错开（左右反相），上半身起伏 + 扭转、头微转；膝与踝切开；
 * 只有挥剑三帧才用绕 z 轴抡臂，与走路彻底分开，剑同步跟手的 z 位移走。
 */
/**
 * 装备武器决定**手臂与手的骨骼姿态**，不是换一张贴图。每种武器生成一套
 * 独立的 8 步态 + 3 挥击 pose 池（见 KNIGHT_BY_WEAPON）。
 */
export type WeaponKind = 'sword' | 'bow' | 'staff' | 'bare';

interface WeaponRig {
  /** 持械臂 / 副手臂相对自然下垂的基础旋转角（度），arm 与 hand 共用同一枢轴。 */
  readonly armL: number;
  readonly armR: number;
  /** 两只手额外的抬升（格，≤3）：拉弦手到胸前、握杆手抬高，仍连在臂末端。 */
  readonly handLiftL: number;
  readonly handLiftR: number;
  /** 三帧主动作的持械臂角度（度），每种武器一套。 */
  readonly swings: readonly [number, number, number];
}

const WEAPON_RIGS: Record<WeaponKind, WeaponRig> = {
  // 剑：双臂自然垂，起手外举 → 中段劈下 → 收势回落。
  sword: { armL: 0, armR: 0, handLiftL: 0, handLiftR: 0, swings: [-24, 8, 20] },
  // 弓：持弓臂斜举前伸、拉弦臂内收，拉弦手抬到胸前；三帧是拉弦不是抡砍。
  bow: { armL: -22, armR: 12, handLiftL: 1, handLiftR: 3, swings: [-6, 2, -4] },
  // 法杖：单臂上举握杆，副手垂在体侧；三帧是举杖砸落。
  staff: { armL: -38, armR: 0, handLiftL: 2, handLiftR: 0, swings: [-38, -10, -20] },
  // 空手：双臂略外张（±8°，幅度很小，不是「张翅膀」），挥拳幅度比持剑小。
  bare: { armL: -8, armR: 8, handLiftL: 0, handLiftR: 0, swings: [-16, 12, 18] },
};

interface BlockPoseParams {
  readonly name: string;
  /** pose 名前缀：spriteCache 按 VoxelModel.name 缓存，主角与骷髅不能撞名。 */
  readonly prefix?: string;
  /** 本套姿态对应的武器骨骼。 */
  readonly kind: WeaponKind;
  /** 摆腿幅度（格，左右反相）；只有正值那一侧迈步抬脚。 */
  readonly legL: number;
  readonly legR: number;
  /** 反向摆臂的 z 前后错开量（格，左右反相，与腿交叉）；不再产生横向角度。 */
  readonly armL: number;
  readonly armR: number;
  /** 挥剑三帧：两条「胳膊 + 手」刚性组各自的整体旋转角（度）。 */
  readonly swingL?: number;
  readonly swingR?: number;
  /**
   * 剑刃相对竖直的摆角（度）。剑柄始终焊在 handPose 的握点上，但刃本身不
   * 跟着整条胳膊绕肩 42° —— 那样起手帧的刃会与大臂共线糊成一团浅蓝碎斑
   * （用户第三轮原话「读不出剑形也没连到手」）。解耦后三个挥剑姿态各有
   * 清晰可辨的剑形，同时仍挂在手上、随握点移动。
   */
  readonly swordAngle?: number;
  /** 上半身起伏（格）：头 / 躯干 / 胳膊 / 手整体平移，撑地的脚不动。 */
  readonly bob?: number;
  /** 躯干扭转 / 前倾：按体素高度线性横移，肩比腰偏得多，不会脱节。 */
  readonly lean?: number;
  /** 头部微转（度）。 */
  readonly headTurn?: number;
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/**
 * 挥剑的**主动作角度**（绕肩抡臂）。走路摆臂不在这里：两侧肩枢轴各在
 * x=−8 / +8，走路帧给反号的 z 轴旋转会变成镜像对称的「两臂同时外张 /
 * 同时内收」，正常人不会这样。走路改由 armDepth 做绕肩的 z 前后错开。
 */
function armAngle(p: BlockPoseParams, side: 'L' | 'R'): number {
  return side === 'L' ? (p.swingL ?? 0) : (p.swingR ?? 0);
}

/**
 * 走路是绕髋 / 肩的**前后摆**：只在 z 深度上错开，不在屏幕横向 x 上摆。
 * 腿的上一版让两条腿绕 z 轴反相转 ±18°，末端同时朝中线收，再横推 3 格，
 * 脚在 x≈0 撞在一起；手臂的上一版是 `base * 8`，两臂对称张成翅膀 / 抱胸。
 * 现在两者共用同一套量纲：迈步腿前移 3 格 + 抬 2 格，左右臂反相前后错开，
 * 0° 正面各占各的列，90° 侧视才看得出前后，四视角仍是同一套几何。
 */
function strideDepth(amp: number): number {
  return Math.round(clamp(amp, -4, 4) * 0.8);
}

/** 左右臂反相前后摆（与腿交叉）：只改 z，不做屏幕内横向旋转。 */
function armDepth(p: BlockPoseParams, side: 'L' | 'R'): number {
  return strideDepth(side === 'L' ? p.armL : p.armR);
}

function angleOf(id: BlockPartId, p: BlockPoseParams): number {
  switch (id) {
    case 'head': return p.headTurn ?? 0;
    case 'torso': return 0;
    // 腿不再绕 z 轴横向旋转：前后摆由 assembleBlockPose 的 z 位移承担，
    // 靴子也就不跟着大腿整段斜过去。
    case 'thighL': case 'thighR': case 'shinL': case 'shinR': return 0;
    // 只有挥剑三帧才有主动作角度；走路摆臂由 armDepth 的 z 位移承担。
    // 胳膊与手共用同一肩枢轴、返回同一角度，合成后仍是一个刚性方块组。
    case 'armL': case 'handL': return armAngle(p, 'L') + WEAPON_RIGS[p.kind].armL;
    case 'armR': case 'handR': return armAngle(p, 'R') + WEAPON_RIGS[p.kind].armR;
  }
}

const isUpper = (id: BlockPartId): boolean =>
  id !== 'thighL' && id !== 'thighR' && id !== 'shinL' && id !== 'shinR';

function assembleBlockPose(parts: readonly BlockPart[], p: BlockPoseParams): VoxelModel {
  const cells = new Map<string, Voxel>();
  const gripVoxels: Voxel[] = [];
  let activePart: BlockPartId | null = null;
  const lean = p.lean ?? 0;
  const bob = p.bob ?? 0;
  // 躯干扭转：按高度线性横移，腰不动、肩微偏，上半身连成一体不脱节。
  const leanDx = (y: number): number => Math.round(((y - 22) / 24) * lean);
  const put = (v: Voxel, dx: number, dy: number, dz = 0): void => {
    const x = v.x + dx;
    const y = v.y + dy;
    const z = v.z + dz;
    cells.set(`${x},${y},${z}`, { ...v, x, y, z });
    // 记录这一帧 handL 的真实体素，供绘制层把剑柄投影到当前姿态的手上。
    if (activePart === 'handL') gripVoxels.push({ ...v, x, y, z });
  };
  for (const part of parts) {
    activePart = part.id;
    const rotated = rotateRigid(part.cells, part.px, part.py, angleOf(part.id, p));
    const upper = isUpper(part.id);
    const side: 'L' | 'R' = part.id.endsWith('L') ? 'L' : 'R';
    const amp = side === 'L' ? p.legL : p.legR;
    const isArm = part.id === 'armL' || part.id === 'armR'
      || part.id === 'handL' || part.id === 'handR';
    // 只有迈出去的那条腿动：z 前移 + 整条抬 2 格；撑地腿完全不动，脚底
    // 钉在统一地面线上，两条腿在正面始终各占各的屏幕列。
    const stepping = !upper && amp > 0;
    // 手臂与腿共用前后摆：左右反相、只改 z，正面不再对称外张 / 内收。
    const dz = isArm ? armDepth(p, side) : (stepping ? strideDepth(amp) : 0);
    // 手部随武器抬升：拉弦手到胸前、握杆手抬高，但幅度 ≤3 格始终连在臂末端。
    const rig = WEAPON_RIGS[p.kind];
    const handLift = part.id === 'handL' ? rig.handLiftL
      : part.id === 'handR' ? rig.handLiftR : 0;
    const dy = (upper ? bob : (stepping ? 2 : 0)) + handLift;
    for (const v of rotated) {
      const shiftX = upper ? leanDx(v.y) : 0;
      put(v, shiftX, dy, dz);
    }
  }
  // 持械手代表点：x/y 取这一帧 handL 体素的中心，z 取最前层（与旧
  // KNIGHT_GRIP_VOXEL「手背最前一列」的口径一致）。挥砍 pose 里手绕肩
  // 旋转过，这个点跟着走，剑柄才不会还钉在站姿位置、被挥砍弧线甩上天。
  const grip = gripVoxels.length > 0 ? {
    x: Math.round(gripVoxels.reduce((s, v) => s + v.x, 0) / gripVoxels.length),
    y: Math.round(gripVoxels.reduce((s, v) => s + v.y, 0) / gripVoxels.length),
    z: Math.max(...gripVoxels.map((v) => v.z)),
  } : undefined;
  // 剑不烘进 pose：由 paint.ts::drawWeaponArm 画，位置取上面这个 grip，
  // handPose 只负责腕角与残影；模型这边只负责身体。
  return {
    name: `${p.prefix ?? 'knight'}.${p.name}`, unit: RIG_UNIT, voxels: [...cells.values()],
    ...(grip === undefined ? {} : { grip }),
  };
}

function bodyOfParts(
  kind: WeaponKind, parts: readonly BlockPart[], prefix = 'knight',
): BodyModel {
  const rig = WEAPON_RIGS[kind];
  // 所有姿态共用静止网格的地面锚点，起伏 / 抬腿 / 举臂不会让整只人上下漂。
  const stand = assembleBlockPose(parts, {
    name: `stand.${kind}`, prefix, kind, legL: 0, legR: 0, armL: 0, armR: 0,
  });
  const anchor = {
    maxY: Math.max(...stand.voxels.map((v) => v.y)),
    minZ: Math.min(...stand.voxels.map((v) => v.z)),
    maxZ: Math.max(...stand.voxels.map((v) => v.z)),
  };
  const withAnchor = (m: VoxelModel): VoxelModel => ({ ...m, anchor });
  const FRAMES = 8;
  const poses: VoxelModel[] = [];
  for (let i = 0; i < FRAMES; i += 1) {
    const ph = (i / FRAMES) * Math.PI * 2;
    const amp = Math.round(4 * Math.sin(ph));
    poses.push(withAnchor(assembleBlockPose(parts, {
      name: `step.${kind}.${i}`,
      prefix,
      kind,
      legL: amp,
      legR: -amp,
      armL: -amp,
      armR: amp,
      // 只留上下起伏 + 腿/臂的 z 前后摆，不再横向扭肩。
      bob: i % 2 === 1 ? 1 : 0,
    })));
  }
  // 每种武器一套三帧主动作：剑劈砍、弓拉弦、杖举落、徒手挥拳。
  const names = ['windup', 'strike', 'recover'] as const;
  const swingPoses: VoxelModel[] = rig.swings.map((swingL, i) =>
    withAnchor(assembleBlockPose(parts, {
      name: `swing.${kind}.${names[i] ?? i}`,
      prefix,
      kind,
      legL: 0, legR: 0, armL: 0, armR: 0,
      swingL,
    })));
  return {
    name: `${prefix}.${kind}`,
    unit: RIG_UNIT,
    blocks: anchor.maxY + 1,
    poses,
    frameMap: [0, 2, 4, 6],
    swingPoses,
  };
}

function blockBodyOf(kind: WeaponKind): BodyModel {
  return bodyOfParts(kind, BLOCK_PARTS);
}

/** 每种武器一套骨骼姿态；KNIGHT 仍指向剑，兼容既有引用与单测。 */
export const KNIGHT_BY_WEAPON: Record<WeaponKind, BodyModel> = {
  sword: blockBodyOf('sword'),
  bow: blockBodyOf('bow'),
  staff: blockBodyOf('staff'),
  bare: blockBodyOf('bare'),
};
export const KNIGHT: BodyModel = KNIGHT_BY_WEAPON.sword;

/** handL 的可见前层握点（模型坐标），由 spec 推导，不是魔法数。 */
export const KNIGHT_GRIP_VOXEL = (() => {
  const h = BLOCK_PART_SPECS.find((s) => s.id === 'handL')!;
  return Object.freeze({ x: h.x, y: h.y + Math.floor(h.h / 2), z: h.z + h.d - 1 });
})();

/**
 * 与 bake() 同源的投影：模型体素 (x,y,z) → 相对脚底锚点的屏幕偏移。
 * paint.ts 用它把装备武器从「handPose 纯屏幕坐标」平移到模型手的真实位置，
 * 抵消 bake 的 z 透视下移 —— 这就是剑柄浮在手上方几像素的根因。
 * 公式与 bake() 的 tilt / compensate / y 逐项一致，改 bake 必须同步改这里。
 */
export function projectedGrip(model: VoxelModel, yaw: number): { x: number; y: number } {
  const u = model.unit;
  const zStep = Math.max(1, Math.round(u * 0.45));
  const cos = Math.cos(yaw);
  const sin = Math.sin(yaw);
  const anchorMinZ = model.anchor?.minZ ?? Math.min(...model.voxels.map((v) => v.z));
  let footZ = anchorMinZ;
  for (const v of model.voxels) if (v.y === 0 && v.z > footZ) footZ = v.z;
  const tilt = zStep * Math.pow(0.5 + 0.5 * cos, 5) * (1 - 0.3 * Math.abs(sin));
  const compensate = (footZ - anchorMinZ) * (zStep - tilt);
  // 有当前姿态的握点就用它（挥砍 / 走路帧手会动），否则退回站姿契约。
  const g = model.grip ?? KNIGHT_GRIP_VOXEL;
  return {
    x: (g.x * cos + g.z * sin) * u,
    y: -(g.y + 1) * u + (g.z - anchorMinZ) * tilt + compensate,
  };
}
/**
 * 三只普通怪 2026-12-07 起全部复用主角建模链路：
 * `makeBoneParts(theme)` → `bodyOfParts` → `drawBody` → `bake(yaw)` 真投影。
 * 56 格 × 1px = 56px，与主角同高同尺度，只是各部件深度减 2 格更薄；
 * 骨架、枢轴、8 步态 / 3 挥击完全一致，**只有骨皮装饰不同**。
 *
 * 为什么法师仍要独立一套：`monster.xlsx` 里它（100002）此前和剑士共用
 * 钢铁剑 + 灰白骨头，玩家在 22 只怪里分不出「哪只会在 6 秒后丢火球」。
 * 设计 8.8 的同一句话适用于怪：**画面上读不出来的威胁等于不存在**。
 */
export const SKELETON: BodyModel = bodyOfParts('sword', BONE_PARTS, 'skeleton');
/** 暗紫袍 + 兜帽 + 紫眼；法杖仍由 paint.ts 单独竖举。 */
export const SKELETON_MAGE: BodyModel = bodyOfParts('sword', MAGE_PARTS, 'skeleton-mage');
/** 骨白骨壳 + 木色箭袋 / 斜挎带；弓仍由 paint.ts 挂在手上、站定瞄准。 */
export const SKELETON_ARCHER: BodyModel = bodyOfParts('sword', ARCHER_PARTS, 'skeleton-archer');
/** 4 只新增人形普通怪：同一副骨壳链路，只换骨皮色 / 覆盖范围 / 装饰图案。 */
export const SKELETON_DRUDGE: BodyModel = bodyOfParts('sword', DRUDGE_PARTS, 'skeleton-drudge');
export const SKELETON_GUARD: BodyModel = bodyOfParts('sword', GUARD_PARTS, 'skeleton-guard');
export const SKELETON_SLINGER: BodyModel = bodyOfParts('sword', SLINGER_PARTS, 'skeleton-slinger');
export const SKELETON_PIPER: BodyModel = bodyOfParts('sword', PIPER_PARTS, 'skeleton-piper');
/**
 * 4 精英（84 格）与 Boss（112 格）：同一条骨壳链路，只放大部件 + 换装饰。
 * 惰性构建：11 套 pose 的对象数组若在模块顶层一次建齐会撑爆打包 Worker 的
 * 256MB 堆；首次真正绘制时才组装，缓存后与普通模型一样复用。
 */
const BIG_BODY_CACHE = new Map<string, BodyModel>();
function bigBodyOf(prefix: string, parts: readonly BlockPart[]): BodyModel {
  const hit = BIG_BODY_CACHE.get(prefix);
  if (hit !== undefined) return hit;
  const model = bodyOfParts('sword', parts, prefix);
  BIG_BODY_CACHE.set(prefix, model);
  return model;
}
export function agoraCenturion(): BodyModel { return bigBodyOf('agora-centurion', CENTURION_PARTS); }
export function stoaPriest(): BodyModel { return bigBodyOf('stoa-priest', PRIEST_PARTS); }
export function tartarusColossus(): BodyModel { return bigBodyOf('tartarus-colossus', COLOSSUS_PARTS); }
export function aegeanKeykeeper(): BodyModel { return bigBodyOf('aegean-keykeeper', KEYKEEPER_PARTS); }
export function vaultWarden(): BodyModel { return bigBodyOf('vault-warden', WARDEN_PARTS); }
export const CORPSE = corpse();
export const KNIGHT_DOWN = knightDown();

/** 肩关节距脚底 36px：GLB 56 格角色的持剑手约 y=22，剑柄正好落在拳头里。 */
export const SHOULDER_Y = 36;
/** 肩关节横向偏移 11px：与对齐后的持械手同列，竖直的剑不压躯干/脸。 */
export const SHOULDER_X = 11;
/** Distance from the shoulder joint to the middle of the fist. */
export const ARM_REACH = 14;

export const KNIGHT_ARM: Limb = {
  name: 'knight-arm',
  unit: RIG_UNIT,
  model: knightArmLimb(),
};
/** 与新骨架同尺度（1px 格 / 14 格长）的骨臂，仍由 handPose 挂在肩关节上。 */
function skeletonArmLimb(): VoxelModel {
  const b = new Builder('skeleton-arm', RIG_UNIT);
  b.box(-2, 0, -1, 4, 5, 3, BONE.skin);    // 前臂骨
  b.box(-2, 5, -1, 4, 2, 3, BONE.dark);    // 腕骨节
  b.box(-2, 7, -1, 4, 5, 3, BONE.skin);    // 上臂骨
  b.box(-2, 12, -1, 4, 2, 3, BONE.mid);    // 肩骨节
  return b.model();
}

export const SKELETON_ARM: Limb = {
  name: 'skeleton-arm',
  unit: RIG_UNIT,
  model: skeletonArmLimb(),
};

/* ------------------------------------------------------------------- items */

export type ItemShape =
  | 'bow' | 'staff' | 'arrow'
  | 'ring' | 'amulet' | 'gloves' | 'helmet' | 'chest' | 'pants' | 'boots'
  | 'potion' | 'treasure'
  // 4 只新增人形普通怪的识别件（2026-12-07）：断镐 / 断矛 / 石球 / 横笛。
  | 'pick' | 'spear' | 'slag' | 'flute'
  | 'ring_signet' | 'ring_wing' | 'ring_gem' | 'ring_vine' | 'necklace_plate' | 'necklace_gem' | 'gauntlet' | 'glove' | 'helm' | 'hood' | 'plate' | 'robe' | 'greaves' | 'wrap' | 'ironboots' | 'softboots';

/** Accent per authored quality, so the same shape reads at five rarities. */
export const ACCENTS: Record<string, string> = {
  steel: C.steel,
  // 药水配色（消耗品）：item.ts 用 `potion:hp` / `potion:mana`。
  hp: '#e2564f',
  mana: '#5b9dff',
  green: '#4ade80',
  blue: '#60a5fa',
  purple: '#c084fc',
  orange: '#fb923c',
  gold: C.gold,
  // 法杖顶端的法力球：青色，和紫色法袍拉开对比（`staff:gem`，骷髅法师 2026-11-18）。
  gem: C.gem,
};

/* ------------------------------------------------------------ gear look */
/**
 * 装备外观（2026-11-28）：基础层是「人体 + 布料」，穿上的每件装备按类别叠
 * 一层体素。品质色沿用长剑的 ACCENTS —— 同一个形状不同配色，不给每件物品
 * 单独建模。叠层体素并入对应身体部件的 cells，跟着该部件一起刚性旋转，
 * 抬腿 / 摆臂时不会浮空。渲染层从 runInventory.equipped 派生 GearLook，
 * 不新增任何进 GameState / hash 的字段。
 */
export type GearStyle = 'knight' | 'mage';
export type GearSlotKey = 'helmet' | 'chest' | 'pants' | 'boots' | 'gloves';
export interface GearLook {
  readonly helmet?: string;
  readonly chest?: string;
  readonly pants?: string;
  readonly boots?: string;
  readonly gloves?: string;
  /** 每个槽位的形体线，由 `defId` 的 id 段派生；不填回落骑士线。 */
  readonly styles?: Partial<Record<GearSlotKey, GearStyle>>;
}
/** 5 槽 × 2 风格 = 10 套部件，与 `ARMOR_GRIDS` 的图标格网同源。 */
const GEAR_GRID_KEY: Readonly<Record<GearStyle, Readonly<Record<GearSlotKey, string>>>> = {
  knight: { helmet: 'helm', chest: 'plate', pants: 'greaves', boots: 'ironboots', gloves: 'gauntlet' },
  mage: { helmet: 'hood', chest: 'robe', pants: 'wrap', boots: 'softboots', gloves: 'glove' },
};
/** 槽位 → 并入的骨架部件，以及格网的横纵分片（局部 0..1 区间）。 */
interface GearSlice { readonly id: BlockPartId; readonly x0: number; readonly x1: number; readonly y0: number; readonly y1: number; }
const GEAR_SLICES: Readonly<Record<GearSlotKey, readonly GearSlice[]>> = {
  helmet: [{ id: 'head', x0: 0, x1: 1, y0: 0, y1: 1 }],
  chest: [{ id: 'torso', x0: 0, x1: 1, y0: 0, y1: 1 }],
  gloves: [{ id: 'handL', x0: 0, x1: 1, y0: 0, y1: 1 }, { id: 'handR', x0: 0, x1: 1, y0: 0, y1: 1 }],
  pants: [
    { id: 'thighL', x0: 0, x1: .5, y0: .5, y1: 1 }, { id: 'thighR', x0: .5, x1: 1, y0: .5, y1: 1 },
    { id: 'shinL', x0: 0, x1: .5, y0: 0, y1: .5 }, { id: 'shinR', x0: .5, x1: 1, y0: 0, y1: .5 },
  ],
  boots: [{ id: 'shinL', x0: 0, x1: .5, y0: 0, y1: 1 }, { id: 'shinR', x0: .5, x1: 1, y0: 0, y1: 1 }],
};
/** 格网区间采样；row 0 是图标顶部，部件 y 向上，所以纵向反着读。铭文格优先保留。 */
function gearSample(rows: readonly string[], x0: number, x1: number, y0: number, y1: number, tx: number, ty: number, tw: number, th: number): string {
  const gh = rows.length, gw = rows[0]!.length;
  const ax0 = Math.floor(x0 * gw + (x1 - x0) * gw * tx / tw);
  const ax1 = Math.max(ax0 + 1, Math.ceil(x0 * gw + (x1 - x0) * gw * (tx + 1) / tw));
  const ay0 = Math.floor(y0 * gh + (y1 - y0) * gh * ty / th);
  const ay1 = Math.max(ay0 + 1, Math.ceil(y0 * gh + (y1 - y0) * gh * (ty + 1) / th));
  let solid = '.', total = 0, filled = 0, engraved = false, grooved = false;
  for (let ay = ay0; ay < ay1; ay += 1) {
    const gy = Math.max(0, Math.min(gh - 1, gh - 1 - ay));
    for (let ax = ax0; ax < ax1; ax += 1) {
      const ch = rows[gy]![Math.min(gw - 1, Math.max(0, ax))]!;
      total += 1;
      if (ch === 'e') { engraved = true; filled += 1; }
      else if (ch !== '.') {
        filled += 1;
        if (ch === '6') grooved = true;
        else if (solid === '.' || solid === '6') solid = ch;
      }
    }
  }
  // 多数表决保留面甲开口 / 兜帽洞口，别把格网压成实心色块。
  if (filled * 2 < total) return '.';
  if (engraved) return 'e';
  if (solid === '.') return grooved ? '6' : '.';
  return solid;
}
/**
 * 把图标格网长成有 z 厚度的 3D 部件：每格一个 RIG_UNIT 方块，沿 z 铺
 * `depth` 层，铭文格 e 取品质色、6 是凹刻阴影、0..5 是同源材质色板。
 * 生成的 cells 并入对应 BlockPart，跟着骨架刚体旋转，不是平面贴片。
 */
function gearVolume(key: string, slot: GearSlotKey, accent: string): Partial<Record<BlockPartId, Voxel[]>> {
  const def = ARMOR_GRIDS[key];
  if (def === undefined) return {};
  const pal = def.palette === 'knight' ? ARMOR_STEEL : ARMOR_CLOTH;
  const groove = ARMOR_GROOVE[def.palette]!;
  const out: Partial<Record<BlockPartId, Voxel[]>> = {};
  for (const sl of GEAR_SLICES[slot]) {
    const s = BLOCK_PART_SPECS.find((q) => q.id === sl.id)!;
    const b = new Builder(`gear.${sl.id}.${key}`, RIG_UNIT);
    // 法师线铺得更宽、更高：兜帽尖顶与袍摆外张，和骑士紧凑板甲拉开剪影。
    const wide = def.palette === 'mage' ? 4 : 0;
    const tw = Math.max(2, s.w + 2 + wide), th = Math.max(2, s.h + 2 + (wide ? 2 : 0));
    const xBase = s.x - 1 - Math.floor(wide / 2);
    for (let ty = 0; ty < th; ty += 1) {
      for (let tx = 0; tx < tw; tx += 1) {
        const ch = gearSample(def.rows, sl.x0, sl.x1, sl.y0, sl.y1, tx, ty, tw, th);
        if (ch === '.') continue;
        const col = ch === 'e' ? accent : ch === '6' ? groove : pal[Number(ch)]!;
        // 沿整个 z 深度铺满并前后各外突一层：前/后/左/右/顶都是实体，
        // 不是贴在正面的贴图。bake 只画可见表面，实心与空壳渲染等价。
        for (let z = s.z - 1; z <= s.z + s.d; z += 1) {
          b.box(xBase + tx, s.y + ty, z, 1, 1, 1, col);
        }
      }
    }
    (out[sl.id] ??= []).push(...b.model().voxels);
  }
  return out;
}

interface GearShell { readonly hi: string; readonly mid: string; readonly dark: string; }

function gearCells(gear: GearLook): Partial<Record<BlockPartId, Voxel[]>> {
  const out: Partial<Record<BlockPartId, Voxel[]>> = {};
  const slots: readonly GearSlotKey[] = ['helmet', 'chest', 'pants', 'boots', 'gloves'];
  for (const slot of slots) {
    const name = gear[slot];
    if (name === undefined) continue;
    const style = gear.styles?.[slot] ?? 'knight';
    const accent = ACCENTS[name] ?? C.steel;
    const vol = gearVolume(GEAR_GRID_KEY[style][slot], slot, accent);
    for (const id of Object.keys(vol) as BlockPartId[]) {
      (out[id] ??= []).push(...vol[id]!);
    }
  }
  return out;
}

/** 运行时按装备组合出一套 BodyModel；调用方按外观签名缓存，别每帧重建。 */
export function bodyWithGear(kind: WeaponKind, gear: GearLook): BodyModel {
  const layers = gearCells(gear);
  const parts: BlockPart[] = BLOCK_PARTS.map((p) => {
    const extra = layers[p.id];
    return extra && extra.length > 0 ? { ...p, cells: [...p.cells, ...extra] } : p;
  });
  // pose 名带外观签名：spriteOf 按 name 缓存，不同装备组合不能复用同一张精灵。
  const slots: readonly GearSlotKey[] = ['helmet', 'chest', 'pants', 'boots', 'gloves'];
  const sig = slots.map((s) => `${gear[s] ?? ''}${gear.styles?.[s] ?? ''}`).join('.');
  return bodyOfParts(kind, parts, `knight.gear.${sig}`);
}

/* 旧 4px bladeShape 已删除：剑全部由 SWORD_BY_ID（10001..10006，1px）提供。 */

function bowShape(name: string, accent: string): VoxelModel {
  const b = new Builder(name, 4);
  const limb = C.wood;
  const limbHi = shade(C.wood, 1.35);
  // A side-on bow: the string is one straight column, the stave bows AWAY from
  // it and the grip is the furthest point -- that contrast is what reads as a
  // bow instead of a stick with a bar next to it.
  b.box(0, 1, 0, 1, 10, 1, C.steel);
  b.box(1, 0, 0, 1, 1, 1, limb);
  b.box(2, 1, 0, 1, 2, 1, limb);
  b.box(3, 3, 0, 1, 2, 1, limbHi);
  b.box(3, 5, 0, 1, 3, 1, shade(accent, 0.8));
  b.box(3, 8, 0, 1, 1, 1, limbHi);
  b.box(2, 9, 0, 1, 2, 1, limb);
  b.box(1, 11, 0, 1, 1, 1, limb);
  // 4px 老尺度展开成 2px：握把在 y≈5 格 = 10px。骷髅弓手走 drawWeaponArm 时
  // 同样要把模型中段落在拳头上，不能整把弓竖在手上方。
  return { ...b.model(), gripOffset: 10 };
}

/**
 * 法杖：木杆 + 顶端一颗法力球（`accent` 决定球的颜色），杆上两圈铁箍。
 *
 * 球下面必须有一对"托"——一格宽的杆顶一颗三格宽的球，没有过渡会读成
 * "球浮在杆旁边"。这是这一件和剑/弓的差别所在：前两者靠刃和弧线，
 * 法杖靠"细杆 + 一个大头"的剪影对比。
 */
function staffShape(name: string, accent: string): VoxelModel {
  const b = new Builder(name, 4);
  b.box(0, 0, 0, 1, 10, 1, C.wood);
  b.box(0, 0, 0, 1, 2, 1, C.grip);
  b.box(0, 4, 0, 1, 1, 1, C.iron);
  b.box(0, 7, 0, 1, 1, 1, C.iron);
  b.box(-1, 9, 0, 1, 1, 1, C.iron);
  b.box(1, 9, 0, 1, 1, 1, C.iron);
  b.box(-1, 10, 0, 3, 2, 1, accent);
  b.box(0, 11, 0, 1, 1, 1, shade(accent, 1.5));
  return b.model();
}

function arrowShape(name: string): VoxelModel {
  const b = new Builder(name, 4);
  b.box(0, 0, 0, 1, 6, 1, C.wood);
  b.box(-1, 0, 0, 1, 2, 1, C.plume);
  b.box(1, 0, 0, 1, 2, 1, C.plume);
  b.box(0, 6, 0, 1, 1, 1, C.steel);
  return b.model();
}

/* 4 只新增人形普通怪的识别件：与弓 / 杖同走 4px 老尺度（展开成 2px 格），
 * 全部是纯色方块簇，无渐变 / 圆角。配色按名录主色写死，accent 段只用于
 * 复用 itemModel 的 key 格式，不引入新品质色。 */
function pickShape(name: string): VoxelModel {
  const b = new Builder(name, 4);
  b.box(0, 0, 0, 1, 7, 1, C.wood);          // 短柄
  b.box(-2, 7, 0, 4, 1, 1, C.boneDark);     // 镐头横块
  b.box(-2, 8, 0, 1, 1, 1, C.boneDark);     // 左尖
  b.box(1, 8, 0, 1, 1, 1, C.boneDark);      // 右侧断裂只留一格
  return { ...b.model(), gripOffset: 10 };
}

function spearShape(name: string): VoxelModel {
  const b = new Builder(name, 4);
  b.box(0, 0, 0, 1, 10, 1, C.wood);
  b.box(0, 10, 0, 1, 2, 1, C.iron);         // 断矛尖（短）
  b.box(-1, 9, 0, 1, 1, 1, C.iron);         // 断裂豁口
  return { ...b.model(), gripOffset: 14 };
}

function slagShape(name: string, accent: string): VoxelModel {
  const b = new Builder(name, 4);
  b.box(-2, 0, 0, 5, 4, 1, C.ember);
  b.box(-1, 4, 0, 3, 1, 1, accent);         // 火橙顶
  b.box(-2, 1, 0, 1, 2, 1, shade(C.ember, 0.7));
  b.box(2, 1, 0, 1, 2, 1, shade(C.ember, 0.7));
  return { ...b.model(), gripOffset: 6 };
}

function fluteShape(name: string, accent: string): VoxelModel {
  const b = new Builder(name, 4);
  b.box(-3, 2, 0, 7, 1, 1, C.bone);         // 横笛一横条
  b.box(-3, 2, 0, 1, 1, 1, accent);         // 青光吹口
  for (const x of [-1, 1, 3]) b.box(x, 2, 0, 1, 1, 1, C.boneDark);
  return { ...b.model(), gripOffset: 4 };
}

/**
 * 药瓶（消耗品，设计 8.3）：小方瓶 + 瓶塞 + 一条高光。
 * 颜色由 accent 决定 —— 红药靠 `hp` 配色、蓝药靠 `mana`，形状是同一个，
 * 不给每种药单独建模（与品质配色同一套逻辑）。
 */
function potionShape(name: string, accent: string): VoxelModel {
  const b = new Builder(name, 4);
  const glass = shade(accent, 0.75);
  b.box(-1, 0, 0, 3, 4, 1, glass);
  b.box(-1, 1, 1, 3, 2, 1, accent);
  b.box(0, 4, 0, 1, 1, 1, C.wood);
  b.box(-1, 2, 0, 1, 1, 1, shade(accent, 1.6));
  return b.model();
}

/**
 * 收藏品（设计 5.1）：纯换金道具，不参与战斗。形状读成"一枚带绳的方孔钱"
 * 而不是武器 / 装备 —— 玩家在格子里一眼就知道这东西是拿去卖的。
 */
function treasureShape(name: string, accent: string): VoxelModel {
  const b = new Builder(name, 4);
  const rim = shade(accent, 1.25);
  b.box(-1, 0, 0, 3, 3, 1, accent);
  b.box(-1, 3, 0, 3, 1, 1, rim);
  b.box(0, 1, 1, 1, 1, 1, shade(accent, 0.3)); // 方孔
  b.box(-2, 3, 0, 1, 1, 1, C.wood);            // 绳结
  b.box(1, 3, 0, 1, 1, 1, C.wood);
  return b.model();
}

function ringShape(name: string, accent: string): VoxelModel {
  const b = new Builder(name, 4);
  const band = shade(accent, 0.85);
  b.box(-2, 0, 0, 5, 1, 1, band);
  b.box(-2, 1, 0, 1, 3, 1, band);
  b.box(2, 1, 0, 1, 3, 1, band);
  b.box(-2, 4, 0, 5, 1, 1, band);
  b.box(-1, 5, 0, 3, 1, 1, shade(accent, 0.85));
  b.box(0, 5, 0, 1, 1, 1, C.gem);
  return b.model();
}

function amuletShape(name: string, accent: string): VoxelModel {
  const b = new Builder(name, 4);
  // A V-shaped chain so it reads as something worn, not as a horizontal bar.
  b.box(-3, 7, 0, 1, 1, 1, C.iron);
  b.box(3, 7, 0, 1, 1, 1, C.iron);
  b.box(-2, 6, 0, 1, 1, 1, C.iron);
  b.box(2, 6, 0, 1, 1, 1, C.iron);
  b.box(-1, 5, 0, 1, 1, 1, C.iron);
  b.box(1, 5, 0, 1, 1, 1, C.iron);
  b.box(0, 4, 0, 1, 1, 1, C.iron);
  b.box(-1, 1, 0, 3, 3, 1, shade(accent, 0.8));
  b.box(0, 0, 0, 1, 1, 1, shade(accent, 0.6));
  b.box(0, 2, 0, 1, 1, 1, C.gem);
  return b.model();
}

function glovesShape(name: string, accent: string): VoxelModel {
  const b = new Builder(name, 4);
  b.box(-2, 0, 0, 4, 3, 1, shade(accent, 0.7));
  b.box(-2, 3, 0, 1, 2, 1, shade(accent, 0.7));
  b.box(-2, 1, 0, 4, 1, 1, accent);
  return b.model();
}

function helmetShape(name: string, accent: string): VoxelModel {
  const b = new Builder(name, 4);
  b.box(-2, 3, 0, 5, 3, 1, accent);
  b.box(-2, 0, 0, 5, 1, 1, C.plate);
  b.box(-2, 1, 0, 5, 2, 1, shade(accent, 0.7));
  b.box(-1, 1, 0, 3, 1, 1, C.glow);
  b.box(0, 6, 0, 1, 2, 1, C.plume);
  return b.model();
}

function chestShape(name: string, accent: string): VoxelModel {
  const b = new Builder(name, 4);
  b.box(-2, 0, 0, 5, 4, 1, accent);
  b.box(-3, 3, 0, 7, 1, 1, shade(accent, 0.7));
  b.box(-1, 1, 0, 1, 3, 1, shade(accent, 1.4));
  b.box(1, 1, 0, 1, 3, 1, shade(accent, 1.4));
  return b.model();
}

function pantsShape(name: string, accent: string): VoxelModel {
  const b = new Builder(name, 4);
  b.box(-2, 3, 0, 5, 1, 1, shade(accent, 0.7));
  b.box(-2, 0, 0, 2, 3, 1, accent);
  b.box(1, 0, 0, 2, 3, 1, accent);
  b.box(-2, 0, 0, 5, 1, 1, shade(accent, 0.55));
  return b.model();
}

function bootsShape(name: string, accent: string): VoxelModel {
  const b = new Builder(name, 4);
  b.sym(1, 0, 0, 2, 1, 1, C.boot);
  b.sym(1, 1, 0, 2, 2, 1, shade(accent, 0.8));
  b.sym(1, 2, 0, 2, 1, 1, accent);
  return b.model();
}

/**
 * 16 款防具/首饰图标（2026-12-07）：由图标基准图反推的硬边格网，
 * 每格一个 2px 方块、z=0 立牌，跟着 `bake()` 走三面着色与 1px 外轮廓。
 * 字符 0..5 = 六档材质色；6 = 铭文周围的凹刻阴影；e = 铭文格，
 * 只有 e 随品质色 `accent` 换色 —— 造型与本体色永不随品质变。
 * 7 个槽位各有专属铭文母题，骑士 / 法师各一版（共 14 种）。
 */
export const ARMOR_STEEL: readonly string[] = ['#0a1018','#33434f','#5c7180','#8ba0ad','#c2d2da','#e4edf1'];
export const ARMOR_CLOTH: readonly string[] = ['#0a1018','#241636','#3f2a5c','#5c3f86','#8459b8','#a882d6'];
const ARMOR_GROOVE: Readonly<Record<string, string>> = { knight: '#4c5860', mage: '#33235f' };
interface ArmorGrid { readonly palette: 'knight' | 'mage'; readonly rows: readonly string[]; }
const ARMOR_GRIDS: Readonly<Record<string, ArmorGrid>> = {
  ring_signet: { palette: 'knight', rows: [
    '.....1.....',
    '...133320..',
    '.123454332.',
    '13433634331',
    '13446e64430',
    '1336eee6310',
    '13336e6210.',
    '0332261..0.',
    '033..0..1..',
    '0220...1...',
    '..12.10....',
    '...00......'
  ] },
  ring_wing: { palette: 'knight', rows: [
    '..........',
    '.....23...',
    '.....441..',
    '2336e6432.',
    '.46eee612.',
    '..46e64110',
    '..42..1.31',
    '.32.....3.',
    '.3.....3..',
    '.1...13...',
    '.11011....',
    '..00......'
  ] },
  ring_gem: { palette: 'mage', rows: [
    '.12......',
    '.3541....',
    '.256403..',
    '..6e6644.',
    '..16ee610',
    '.26e66110',
    '.44.14221',
    '242...12.',
    '24...12..',
    '12..122..',
    '.11.21...',
    '.111.....'
  ] },
  ring_vine: { palette: 'mage', rows: [
    '.....322..',
    '....45553.',
    '...365554.',
    '..26e64420',
    '..46e6e031',
    '.26e6e603.',
    '.3361..21.',
    '1442..03..',
    '132...32..',
    '120.032...',
    '.11122....',
    '..00......'
  ] },
  necklace_plate: { palette: 'knight', rows: [
    '...0.......',
    '..2443.....',
    '0322232....',
    '02....0....',
    '.24..62....',
    '.0336e66...',
    '..0026ee6..',
    '.....e6631.',
    '.....633331',
    '.....13333.',
    '......13131',
    '.......0.0.'
  ] },
  necklace_gem: { palette: 'mage', rows: [
    '..0........',
    '.2300......',
    '03.020.....',
    '.2..020....',
    '.02..e2....',
    '..06e66....',
    '...06ee6...',
    '....06e641.',
    '......6554.',
    '......1554.',
    '........441',
    '.........1.'
  ] },
  gauntlet: { palette: 'knight', rows: [
    '....00...............',
    '...001...............',
    '..002520.............',
    '.13235530...0........',
    '014443541...21.......',
    '00255.442001530......',
    '..0355334211420......',
    '..2345434321310......',
    '01543543.36.210......',
    '01455.46e6e6.00......',
    '00355246e6e6.00......',
    '00244346e6e6210......',
    '..001236e6e62210.....',
    '....0126e6e62221000..',
    '.....0..62632222101..',
    '......012245422323510',
    '.......0134423324421.',
    '........03432333440..',
    '........0.24433520...',
    '........022.45521....',
    '.......1123.3440.....',
    '......024345100......',
    '.......11011.........',
    '........0000.........'
  ] },
  glove: { palette: 'mage', rows: [
    '..........00...........',
    '.........111...........',
    '......00044410.........',
    '.....03343..10.........',
    '....12344...10.........',
    '...124...34410.........',
    '..034.333.3410.........',
    '.1234.344333e1.........',
    '014..344443...0........',
    '..101...4..66e611......',
    '..1112..336e66e62......',
    '.....023..46e6.430.....',
    '......11336e66e..411...',
    '......013.e66e.33.321..',
    '......012..446.33.430..',
    '........0...33.33..20..',
    '........033..33..22342.',
    '........034...3.3423521',
    '........0344213135530..',
    '........0552.11432540..',
    '........0440..0540430..',
    '.........00...055001...',
    '...............22......',
    '...............1.......'
  ] },
  helm: { palette: 'knight', rows: [
    '.......000........',
    '.......0430.......',
    '.......1530.......',
    '.......1520.......',
    '.......1520.......',
    '.....02352110.....',
    '....1463333210....',
    '...156e64462220...',
    '...256e666e6221...',
    '..0336eeee632330..',
    '..0446e666e64420..',
    '..0446e655642420..',
    '..02.......32330..',
    '..03.......32230..',
    '..0355..55532220..',
    '..0345..54432210..',
    '.01245..544321110.',
    '024235..543211210.',
    '034535..532.332210',
    '.15544..543443321.',
    '.04544..4434442...',
    '..1542..133352....',
    '...1200001100.....',
    '....0.....0.......'
  ] },
  hood: { palette: 'mage', rows: [
    '.............11.........',
    '............3443........',
    '...........344432.......',
    '..........24433..1......',
    '.........23433.112......',
    '.........3643..1.11.....',
    '........26e63..1........',
    '........6e6e6..1........',
    '.......6e6e6e..1........',
    '.......36e6e...1........',
    '....212.36e6...2........',
    '..12344....33..21.......',
    '.3344444ee43332..11.....',
    '133333444544433....111..',
    '.1.0002224444433......1.',
    '..1.200000034444......2.',
    '...1122000000333333332..',
    '......22000000..22222...',
    '.......2.0002.11........',
    '........1...21..........',
    '..........11............'
  ] },
  plate: { palette: 'knight', rows: [
    '......00................',
    '.....3321.......000.....',
    '....253.21......3420....',
    '...344.1120...0343210...',
    '..3533..30001225332210..',
    '.05533.344664..53432210.',
    '.35433.546ee62.534432210',
    '.1343.356e66e6.444443310',
    '..0212456e6ee6324334421.',
    '....04446e66e64324431...',
    '....034436ee64432210....',
    '.....02435664433100.....',
    '.....0232532322200......',
    '.....033253233321.......',
    '.....0.3253344320.......',
    '.....0322532332.0.......',
    '.....044353233221.......',
    '......25354344210.......',
    '.......235433200........',
    '........142210..........',
    '.........000............'
  ] },
  robe: { palette: 'mage', rows: [
    '.......0000000.......',
    '......322222243......',
    '.....3.111112.43.....',
    '....03411111.4320....',
    '...022441113442.10...',
    '...242444.34422..0...',
    '...031346e443233.0...',
    '...03126e6462134.0...',
    '...222346e6e61343.0..',
    '..04.24336eee6244.0..',
    '.03423446e6e62244..0.',
    '.04.2336e64643244..0.',
    '.24.233.6334.32443.0.',
    '044.2.3.4334.32444..0',
    '03.11.3.4334.32244..0',
    '.0013.3.4334.322433.0',
    '...2433.43343.223000.',
    '..04334.43344.3.10...',
    '..24243343344.3...0..',
    '.03224.443344.3..3.0.',
    '..0034.343343.333300.',
    '....02.343344.2200...',
    '......0122222100.....',
    '.......000000........'
  ] },
  greaves: { palette: 'knight', rows: [
    '....00.............',
    '.01001000..........',
    '.34..1232..........',
    '.355324320.........',
    '0343453220...00....',
    '033345323011011010.',
    '033455422044211232.',
    '.024554166666324320',
    '..024316eeeee653220',
    '..0.0.0.66666553220',
    '.11.0...eeeee65422.',
    '.23322236666655310.',
    '.134243220.0122100.',
    '..33443220.0.0.0.0.',
    '..2555321.1.11..22.',
    '..2555430.233132320',
    '..2555430.13324321.',
    '..2555320..3444320.',
    '..1355420..3555320.',
    '....231....2555420.',
    '...........2555420.',
    '...........2455320.',
    '............14320..',
    '.............1.....'
  ] },
  wrap: { palette: 'mage', rows: [
    '....00............',
    '....1321..........',
    '....25534211111...',
    '...113455433331...',
    '...1.1234433321...',
    '..1.2.1...........',
    '..133..1...36.....',
    '.13332..e636e.....',
    '.13432..6e6e6.....',
    '.2443...06e633....',
    '14443...6.6e63....',
    '.2443...e.36e6..1.',
    '..2....0.244632.20',
    '..0111001344432..0',
    '..133....2.33...1.',
    '...23.0........0..',
    '...2431...0111.0..',
    '..23......1342....',
    '.14432.1...13.0...',
    '.12332.....133....',
    '...111.....2...1..',
    '..........24433...',
    '..........24432...',
    '...........111....'
  ] },
  ironboots: { palette: 'knight', rows: [
    '......11............',
    '.....1..11..........',
    '...11.....3.........',
    '...3....3331..11....',
    '..1434.343.1.1..11..',
    '..1444333.101.....3.',
    '...444333.06....3331',
    '...133.32.6e64.343.1',
    '...1.2.2.6e644333..1',
    '....2322.e.e64333...',
    '....2333.6.633.32.1.',
    '....2433.e.e.2.2....',
    '....1333.6..2322.1..',
    '....2223.2..2333....',
    '.1433322331.2433....',
    '.455432.431.1333....',
    '2555432.2.112223.21.',
    '13554...11123322331.',
    '.233.111.454333.431.',
    '..2111..3555432.2.1.',
    '........3455522.11..',
    '........1344..11....',
    '.........12211......',
    '..........11........'
  ] },
  softboots: { palette: 'mage', rows: [
    '........000............',
    '.....3345550...........',
    '....1554..441..........',
    '...15......53..........',
    '....3.....53....3333...',
    '....15.454..0.45555530.',
    '....032443..044.....54.',
    '.....62442..04.....4540',
    '.....e6462.e.14....5...',
    '.....6e6e6.0..44354..0.',
    '.....16e6e.0..12342..0.',
    '....06e6e62.0.34352.0..',
    '....6e6362....13232.0..',
    '.000263222..1013342.0..',
    '.022222222.43.33342.0..',
    '0222222224540012222....',
    '054..244441002234.2..0.',
    '.45544541..02222.22.41.',
    '..344410..02222222.451.',
    '.........0222222234310.',
    '.........1422233453....',
    '.........154..5531.....',
    '.........0355531.......',
    '...........000.........'
  ] },
};
function armorShape(name: string, key: string, accent: string): VoxelModel {
  const def = ARMOR_GRIDS[key]!;
  const b = new Builder(name, VOXEL_UNIT);
  const pal = def.palette === 'knight' ? ARMOR_STEEL : ARMOR_CLOTH;
  const h = def.rows.length;
  for (let r = 0; r < h; r += 1) {
    const row = def.rows[r]!;
    for (let c = 0; c < row.length; c += 1) {
      const ch = row[c]!;
      if (ch === '.') continue;
      const col = ch === 'e' ? accent : ch === '6' ? ARMOR_GROOVE[def.palette]! : pal[Number(ch)]!;
      b.box(c - Math.floor(row.length / 2), h - 1 - r, 0, 1, 1, 1, col);
    }
  }
  return b.model();
}

const SHAPES: Record<ItemShape, (name: string, accent: string) => VoxelModel> = {
  bow: bowShape,
  staff: staffShape,
  arrow: (name) => arrowShape(name),
  potion: potionShape,
  treasure: treasureShape,
  ring: ringShape,
  amulet: amuletShape,
  gloves: glovesShape,
  helmet: helmetShape,
  chest: chestShape,
  pants: pantsShape,
  boots: bootsShape,
  pick: (name) => pickShape(name),
  spear: (name) => spearShape(name),
  slag: slagShape,
  flute: fluteShape,
  ring_signet: (name, accent) => armorShape(name, 'ring_signet', accent),
  ring_wing: (name, accent) => armorShape(name, 'ring_wing', accent),
  ring_gem: (name, accent) => armorShape(name, 'ring_gem', accent),
  ring_vine: (name, accent) => armorShape(name, 'ring_vine', accent),
  necklace_plate: (name, accent) => armorShape(name, 'necklace_plate', accent),
  necklace_gem: (name, accent) => armorShape(name, 'necklace_gem', accent),
  gauntlet: (name, accent) => armorShape(name, 'gauntlet', accent),
  glove: (name, accent) => armorShape(name, 'glove', accent),
  helm: (name, accent) => armorShape(name, 'helm', accent),
  hood: (name, accent) => armorShape(name, 'hood', accent),
  plate: (name, accent) => armorShape(name, 'plate', accent),
  robe: (name, accent) => armorShape(name, 'robe', accent),
  greaves: (name, accent) => armorShape(name, 'greaves', accent),
  wrap: (name, accent) => armorShape(name, 'wrap', accent),
  ironboots: (name, accent) => armorShape(name, 'ironboots', accent),
  softboots: (name, accent) => armorShape(name, 'softboots', accent),
};

/* ------------------------------------------------------------------------ *
 * 六档品质剑：按物品 id 直接索引，不引入「品质 → 造型」映射层。
 * 1px 单位、z 三格厚，与 GLB 主角同精度；造型逐档递进（刃长/刃宽/护手/
 * 刃缘/配重/垂饰），高等级加翼、符文、宝石、锯齿、尖刺。
 * ------------------------------------------------------------------------ */
const SW = {
  steelDark: '#374553',
  steel: '#506070',
  steelMid: '#6e8092',
  steelLight: '#93a6b6',
  steelHi: '#beccda',
  ice: '#e1ecf6',
  leatherDark: '#422c1a',
  leather: '#7a4a26',
  leatherLight: '#9e683a',
  gold: '#e8b84b',
  goldDark: '#b48c32',
  green: '#4ade80',
  blue: '#5b9dff',
  purple: '#c084fc',
  orange: '#fb923c',
} as const;

interface SwordTier {
  readonly id: string;
  readonly blade: number;
  readonly base: number;
  readonly guard: number;
  readonly grip: number;
  readonly accent: string | null;
  readonly rivets: boolean;
  readonly runes: number;
  readonly gem: boolean;
  readonly wings: number;
  readonly serrated: boolean;
  readonly guards: number;
  readonly tassel: number;
  readonly spikes: boolean;
}

const SWORD_TIERS: readonly SwordTier[] = [
  { id: '10001', blade: 16, base: 2, guard: 5, grip: 6, accent: null,
    rivets: false, runes: 0, gem: false, wings: 0, serrated: false, guards: 1, tassel: 0, spikes: false },
  { id: '10002', blade: 22, base: 2, guard: 7, grip: 7, accent: SW.green,
    rivets: true, runes: 0, gem: false, wings: 0, serrated: false, guards: 1, tassel: 0, spikes: false },
  { id: '10003', blade: 26, base: 3, guard: 9, grip: 8, accent: SW.blue,
    rivets: true, runes: 3, gem: true, wings: 0, serrated: false, guards: 2, tassel: 0, spikes: false },
  { id: '10004', blade: 30, base: 3, guard: 11, grip: 8, accent: SW.purple,
    rivets: true, runes: 3, gem: true, wings: 3, serrated: false, guards: 2, tassel: 1, spikes: false },
  { id: '10005', blade: 34, base: 4, guard: 13, grip: 9, accent: SW.orange,
    rivets: true, runes: 5, gem: true, wings: 4, serrated: true, guards: 3, tassel: 2, spikes: false },
  { id: '10006', blade: 38, base: 4, guard: 15, grip: 10, accent: SW.ice,
    rivets: true, runes: 7, gem: true, wings: 5, serrated: true, guards: 3, tassel: 3, spikes: true },
];

function swordTier(name: string, t: SwordTier): VoxelModel {
  const b = new Builder(name, 1);
  const box = (x: number, y: number, z: number, w: number, h: number, d: number, c: string): void => {
    b.box(x, y, z, w, h, d, c);
  };
  const a = t.accent;
  const hg = Math.floor(t.guard / 2);
  const dark = t.id === '10006' ? SW.goldDark : (t.id === '10001' ? SW.leatherLight : SW.steelMid);

  box(-1, 0, -1, 3, 2, 3, dark);                       // pommel
  for (let y = 2; y < 2 + t.grip; y += 1) {
    box(-1, y, -1, 3, 1, 3, SW.leatherDark);
    if (y % 2 === 0) box(-1, y, 1, 3, 1, 1, SW.leather);  // wrapping
  }
  const gy = 2 + t.grip;

  for (let g = 0; g < t.guards; g += 1) {                // tier-dependent guards
    const y = gy + g * 2;
    const spread = hg - g;
    box(-spread, y, -1, spread * 2 + 1, 1, 3, SW.steelDark);
    box(-spread, y, 1, spread * 2 + 1, 1, 1, SW.steelMid);
  }
  for (let w = 1; w <= t.wings; w += 1) {                // stepped wing flare
    for (const s of [-1, 1] as const) {
      const x = s * (hg + w);
      box(x, gy + w, -1, 1, 1, 3, t.id === '10006' ? SW.goldDark : SW.steelMid);
      if (w === t.wings && a !== null) box(x, gy + w + 1, 0, 1, 1, 2, a);
    }
  }
  if (t.rivets) {
    for (const s of [-1, 1] as const) box(s * hg, gy, -1, 1, 1, 3, a ?? SW.gold);
  }
  if (t.gem && a !== null) {
    box(-2, gy - 1, -1, 5, 4, 3, SW.steelDark);
    box(-1, gy, 1, 3, 2, 1, a);
    box(0, gy, 2, 1, 2, 1, t.id === '10006' ? SW.ice : a);
  }

  const by = gy + t.guards * 2 + 1;
  for (let i = 0; i < t.blade; i += 1) {
    const y = by + i;
    const k = i / Math.max(1, t.blade - 1);
    const w = k < 0.74 ? t.base
      : Math.max(1, Math.round(t.base - (t.base - 1) * (k - 0.74) / 0.26));
    for (let x = -w; x <= w; x += 1) {
      for (const z of [-1, 0, 1] as const) {
        let c: string = z === 1 ? (Math.abs(x) === w ? SW.steelLight : SW.steel)
          : z === -1 ? SW.steelDark : SW.steelMid;
        if (x === 0 && z !== -1) c = SW.steelDark;       // fuller
        if (Math.abs(x) === w && z === 1) c = t.id === '10006' ? SW.ice : SW.steelHi;
        box(x, y, z, 1, 1, 1, c);
      }
    }
    if (t.serrated && i % 3 === 1 && k < 0.8) {
      for (const s of [-1, 1] as const) box(s * (w + 1), y, 0, 1, 1, 2, a ?? SW.steelLight);
    }
  }
  box(0, by + t.blade, 0, 1, 2, 2, t.id === '10006' ? SW.ice : SW.steelHi);

  if (t.runes > 0 && a !== null) {
    const step = Math.floor(t.blade / (t.runes + 1));
    for (let k = 1; k <= t.runes; k += 1) {
      const y = by + k * step;
      box(-1, y, 2, 1, 1, 1, a);
      box(0, y + 1, 2, 1, 1, 1, a);
      box(1, y, 2, 1, 1, 1, a);
    }
  }
  if (t.spikes) {
    for (const s of [-1, 1] as const) {
      box(s * (t.base + 2), by + 1, -1, 1, 3, 3, SW.goldDark);
      box(s * (t.base + 3), by + 3, 0, 1, 2, 2, SW.ice);
    }
  }
  for (let k = 0; k < t.tassel; k += 1) {
    box(-1, -2 - k, 0, 3, 1, 2, a ?? SW.gold);
  }
  return b.model();
}

/** 物品 id → 剑模型（10001 阿提卡铁剑 … 10006 提丰之牙）。 */
export const SWORD_BY_ID: Readonly<Record<string, VoxelModel>> = Object.freeze(
  Object.fromEntries(SWORD_TIERS.map((t) => [t.id, swordTier(`sword-${t.id}`, t)])),
);

export function swordModelById(id: string): VoxelModel | null {
  return SWORD_BY_ID[id] ?? null;
}

/* ------------------------------------------------------------------------ *
 * 六档品质弓（20001..20006）与法杖（60001..60006）：和六档剑同一条口径 ——
 * 物品 id 直接索引、1px 原生格、z 三格厚、造型逐档递进，而不是「一个形状
 * 换个品质色」。弓靠「直弦 + 外凸弓臂 + 中部握把」的剪影，法杖靠「细杆 +
 * 一个大头」的剪影；两者的高阶饰件与剑同源（护翼 / 符文 / 宝石 / 锯齿 /
 * 尖刺 / 垂饰），一眼看得出是同一套美术里的三把武器。
 * 旧 4px 的 bowShape / staffShape 保留给骷髅弓手、骷髅法师与旧 art key。
 * ------------------------------------------------------------------------ */
interface WeaponTier {
  readonly id: string;
  /** 弓臂 / 杖杆的主长度（1px 格）。 */
  readonly span: number;
  /** 弓臂外凸幅度 / 法杖顶端球宽。 */
  readonly heft: number;
  /** 握把皮革段长度。 */
  readonly grip: number;
  readonly accent: string | null;
  /** 铁箍（杖）/ 弓弰包铜（弓）的道数。 */
  readonly rings: number;
  readonly runes: number;
  readonly gem: boolean;
  readonly wings: number;
  readonly serrated: boolean;
  readonly tassel: number;
  readonly spikes: boolean;
}

const BOW_TIERS: readonly WeaponTier[] = [
  { id: '20001', span: 22, heft: 2, grip: 4, accent: null,
    rings: 0, runes: 0, gem: false, wings: 0, serrated: false, tassel: 0, spikes: false },
  { id: '20002', span: 26, heft: 3, grip: 5, accent: SW.green,
    rings: 1, runes: 0, gem: false, wings: 0, serrated: false, tassel: 0, spikes: false },
  { id: '20003', span: 30, heft: 3, grip: 6, accent: SW.blue,
    rings: 2, runes: 3, gem: true, wings: 0, serrated: false, tassel: 0, spikes: false },
  { id: '20004', span: 34, heft: 4, grip: 7, accent: SW.purple,
    rings: 2, runes: 3, gem: true, wings: 2, serrated: false, tassel: 1, spikes: false },
  { id: '20005', span: 38, heft: 5, grip: 8, accent: SW.orange,
    rings: 3, runes: 5, gem: true, wings: 3, serrated: true, tassel: 2, spikes: false },
  { id: '20006', span: 42, heft: 6, grip: 9, accent: SW.ice,
    rings: 3, runes: 7, gem: true, wings: 4, serrated: true, tassel: 3, spikes: true },
];

const STAFF_TIERS: readonly WeaponTier[] = [
  { id: '60001', span: 26, heft: 3, grip: 4, accent: null,
    rings: 1, runes: 0, gem: false, wings: 0, serrated: false, tassel: 0, spikes: false },
  { id: '60002', span: 30, heft: 3, grip: 5, accent: SW.green,
    rings: 2, runes: 0, gem: true, wings: 0, serrated: false, tassel: 0, spikes: false },
  { id: '60003', span: 34, heft: 5, grip: 6, accent: SW.blue,
    rings: 2, runes: 3, gem: true, wings: 0, serrated: false, tassel: 1, spikes: false },
  { id: '60004', span: 38, heft: 5, grip: 7, accent: SW.purple,
    rings: 3, runes: 3, gem: true, wings: 2, serrated: true, tassel: 1, spikes: false },
  { id: '60005', span: 42, heft: 7, grip: 8, accent: SW.orange,
    rings: 4, runes: 5, gem: true, wings: 3, serrated: true, tassel: 2, spikes: true },
  { id: '60006', span: 46, heft: 7, grip: 9, accent: SW.ice,
    rings: 4, runes: 7, gem: true, wings: 4, serrated: true, tassel: 3, spikes: true },
];

/** 一格的三面分色：z=-1 暗面 / 0 中间 / 1 近面，与六档剑的刃同一套读法。 */
function depthCell(
  b: Builder, x: number, y: number, mid: string, hi: string, dark: string,
): void {
  b.box(x, y, -1, 1, 1, 1, dark);
  b.box(x, y, 0, 1, 1, 1, mid);
  b.box(x, y, 1, 1, 1, 1, hi);
}

/** 两端靠弦、中部外凸最远：整数三角波，不用超越函数，构建期即定稿。 */
function bowArch(k: number, curve: number): number {
  return 1 + Math.round(curve * (1 - Math.abs(2 * k - 1)));
}

function bowTier(name: string, t: WeaponTier): VoxelModel {
  const b = new Builder(name, 1);
  const a = t.accent;
  const n = t.span;
  const wood = SW.leather;
  const woodHi = SW.leatherLight;
  const woodDark = SW.leatherDark;
  const string = t.id === '20006' ? SW.ice : SW.steelHi;
  // 弦：一条竖直列，永远 x=0；弓臂外凸的方向就是「远离弦」的方向。
  for (let y = 0; y < n; y += 1) b.box(0, y, 1, 1, 1, 1, string);
  // 弓臂：逐 y 一层，三面分色；高阶加厚成一列两格，读得出压层角弓。
  for (let i = 0; i < n; i += 1) {
    const k = i / Math.max(1, n - 1);
    const x = bowArch(k, t.heft);
    depthCell(b, x, i, wood, woodHi, woodDark);
    if (t.serrated && i % 3 === 1 && k > 0.15 && k < 0.85) {
      depthCell(b, x + 1, i, SW.steelMid, SW.steelLight, SW.steelDark);
    }
  }
  // 两端弓弰：各一条短横，把弦「扣」在弓臂上，否则读成两根并排的棍。
  for (const y of [0, n - 1]) {
    b.box(0, y, 0, 2, 1, 2, SW.steelDark);
    b.box(0, y, 1, 2, 1, 1, a ?? SW.steelHi);
  }
  for (let r = 0; r < t.rings; r += 1) {
    const y = Math.floor(n * (r + 1) / (t.rings + 1));
    const x = bowArch(y / Math.max(1, n - 1), t.heft);
    b.box(x, y, 1, 1, 1, 1, SW.goldDark);
    b.box(x, y, 2, 1, 1, 1, a ?? SW.gold);
  }
  // 握把：弓臂内侧一段皮革，和弦分开（手握的位置就是这里）。
  const mid = Math.floor(n / 2);
  for (let y = mid - Math.floor(t.grip / 2); y < mid + Math.ceil(t.grip / 2); y += 1) {
    const x = bowArch(y / Math.max(1, n - 1), t.heft) - 1;
    depthCell(b, x, y, SW.leatherDark, SW.leather, SW.leatherDark);
    if (y % 2 === 0 && a !== null) b.box(x, y, 2, 1, 1, 1, a);
  }
  if (t.gem && a !== null) {
    b.box(bowArch(0.5, t.heft), mid + Math.ceil(t.grip / 2) + 1, 2, 1, 2, 1, a);
    b.box(bowArch(0.5, t.heft), mid + Math.ceil(t.grip / 2) + 2, 3, 1, 1, 1, shade(a, 1.5));
  }
  for (let w = 1; w <= t.wings; w += 1) {
    // 阶梯护翼只在弓背外扩，不挡住弦的剪影。
    const x = bowArch(0.5, t.heft) + 1 + w;
    b.box(x, mid + w, -1, 1, 1, 3, SW.steelDark);
    b.box(x, mid + w, 1, 1, 1, 1, a ?? SW.steelMid);
    if (w === t.wings && a !== null) b.box(x, mid + w + 1, 2, 1, 1, 1, a);
  }
  if (t.runes > 0 && a !== null) {
    const step = Math.floor(n / (t.runes + 1));
    for (let k = 1; k <= t.runes; k += 1) {
      const y = k * step;
      b.box(bowArch(y / Math.max(1, n - 1), t.heft), y, 2, 1, 1, 1, a);
    }
  }
  if (t.spikes) {
    for (const y of [1, n - 2]) {
      const x = bowArch(y / Math.max(1, n - 1), t.heft);
      b.box(x + 1, y, 0, 2, 1, 2, SW.goldDark);
      b.box(x + 2, y + 1, 1, 1, 2, 1, SW.ice);
    }
  }
  for (let k = 0; k < t.tassel; k += 1) {
    b.box(1, -1 - k, 0, 2, 1, 2, a ?? SW.leather);
  }
  return { ...b.model(), gripOffset: mid };
}

function staffTier(name: string, t: WeaponTier): VoxelModel {
  const b = new Builder(name, 1);
  const a = t.accent;
  // 白档也留一颗青色法力球：沿用 staff:gem 的识别色，别把法杖读成棍子。
  const orb = a ?? C.gem;
  const n = t.span;
  const head = t.heft;
  const half = Math.floor(head / 2);
  // 杆：一格宽、三面分色，长度逐档递进。
  for (let y = 0; y < n; y += 1) {
    depthCell(b, 0, y, SW.leather, SW.leatherLight, SW.leatherDark);
  }
  // 握把皮革段 + 铁箍：箍是横向的，和细杆拉开粗细对比。
  for (let y = 0; y < t.grip; y += 1) {
    depthCell(b, 0, y, SW.leatherDark, SW.leather, SW.leatherDark);
  }
  for (let r = 0; r < t.rings; r += 1) {
    const y = Math.floor(n * (r + 1) / (t.rings + 1));
    b.box(-1, y, 0, 3, 1, 3, SW.steelDark);
    b.box(-1, y, 2, 3, 1, 1, a ?? SW.steelMid);
  }
  // 托架：一格宽的杆顶一颗三格以上的球，没有过渡会读成「球浮在杆旁边」。
  b.box(-half - 1, n, 0, head + 2, 1, 3, SW.steelDark);
  b.box(-half, n, 2, head, 1, 1, a ?? SW.steelMid);
  for (let x = -half; x <= half; x += 1) {
    for (let y = n + 1; y <= n + 3; y += 1) {
      depthCell(b, x, y, orb, shade(orb, 1.35), shade(orb, 0.7));
    }
  }
  b.box(0, n + 4, 1, 1, 1, 1, shade(orb, 1.6));
  if (t.gem && a !== null) {
    b.box(0, n + 2, 2, 1, 1, 1, shade(a, 1.7));
  }
  if (t.serrated) {
    // 双蛇 / 缠枝：沿杆交替左右各一格，高阶才有的粗杆读法。
    for (let y = t.grip + 2; y < n - 2; y += 3) {
      b.box(y % 2 === 0 ? -1 : 1, y, 1, 1, 1, 1, a ?? SW.gold);
      b.box(y % 2 === 0 ? -1 : 1, y + 1, 1, 1, 1, 1, shade(orb, 1.3));
    }
  }
  for (let w = 1; w <= t.wings; w += 1) {
    for (const s of [-1, 1] as const) {
      const x = s * (half + w);
      b.box(x, n - w, 0, 1, 1, 3, SW.goldDark);
      if (w === t.wings && a !== null) b.box(x, n - w + 1, 2, 1, 1, 1, a);
    }
  }
  if (t.runes > 0 && a !== null) {
    const step = Math.floor(n / (t.runes + 1));
    for (let k = 1; k <= t.runes; k += 1) {
      const y = k * step;
      b.box(-1, y, 2, 1, 1, 1, a);
      b.box(1, y + 1, 2, 1, 1, 1, a);
    }
  }
  if (t.spikes) {
    for (const s of [-1, 1] as const) {
      b.box(s * (half + 1), n + 1, 0, 1, 3, 3, SW.goldDark);
      b.box(s * (half + 2), n + 3, 1, 1, 2, 1, SW.ice);
    }
  }
  for (let k = 0; k < t.tassel; k += 1) {
    b.box(-1, -1 - k, 0, 3, 1, 2, a ?? SW.leather);
  }
  return { ...b.model(), gripOffset: Math.floor(t.grip / 2) };
}

/** 物品 id → 弓模型（20001 克里特角弓 … 20006 摩伊拉断弦弓）。 */
export const BOW_BY_ID: Readonly<Record<string, VoxelModel>> = Object.freeze(
  Object.fromEntries(BOW_TIERS.map((t) => [t.id, bowTier(`bow-${t.id}`, t)])),
);

/** 物品 id → 法杖模型（60001 橄榄木杖 … 60006 卡俄斯原初之杖）。 */
export const STAFF_BY_ID: Readonly<Record<string, VoxelModel>> = Object.freeze(
  Object.fromEntries(STAFF_TIERS.map((t) => [t.id, staffTier(`staff-${t.id}`, t)])),
);

/** 三类武器共用的 id 索引表：itemModel 与绘制层识别都读这一份。 */
export const WEAPON_ART_BY_ID: Readonly<Record<string, VoxelModel>> = Object.freeze({
  ...SWORD_BY_ID, ...BOW_BY_ID, ...STAFF_BY_ID,
});

export function artModelById(id: string): VoxelModel | null {
  return WEAPON_ART_BY_ID[id] ?? null;
}

/**
 * 美术键 → 骨骼种类：三类六档武器的 art 就是物品 id，旧 `shape:accent` 键
 * 看形状前缀。绘制层只认这一份分派，避免「一个按 id 前缀、一个按 art 前缀」。
 */
export function weaponKindOfArt(key: string): WeaponKind {
  if (BOW_BY_ID[key] !== undefined || key.startsWith('bow')) return 'bow';
  if (STAFF_BY_ID[key] !== undefined || key.startsWith('staff')) return 'staff';
  return 'sword';
}

/** 骨骼 / 美术种类 → 持握方位 φ，与 weaponBehind 的遮挡判据同源。 */
const PHI_OF_KIND: Readonly<Record<WeaponKind, number>> = Object.freeze({
  sword: GRIP_PHI.sword,
  bow: GRIP_PHI.bow,
  staff: GRIP_PHI.staff,
  bare: GRIP_PHI.sword,
});

export function gripPhiOfKind(kind: WeaponKind): number {
  return PHI_OF_KIND[kind];
}

const itemCache = new Map<string, VoxelModel>();

/**
 * Item art by id (six swords / six bows / six staves) or `"shape:accent"`
 * (legacy bow/staff/armour...). Memoised, because every caller -- hand, drop,
 * HUD slot, bag cell -- asks for the same handful of keys and each one must
 * bake exactly once.
 */
export function itemModel(key: string): VoxelModel {
  // 三类六档武器按物品 id 直接索引，优先于 shape:accent 工厂。
  const byId = WEAPON_ART_BY_ID[key];
  if (byId !== undefined) return byId;
  const hit = itemCache.get(key);
  if (hit !== undefined) return hit;
  const [shape, accent] = key.split(':') as [string, string | undefined];
  const factory = SHAPES[shape as ItemShape];
  // 未知 shape（含旧 blade:/greatsword: key）一律落到新白剑，不再有旧模型。
  if (factory === undefined) return SWORD_BY_ID['10001']!;
  const model = factory(`item-${shape}-${accent ?? 'steel'}`, ACCENTS[accent ?? 'steel'] ?? C.steel);
  itemCache.set(key, model);
  return model;
}

/* ------------------------------------------------- 可破坏物（设计 10.5） */

/**
 * 三档可破坏物：木箱 / 铜箱 / 舍利匣。
 *
 * 和别的模型同一条规矩：一格一个 4px 方块、`z` 只允许 0、没有渐变。
 * 三档靠**颜色与饰件**区分，不靠尺寸：木箱是棕色板条箱，铜箱加铜箍与锁，
 * 舍利匣是深色石匣 + 金色包角 + 一颗青色宝珠 —— 远看也要一眼分得出价值。
 * 尺寸 12×11 格（48×44px），正好塞进 `destructibles.ts` 的点击盒。
 */
function crateModel(
  name: string, body: string, bodyHi: string, dark: string, band: string, glow?: string,
): VoxelModel {
  const b = new Builder(name, 4);
  b.box(-6, 0, 0, 12, 10, 1, body);
  // 顶面（亮）与左右立边（暗）：立方体读法的最小一套。
  b.box(-6, 9, 0, 12, 1, 1, bodyHi);
  b.box(-6, 0, 0, 1, 10, 1, dark);
  b.box(5, 0, 0, 1, 10, 1, dark);
  // 横箍
  b.box(-6, 3, 0, 12, 1, 1, band);
  b.box(-6, 6, 0, 12, 1, 1, band);
  if (glow !== undefined) {
    // 宝珠：匣子正中的一点亮色，也是「这东西值钱」的唯一提示。
    b.box(-2, 4, 0, 4, 3, 1, glow);
    b.box(-1, 5, 0, 2, 1, 1, bodyHi);
  }
  return b.model();
}

/** 技能栏 / 掉落 / 场景共用的可破坏物模型表，键 = `destructible.xlsx::id`。 */
export const DESTRUCTIBLE_MODELS: Readonly<Record<string, VoxelModel>> = Object.freeze({
  crate: crateModel('crate', C.wood, '#b07a3f', '#5c3a18', '#6b3f0e'),
  coffer: crateModel('coffer', '#9a6a2f', C.gold, '#5a3a12', C.goldDark),
  reliquary: crateModel('reliquary', '#3b4a5c', C.steel, '#1a2432', C.gold, C.gem),
});

/** 未知 kind 返回 null：绘制层画个占位方块，而不是借别人的模型。 */
export function destructibleModel(kind: string): VoxelModel | null {
  return DESTRUCTIBLE_MODELS[kind] ?? null;
}

export const MODELS: Record<string, VoxelModel> = {
  corpse: CORPSE,
  knightDown: KNIGHT_DOWN,
  sword: itemModel('10001'),
  swordGold: itemModel('10005'),
  greatsword: itemModel('10006'),
  bow: itemModel('bow:steel'),
  portalClosed: PORTAL_FRAME,
};

/* -------------------------------------------------------- skill bar icons */

/**
 * 技能图标：也是体素模型，不是图标字体 / 文字。
 *
 * 规则和其它模型完全一样（一格一个方块、`z` 只允许 0、禁用渐变与圆角），
 * 尺寸控制在 11×6 格以内，正好塞进 HUD 的 44px 技能格。技能与图标的对应
 * 关系由 `assets/combat/skills.ts::SkillDef.icon` 决定 —— 新增技能必须同时
 * 在这里登记一个模型，`skills.test.ts` 会断言这件事。
 */

/* ---------------------------------------------------------------- 霜序五图标
 * 2026-12-05，规格见 docs/design/forgeax-霜序线技能美术规格.md §7。
 * 五个剪影两两不同（细剑气 / 横墙 / 环中剑 / 宽推进条 / 竖劈碎壳），
 * 全部 ≤11×6 格、纯色块、只用既有 C 色板，不新造色号。
 */
/** 霜刃：前粗后尖的单侧刃，尖端分叉。 */
function skillFrostDust(): VoxelModel {
  const b = new Builder('skill-frost-dust', 4);
  b.box(-4, 2, 0, 5, 1, 1, C.gem);
  b.box(-2, 3, 0, 6, 1, 1, C.glow);
  b.box(3, 4, 0, 2, 1, 1, C.steelHi);
  b.box(4, 1, 0, 2, 1, 1, C.glow);
  b.box(-4, 1, 0, 1, 1, 1, C.armorDark);
  return b.model();
}
/** 霜封大地：矮宽横墙 + 三个垛口。 */
function skillFrostField(): VoxelModel {
  const b = new Builder('skill-frost-field', 4);
  b.box(-5, 0, 0, 11, 2, 1, C.gem);
  b.box(-5, 2, 0, 11, 1, 1, C.glow);
  for (const x of [-4, 0, 4]) b.box(x, 3, 0, 2, 2, 1, C.steelHi);
  return b.model();
}
/** 旋转：正圆 8 段环 + 中心斜剑。 */
function skillFrostSpin(): VoxelModel {
  const b = new Builder('skill-frost-spin', 4);
  for (const [x, y] of [[-4, 1], [-3, 3], [0, 4], [3, 3], [4, 1], [3, -1], [0, -2], [-3, -1]]) {
    b.box(x, y, 0, 1, 1, 1, C.glow);
  }
  b.box(-1, 0, 0, 2, 3, 1, C.steelHi);
  b.box(1, 3, 0, 1, 2, 1, C.gem);
  return b.model();
}
/** 万物霜寂：宽横条 + 前方三个推进箭头。 */
function skillIceFront(): VoxelModel {
  const b = new Builder('skill-ice-front', 4);
  b.box(-5, 1, 0, 8, 3, 1, C.gem);
  b.box(-5, 4, 0, 8, 1, 1, C.glow);
  for (const y of [0, 2, 4]) b.box(3 + (y === 2 ? 1 : 0), y, 0, 2, 1, 1, C.steelHi);
  return b.model();
}
/** 霜锋秘仪：竖剑下劈 + 底部碎霜壳。 */
function skillFrostVerdict(): VoxelModel {
  const b = new Builder('skill-frost-verdict', 4);
  b.box(0, 2, 0, 2, 4, 1, C.steelHi);
  b.box(-1, 1, 0, 4, 1, 1, C.glow);
  for (const [x, y] of [[-4, 0], [-2, -1], [1, -1], [4, 0]]) b.box(x, y, 0, 1, 1, 1, C.gem);
  return b.model();
}

/* ------------------------------------------------------------ 神行五图标
 * 规格 docs/design/forgeax-神行线技能美术规格.md §7：五个剪影两两不同，
 * 五条剪影两两不同，也不与其它线换皮。青绿四档取文档 §2.2（不新造色号）。
 */
const ATH_ICON = ['#134e4a', '#0f766e', '#a7f3d0', '#ecfdf5'] as const;
/** 疾行：单向箭头 + 身后 3 段递减残影 + 起点 L 锚点。 */
function skillQuickStep(): VoxelModel {
  const b = new Builder('skill-quick-step', 4);
  b.box(2, 2, 0, 5, 2, 1, ATH_ICON[2]);
  b.box(6, 1, 0, 3, 1, 1, ATH_ICON[3]);
  b.box(6, 4, 0, 3, 1, 1, ATH_ICON[3]);
  for (let i = 0; i < 3; i += 1) b.box(-4 + i * 2, 2 + (i % 2), 0, 2, 2, 1, ATH_ICON[1]);
  b.box(-5, 0, 0, 1, 2, 1, ATH_ICON[0]);
  b.box(-5, 0, 0, 3, 1, 1, ATH_ICON[0]);
  return b.model();
}
/** 疾行·回程：反向箭头指向起点的 L 锚点，与疾行的单向箭头残影明显不同。 */
function skillQuickStepReturn(): VoxelModel {
  const b = new Builder('skill-quick-step-return', 4);
  b.box(-2, 2, 0, 6, 2, 1, ATH_ICON[2]);
  b.box(-5, 1, 0, 3, 1, 1, ATH_ICON[3]);
  b.box(-5, 4, 0, 3, 1, 1, ATH_ICON[3]);
  for (let i = 0; i < 2; i += 1) b.box(3 + i * 2, 0, 0, 2, 2, 1, ATH_ICON[1]);
  // 起点锚点：4 个 L 角标缩成一格图标里的两笔
  b.box(4, -1, 0, 4, 1, 1, ATH_ICON[3]);
  b.box(7, -1, 0, 1, 3, 1, ATH_ICON[3]);
  return b.model();
}
/** 风隙：向外 8 向短箭头 + 中间 1 条竖缝（放射裂口、无墙）。 */
function skillRift(): VoxelModel {
  const b = new Builder('skill-rift', 4);
  b.box(0, -1, 0, 1, 8, 1, ATH_ICON[2]);
  for (const [x, y] of [[-4, 3], [3, 3], [-4, 0], [3, 0], [-2, 5], [1, 5], [-2, -2], [1, -2]]) {
    b.box(x, y, 0, 2, 1, 1, ATH_ICON[3]);
  }
  return b.model();
}
/** 信使疾影：单条拖链 + 前端被带的小方块，不画第二根链。 */
function skillWingedStep(): VoxelModel {
  const b = new Builder('skill-winged-step', 4);
  for (let i = 0; i < 4; i += 1) b.box(-4 + i * 2, 2 + (i % 2), 0, 2, 2, 1, ATH_ICON[1]);
  b.box(4, 1, 0, 3, 3, 1, ATH_ICON[3]);
  b.box(-5, 1, 0, 2, 2, 1, ATH_ICON[0]);
  return b.model();
}
/** 神锋裁决：正圆 8 段环 + 圆心 1 记竖刃。 */
function skillAthenaVerdict(): VoxelModel {
  const b = new Builder('skill-athena-verdict', 4);
  for (const [x, y] of [[-4, 1], [-3, 3], [0, 4], [3, 3], [4, 1], [3, -1], [0, -2], [-3, -1]]) {
    b.box(x, y, 0, 1, 1, 1, ATH_ICON[2]);
  }
  b.box(0, 0, 0, 1, 4, 1, ATH_ICON[3]);
  b.box(-1, 3, 0, 3, 1, 1, ATH_ICON[1]);
  return b.model();
}
/** 双蛇疾影：两条交叉 S 形链 + 两端小方块，无箭头。 */
function skillAthenaSwap(): VoxelModel {
  const b = new Builder('skill-athena-swap', 4);
  for (let i = 0; i < 5; i += 1) {
    b.box(-4 + i * 2, 1 + (i % 3), 0, 2, 1, 1, ATH_ICON[1]);
    b.box(-4 + i * 2, 4 - (i % 3), 0, 2, 1, 1, ATH_ICON[2]);
  }
  b.box(-5, 1, 0, 2, 2, 1, ATH_ICON[3]);
  b.box(5, 3, 0, 2, 2, 1, ATH_ICON[3]);
  return b.model();
}

/* ------------------------------------------------------------ 双曜五图标
 * 绿色四档取 ZONE_PALETTES.apollo（零新色号），≤11×6 格，剪影两两不同。
 */
const APO_ICON = ['#14532d', '#166534', '#4ade80', '#bbf7d0'] as const;
/** 日矢：单支长箭，箭杆 + 三角箭头 + V 形尾羽。 */
function skillSunArrow(): VoxelModel {
  const b = new Builder('skill-sun-arrow', 4);
  b.box(-3, 2, 0, 9, 2, 1, APO_ICON[2]);
  b.box(5, 0, 0, 3, 1, 1, APO_ICON[3]);
  b.box(5, 5, 0, 3, 1, 1, APO_ICON[3]);
  b.box(6, 1, 0, 2, 4, 1, APO_ICON[3]);
  b.box(-5, 0, 0, 2, 2, 1, APO_ICON[1]);
  b.box(-5, 4, 0, 2, 2, 1, APO_ICON[1]);
  return b.model();
}
/** 瘟疫银箭：三支并列箭 + 3 颗毒雾粒。 */
function skillPlagueArrow(): VoxelModel {
  const b = new Builder('skill-plague-arrow', 4);
  for (const y of [0, 2, 4]) b.box(-3, y, 0, 8, 1, 1, y === 2 ? APO_ICON[3] : APO_ICON[2]);
  for (const y of [0, 2, 4]) b.box(5, y, 0, 2, 1, 1, APO_ICON[3]);
  b.box(-5, 1, 0, 2, 1, 1, APO_ICON[1]);
  b.box(-5, 3, 0, 2, 1, 1, APO_ICON[1]);
  for (const [x, y] of [[1, 5], [3, -1], [-2, -1]]) b.box(x, y, 0, 1, 1, 1, APO_ICON[1]);
  return b.model();
}
/** 月华穿云：月牙缺口 + 一支贯穿箭。 */
function skillMoonPiercer(): VoxelModel {
  const b = new Builder('skill-moon-piercer', 4);
  for (const [x, y] of [[-4, 1], [-3, 3], [-1, 4], [1, 3], [1, 1], [-1, -1], [-3, -1]]) {
    b.box(x, y, 0, 1, 1, 1, APO_ICON[2]);
  }
  b.box(-2, 2, 0, 8, 1, 1, APO_ICON[3]);
  b.box(5, 1, 0, 2, 3, 1, APO_ICON[3]);
  return b.model();
}
/** 日轮疫雨：正圆 8 段环 + 圆内 4 支下坠箭 + 中心亮芯。 */
function skillApolloRain(): VoxelModel {
  const b = new Builder('skill-apollo-rain', 4);
  for (const [x, y] of [[-4, 1], [-3, 3], [0, 4], [3, 3], [4, 1], [3, -1], [0, -2], [-3, -1]]) {
    b.box(x, y, 0, 1, 1, 1, APO_ICON[2]);
  }
  for (const [x, y] of [[-2, 2], [1, 2], [-1, 0], [2, 0]]) {
    b.box(x, y, 0, 1, 2, 1, APO_ICON[3]);
  }
  b.box(0, 1, 0, 2, 2, 1, APO_ICON[3]);
  return b.model();
}
/** 月狩穿云：月牙 + 单支追猎箭 + 2 颗星点，无圆域。 */
function skillApolloHunt(): VoxelModel {
  const b = new Builder('skill-apollo-hunt', 4);
  for (const [x, y] of [[-5, 0], [-4, 2], [-2, 4], [0, 4], [1, 2], [0, 0], [-2, -1]]) {
    b.box(x, y, 0, 1, 1, 1, APO_ICON[2]);
  }
  b.box(-1, 2, 0, 7, 1, 1, APO_ICON[3]);
  b.box(5, 1, 0, 2, 3, 1, APO_ICON[3]);
  b.box(3, 5, 0, 1, 1, 1, APO_ICON[1]);
  b.box(-4, -2, 0, 1, 1, 1, APO_ICON[1]);
  return b.model();
}

/**
 * 闪避：一个向右前倾的人形 + 身后两道残影（用户 2026-11-15 要求把闪避当小技能
 * 放进技能栏）。残影比本体暗一档，读起来是「刚从这里滚过去」。
 */
function skillDodge(): VoxelModel {
  const b = new Builder('skill-dodge', 4);
  // 本体（亮）
  b.box(1, 0, 0, 1, 2, 1, C.plate);
  b.box(0, 2, 0, 2, 2, 1, C.armorHi);
  b.box(0, 4, 0, 2, 1, 1, C.skin);
  b.box(2, 1, 0, 1, 1, 1, C.boot);
  // 残影（暗）
  b.box(-2, 0, 0, 1, 2, 1, C.armorDark);
  b.box(-3, 2, 0, 2, 2, 1, C.steel);
  b.box(-3, 4, 0, 1, 1, 1, C.armorDark);
  b.box(-5, 1, 0, 2, 1, 1, C.steel);
  return b.model();
}

/* ------------------------------------------------- 天威五技能图标（2026-12-01）
 * 规格 v2：按 v2.4 新机制重画 5 个独立剪影。
 * 与兵燹 5 / 沧溟 5 = 15 个剪影两两不撞；全部 ≤11×6 格。
 */

/** 引雷 · 雷印：闭合菱形 + 4 格倒计时刻度（不是射线）。 */
function skillZeusSeal(): VoxelModel {
  const b = new Builder('skill-zeus-seal', 4);
  b.box(-5, 0, 0, 11, 1, 1, C.plate);
  b.box(-4, 1, 0, 9, 1, 1, C.robeDark);
  b.box(0, 5, 0, 1, 1, 1, C.boltHi);
  b.box(-1, 4, 0, 3, 1, 1, C.bolt);
  b.box(0, 3, 0, 1, 1, 1, C.steelHi);
  b.box(-3, 2, 0, 1, 1, 1, C.boltHi);
  b.box(-1, 2, 0, 1, 1, 1, C.boltHi);
  b.box(1, 2, 0, 1, 1, 1, C.bolt);
  b.box(3, 2, 0, 1, 1, 1, C.robeDark);
  return b.model();
}

/** 天雷贯落 · 雷场：圆内尖角 Z 字折线电弧（无火苗、无气泡、无对称浪冠）。 */
function skillThunderField(): VoxelModel {
  const b = new Builder('skill-thunder-field', 4);
  b.box(-5, 0, 0, 11, 1, 1, C.plate);
  b.box(-4, 1, 0, 9, 1, 1, C.robeDark);
  b.box(-4, 2, 0, 3, 1, 1, C.bolt);
  b.box(-1, 3, 0, 3, 1, 1, C.boltHi);
  b.box(2, 4, 0, 3, 1, 1, C.bolt);
  b.box(-3, 4, 0, 1, 1, 1, C.steelHi);
  b.box(1, 2, 0, 1, 2, 1, C.steelHi);
  return b.model();
}

/** 神权敕令 · 雷契：双横杠印 + 右上追雷折线（与雷印菱形分开）。 */
function skillEdictContract(): VoxelModel {
  const b = new Builder('skill-edict-contract', 4);
  b.box(-5, 0, 0, 11, 1, 1, C.plate);
  b.box(-4, 1, 0, 9, 1, 1, C.robeDark);
  b.box(-3, 4, 0, 7, 1, 1, C.boltHi);
  b.box(-3, 2, 0, 7, 1, 1, C.bolt);
  b.box(0, 3, 0, 1, 1, 1, C.steelHi);
  b.box(2, 5, 0, 2, 1, 1, C.steelHi);
  b.box(4, 4, 0, 1, 1, 1, C.boltHi);
  b.box(5, 5, 0, 1, 1, 1, C.bolt);
  return b.model();
}

/** 诸神雷狱 · 雷幕：水平横帘 + 下方 3 个分散落点（不等距、落点=目标）。 */
function skillThunderCurtain(): VoxelModel {
  const b = new Builder('skill-thunder-curtain', 4);
  b.box(-5, 5, 0, 11, 1, 1, C.boltHi);
  b.box(-4, 4, 0, 9, 1, 1, C.bolt);
  b.box(-4, 3, 0, 1, 1, 1, C.steelHi);
  b.box(0, 2, 0, 1, 2, 1, C.steelHi);
  b.box(4, 3, 0, 1, 1, 1, C.steelHi);
  b.box(-4, 0, 0, 2, 1, 1, C.robeDark);
  b.box(-1, 0, 0, 2, 1, 1, C.robeDark);
  b.box(3, 0, 0, 2, 1, 1, C.robeDark);
  return b.model();
}

/** 天后威罚 · 拉拽：横向递减拖链 + 脚下 L 形锁扣（没有落锤的横砧）。 */
function skillHeraPull(): VoxelModel {
  const b = new Builder('skill-hera-pull', 4);
  b.box(-5, 0, 0, 11, 1, 1, C.plate);
  b.box(3, 3, 0, 2, 1, 1, C.bolt);
  b.box(0, 3, 0, 2, 1, 1, C.boltHi);
  b.box(-3, 3, 0, 2, 1, 1, C.bolt);
  b.box(-5, 4, 0, 1, 1, 1, C.steelHi);
  b.box(-4, 1, 0, 1, 2, 1, C.boltHi);
  b.box(-3, 1, 0, 2, 1, 1, C.boltHi);
  b.box(2, 1, 0, 2, 1, 1, C.boltHi);
  b.box(3, 1, 0, 1, 2, 1, C.boltHi);
  return b.model();
}

/* ---------------------------------------------- 兵燹五技能：独立图标（2026-11-29）
 * 规则见 docs/art-style.md §4：每个技能一个独立体素模型，形状先于颜色，
 * ≤11×6 格、整数格、只用 C 里的纯色，不许渐变 / 圆角 / 抗锯齿。
 * 五个轮廓必须两两不同：细矢 / 中空环 / 矮盆 / 高柱 / 落锤。
 */

/** 烬火弹：一支朝右飞的单发火矢（细长、尖头），和一片横着的火区分开。 */
function skillEmberBolt(): VoxelModel {
  const b = new Builder('skill-ember-bolt', 4);
  b.box(-5, 2, 0, 2, 1, 1, C.ember);
  b.box(-3, 1, 0, 1, 1, 1, C.ember);
  b.box(-3, 3, 0, 1, 1, 1, C.ember);
  b.box(-3, 2, 0, 5, 1, 1, C.fire);
  b.box(2, 2, 0, 2, 1, 1, C.fireHi);
  b.box(4, 2, 0, 1, 1, 1, C.goldHi);
  b.box(0, 1, 0, 2, 1, 1, C.fireHi);
  return b.model();
}

/** 烬火环：中空的闭合火环 —— 一眼看出是「以自身为圆心的一圈」，不是一发弹。 */
function skillEmberRing(): VoxelModel {
  const b = new Builder('skill-ember-ring', 4);
  b.box(-4, 0, 0, 9, 1, 1, C.ember);
  b.box(-4, 4, 0, 9, 1, 1, C.fire);
  b.box(-4, 1, 0, 1, 3, 1, C.fire);
  b.box(4, 1, 0, 1, 3, 1, C.fire);
  b.box(-2, 4, 0, 2, 1, 1, C.fireHi);
  b.box(1, 0, 0, 2, 1, 1, C.gold);
  b.box(-4, 2, 0, 1, 1, 1, C.fireHi);
  b.box(4, 2, 0, 1, 1, 1, C.fireHi);
  return b.model();
}

/** 熔炉爆炎：矮宽的地面火盆，三簇火苗 —— 读成「在地上铺一片」而不是打一发。 */
function skillForgeBurst(): VoxelModel {
  const b = new Builder('skill-forge-burst', 4);
  b.box(-5, 0, 0, 11, 1, 1, C.grip);
  b.box(-4, 1, 0, 9, 1, 1, C.ember);
  b.box(-3, 2, 0, 2, 2, 1, C.fire);
  b.box(0, 2, 0, 2, 3, 1, C.fireHi);
  b.box(3, 2, 0, 2, 2, 1, C.fire);
  b.box(0, 5, 0, 1, 1, 1, C.goldHi);
  b.box(-3, 4, 0, 1, 1, 1, C.gold);
  b.box(4, 4, 0, 1, 1, 1, C.gold);
  return b.model();
}

/** 不熄战神：高分段火柱，逐段收窄 —— 终极的「高」和普通的「矮」一眼分开。 */
function skillAresPillar(): VoxelModel {
  const b = new Builder('skill-ares-pillar', 4);
  b.box(-4, 0, 0, 9, 1, 1, C.ember);
  b.box(-3, 1, 0, 7, 1, 1, C.fire);
  b.box(-2, 2, 0, 5, 1, 1, C.fireHi);
  b.box(-1, 3, 0, 3, 1, 1, C.gold);
  b.box(0, 4, 0, 1, 2, 1, C.goldHi);
  b.box(-3, 1, 0, 1, 1, 1, C.gold);
  b.box(3, 1, 0, 1, 1, 1, C.gold);
  return b.model();
}

/** 天火铸炉：上宽下窄的落锤 / 砧 —— 读成「从天上砸下来」，和火柱的「向上长」相反。 */
function skillHephaestusHammer(): VoxelModel {
  const b = new Builder('skill-hephaestus-hammer', 4);
  b.box(-5, 4, 0, 11, 2, 1, C.iron);
  b.box(-4, 5, 0, 9, 1, 1, C.ember);
  b.box(-1, 1, 0, 3, 3, 1, C.steel);
  b.box(0, 2, 0, 1, 2, 1, C.steelHi);
  b.box(-3, 0, 0, 7, 1, 1, C.grip);
  b.box(2, 0, 0, 1, 1, 1, C.goldHi);
  return b.model();
}

/* ---------------------------------------------- 沧溟五技能：独立图标（2026-11-30）
 * 规格见 docs/design/forgeax-沧溟线技能美术规格.md §6。
 * 五个剪影：矮扇贝 / 宽浪墙 / 浅碗泡沫 / 高拱三叉浪冠 / 竖栅囚笼，
 * 与兵燹的细矢 / 中空环 / 矮火盆 / 高火柱 / 落锤也两两不撞。
 */

/** 潮拍：实心矮扇贝，三道渐短横浪（不闭合，区别于烬火环的中空环）。 */
function skillTideSplash(): VoxelModel {
  const b = new Builder('skill-tide-splash', 4);
  b.box(-5, 0, 0, 11, 1, 1, C.plate);
  b.box(-4, 1, 0, 9, 1, 1, C.armorDark);
  b.box(-3, 2, 0, 7, 1, 1, C.water);
  b.box(-2, 3, 0, 5, 1, 1, C.waterHi);
  b.box(0, 4, 0, 2, 1, 1, C.steelHi);
  return b.model();
}

/** 怒涛：横向宽浪墙 + 卷边箭头，宽高比 ≥3:1（区别于烬火弹的细矢）。 */
function skillSurgeWave(): VoxelModel {
  const b = new Builder('skill-surge-wave', 4);
  b.box(-5, 2, 0, 9, 2, 1, C.armorDark);
  b.box(-4, 3, 0, 8, 1, 1, C.water);
  b.box(-3, 4, 0, 5, 1, 1, C.waterHi);
  b.box(3, 3, 0, 3, 1, 1, C.waterHi);
  b.box(5, 2, 0, 1, 2, 1, C.steelHi);
  return b.model();
}

/** 海沫缚：浅碗 + 上浮三点泡沫（碗沿水平，区别于矮火盆的向上火苗）。 */
function skillFoamBind(): VoxelModel {
  const b = new Builder('skill-foam-bind', 4);
  b.box(-5, 0, 0, 11, 1, 1, C.plate);
  b.box(-4, 1, 0, 1, 2, 1, C.armorDark);
  b.box(4, 1, 0, 1, 2, 1, C.armorDark);
  b.box(-3, 1, 0, 7, 1, 1, C.water);
  b.box(-2, 3, 0, 1, 1, 1, C.waterHi);
  b.box(1, 4, 0, 1, 1, 1, C.steelHi);
  b.box(3, 3, 0, 1, 1, 1, C.waterHi);
  return b.model();
}

/** 怒海吞天：高拱浪冠，顶部三分叉外张（区别于高火柱的向上收窄）。 */
function skillTideDeluge(): VoxelModel {
  const b = new Builder('skill-tide-deluge', 4);
  b.box(-5, 0, 0, 11, 1, 1, C.plate);
  b.box(-4, 1, 0, 9, 1, 1, C.armorDark);
  b.box(-3, 2, 0, 7, 1, 1, C.water);
  b.box(-2, 3, 0, 5, 1, 1, C.waterHi);
  b.box(-3, 4, 0, 2, 2, 1, C.waterHi);
  b.box(0, 4, 0, 1, 3, 1, C.steelHi);
  b.box(2, 4, 0, 2, 2, 1, C.waterHi);
  return b.model();
}

/** 海沫囚笼：竖栅 + 顶盖 + 锁扣横杆（没有落锤的横砧）。 */
function skillFoamCage(): VoxelModel {
  const b = new Builder('skill-foam-cage', 4);
  b.box(-5, 5, 0, 11, 1, 1, C.plate);
  b.box(-4, 0, 0, 9, 1, 1, C.armorDark);
  b.box(-4, 1, 0, 1, 4, 1, C.water);
  b.box(-1, 1, 0, 1, 4, 1, C.waterHi);
  b.box(2, 1, 0, 1, 4, 1, C.water);
  b.box(4, 1, 0, 1, 4, 1, C.waterHi);
  b.box(-2, 3, 0, 5, 1, 1, C.steelHi);
  return b.model();
}

/** 技能 id → 体素图标。`skills.ts::SkillDef.icon` 就用这里的键。 */
export const SKILL_ICONS: Readonly<Record<string, VoxelModel>> = Object.freeze({
  // 兵燹五技能：各自独立轮廓。
  ember_bolt: skillEmberBolt(),
  harvest_gift: skillEmberRing(),
  forge_burst: skillForgeBurst(),
  ult_ares: skillAresPillar(),
  ult_hephaestus: skillHephaestusHammer(),
  // 沧溟五技能：各自独立轮廓。
  tide_splash: skillTideSplash(),
  surge_wave: skillSurgeWave(),
  foam_bind: skillFoamBind(),
  ult_poseidon: skillTideDeluge(),
  ult_aphrodite: skillFoamCage(),
  // 天威五技能（2026-12-01）：按 v2.4 新机制的独立剪影。
  spark_call: skillZeusSeal(),
  sky_bolt: skillThunderField(),
  divine_edict: skillEdictContract(),
  ult_zeus: skillThunderCurtain(),
  ult_hera: skillHeraPull(),
  // 霜序五技能（2026-12-05）：五个独立剪影。
  frost_dust: skillFrostDust(),
  frost_field: skillFrostField(),
  rend_formation: skillFrostSpin(),
  ult_demeter: skillIceFront(),
  ult_dionysus: skillFrostVerdict(),
  // 神行五技能（2026-12-05）：五个独立剪影。
  quick_step: skillQuickStep(),
  quick_step_return: skillQuickStepReturn(),
  tactical_wall: skillRift(),
  winged_step: skillWingedStep(),
  ult_athena: skillAthenaVerdict(),
  ult_hermes: skillAthenaSwap(),
  // 双曜五技能（2026-12-05）：五个独立剪影。
  sun_arrow: skillSunArrow(),
  plague_arrow: skillPlagueArrow(),
  moon_piercer: skillMoonPiercer(),
  ult_apollo: skillApolloRain(),
  ult_artemis: skillApolloHunt(),
  // 弹道法术（非指向性）：飞行体本身由 `paint.ts::drawProjectiles` 画，
  // 这里只是技能栏图标。
  // 不是 `SkillDef`：闪避是角色自带的（设计 8.2 不占 7 格），但 HUD 上它和技能并排，
  // 所以图标也放在这里，共用同一套格子画法。
  dodge: skillDodge(),
});

/** 未知技能返回 null：HUD 会画一个空格子，而不是借别人的图标。 */
export function skillModel(icon: string): VoxelModel | null {
  return SKILL_ICONS[icon] ?? null;
}

/* ------------------------------------------------------------------ baking */

interface Sprite {
  canvas: OffscreenCanvas;
  /** Distance from the sprite's left edge to the model's x = 0. */
  ax: number;
  /** Distance from the sprite's top edge to the model's ground plane. */
  ay: number;
  w: number;
  h: number;
}

const OUTLINE = '#050a12';
const spriteCache = new Map<string, Sprite>();

function canvasOf(w: number, h: number): OffscreenCanvas {
  return new OffscreenCanvas(Math.max(1, w), Math.max(1, h));
}

function contextOf(canvas: OffscreenCanvas): OffscreenCanvasRenderingContext2D {
  const ctx = canvas.getContext('2d');
  if (ctx === null) throw new Error('voxel: OffscreenCanvas 2D context unavailable');
  ctx.imageSmoothingEnabled = false;
  return ctx;
}

interface Extent {
  minX: number;
  maxX: number;
  maxY: number;
  minZ: number;
  maxZ: number;
  depth: number;
  w: number;
  h: number;
}

function extentOf(m: VoxelModel): Extent {
  const u = m.unit;
  let minX = 0;
  let maxX = 0;
  let maxY = 0;
  let minZ = 0;
  let maxZ = 0;
  for (const v of m.voxels) {
    minX = Math.min(minX, v.x);
    maxX = Math.max(maxX, v.x);
    maxY = Math.max(maxY, v.y);
    minZ = Math.min(minZ, v.z);
    maxZ = Math.max(maxZ, v.z);
  }
  // Depth is a tiny screen step, not a full block: a deeper layer only peeks
  // out from behind the one in front of it.
  const zStep = Math.max(1, Math.round(u * 0.4));
  const depth = (maxZ - minZ) * zStep;
  return {
    minX, maxX, maxY, minZ, maxZ, depth,
    w: (maxX - minX + 1) * u + 2,
    h: (maxY + 1) * u + depth + 2,
  };
}

/**
 * Draw one model into a sprite, seen from `yaw` radians.
 *
 * `yaw = 0` 是正对相机（静态物品 / 地形 / 图标都走这一条，行为和以前一致）；
 * 角色每帧按自己的朝向传进来，于是**同一块体积能画出任意角度**。
 *
 * 正交 / 斜投影三步（2026-11-28 重做）：绕 y 轴把**横坐标**转到相机空间
 * → 投影到屏幕 → 按相机深度从远到近逐块绘制。
 *
 * 关键约束：**屏幕竖直方向只由 v.y 与「固定的」z 深度偏移决定，且不随 yaw
 * 变化**。旧版把旋转后的 Z = −v.x·sin + v.z·cos 塞进纵向偏移，45° 时 x 混进
 * Z，左右体素的 y 各不相同 → 整个人从右上斜到左下、头顶冒菱形网格（等于把
 * 正面立绘整体旋转 45°）。现在纵向恒为 (v.z − anchorMinZ)·zStep：
 *   · 四个 yaw 下每一格的屏幕行完全一致 → 头心 / 躯干 / 脚在同一竖线、
 *     统一地面线与脚底锚点，不再各自漂；
 *   · 横向 X = v.x·cos + v.z·sin 仍随 yaw 收窄 / 展开：90° 时 X = v.z，
 *     整块 10 层厚度横向铺开（不是 1 列色带）；45° 时顶面同时被 x 与 z
 *     撑开、又被固定的 z 步压低 → 菱形顶面，前后 / 两个侧面靠六面材质分明暗；
 *   · Z 只用于画家算法的遮挡排序（180° 让背面体块盖住正面，0° 反之）。
 *
 * yaw=0 时本式与旧式 (Z−anchorMinZ)·zStep 逐字等价（Z ≡ v.z），所以
 * **只画正面的物品 / 地形 / 图标 / HUD 完全零回归**；只有角色斜角表现会变
 * （用户已主动选「全局改 bake」）。坐标取整到整像素，仍是硬边方块。
 */
function bake(m: VoxelModel, override?: string, yaw = 0): Sprite {
  const u = m.unit;
  const cos = Math.cos(yaw);
  const sin = Math.sin(yaw);
  const pad = 1;
  const topH = u >= 4 ? 2 : 1;
  const zStep = Math.max(1, Math.round(u * 0.45));

  // 绕 y 轴旋转（x 向右、z 朝相机）。转到相机空间后 X 决定屏幕横坐标，
  // Z 决定遮挡顺序与纵向偏移。
  const rot: { v: Voxel; X: number; Z: number }[] = [];
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let maxY = 0;
  for (const v of m.voxels) {
    const X = v.x * cos + v.z * sin;
    const Z = -v.x * sin + v.z * cos;
    if (X < minX) minX = X;
    if (X > maxX) maxX = X;
    if (Z < minZ) minZ = Z;
    if (Z > maxZ) maxZ = Z;
    if (v.y > maxY) maxY = v.y;
    rot.push({ v, X, Z });
  }
  if (rot.length === 0) {
    minX = 0; maxX = 0; minZ = 0; maxZ = 0;
  }

  const actualDepth = Math.round((maxZ - minZ) * zStep);
  const nominalDepth = m.anchor
    ? Math.round((m.anchor.maxZ - m.anchor.minZ) * zStep)
    : actualDepth;
  const depth = Math.max(actualDepth, nominalDepth);
  const w = Math.ceil((maxX - minX) * u) + u + 2;
  // 画布要同时容纳「ay 里的名义深度」和「py 里的透视偏移」，否则靠前的脚被裁掉。
  const h = (maxY + 1) * u + nominalDepth + depth + 2;
  const ax = Math.round(pad - minX * u);
  // 有锚点时 ay 只认锚点：所有姿态共用同一地面，不会随 bob / 抬腿漂移。
  const anchorMaxY = m.anchor?.maxY ?? maxY;
  const anchorMinZ = m.anchor?.minZ ?? minZ;
  const ay = Math.round(pad + (anchorMaxY + 1) * u + nominalDepth);

  const body = canvasOf(w, h);
  const g = contextOf(body);
  // 表面检测着色（2026-11-25 全局改）：
  // 旧做法给**每一格**都画「顶面亮条 + 右下暗角」并叠逐格 noise，2px 密集
  // 排列后变成规则网眼，人物看着像锁子甲机器人。参考像素画人物是**大块
  // 纯色**，明暗只出现在暴露的顶面与外轮廓。这里建体素邻域索引：
  //   · 上方无体素 → 画顶面亮条
  //   · 右 / 前都无体素 → 画右侧暗边
  // 其余方块只填纯色。仍是整数格硬边 + 1px 深色轮廓，无渐变 / 圆角 /
  // 抗锯齿 / 位图贴图；阶梯状轮廓放大后仍能数清一个一个方块。
  const occupied = new Set(m.voxels.map((v) => `${v.x},${v.y},${v.z}`));
  const sorted = [...rot].sort((a, b) => a.Z - b.Z || a.v.y - b.v.y || a.X - b.X);
  // 屏幕右方向 / 相机朝向在模型 (x,z) 里的**主分量**：暗边永远落在"背光的
  // 那条外轮廓"上，四个 yaw 用同一套表面判据，不再出现 45° 的杂色点。
  // 取主分量而不是对角邻居，保证判的是真正相邻的面。yaw=0 时 rx=1,rz=0,
  // fx=0,fz=1，与旧版逐字等价 → 物品 / 地形 / 图标的正面表现零回归。
  const horizX = Math.abs(cos) >= Math.abs(sin);
  const sgn = (n: number): number => (n > 0 ? 1 : n < 0 ? -1 : 0);
  const rx = horizX ? sgn(cos) : 0;
  const rz = horizX ? 0 : sgn(sin);
  const fx = horizX ? 0 : -sgn(sin);
  const fz = horizX ? sgn(cos) : 0;
  // 纵深在屏幕上压多少行：只允许 v.z 参与（x 绝不混入纵向），且幅度受控。
  // 旧版 11 层 × 1px 会把正面 / 背面纵向拉开 11 行，180° 就会从后脑勺底下
  // 露出正脸皮肤、45° 整块人被拉成斜条。这里：
  //   · yaw=0 → tilt = zStep，公式与旧版逐字等价（物品 / 地形 / HUD 零回归）；
  //   · 45° → 约 0.36·zStep，配合 X 里的 z·sin 得到 2:1 的浅菱形顶面；
  //   · 90° → 近 0，侧面靠 X = v.z 横向铺开真实厚度，不斜切；
  //   · 180° → 0，前后层完全重叠，由画家算法让背面体块干净盖住正面。
  // 补偿项以**脚底最前一层**为基准（不是剑尖的 maxZ），保证四个 yaw 下
  // 脚底落在同一屏幕行：统一地面线 / 统一脚底锚点。
  let footZ = anchorMinZ;
  for (const v of m.voxels) if (v.y === 0 && v.z > footZ) footZ = v.z;
  const footOffset = footZ - anchorMinZ;
  const tilt = zStep * Math.pow(0.5 + 0.5 * cos, 5) * (1 - 0.3 * Math.abs(sin));
  const compensate = footOffset * (zStep - tilt);
  for (const r of sorted) {
    const x = Math.round(pad + (r.X - minX) * u);
    // 纵向只认 v.y 与 z 深度偏移：绝不让 yaw 把 x 混进 Z。yaw=0 时
    // (tilt+compensate)/层 与旧式 (Z−minZ)·zStep 逐字等价（Z ≡ v.z），
    // 物品 / 地形 / 图标的正面表现零回归；Z 仍只用于画家算法遮挡排序。
    const y = Math.round(ay - (r.v.y + 1) * u + (r.v.z - anchorMinZ) * tilt + compensate);
    const base = override ?? r.v.c;
    // flatTop 只给主角头部：顶面亮条会让头发向白提亮，无法与两侧纯基色同色。
    const topFree = !occupied.has(`${r.v.x},${r.v.y + 1},${r.v.z}`) && r.v.flatTop !== true;
    const edgeFree = !occupied.has(`${r.v.x + rx},${r.v.y},${r.v.z + rz}`)
      && !occupied.has(`${r.v.x + fx},${r.v.y},${r.v.z + fz}`);
    if (u === 1) {
      // 1px 格只有一个像素，画不下「顶面亮条 + 正面 + 暗边」三面；
      // 改成按暴露位置分档：顶面亮、右缘暗、内部纯色。仍是硬边方块。
      g.fillStyle = topFree ? shade(base, 1.34) : edgeFree ? shade(base, 0.66) : base;
      g.fillRect(x, y, 1, 1);
      continue;
    }
    g.fillStyle = base;
    g.fillRect(x, y, u, u);
    if (topFree) {
      g.fillStyle = shade(base, 1.34);
      g.fillRect(x, y, u, topH);
    }
    if (edgeFree) {
      g.fillStyle = shade(base, 0.66);
      g.fillRect(x + u - 1, y + (topFree ? topH : 0), 1, u - (topFree ? topH : 0));
    }
  }

  // 1px hard outline: dark silhouette stamped around the body, body on top.
  const out = canvasOf(w + 2, h + 2);
  const shape = canvasOf(w, h);
  const sg = contextOf(shape);
  sg.drawImage(body, 0, 0);
  sg.globalCompositeOperation = 'source-in';
  sg.fillStyle = OUTLINE;
  sg.fillRect(0, 0, w, h);
  const og = contextOf(out);
  for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    og.drawImage(shape, 1 + dx, 1 + dy);
  }
  og.drawImage(body, 1, 1);
  return { canvas: out, ax: ax + 1, ay: ay + 1, w: w + 2, h: h + 2 };
}

/**
 * 取（或首次烘焙）某个朝向的精灵。**按量化后的档位缓存**：360 个角度不可能
 * 每个都留一张 canvas，7.5° 一档已经看不出台阶；缓存只装真正遇到过的档位，
 * 稳态内存是几十张而不是几百张。
 */
function spriteOf(m: VoxelModel, flash: boolean, yaw = 0): Sprite {
  const bucket = Math.round(yaw / YAW_QUANT);
  const key = `${m.name}:${flash ? 'flash' : 'base'}:${bucket}`;
  let sprite = spriteCache.get(key);
  if (sprite === undefined) {
    sprite = bake(m, flash ? '#fff6f0' : undefined, bucket * YAW_QUANT);
    spriteCache.set(key, sprite);
  }
  return sprite;
}

/**
 * 只给怪物用的 **2:1 等距烘焙通道**（2026-12-06）。
 *
 * 与 `bake()` 的关系：复用同一套表面检测（暴露顶面亮条 / 右前暗边）、1px
 * 深色外轮廓、懒缓存与 shade() 色阶；**只换投影**——
 *   X = (x − z)·u, Y = (x + z)·(u/2) − (y+1)·u, 深度 D = x + z − y。
 * 每格仍是整数格上的 u×u 纯色方块，沿等距轴以 (2,1) 阶梯错开，无斜边锯齿、
 * 无抗锯齿、无渐变。固定视角 + 镜像处理左右，不再绕 y 轴转。
 *
 * 为什么要独立通道：`bake()` 服务主角 / 道具 / 地形 / HUD 图标，改成等距会
 * 一次推翻全部。这条通道只接 `drawStackedBody()`，影响面锁在普通怪这一条链路。
 */
function bakeIsometric(m: VoxelModel, override?: string, yaw = 0): Sprite {
  const u = m.unit;
  const stepX = u;
  const stepY = Math.max(1, Math.round(u / 2));
  const pad = 1;
  const topH = 1;
  const cos = Math.cos(yaw);
  const sin = Math.sin(yaw);
  // 与 bake() 同一套做法：先绕 y 轴转到相机空间、round 回整数格再投影，
  // 保证硬边方块不糊；occupied 表面检测仍用原始 (x,y,z) 网格。
  const rot = m.voxels.map((v) => {
    const rx = Math.round(v.x * cos + v.z * sin);
    const rz = Math.round(-v.x * sin + v.z * cos);
    return {
      v,
      X: (rx - rz) * stepX,
      Y: (rx + rz) * stepY - (v.y + 1) * u,
      D: rx + rz - v.y,
    };
  });
  const minX = Math.min(...rot.map((r) => r.X));
  const maxX = Math.max(...rot.map((r) => r.X));
  const minY = Math.min(...rot.map((r) => r.Y));
  const maxY = Math.max(...rot.map((r) => r.Y));
  const w = maxX - minX + u + 2;
  const h = maxY - minY + u + 2;
  const ax = pad - minX;
  const ay = pad - minY;
  const body = canvasOf(w, h);
  const g = contextOf(body);
  const occupied = new Set(m.voxels.map((v) => `${v.x},${v.y},${v.z}`));
  // 远的先画、近的后盖；同深度按高度与横向稳定排序，避免同帧闪动。
  const sorted = [...rot].sort((a, b) => a.D - b.D || a.v.y - b.v.y || a.X - b.X);
  for (const r of sorted) {
    const x = ax + r.X;
    const y = ay + r.Y;
    const base = override ?? r.v.c;
    const topFree = !occupied.has(`${r.v.x},${r.v.y + 1},${r.v.z}`);
    const sideFree = !occupied.has(`${r.v.x + 1},${r.v.y},${r.v.z}`)
      && !occupied.has(`${r.v.x},${r.v.y},${r.v.z + 1}`);
    if (u === 1) {
      // 1px 格画不下「顶面亮条 + 正面 + 暗边」三面，按暴露位置分档（与 bake() 同款）。
      g.fillStyle = topFree ? shade(base, 1.34) : sideFree ? shade(base, 0.66) : base;
      g.fillRect(x, y, 1, 1);
      continue;
    }
    g.fillStyle = base;
    g.fillRect(x, y, u, u);
    if (topFree) {
      g.fillStyle = shade(base, 1.34);
      g.fillRect(x, y, u, topH);
    }
    if (sideFree) {
      g.fillStyle = shade(base, 0.66);
      g.fillRect(x + u - 1, y + (topFree ? topH : 0), 1, u - (topFree ? topH : 0));
    }
  }
  const out = canvasOf(w + 2, h + 2);
  const shape = canvasOf(w, h);
  const sg = contextOf(shape);
  sg.drawImage(body, 0, 0);
  sg.globalCompositeOperation = 'source-in';
  sg.fillStyle = OUTLINE;
  sg.fillRect(0, 0, w, h);
  const og = contextOf(out);
  for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    og.drawImage(shape, 1 + dx, 1 + dy);
  }
  og.drawImage(body, 1, 1);
  return { canvas: out, ax: ax + 1, ay: ay + 1, w: w + 2, h: h + 2 };
}

function isoSpriteOf(m: VoxelModel, flash: boolean, yaw = 0): Sprite {
  const bucket = Math.round(yaw / YAW_QUANT);
  const key = `iso:${m.name}:${flash ? 'flash' : 'base'}:${bucket}`;
  let sprite = spriteCache.get(key);
  if (sprite === undefined) {
    sprite = bakeIsometric(m, flash ? '#fff6f0' : undefined, bucket * YAW_QUANT);
    spriteCache.set(key, sprite);
  }
  return sprite;
}

/**
 * Geometry of the baked sprite in screen pixels (outline included).
 * `ax` / `ay` are where the model's x = 0 / ground plane land inside it, so a
 * caller that needs to CENTRE the model in a UI cell (the meta UI draws every
 * bag / stash / equipment cell this way) can place the anchor exactly.
 */
export function modelBounds(m: VoxelModel): { w: number; h: number; ax: number; ay: number } {
  const ext = extentOf(m);
  const pad = 1;
  return {
    w: ext.w + 2,
    h: ext.h + 2,
    ax: pad - ext.minX * m.unit + 1,
    ay: pad + (ext.maxY + 1) * m.unit + ext.depth + 1,
  };
}

export interface VoxelDrawOptions {
  /** Uniform pixel scale; 1 draws the authored size. */
  scale?: number;
  /** Radians, around the anchor (feet / pommel / shoulder joint). */
  rotation?: number;
  /** Hit flash: the whole model repaints in the flash colour. */
  flash?: boolean;
  /**
   * Horizontal squeeze, used for the fake "this item is spinning" read on
   * ground loot. 1 = full width, 0 = edge-on.
   */
  squash?: number;
  /** Mirror across the anchor: the character faces the other way. */
  flip?: boolean;
  /**
   * 绕 y 轴的朝向（弧度，0 = 正对相机）。**只有角色会传** —— 物品、地形、图标
   * 都只看正面。它会改变精灵的宽高和锚点，所以必须进缓存键。
   */
  yaw?: number;
  /**
   * 游戏里装备剑由 paint.ts 单独画（六档品质），此时隐藏 pose 里烘进去的
   * 刚性剑，避免两把剑叠在一起。验收图不设它，四视角看到的就是同一把剑。
   */
  hideWeapon?: boolean;
  alpha?: number;
}

/** 去掉刚性剑分件后的模型（带缓存，避免每帧重建 / 重新烘焙）。 */
const weaponlessCache = new Map<string, VoxelModel>();
export function weaponlessPose(m: VoxelModel): VoxelModel {
  const hit = weaponlessCache.get(m.name);
  if (hit !== undefined) return hit;
  const out: VoxelModel = {
    ...m,
    name: `${m.name}.weaponless`,
    voxels: m.voxels.filter((v) => v.part !== 'sword'),
  };
  weaponlessCache.set(m.name, out);
  return out;
}

/**
 * Draw `model` with its anchor (the centre of its footprint, on the ground) at
 * (x, y). Every caller in the scene uses this; nothing else touches a sprite.
 */
export function drawVoxel(
  g: Painter,
  model: VoxelModel,
  x: number,
  y: number,
  opts: VoxelDrawOptions = {},
): void {
  const source = opts.hideWeapon === true ? weaponlessPose(model) : model;
  const sprite = spriteOf(source, opts.flash ?? false, opts.yaw ?? 0);
  const scale = opts.scale ?? 1;
  const squash = opts.squash ?? 1;
  g.save();
  if (opts.alpha !== undefined) g.globalAlpha = opts.alpha;
  g.imageSmoothingEnabled = false;
  g.translate(Math.round(x), Math.round(y));
  if (opts.rotation !== undefined) g.rotate(opts.rotation);
  if (scale !== 1 || squash !== 1) g.scale(scale * squash, scale);
  if (opts.flip === true) g.scale(-1, 1);
  g.drawImage(sprite.canvas, -sprite.ax, -sprite.ay);
  g.restore();
}

export function modelHeight(m: VoxelModel, scale = 1): number {
  let maxY = 0;
  for (const v of m.voxels) maxY = Math.max(maxY, v.y);
  return (maxY + 1) * m.unit * scale;
}

/** Height of a whole character in screen pixels (walk poses match). */
export function bodyHeight(body: BodyModel, scale = 1): number {
  return body.blocks * body.unit * scale;
}

export interface BodyDrawOptions {
  /** Walk frame counter; wraps every 4. 0 = standing. */
  frame?: number;
  /**
   * 朝向（弧度，**屏幕空间**：0 = 右，π/2 = 下 = 正对相机，-π/2 = 上 = 背对）。
   * 直接传角色真实的 `face` —— 内部会量化到最近的 22.5° 档，不需要调用方自己分段。
   */
  face?: number;
  flash?: boolean;
  scale?: number;
  /** 动作姿态池选择：'swing' 用 swingPoses（有才生效），其余用跑步/步行 poses。 */
  action?: 'run' | 'swing';
  /** 装备剑由 paint.ts 单独画时隐藏 pose 内烘的刚性剑。 */
  hideWeapon?: boolean;
}

/**
 * 朝向 → 相机空间的 yaw（弧度，0 = 正对相机，±π = 背对）。
 *
 * `face` 是屏幕方向（0 = 右，π/2 = 下）；正对相机就是"朝下"，所以减 π/2。
 * `flip` 只给手臂用（决定肩关节画在哪一侧）：身体不用镜像 —— 真投影自己
 * 会算出左右，再翻一次会把持械手换到反手。
 */
export function yawOf(face: number): { yaw: number; flip: boolean } {
  // **符号是 π/2 − face，不是 face − π/2。** 脸朝向在相机空间是
  // (sin(yaw), cos(yaw))：朝屏幕右（face = 0）时脸必须朝 +X，要 yaw = +π/2。
  // 写成 face − π/2 会让整个人左右镜像 —— 朝右下走却看到自己的左后方（背面），
  // 这正是玩家 2026-11-17 截图报的"人物移动反向"。
  const rel = Math.PI / 2 - face;
  return {
    yaw: Math.atan2(Math.sin(rel), Math.cos(rel)),
    flip: Math.cos(face) < 0,
  };
}

/**
 * 与 drawBody **同源**的姿态选择：绘制层要拿同一张 pose 去投影持械手，
 * 否则剑柄按站姿算、身体却在挥砍 pose，两套坐标一错就是「剑飞起来」。
 */
export function bodyPoseOf(body: BodyModel, frame: number, action?: 'run' | 'swing'): VoxelModel {
  const f = Math.abs(Math.trunc(frame));
  const swinging = action === 'swing' && (body.swingPoses?.length ?? 0) > 0;
  const pool = swinging ? body.swingPoses! : body.poses;
  const map = body.frameMap ?? POSE_OF_FRAME;
  const idx = swinging ? f % pool.length : (map[f % map.length] ?? 0);
  return pool[idx] ?? pool[0]!;
}

/**
 * Draw a character. `frame` is a free-running counter, not a baked index: the
 * painter advances it only while the body is actually walking, so a standing
 * character never moonwalks in place.
 */
export function drawBody(
  g: Painter,
  body: BodyModel,
  x: number,
  y: number,
  opts: BodyDrawOptions = {},
): void {
  const face = opts.face ?? Math.PI / 2;
  const pose = bodyPoseOf(body, opts.frame ?? 0, opts.action);
  drawVoxel(g, pose, x, y, {
    scale: opts.scale,
    flash: opts.flash,
    yaw: yawOf(face).yaw,
    hideWeapon: opts.hideWeapon,
  });
}

/** 等距通道的角色入口：按真实 face 量化到 7.5° 档烘焙，走路帧与 flash 沿用 bodyPoseOf。 */
export function drawStackedBody(
  g: Painter,
  body: BodyModel,
  x: number,
  y: number,
  opts: { frame?: number; flash?: boolean; face?: number; flip?: boolean } = {},
): void {
  const pose = bodyPoseOf(body, opts.frame ?? 0);
  const sprite = isoSpriteOf(pose, opts.flash ?? false, yawOf(opts.face ?? Math.PI / 2).yaw);
  g.save();
  g.imageSmoothingEnabled = false;
  g.translate(Math.round(x), Math.round(y));
  if (opts.flip === true) g.scale(-1, 1);
  g.drawImage(sprite.canvas, -sprite.ax, -sprite.ay);
  g.restore();
}

/**
 * Draw a limb (an arm) around its joint: (x, y) is the shoulder, `angle` is the
 * direction the limb points in screen space (0 = right, +PI/2 = down), and the
 * model is authored pointing straight up, so the rotation is `angle + PI/2`.
 */
export function drawLimb(
  g: Painter,
  limb: Limb,
  x: number,
  y: number,
  angle: number,
  opts: { flash?: boolean; scale?: number; alpha?: number; flip?: boolean; yaw?: number } = {},
): void {
  drawVoxel(g, limb.model, x, y, {
    rotation: angle + Math.PI / 2,
    flash: opts.flash,
    scale: opts.scale,
    alpha: opts.alpha,
    flip: opts.flip,
    // 持械臂也参与 yaw 烘焙，转 90°/180° 时和身体一起收窄 / 翻面。
    yaw: opts.yaw,
  });
}

/* ----------------------------------------------------------------- terrain */

/**
 * Ground / wall textures are baked the same way a model is: 4px cells, flat
 * two-tone dithering, no gradients. Keyed by tile id.
 */
const TILE_CELL = 4;
const tileCache = new Map<string, OffscreenCanvas>();

function tileTexture(kind: number): OffscreenCanvas {
  const key = `tile:${kind}`;
  const hit = tileCache.get(key);
  if (hit !== undefined) return hit;
  const size = 32;
  const canvas = canvasOf(size, size);
  const g = contextOf(canvas);
  const base = kind === 1 ? '#5a6b78' : kind === 2 ? '#2b4650' : kind === 3 ? '#050b13' : '#20333d';
  g.fillStyle = base;
  g.fillRect(0, 0, size, size);
  const cells = size / TILE_CELL;
  for (let j = 0; j < cells; j += 1) {
    for (let i = 0; i < cells; i += 1) {
      const n = grain(i, j, kind);
      if (n > 0.8) {
        g.fillStyle = shade(base, n > 0.93 ? 1.18 : 1.08);
      } else if (n < 0.3) {
        g.fillStyle = shade(base, 0.86);
      } else {
        continue;
      }
      g.fillRect(i * TILE_CELL, j * TILE_CELL, TILE_CELL, TILE_CELL);
    }
  }
  // Block grid: 1px seams, the thing that makes a floor read as voxel tiles.
  g.fillStyle = shade(base, 0.84);
  for (let i = 1; i < cells; i += 1) {
    g.fillRect(i * TILE_CELL, 0, 1, size);
    g.fillRect(0, i * TILE_CELL, size, 1);
  }
  tileCache.set(key, canvas);
  return canvas;
}

/** Flat walkable / void ground tile at (x, y), 32px. */
export function drawGroundTile(g: Painter, kind: number, x: number, y: number): void {
  g.imageSmoothingEnabled = false;
  g.drawImage(tileTexture(kind), Math.round(x), Math.round(y));
}

/**
 * Sparse per-tile rubble / cracks. Deterministic from the tile coordinate, so
 * the same tile always shows the same detail (no shimmer between frames) and
 * the map never needs extra art data. Only ~a quarter of the tiles get any, so
 * the floor reads as hand-placed voxel rubble instead of noise.
 */
export function drawGroundDetail(g: Painter, x: number, y: number, c: number, r: number): void {
  const roll = grain(c, r, 977);
  if (roll > 0.3) return;
  const X = Math.round(x);
  const Y = Math.round(y);
  const steps = 2 + Math.floor(grain(c, r, 13) * 4);
  g.imageSmoothingEnabled = false;
  for (let i = 0; i < steps; i += 1) {
    const hx = grain(c * 31 + i, r, 41);
    const hy = grain(c, r * 17 + i, 59);
    const gx = X + 2 + Math.floor(hx * 7) * 4;
    const gy = Y + 2 + Math.floor(hy * 7) * 4;
    const light = grain(c + i, r + i, 71) > 0.55;
    g.fillStyle = light ? 'rgba(226,240,250,0.09)' : 'rgba(0,0,0,0.22)';
    g.fillRect(gx, gy, 6, 4);
    g.fillStyle = light ? 'rgba(255,255,255,0.16)' : 'rgba(0,0,0,0.3)';
    g.fillRect(gx, gy, 6, 1);
  }
}

/** Height of a raised wall block in pixels (6 blocks). 2026-11-29 从 12 抬高到 24：
 *  立面够高才画得下窗洞 / 壁柱，墙才读成「房子」而不是一圈矮台阶。 */
export const WALL_LIFT = 24;

/**
 * 分区墙色板（2026-11-29）。不传 = 原来的暗褐石墙，测试夹具 / 无分区图
 * 的行为一字不变；传了就只换纯色值，几何、砖缝、1px 暗边全部沿用。
 */
export interface WallPalette {
  readonly face: string;
  readonly seam: string;
  readonly lip: string;
  readonly moss: string;
  readonly outline: string;
  readonly top: string;
  readonly topHi: string;
}

/**
 * A blocked tile as a raised block: top face lifted by `WALL_LIFT`, plus the
 * front face below it. Drawn inside the depth-sorted pass, so a body standing
 * behind the wall is correctly covered by it.
 */
export function drawWallBlock(
  g: Painter,
  x: number,
  y: number,
  /** 素材库图集的顶面瓦片；返回 true 表示已画好，跳过程序化石纹。 */
  drawTop?: (g: Painter, x: number, y: number) => boolean,
  /** 分区色板；缺省沿用旧暗褐石墙。 */
  palette?: WallPalette,
): void {
  const X = Math.round(x);
  const Y = Math.round(y);
  g.imageSmoothingEnabled = false;
  // Top face: the footprint, lifted by the wall's height.
  if (drawTop === undefined || !drawTop(g, X, Y - WALL_LIFT)) {
    g.drawImage(tileTexture(1), X, Y - WALL_LIFT);
  }
  if (palette !== undefined) {
    // 区内统一模板：顶面纯色 + 2px 受光边，不再撒颗粒（用户 2026-11-29「太晃眼」）。
    g.fillStyle = palette.top;
    g.fillRect(X, Y - WALL_LIFT, 32, 32);
    g.fillStyle = palette.topHi;
    g.fillRect(X, Y - WALL_LIFT, 32, 2);
    // 顶檐：严格落在自己这 32px 格内，不向左右挑出。相邻墙格紧挨着，
    // 连起来仍是一条连续屋檐；越界的 2px 会在屏幕边缘撕出缺口。
    g.fillStyle = palette.lip;
    g.fillRect(X, Y - WALL_LIFT - 6, 32, 6);
    g.fillStyle = palette.topHi;
    g.fillRect(X, Y - WALL_LIFT - 6, 32, 2);
  }
  // Front face: the exposed strip between the lifted top and the tile bottom.
  const faceTop = Y + 32 - WALL_LIFT;
  g.fillStyle = palette?.face ?? '#3a352c';
  g.fillRect(X, faceTop, 32, WALL_LIFT);
  // Horizontal courses + a lit top lip: reads as stacked blocks, not a slab.
  g.fillStyle = palette?.seam ?? '#24231d';
  for (let fy = faceTop; fy < Y + 32; fy += 6) {
    g.fillRect(X, fy, 32, 1);
  }
  g.fillStyle = palette?.lip ?? '#5c5442';
  g.fillRect(X, faceTop, 32, 2);
  if (palette !== undefined) {
    const cx = X >> 5;
    const cy = Y >> 5;
    // 屋脊垛 / 壁柱 / 窗洞：按**世界格**哈希，同一套模板在区内重复出现，
    // 不是逐格随机（逐格随机又会把墙面拼成花被子）。
    if (((cx + cy) & 3) === 0) {
      g.fillStyle = palette.topHi;
      g.fillRect(X + 12, Y - WALL_LIFT - 10, 8, 4);
      g.fillRect(X + 2, Y - WALL_LIFT, 4, 32 + WALL_LIFT);
    }
    // 这里**不要再放窗洞**：立面在连片墙区里会被下一行顶面盖住，只有墙脚
    // 边界行露出来，于是一排 8×10 的深色方块孤立排在墙根，读成「正方形黑洞」
    // （2026-11-29 用户实拍）。墙面细节交给顶檐 / 屋脊垛 / 壁柱三件就够。
    g.fillStyle = palette.moss;
    g.fillRect(X + 3, faceTop + 4, 5, 2);
    g.fillRect(X + 22, faceTop + 7, 4, 2);
  } else {
    // 没分区的夹具图：保持旧暗褐石墙，行为一字不变。
    g.fillStyle = '#31453a';
    g.fillRect(X + 3, faceTop + 4, 5, 2);
    g.fillRect(X + 22, faceTop + 7, 4, 2);
  }
  g.fillStyle = palette?.outline ?? '#191912';
  g.fillRect(X, Y - WALL_LIFT, 1, 32 + WALL_LIFT);
  g.fillRect(X + 31, Y - WALL_LIFT, 1, 32 + WALL_LIFT);
}

/**
 * Dithered ellipse: the pixel-art replacement for a soft drop shadow. Every
 * mark is a 2px block, so shadows stay in the same grid as everything else.
 */
const shadowCache = new Map<string, OffscreenCanvas>();
const SHADOW_CELL = 2;

export function drawShadow(g: Painter, x: number, y: number, rx: number, ry: number, alpha = 0.36): void {
  const key = `${Math.round(rx)}x${Math.round(ry)}:${alpha.toFixed(2)}`;
  let canvas = shadowCache.get(key);
  if (canvas === undefined) {
    const w = Math.max(2, Math.ceil((rx * 2) / SHADOW_CELL) * SHADOW_CELL);
    const h = Math.max(2, Math.ceil((ry * 2) / SHADOW_CELL) * SHADOW_CELL);
    canvas = canvasOf(w, h);
    const sg = contextOf(canvas);
    sg.fillStyle = `rgba(4,9,15,${alpha})`;
    for (let j = 0; j < h; j += SHADOW_CELL) {
      for (let i = 0; i < w; i += SHADOW_CELL) {
        const nx = (i + SHADOW_CELL / 2 - w / 2) / rx;
        const ny = (j + SHADOW_CELL / 2 - h / 2) / ry;
        if (nx * nx + ny * ny <= 1) sg.fillRect(i, j, SHADOW_CELL, SHADOW_CELL);
      }
    }
    shadowCache.set(key, canvas);
  }
  g.imageSmoothingEnabled = false;
  g.drawImage(canvas, Math.round(x - canvas.width / 2), Math.round(y - canvas.height / 2));
}

/**
 * Dithered glow: a soft halo built from 4px blocks whose alpha falls off with
 * distance. Used under loot so a small item on dark ground is still findable
 * without a smooth radial gradient appearing anywhere in the frame.
 */
export function drawPixelGlow(
  g: Painter,
  x: number,
  y: number,
  rx: number,
  ry: number,
  color: string,
  alpha = 0.3,
): void {
  const cell = 4;
  const [r, gg, b] = channels(color);
  const cx = Math.round(x);
  const cy = Math.round(y);
  for (let j = -Math.ceil(ry / cell) * cell; j <= ry; j += cell) {
    for (let i = -Math.ceil(rx / cell) * cell; i <= rx; i += cell) {
      const d = Math.sqrt((i / rx) * (i / rx) + (j / ry) * (j / ry));
      if (d > 1) continue;
      g.fillStyle = `rgba(${r},${gg},${b},${(alpha * (1 - d * 0.75)).toFixed(3)})`;
      g.fillRect(cx + i, cy + j, cell, cell);
    }
  }
}

/**
 * Blocky ellipse ring -- the pixel-art stand-in for `ctx.ellipse` strokes used
 * by hover / target / waypoint feedback. Same footprint as before, but stepped
 * so it never anti-aliases.
 */
export function drawPixelRing(
  g: Painter,
  x: number,
  y: number,
  rx: number,
  ry: number,
  color: string,
  opts: { alpha?: number; lineWidth?: number; fill?: number } = {},
): void {
  g.save();
  if (opts.alpha !== undefined) g.globalAlpha = opts.alpha;
  g.fillStyle = color;
  const thickness = Math.max(2, Math.round(opts.lineWidth ?? 2));
  const cell = 2;
  const steps = Math.max(24, Math.round(rx * 2.4));
  for (let i = 0; i < steps; i += 1) {
    const a = (i / steps) * Math.PI * 2;
    const px = Math.round(x + Math.cos(a) * rx);
    const py = Math.round(y + Math.sin(a) * ry);
    if (opts.fill !== undefined) {
      g.globalAlpha = (opts.alpha ?? 1) * opts.fill;
      g.fillRect(px - cell, py - cell, cell * 2, cell * 2);
      g.globalAlpha = opts.alpha ?? 1;
    } else {
      g.fillRect(px - Math.floor(thickness / 2), py - 1, thickness, cell);
    }
  }
  g.restore();
}

/** First call of every frame: no interpolation, no inherited transform. */
export function prepareScene(g: Painter): void {
  g.imageSmoothingEnabled = false;
  g.globalAlpha = 1;
}
