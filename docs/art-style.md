# 美术风格规范 — 立体像素（Voxel / Pixel）

> 本文件是**美术资产的唯一风格依据**。新增或替换任何游戏内美术，先读这里，再改
> `assets/game/voxel.ts`。
> 现行实现：`assets/game/voxel.ts`（体素内核 + 模型库）、`assets/game/paint.ts`（场景与 HUD 绘制）。

## 1. 一句话

**游戏内一切由整数格上的小立方体构成**，外加 1px 深色轮廓；画面里不存在渐变、
圆角、抗锯齿和软阴影。2026-11-28 起**两套尺度并存**：

- 主角 `KNIGHT`：`RIG_UNIT = 1`，56 格 × 1px = 56px 高，走 3D 骨架 + `bake(yaw)` 真投影。
- 非主角（骷髅 / 骷髅法师 / 道具 / HUD 图标 / 地砖）：`VOXEL_UNIT = 2`，旧 4px 模型由
  `Builder.model()` 展开成 2×2 个 2px 格，屏幕尺寸不变。
- **普通怪的等距分层通道（2026-12-06）**：三只普通怪 48 格 × `VOXEL_UNIT = 2` = 96px，
  由 `bakeIsometric()` 按 2:1 等距阶梯投影成「一层层堆叠」的造型；`(x,z)` 先按真实 face
  绕 y 轴旋转再 round 回整数格，7.5° 档懒缓存，真转向与等距分层并存。
  `stackedPose()` 按三视图写六层深度、每层不同形状的网格（方头 / 红眼窝 / 镂空肋骨 /
  骨盆 / 细长四肢与关节方块 / 方脚），骨白主色 + 骨暗灰阶斑块，不靠额外拉伸补体量。

**明暗只画在暴露的顶面与外轮廓**（表面检测），同一色块内部是纯色 —— 早期给每一格
都描「顶面亮条 + 右下暗角」会在高密度下形成规则网眼，把人物读成锁子甲机器人；
逐格 noise 已删。地砖纹理与 HUD 仍沿用 4px 网格语言（独立管线），不参与角色建模精度。

## 2. 硬性规格

| 项目 | 规格 | 说明 |
|:--|:--|:--|
| 体素单元 | 主角 `RIG_UNIT = 1px`；非主角 `VOXEL_UNIT = 2px`；旧 4px 模型由 `Builder.model()` 自动展开成 2×2 | 主角一个方块是 1×1 像素；非主角是 2×2 像素，旧模型屏幕尺寸不变 |
| 角色高度 | 主角 56 格 × 1px = 56px；骷髅 24 格 × 2px = 48px | 主角走骨架，骷髅仍是 front/back 平面契约，两套别混 |
| 着色 | `bake()` 表面检测：上方无体素才画 `shade(c, 1.34)` 顶面亮条；右/前都无体素才画 `shade(c, 0.66)` 暗边；其余只填纯色 `c` | 大块纯色 + 轮廓描边；逐格 noise 已删。仍是整数格硬边，无渐变/抗锯齿 |
| 轮廓 | 1px `#050a12` 描边 | 只有外轮廓，内部不描边，避免「一团黑」 |
| 地面 | 32px 地砖 = 8×8 格，含 4px 抖动 + 1px 砖缝 | `tileTexture()`，按 tile id 缓存；`TILE_CELL = 4` 是独立纹理管线，不随 `VOXEL_UNIT` 变 |
| 地面细节 | 约 25% 地砖撒 2~5 块碎石/暗块 | `drawGroundDetail()`，由格子坐标确定性生成，不会逐帧闪烁 |
| 反馈环 | 2px 步进的方块环 | `drawPixelRing()`，替代 `ctx.ellipse` |
| 光晕 | 4px 方块抖动、透明度随距离衰减 | `drawPixelGlow()`，替代径向渐变 |
| 阴影 | 2px 方块抖动椭圆 | `drawShadow()`，替代 `shadowBlur` |
| 面板 | 直角 + 2px 斜切倒角，直角边框 | `roundRect()` 半径被压到 ≤3px，不允许真圆角 |
| 血 / 法条 | 20 段方块拼的分段条（11px 块 + 3.4px 缝），数字压在条里 | `paint.ts::drawVitalBars()`，**禁止 `ctx.arc` / 渐变 / 圆角血槽** |
| 技能特效 | 4~7px 方块，按 `SkillFx.kind` 分形状；两段式亮度（前 45% 全亮、后段淡出） | `paint.ts::drawSkillFx()`；**特效形状必须能分辨技能**（扇形 / 走廊 / 拖影 / 法阵 / 炸点），禁止用同一种粒子糊弄五种技能 |
| 文字 | 系统无衬线（中文必需），字号/位置保持既有布局 | 面板文字不参与像素化，避免中文糊成块 |
| 渲染密度 | 布局恒 1280×720；画布按窗口取 **整数倍**（1×/2×，上限 2×），由 GPU 降采样 | `game.pack.ts::resizeSurface()`。窗口高 ≤720 时 1×（与旧行为逐像素一致）；1080p 下 2×（2560×1440）。**禁止改成固定 1280×720 后再拉伸** —— 非整数倍双线性放大会同时糊掉体素边缘和中文，这正是 2026-11-15 修掉的问题 |

