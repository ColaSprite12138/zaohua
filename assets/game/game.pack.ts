/**
 * Engine root: owns the World, reads InputSnapshot, and paints the 2.5D scene
 * into a CanvasTexture on a screen-filling quad. Engine pixels (not the HUD
 * overlay) are what `project play` samples, so this is the render authority.
 */

import { definePack, definePackageId } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';
import type { Plugin } from '@forgeax/engine/plugin';
import type {} from '@forgeax/engine/app';
import { Time, Update } from '@forgeax/engine/ecs';
import {
  INPUT_SNAPSHOT_RESOURCE_KEY,
  type InputSnapshot,
} from '@forgeax/engine/input';
import { Transform } from '@forgeax/engine/scene';
import {
  Camera,
  CanvasTexture,
  Materials,
  MeshFilter,
  MeshRenderer,
  orthographic,
} from '@forgeax/engine/render';
import { createPrimitiveMesh } from '@forgeax/engine/geometry';

import {
  createModifiers, createState, deployRun, projection, reset, setArena, step,
  stepAll, updateView, EMPTY_STEP_INPUT,
  MINIMAP, VIEW_H, VIEW_W, screenToWorld, worldToScreen,
  snapshotRun, makeRunInventory,
  type Deployment, type RunLoadout, type RunCommand,
} from './simulation.ts';
import { leftoverDeathDrops, settleOnDeath, type LeftoverItem } from '../combat/death-drop.ts';
import { itemDef, itemFields, type ItemFields } from '../meta/inventory.ts';
import { collectDrop } from '../combat/run-inventory.ts';
import { paint } from './paint.ts';
import { HEAL_KEY, POTION_KEY, SKILL_KEYS } from '../shared/constants.ts';
import { planCastApproach, type ApproachState } from './cast-approach.ts';
import { skillDef } from '../combat/skills.ts';
import { isSilentSmash } from '../combat/passives.ts';
import { weaponSpec } from '../combat/attack-spec.ts';
import { activeWeapon, syncWeaponSlots } from '../combat/state.ts';
import { moveGoalOf, moveSpeedOf } from '../combat/movement.ts';
import { refreshHover } from '../combat/simulation.ts';
import { lockedFlags } from '../combat/status.ts';
import { monsterRow } from '../combat/loot.ts';
import { say } from '../combat/effects.ts';
import { arena } from '../resource/maps/arena.generated.ts';
import { testArena } from '../resource/maps/arena-test.ts';
// 帧同步：固定步长 + **服务器帧钟驱动的执行队列** + hash 对账。
// 这些模块刻意不 import 任何引擎类型 —— 它们只是算数和数据结构，能在 node 里单测。
import {
  CATCHUP_EXIT_TICKS, CATCHUP_TRIGGER_TICKS, MAX_CATCHUP_STEPS, NET_HZ, SOLO_HZ,
  addTime, clearDebt, createStepClock, forceStep, seekClock, setRate, takeStep,
} from '../net/step-clock.ts';
import {
  NO_SKILL, NO_SWITCH, PROTOCOL_RULESET, decodePacket, encodeBatch,
  toStepInput, type InputFrame, type RunCmdFrame,
} from '../net/input-frame.ts';
import { assembleInputs } from '../net/assemble-inputs.ts';
import {
  capture as captureInput, createInputLatch, take as takeLatched,
  type RawInput,
} from '../net/input-latch.ts';
import { hasActivity } from '../net/intent-filter.ts';
import { IMMEDIATE_EXECUTION } from '../net/low-latency.ts';
import { renderAlpha } from './interp.ts';
import {
  queueBodySpriteWarmup, stepSpriteWarmup, vaultWarden,
} from './voxel.ts';
// 渲染层移动追随器：逻辑执行给出「目标 + 这段逻辑的平均速度」，渲染帧自己走过去。
// 只影响画面位置（V 层），不进 S / 不进 hash / 不参与判定。
import {
  createActorCell, createVisualMotion, flushActorCell, noteActorStep,
  resetVisualMotion, stepActorCell, stepVisualMotion, syncVisualTarget,
  type ActorCell,
} from './visual-motion.ts';
import { cameraFor } from '../combat/world.ts';
import { gmSpawnMonster } from './gm-spawn.ts';
import {
  DEFAULT_LOOKAHEAD, accept as acceptFrame, canStep, contiguous,
  createSyncDriver, pendingTicks, requestReplay, reset as resetSync,
  take as takeSync, type SyncDriver,
} from '../net/sync-driver.ts';
import { HASH_INTERVAL_TICKS, hashGameParts, hashGameState } from '../net/state-hash.ts';
import { createRemotePlayer, spawnPointFor, type PeerSnapshot } from '../combat/players.ts';
import { decodeBase64, encodeBase64 } from '../net/base64.ts';

const PACKAGE_ID = definePackageId('019fb7ce-3d00-7000-8000-000000000001');

/**
 * Same-origin channel between the single-page meta shell (main window) and
 * this Engine Worker. BroadcastChannel is a Web standard available in both
 * realms, so no engine-private API or extra frontend root is required.
 */
export const RUN_CHANNEL = 'forgeax-arena-run';

/*
 * 怪物侧音效**全部复用**玩家侧已接入的 35 个 kind，不新增 wav。
 * 键是权威表字段，值以技能/弹道的实际表现对上素材库 description：
 *  - 键来自 `monster.xlsx::projectile`（普攻弹道）与
 *    `monster_skill.xlsx::projectile`（8 个 projectile 技能），就是弹道 specId；
 *  - burst 技能的键是 `monster-skills.ts::BURST_FX` 写进 skillFx 的 kind。
 */
const MONSTER_SHOT_SFX: Readonly<Record<string, string>> = Object.freeze({
  // 普攻弹道：骷髅弓手 / 骷髅法师·祭司·司钥·骨笛 / 灰烬投石者
  monster_arrow: 'arrow_shot',        // 放箭 → crossbow shot
  monster_bolt: 'staff_attack',       // 法术弹 → magic materialize / energy pop
  heavy_slag: 'ult_apollo',           // 重渣落地留火 → 箭雨引爆
  // 怪物技能（monster_skill.xlsx 的 8 个 projectile）
  fireball: 'ember_bolt',             // 火球 → fireball launch
  silence_orb: 'spark_call',          // 禁魔诅咒 → 挂印/封印
  petrify_gaze: 'ult_dionysus',       // 石化凝视 → 砸落 + 石化
  cinder: 'ember_bolt',               // 落烬发射是 orb 火团 → fireball launch（落地另补一声）
  tide_spear: 'tide_splash',          // 潮鞭 → 扇形水浪
  tide_pool: 'foam_bind',             // 涌泉 → 泡沫池
  vault_decree_orb: 'divine_edict',   // 缄库敕令 → 雷走廊 + 敕令印
  volley: 'ult_apollo',               // 焚库余烬落地留火 → 箭雨引爆
});
const MONSTER_BURST_SFX: Readonly<Record<string, string>> = Object.freeze({
  sunder: 'ult_dionysus',             // 贴脸重砸（缴械）→ 砸落
  tartarus_eruption: 'ult_ares',      // 炉心爆燃 → 火柱 + 火海
  vault_quake: 'tactical_wall',       // 圣库震落（眩晕）→ 整圈震开
  vault_brand: 'spark_call',          // 贪渎烙印 → 挂印
});

// `type` (not `interface`) so it satisfies the JSON-shaped GameProjectionValue
// index signature required by registerRead.
export type RunResult = {
  /** `extracted` = 从传送门撤离；`cleared` = 主线清场；`gameOver` = 阵亡 / 超时。 */
  outcome: 'cleared' | 'extracted' | 'gameOver';
  /** 失败原因：阵亡 / 900 秒没撤离 / 主动放弃。壳层用它区分文案。 */
  reason?: 'dead' | 'timedOut' | 'giveUp';
  /**
   * 玩家是**主动点「放弃比赛」**离场的（来自 `Player.giveUp`，两端同源）。
   * 壳层据此直接回大厅并真正退房间，不再弹「返回大厅」确认面板；
   * 被打死 / 超时那两种失败仍保留面板，等玩家点返回才算离开战斗。
   */
  giveUp?: boolean;
  /**
   * 联机 PVP 的**按玩家**阵亡结算：死者当场爆装、5 秒后可以回大厅，但本局
   * 没结束、其他人照常玩。壳层收到它不能直接 `settle()` 回大厅，要先弹
   * 「撤离失败」面板，等死者点「返回大厅」才结算并真正离开房间。
   * （`s.gameOver` 全程没置过，所以这里必须带一个独立的标记。）
   */
  pvpDeath?: boolean;
  /**
   * 联机 PVP 的**按玩家**成功撤离：本人从世界消失、整份战利品带回，本局
   * 没结束、其他人照常玩。壳层据此在成功面板里说明「其他玩家仍在局内」。
   * 与 `pvpDeath` 一样，只有撤离者那一端会收到带这个标记的 result。
   */
  pvpExtract?: boolean;
  lootLog: { monsterId: string; itemId: string; name: string; quality: string }[];
  kills: number;
  /**
   * 本局获得的经验（设计 6.1：等级只来自击杀经验）。主窗口把它交给
   * `talent/` 结算升级与星图点；失败的一局**照样给经验** —— 死一次不该
   * 连成长都没有，那是搜打撤里最劝退的挫败感叠加。
   */
  xp: number;
  /** 本局地图 id：主线首通点数按它去重（同一关只给一次）。 */
  stage: string;
  /** The WHOLE run inventory; present only on a clear, null on a loss. */
  loadout: RunLoadout | null;
  /**
   * 失败时**仍然带回家**的部分（设计 4）：保险格里的背包物品；主线阵亡是整份。
   * 副本 / 搜打撤阵亡时它是 `{ 空背包 + 十个空槽 }` 或只有几瓶药。
   */
  kept?: RunLoadout | null;
  /**
   * 失败时**丢下**的部分。副本把它写进死亡掉落槽（下次进本捡回一次），
   * 搜打撤直接消失。主线阵亡为空数组。
   */
  /** 整份实例字段（遗物的唯一形态）：不许在这里再裁一次字段。 */
  lost?: ItemFields[];
  /** 阵亡位置（世界像素）；副本用它决定遗物落在哪。 */
  deathAt?: { x: number; y: number } | null;
  /** 地上还没捡走的遗物（撤离时仍留在副本里，下次进来还在）。 */
  deathDropLeft?: LeftoverItem[];
};

/** A discarded / not-yet-deployed run owns nothing. */
const EMPTY_RUN: RunLoadout = {
  bag: [],
  equipped: Array.from({ length: 10 }, () => null),
  activeWeaponSlot: 0,
};