**渲染密度为什么是整数倍**：画布是引擎唯一采样的表面，`paint()` 全部用 1280×720 的布局坐标。
把它固定成 1280×720 再铺满窗口，就等于 1600×900 拉伸 1.25×、1080p 拉伸 1.5×，每一根体素边缘和
每一笔中文都被非整数双线性抹开。改成「布局不动、画布按整数倍加密度、让 GPU 缩小」后，
1920×1080 实测文字区锐度 +10~18%、地面/角色 +16%，FPS 145 不变（2560×1440 上传不吃 GPU）。
**倍率必须是整数**：分数倍会让 2D 光栅器把方块边缘抗锯齿化，反而比不放大更软。

**禁止**（出现即视为风格破坏）：

- `createLinearGradient` / `createRadialGradient` / `shadowBlur`
- `ctx.arc` / `ctx.ellipse` 描边（用 `drawPixelRing` / `drawShadow`）
- 真实圆角（半径 > 3px）、半透明模糊层
- `imageSmoothingEnabled = true`、非整数坐标的整张贴图缩放
- 用 `assets/` 里的位图贴图代替体素模型（除非先在 `docs/feedback.md` 记录理由）

## 3. 调色板

冷蓝石室基调，只有三处饱和色，其余靠明度分层。

| 用途 | 色值 |
|:--|:--|
| 盔甲主体 / 高光 / 暗部 | `#3d7ec9` / `#7cb4ee` / `#22497a` |
| 面甲、腰带 | `#0e2540` |
| 靴子 | `#1b2c3a` |
| 皮肤 | `#eec39a` |
| 面甲眼（发光） | `#67e8f9` |
| 盔缨 | `#e0453f` |
| 骨 / 骨暗部 | `#e6e1cf` / `#9a9584` |
| 骷髅眼窝 | `#ff5a5a` |
| 剑身 / 剑身高光 | `#cfdcea` / `#f4f9ff` |
| 金剑 / 高光 / 护手 | `#ffcf5c` / `#fff3c4` / `#a86f16` |
| 剑柄 | `#6b3f0e` |
| 地板 / 道路 / 墙 / 虚空 | `#2d3535` / `#3a4646` / `#3a352c` / `#050b13` |
| 地牢火盆（暖光 / 火芯 / 底座） | `#ffb45a` / `#ffd98a` / `#3a3630` |

地板由 `scripts/bake-voxel-atlas.mjs::dungeonTone()` 从素材原色迁移到冷暗石
（保留明暗关系与苔绿相），火盆由 `assets/game/paint.ts::drawTorchGlow()` 以同心
方块环绘制，墙立面在 `voxel.ts::drawWallBlock()` 用暖褐石 + 苔痕。三者都是
纯色体素块，没有引入渐变或模糊。

品质色（掉落名牌）：白 `#e8eef5`、绿 `#4ade80`、蓝 `#60a5fa`、紫 `#c084fc`、橙 `#fb923c`。

## 4. 新增一个模型

**两种书写尺度（2026-11-25 起）**：新模型一律用 `new Builder(name, VOXEL_UNIT)`
按 2px 原生书写（格数按屏幕高度 ÷ 2 算），这样才真正获得加倍细节；仍按 4px 老
尺度书写的旧模型交给 `Builder.model()` 自动展开成 2×2 个 2px 格，**屏幕尺寸不变但
造型细节不会增加**。`z` 是深度层，展开时不动。

**主角是例外，走真 3D 骨架 + 人形设计（2026-11-25 定稿）**：`KNIGHT` 不再由
`bodyOf()` 的 front/back 两张平面 + `volumeOf()` 复制 4 层生成（那样侧身是纸片人），
而是 `KNIGHT_PARTS` 里每个部件都有 xyz 厚度的体素网格，由 `assembleRig(pose)`
按关节参数装配成 3D 网格，交给 `bake(yaw)` 真投影 + `spriteOf()` 7.5° 帧档缓存。
骨架层级 `pelvis → waist → torso → neck → head`、`hip → thigh → knee → shin → foot`、
`shoulder → upperArm → forearm → hand`，肩/肘/髋/膝都有 `joint` 连接块，
**双臂都进骨架**且左右共用同一份部件，不会再浮空或缺一条。

按用户给的像素画人物参考 + Dungeonborne 设计语言，主角不再是机器人：
① **露脸**：半掀面甲，皮肤色脸 + 两只深色眼 + 深色头发/兜帽，去掉发光青眼；
② **布料**：肩披、腰裙、单侧披风（`cape`，斜边下摆外飘）；
③ **多材质**：暗铁灰甲 / 褐皮革 / 深布 / 皮肤 / 金饰，不再通体亮蓝；
④ **非对称站姿**：持械手微抬外张、前后脚、披风单侧。
`RIG_STAND / RIG_STEP_LEFT / RIG_STEP_RIGHT` 是三个步态；后续挥剑 / 拉弓 /
施法只要加新的 `RigPose`。`paint.ts::drawWeaponArm` 不再叠加独立 `drawLimb` 手臂，
武器仍由 `handPose` 挂在右手（`SHOULDER_Y/X/ARM_REACH` = 40/10/14px）。
**骷髅 / 骷髅法师从 2026-12-06 起改走等距分层通道**：`stackedPose()` 直接写
x/y/z 六层深度、每层形状不同，`volumeOf()` 尊重 pose 的 z 不再复制同轮廓，
`bakeIsometric()` 复用 `bake()` 的表面检测与 1px 外轮廓、只换投影：
`X=(rx−rz)·u`、`Y=(rx+rz)·(u/2)−(y+1)·u`、深度 `D=rx+rz−y`，其中
`(rx,rz)` 是 `(x,z)` 绕 y 轴按真实 face 旋转后 round 回整数格的结果；
`isoSpriteOf()` 按 7.5° 档缓存，所以真转向与等距分层造型可以并存。
`back` 仍用于切换面部（眼窝 ↔ 后脑压暗）。
**主角、道具、地形、HUD 图标仍走原 `bake()`，两套并存，别混。**

`voxel.ts` 里有三类模型，先选对类型再写：