export const game: Plugin = {
  name: 'game/arena',
  inject: ['world', 'assets', 'gameHost'],
  apply(ctx) {
    const world = ctx.world;
    const assets = ctx.assets;
    const host = ctx.gameHost;
    if (assets === undefined) throw new Error('game/arena requires the Assets service');

    // Mouse-driven games need a free cursor, not pointer lock.
    host?.setPointerLockAllowed?.(false);

    /**
     * Render density, in whole multiples of the 1280x720 layout.
     *
     * The canvas is the ONLY surface the engine samples, and it used to be
     * locked at 1280x720 and stretched to whatever the window happened to be
     * (1.25x at 1600x900, 1.5x at 1080p). A non-integer bilinear upscale smears
     * every voxel edge and every Chinese glyph, and the bigger the monitor the
     * worse it gets -- that is the "resolution looks low" half of the problem.
     * Painting at an integer multiple and letting the GPU scale DOWN instead
     * keeps lines hard: 1280x720 stays the sole layout authority (all gameplay,
     * HUD and input code is untouched), only the sampling density moves.
     *
     * 2x is the ceiling on purpose: 2560x1440 is 3.7M pixels to upload per
     * frame, which is the most this 2D painter should push. Raising it further
     * belongs with finer art (a smaller voxel unit), not with this one change.
     *
     * ## 2026-11-22：默认 1x（**实测 2x 把呈现帧率打到 4 fps**）
     *
     * 用户录屏（1920×1350 窗口）逐帧算灰度差：**每 7~8 帧整幅跳一次
     * （diff 12~13），中间连续 7 帧只有 0.0x** —— 真实呈现 ≈ 4 fps。
     * 同一时刻角标自报 `间隔 6.9ms / 绘 1.4ms / 渲染 142/s`：`paint()` 确实
     * 每 7 ms 跑一次，只是**画完的东西上不了屏**。
     *
     * 原因就在这个倍数：`ceil(canvasW / 1280)` 只在窗口**大于** 1280 时给 2，
     * 而那正是最不该超采样的场景 —— 画面本来就要被放大显示。1920 宽的窗口
     * 渲染 2560×1440，每帧上传 14.7 MB，乘以 142 fps ≈ **2 GB/s** 的纹理上传，
     * 任何 GPU/合成链都顶不住，只能每 250 ms 吐一帧。
     *
     * 收益是什么？像素风 + 整数相机下，2x 只是把边缘锐度提高一档，在 1920 窗口
     * 上肉眼几乎看不出；代价却是 4 倍像素、4 倍上传。所以默认降到 1x。
     * 想要锐度可以把这里改回 2 —— 但先确认你的机器扛得住上传，否则就是拿
     * 60 fps 换一档看不出的锐度。
     */
    const RENDER_SCALE_MAX = 1;
    const surface = new OffscreenCanvas(VIEW_W, VIEW_H);
    let surfaceScale = 1;
    const resizeSurface = (scale: number): void => {
      if (scale === surfaceScale) return;
      surfaceScale = scale;
      // Assigning width/height resets the 2D state (transform, smoothing); both
      // are re-established every frame right before `paint`, so nothing is lost.
      surface.width = VIEW_W * scale;
      surface.height = VIEW_H * scale;
    };
    const context = surface.getContext('2d');
    if (context === null) throw new Error('game/arena requires a Canvas 2D context');
    const painter = context as unknown as CanvasRenderingContext2D;
    // The small flat fixture keeps automated acceptance runs alive; the real
    // playable LDtk arena is selected by `deploy` below.
    const state = createState({ map: testArena });

    /**
     * **纯本地视图状态 `V`**（不属于 `GameState` / `S`）。
     *
     * 大地图只是「本机正在看哪一层」的模态覆盖层：按 M 只切本机画面，
     * 不写进世界状态、不进输入帧、不进 hash。联机时 A 开着地图、B 没开，
     * 两端各自渲染，世界状态仍逐位一致。这是 docs/net-sync-design.md §1.1
     * 的 `S` / `V` 分层，别把它放回 `state`。
     */
    const view = {
      bigMap: false,
      /**
       * 落点技能「两步下达」的**纯本机 V 层**状态。不写 GameState、不进 hash、
       * 不进输入帧本体，只决定「这一帧广播移动指令还是技能指令」。
       */
      castApproach: null as ApproachState | null,
    };

    /**
     * 验收脚本的**只读观察投影**：`S` 的世界状态 + `V` 的本地视图位。
     * `viewBigMap` 只给自动化断言看，不来自 `GameState`、不进输入帧、不进 hash、
     * 不参与 `step()`；`projection()` 本身仍然只序列化 `S`。
     */
    const readProjection = () => ({
      ...projection(state),
      viewBigMap: view.bigMap,
      /** 只读诊断：两步下达是否挂起（null = 没有待发）。不进 step / 不进 hash。 */
      castApproach: view.castApproach === null ? null : {
        slot: view.castApproach.slot,
        name: view.castApproach.name,
        aimX: view.castApproach.aimX,
        aimY: view.castApproach.aimY,
        reach: view.castApproach.reach,
      },
      // 只读诊断：验收脚本靠它区分「单机 60 Hz / 联机 24 Hz」，以及量实际推进速率。
      // 它不进 `step()`、不进 hash、不影响任何判定。
      tick: stepClock.tick,
      hz: stepClock.hz,
      /** 画面用的插值位置（与 `playerWorld` 不等即证明插值生效）。 */
      drawX: lastDrawPos.x,
      drawY: lastDrawPos.y,
      /** 渲染进度 0..1：0 = 画的是上一步，1 = 画的是当前步（怪仍按它插值）。 */
      alpha: renderAlpha(stepClock.acc, stepClock.dt),
      /**
       * 渲染层追随器的诊断（只读，不进 `S`）：
       * `drawSpeed` 是这一帧画出去的速度，稳态应 ≈ 玩家走速，补帧时才接近 1.3 倍；
       * `drawGap` 是画面位置与逻辑位置的距离，稳态 ≈ 一个逻辑步，不该持续变大。
       */
      drawSpeed: visual.lastSpeed,
      drawGap: (() => {
        const dx = state.player.x - lastDrawPos.x;
        const dy = state.player.y - lastDrawPos.y;
        return Math.sqrt(dx * dx + dy * dy);
      })(),
      /**
       * 被追随器接管的**非本机**实体数（远端玩家 + 怪），以及它们当中
       * 「画面位置 vs 逻辑位置」的最大距离。稳态应 ≈ 一个逻辑步，不该持续变大。
       */
      visualActors: actorCells.size,
      actorMaxGap: (() => {
        let worst = 0;
        for (const [ent, cell] of actorCells) {
          const dx = ent.x - cell.motion.x;
          const dy = ent.y - cell.motion.y;
          const gapPx = Math.sqrt(dx * dx + dy * dy);
          if (gapPx > worst) worst = gapPx;
        }
        return worst;
      })(),
      /**
       * 渲染帧间隔与绘制耗时（毫秒，均做过指数平滑）。
       *
       * 只读诊断：用来回答「画面为什么慢」—— 间隔大而绘制小说明引擎没给帧，
       * 绘制吃满间隔才是 `paint()` 的问题。不进 `S`、不进 hash、不参与判定。
       */
      frameGapMs: netStat.frameGapMs,
      paintMs: netStat.paintMs,
    });

    // Last pointer position seen in the input snapshot. The snapshot carries a
    // position only on frames where the browser delivered a pointer event; a
    // frame that reports justPressed/justReleased WITHOUT one would otherwise
    // drop the click entirely (no press to resolve, no hover to report).
    let lastPointer: { x: number; y: number } | null = null;

    /**
     * 主窗口局内面板发来的一条待发背包命令（**纯本机 V 层**）。
     * 绝不在这里直接改 runInventory：下一次输入采样把它编码进输入帧，
     * 服务器贴帧号广播后，两端在 stepAll 的同一逻辑帧执行。
     */
    let pendingRunCmd: RunCommand | null = null;
    /**
     * 主窗口点「放弃比赛」后挂起的一条一次性边沿（纯本机 V 层）。
     * 和背包命令一样只在这里排队，下一次输入采样编码进输入帧；
     * 服务器贴帧广播后两端同帧 `retirePlayer()`，绝不在本机直接改世界。
     */
    let pendingGiveUp = false;

    /** 仅供验收夹具 `gmGive` 生成唯一 uid；不进 S、不参与帧同步。 */
    let gmGiveSeq = 0;
    // Last hover index announced to the presentation realm. The pointer style
    // itself lives in the page (an Engine Worker has no `document` and no
    // canvas), so a change is the only thing worth broadcasting.
    let lastHover: number | null = null;
    // `attack` 覆盖怪 / 可破坏物 / 对方玩家，与 `index` 分开：指箱子时
    // `hoverEnemy` 是 null，但这一下点下去是「砸」，照样要显示攻击光标。
    let lastCursorAttack: boolean | null = null;
    /**
     * 地上散落物的详情悬浮卡：和剑光标一样只在悬停目标变化时上报一次。
     * Worker 没有 DOM，卡片由主窗口复用背包那张 `#fx-item-tip` 画；
     * 这里只把这一件 Drop 的实例字段读出来，纯 V 层、不写 S、不进 hash。
     */
    let lastHoverDrop: string | null = null;
    // 局内属性面板的移动速度：只在取整后的值变化时上报，不是逐帧状态流。
    let lastRunSpeed: number | null = null;
    // V 层音效：按声源 id 记录 stride 增量，节流上报听者与全体声源状态。
    const sfxStrides = new Map<string, { stride: number; at: number }>();
    let sfxLastSent = '';
    let sfxLastFrame = 0;
    // 一次性音效的上升沿快照：只读渲染帧上的 S 状态，纯 V 层，不写状态、不进 hash。
    // 技能用 skillBar 冷却的 0→CD 抬升（每帧递减，起手是唯一上升沿），
    // 闪避用 p.dodge，远程用 projectileStats.playerFired，砸箱用 destructibles.broken。
    const sfxOncePrev = new Map<string, { cd: number[] }>();
    const sfxPrevDodge = new Map<string, number>();
    let sfxPrevFired = -1;
    let sfxPrevMeAttackFx = -1;
    const sfxBrokenUids = new Set<string>();
    /** 砸箱归属快照（纯 V 层）：砸开那帧判定层已清 intent，留上一帧的 uid → 玩家 id。 */
    const sfxSmashOwner = new Map<string, string>();
    // 怪物侧：弹道 id / burst fx 对象身份 / 骷髅 swing（按数组下标）/ 玩家 hurt。
    const sfxPrevShotIds = new Set<string>();
    const sfxPrevFx = new Set<object>();
    const sfxPrevSwing = new Map<number, number>();
    const sfxPrevHurt = new Map<string, number>();
    const sfxPrevZoneUids = new Set<number>();
    let sfxFirstFrame = true;

    // Meta <-> run bridge. `lastResult` is posted to the shell exactly once
    // per run (on cleared / gameOver) and read back by playthrough assertions.
    let lastResult: RunResult | null = null;
    let resultSent = false;
    // While the mandatory login overlay is up the arena must not advance:
    // otherwise the skeletons would quietly kill an unattended player before
    // anyone has logged in. `unlock` resets to a clean run on successful auth.
    let locked = false;
    // Platform lifecycle pause (publishing validation). Kept INDEPENDENT of
    // `locked`: `unlock` resets to a fresh run, which a resume must never do.
    let paused = false;
    /**
     * **单机副本「暂停」按钮**（壳层 `runPause` / `runResume`）。与平台生命周期
     * `paused` 各自独立，互不覆盖：宿主验证用的 pause/resume 不该被玩家按钮
     * 解掉，玩家暂停也不该被宿主回执清掉。
     *
     * 纯主循环驱动层开关：不进 `S`、不进 `SHARED_KEYS`、不进输入帧、不进 hash。
     * 冻结的是 `step` 推进（动作 / 冷却 / 倒计时 / 怪 / 门全走同一份 dt），
     * 联机一律拒绝 —— 帧钟在服务器，客户端冻住只会攒 backlog 与补帧。
     */
    let userPaused = false;
    /**
     * **「未开局」呈现态（纯 V 层，不进 `S` / 不进 hash / 不参与判定）**。
     *
     * 产品流程恒为「启动 → 登录门禁 → 局外配装/匹配 → 出征」，`#login-gate`
     * 全屏不透明只是把画布**挡住**，并没有让引擎停下来：Worker 从第一帧起就
     * 用 `createState()` 的默认夹具图（`testArena`）跑模拟、画整幅、每帧上传
     * 纹理。联机又把 `setArena` 延后到 CVM 快照到齐，于是 `showBattle(true)`
     * 把壳层变透明后，这张图会露出来一闪。
     *
     * 口径：竞技场地图**只在出征成功后**出现；登录界面 / 局外大厅 / 联机等
     * 快照这三段，绘制出口只留一层纯色，且不重复上传纹理。`deployed` 恢复绘制。
     *
     * `shellAttached` 区分验收通道：`forgeax project play` 是**裸页**，没有
     * meta-ui 壳层，不会发 `hello` / 带 `shell` 的 `deploy`，playthrough 正是
     * 靠「不 deploy 也能画夹具图」截图与断言的（主 playthrough 第一步就截图）。
     * 所以默认值必须保持 true，只有确认带壳才切到未开局态。
     */
    let shellAttached = false;
    /** 本进程里有没有成功出征过（单机 deploy 或联机 `tryDeployFromSeat`）。 */
    let hasDeployed = false;
    let worldVisible = true;
    /** 纯色已经上传过一次就没必要再传（内容没变），这一帧连 `texture.update()` 都省。 */
    let blankPainted = false;
    /**
     * **新局首帧回执（纯 V 层）**：`deployed` 是在 `deployRun()` 之后同步发的，
     * 那一刻新世界还没画进纹理。壳层 `.fx-battle-pending` 要等到这一帧
     * `paint()` + `texture.update()` 完成、收到 `firstFrame` 才揭开画布，
     * 否则露出画布与首帧绘制之间仍有几帧窗口能看到上一局残留。
     * 只在两处「世界真的建好」时置位，不读不写 S / 不进 hash。
     */
    let firstFramePending = false;
    let lastRunSignature = '';
    // 星图乘区：只在 deploy 时换一次（设计 6.4「局内不能换 build」）。
    let modifiers = createModifiers([]);
    /* ---------------------- 帧同步状态（P2） ---------------------- */

    /**
     * 固定步长时钟。单机也用它 —— 这是「同一份输入 → 同一份结果」的地基，
     * 而单机同样需要它：可变 dt 会让重放、回放、验收脚本全部不可复现。
     */
    // 初始按**单机**帧率起：还没进联机局时跑的就是纯本地逻辑（PVE / 主线）。
    // 进联机局由 `armTimeline()` 用 `setRate(NET_HZ)` 切过去。
    const stepClock = createStepClock(SOLO_HZ);
    /**
     * 局内 GM · 整体倍速（**仅单机副本**）。只放大喂给 `stepClock` 的墙钟 delta，
     * 等价于「同样一秒跑 2/4/8 倍逻辑步」：动作、冷却、倒计时、怪、传送门分档
     * 全部走同一份 dt 驱动的时间轴，不用逐个系统改数值。
     *
     * 这是**本机 V 层调试开关**：不进 `S`、不进 `SHARED_KEYS`、不进输入帧、不进 hash；
     * 联机下 `advanceNet` 完全不读它，帧钟仍归服务器。单机没有对账对象，
     * 所以放大墙钟不会破坏「同一份输入 → 同一份结果」。
     */
    let gmTimeScale = 1;
    /** 一帧渲染采到的输入，按逻辑步分发（边沿只给第一个步）。 */
    const latch = createInputLatch();
    /**
     * 上一逻辑步之前的位置快照：**所有在场实体**（本机 / 远端玩家 / 怪），按对象引用索引。
     *
     * 用途只有一个 —— 算「这一步它走了多远」，作为那段逻辑的平均速度 `V`。
     * 不进 `S`、不进 hash、不进帧。
     */
    let prevActors = new Map<object, { x: number; y: number }>();
    /**
     * 最后一次**真正画出去**的玩家位置。它和 `state.player` 不相等就说明插值在起作用
     * （只读诊断：验收脚本靠它证明「画面不是每 41.7 ms 跳一次」，而不是只看「没崩」）。
     */
    let lastDrawPos = { x: 0, y: 0 };

    /**
     * **渲染层移动追随器**（`V` 层，不进 `S` / 不进 hash / 不参与判定）。
     *
     * 逻辑执行完只给出两个东西：玩家**最终位置**、以及这一段逻辑的**平均速度**。
     * 渲染帧从这里出发朝目标走：稳态按 `V` 匀速，补帧时用 `1.3V` 拉近，
     * 走到就贴住。规则与理由全在 `visual-motion.ts` 顶部。
     *
     * 为什么不是「插值」：插值的位置由 `acc` 推导，补帧时一次跑 6 步会表现为
     * 画面快进；这里用有限超速平滑拉近，画面不跳。
     */
    let visual = createVisualMotion(state.player.x, state.player.y);

    /**
     * 本渲染帧内执行过的逻辑步数 / 玩家走过的总路程（px）。
     *
     * `步数 > 0` 才把「目标 + 平均速度」同步给追随器：一帧跑 6 步时 `V` 仍是
     * 205，而不是 1224 —— 平均速度是「这段逻辑走过的路程 ÷ 这段逻辑的总时间」。
     */
    let frameSteps = 0;
    let frameTravel = 0;

    /**
     * **非本机实体**的视觉追踪单元（远端玩家 + 怪），按对象引用索引。
     *
     * 为什么按引用而不是 id：`Skeleton` 没有稳定 id，而对象引用在整个生命周期里
     * 唯一；远端玩家也有稳定 `id`，但统一用引用可以少一条分支。
     *
     * 本机玩家不在里面：它只有一份，用 `frameTravel / frameSteps` 直接算，且相机
     * 要单独跟它。三者共用同一套速度规则，所以画面表现一致。
     */
    const actorCells = new Map<{ x: number; y: number }, ActorCell>();

    /**
     * **飞行体**的视觉追踪单元，按 `Projectile.id`（`shot-N`）索引。
     *
     * 与 `actorCells` 按对象引用索引不同：`advanceProjectiles()` 每逻辑步都用
     * `{ ...source }` 造一批新对象，引用每步都变，只有表里的 `id` 是稳定的。
     * 同理 `prevProjectiles` 记的是「上一步之前」的位置，也按 id 存。
     *
     * 为什么需要它：逻辑定步 24Hz、箭速 620px/s ⇒ 每步跳 ~26px，而绘制是
     * 60/144fps。玩家 / 怪 / 相机早已有追随器，飞行体一直直接画 `S` 里的位置，
     * 于是两次逻辑步之间的渲染帧全画同一个点，箭看起来一卡一卡。
     * 这里补的同样是 V 层：不进 `S`、不进 hash、不参与判定。
     */
    const projectileCells = new Map<string, ActorCell>();
    let prevProjectiles = new Map<string, { x: number; y: number }>();

    /**
     * 追随器需要硬切的标记：新局 / 传送 / 换图 / 解锁重置时置位，绘制前消费。
     * 用标记而不是立刻 reset，是因为 `deploy` 改出生坐标发生在 `clearPrevPositions()`
     * **之后**，提前 reset 会切到旧坐标。
     */
    let visualNeedsSnap = true;
    /** 上一渲染帧看到的疾行回程 fx 引用：只在换新对象时硬切一次。 */
    let lastReturnFx: typeof state.skillFx[number] | null = null;

    /** 把本帧累计的逻辑位移交给追随器。没有执行过逻辑步就什么都不做（目标没变）。 */
    function flushVisualTarget(): void {
      if (frameSteps > 0) {
        const spanSeconds = frameSteps * stepClock.dt;
        syncVisualTarget(
          visual,
          state.player.x,
          state.player.y,
          spanSeconds > 0 ? frameTravel / spanSeconds : 0,
        );
        frameSteps = 0;
        frameTravel = 0;
      }
      // 远端玩家与怪：各自的目标与平均速度，同一个口径。
      for (const [ent, cell] of actorCells) {
        flushActorCell(cell, ent.x, ent.y, stepClock.dt);
      }
      // 飞行体：只 flush 还活着的。命中 / 撞墙 / 飞满射程的那一发已从
      // `s.projectiles` 移除，它的单元由 `pruneActorCells()` 丢掉 —— 画面按
      // 逻辑判定帧收尾，不会让一支已经结算的箭继续飞。
      for (const p of state.projectiles) {
        const cell = projectileCells.get(p.id);
        if (cell !== undefined) flushActorCell(cell, p.x, p.y, stepClock.dt);
      }
    }

    /** 每执行一步之前调一次：把「这一步之前」所有在场实体的位置记下来。 */
    function capturePrevPositions(): void {
      const snapshot = new Map<object, { x: number; y: number }>();
      for (const p of state.players) snapshot.set(p, { x: p.x, y: p.y });
      for (const sk of state.skeletons) snapshot.set(sk, { x: sk.x, y: sk.y });
      prevActors = snapshot;
      const shots = new Map<string, { x: number; y: number }>();
      for (const p of state.projectiles) shots.set(p.id, { x: p.x, y: p.y });
      prevProjectiles = shots;
    }

    /**
     * 每执行一步之后调一次：给**非本机**实体记账（这一步走了多远 + 几步）。
     * 本机玩家走 `frameTravel / frameSteps`，不在这里，因为它还要带相机。
     *
     * 首次见到的实体只建单元、不记位移：它的 `motion` 初值就是当前位置，
     * 不会从 (0,0) 飞过来。
     */
    function noteActorSteps(): void {
      for (const p of state.players) {
        if (p === state.player) continue;
        const cell = actorCells.get(p);
        if (cell === undefined) {
          actorCells.set(p, createActorCell(p.x, p.y));
          continue;
        }
        noteActorStep(cell, prevActors.get(p), p);
      }
      for (const sk of state.skeletons) {
        const cell = actorCells.get(sk);
        if (cell === undefined) {
          actorCells.set(sk, createActorCell(sk.x, sk.y));
          continue;
        }
        noteActorStep(cell, prevActors.get(sk), sk);
      }
      // 飞行体按 id 记账：新出手的那一发只建单元（初值就是发射后的位置），
      // 不把「凭空出现」算成一段位移，否则 V 会虚高、画面冲一下。
      for (const p of state.projectiles) {
        const cell = projectileCells.get(p.id);
        if (cell === undefined) {
          projectileCells.set(p.id, createActorCell(p.x, p.y));
          continue;
        }
        noteActorStep(cell, prevProjectiles.get(p.id), p);
      }
    }

    /** 已经离场的实体（怪被打死移出数组 / 远端退局）要把追踪单元一起丢掉。 */
    function pruneActorCells(): void {
      if (actorCells.size === 0) return;
      const alive = new Set<{ x: number; y: number }>();
      for (const p of state.players) alive.add(p);
      for (const sk of state.skeletons) alive.add(sk);
      for (const key of actorCells.keys()) {
        if (!alive.has(key)) actorCells.delete(key);
      }
      // 已经结算 / 消散的飞行体：单元一起丢掉，画面上立刻按判定帧收尾。
      if (projectileCells.size > 0) {
        const flying = new Set<string>();
        for (const p of state.projectiles) flying.add(p.id);
        for (const id of projectileCells.keys()) {
          if (!flying.has(id)) projectileCells.delete(id);
        }
      }
    }

    /**
     * 新一局 / 瞬移：丢掉上一帧位置，否则插值会把角色从旧局的位置拉过来。
     *
     * 追随器同样要硬切（`visualNeedsSnap`）：它有自己的持久状态，不清就会
     * 从上一局 / 上一个出生点滑过来。标记在 `paintWithInterp` 开头消费，
     * 因为 `deploy` 会在调用本函数**之后**才改出生坐标。
     */
    function clearPrevPositions(): void {
      prevActors = new Map();
      actorCells.clear();
      projectileCells.clear();
      prevProjectiles = new Map();
      visualNeedsSnap = true;
    }

    /**
     * 带着**渲染层追随器**画一帧：把视觉位置临时写进实体，画完在 `finally` 里还原。
     *
     * 三类对象共用同一套速度规则（`visual-motion.ts`）：本机玩家走 `visual`，
     * 远端玩家与怪走 `actorCells` 里各自的单元，飞行体走 `projectileCells`。
     * 所以「自己的移动、队友的移动、怪的移动、箭与火球的飞行」在 60/144 fps 下
     * 都是连续位移，补帧时也都不跳。
     *
     * 飞行体的视觉位置同样临时写进 `p.x/p.y`，`paint.ts` 的迷雾裁剪
     * （`inSight`）、地面影子、拖尾与旋转角度因而全部读同一份视觉坐标，
     * 不会出现「箭身平滑了、影子还在跳」或雾边缘闪现。
     *
     * 安全性：`paint` 是同步的、主循环最后一步；期间没有别的代码读 `S`。
     * 判定永远用真实位置（`step()` 已经跑完），这里改的只是绘制用的那一瞬。
     */
    function paintWithInterp(dtRender: number, draw: () => void): void {
      // 疾行回程是逻辑瞬移：TELEPORT_PX 只对 >240px 硬切，近距会被追随器平滑
      // 追成「快速拖拽回去」。专属 fx 出现即强制硬切，与距离无关。
      const returnFx = state.skillFx.find((f) => f.kind === 'athenaReturn');
      if (returnFx !== undefined && returnFx !== lastReturnFx) clearPrevPositions();
      lastReturnFx = returnFx ?? null;
      if (visualNeedsSnap) {
        resetVisualMotion(visual, state.player.x, state.player.y);
        visualNeedsSnap = false;
        frameSteps = 0;
        frameTravel = 0;
      }
      pruneActorCells();
      const drawn = stepVisualMotion(visual, dtRender, stepClock.dt);
      const realPlayer = { x: state.player.x, y: state.player.y };
      const realCamera = { x: state.camera.x, y: state.camera.y };
      const realActors: { ent: { x: number; y: number }; x: number; y: number }[] = [];
      for (const [ent, cell] of actorCells) {
        const pose = stepActorCell(cell, dtRender, stepClock.dt);
        realActors.push({ ent, x: ent.x, y: ent.y });
        ent.x = pose.x;
        ent.y = pose.y;
      }
      const realShots: { ent: { x: number; y: number }; x: number; y: number }[] = [];
      if (projectileCells.size > 0) {
        const byId = new Map(state.projectiles.map((p) => [p.id, p]));
        for (const [id, cell] of projectileCells) {
          const p = byId.get(id);
          if (p === undefined) continue;
          const pose = stepActorCell(cell, dtRender, stepClock.dt);
          realShots.push({ ent: p, x: p.x, y: p.y });
          p.x = pose.x;
          p.y = pose.y;
        }
      }
      lastDrawPos = { x: drawn.x, y: drawn.y };
      try {
        state.player.x = drawn.x;
        state.player.y = drawn.y;
        // 相机必须跟**画出去的位置**：跟逻辑位置的话，玩家会离开屏幕中心，
        // 而且偏移量逐帧变化 = 相机抽搐（2026-11-23 踩过）。
        const camera = cameraFor(state.world, drawn.x, drawn.y);
        state.camera.x = camera.x;
        state.camera.y = camera.y;
        draw();
      } finally {
        state.player.x = realPlayer.x;
        state.player.y = realPlayer.y;
        state.camera.x = realCamera.x;
        state.camera.y = realCamera.y;
        for (const entry of realActors) {
          entry.ent.x = entry.x;
          entry.ent.y = entry.y;
        }
        for (const entry of realShots) {
          entry.ent.x = entry.x;
          entry.ent.y = entry.y;
        }
      }
    }

    /** 联机中：服务器帧钟已经接上，帧号由服务器广播决定。 */
    let netActive = false;
    /** 平台给的座号。服务端广播里的 playerId 与它必须一致。 */
    let netPlayerId = '';
    /**
     * 执行指针。**只因为「执行了服务器广播的一帧」而前进**，所以它永远不可能
     * 超过服务器已经广播过的最大帧号 —— 这不是靠检查保证的，是结构上做不到。
     */
    let driver: SyncDriver = createSyncDriver(0, DEFAULT_LOOKAHEAD);
    /** 在场 peer（座位名单）。 */
    let netPeers = new Set<string>();
    /** peer 的显示名（服务端 broadcast 里带过来），只用于头顶标签。 */
    const netPeerNames = new Map<string, string>();
    /**
     * 还没打包发走的**意图**。注意它不带帧号：服务器贴到哪一帧就是哪一帧，
     * 客户端没有资格决定（`docs/net-sync-v2.md` §2.2）。
     *
     * **没有操作的帧不进这里，也不发空帧**：服务器那一帧里没有我 = 空输入，
     * 语义等价；而队列是 FIFO 的，前面堆空意图会让我真正按下的那一下晚几十帧。
     */
    let netOutbox: InputFrame[] = [];
    /** 上一次真的发出去的意图；`hasActivity` 拿它做基准判断「有没有变化」。 */
    let lastIntent: InputFrame | null = null;
    /**
     * 意图采样累加器。**与执行节拍解耦**：执行会被服务器卡住，但采样不能停 ——
     * 停了就等于「我一卡，我的操作也跟着停」，恢复后那段时间是彻底的空白。
     */
    let intentAcc = 0;
    /** 下一条意图的序号。只用于服务端去重与诊断，不参与任何判定。 */
    let nextIntentSeq = 0;
    /**
     * 参战名单是否已经确定。联机局在名单到达**之前不能推进**：否则会把它当
     * 单机跑，等对方入座时我这边已经跑出几百帧，两端帧号永远对不上。
     */
    let netSeatSettled = false;
    /** 对端上报的开局装备快照（id -> 快照）。收齐之前不许开时间轴。 */
    const netPeerSnapshots = new Map<string, PeerSnapshot>();
    /**
     * **本机自己那份**开局快照（relay 下发，来源是 CVM）。
     *
     * PVP 铁律：本机不能拿「自己的东西」影响世界。`runInventory` / `starSkills`
     * / `maxHp` 全在 `state-hash.ts::PLAYER_KEYS` 里，本机若用本地 deployment 建，
     * 就等于两端各有一个「我」—— 第一帧 hash 就在 `players` 分项上分叉。
     * 所以本机也由这一份构造，本地 deployment 只贡献 seed / 关卡类型 / 遗物。
     */
    let netSelfSnapshot: PeerSnapshot | null = null;
    /**
     * 联机局「出征消息到过」的凭证。2026-12-04 起**不带任何本地数据**：
     * 种子 / 关卡由房间服务下发，装备与星图由云端下发的每座位快照给，
     * 副本遗物在 PVP 里根本不该存在（它会进 s.drops、进 hash）。
     * 门禁需要这个非空标记判断「deploy 与 netSeat 的时序」，所以留一个空凭证。
     */
    let pendingDeployment: { readonly arrived: true } | null = null;
    /** 本局是否已经 `deployRun()`（世界建好）。没有它就不重建远端、不放行门禁。 */
    let netDeployed = false;
    /**
     * 全局种子 / 关卡类型：**服务端下发**（relay 从 CVM 的 `matches.seed` / `mode`
     * 取的）。两者都在 `state-hash.ts::SHARED_KEYS` 里 —— 客户端自己带一份
     * deployment 就等于每台机器算自己的世界。`null` = 还没到，不许开局。
     */
    let netSeed: number | null = null;
    let netKind: string | null = null;
    /**
     * 本局掉落 uid 的 key（2026-12-26）：和 seed / kind 一样由 relay 下发、进 hash，
     * 客户端不许用本机时间自己算。null = 还没到，不许开局。
     */
    let netKey: string | null = null;
    /** deploy 已执行、正在等全员快照；这段时间冻结推进。 */
    let awaitingLoadouts = false;
    let loadoutWaitFrames = 0;
    /**
     * deploy 说「这一局是联机」，但 `netSeat` 还没到。
     *
     * 这段窗口里**绝不能**走单机分支：`netActive` 是座位消息的副作用，
     * 它晚到一次就会让一局联机被当成 PVE 起在世界里。pendingOnline 由主窗口
     * 的 `online` 字段置位，`applySeat` 一到就清 —— 正确性只依赖"主窗口知道
     * 自己在匹配"，不依赖两条 BroadcastChannel 消息的到达顺序。
     */
    let pendingOnline = false;
    /** 上一次写进黑匣子的座位组合键（避免每次 netSeat 重发都记一条）。 */
    let lastSeatTrace = '';
    /** 上一次记录的「建世界还在等什么」（`tryDeployFromSeat` 每帧都可能被调用）。 */
    let lastDeployWait = '';
    /** 联机诊断：主窗口的 `host.net.status()` 只读这些数，不重复计数。 */
    const netStat = {
      /** 真正执行的帧数。只可能是服务器给过的帧。 */
      ticks: 0,
      /** 采到并发出的意图条数（**只有有操作的帧才算**）。 */
      intentsOut: 0,
      /** 采到但「没有任何操作」因此没发的帧数。远大于 intentsOut = 玩家在挂机。 */
      idleFrames: 0,
      framesOut: 0, framesIn: 0,
      /** 服务器帧号领先执行指针多少（= 播放缓冲 + 网络延迟）。 */
      lead: 0,
      /** 收到过的最大服务器帧号。 */
      highest: 0,
      /** 已经执行过、又被重发过来的帧（replay 与实时流重叠时正常出现）。 */
      stale: 0,
      duplicates: 0,
      hashes: 0, flushes: 0, localEdges: 0, localMouse: 0,
      /** 补帧请求次数。持续增长 = 一直在丢包。 */
      replays: 0,
      /**
       * 开局门禁超时、被迫用空快照开局的次数（正常应恒为 0）。
       *
       * 一旦 > 0，这局两端可能带着不同属性开局 ⇒ hash 必然分叉。它只做诊断：
       * 修法要服务器仲裁，见 `docs/net-sync-design.md` §10.6。
       */
      loadoutVoided: 0,
      /** 当前缺口大小（已经看到更高帧号但中间有洞的帧数）。 */
      gap: 0,
      /** 兼容旧诊断面板的字段：v2 不再「丢时间」，恒为 0。 */
      melted: 0,
      /** 兼容旧面板：迟到帧在 v2 里由补帧通道处理，这里的值等于 `stale`。 */
      lateFrames: 0,
      /**
       * 真正画出去的帧数（`paintWithInterp` 的调用次数，含插值分支）。
       * 与 `framesIn` 一起给主窗口算两个帧率：收包帧率 / 渲染帧率。
       */
      renderFrames: 0,
      /**
       * 采到 pointerUp 边沿的帧数。与 `localEdges`（按下）对照用：
       * 只有 down 没有 up = 点击永远不结算（`movement.ts` 的点击分支靠 up 触发），
       * 表现正是「点了完全不动」。
       */
      localUps: 0,
      /**
       * 执行时**没在广播帧里找到本机**的次数。持续增长说明服务器贴的 key 与
       * `netPlayerId` 对不上 —— 玩家会看到自己操作全部失效、对方却能动。
       */
      localMiss: 0,
      /**
       * 进入追帧模式的渲染帧数。持续增长说明一直追不上（积压不降），
       * 稳定不涨 = 只在开局的短暂积压里追了一次，正常。
       */
      catchUpFrames: 0,
      /**
       * 本渲染帧与上一渲染帧的墙钟间隔（指数平滑，毫秒）。**只用于诊断**。
       *
       * 为什么要它：`renderFrames` 算出来的渲染帧率只能说明「画得慢」，
       * 说不清是「引擎没给我帧」（rAF 被节流 / 标签页被遮挡 / 宿主 iframe
       * 不可见）还是「我画得慢」。两者的处理和结论完全不同：
       * - 间隔 ≈ 6.9ms（144Hz）~16.7ms（60Hz）而渲染帧率很低 → 是 `paintMs` 高
       * - 间隔本身就已经是 300~1000ms → 根本没拿到帧，别改绘制代码
       */
      frameGapMs: 0,
      /**
       * 实际渲染密度（1 = 1280×720 画布，2 = 2560×1440）。**只用于诊断**。
       *
       * 它决定了每帧要往 GPU 传多少像素：2x 是 4 倍上传量。2026-11-22 的
       * 「画面每 250ms 才跳一次」就是 2x 造成的，所以角标必须能看见这个数 ——
       * 否则改了 `RENDER_SCALE_MAX` 也没法确认到底生效没有。
       */
      surfaceScale: 1,
      /**
       * 当前渲染插值进度 0..1（`renderAlpha(acc, dt)`）。**只用于诊断**。
       *
       * 它是「画面到底平不平滑」的唯一直接证据：恒为 0 意味着一直在画上一步的
       * 位置，插值形同不存在 —— 画面会退化成 24 Hz 逐帧跳跃，而渲染/执行帧率
       * 全都显示正常。`acc` 曾长期为负，就是这个值恒 0 的成因。
       */
      alpha: 0,
      /**
       * 上一帧 `paint()` 的实际耗时（指数平滑，毫秒）。**只用于诊断**。
       *
       * 它和 `frameGapMs` 是一对：`paintMs / frameGapMs` 接近 1 就是「绘制把
       * 这一帧吃满了」，接近 0 就是「时间花在别处」。别用它做任何判定。
       */
      paintMs: 0,
    };
    /** 是否正在追帧（跨渲染帧的滞回状态，见 `CATCHUP_TRIGGER/EXIT_TICKS`）。 */
    let catchingUp = false;
    /** 上一渲染帧的墙钟时刻（`performance.now`）。帧间隔诊断用，不进 S。 */
    let lastFrameAt = 0;

    function rebuildPeers(): void {
      syncRemotes();
    }

    /**
     * 本局全体座位名单（按 id 排序）：出生槽位分配用，与帧同步 `I_all` 同一套顺序。
     * `netPeers` 来自 relay 广播的完整名单，`netPlayerId` 自己也在里面；两端同一份
     * 名单 + 同一个进 hash 的 `spawnBase` ⇒ 每个人算出同一个出生点。
     */
    function netRoster(): string[] {
      const ids = new Set(netPeers);
      if (netPlayerId) ids.add(netPlayerId);
      return [...ids].sort();
    }

    /**
     * 让「看得见的影子角色」跟上参战名单：新来的人补一个，走了的人删掉。
     * 位置只在首次创建时定（全体名单排序后的出生槽位），之后完全由输入驱动 ——
     * 两端算出来是同一个起点，所以不会出现「A 眼里 B 在左、B 眼里自己在右」。
     */
    function syncRemotes(): void {
      // 远端玩家现在是 `state.players` 里的**真玩家**，不再是独立的影子数组。
      // 这里只负责「名单 → 实体」：缺的补上，走了的删掉，位置一个都不动
      // （位置只能由 step() 算出来，谁都不许在这里写坐标）。
      if (!netActive) {
        if (state.players.length > 1) {
          state.players = state.players.filter((p) => p.id === state.me);
        }
        return;
      }
      const spawn = state.spawnBase;
      const roster = netRoster();
      const keep: typeof state.players = [state.player];
      for (const id of [...netPeers].sort()) {
        if (id === netPlayerId || id === state.me) continue;
        const existing = state.players.find((p) => p.id === id);
        if (existing) {
          existing.name = netPeerNames.get(id) || existing.name;
          keep.push(existing);
          continue;
        }
        keep.push(createRemotePlayer(
          id,
          netPeerNames.get(id) || id.slice(0, 6),
          spawn,
          netPeerSnapshots.get(id),
          // 传 world 才会做可站性检查：`spawnOffset` 有一个方向正对着 arena
          // 出生点左边的墙，不检查会让玩家一出生就卡死。
          state.world,
          // 全体名单决定槽位号：本机 deploy 与这里必须用同一份，否则坐标进 hash 就分叉。
          roster,
        ));
      }
      state.players = keep;
    }

    /**
     * 座位/参战名单变化。开局（active=true 且之前不是联机）时重置整条时间轴：
     * 联机局的 tick 必须从 0 起，两端才对得上 —— 一局一清。
     */
    function applySeat(msg: {
      active?: boolean; playerId?: string;
      peers?: ({ id: string; name?: string; snapshot?: PeerSnapshot } | string)[];
      /** 本机自己那份快照（relay 下发，来源 CVM）。 */
      self?: PeerSnapshot | null;
      /** 全局种子（服务端权威）。 */
      seed?: number | null;
      /** 关卡类型（服务端权威，由匹配模式推导）。 */
      kind?: string | null;
      /** 本局掉落 uid 的 key（服务端权威，随 seed 一起下发）。 */
      key?: string | null;
    }): void {
      if (msg.active !== true) {
        netActive = false;
        pendingOnline = false;
        state.online = false;
        netSeatSettled = false;
        netPlayerId = '';
        // 回到单机：身份也还原成 'p0'，别把上一局的座位 id 带进本地局。
        state.player.id = 'p0';
        state.me = 'p0';
        netPeers.clear();
        netPeerNames.clear();
        netPeerSnapshots.clear();
        // 本机那份快照、待部署配置、部署标志都是**这一局**的，一并清掉。
        netSelfSnapshot = null;
        pendingDeployment = null;
        netDeployed = false;
        netSeed = null;
        netKind = null;
        netKey = null;
        awaitingLoadouts = false;
        hasDeployed = false;
        // 退出联机 = 回大厅：世界不再该被画出来（下一句会清掉全部座位状态）。
        if (shellAttached) worldVisible = false;
        netOutbox = [];
        intentAcc = 0;
        lastIntent = null;
        driver = createSyncDriver(0, DEFAULT_LOOKAHEAD);
        // 回到纯本地：帧率切回 60 Hz，帧号重新由墙钟推进。
        setRate(stepClock, SOLO_HZ);
        state.players = state.players.filter((p) => p.id === state.me);
        return;
      }
      const starting = !netActive;
      netActive = true;
      // 座位消息到了：deploy 里挂起的「等座位」窗口结束，后续只看 netActive。
      pendingOnline = false;
      if (starting) {
        /* 新一局：上一局的自快照 / 世界参数绝不能带过来，否则会拿旧装备建世界。
         *
         * **刻意不清 `pendingDeployment`**：deploy 消息可能比第一条 netSeat 先到
         * （Worker 晚启动、主窗口握手重发都会打乱顺序），它挂的是**本局**的
         * deathDrop / stars。清掉后 `tryDeployFromSeat()` 因 `!pendingDeployment`
         * 永远建不了世界 ⇒ `netDeployed=false` ⇒ 门禁不放行 ⇒ 301 帧作废整局。
         * 上一局的残留由上面 `msg.active !== true` 那条分支负责清。
         */
        netSelfSnapshot = null;
        netDeployed = false;
        netSeed = null;
        netKind = null;
        netKey = null;
        hasDeployed = false;
        // 新一局的世界还没建（要等 CVM 快照 + 服务端 seed/kind），别把上一局
        // 的正式地图 / 默认夹具图继续画在那儿。
        if (shellAttached) worldVisible = false;
      }
      state.online = true;
      netPlayerId = msg.playerId || netPlayerId;
      // **本机玩家也必须用座位 id**。以前本机恒为 'p0'、远端用真实座位 id，
      // 于是 A 的 players 是 {p0, B_id}、B 的是 {p0, A_id} —— 按 id 排序的
      // `hashGameState` 必然报分叉（玩家进 hash 之前看不出来）。
      if (netPlayerId && state.player.id !== netPlayerId) {
        state.player.id = netPlayerId;
        state.me = netPlayerId;
      }
      const list = Array.isArray(msg.peers) ? msg.peers : [];
      // **自己那份快照**（relay 下发，来源 CVM）：本机的装备/星图只能来自它。
      if (msg.self && typeof msg.self === 'object') {
        netSelfSnapshot = sanitizePeerSnapshot(msg.self as PeerSnapshot, 'self');
      }
      // 世界参数同理：种子与关卡类型只能听服务端的。
      if (typeof msg.seed === 'number' && Number.isFinite(msg.seed)) netSeed = msg.seed;
      if (typeof msg.kind === 'string' && msg.kind) netKind = msg.kind;
      if (typeof msg.key === 'string' && msg.key) netKey = msg.key;
      netPeers = new Set<string>();
      netPeerNames.clear();
      for (const entry of list) {
        const id = typeof entry === 'string' ? entry : entry?.id;
        if (!id) continue;
        netPeers.add(id);
        if (typeof entry !== 'string') {
          if (entry.name) netPeerNames.set(id, entry.name);
          if (entry.snapshot) {
            netPeerSnapshots.set(id, sanitizePeerSnapshot(entry.snapshot as PeerSnapshot, id));
          }
        }
      }
      if (list.length > 0) netSeatSettled = true;
      /*
       * 座位是开局链路的「上半场」：谁到了、自己那份快照有没有、世界参数
       * 有没有下发。这三件事任缺一件，`tryDeployFromSeat` 都不会建世界。
       * 消息会重复投递（签名变化 / Worker 重连会再问一次），所以按组合键去重。
       */
      const seatKey = `${list.length}|${msg.self ? 1 : 0}|${netSeed ?? 'n'}|${netKind ?? 'n'}|${netKey ?? 'n'}|${netPeers.size}`;
      if (seatKey !== lastSeatTrace) {
        lastSeatTrace = seatKey;
        trace('seat', {
          peers: list.map((entry) => {
            const id = typeof entry === 'string' ? entry : entry?.id;
            return (id || '').slice(0, 8)
              + (typeof entry !== 'string' && entry?.snapshot ? ':snap' : ':none');
          }),
          self: msg.self ? 'snap' : 'none',
          seed: netSeed,
          kind: netKind,
          key: netKey,
          settled: netSeatSettled,
        });
      }
      // 联机局：自己的快照到了才建世界（`deploy` 只是把 seed/kind 挂起）。
      tryDeployFromSeat();
      /*
       * 快照是帧 0 的前置数据，只有引擎自己知道缺不缺。缺就主动要一份
       * 一对一回包（主窗口只转发 + 节流），不等主窗口自判、更不重开全房广播窗口。
       * 门禁块里另有按帧节流的持续重试，防止回包 / ack 丢了之后没人再要。
       */
      if (netActive && !loadoutsReady()) channel?.postMessage({ type: 'snapshotNeed' });
      // 世界还没建时不重建远端、不 arm 时间轴 —— 那时候 `spawnPointFor` 用的
      // 还是夹具地图，建出来的影子会在错误的位置上。
      if (!netActive || netDeployed) {
        if (starting) armTimeline();
        rebuildPeers();
        // 有意不发任何「预热帧」：v2 里本机输入要等服务器贴帧再广播回来，本地
        // 没有需要预热的东西。硬发只会往服务器队列里灌几条开局空意图。
        // 名单没变、但这一轮带回了装备快照，也要试着放行门禁。
        tryArmAfterLoadouts();
      }
    }

    /**
     * 为「这一局」把时间轴归零，并预发前 delay 帧。
     *
     * **两个入口都必须调用它**：第一条带名单的 `netSeat`，以及 `deploy`（新局开始）。
     *
     * 只挂在 `netSeat` 上会死锁 —— 如果上一局结束时 `netActive` 还是 true，
     * 新局到来时 `starting` 为 false，预热就再也不会执行；同时 `deploy` 分支
     * 又把 `netOutbox` 清空，结果双方都在等对方的 tick 0，而谁都没有 tick 0
     * 的帧可发。2026-11-20 实测：角标停在 `tick 0 等 41612ms`，画面完全冻住。
     *
     * 重复调用是安全的：每次都会重建一条从 0 开始的时间轴并重发同样的预热帧。
     */
    /**
     * 开局门禁：**收齐所有人的装备快照才 armTimeline**。
     *
     * 装备加成会改 maxHp / maxMana / 伤害 / 射程，而玩家 hp 与怪的血量都进
     * hash —— 若 A 在 tick 0 就带着 B 的真实装备、B 却要晚几帧才拿到 A 的，
     * 这几帧算出来的状态两端必然不同，之后永远追不回来。
     */
    /**
     * PVP 快照必须自带星图（节点列表 + 技能列表），且只认云端下发那一份。
     * 缺了就拒绝开局：绝不能回落到主窗口本地算的星图，否则两端对同一个人
     * 会配出不同乘区（2026-12-04 神权敕令分叉的根因）。
     */
    function snapshotStarsReady(snap: PeerSnapshot | null | undefined): boolean {
      return snap !== null && snap !== undefined
        && Array.isArray(snap.stars?.nodes) && Array.isArray(snap.stars?.skills);
    }

    /**
     * PVP 座位快照只保留「云端下发的装备 + 星图」两项。
     * 旧客户端进房后自己上报的显式血蓝上限 / 技能栏一律丢弃：它们若被采用，
     * 每台机器会按自己那份建出不同的人，而这些字段进 PLAYER_KEYS / hash。
     * 丢弃时记一条黑匣子，方便确认还有旧包在跑。
     */
    function sanitizePeerSnapshot(snap: PeerSnapshot, who: string): PeerSnapshot {
      const stripped = snap.hpMax !== undefined || snap.manaMax !== undefined
        || snap.starSkills !== undefined;
      if (stripped) {
        trace('seat.snapshotStripped', {
          who,
          hpMax: snap.hpMax !== undefined,
          manaMax: snap.manaMax !== undefined,
          starSkills: snap.starSkills !== undefined,
        });
      }
      return { loadout: snap.loadout, stars: snap.stars };
    }

    function loadoutsReady(): boolean {
      // 没有对手也算「齐」：单人房间不该卡在门禁上。名单还没到由
      // `netSeatSettled` 冻结主循环，这里不用重复管。
      if (!snapshotStarsReady(netSelfSnapshot)) return false;
      for (const id of netPeers) {
        if (id === netPlayerId) continue;
        if (!snapshotStarsReady(netPeerSnapshots.get(id))) return false;
      }
      return true;
    }

    /**
     * 联机局：用**自己的那份快照**建世界（relay 下发，来源是 CVM）。
     *
     * 为什么不能用本地 deployment 的装备：`runInventory` / `weaponSlots` /
     * `starSkills` / `maxHp` 全在 `state-hash.ts::PLAYER_KEYS` 里。本机要是用
     * 本地副本建自己，就等于「我这端有个我、你那端有个我」—— 第一帧 hash 就在
     * `players` 分项上对不上。PVP 铁律：本机不许有自己的东西影响世界。
     *
     * 本地 deployment 只贡献 seed / 关卡类型 / 遗物（它们不是「我的装备」，
     * 而是这一局的参数）。
     */
    function tryDeployFromSeat(): void {
      /*
       * 「世界还没建」时把它在等什么记下来。这个函数被 applySeat 与 deploy
       * 各调一次，本身不刷屏；但组合状态变化时必须留痕 —— 开局卡死时，
       * 这一行能直接回答「是在等座位、等自己的快照，还是等 seed/kind」。
       */
      const waitKey = `${netActive ? 1 : 0}|${netDeployed ? 1 : 0}|${pendingDeployment ? 1 : 0}`
        + `|${netSelfSnapshot ? 1 : 0}|${netSeed === null ? 'n' : netSeed}|${netKind ?? 'n'}|${netKey ?? 'n'}`;
      if (waitKey !== lastDeployWait) {
        lastDeployWait = waitKey;
        const waiting = !netDeployed
          && (!netActive || !pendingDeployment || !netSelfSnapshot || netSeed === null || netKind === null || netKey === null);
        if (waiting) {
          trace('deploy.wait', {
            netActive,
            pendingOnline,
            self: netSelfSnapshot ? 'snap' : 'none',
            seed: netSeed,
            kind: netKind,
            key: netKey,
            pending: !!pendingDeployment,
          });
        }
      }
      if (!netActive || netDeployed || !pendingDeployment || !netSelfSnapshot) return;
      // 世界参数没到就不部署：宁可等（门禁超时会把本局作废），也不能用本地
      // seed / kind / key 先把世界建出来 —— 三者都在 hash 里。
      if (netSeed === null || netKind === null || netKey === null) return;
      const self = netSelfSnapshot;
      // 星图只认云端下发的自己那份快照，删掉了「回落本地出征消息」这条。
      // 缺 nodes / skills 就不建世界：门禁超时会作废整局，与缺装备快照同口径。
      if (!snapshotStarsReady(self)) {
        trace('deploy.wait', { reason: 'selfSnapshotMissingStars' });
        return;
      }
      const config: Deployment = {
        seed: netSeed,
        kind: netKind as Deployment['kind'],
        // 掉落 uid key 只认 relay 下发的那份（与 seed / kind 同源，进 hash）。
        runKey: netKey,
        // 不摆本地副本遗物（s.drops 进 hash）；装备与星图全部来自这份快照。
        loadout: self.loadout ?? undefined,
        stars: {
          nodes: [...(self.stars?.nodes ?? [])],
          skills: [...(self.stars?.skills ?? [])],
        },
      };
      // 联机演算按玩家实体上的 starNodes 现算乘区，全局这份保持空，
      // 免得残留上一局单机的乘区被误用。
      modifiers = createModifiers([]);
      // 正式地图与渲染缓存都等到这一刻才切：deploy 时若提前切，世界还没建，
      // 玩家会先看到一张"空地图"（旧行为被当成"进了 PVE 地图"）。
      setArena(state, arena);
      clearPrevPositions();
      deployRun(state, config);
      pendingDeployment = null;
      pendingOnline = false;
      netDeployed = true;
      // 世界真的建好了（正式地图 + 服务端参数），这一刻才恢复绘制。
      hasDeployed = true;
      worldVisible = true;
      trace('deployed', {
        seed: netSeed,
        kind: netKind,
        key: netKey,
        seedFromServer: true,
        player: netPlayerId.slice(0, 8),
      });
      // 出生槽位必须对**所有玩家**用同一套规则：名单按 id 排序 + 同一个 spawnBase，
      // 坐标进 hash。
      if (netPlayerId) {
        const at = spawnPointFor(state.world, netPlayerId, state.spawnBase, netRoster());
        state.player.x = at.x;
        state.player.y = at.y;
        state.player.intent.target = { x: at.x, y: at.y };
      }
      lastResult = null;
      resultSent = false;
      publishRunState(true);
      channel?.postMessage({ type: 'deployed', loadout: snapshotRun(state.runInventory) });
      firstFramePending = true;
    }

    function tryArmAfterLoadouts(): void {
      // `netDeployed` 也是必要条件：世界还没建（自己那份快照 / 服务端种子没到）
      // 就 arm 时间轴，等于在夹具地图上开跑，`runSeed` / `runKind` 还都是本地值。
      if (!netActive || !awaitingLoadouts || !netDeployed || !loadoutsReady()) return;
      awaitingLoadouts = false;
      // armTimeline 末尾 rebuildPeers() → syncRemotes()，那时快照已齐，
      // 远端玩家会带着**真实装备**被创建（而不是空背包占位）。
      armTimeline();
    }

    /** 兜底：对方没上报（旧客户端 / 消息丢了）也不能永久冻结，用空快照开局。 */
    /**
     * 有人没交开局装备快照：**拒绝开局**（用户 2026-11-24 拍板）。
     *
     * 旧实现在这里用空快照硬开：缺快照的人按默认属性建影子，从 tick 0 起他的
     * `hpMax / manaMax / starSkills` 就和本机认知不同 —— 两端 hash **必然分叉**，
     * 而且只在「有人中途掉线 / 从没上报」的局里出现，是最难查的一类。
     *
     * 现在改成：**不 armTimeline（不开局）**，上报原因，让主窗口把这局作废回大厅。
     * 局没了，但世界是干净的 —— 分叉比"这局重排"难处理得多。
     *
     * 至于"当事人已经离线所以交不出装备"：那条路由 CVM 补（点匹配时上传，
     * relay 按 matchId 拉，见 `game/server/source/index.ts::fetchCvmLoadouts`）。
     * 走到这里的只剩「CVM 也没有」的兜底情况。
     */
    function abortForMissingLoadouts(
      missing: string[], why: string, seatMissing = false,
    ): void {
      netStat.loadoutVoided = Math.max(1, missing.length);
      console.warn(
        `[net] 开局门禁超时（${loadoutWaitFrames} 帧）：${why}`
        + ' —— 拒绝开局，本局作废（不空快照硬开）',
      );
      /*
       * `missing` 用**真实人数**：以前 `Math.max(1, 0)` 会把「快照其实齐了、
       * 卡的是世界没建 / 座位丢了」也写成「缺 1 人」，把完全不同的故障
       * 压成同一句文案，只能继续猜。`why` 由调用处按真因分类。
       */
      channel?.postMessage({
        type: 'netLoadoutsMissing',
        missing: missing.length,
        seatMissing,
        why,
      });
      trace('gate.timeout', {
        frames: loadoutWaitFrames,
        missing: missing.length,
        why,
        seatMissing,
        peers: netPeers.size,
        snapshots: netPeerSnapshots.size,
        self: !!netSelfSnapshot,
        deployed: netDeployed,
        pending: !!pendingDeployment,
        settled: netSeatSettled,
        seed: netSeed,
        kind: netKind,
      });
    }

    function armTimeline(): void {
      if (!netActive || !netPlayerId) return;
      // `GameState` 没有 frame 字段：执行帧号在 netStat / stepClock 里，
      // 这里只记「谁、和几个人」建起了时间轴（帧号随后由 frame.first 记录）。
      trace('arm', { player: netPlayerId.slice(0, 8), peers: netPeers.size });
      // 切到**联机**帧率（24 Hz）：帧号从此由服务器推进。
      setRate(stepClock, NET_HZ);
      seekClock(stepClock, 0);
      // 执行指针归零：服务器的帧号也从 0 起，两边同一条时间轴。
      driver = createSyncDriver(0, DEFAULT_LOOKAHEAD);
      intentAcc = 0;
      nextIntentSeq = 0;
      // 旧影子还停在上一局的位置，要清掉。不清的后果不是「卡住」，而是更隐蔽的错：
      // 名单还在但角色是上一局的，两端算出来的状态从第一帧就不同。
      state.players = state.players.filter((p) => p.id === state.me);
      netOutbox = [];
      netStat.ticks = 0;
      netStat.intentsOut = 0;
      netStat.idleFrames = 0;
      lastIntent = null;
      netStat.framesOut = 0;
      netStat.framesIn = 0;
      netStat.hashes = 0;
      netStat.flushes = 0;
      netStat.localEdges = 0;
      netStat.localMouse = 0;
      netStat.localUps = 0;
      netStat.localMiss = 0;
      netStat.catchUpFrames = 0;
      catchingUp = false;
      lastFrameAt = 0;
      netStat.frameGapMs = 0;
      netStat.paintMs = 0;
      netStat.replays = 0;
      netStat.stale = 0;
      netStat.duplicates = 0;
      // 必须放在最后：用（已经填好的）netPeers 把名单和新影子补回来。
      rebuildPeers();
      // 时间轴重建 = 执行指针归零。让主窗口把「已投递水位」也清掉，否则窗口里
      // 还留着的旧帧会被当成「已经给过了」而永远不再投递。
      channel?.postMessage({ type: 'netResync' });
    }

    /**
     * 收到一批服务器广播的帧。**一个 tick 一个包**，包里是这个 tick 里每个
     * 玩家的意图（缺席者不在表里 = 空输入）。
     *
     * 这里刻意不区分「自己的」和「别人的」帧 —— v2 里它们是同一种东西，
     * 本机玩家的操作也要等服务器贴帧后广播回来才生效。
     */
    function applyFrames(batches: { tick: number; frames: { from: string; b: string }[] }[]): void {
      let rosterChanged = false;
      for (const batch of batches) {
        // 收到帧 = 名单确实存在。即便 netSeat 迟到/为空也要解锁，否则
        // 「等名单才推进 / 推进才有帧可收」会互相锁死。
        if (!netSeatSettled) netSeatSettled = true;
        const frames = new Map<string, InputFrame>();
        for (const entry of batch.frames) {
          if (entry.from !== netPlayerId && !netPeers.has(entry.from)) {
            netPeers.add(entry.from);
            rosterChanged = true;
          }
          const frame = decodeOneFrame(entry.b);
          if (frame) frames.set(entry.from, frame);
        }
        // **空桶必须照样 accept。** 服务器每帧都往窗口里写一条（见
        // `game/server/source/index.ts::onFrame` 的注释），全员没输入的帧就是
        // 空桶；客户端靠「收到第 N 帧」推进执行指针，跳过空帧 = 指针永远停在 0。
        // 2026-11-22 双人实测：进局后两人都不动 → 每帧空桶 → tick 卡在 0、
        // framesIn 0，而服务器侧已经跑到 tick 437 并在 47.5ms 稳定推进。
        const result = acceptFrame(driver, { tick: batch.tick, frames });
        // `framesIn` 数的是**帧**，不是帧里的意图条数：它是角标上「服务器
        // 帧率」的分子，一帧里有 1 个还是 2 个玩家都只算一帧。
        if (result === 'accepted') netStat.framesIn += 1;
        else if (result === 'stale') netStat.stale += 1;
        else netStat.duplicates += 1;
      }
      if (rosterChanged) rebuildPeers();
    }

    /** 补帧回包：`data` 是 `[[tick, [[playerId, base64], ...]], ...]`。 */
    function applyReplay(reply: { seq: number; data: [number, [string, string][]][] }): void {
      for (const [tick, entries] of reply.data) {
        const frames = new Map<string, InputFrame>();
        for (const [playerId, encoded] of entries) {
          const frame = decodeOneFrame(encoded);
          if (frame) frames.set(playerId, frame);
        }
        // 补帧块同理：空 entries 是「那个 tick 全员没输入」，不是「没补到」。
        // 跳过它，缺口就永远补不上，`missingRange` 会一直重请求同一段。
        const result = acceptFrame(driver, { tick, frames });
        if (result === 'accepted') netStat.framesIn += 1;
        else if (result === 'stale') netStat.stale += 1;
      }
      // 确认收到：服务端删掉这份回包，否则每轮广播都会重带一次。
      channel?.postMessage({ type: 'netReplayAck', seq: reply.seq });
    }

    /** 一个 base64 包 → 一帧。批量包里只有第一帧（服务器每帧一包）。 */
    function decodeOneFrame(encoded: string): InputFrame | null {
      const decoded = decodePacket(decodeBase64(encoded));
      if (decoded.kind === 'frame') return decoded.frame;
      if (decoded.kind === 'batch') return decoded.frames[0] ?? null;
      return null;
    }

    /** 每 60 tick 一次对账。单机只算不发（用来验证「同一 seed 两遍跑出同一个 hash」）。 */
    function reportHash(tick: number): void {
      if (tick <= 0 || tick % HASH_INTERVAL_TICKS !== 0) return;
      const hash = hashGameState(state, tick);
      netStat.hashes += 1;
      // 全状态分项指纹随总 hash 一起上报：服务端第一次记到分叉时就能回答
      // 「是怪 / 掉落 / 玩家 / 破坏物 / 其余共享世界哪一项先不同」，不用靠猜。
      channel?.postMessage({
        type: 'netHash', tick, hash, parts: hashGameParts(state), active: netActive,
      });
    }

    let netDiagAt = 0;
    function publishNetDiag(now: number): void {
      if (!netActive) return;
      if (now - netDiagAt < 1000) return;
      netDiagAt = now;
      const have = contiguous(driver);
      const lead = Math.max(0, driver.highestSeen - driver.nextTick);
      netStat.lead = lead;
      netStat.highest = driver.highestSeen;
      netStat.gap = Math.max(0, lead - have);
      netStat.lateFrames = netStat.stale;
      netStat.surfaceScale = surfaceScale;
      channel?.postMessage({
        type: 'netStat',
        stat: {
          ...netStat,
          /** 下一个要执行的帧号。永远 ≤ `highest`。 */
          tick: driver.nextTick,
          /** 1 = 现在没有可执行帧（在等服务器 / 在补帧）。 */
          waiting: canStep(driver) ? 0 : 1,
          /** 已看到更高帧号、但手里还缺的帧（最多列 16 个）。 */
          pending: pendingTicks(driver),
          peers: [...netPeers],
          /** 已经建出来的影子数量。与 peers 数量对照能区分「名单没到」和「影子没建」。 */
          remotes: Math.max(0, state.players.length - 1),
          /** 诊断：卡在 0 时用来一眼分辨「名单没到 / 主循环被锁 / 帧没发出去」。 */
          settled: netSeatSettled,
          outbox: netOutbox.length,
          flushes: netStat.flushes,
          locked,
          paused,
          /** 单机副本暂停按钮：验收 / 排障可直接读这份真源，不进 S / hash。 */
          userPaused,
        },
      });
    }

    /**
     * 单机推进：采一格走一格，**没有服务器**。`dt` 由 `stepClock` 给出
     * （`SOLO_HZ = NET_HZ = 24`，与联机共用一套行为基线），这让同一份操作在任何
     * 渲染帧率下跑出同一串位置，验收脚本才有意义。
     */
    function advanceSolo(delta: number): void {
      // GM 倍速只放大单机的墙钟输入；`addTime` 原有的 MAX_CATCHUP_STEPS 截断照旧
      // （60fps 下 8× = 3.2 步/渲染帧，不触顶；低帧率下被截到 6 步也不绕过保护）。
      // 输入侧不用改：input-latch 本来就支持「一渲染帧跑 N 步」，边沿只给第一步、
      // 持续态每步都读，倍速不会把一次点击变成多连击。
      addTime(stepClock, delta * gmTimeScale);
      while (takeStep(stepClock)) {
        const tick = stepClock.tick - 1;
        const frame = takeLatched(latch, tick);
        capturePrevPositions();
        const beforeX = state.player.x;
        const beforeY = state.player.y;
        step(state, stepClock.dt, toStepInput(frame), modifiers);
        const movedX = state.player.x - beforeX;
        const movedY = state.player.y - beforeY;
        frameTravel += Math.sqrt(movedX * movedX + movedY * movedY);
        frameSteps += 1;
        noteActorSteps();
        reportHash(tick);
      }
      flushVisualTarget();
    }

    /**
     * 联机推进：**只执行服务器广播过的连续帧**。
     *
     * 三件互不干扰的事，顺序不能换：
     *
     * 1. **采意图**（墙钟节拍，60 Hz，和执行解耦）。执行会被服务器卡住，但采样
     *    不能停 —— 停了就等于「我一卡，我的操作也跟着停」。意图不带帧号，
     *    而且**这一帧没有操作就不发**（`intent-filter.ts`）。
     * 2. **执行**：`canStep` 要求手里从 `nextTick` 起连续 `lookahead` 帧都齐了。
     *    临时低延迟模式 `lookahead = 1`（只要这一帧到了），旧模式 2。
     *    不够就**一帧都不走**（画面停住、操作无响应），而且时间**不扣** ——
     *    恢复后一次性补算。
     *    **执行仍按墙钟 `takeStep`（`acc >= dt`）**，不要改成「收到帧就立刻跑」：
     *    那样会让一帧内的 `S`（画面到逻辑目标的距离）突增，渲染层追随器只能用
     *    `1.3V` 慢慢追，反而持续落后；按 `dt` 稳定执行，稳态 `S` 才恒定在一个
     *    逻辑步。（旧理由「相机插值要求 alpha=1」自 2026-11-23 追随器上线后已失效，
     *    但结论一样，见 `net/low-latency.ts` 与 `docs/net-sync-v2.md` §8.8。）
     * 3. **补帧**：看到更高的帧号但中间有洞，立刻向服务器要。同一缺口有节流。
     *
     * 这里**没有**「等某个玩家」的语义。谁没交意图，那一帧他就是空输入，
     * 绝不让最慢的客户端决定全场帧率。
     */
    function advanceNet(delta: number): void {
      const now = Date.now();
      // ---- 1) 采意图：按墙钟走，不受执行卡顿影响 ----
      intentAcc += delta;
      let sampled = 0;
      while (intentAcc >= stepClock.dt && sampled < 8) {
        intentAcc -= stepClock.dt;
        sampled += 1;
        // 先取出这一帧（顺带清掉边沿），再判断值不值得发。
        const intent = takeLatched(latch, nextIntentSeq);
        if (!hasActivity(intent, lastIntent)) {
          netStat.idleFrames += 1;
          continue;
        }
        nextIntentSeq += 1;
        lastIntent = intent;
        if (intent.pointerDown) netStat.localEdges += 1;
        if (intent.pointerUp) netStat.localUps += 1;
        if (intent.mouse) netStat.localMouse += 1;
        netOutbox.push(intent);
        netStat.intentsOut += 1;
      }
      // 标签页被切走很久之后回来：`intentAcc` 会堆成几秒，一次灌几百条意图
      // 只会让服务器把它们贴到未来几百帧上。直接丢掉，玩家不会希望「回来
      // 之后自动跑完离开的那段」。
      if (intentAcc > stepClock.dt * 8) intentAcc = 0;
      flushOutbox();

      // ---- 2) 执行：只跑服务器给过的帧 ----
      // 收包即执行（`IMMEDIATE_EXECUTION`）时 `acc` 不参与执行，所以不累加墙钟；
      // 否则保持原样：墙钟攒够一个 `dt` 才走一步。
      if (!IMMEDIATE_EXECUTION) addTime(stepClock, delta);
      // 落后水位 = 服务器帧号 - 已执行帧号。收包即执行下它只反映**在途 + 未到的
      // 那几帧**（正常 0~1），不再等于「播放缓冲 + 抖动」。
      const backlog = Math.max(0, driver.highestSeen - driver.nextTick);
      // 滞回：>8 进追帧，追到 ≤3 才停。单边条件会让追帧跑一帧就退出、
      // 永远停在阈值下方（实测稳定 11 帧 = 458 ms 的点击迟滞）。
      if (backlog > CATCHUP_TRIGGER_TICKS) catchingUp = true;
      else if (backlog <= CATCHUP_EXIT_TICKS) catchingUp = false;
      const catchUp = catchingUp;
      if (catchUp) netStat.catchUpFrames += 1;
      let steps = 0;
      while (canStep(driver)) {
        if (steps >= MAX_CATCHUP_STEPS) break;
        // 收包即执行：不等墙钟，收到就吃；单帧仍是 6 步上限（一次切后台回来
        // 积压几十帧时，按 144 fps × 6 步/帧消化，不会一帧卡死）。
        // 否则非追赶时严格按墙钟，追赶时绕过 `acc`（`forceStep`）。
        if (!IMMEDIATE_EXECUTION && !catchUp && stepClock.acc + 1e-9 < stepClock.dt) break;
        const packet = takeSync(driver);
        if (!packet) break;
        if (IMMEDIATE_EXECUTION || catchUp) forceStep(stepClock);
        else takeStep(stepClock);
        // 服务器贴定的这一帧**原样**转成 `StepInput`，再按全体名单展开成完整
        // `I_all`。这里没有「本机 / 远端」之分：旧实现按 `netPlayerId` 拆成
        // `input` + `remoteInputs` 两张表，`step()` 里又只给本机垫空帧，两端各自
        // 只保证本机座位被模拟 —— 2026-11-22 PVP 分叉的根因。
        // **本机输入也来自这一帧广播**：没有预表现，玩家按下到生效要等一个回程，
        // 这是「不做预表现 + 不拥有自己的帧」的必然代价（`docs/net-sync-v2.md` §4）。
        const stamped = new Map<string, ReturnType<typeof toStepInput>>();
        for (const [peerId, frame] of packet.frames) stamped.set(peerId, toStepInput(frame));
        const inputs = assembleInputs(stamped, state.players, EMPTY_STEP_INPUT);
        if (!packet.frames.has(state.me)) netStat.localMiss += 1;
        capturePrevPositions();
        const beforeX = state.player.x;
        const beforeY = state.player.y;
        stepAll(state, stepClock.dt, inputs, modifiers);
        const movedX = state.player.x - beforeX;
        const movedY = state.player.y - beforeY;
        frameTravel += Math.sqrt(movedX * movedX + movedY * movedY);
        frameSteps += 1;
        noteActorSteps();
        // view-only: 本机鼠标只用于悬停环 / 相机，与死亡结算、UI 面板、血条一样
        // 属于 V 层，各随本机座位；不进帧、不进 hash、不参与世界演算。
        updateView(state, inputs.get(state.me) ?? EMPTY_STEP_INPUT);
        reportHash(packet.tick);
        netStat.ticks += 1;
        steps += 1;
      }

      /*
       * **`acc` 绝不能停在负数上。**
       *
       * `forceStep` 每步扣一个 `dt`（41.7ms），而 `addTime` 每渲染帧只加 6.9ms。
       * 只要 backlog 卡在「进追帧」与「退追帧」之间（实测稳定 8：`> 8` 才进，
       * `<= 3` 才出），而实时帧又是每帧只到 1 个 —— 每帧净欠约 35ms，几秒后
       * `acc` 就是大负数。
       *
       * 一旦为负，两个后果同时发生：
       * 1. 非追帧分支的 `acc + 1e-9 < dt` 永远成立 → **一步都走不了**，
       *    于是 backlog 涨过阈值又进追帧、跑几步又退出，来回振荡 = 走走停停；
       * 2. `renderAlpha(负数)` 恒等于 0 → 画面永远画「上一步」，**插值彻底失效**，
       *    从平滑移动退化成 24Hz 的逐帧跳跃。
       *
       * 而角标上「渲染 143/s、间隔 6.9ms、绘 1.4ms、领先 8」全都正常 ——
       * 因为引擎确实在画、时钟确实在走，**只是画出来的是同一个位置**。
       * 2026-11-22 用户实测「切后台回来走完补帧，之后一直卡且不恢复」就是它。
       *
       * 追帧的目的本来就是"多跑几步把积压吃掉"，多跑的那些步不该记成欠账。
       */
      clearDebt(stepClock);
      // 这一帧执行过的逻辑步 → 目标 + 平均速度，交给渲染层追随器。
      flushVisualTarget();
      netStat.alpha = renderAlpha(stepClock.acc, stepClock.dt);
      // ---- 3) 补帧：有洞就立刻要 ----
      const gap = requestReplay(driver, now);
      if (gap) {
        netStat.replays += 1;
        channel?.postMessage({ type: 'netReplay', from: gap.from, to: gap.to });
      }
    }

    /**
     * 有意图就立刻发。
     *
     * 以前是「攒够 3 条（50 ms）再发」，那是为了让包数跟 20 Hz 广播对齐。现在
     * 只在有操作时才产意图，攒批就等于让「点一下」白等两帧 —— 而一次操作一个包
     * 本来就不费什么（40 字节级），所以直接发。
     */
    function flushOutbox(): void {
      if (!netActive) {
        netOutbox.length = 0;
        return;
      }
      if (netOutbox.length === 0) return;
      const frames = netOutbox.splice(0, 16);
      netStat.framesOut += frames.length;
      netStat.flushes += 1;
      channel?.postMessage({
        type: 'netOut',
        // 第一条意图的序号。**不是帧号** —— 落在哪一帧由服务器决定。
        s: frames[0]!.seq,
        n: frames.length,
        b: encodeBase64(encodeBatch(frames)),
      });
    }

    let channel: BroadcastChannel | null = null;
    /**
     * Worker 侧黑匣子：开局判定的关键事实同时进控制台与主窗口的缓冲。
     *
     * 为什么需要：`deploy` 走单机还是联机、座位到没到、门禁在等谁 —— 这些
     * 全发生在 Engine Worker 的独立 JS 堆里，主窗口只能看到结果（报错文案）。
     * 没有这条通道，排查只能靠猜「netActive 那一刻是不是 false」。
     *
     * 只记**状态变化与失败原因**，不按帧记。
     */
    function trace(ev: string, data?: unknown): void {
      try { console.info(`[trace] worker.${ev}`, data ?? ''); } catch { /* 控制台不可用 */ }
      // `channel` 声明在这个函数之后（同一作用域），极早期调用会撞 TDZ；
      // 那一段本来也没有可广播的事件，吞掉即可。
      try { channel?.postMessage({ type: 'trace', src: 'worker', ev, data: data ?? null }); } catch { /* 早期 / 已关闭 */ }
    }
    /**
     * 局内 GM「一击必杀」的**唯一真源回执**：Worker 处理开关、拒绝联机、
     * 进联机局自动复位之后都发一条，壳层只按回执刷新按钮文字 / 高亮。
     * 这样「按钮显示开」与 `state.gmOneHitKill` 不会各自记一份状态。
     */
    function publishGmOneHitKill(): void {
      channel?.postMessage({ type: 'gmOneHitKillState', on: state.gmOneHitKill });
    }
    if (typeof BroadcastChannel !== 'undefined') {
      channel = new BroadcastChannel(RUN_CHANNEL);
      channel.onmessage = (event: MessageEvent) => {
        const msg = event.data as {
          type?: string;
          deployment?: Deployment;
          /**
           * deploy：这一局是不是联机（主窗口显式告知）。
           *
           * 不能靠 `netSeat` 是否已到推断 —— 那条消息晚一次，联机局就会被
           * 当成单机 PVE 起在世界里（用户 2026-11-24 实测）。
           */
          online?: boolean;
          /** deploy：这条消息来自 meta-ui 壳层（验收脚本自己发的 deploy 不带）。 */
          shell?: boolean;
          command?: RunCommand;
          /** runCommand / giveUp：主窗口点「放弃比赛」时带的一次性边沿。 */
          giveUp?: boolean;
          requestId?: number;
          /** netSeat：联机座位/参战名单（远端快照也在里面）。 */
          active?: boolean;
          playerId?: string;
          peers?: ({ id: string; name?: string; snapshot?: PeerSnapshot } | string)[];
          /** netSeat：**本机自己那份**开局快照（relay 下发，来源 CVM）。 */
          self?: PeerSnapshot | null;
          /** netSeat：服务端权威世界参数，三者都进 hash。 */
          seed?: number | null;
          kind?: string | null;
          /** netSeat：本局掉落 uid 的 key（relay 下发，进 hash）。 */
          key?: string | null;
          /** netIn：服务器广播的帧批次（一个 tick 一个包，含每个玩家的意图）。 */
          batches?: { tick: number; frames: { from: string; b: string }[] }[];
          /**
           * netIn 附带：服务器**逻辑帧号**（`state.frame`）。
           *
           * 为什么必须传：广播窗口只有最近 4 帧。页面切后台 / 断线一会儿，
           * 窗口早就跳过去了，客户端靠 `batches` 完全看不出「已经落后几百帧」。
           * 有了这个数才能算出缺口并向服务器要 replay —— 否则就是永久卡死。
           */
          srv?: number;
          /** netReplayData：补帧回包。 */
          replay?: { seq: number; data: [number, [string, string][]][] };
          /** gmSpawn：局内 GM 要召唤的怪物 id（monster.xlsx）。 */
          monsterId?: string;
          /** gmGive：仅供验收夹具，要发给局内的表内物品 id（item.xlsx）。 */
          defId?: string;
          /** gmTimeScale：局内 GM 整体倍速档位（1 = 恢复）。 */
          scale?: number;
          /** gmOneHitKill：局内 GM 一击必杀开关（true = 开，false = 关）。 */
          on?: boolean;
        } | null;
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'deploy') {
          // GM 倍速是本机调试态，不随出征重置就会跨局残留（上一局 8×、下一局仍 8×）。
          gmTimeScale = 1;
          // 暂停同理：新局一律解冻，并回执让壳层把胶囊 / 悬浮窗复位。
          userPaused = false;
          channel?.postMessage({ type: 'runPaused', on: false });
          /*
           * 部署期 sprite 预热：出征这一刻把守库者（112 格大体型）会用到的
           * (pose, yaw 档, flash) 组合排队，之后每渲染帧在 paint() 前分批烘焙。
           * 纯 V 层，只填 voxel.ts 的 spriteCache，不碰 S / hash / 判定。
           * 联机同样排队：世界还没建好也能先烘焙，与座位 / 快照链路无关。
           */
          queueBodySpriteWarmup(vaultWarden());
          /*
           * 进局一律收起大地图（`V` 层，不进 S / hash），并让壳层的大地图
           * 状态与本机重同步：Worker 不随出征重启，`view.bigMap` 会跨局残留，
           * 壳层若还留着 `fx-big-map-open` 就与画面不一致。
           */
          view.bigMap = false;
          channel?.postMessage({ type: 'viewBigMap', open: false });
          /*
           * 壳层出征：确认这是带 meta-ui 的生产 / 预览宿主。`hello` 一般会先到，
           * 但壳层注入时 Worker 可能还没建立监听（BroadcastChannel 无 backlog），
           * 所以 deploy 再兜一次 —— 只要局能开起来，这条 deploy 一定到过。
           * 验收脚本（`project play`）自己 post 的 deploy 不带 `shell`，不受影响。
           */
          if (msg.shell === true) shellAttached = true;
          // Real play always comes through the meta shell's deploy step, so
          // this is the single switch from the acceptance fixture to arena.ldtk.
          // The shell has ALREADY emptied its own bag + equipment; `loadout`
          // is the structured-cloned copy this Worker now owns exclusively.
          // （联机时这份 loadout 被忽略：装备必须来自 relay 下发的自己那份快照。）
          const incoming = msg.deployment ?? {};
          /*
           * **这一局是不是联机，由主窗口显式告知**，不能只看 `netActive`。
           *
           * `netSeat` 走 BroadcastChannel，虽然同一发送方保序，但 Worker 可能
           * 晚启动：`match-flow` 先 post `netSeat` 再点出征，Worker 若这时还没
           * 建立监听，第一条座位消息就丢了（靠 `netSeatRequest` 补，但 deploy
           * 已经先到）。那一刻 `netActive === false`，deploy 会走下面的单机分支
           * —— 用本地 seed / 关卡类型起一局 PVE。用户 2026-11-24 实测
           * 「两个人都进了 PVE 地图、互相看不见」就是这条。
           */
          const online = msg.online === true || netActive;
          if (online) {
            // 联机：先挂起，世界参数与装备都等 relay / CVM。
            // **不 setArena**：世界还没建，不能让画面先切到正式地图。
            trace('deploy.online', {
              fromShell: msg.online === true,
              netActive,
              kind: incoming.kind,
            });
            pendingOnline = true;
            hasDeployed = false;
            // 联机禁用局内 GM：上一局单机开过的一击必杀不能带进 PVP ——
            // 两端伤害结算口径不同会当场分叉。复位后回执同步壳层按钮。
            if (state.gmOneHitKill) {
              state.gmOneHitKill = false;
              publishGmOneHitKill();
            }
            // 联机从这一刻起就进入「未开局」：正式地图要等 `tryDeployFromSeat()`。
            // 壳层在这条消息之前已经 `showBattle(true)` 把画布露出来了，不能让
            // 默认夹具图占着画面。
            if (shellAttached) worldVisible = false;
            /*
             * **联机：不在这里 deployRun。**
             *
             * 装备与星图必须来自 relay 下发的「自己那份」快照（来源是 CVM）：
             * `runInventory / weaponSlots / starSkills / maxHp` 全在
             * `state-hash.ts::PLAYER_KEYS` 里，本机若用本地副本建自己，
             * 就等于两端各有一个「我」，第一帧 hash 就在 `players` 上分叉。
             *
             * 本地 deployment 只留 seed / 关卡类型 / 遗物 —— 它们是「这一局的参数」，
             * 不是「我的装备」。快照没到就挂起，到了由 `applySeat` 调
             * `tryDeployFromSeat()` 建世界。
             */
            /*
             * PVP 铁律（2026-12-04）：出征消息里的本地字段一律不采用。
             * 被忽略的项记进黑匣子，排障时能一眼看出「主窗口还在带旧字段」，
             * 但它们不会进世界、更不会进 hash。
             */
            trace('deploy.online.localIgnored', {
              seed: typeof incoming.seed === 'number',
              kind: typeof incoming.kind === 'string',
              runKey: typeof incoming.runKey === 'string',
              loadout: incoming.loadout !== undefined,
              stars: incoming.stars !== undefined,
              deathDrop: incoming.deathDrop !== undefined,
            });
            pendingDeployment = { arrived: true };
            netDeployed = false;
            awaitingLoadouts = true;
            loadoutWaitFrames = 0;
            tryDeployFromSeat();
            if (!netDeployed) return;
            tryArmAfterLoadouts();
            return;
          }
          // 单机（PVE 副本 / 主线）：本地 deployment 就是唯一来源。
          // 只有这条路才立刻切正式地图 —— 联机要等世界真的建出来。
          trace('deploy.solo', { netActive, pendingOnline, kind: incoming.kind });
          setArena(state, arena);
          clearPrevPositions();
          modifiers = createModifiers(incoming.stars?.nodes ?? []);
          deployRun(state, incoming);
          // 单机出征：世界同步建好，立刻恢复绘制。
          hasDeployed = true;
          worldVisible = true;
          lastResult = null;
          resultSent = false;
          publishRunState(true);
          channel?.postMessage({ type: 'deployed', loadout: snapshotRun(state.runInventory) });
          firstFramePending = true;
          {
            // 单机逻辑，锁 60 Hz。
            setRate(stepClock, SOLO_HZ);
            seekClock(stepClock, 0);
          }
        } else if (msg.type === 'runCommand' || msg.type === 'giveUp') {
          /*
           * 局内背包编辑（2026-12-04）：**不再本地立即改世界**。
           * 只把命令挂起，下一次输入采样编码进输入帧；服务器贴帧号广播后，
           * 两端在 stepAll 的同一逻辑帧按发起者实体执行。面板等 runState
           * 快照回来再刷新，与「不做预表现」的既有口径一致。
           *
           * `giveUp` 同一条链路：点「放弃比赛」不是本机私自切大厅，而是一条
           * 要由服务器贴帧的输入意图，别人才看得见爆出来的装备。
           */
          if (msg.type === 'giveUp' || msg.giveUp === true) {
            pendingGiveUp = true;
            trace('giveUp.queued', {});
          }
          if (msg.command !== undefined) {
            pendingRunCmd = msg.command as RunCommand;
            trace('runCmd.queued', { action: pendingRunCmd.action });
          }
        } else if (msg.type === 'gmOneHitKill') {
          /**
           * **局内 GM · 一击必杀（仅单机副本）**：和 gmSpawn / gmTimeScale 同级的
           * 局外管理动作，只写本机调试态 `state.gmOneHitKill`，不进输入帧、
           * 不进协议、不进 hash；伤害仍由 `damageSkeleton()` 唯一出口结算。
           * 联机一律拒绝并复位（否则两端结算口径不同 ⇒ 第一帧就分叉）。
           * 单机出征不复位：开启后一直生效，只有手动点关才恢复正常伤害。
           */
          if (netActive || pendingOnline) {
            state.gmOneHitKill = false;
            publishGmOneHitKill();
            trace('gmOneHitKill.rejectedOnline', { netActive, pendingOnline });
            return;
          }
          const on = msg.on === true;
          state.gmOneHitKill = on;
          say(state, on
            ? 'GM · 一击必杀已开启（手动关闭才恢复）'
            : 'GM · 一击必杀已关闭 · 恢复正常伤害');
          publishGmOneHitKill();
          trace('gmOneHitKill.ok', { on });
        } else if (msg.type === 'gmTimeScale') {
          /**
           * **局内 GM · 整体倍速（仅单机副本）**：与 gmSpawn 同级的局外管理动作，
           * 只改本机 `stepClock` 的墙钟输入，不动输入帧、不动协议、不进 hash。
           * 联机下必须拒绝并复位：帧钟由服务器贴帧（`advanceNet`），客户端自行
           * 加速等于填空分叉 + 对账失败，虽然 `advanceNet` 不读倍率也不能留着脏态。
           */
          if (netActive || pendingOnline) {
            gmTimeScale = 1;
            trace('gmTimeScale.rejectedOnline', { netActive, pendingOnline });
            return;
          }
          const scale = typeof msg.scale === 'number' ? msg.scale : NaN;
          if (![1, 2, 4, 8].includes(scale)) {
            trace('gmTimeScale.rejected', { scale: msg.scale });
            return;
          }
          gmTimeScale = scale;
          say(state, scale === 1 ? 'GM · 恢复正常速度' : `GM · ${scale}× 时间流逝`);
          trace('gmTimeScale.ok', { scale });
        } else if (msg.type === 'gmSpawn') {
          /**
           * **局内 GM 召唤（仅单机副本）**：壳层选好 monster.xlsx 的怪名后发一条，
           * 这里在两次逻辑帧之间把一只怪塞进 `S.skeletons`，位置按本机朝向。
           *
           * 它是局外管理动作（和 fixtureReset 同级），不走输入帧、不进任何协议：
           * 联机下 `skeletons` 进 hash，两端各自召唤必然分叉，所以直接拒绝。
           */
          if (netActive || pendingOnline) {
            trace('gmSpawn.rejectedOnline', { netActive, pendingOnline });
            return;
          }
          const monsterId = typeof msg.monsterId === 'string' ? msg.monsterId : '';
          if (!gmSpawnMonster(state, monsterId)) {
            trace('gmSpawn.rejected', { monsterId });
            return;
          }
          const spawned = state.skeletons[state.skeletons.length - 1]!;
          say(state, `GM · 召唤 ${monsterRow(monsterId)?.name ?? monsterId}`);
          trace('gmSpawn.ok', {
            monsterId, x: spawned.x, y: spawned.y, count: state.skeletons.length,
          });
        } else if (msg.type === 'gmGive') {
          /**
           * **仅供自动化验收夹具**：给局内发一件指定表内物品，走 `collectDrop()`
           * 的同一套「只有武器进武器槽」规则，不重开世界、不动输入帧、不改计数。
           * 三级抽取之后掉什么品类是随机的，「战斗磨损武器」这类步骤需要一个
           * 稳定的武器前提；与 `fixtureReset` / `gmSpawn` 同级，联机一律拒绝。
           */
          if (netActive || pendingOnline) {
            trace('gmGive.rejectedOnline', { netActive, pendingOnline });
            return;
          }
          const defId = typeof msg.defId === 'string' ? msg.defId : '';
          let name: string;
          try { name = itemDef(defId).name; } catch {
            trace('gmGive.rejected', { defId });
            return;
          }
          gmGiveSeq += 1;
          const res = collectDrop(state.runInventory, `gm-give-${gmGiveSeq}`, defId);
          syncWeaponSlots(state);
          say(state, `GM · 发出 ${name}`);
          trace('gmGive.ok', { defId, where: res.where });
        } else if (msg.type === 'gmEquip') {
          /**
           * **仅供自动化验收夹具**：把激活武器槽直接换成指定表内武器。
           * 技能武器门禁（2026-12-09）之后，验收脚本要按权能线换法杖 / 大剑 / 弓，
           * 而 `gmGive` 只补空槽、`fixtureReset` 会保留装备，做不到确定性切枪。
           * 与 gmGive / gmSpawn 同级：不动输入帧、不进任何生产分支，联机一律拒绝。
           */
          if (netActive || pendingOnline) {
            trace('gmEquip.rejectedOnline', { netActive, pendingOnline });
            return;
          }
          const defId = typeof msg.defId === 'string' ? msg.defId : '';
          let name: string;
          try { name = itemDef(defId).name; } catch {
            trace('gmEquip.rejected', { defId });
            return;
          }
          gmGiveSeq += 1;
          state.runInventory.equipped[0] = { uid: `gm-equip-${gmGiveSeq}`, defId };
          state.runInventory.activeWeaponSlot = 0;
          syncWeaponSlots(state);
          say(state, `GM · 装备 ${name}`);
          trace('gmEquip.ok', { defId });
        } else if (msg.type === 'fixtureReset') {
          /**
           * **仅供自动化验收夹具**：`playthrough*.mjs` 每一步都要从干净状态
           * 出发（怪回到出生点、计数器归零、技能冷却清空）。
           *
           * 这不是玩家功能：玩家按 R 已被彻底删除，`reset` 永远不进输入帧，
           * 也不出现在 `step()` 里。它只由验收脚本通过 BroadcastChannel
           * 显式调用，属于**局外管理动作**，与帧同步的 `F` 无关。
           * 生产宿主不会收到这条消息（只有验收脚本会发）。
           *
           * PVP 下**拒绝执行**（2026-12-04）：它会绕过服务器贴帧直接重建
           * 整个世界，两端各自 reset 一次就等于各跑一局。退局走 `abort` 分支。
           */
          if (netActive || pendingOnline) {
            trace('fixture.rejectedOnline', { netActive, pendingOnline });
            return;
          }
          reset(state);
          clearPrevPositions();
          setRate(stepClock, SOLO_HZ);
          seekClock(stepClock, 0);
          lastResult = null;
          resultSent = false;
          publishRunState(true);
        } else if (msg.type === 'abort') {
          // Returning to the lobby, refreshing or closing the preview is a
          // LOSS: the whole run state is discarded. The lobby is already empty.
          // 回大厅 = 未开局：画布不该停在这一局的最后一帧上。
          hasDeployed = false;
          if (shellAttached) worldVisible = false;
          state.runInventory = makeRunInventory(EMPTY_RUN);
          modifiers = createModifiers([]);
          reset(state);
          clearPrevPositions();
          setRate(stepClock, SOLO_HZ);
          seekClock(stepClock, 0);
          lastResult = null;
          resultSent = false;
          publishRunState(true);
        } else if (msg.type === 'idle') {
          /*
           * 正常结算回大厅（主窗口 `finishSettle()` 发）：只进「未开局」态。
           * 与 `abort` 的区别是**不 reset(state)** —— 后者会清掉 players，
           * 联机侧「房间内玩家实例不能凭空消失」的铁律不能碰；这里纯 V 层，
           * 不读不写 S、不进帧 / hash。
           *
           * 为什么必须收起绘制：结算后画布停在「挑战失败」红卡上，局外壳层
           * 只是不透明地盖住它；下次出征 showBattle(true) 先露出画布，而
           * deploy 消息晚一帧才把 gameOver / timedOut 清掉 ⇒ 红框闪一下。
           */
          hasDeployed = false;
          if (shellAttached) worldVisible = false;
        } else if (msg.type === 'hello') {
          // 带壳宿主：从这一刻起（登录门禁 / 局外大厅）就不画世界，也不再每帧
          // 上传纹理。恢复对局时 Worker 是新的、世界还没建，同样是未开局态，
          // 等 `tryDeployFromSeat()` 成功再恢复；已经建好世界的重复握手不动它。
          shellAttached = true;
          if (!hasDeployed) worldVisible = false;
          // 把本构建的协议版本告诉主窗口：它据此校验 relay 广播的 `ruleset`，
          // 不匹配就拒绝开局 —— 别让「16 字节布局解 12 字节帧」静默发生。
          channel?.postMessage({ type: 'ready', ruleset: PROTOCOL_RULESET });
        } else if (msg.type === 'netSeat') {
          /*
           * **整条透传，绝不逐字段手抄。**
           *
           * 2026-11-24 真机日志（TRACE_ONLY 自动跑出来的硬证据）：主窗口
           * `netSeat` 已带 self / seed / kind，relay `cvm.apply filled:2`
           * 全员齐、`net.state` 也是 `self:snap`，可 Worker 的 `worker.seat`
           * 恒为 `self:none / seed:null / kind:null` ⇒ `tryDeployFromSeat()`
           * 永不建世界 ⇒ 301 帧门禁作废整局。根因就是这里以前只转发了
           * `{ active, playerId, peers }`，把三个关键字段丢了。
           * 整条透传后，netSeat 再加字段也会自动跟上。
           */
          applySeat(msg);
        } else if (msg.type === 'netIn') {
          // `srv` 即使在没有可投递帧时也会到（见 net-bridge 的注释）：它让
          // `driver.highestSeen` 跟上服务器的真实进度，`requestReplay` 才算得出
          // 「还差多少」，补帧通道才有起点。
          if (typeof msg.srv === 'number' && msg.srv > driver.highestSeen) {
            driver.highestSeen = msg.srv;
          }
          if (Array.isArray(msg.batches)) applyFrames(msg.batches);
        } else if (msg.type === 'netReplayData') {
          if (msg.replay && typeof msg.replay === 'object') applyReplay(msg.replay);
        } else if (msg.type === 'netSeatRequest') {
          /* 座位信息只在主窗口手里，Worker 没有能力"回补"一条完整的。
           * 旧实现让 Worker 自己 post 一条不带 self/seed/kind 的空 netSeat，
           * 主窗口收到也没用。改成向主窗口要：它缓存了最近一条完整 netSeat。
           */
          channel?.postMessage({ type: 'seatNeed' });
        } else if (msg.type === 'lock') {
          locked = true;
        } else if (msg.type === 'unlock') {
          // One-shot: never reset a live run just because another `hello`
          // handshake arrived. Only a real auth transition sends `unlock`.
          if (locked) {
            locked = false;
            reset(state);
            clearPrevPositions();
            lastResult = null;
            resultSent = false;
          }
        } else if (msg.type === 'pause') {
          paused = true;
        } else if (msg.type === 'resume') {
          paused = false;
        } else if (msg.type === 'runPause' || msg.type === 'runResume') {
          /**
           * 单机副本暂停 / 恢复：`userPaused` 是唯一真源，只冻主循环推进。
           * 联机（含 `pendingOnline` 开局窗口）一律拒绝，避免客户端自己造分叉。
           */
          const allow = !netActive && !pendingOnline && !state.online
            && state.runKind === 'dungeon';
          if (allow) userPaused = msg.type === 'runPause';
          else {
            userPaused = false;
            trace(msg.type + '.rejected', {
              netActive, pendingOnline, online: state.online, kind: state.runKind,
            });
          }
          channel?.postMessage({ type: 'runPaused', on: userPaused });
        } else if (msg.type === 'probe') {
          // Read-only observability seam for REAL 4174 acceptance runs. The
          // projection registry lives in this Worker's module scope, so an
          // external harness cannot call `game.state` directly. This branch
          // only serialises the current state; it never mutates gameplay and
          // deliberately does NOT register another read projection, which
          // would break `project play`'s "single projection" resolution.
          const extent = host?.drawingBufferSize?.() ?? null;
          channel?.postMessage({
            type: 'state',
            requestId: msg.requestId,
            state: readProjection(),
            // `projection()` exposes only the first drop (a legacy playthrough
            // field). A real multi-monster run needs every drop location to
            // walk over and pick the loot up.
            drops: state.drops.map((d) => {
              const v = worldToScreen(state.camera, d.x, d.y);
              return {
                x: v.x / VIEW_W,
                y: v.y / VIEW_H,
                itemId: d.itemId ?? null,
                name: d.name ?? null,
                quality: d.quality ?? null,
              };
            }),
            extent,
            // Read-only proof of the render density, so acceptance can assert
            // the canvas is actually supersampling instead of trusting a reply.
            renderScale: surfaceScale,
          });
        }
      };
      // Main-window scripts (including the login overlay) run BEFORE this
      // Worker boots. A `hello` sent at DOMContentLoaded is therefore lost,
      // and so is the overlay's initial `lock`. Proactively announce readiness
      // so the overlay can reassert the lock as soon as this channel exists.
      channel?.postMessage({ type: 'ready', ruleset: PROTOCOL_RULESET });
    }

    /**
     * The main-window panel renders a COPY of the Worker's run state. Publish
     * a fresh snapshot whenever it actually changes (pickup, equip, fixture reset).
     */
    /**
     * 把主窗口的 uid 型命令编码成定长帧里的「物品序号」型命令。
     * 顺序与判定层 `runItemUid()` 完全一致；两端背包进 hash、逐位一致。
     * uid 已不在背包就整条丢弃（另一端也不该执行），并记一条黑匣子。
     */
    function encodeRunCmd(cmd: RunCommand): RunCmdFrame | null {
      const uids: string[] = [];
      for (const it of state.runInventory.bag) uids.push(it.uid);
      for (const it of state.runInventory.equipped) if (it !== null) uids.push(it.uid);
      for (const it of state.runInventory.safe ?? []) uids.push(it.uid);
      const uid = 'uid' in cmd ? cmd.uid : null;
      let item = 255;
      if (uid !== null) {
        const at = uids.indexOf(uid);
        if (at < 0 || at > 254) {
          trace('runCmd.dropped', { reason: 'uid-not-in-inventory', action: cmd.action });
          return null;
        }
        item = at;
      }
      return {
        action: cmd.action,
        item,
        slot: 'slot' in cmd ? cmd.slot : 0,
        container: ('container' in cmd && cmd.container === 'safe') ? 'safe' : 'bag',
        col: 'col' in cmd ? cmd.col : 0,
        row: 'row' in cmd ? cmd.row : 0,
      };
    }

    const publishRunState = (force = false): void => {
      const loadout = snapshotRun(state.runInventory);
      const signature = JSON.stringify(loadout);
      if (!force && signature === lastRunSignature) return;
      lastRunSignature = signature;
      channel?.postMessage({ type: 'runState', loadout });
    };

    const settleIfFinished = (): void => {
      if (resultSent) return;
      // 联机 PVP 阵亡是**按玩家**的：本机实体 hp<=0 且独立结算时钟归零才发
      // result。不置 `s.gameOver`，所以帧循环照样推进、其他玩家照常行动。
      // `state.player` 在联机里就是本机实体（`applySeat` 把 id 改成了座位 id，
      // `syncRemotes()` 永远把它放在 players[0]），读它不算「判定层读本机」——
      // 这里是 `step()` 之外的只读观察 / V 层结算。
      const pvpDead = state.online && state.runKind === 'pvpve'
        && !state.player.extracted && state.player.hp <= 0 && state.player.deathTimer === 0;
      /**
       * 第五种是联机 PVP 的**个人成功撤离**。`extractThrough()` 只给撤离者实体
       * 置 `p.extracted`（进 hash），不置全局 `s.extracted`，所以 B 端读到的
       * `state.player.extracted` 仍是 false —— 不发 result、不弹面板、不退房，
       * 帧循环也不冻结。撤离者本人走自己的结算出口带回整份战利品。
       */
      const pvpExtract = state.online && state.runKind === 'pvpve'
        && state.player.extracted === true;
      // 三种结束方式：主线清场（cleared）/ 撤离（extracted）/ 阵亡或超时（gameOver）；
      // 第四种是联机 PVP 的个人阵亡，只结算死者自己。
      if (!state.cleared && !state.extracted && !state.timedOut
        && !state.gameOver && !pvpDead && !pvpExtract) return;
      resultSent = true;
      const lost = state.gameOver || state.timedOut || pvpDead;
      // 死亡结算（设计 4）：主线整份带回；副本 / 搜打撤只带回保险格里的东西。
      // 分割规则是 `meta/inventory.ts::splitOnDeath()`，两个堆共用一份。
      const settlement = settleOnDeath(state, !lost);
      lastResult = {
        outcome: lost ? 'gameOver' : (state.extracted || pvpExtract) ? 'extracted' : 'cleared',
        ...(lost ? {
          reason: state.timedOut ? 'timedOut' as const
            : state.player.giveUp ? 'giveUp' as const : 'dead' as const,
        } : {}),
        ...(pvpDead ? { pvpDeath: true } : {}),
        ...(pvpExtract ? { pvpExtract: true } : {}),
        ...(state.player.giveUp ? { giveUp: true } : {}),
        lootLog: state.lootLog.map((r) => ({
          monsterId: r.monsterId, itemId: r.itemId, name: r.name, quality: r.quality,
        })),
        kills: state.kills,
        xp: state.xp,
        stage: state.map.id,
        // A clear / extraction brings the WHOLE run home; a loss discards it.
        // There is no per-uid reconciliation, no findFirstFit banking, no overflow.
        loadout: lost ? null : snapshotRun(state.runInventory),
        kept: lost ? settlement.kept : null,
        // 上一局撤离失败写进遗物槽的就是这份：整份实例字段，含防具主词条、
        // 法杖法强、耐久上限与重铸 / 修理次数。裁一次字段就永久丢一件属性。
        lost: lost ? settlement.lost.map(itemFields) : [],
        // 阵亡点：副本遗物落在这里。玩家被冻结后不再移动，所以结算时读到的就是死点。
        deathAt: lost ? { x: state.player.x, y: state.player.y } : null,
        deathDropLeft: leftoverDeathDrops(state),
      };
      channel?.postMessage({ type: 'result', result: lastResult });
    };

    ctx.effect(function* () {
      yield () => { channel?.close(); channel = null; };
      const texture = new CanvasTexture(surface, { flipY: false });
      yield () => texture.dispose();

      const materialHandle = assets
        .create(Materials.unlit('#ffffff', { baseColorTexture: { source: texture.source } }))
        .unwrap();
      const meshHandle = assets.create(createPrimitiveMesh('quad').unwrap()).unwrap();

      const quad = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 0], scale: [2, 2, 1] } },
          { component: MeshFilter, data: { assetHandle: meshHandle } },
          { component: MeshRenderer, data: { materials: [materialHandle] } },
        )
        .unwrap();
      // The spawned components hold their own references.
      assets.release(materialHandle).unwrap();
      assets.release(meshHandle).unwrap();
      yield () => world.despawn(quad).unwrap();

      const camera = world
        .spawn(
          { component: Transform, data: { pos: [0, 0, 5] } },
          {
            component: Camera,
            data: {
              ...orthographic({ left: -1, right: 1, bottom: -1, top: 1, near: 0.1, far: 20 }),
              clearColor: [0.03, 0.06, 0.1, 1],
              tonemap: 0,
            },
          },
        )
        .unwrap();
      yield () => world.despawn(camera).unwrap();

      world
        .addSystem(Update, {
          name: 'game/arena-frame',
          queries: [],
          fn: () => {
            const snapshot = world.getResource<InputSnapshot>(INPUT_SNAPSHOT_RESOURCE_KEY);
            const raw = world.getResource(Time).delta;
            // 渲染帧间隔（诊断）：引擎给没给帧，和「画得慢」是两件事。
            // determinism-ok: 纯渲染层诊断，只在 `netStat` 里，不进 S / 不进 hash / 不参与判定。
            const frameAt = performance.now();
            if (lastFrameAt > 0) {
              const gap = frameAt - lastFrameAt;
              netStat.frameGapMs = netStat.frameGapMs > 0
                ? netStat.frameGapMs * 0.9 + gap * 0.1
                : gap;
            }
            lastFrameAt = frameAt;
            // 渲染用的真实帧时长，只喂给绘制层的视觉插值。
            // 模拟层拿到的永远是当前模式的定长 dt —— 这是 P2 的第一条改动，也是帧同步的前提：
            // 60Hz 与 144Hz 的机器跑同一份输入，必须走出同一串位置。
            const renderDt = Math.min(Math.max(raw, 0), 0.05);
            const reported = snapshot?.mouse?.position;
            if (reported) lastPointer = { x: reported.x, y: reported.y };
            // Sticky: reuse the last known position on frames that omit it.
            const pointer = lastPointer ?? undefined;
            // InputSnapshot.mouse.position is in canvas *physical* pixels: the
            // browser backend scales client coords by canvas.width / rect.width.
            // This Engine realm is a Worker: it has neither `document` nor
            // `gameHost.canvas`, so the authoritative extent is the Host's
            // drawingBufferSize() -- documented as "current input-coordinate
            // extent, including source realms without a canvas". Read it every
            // frame so resize / DPR changes stay aligned. Dividing by a fixed
            // 1280x720 instead scales the pointer away from the visual cursor
            // and makes the player walk in the wrong direction on any window
            // whose drawing buffer is not exactly 1280x720.
            const extent = host?.drawingBufferSize?.();
            const canvasW = extent?.width || VIEW_W;
            const canvasH = extent?.height || VIEW_H;
            const screenX = pointer ? (pointer.x / canvasW) * VIEW_W : 0;
            const screenY = pointer ? (pointer.y / canvasH) * VIEW_H : 0;
            // The minimap is READ ONLY: pointer orders inside it are dropped,
            // so it can never be clicked to move or to follow the cursor.
            const onMinimap = screenX >= MINIMAP.x
              && screenX <= MINIMAP.x + MINIMAP.w
              && screenY >= MINIMAP.y
              && screenY <= MINIMAP.y + MINIMAP.h;
            // M 只切**本机**视图状态，不进输入帧（更不进世界状态）。
            // 打开时大地图铺满画布，指针等同于落在 HUD 上：点击不会穿透
            // 去移动 / 攻击。这个判定也只影响本机的输入采集。
            if (snapshot?.keyboard?.justPressedCode('KeyM') ?? false) {
              view.bigMap = !view.bigMap;
              // 只报状态变化：壳层的 DOM 背包按钮要跟着 canvas 技能栏一起
              // 被大地图黑幕压暗（不进 S、不进输入帧、不进 hash）。
              channel?.postMessage({ type: 'viewBigMap', open: view.bigMap });
            }
            const onHud = onMinimap || view.bigMap;
            const worldMouse = pointer
              ? screenToWorld(state.camera, screenX, screenY)
              : undefined;
            // press / held / release let the simulation classify a short click
            // (order: move to ground, or attack one enemy) vs. a long hold
            // (the only state with continuous cursor following). Hovering with
            // no button produces no order at all.
            const mouse = snapshot?.mouse;
            // 技能键 / 喝药键只在输入层出现一次映射（SKILL_KEYS 是唯一权威，HUD 读同一份）。
            const skillSlot = SKILL_KEYS.findIndex(
              (code) => snapshot?.keyboard?.justPressedCode(code) ?? false,
            );
            // Login overlay AND platform lifecycle pause: freeze simulation and
            // settlement, but keep painting so the canvas shows a live frame.
            //
            // 一帧渲染只**采集**一次输入，由锁存按逻辑步分发：边沿（按下/松手/
            // 按键）只给这一帧的第一个步，持续态（指针位置、按住）保留给后续步。
            // 不分发的话，一帧跑 3 步会把一次点击变成三连击。
            // 指向性技能：把「指针下的怪 / 指针下的对方玩家 / 点击锁定的玩家」
            // 编码进这一帧。0 = 对着空气，S 层会拒绝起手（不扣蓝、不进 CD）。
            //
            // 玩家不在 `skeletons` 里，`hoverEnemy` 永远报不出「人」；以前只能
            // 退到 `targetPlayerId`（必须先点一下锁定），于是鼠标悬停在人身
            // 上按引雷得到 code=0 —— 既不起手也不追击。`hoverFoeId` 由
            // `refreshHover()` 用同一个本机指针算出，悬停即可锁定。
            const targetCode = (() => {
              if (skillSlot < 0) return 0;
              const entry = state.skillBar[skillSlot];
              const def = entry ? skillDef(entry.id) : null;
              if (def === null || !def.targeted) return 0;
              if (state.hoverEnemy !== null) return state.hoverEnemy + 1;
              // 与 S 层 `targetPosOf()` 的 `sortedPlayers[-code-1]` 同一份排序。
              const playerCode = (id: string | null): number => {
                if (id === null) return 0;
                const idx = [...state.players]
                  .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
                  .findIndex((p) => p.id === id);
                return idx >= 0 ? -(idx + 1) : 0;
              };
              const hoveredFoe = playerCode(state.hoverFoeId);
              return hoveredFoe !== 0 ? hoveredFoe : playerCode(state.targetPlayerId);
            })();
            // 挂起的局内背包命令只在这一帧采样一次；锁存按边沿取走，
            // 同一渲染帧追赶多个逻辑步也只会执行一条。
            const runCmd = pendingRunCmd === null ? null : encodeRunCmd(pendingRunCmd);
            pendingRunCmd = null;
            // 放弃是一次性边沿：取走即清，锁存随后只发给这一帧的第一个逻辑步。
            const giveUp = pendingGiveUp;
            pendingGiveUp = false;
            const rawInput: RawInput = {
              targetCode,
              runCmd,
              giveUp,
              mouse: worldMouse ? { x: worldMouse.x, y: worldMouse.y } : null,
              pointerDown: !onHud && (mouse?.justPressed(0) ?? false),
              pointerHeld: !onHud && (mouse?.button(0) ?? false),
              pointerUp: !onHud && (mouse?.justReleased(0) ?? false),
              dodge: snapshot?.keyboard?.justPressedCode('Space') ?? false,
              // 主动技能（1..7 格）与蓝药：justPressed 才算，按住不会连发。
              potion: snapshot?.keyboard?.justPressedCode(POTION_KEY) ?? false,
              healPotion: snapshot?.keyboard?.justPressedCode(HEAL_KEY) ?? false,
              // E = 起手 / 取消传送门引导（搜打撤的「撤」）。
              extractChannel: snapshot?.keyboard?.justPressedCode('KeyE') ?? false,
              skill: skillSlot >= 0 ? skillSlot : NO_SKILL,
              switchWeapon: snapshot?.keyboard?.justPressedCode('Digit1') ?? false
                ? 0
                : (snapshot?.keyboard?.justPressedCode('Digit2') ?? false) ? 1 : NO_SWITCH,
              // Hover feedback must not light up while the pointer sits on
              // the read-only minimap / 大地图: those rectangles are not world space.
              pointerOnHud: onHud,
            };

            /**
             * 落点技能两步下达（2026-11-30 用户拍板）。
             *
             * 广播出去的仍然是**标准输入帧**：第一帧是一条点击移动指令，
             * 到位帧才是一条技能指令。服务器贴定后两端执行同一张帧表，
             * 所以 `F` 完全不用改、输入帧布局也不用改。
             *
             * view-only: 读本机实体只做「我有没有走进施法距离」的本地判断，
             * 不写回 S、不进 hash、不参与任何判定。
             */
            const self = state.player;
            const locks = lockedFlags(self);
            const planned = planCastApproach(view.castApproach, rawInput, {
              now: state.t,
              px: self.x,
              py: self.y,
              hp: self.hp,
              over: state.gameOver || state.cleared || state.extracted || state.timedOut,
              locked: locks.noSkill || locks.noMove,
              pointerOnHud: onHud,
              noSkill: NO_SKILL,
              skillOf: (slot) => {
                const entry = state.skillBar[slot];
                const def = entry ? skillDef(entry.id) : null;
                return def === null ? null
                  : { kind: def.kind, reach: def.reach, name: def.name,
                      approach: def.approach, targeted: def.targeted };
              },
            });
            view.castApproach = planned.next;
            // toast 不进 hash、不参与判定，只是本机 HUD 的一句话提示。
            if (planned.notice !== null) say(state, planned.notice);
            // 暂停期间不采输入：否则暂停时按的技能键会在恢复第一步放出来。
            if (!userPaused) captureInput(latch, planned.raw);

            if (!locked && !paused && !userPaused) {
              // **联机信号有两个来源**：座位到了（netActive），或者主窗口在
              // deploy 时明说了这一局是联机（pendingOnline，等座位）。
              // 后者这段窗口里绝不能走单机分支 —— 那会把一局联机当成 PVE 起在世界里。
              if (netActive || pendingOnline) {
                // 装备快照没收齐就冻结：既不推进、也不攒时间（理由同上，
                // 名单/快照到达那一刻一次吐出几百步会让两端 tick 错开）。
                if (awaitingLoadouts) {
                  loadoutWaitFrames += 1;
                  /*
                   * **条件齐了立刻放行，不等下一条 netSeat**。
                   * 以前 `tryArmAfterLoadouts()` 只在 netSeat 到达 / deploy 时调，
                   * 若快照和世界参数是在那之后分别到的，门禁会一直冻到超时，
                   * 即使所有人都已经齐了（用户实测 `CVM ok:2/2 / 已收 2`
                   * 仍报「缺 1 人」就是这条）。每帧试一次成本只有一个布尔判断。
                   */
                  tryArmAfterLoadouts();
                  /*
                   * 门禁冻结期间持续重试一对一快照请求（每 24 帧一次，主窗口
                   * 再按 500ms 节流）。回包或 ack 丢了也不会变成「没人再要」。
                   * `awaitingLoadouts` 为 true 时 `advanceNet` 不执行，而
                   * `requestReplay` 在 `advanceNet` 里 —— 所以「先快照、后补帧」
                   * 由这层冻结天然保证，不需要再加闸门。
                   */
                  if (awaitingLoadouts && !loadoutsReady()
                    && loadoutWaitFrames % 24 === 1) {
                    channel?.postMessage({ type: 'snapshotNeed' });
                  }
                  // 只报一次（301 帧那一帧）：每帧都发只会刷屏，而且主窗口那边
                  // 收到第一条就开始收尾了。注意**不置 `awaitingLoadouts = false`**
                  // —— 保持冻结，`advanceNet` 不会执行，等于"不开局"。
                  if (awaitingLoadouts && loadoutWaitFrames === 301) {
                    const gap = [...netPeers].filter(
                      (id) => id !== netPlayerId && !snapshotStarsReady(netPeerSnapshots.get(id)),
                    );
                    const seatMissing = !netActive || !netSeatSettled || netPeers.size === 0;
                    const why = seatMissing
                      ? '座位名单一直没到（netSeat 丢失 / 房间名单为空）'
                      : !netSelfSnapshot ? '自己的装备快照一直没到'
                      : !snapshotStarsReady(netSelfSnapshot) ? '自己的星图快照缺失（nodes / skills）'
                      : netSeed === null || netKind === null ? '服务器世界参数（seed / 关卡）一直没到'
                      : !pendingDeployment ? '出征配置丢失（deploy 与 netSeat 时序）'
                      : !netDeployed ? '世界没建成（见 deploy.wait）'
                      : gap.length > 0 ? `${gap.length} 人开局快照 / 星图不齐：${gap.join(',')}`
                      : '快照已齐但门禁未放行（arm 没被触发）';
                    abortForMissingLoadouts(gap, why, seatMissing);
                  }
                }
                if (netActive && netSeatSettled && !awaitingLoadouts) advanceNet(raw);
              } else advanceSolo(raw);
              // Pickups / weapon switches happen INSIDE this Worker now. Only
              // a changed snapshot is sent to the read-only character panel.
              publishRunState();
              settleIfFinished();
            }
            publishNetDiag(Date.now());
            // Whole multiples only. A fractional ratio would make the 2D
            // rasteriser antialias the block edges -- exactly the softness this
            // change exists to remove. `ceil` (not `round`) because a 1.25x
            // window has nothing to gain from rendering at 1x and being
            // stretched, while 2x still supersamples it.
            resizeSurface(Math.max(
              1,
              Math.min(
                RENDER_SCALE_MAX,
                Math.ceil(Math.max(canvasW / VIEW_W, canvasH / VIEW_H)),
              ),
            ));
            painter.setTransform(surfaceScale, 0, 0, surfaceScale, 0, 0);
            // 状态图标的悬停提示要指针位置：传视图坐标（不是物理像素），
            // 否则 2x 渲染下会指到左上角去。
            // 「客户端渲染帧率」的唯一可信来源：真正走到绘制这一行的次数。
            // 挂在调用处而不是 `paintWithInterp` 内部，是因为它有两条返回分支
            // （alpha<=0 直接画），数在里面会漏掉那一半。未开局态也照增：
            // 它衡量的是引擎有没有给帧，不是这一帧有没有画世界。
            netStat.renderFrames += 1;
            /**
             * V 层音效状态：stride 由 walk() 按**实际位移**累加（撞墙不原地踏步），
             * 与走路动画步频同源；全体玩家一视同仁，没有本机特权。声源位置来自
             * S（两端一致），左右声道与距离衰减由壳层 V 层算，不进 S / hash / 判定。
             * 「还在走」用 S 层模拟时间 state.t 的 0.25s 保持窗口（约一个步间隔），
             * 与渲染帧率、收包抖动解耦；早先按渲染帧计数会在高刷 / 晚到帧时把
             * 声源判成静止，壳层差集随即停掉又重建 voice，听感就是反复播片段开头。
             * 消息按 6 帧节流且只在内容变化时发，不做每帧状态流。
             * view-only: state.me 只用来定位听者，不参与世界演算。
             */
            const frameNo = netStat.renderFrames;
            const simT = state.t;
            for (const p of state.players) {
              const prev = sfxStrides.get(p.id);
              if (!prev) { sfxStrides.set(p.id, { stride: p.stride, at: -1e9 }); continue; }
              if (p.stride > prev.stride + 0.001) prev.at = simT;
              else if (p.stride < prev.stride - 0.001) prev.at = -1e9; // 新局 / 重置
              prev.stride = p.stride;
            }
            for (const id of sfxStrides.keys()) {
              if (!state.players.some((p) => p.id === id)) sfxStrides.delete(id);
            }
            if (frameNo - sfxLastFrame >= 6) {
              sfxLastFrame = frameNo;
              const listener = state.players.find((p) => p.id === state.me);
              const audible = !locked && !paused && !userPaused && !state.gameOver;
              // 持续声源：走动的脚步 + 燃烧中的 ares 火区底噪。
              // 火区覆盖落烬火墙与不熄战神火海（续期扩大不换 uid，底噪一路跟到消失）；
              // 水 / 毒 / 霜区不挂。zone 消失后差集自动停掉 voice，带坐标空间化。
              const steps = audible
                ? state.players
                  .filter((p) => {
                    const idle = simT - (sfxStrides.get(p.id)?.at ?? -1e9);
                    return idle >= 0 && idle < 0.25;
                  })
                  .map((p) => ({ id: p.id, kind: 'footstep', x: p.x, y: p.y }))
                : [];
              const beds = audible
                ? state.zones
                  .filter((z) => z.element === 'ares' && z.life > 0)
                  .map((z) => ({ id: `zone-${z.uid}`, kind: 'fire_bed', x: z.x, y: z.y }))
                : [];
              // 局内锉刀维修：Player.repair 进 PLAYER_KEYS/hash，全体玩家两端一致，
              // 所以敌对玩家也能读到。5 秒引导期间挂带坐标的循环声源（空间化 +
              // 距离衰减），玩家边修边移动时 panner 跟着更新；打断 / 完成时 repair
              // 变 null，差集自动停 voice，对手据此能听到并定位「谁在修东西」。
              const repairs = audible
                ? state.players
                  .filter((p) => p.repair !== null)
                  .map((p) => ({ id: `repair-${p.id}`, kind: 'repair_loop', x: p.x, y: p.y }))
                : [];
              // 传送门引导（8 秒可打断）：Player.channel 进 PLAYER_KEYS/hash，
              // 全体玩家两端一致。音源挂在被引导的门坐标（素材 README 要求 world
              // 空间挂实际发声实体），打断 / 完成时 channel 变 null，差集停 voice。
              const channels = audible
                ? state.players
                  .filter((p) => p.channel !== null)
                  .map((p) => {
                    const gate = state.portals.find((q) => q.id === p.channel) ?? null;
                    return {
                      id: `channel-${p.id}`, kind: 'portal_channel',
                      x: gate ? gate.x : p.x, y: gate ? gate.y : p.y,
                    };
                  })
                : [];
              // 裂阵斩 3 秒旋转：p.spin 进 PLAYER_KEYS/hash（72 tick / 6 段），
              // 全体玩家两端一致。旋转期间挂跟随玩家的循环风声，spin 变 null
              // （6 段打完 / 被打断）时差集停 voice，不再只响起手一下。
              const spins = audible
                ? state.players
                  .filter((p) => p.spin !== null)
                  .map((p) => ({ id: `spin-${p.id}`, kind: 'spin_loop', x: p.x, y: p.y }))
                : [];
              const sources = audible ? [...steps, ...beds, ...repairs, ...channels, ...spins] : [];
              const at = listener ? { x: listener.x, y: listener.y } : { x: 0, y: 0 };
              const payload = JSON.stringify({ l: [at.x, at.y], s: sources });
              if (payload !== sfxLastSent) {
                sfxLastSent = payload;
                channel?.postMessage({ type: 'sfx', listener: at, sources });
              }
            }
            /**
             * 一次性音效（纯 V 层）：只在状态出现上升沿时发一条 sfxOnce，
             * 壳层拿到 kind 去 SFX_WAV 注册表找 data URI 并播一次。
             * 判定层、输入帧、SHARED_KEYS、hash 一概不碰；坐标只用于空间化。
             * 首帧只建立快照，避免开局 / 读档把既有状态当成「刚发生」。
             */
            // x/y 省略 = 不带坐标，壳层 sfxChain 不建 PannerNode，居中满音量。
            const emitSfxOnce = (kind: string, x?: number, y?: number): void => {
              channel?.postMessage({ type: 'sfxOnce', kind, x, y });
            };
            const spec = weaponSpec(activeWeapon(state));
            const rangedKind = spec.staffEnergy ? 'staff_attack'
              : spec.ammoId !== undefined ? 'arrow_shot' : null;
            const me = state.players.find((p) => p.id === state.me);
            const meFx = me?.attackFx ?? 0;
            const fired = state.projectileStats.playerFired;
            for (const p of state.players) {
              const cd = p.skillBar.map((slot) => slot.cooldown);
              const prev = sfxOncePrev.get(p.id);
              if (!sfxFirstFrame && prev) {
                for (let i = 0; i < cd.length; i += 1) {
                  if (cd[i] > (prev.cd[i] ?? 0) + 0.001) {
                    const id = p.skillBar[i]?.id;
                    // 裂阵斩改由 p.spin 的 3 秒循环声源负责（旧 whoosh 与闪避同系列
                    // 且只响起手一次），起手沿不再发一次性音。
                    if (id && id !== 'rend_formation') emitSfxOnce(id, p.x, p.y);
                  }
                }
                if (p.dodge > (sfxPrevDodge.get(p.id) ?? 0) + 0.001) {
                  // 闪避自带位移，音源钉在起点会被 HRTF 读成「从反方向发声」
                  // （往左闪听起来是右声道）。本机以玩家为中心，居中不带坐标；
                  // 远端玩家仍带坐标，保留联机里的方位感。
                  if (p.id === state.me) emitSfxOnce('dodge');
                  else emitSfxOnce('dodge', p.x, p.y);
                }
              }
              sfxOncePrev.set(p.id, { cd });
              sfxPrevDodge.set(p.id, p.dodge);
            }
            for (const id of sfxOncePrev.keys()) {
              if (!state.players.some((p) => p.id === id)) {
                sfxOncePrev.delete(id);
                sfxPrevDodge.delete(id);
              }
            }
            // 砸开可破坏物：broken 是唯一判据（destructibles.ts / CONTEXT.md）。
            /*
             * 匠手的「开箱不发出声音」按**发声者**判定：砸开那一帧 `breakOpen()`
             * 已经清掉 `intent.smash / smashTarget`，所以每渲染帧按 uid 留一份归属快照。
             * `starNodes` 进 hash、两端同源，判定层与 V 层共用 `isSilentSmash()`；
             * 半径 0 = 这一条一次性音不发（连自己也不发），其余玩家仍是壳层的 900。
             * 归属与音效都是纯 V 层，不写 S、不进 hash。
             */
            for (const p of state.players) {
              const uid = p.intent.smash?.uid ?? p.intent.smashTarget;
              if (uid !== null && uid !== undefined) sfxSmashOwner.set(uid, p.id);
            }
            let smashBroke = false;
            for (const obj of state.destructibles) {
              if (obj.broken && !sfxBrokenUids.has(obj.uid)) {
                sfxBrokenUids.add(obj.uid);
                if (!sfxFirstFrame) {
                  smashBroke = true;
                  const ownerId = sfxSmashOwner.get(obj.uid);
                  const owner = ownerId === undefined ? undefined
                    : state.players.find((p) => p.id === ownerId);
                  if (owner === undefined || !isSilentSmash(owner)) {
                    emitSfxOnce('smash', obj.x, obj.y);
                  }
                }
              } else if (!obj.broken) {
                sfxBrokenUids.delete(obj.uid);
                sfxSmashOwner.delete(obj.uid);
              }
            }
            // 站桩砸箱：state.ts:919 每 0.45s 补一次挥砍动作，明确是「有挥砍音效」
            // 的动作侧等价物（destructibles.ts::updateDestructibles 设 attackFx）。
            // 这一沿属于砸箱，不能再被当成普通剑砍发 sword_hit，否则整个 2–4s
            // 站桩过程都听不到专属的 smash 音。
            const smashState = state.smash;
            const smashObj = smashState === null ? null
              : state.destructibles.find((o) => o.uid === smashState.uid) ?? null;
            if (!sfxFirstFrame && sfxPrevFired >= 0) {
              // 远程出手：playerFired 增量 + 当前武器子类分弓 / 杖（两条口径见 ranged.ts）。
              if (fired > sfxPrevFired && rangedKind !== null && me) {
                emitSfxOnce(rangedKind, me.x, me.y);
              }
              // 挥砍沿：远程没出手但 attackFx 抬了。砸箱优先于武器子类判定 ——
              // 拿弓 / 杖也能砸箱子，rangedKind 不为 null 时不该把砸箱音吞掉。
              // 砸开那一帧已发过 smash，跳过挥砍沿避免两声叠在一起。
              if (fired === sfxPrevFired && me
                && sfxPrevMeAttackFx >= 0 && meFx > sfxPrevMeAttackFx + 0.001 && !smashBroke) {
                // 站桩的挥砍沿只发本机：带匠手时自己也听不到自己砸箱（同一份判据）。
                // smashObj 存在就绝不退化成 sword_hit，否则静音的砸箱仍会出普通剑砍音。
                if (smashObj) {
                  if (!isSilentSmash(me)) emitSfxOnce('smash', smashObj.x, smashObj.y);
                } else if (rangedKind === null) emitSfxOnce('sword_hit', me.x, me.y);
              }
            }
            sfxPrevFired = fired;
            sfxPrevMeAttackFx = meFx;
            /**
             * 怪物侧音效（纯 V 层）：全部复用玩家侧已接入的 kind，映射见文件头
             * MONSTER_SHOT_SFX / MONSTER_BURST_SFX。四类上升沿：
             * ① 新增 owner=monster 弹道（远程普攻 + 8 个 projectile 技能）；
             * ② 新增 burst 专属 skillFx（4 个 burst 技能）；
             * ③ 骷髅 swing 抬升且本帧没有新怪物弹道（近战普攻挥砍破空）；
             * ④ 玩家 hurt 抬升（怪物的攻击打在人身上）；
             * ⑤ 怪物铺的 ares 火区（落烬落地成熔壳）补一声落地爆开。
             * 只读状态、只发消息；判定层 / 输入帧 / hash 一概不碰。
             */
            let monsterShots = 0;
            const shotIds = new Set<string>();
            for (const shot of state.projectiles) {
              shotIds.add(shot.id);
              if (!sfxFirstFrame && !sfxPrevShotIds.has(shot.id) && shot.owner === 'monster') {
                const kind = MONSTER_SHOT_SFX[shot.specId];
                if (kind !== undefined) {
                  monsterShots += 1;
                  emitSfxOnce(kind, shot.x, shot.y);
                }
              }
            }
            sfxPrevShotIds.clear();
            for (const id of shotIds) sfxPrevShotIds.add(id);
            const fxNow = new Set<object>();
            for (const fx of state.skillFx) {
              fxNow.add(fx);
              if (!sfxFirstFrame && !sfxPrevFx.has(fx)) {
                const kind = MONSTER_BURST_SFX[fx.kind];
                if (kind !== undefined) emitSfxOnce(kind, fx.x, fx.y);
                // 霜锋秘仪：读条结束 strike() 的 shock fx 重映射成 'frostVerdict'
                // （BRANDED_FX），与 90 伤 / 石化同帧，补一声砸落冰碎音。
                if (fx.kind === 'frostVerdict') emitSfxOnce('frost_verdict', fx.x, fx.y);
              }
            }
            sfxPrevFx.clear();
            for (const fx of fxNow) sfxPrevFx.add(fx);
            for (let i = 0; i < state.skeletons.length; i += 1) {
              const sk = state.skeletons[i];
              if (!sk) continue;
              const prev = sfxPrevSwing.get(i);
              // 远程怪出手时也抬 swing，但那一帧已有弹道音，不再补近战音。
              // 复用 sword_hit（低频金属/装甲撞击），不是同系列破空 whoosh：
              // 之前用 rend_formation 与闪避 dodge 是 EF12_sword_whoosh 的
              // v01/v02，听着一样又尖，没有「剑打到人身上」的感觉。
              if (!sfxFirstFrame && prev !== undefined && sk.swing > prev + 0.001 && monsterShots === 0) {
                emitSfxOnce('sword_hit', sk.x, sk.y);
              }
              sfxPrevSwing.set(i, sk.swing);
            }
            for (const p of state.players) {
              const prev = sfxPrevHurt.get(p.id);
              if (!sfxFirstFrame && prev !== undefined && p.hurt > prev + 0.001) {
                emitSfxOnce('sword_hit', p.x, p.y);
              }
              sfxPrevHurt.set(p.id, p.hurt);
            }
            for (const id of sfxPrevHurt.keys()) {
              if (!state.players.some((p) => p.id === id)) sfxPrevHurt.delete(id);
            }
            // 落地成火墙：`projectile-runtime.ts::explode()` 的 spawnZone 新增一条
            // Zone（uid 递增，带 element / source.owner）。只认怪物铺的 ares 区，
            // 玩家技能铺的火海与怪物水区都不补这一声，复用 harvest_gift 火环爆开。
            const zoneUids = new Set<number>();
            for (const zone of state.zones) {
              zoneUids.add(zone.uid);
              if (!sfxFirstFrame && !sfxPrevZoneUids.has(zone.uid)
                && zone.element === 'ares' && zone.source.owner === 'monster') {
                emitSfxOnce('harvest_gift', zone.x, zone.y);
              }
            }
            sfxPrevZoneUids.clear();
            for (const uid of zoneUids) sfxPrevZoneUids.add(uid);
            sfxFirstFrame = false;
            /**
             * V 层悬停 / 光标：**每个渲染帧**用本机自由指针重算一次，与逻辑步数、
             * 有没有收到服务器帧都无关。联机「没操作不发包」的安静 tick 里本机
             * 那一格是 `EMPTY_STEP_INPUT`，`updateView()` 会临时把 hover 清空；
             * 只有这次刷新才是主窗口看到的权威值，剑光标因此不会在鼠标停在怪
             * 身上时被刷回默认箭头。`locked` / `paused` / `userPaused` 时冻结光标反馈。
             */
            const cursorAttack = refreshHover(state, worldMouse, onHud || locked || paused || userPaused);
            // 部署期 sprite 预热：每帧只烘焙 2 张，摊到开局后的几百个渲染帧里；
            // 放在 paintAt 之前，预热自身的开销不会算进 `paintMs` 的诊断口径。
            stepSpriteWarmup(2);
            // 绘制耗时（诊断）：与 `frameGapMs` 对照就能分清「画得慢」和「没拿到帧」。
            // determinism-ok: 纯渲染层诊断，只在 `netStat` 里，不进 S / 不进 hash / 不参与判定。
            const paintAt = performance.now();
            if (worldVisible) {
              paintWithInterp(renderDt, () => {
                paint(painter, state, pointer ? { x: screenX, y: screenY } : undefined, renderDt, view);
              });
              texture.update();
              blankPainted = false;
              // 新局第一帧已进纹理：通知壳层揭开画布（纯 V 层，不进 S / hash）。
              if (firstFramePending) {
                firstFramePending = false;
                if (shellAttached) channel?.postMessage({ type: 'firstFrame' });
              }
            } else if (!blankPainted) {
              /*
               * 未开局：整幅只填一次底色（相机 clearColor 同色系），上传一次纹理；
               * 之后这一态里既不 `paint()` 也不 `texture.update()`，画布内容不变。
               * 纯 V 层：不读不写 `S`，不进帧、不进 hash、不参与判定。
               */
              painter.fillStyle = '#080f1a';
              painter.fillRect(0, 0, VIEW_W, VIEW_H);
              texture.update();
              blankPainted = true;
            }
            const paintTook = performance.now() - paintAt;
            netStat.paintMs = netStat.paintMs > 0
              ? netStat.paintMs * 0.9 + paintTook * 0.1
              : paintTook;
            // Pointer feedback: the source realm cannot touch CSS, so tell the
            // main window whether this click would ATTACK (enemy / breakable /
            // foe player) and which enemy is under the free cursor. Sent only
            // on change -- this is not a per-frame state stream. `index` stays
            // in the payload so an older shell still shows the sword for mobs.
            if (state.hoverEnemy !== lastHover || cursorAttack !== lastCursorAttack) {
              lastHover = state.hoverEnemy;
              lastCursorAttack = cursorAttack;
              channel?.postMessage({
                type: 'hoverEnemy', index: lastHover, attack: cursorAttack,
              });
            }
            /**
             * 悬停地上的散落物 → 主窗口弹同一张物品详情卡。命中盒与拾取点击
             * 共用 `dropAtPoint()`（名牌），所以「看得到详情」与
             * 「点得到拾取」永远是同一块区域。字段全部来自这一件 Drop 实例，
             * 与 `collectDrop()` 捡起来的那份同源，不另造一份展示数值。
             */
            if (state.hoverDrop !== lastHoverDrop) {
              lastHoverDrop = state.hoverDrop;
              const drop = lastHoverDrop === null ? null
                : state.drops.find((d) => d.uid === lastHoverDrop) ?? null;
              channel?.postMessage({
                type: 'hoverItem',
                item: drop === null ? null : {
                  uid: drop.uid,
                  defId: drop.defId ?? drop.itemId ?? 'longsword',
                  durability: drop.durability ?? null,
                  durabilityMax: drop.durabilityMax ?? null,
                  damage: drop.damage ?? null,
                  spell: drop.spell ?? null,
                  main: drop.main === undefined ? null : JSON.stringify(drop.main),
                  affixes: drop.affixes ?? [],
                  count: drop.count ?? null,
                },
              });
            }
            // 局内属性面板的「移动速度」：只读复用 walk() 的同一份公式，含减速 /
            // 神行相位 / 月狩 / 铭刻 / 维修引导倍率。纯 V 层观察，不写 S、
            // 不进帧、不进 hash；取整后只在变化时上报，避免逐帧刷 DOM。
            const shownGoal = moveGoalOf(state, state.player);
            const shownSpeed = Math.round(moveSpeedOf(
              state, state.player, shownGoal.dx, shownGoal.dy, shownGoal.dist,
            ));
            if (shownSpeed !== lastRunSpeed) {
              lastRunSpeed = shownSpeed;
              channel?.postMessage({ type: 'runSpeed', speed: shownSpeed });
            }
          },
        })
        .unwrap();
      yield () => world.removeSystem(Update, 'game/arena-frame').unwrap();

      const unregister = host?.gameProjection?.registerRead({
        id: 'game.state',
        title: '2.5D arena state',
        description:
          'Player position, health, kills, living skeletons, drops, equipped main weapon, cooldowns and loot log.',
        read: () => readProjection(),
      });
      if (unregister !== undefined) yield unregister;

      // `game.state` MUST stay the ONLY read projection. ForgeAX `project play`
      // resolves an unqualified read by "the single registered projection"; a
      // second one makes every playthrough step fail with state-unavailable,
      // even though the scripts pass 'game.state' explicitly. Run results and
      // deployments travel over BroadcastChannel (see the bridge above), so
      // they need no projection seam here.
    }, 'game/arena');
  },
};

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: PACKAGE_ID,
  build: () =>
    ok({
      'plugin/engine': {
        kind: 'plugin',
        module: { specifier: './game.pack.ts', export: 'game' },
      },
    }),
});