| 类型 | 接口 | 用途 |
|:--|:--|:--|
| `BodyModel` | `bodyOf(name, blocks, pose)` / `rigBodyOf(name, blocks, poses)`，3 个步态 | 角色 / 怪物。**非主角角色**（骷髅 / 法师）必须同时有 `front` 与 `back`，`pose(back, leftLift, rightLift, offLift)` 用抬腿一格做走路帧（帧 0/2 同一站姿，1 抬左脚，3 抬右脚）；主角走上面的 3D 骨架 |
| `Limb` | `armModel(name, sleeve, fist)`，从肩关节向上摆 | 持械手臂。`drawLimb(g, limb, 肩x, 肩y, 角度)`，角度 0=右、+π/2=下；剑柄落在拳头上 |
| `VoxelModel` | 普通工厂函数 + `itemModel(key)` | 道具（剑 / 弓 / 箭 / 戒指 / **药瓶** …）。键是 `"形状:配色"`，配色按品质取；药瓶例外 —— 红药固定 `potion:hp`、蓝药 `potion:mana`（不跟品质走，见 `inventory.ts::POTION_ACCENT`） |

在 `voxel.ts` 里写一个工厂函数，用 `Builder` 摆方块（道具记得登记 `SHAPES`）：

```ts
function brazier(): VoxelModel {
  const b = new Builder('brazier', 4);      // 名字 + 单元像素
  b.box(-1, 0, 0, 3, 1, 1, C.armorDark);    // 底座：x 中心、y=0 为地面
  b.box(-1, 1, 0, 3, 2, 1, C.armor);        // 盆体
  b.box(0, 3, 0, 1, 1, 1, C.glow);          // 火苗
  b.sym(1, 1, 0, 1, 1, 1, C.armorHi);       // 左右对称件：写一半即可
  return b.model();
}

export const BRAZIER = brazier();
```

**技能图标**：`voxel.ts::SKILL_ICONS` 为 30 个星图主动各登记 1 个独立体素模型，另有
`dodge`（闪避）与 `quick_step_return`（疾行回程）两个 HUD 专用键；12 个被动铭刻复用主动图标，
格子上叠「被」字角标。键与 `combat/skills.ts::SkillDef.icon` 一一对应，尺寸 ≤ 11×6 格（塞进 HUD 的
44px 技能格）。**新增技能必须同时登记图标**：`skills.test.ts` 会断言「每个技能都解析到体素模型」，
不许用字形 / emoji 顶替（HUD 上出现文字图标 = 风格破坏）。

- `box(x, y, z, w, h, d, color)`：`y=0` 是地面，`x=0` 是身体中线，`z` 朝相机。
  **物品 / 地形仍是一格厚的立牌**（体积感靠三面着色）；**角色是例外**：`bodyOf()`
  会把正面 / 背面两张平面模型合成 `BODY_DEPTH`（4）层的体积，见下。
- `sym(...)`：以 `x=0` 为轴镜像，手臂/腿/护肩一律用它写，杜绝左右不齐。
- **角色是体积，不是立牌**：`bodyOf()` 仍然只手写**正面 / 背面**两套模型，但
  `volumeOf()` 会把它们合成 `BODY_DEPTH` 层（4 层 = 16px 深）的体积：最前层 = 正面，
  最背层 = 背面（压暗 14%），中间层跟随正面轮廓、逐层变暗。
- **中间角度的几何是算出来的，不是画出来的**：`bake(model, ..., yaw)` 把体素绕 y 轴
  转到相机空间再斜投影，按深度排序逐块画。转 45° 看到的是**侧面**，包络宽度
  ≈ 正面宽 —— 所以不存在「往斜走人就扁了」（那是平面压扁方案的通病）。
- **按高度做深度错位**（`leanZ`）：头 `+1`、腿 `-1`。没有它，正侧身时身体会缩成一根
  等宽的柱子；有了它，侧面是一条「头前腿后」的站姿轮廓。
- **烘焙按 7.5° 量化并懒缓存**：360 个角度不可能每个留一张 sprite，±3.75° 读不出来；
  缓存只装真正遇到过的档位，稳态几十张。
- **颜色必须能再入 `shade()`**：`shade()` 只解析 `#rrggbb`，所以它也**只输出**
  `#rrggbb`。体积合成是"调色后再调色"，输出 `rgb(...)` 会让第二级算出 NaN → 全黑。
- **头部是三态**：正脸（双眼）/ 侧脸（一只眼 + 面甲凸在最前侧）/ 后脑（无眼）。
  朝向主要靠脸读，所以哪怕身体只窄了一格，脸也要跟着转。
- 高度直接等于格数：想 60px 高就摆到 `y=14`。

在场景里画它：

```ts
drawVoxel(g, BRAZIER, x, y);                            // (x, y) = 脚底 / 落地锚点
drawBody(g, KNIGHT, x, y, { frame, face });             // 角色：真实朝向（弧度）+ 走路帧
drawLimb(g, KNIGHT_ARM, sx, sy, armAngle);              // 持械手臂（绕肩关节）
drawVoxel(g, itemModel('greatsword:gold'), x, y, { rotation: -0.42, squash: 0.8 });
```

- `rotation` 绕锚点旋转（手持武器、地面掉落物）。
- `squash` 只用来做「物品在转」的横向压缩，**最小 0.55**，低于它会读不出形状。
- `flash: true` 用同一模型整体刷成受击高光色，不用单独做受击图。
- `flip: true` 以锚点为轴水平镜像（角色朝左）。`drawBody` 的 `frame` 是**跑表整数**：
  只在真的走路时按位移推进，站着不推进 —— 否则会出现「原地踏步」。
- **`drawBody` 要传真实 `face`**（弧度，屏幕空间：0 = 右，π/2 = 下 = 正对镜头），
  内部量化到最近的 22.5° 档。不要自己传「前 / 后 + 翻转」—— 那只有四个状态，
  往左下 5° 和往下左 5° 会画出同一个人（2026-11-16 修掉的问题）。
- 精灵在首次绘制时烘焙（每个模型 + flash 变体各一张 `OffscreenCanvas`），之后只
  `drawImage`，不要每帧重画方块。

**手臂 / 武器的角度约定（`paint.ts`）**：屏幕 y 向下，所以「朝下」是 `+π/2`。
`tilt(face, amount)` 把朝向朝「下」转 `amount`（负数=朝上），并自动按左/右翻面取短弧 ——
**不要写 `face + 常数`**：左向身体的 `face + k` 会把手臂抬过头顶，武器就跑到肩膀上去了。
挥击 = 抬手（`tilt(face,-1.45)`）→ 劈下（`tilt(face,+1.3)`）→ 收回站姿，剑的腕角
`tilt(arm, -1.25→-0.15)` 在挥击中从「扛在肩上」过渡到「手臂延长线」。

**主角造型：人体 + 布料（2026-11-28 定稿）**：基础层是中性冒险者，不绑职业——
没有头盔面甲、盔缨、纹章、肩甲、兜帽、箭袋，也不预置靴子 / 护腕 / 皮带；换成法杖 /
长剑 / 匕首 / 弓都像同一个人换了件家伙。造型靠**体块起伏**而不是装备符号：肩线外扩、
腰线内收、胸廓前凸、下颌与踝部收细、发束与衣袍下摆分层（`inShape()` +
`makeBlockParts()`）。材质只有皮肤、头发、上衣布、裤布四组，六面分色由 `materialOf()` 给出。

**穿戴装备才长装备**：`GearLook` 由 `paint.ts::gearLookOf()` 从 `runInventory.equipped`
的五个可见槽（护手 / 头盔 / 胸甲 / 裤子 / 靴子）派生，`voxel.ts::bodyWithGear()` 按类别
叠一层体素到对应身体部件的 `cells`，跟着部件一起刚性旋转；品质色取 `itemDef(defId).art`
的 `:accent` 段，走长剑同一份 `ACCENTS`（同一个形状不同配色，不给每件物品单独建模）。
`knightBodyOf()` 按外观签名缓存 `BodyModel`，不每帧重建 11 套 pose。**装备外观只在 V 层读
`equipped`，不新增任何进 GameState / hash 的字段**，帧同步与双座位一致性不受影响。

**同一份模型服务四处**：手持武器、地面掉落、HUD 武器槽、局外/局内背包格子。
后两处由 `scripts/build-meta-ui.mjs` 把 `voxel.ts` 转成 `meta-ui/voxel.js`（全局 `MetaVoxel`），
所以 `voxel.ts` **必须零 import**、不得引用引擎 API。格子里用 `modelBounds()` 的 `ax/ay`
把模型精确居中；字号/名称只作辅助，不许用文字替代模型。

## 5. 场景层级（`paint.ts`）

```
paint()
├─ prepareScene()            // imageSmoothing = false
├─ translate(-camera)        // 之后全部使用世界坐标
├─ drawGround()              // 地板 + drawGroundDetail()；墙不在这里画
├─ 地面反馈                   // 移动点、目标锁定、悬停环（方块环）
├─ 深度排序 items             // 墙块(y+32) / 骷髅(脚 y) / 掉落物(y+0.5) / 玩家(脚 y)
├─ drawDropLabels()          // 名牌最后画，保证可点
├─ drawParticles()           // 全部是方块，不用圆
└─ hud() + drawMinimap()     // 屏幕坐标
```

- **墙必须进深度排序**（`y + grid`），否则站在墙后的角色会画在墙上。
- 新增任何「站在地面上的东西」都进 `items`，用它的落地 `y` 排序，不要单独插一层。

## 6. 素材库管线（造化 EA Depot → 图集 → LDtk → 运行时）

程序化体素之外，还有一条**外部素材**通道，三个产物都是生成物、都要提交、都由 `verify.sh` 逐字节校验：

```
.assetlib/extracted/*/lib/EFxx/*.ts   （素材库源码包：DATA.boxes + DATA.materials）
        │  scripts/bake-voxel-atlas.mjs
        ├─→ assets/resource/maps/tilesets/xianxia.png    LDtk 打开用的图集
        ├─→ assets/resource/maps/tilesets/xianxia.json   格子清单（名字/矩形/锚点/占地）
        └─→ assets/resource/maps/tileset.generated.ts    同一张 PNG 的 base64（Worker 用）

scripts/gen_arena_map.py → assets/resource/maps/arena.ldtk
        │  （之后 arena.ldtk 是人工权威源，在 LDtk 编辑器里改）
        │  scripts/import_map.py
        └─→ assets/resource/maps/arena.generated.ts
```

**尺度换算（改之前必须对齐）**：素材是 32 盒/米，游戏是 32px/米 → **1 盒 = 1px**；
我们的体素格是 4px → **4 盒 = 1 体素**（降采样，不是放大）；深度 `z` 每格下移 2px。

**两类素材走两条光栅化路线**（`bake-voxel-atlas.mjs` 里的 `kind`）：

| kind | 做法 | 用于 |
|:--|:--|:--|
| `prop` | 斜俯视：一格画「顶面亮条 + 正面 + 右下暗边」，高度向上生长 | 院墙段、香炉这类**立面可见**的矮件 |
| `deck` | 俯视取样（每格取覆盖它的最高盒）+ 12px 前立面 | 平台、地面这类**俯视才看得全**的大件；用斜投影会把 10m 进深拉成 160px 的竖向堆叠 |
| `ground` | 俯视裁 32×32 瓦片，4 个变体 | 地砖 |

**LDtk 里怎么摆**（`arena.ldtk` 的三个图层）：

| 图层 | 类型 | 作用 |
|:--|:--|:--|
| `Terrain` | IntGrid | 唯一的碰撞权威：0 地面 / 1 墙 / 2 铺装 / 3 虚空 |
| `Entities` | Entities | `PlayerSpawn` + `Monster`，`import_map.py` 只认这两种 |
| `Props` | Entities | `Prop_wall_run` / `Prop_censer` / `Prop_terrace`，每种一个实体定义、`tileRect` 直接引图集，编辑器里所见即游戏里所画 |

**地面不是 Tile 图层**：12288 条 `gridTiles` 会让 JSON 涨到几 MB。地面变体由
`paint.ts::floorTileName()` 按 (col,row) 的低频哈希决定——4×4 格（128px）一个斑块，
主体浅石、约 18% 斑块混苔藓/夯土。逐格哈希会拼成花被子，别改回去。

**新增一件素材库资产**：① 下载到 `.assetlib/extracted/`；② 在 `bake-voxel-atlas.mjs`
的 `SOURCES` 里加一行（`ef` / `kind` / `name` / `footprint`）；③ `node scripts/bake-voxel-atlas.mjs`；
④ 在 `gen_arena_map.py` 里安排落位（或在 LDtk 里手动摆）；⑤ `verify.sh` 全绿后提交。

## 7. 验收

美术改动属于引擎层（`assets/game/*`），`bash scripts/verify.sh` 会自动升级为全量：

```bash
bash scripts/verify.sh                 # 全量：单测 + 双视口 playthrough + package
./node_modules/.bin/tsc --noEmit
```

必看截图（`artifacts/play/scripts/playthrough/`）：

- `01-spawn`：骑士、两只骷髅、地面纹理；**两只怪是否都握着武器、朝向是否对着玩家**
- `07-click-walking`：走路帧（一条腿离地、身体 1px 起伏），不是整体平移
- `03-hover-enemy` / `13-enemy-locked`：方块环是否锐利、不糊
- `15-longsword-drop` / `16-drop-name-plate-hover`：掉落物模型与名牌品质色一致（绿巨剑就是绿剑）+ 光晕
- `21-armed-melee`：剑柄在拳头上、手臂沿肩关节挥出、有残影
- `22-story-cleared` / `23-portal-channelling` / `24-extracted`：传送门是**石框 + 门洞能量场**
  （`PORTAL_FRAME` + `drawPixelGlow`），引导时门洞变亮、门顶三段进度条；**不允许**把门洞封成
  一整片体素 —— 每格自带的顶面亮条 + 暗边会把它切成百叶窗
- `skill-sweep` / `skill-casting` / `skill-shard-hit` / `skill-dash-landing`：**技能栏里是体素图标不是字形**
  （8 格：闪避 + 7 技能 + 冷却遮罩秒数）；读条时**举杖 + 手上发光法力球 + 脚下法阵**；
  横扫留**橙色弧状灼痕**、冰锥留**青色走廊霜痕**（3.2 秒地面残留）；冲锋要能看出「冲过去了」
- 左下角**血 / 法分段条**（`drawVitalBars`）：必须看到**一格一格的方块**（20 段），
  不能出现抗锯齿或渐变；条里的数字要压得住底色（实色条 + 深色字）
- `25-viewport-1280x600`（或 `27-viewport-1280x600`）：HUD 在 1280×600 下不重叠、不裁切
  （**新增技能栏后要重点看这一张**：底部现在是「技能栏 → 武器槽」两行）

局外格子（`meta-ui/index.html` 或注入后的 `dist/index.html`）：仓库/背包/装备槽里必须是**模型**，
出现字形文字（⚔ / ➶）说明 `voxel.js` 没加载或 `ItemDef.art` 没算出来。

外部素材相关的额外检查（`verify.sh` 的 `art` 段）：

- `node scripts/bake-voxel-atlas.mjs --check`：图集 PNG / JSON / 内嵌 TS 是否与素材一致
- `python scripts/gen_arena_map.py --check`：`arena.ldtk` 是否被手改后与生成器分叉
- `python scripts/import_map.py --check`：`arena.generated.ts` 是否与 `arena.ldtk` 同步

判定标准：把截图放大 4~6 倍（2px 方块比旧的 4px 小一半，需放大更多倍才数得清）
（`ffmpeg -vf "crop=...,scale=...:flags=neighbor"`）后，
**看不到任何斜边锯齿、渐变带或圆角**，每个物体都能数清方块。
