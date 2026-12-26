/**
 * Combat state: the authoritative in-run state shape and its construction.
 *
 * No other combat file is imported here (only `shared/` + pure world helpers),
 * so every combat subsystem can import these types without a cycle.
 *
 * Coordinates are WORLD pixels. The engine layer converts screen pixels with
 * `screenToWorld(state.camera, ...)` before calling `step()`, and `projection()`
 * converts back with `worldToScreen(...)` so the automated acceptance scripts
 * keep their screen-normalised contract.
 */

import { cos, sin } from '../net/trig.ts';
import { DOMAIN_IDS, VIEW_H, VIEW_W, type DomainId } from '../shared/constants.ts';
import { testArena } from '../resource/maps/arena-test.ts';
import { combat_rule } from '../resource/generated/combat_rule.ts';
import { skill as skillTable } from '../resource/generated/skill.ts';
import { passive as passiveTable } from '../resource/generated/passive.ts';
import { createInventoryState, type InventoryState, type ItemFields } from '../meta/inventory.ts';
import { attributePointsFrom } from './attributes.ts';
import { makeRng, monsterRow } from './loot.ts';
// 视野只依赖 `world.ts`（纯查询），不会和本文件形成循环。
import { VISION_BASE_CELLS } from './sight.ts';
import { seedFixturePotions } from './run-inventory.ts';
import type { CombatModifiers } from './modifiers.ts';
import { vitalsFrom, type Vitals } from './vitals.ts';
// 只 import 类型：`projectiles.ts` 是纯飞行逻辑，运行时不反向依赖战局状态。
import type { Projectile } from './projectiles.ts';
// 来源类型（`source.ts` 零依赖）：区域与持续性状态都必须记住「谁造成的」。
import type { DamageSource } from './source.ts';
import {
  cameraFor, makeWorld, nearestWalkable, type ArenaMap, type Vec, type World,
} from './world.ts';

/**
 * 战斗规则常量（含基础走速的「手感数值」）**全部来自 `tables/combat_rule.xlsx`**，
 * 见 `assets/resource/CONTEXT.md`。改数值 = 改表 + `python scripts/export_tables.py`，
 * 不用改代码。这里只做一次解引用，导出名保持不变，所以所有消费方零改动。
 */
const RULE = combat_rule[0];

export interface StepInput {
  /** Pointer in WORLD pixels (already converted from screen by the engine). */
  readonly mouse?: { x: number; y: number } | undefined;
  readonly pointerDown: boolean;
  readonly pointerHeld: boolean;
  readonly pointerUp: boolean;
  readonly dodge: boolean;
  /** Digit1 / Digit2 select which of the two weapon slots is in use. */
  readonly switchWeapon?: 0 | 1 | null;
  /**
   * 主动技能槽（0..SKILL_SLOTS-1，justPressed）。空格传 null / 省略，按住不算 ——
   * 一次按键只尝试起手一次，读条中途重复按不会刷新技能。
   */
  readonly skill?: number | null;
  /** 喝蓝药（justPressed）：法力不自动恢复，靠它续航（设计文档 8.3）。 */
  readonly potion?: boolean;
  /** 按 `Z`：喝红药（回血）。和蓝药同一套「拒绝必须免费」的规则。 */
  readonly healPotion?: boolean;
  /**
   * E（justPressed）：起手 / 取消传送门引导。按住不算 —— 引导是一次主动决定，
   * 再按一次 E 退出，否则「引导中禁止移动」会把玩家困在门口。
   */
  readonly extractChannel?: boolean;
  /**
   * 「放弃比赛」边沿：服务器贴帧后两端同帧让该玩家爆装并离场。
   * 可选字段（夹具 / 单测构造的输入不必带），缺席视为 false。
   */
  readonly giveUp?: boolean;
  /**
   * 指向性技能的目标编码（与 `InputFrame.targetCode` 同源）。
   * 0 / 缺省 = 没有目标；正数=怪下标，负数=玩家按 id 排序的座位下标。
   */
  readonly targetCode?: number;
  /**
   * True while the pointer sits on a HUD panel (the read-only minimap / 大地图).
   * Hover feedback is pure presentation, so it must not light up under the pointer
   * when the pointer is not over the world.
   */
  readonly pointerOnHud?: boolean;
  /**
   * 局内背包命令（可选：单测 / 夹具构造的输入不带它）。
   * 结构内联，避免 state.ts 反向依赖网络层；与 `InputFrame.runCmd` 同形。
   * 由 `stepAll` 在服务器贴定的那一帧执行，客户端不得本地立即改背包。
   */
  readonly runCmd?: {
    readonly action: 'place' | 'equip' | 'unequip' | 'active' | 'drop' | 'repair' | 'use';
    readonly item: number;
    readonly slot: number;
    readonly container: 'bag' | 'safe';
    readonly col: number;
    readonly row: number;
  } | null;
}

/**
 * 指向性技能的待发指令（**S 层**，进 `PLAYER_KEYS` / hash）。
 *
 * 起手那一帧由输入帧写入；之后每个逻辑帧由 `skills.ts::updateTargetedSkills()`
 * 按目标**当前坐标**判定「到没到射程」，安静帧里 `F` 靠这条持久意图继续推演，
 * 不再需要任何上行包。不进 S 的话其它客户端的 `stepAll` 根本不知道有人在追目标。
 */
export interface CastTarget {
  readonly slot: number;
  readonly targetCode: number;
}

/**
 * A weapon slot now holds the AUTHORED item id (`item.xlsx`), not a visual
 * category. `projection()` still reports the legacy `'longsword'` category for
 * the playthrough contract, while `weaponDefIds` exposes the real ids.
 */
export type WeaponId = string;

export const DEFAULT_RUN_SEED = 0x5eed1234;

/** The single weapon currently in use; null = bare hands. */
export function activeWeapon(s: GameState): WeaponId | null {
  return s.weaponSlots[s.activeWeaponSlot];
}

/** Every weapon slot follows the run inventory; callers never hand-edit both. */
export function syncWeaponSlots(s: GameState): void {
  s.weaponSlots = [
    s.runInventory.equipped[0]?.defId ?? null,
    s.runInventory.equipped[1]?.defId ?? null,
  ];
  s.activeWeaponSlot = s.runInventory.activeWeaponSlot;
}

export const CLICK_DRAG_PIXELS = 12;
/**
 * 近战可达距离（屏幕像素，玩家中心 → 怪物中心）**空手**那一条。
 *
 * 真源是 `tables/combat_rule.xlsx::melee_range_bare`（2026-11-17 数值表化）：
 * 持械距离跟着武器走（`weapon.xlsx::range`，每把可以不同），空手没有武器行，
 * 所以落在全局规则表里。战斗判定读的是 `attack-spec.ts::weaponSpec()` 给出的
 * `spec.range`，这个常量只是同一格表的转出（`data-driven.test.ts` 钉住两边相等）。
 *
 * 尺度（2026-11-17 用户第二轮回调）：手臂 `ARM_REACH=14` + 剑模型 ≈ 38px，
 * 空手 58 = 一个身位多一点（拳头），持械 88 ≈ 2 个身位；参照怪物近战 40 /
 * 砸箱 `SMASH_RANGE=72` / 弓 900（真正的远程）。
 */
export const MELEE_RANGE_BARE = RULE.melee_range_bare;
/**
 * Screen pixels of ground travel per walk-cycle frame. Animation is advanced by
 * DISTANCE, not by time: a body that walks faster must step faster, and a body
 * that stands still must never tread in place. 22px lands a walking player at
 * ~2.3 steps per second -- a stride, not a shuffle.
 */
export const STRIDE_PIXELS = 22;
/** How long a monster's lunge (and the player's swing pose) lasts. */
export const MONSTER_SWING_TIME = 0.34;
/** Duration of the player's swing animation; `attackFx` counts it down. */
export const PLAYER_SWING_TIME = 0.26;
/**
 * 普攻冷却（秒）：挥完一刀到下一刀能出手。HUD 的细条也读它，别在绘制层重新写 0.4。
 */
export const PLAYER_ATTACK_CD = RULE.player_attack_cd;
/**
 * 闪避冷却（秒）。闪避是**角色自带的小技能**（设计 8.2：不占 7 格主动技能额度），
 * 但 HUD 上它和技能并排显示（用户 2026-11-15 指定）。
 */
export const PLAYER_DODGE_CD = RULE.player_dodge_cd;

/** idle = no order; point = walking to a waypoint; follow = live cursor tracking. */
export type MoveMode = 'idle' | 'point' | 'follow';

/* ------------------------------------------- 技能栏与法力（设计文档 8.2 / 8.3） */

/**
 * 主动技能栏 7 格（设计文档 8.2）。空格闪避是角色自带的，**不占格**。
 *
 * 主动技能只来自星图（设计 6.2）：壳层经 `deploy.stars.skills` 传进来，
 * `createSkillBar(ids)` 用玩家的那份；没有快照时走 `PRE_EQUIPPED_SKILLS` 兜底。
 */
export const SKILL_SLOTS = 7;
/**
 * **只在没有星图快照时生效的兜底技能栏**（自动验收夹具、单测、未接入星图的宿主）。
 *
 * 正式出征由壳层把星图点出来的技能经 `deploy.stars.skills` 传进来，
 * Worker 里 `createSkillBar(ids)` 用玩家的那份；**没点技能就是空手** ——
 * 设计 6.2「主动技能只来自星图」，所以这张表不能再当玩家的默认配置。
 * 顺序就是 HUD 键位顺序（`SKILL_KEYS` = Q W T F G V C），也正好覆盖 6 种元素。
 */
export const PRE_EQUIPPED_SKILLS: readonly string[] = Object.freeze([
  'harvest_gift', 'quick_step', 'divine_edict', 'forge_burst', 'ult_apollo', 'tide_splash', 'frost_field',
]);

/** 玩家基础生命上限：唯一来源是 `combat_rule.xlsx::player_hp_max`，代码不写死数值。 */
export const PLAYER_HP_MAX = RULE.player_hp_max;

/** 玩家基础走速（px/s）：唯一来源是 `combat_rule.xlsx::player_move_speed`。 */
export const PLAYER_MOVE_SPEED = RULE.player_move_speed;

/**
 * 开局朝向（`+y`，屏幕下方）。
 *
 * **本机与远端必须同源。** 曾经 `reset()` 给本机设 `0`、`createRemotePlayer()`
 * 给远端设 `Math.PI / 2`，于是 A 眼里自己朝上、B 眼里 A 朝下；`face` 在
 * `PLAYER_KEYS` 里进 hash，`players` 分项从开局就分叉，站立不动时也没有
 * 「朝移动方向」的覆盖来抹平（2026-11-22 造化校验实测 tick 60）。
 */
export const SPAWN_FACE = Math.PI / 2;

/**
 * 联机 PVP 阵亡后的**按玩家**结算倒计时（秒）。
 *
 * 用户 2026-11-21 拍板：阵亡当场爆装 → 5 秒 → 提示「撤离失败」→ 死者点
 * 「返回大厅」；其他人正常进行游戏。这个倒计时要进 `S`（按帧递减、进 hash），
 * 两端才算得出同一个「可以结算了」的时刻；提示与按钮是死者本机的 `V` 层。
 */
export const PVP_DEATH_SECONDS = 5;

/** 法力上限（设计 8.3：只有生命 + 法力两种资源；**法力不自动恢复**）。 */
export const PLAYER_MANA_MAX = RULE.player_mana_max;

/**
 * **自动验收夹具**开局塞进背包的蓝药瓶数。
 *
 * 正式玩法里药是背包物品（`combat/consumables.ts` + `item.xlsx`），带多少用多少；
 * 这个常量只服务 `createState()` 的夹具（playthrough / 单测需要一个能立刻喝药的起点）。
 * 不要再把它当「每局免费发的药」——`GameState.potions` 计数器已经删掉了。
 */
export const POTION_COUNT = RULE.potion_count;
/** 夹具同样给两瓶红药（红药只用于回血，验收里不强行断言）。 */
export const FIXTURE_HP_POTIONS = 2;

/**
 * 技能视觉事件（2026-11-15 第二批）：**只写不读**。
 *
 * 运行时逻辑（伤害、冷却、命中）完全不依赖它们；它们只是「这一帧发生了什么」的
 * 事实记录，交给绘制层按 `kind` 画方块特效。放在状态里而不是在 `paint.ts` 里
 * 猜，是因为只有战斗层知道「命中了谁、打的是哪个方向、这是第几段位移」。
 *
 * 用户原话：「所有技能都是瞬发的，也没有足够多的特效和粒子效果，让人根本看不出来
 * 放的是什么技能」。所以每个技能都有自己的 kind，形状必须能一眼分辨。
 */
export type SkillFxKind =
  | 'sweep' | 'dash' | 'bolt' | 'cast' | 'impact'
  /** 元素技能的表现：火墙 / 毒池 / 水浪 / 落雷。 */
  | 'fire' | 'venom' | 'tide' | 'shock'
  /** 地面残留（刀光灼痕 / 冰锥霜痕）：寿命长得多，让玩家在技能放完之后仍读得出「刚才是什么」。 */
  | 'sweepMark' | 'frostMark'
  /**
   * 兵燹五技能的独立形状（2026-11-29）。用户要求「一眼看出放的是什么」，
   * 而按 SkillFxKind 共用的 bolt / sweep / fire / shock 会让同形态技能撞脸。
   * 形状全部是整数格方块，遵守 docs/art-style.md §2。
   */
  | 'emberBolt' | 'emberRing' | 'forgeSea' | 'aresPillar' | 'hephaestusHammer' | 'emberMark'
  /**
   * 沧溟五技能的独立形状（2026-11-30）。规格见
   * `docs/design/forgeax-沧溟线技能美术规格.md`：只有海沫缚是地面圆池，
   * 其余是扇形 / 宽浪墙 / 大扇形 / 竖栅囚笼，不许五个圈换皮。
   */
  | 'tideFan' | 'surgeWall' | 'foamPool' | 'tideDeluge' | 'foamCage'
  /** 沧溟 bolt 残留：冷色湿痕，替掉通用的冰霜痕。 */
  | 'wetMark'
  /**
   * 天威五技能的独立形状（2026-12-01）。规格见
   * `docs/design/forgeax-天威线技能美术规格.md` v2（机制正本 v2.4 §2）：
   * 雷印 / 雷场 / 雷契走廊 / 雷幕 / 判决拉拽 + 雷痕残留。
   * 形状按新机制，数值仍由现行表驱动；印记 / tick 的 S 层数据源待机制落地。
   */
  | 'zeusSeal' | 'thunderField' | 'edictContract' | 'thunderCurtain' | 'heraPull' | 'zeusMark'
  /**
   * 美术优化方案 v1（2026-12-04）：挂印 / 引爆拆成两种形状，雷幕按结算目标逐个落雷。
   * `zeusSeal` 保留作旧路径兜底；三者共用 shape 'seal'，不新增画笔原语。
   */
  | 'zeusSealApply' | 'zeusSealBurst' | 'thunderBolt'
  /**
   * 霜序五技能（2026-12-05）。规格见 docs/design/forgeax-霜序线技能美术规格.md §4：
   * 细剑气 / 横向冰垛墙 / 自转正圆环 / 长方形冰锋推进 / 竖向跃劈霜壳。
   * 五个剪影两两不同，不与兵燹 / 沧溟 / 天威三组撞形。
   */
  | 'frostWall' | 'iceFront' | 'frostVerdict' | 'frostLeap'
  | 'frostSlash' | 'frostTell'
  /**
   * 神行五技能（2026-12-05）。规格见 docs/design/forgeax-神行线技能美术规格.md §4：
   * 单向残影 / 外向裂口 / 单链托运 / 整圈裁决 / 双链交叉，五个剪影两两不撞。
   */
  | 'athenaDash' | 'athenaRift' | 'athenaChain' | 'athenaVerdict' | 'athenaSwap'
  | 'athenaReturn'
  /**
   * 双曜五技能（2026-12-05）：单支长箭 / 三支并列箭+毒雾 / 弯月贯穿箭 /
   * 正圆箭雨 / 月牙追猎箭，五个静态剪影两两不撞；apolloTrace 是共用起手/残留层。
   * 形状全部瞬时静态，不画沿路径推进的飞行体 —— 与 bolt()/strike() 的
   * 起手一次性判定一致（见 AGENTS.md「弹道与伤害同源铁律」）。
   */
  | 'apolloSun' | 'apolloPlague' | 'apolloMoon' | 'apolloRain' | 'apolloHunt' | 'apolloTrace'
  /**
   * 敌方 4 条 burst 招式的视觉事件（2026-12-08 美术重做）：它们没有飞行体 / 区域，
   * 靠 castMonsterSkill 在放招当帧 push 一条同源事件，V 层才能认出是哪一招、给独立形状。
   * 形状静止兑现（伤害起手一次性结算），不画沿路径推进的轨迹。
   */
  | 'sunder' | 'tartarus_eruption' | 'vault_quake' | 'vault_brand';

/**
 * 霜序旋转技（2026-12-05，技能设计稿 v2）。**S 层**：挂在玩家实体上，
 * 进 PLAYER_KEYS / hash；每 12 逻辑 tick 结算一段，共 6 段。
 * 伤害在起手时按口径 B 算一次并均摊（去尾取整），避免多段把属性加成放大 6 倍。
 */
export interface SpinState {
  /** 剩余逻辑 tick（24Hz，起手 72）。 */
  ticks: number;
  /** 已打出的段数。 */
  segments: number;
  /** 单段伤害（整数）。 */
  damage: number;
}

/**
 * 神行线持续状态（2026-12-05，设计稿 v2.4 §4.3「位置编辑」）。**S 层**：
 * 挂在玩家实体上，进 PLAYER_KEYS / hash；所有字段按 sortedPlayers 全体衰减。
 * 只用整数 tick 与世界坐标，判定不读本机身份、不用三角函数与墙钟。
 */
export interface AthenaState {
  /** 疾行回声锚点：起点坐标 + 剩余逻辑 tick（24Hz×3s）。null = 无锚点可回程。 */
  anchor: { x: number; y: number; ticks: number } | null;
  /** 风隙相位剩余 tick：>0 时忽略单位碰撞且移速 ×1.2（3s = 72）。 */
  phaseTicks: number;
  /** 双蛇疾影自身提速剩余 tick（1.5s = 36）。 */
  hasteTicks: number;
  /** 信使疾影托运目标；null = 没在带人。座位下标按 id 排序取，两端一致。 */
  carry: {
    /** 'sk' = 怪下标；'player' = sortedPlayers 的座位下标。 */
    kind: 'sk' | 'player';
    index: number;
    travelled: number;
    total: number;
    ux: number;
    uy: number;
    damage: number;
  } | null;
}

/** 神行状态的空值工厂：createState / createRemotePlayer / reset 三处共用，防漏初始化。 */
/** 醉眼按目标冷却（键用 `'p:<id>'` / `'sk:<下标>'`，与印记同口径）。 */
export interface FirstStrikeCd {
  key: string;
  left: number;
}

/** 三处铭刻 S 层状态集中在一个对象里，整体进 PLAYER_KEYS / hash。 */
export interface PassiveState {
  /** 叠潮：当前层数、距上次直接命中的秒数、掉层计时。 */
  stacks: number;
  stackIdle: number;
  stackDecay: number;
  /** 润泽：距上次战斗事件的秒数（-1 = 尚未进入战斗）、剩余窗口秒数。 */
  outOfCombat: number;
  window: number;
  /** 醉眼：按目标冷却，按 key 排序、只留 left > 0 的项。 */
  firstStrikeCd: FirstStrikeCd[];
}

export function emptyPassiveState(): PassiveState {
  return { stacks: 0, stackIdle: 0, stackDecay: 0, outOfCombat: -1, window: 0, firstStrikeCd: [] };
}

export function emptyAthena(): AthenaState {
  return { anchor: null, phaseTicks: 0, hasteTicks: 0, carry: null };
}

/**
 * 霜锋秘仪的跃砸（2026-12-05）：**S 层逻辑位移**，不是 V 层插值。
 * 前 6 tick 原地高高跃起，后 6 tick 逐帧把 p.x/p.y 推到落点（镜头跟随逻辑坐标），
 * 落点到达才结算伤害。进 PLAYER_KEYS / hash，两端逐位一致。
 */
export interface VerdictLeap {
  readonly fromX: number;
  readonly fromY: number;
  readonly toX: number;
  readonly toY: number;
  ticks: number;
  readonly damage: number;
}

/** 月华穿云探测高亮（§4.1）：命中目标高亮 3s，跟着目标走，V 层现算。 */
export interface ApolloReveal {
  /** 'sk:<下标>' 或 'p:<座位 id>'。 */
  readonly targetCode: string;
  ticks: number;
}

/** 月狩穿云的追猎标记（§4.1）：箭命中后停在目标身上 4s，到期落下 40 伤。 */
export interface ApolloMark {
  readonly ownerId: string;
  /** 'sk:<下标>' 或 'p:<座位 id>'，两端一致。 */
  readonly targetCode: string;
  ticks: number;
  readonly damage: number;
}

/** 霜墙：不可打碎的线段障碍。**共享状态**，进 SHARED_KEYS / hash。 */
export interface FrostWall {
  readonly ownerId: string;
  readonly x: number;
  readonly y: number;
  readonly dirX: number;
  readonly dirY: number;
  /** 半长（px）：墙沿 dir 方向从 -half 延伸到 +half。 */
  readonly half: number;
  /** 半厚（px）。 */
  readonly thick: number;
  life: number;
}

/**
 * 向前推进的浪（怒海吞天 / 万物霜寂冰锋）。**共享状态**：进 SHARED_KEYS / hash，
 * 每 tick 由 updateWaves() 推进，front 扫过的目标才结算伤害。
 */
export interface Wave {
  readonly defId: string;
  readonly ownerId: string;
  readonly x: number;
  readonly y: number;
  readonly dirX: number;
  readonly dirY: number;
  readonly reach: number;
  readonly width: number;
  readonly damage: number;
  readonly max: number;
  /** 生成时的 s.t，用帧钟算 u，与 fx 的 life/max 逐帧对齐。 */
  readonly startedAt: number;
  /** 上一 tick 的浪头位置（距起点世界像素）；只打 (front, 新front] 区间。 */
  front: number;
}

export interface SkillFx {
  kind: SkillFxKind;
  /** 起点（世界像素）。 */
  x: number;
  y: number;
  /** 方向（弧度）：扇形朝向 / 冰锥走廊 / 冲锋轨迹。 */
  angle: number;
  /** 半径或长度（世界像素）。 */
  reach: number;
  /** 剩余生命（秒）。 */
  life: number;
  /** 总时长（秒）；绘制层用 `1 - life/max` 算进度。 */
  max: number;
}

/* ------------------------------------------------------- 状态与反应链（8.4 / 8.5） */

/**
 * 6 种元素（设计文档 8.5）。**只认这 6 种**，不做「油」那类场景属性；
 * 元素不是独立资源，它是挂在身上的**附着**（`StatusInstance` 带 `element`），
 * 两个附着凑成反应表里的一对就触发反应。
 */
/** 六权能 id；权威定义在 `shared/constants.ts::DOMAIN_IDS`（本模块不复制字面量）。 */
export type ElementId = DomainId;
export { DOMAIN_IDS };

/**
 * 全部状态 id（设计文档 8.4 的表）。定义（时长 / 效果 / 颜色）在 `status.ts`，
 * 这里只放类型，因为 `GameState` 要引用它而 `state.ts` 不允许 import 别的 combat 文件。
 */
export type StatusId =
  /* 硬控：禁止操作类 */
  | 'stun' | 'freeze' | 'paralyze' | 'root' | 'petrify' | 'sleep'
  /* 软控 / 削弱 */
  | 'slow' | 'silence' | 'disarm' | 'vulnerable' | 'grievous'
  /* 持续伤害 */
  | 'bleed' | 'poison' | 'burn'
  /* 元素附着（反应链的输入，本身也可能带效果） */
  | 'wet' | 'shock' | 'wind';

/** 反应链 id（设计文档 8.5 的 5 条，一条不多）。 */
export type ReactionId =
  'freeze' | 'paralyze' | 'detonate' | 'forgeGale' | 'wanderingPlague';

/**
 * 挂在身上的一层状态。
 *
 * `stacks` 只对「可叠层」状态有意义（设计 8.4：中毒可叠层，其余命中即上、不叠）。
 * `dot` 是**施加瞬间**按星图乘区算好的每跳伤害，之后不再重算 —— 否则中途换装
 * 会让已经点上的火自己变强。
 */
export interface StatusInstance {
  id: StatusId;
  /** 剩余秒数。 */
  left: number;
  /** 施加时的总时长（绘制 / 投影算进度用）。 */
  total: number;
  /** 层数；不可叠层的状态恒为 1。 */
  stacks: number;
  /** 每跳伤害（仅 DOT 类 > 0）。 */
  dot: number;
  /** 距下一跳的秒数。 */
  next: number;
  /**
   * 这个状态**是谁造成的**（DOT 掉血时用它判阵营）。
   *
   * 缺省 = 不知道来源 → 按环境处理（伤所有人）。玩家自己的火墙续上的点燃，
   * 这里会写 `playerSource(...)`，所以那一跳不会扣自己的血。
   */
  source?: DamageSource;
}

/** 任何可以挂状态的宿主（玩家与怪物共用一套规则）。 */
export interface StatusHost {
  statuses: StatusInstance[];
}

/** 一个玩家的意图（世界坐标 + 命令）。全部按玩家隔离。 */
export interface PlayerIntent {
  /** 走位目标（世界像素）。 */
  target: { x: number; y: number };
  moveMode: MoveMode;
  /** 点中的怪（`skeletons` 下标）；null = 没锁定。 */
  targetEnemy: number | null;
  /**
   * 点中的**另一个玩家** id（PVP 互砍目标）；null = 没锁定。
   * 和 `targetEnemy` 互斥，两者都进 `intent` ⇒ 自动逐玩家隔离 + 进状态 hash。
   */
  targetPlayerId: string | null;
  /** 正在执行的普攻指令。 */
  attackOrder: boolean;
  /** 按住不放的那次点击（用来区分单击与拖拽），视角空间 + 世界空间各存一份。 */
  press: {
    vx: number;
    vy: number;
    wx: number;
    wy: number;
    hold: boolean;
  } | null;
  /** A* 路点到世界像素。 */
  path: Vec[];
  /** 点中的掉落物 uid；null = 没有拾取指令。 */
  pickupTarget: string | null;
  /** 正在砸的可破坏物（读条中）。 */
  smash: SmashState | null;
  /** 点击锁定、正在走过去的可破坏物 uid。 */
  smashTarget: string | null;
}

/** 一次反应的发生记录（只做观测与表现，不参与判定）。 */
export interface ReactionRecord {
  id: ReactionId;
  x: number;
  y: number;
  /** 发生时刻（游戏内秒）。 */
  t: number;
}

/**
 * 不熄战神火海的「自身直伤 + 续期」状态（`skills-mechanics-redesign.md` §3.1 定案 A）。
 *
 * 只有这片火海自己的直伤出口能驱动续期，`burn` DOT 每跳、其它技能 / 普攻 /
 * 其它区域 / 反应伤害全部排除。`budget` 是剩余可存活总秒数，归零必熄 ——
 * 靠上限收敛，不靠「排除自循环」的临时判断。
 */
export interface ZoneRenew {
  /** 距下一次区域直伤的秒数。 */
  directNext: number;
  /** 续期触发冷却剩余秒数。 */
  triggerCd: number;
  /** 剩余可存活总秒数（初始 12，每帧递减，到 0 必熄）。 */
  budget: number;
}

/** 火海自身直伤 / 续期参数（设计 §3.1 初值，未入表）。 */
export const ARES_RENEW_DIRECT_TICK = 0.5;
export const ARES_RENEW_DIRECT_DAMAGE = 6;
export const ARES_RENEW_MAX_LIFE = 12;
export const ARES_RENEW_MAX_RADIUS = 260;
export const ARES_RENEW_LIFE_GAIN = 1.0;
export const ARES_RENEW_RADIUS_GAIN = 12;
export const ARES_RENEW_TRIGGER_CD = 0.5;

/**
 * 海沫囚笼的「边界钳制」（设计 §3.4）。
 *
 * **不是 status**：`root` 会禁移动与闪避，囚笼要的是圈内自由行动、只是出不了方框。
 * `targets` 是落地那一刻处于方框内的敌对目标快照（玩家 + 怪），按字典序排好进 hash；
 * 施法者自己不在其中。撞边界即停，不叠眩晕。
 */
export interface Barrier {
  ownerId: string;
  x: number;
  y: number;
  /** 方形边界半宽（`skill.xlsx::ult_aphrodite.width`）。 */
  half: number;
  /** 剩余秒数（5s）。 */
  life: number;
  /** `'p:<玩家 id>'` / `'sk:<skeletons 下标>'`。两端按同一份顺序构造。 */
  targets: string[];
}

/**
 * 天威印记（v2.4 §2）：雷印 `spark` / 敕令印 `edict`。
 *
 * **不是 StatusInstance**：印记要记住「谁贴的、贴在谁身上、内置冷却」，
 * 而且要被多个系统读（行为监听引爆、其它技能命中追雷、绘制层画倒计时）。
 * `target` 用 `'p:<玩家 id>'` / `'sk:<skeletons 下标>'`，两端按同一份顺序构造。
 */
export interface ZeusSeal {
  readonly kind: 'spark' | 'edict';
  readonly ownerId: string;
  readonly target: string;
  /** 剩余可见秒数（雷印 4 / 敕令印 6）。 */
  life: number;
  /** 内置冷却剩余秒数（雷印引爆后 8 / 敕令印追雷后 1）。 */
  cd: number;
  /** 引爆 / 追雷伤害。 */
  readonly damage: number;
}

/**
 * 天威雷场（v2.4 §2）：`shock` 不在 `ZONE_STATUS`，所以不能塞进 `Zone`
 * 续状态那条管道。这个容器不带元素、只带规则与计时，每 0.5s 直接扣血并续感电。
 * `ticks` 与伤害结算同源，绘制层读它换相，不自己推时间。
 */
export interface RuleZone {
  readonly uid: number;
  readonly x: number;
  readonly y: number;
  readonly radius: number;
  life: number;
  readonly max: number;
  next: number;
  ticks: number;
  readonly ownerId: string;
}

/**
 * 地面区域（设计 9.3「预铺地面」/ 8.5「火势蔓延、毒雾扩散」）。
 *
 * **默认不直接扣血**：每 `ZONE_TICK_SECONDS` 给范围内的身体续一次对应状态
 * （点燃 / 中毒 / 减速），伤害由 DOT 结算。唯一例外是带 `renew` 的不熄战神火海：
 * 它另有一条「区域自身直伤」出口，独立于 DOT，见 `reactions.ts::updateZones()`。
 */
export interface Zone {
  uid: number;
  /** 元素归属，决定扩散反应认不认它。 */
  element: ElementId;
  /** 每跳续上的状态。 */
  status: StatusId;
  x: number;
  y: number;
  radius: number;
  life: number;
  max: number;
  /** 距下一跳的秒数。 */
  next: number;
  /** 只有不熄战神火海带这个；`undefined` = 普通区域，零回归。 */
  renew?: ZoneRenew;
  /**
   * **谁铺的这片地**。决定它能伤到谁：`player` 的火墙不烧玩家（及以后的队友），
   * 怪铺的火墙不烧怪自己，`world` 的（地图自带毒池）伤所有人。
   *
   * 以前这里只是一个给人看的字符串 id，判定不了阵营 —— 于是「自己的火墙烧自己」
   * 被当成设计写进了文档。来源升级成 `DamageSource` 之后这条规则才有地方落。
   */
  source: DamageSource;
}

/** DOT 结算间隔（秒）：每 0.5 秒一跳，肉眼能读出节奏，也不会每帧写一次血。 */
export const DOT_TICK_SECONDS = RULE.dot_tick_seconds;
/** 区域续状态的间隔（秒）。 */
export const ZONE_TICK_SECONDS = RULE.zone_tick_seconds;
/** 「水 + 雷」麻痹的传导半径（世界像素）。 */
export const REACTION_CHAIN_RADIUS = RULE.reaction_chain_radius;
/** 区域半径上限：风蔓延可以长大，但不能吃到整张图。 */
export const ZONE_RADIUS_MAX = RULE.zone_radius_max;

/**
 * 位移技能进行中的状态。冲锋**不是瞬移**：它按 `DASH_SPEED` 分帧推进，
 * 每一帧检查碰撞、结算沿途命中，所以画面里能看到人冲过去的过程。
 */
export interface DashState {
  /** 已冲出的距离（世界像素）。 */
  travelled: number;
  /** 目标距离。 */
  total: number;
  readonly ux: number;
  readonly uy: number;
  /** 撞到目标时的伤害（起手时按星图乘区算好）。 */
  readonly damage: number;
  /** 本次位移已经打过的怪下标，同一只只挨一次。 */
  hit: number[];
  /** 本次位移已经打过的**玩家 id**，同一个身体只挨一次（PVP 互砍）。 */
  hitPlayers: string[];
  /** 来源技能 id：位移沿途要挂的元素 / 状态从技能定义里取，不另存一份。 */
  readonly skillId: string;
}

/** 位移技能速度（世界像素 / 秒）：220px 的冲锋 ≈ 0.23 秒，读得到过程。 */
export const DASH_SPEED = RULE.dash_speed;

export interface SkillSlot {
  /** authored 技能 id；null = 空格。 */
  id: string | null;
  /** 剩余冷却秒数；0 = 可用。 */
  cooldown: number;
}

/** 读条中的技能。瞬发技能永远不会出现在这里。 */
export interface CastState {
  /** 技能栏下标，只用于 HUD 定位（技能身份看 `id`）。 */
  readonly slot: number;
  readonly id: string;
  /** 已经读过的秒数（可变，每帧推进）。 */
  t: number;
  readonly total: number;
  /** 起手瞬间的瞄准点（世界像素）：读条完成时按它结算，不会跟着鼠标飘。 */
  readonly aimX: number;
  readonly aimY: number;
}

/**
 * 默认技能栏：前几个格子装满 `ids`（缺省＝夹具兜底表），其余留空。
 * v4：`ids` 可能混进铭刻 id；挂起行（`blocked_by`）在这里滤掉，
 * 免得玩家看见一个不生效的格子。两端读同一份注册表，技能栏天然同源。
 */
export function createSkillBar(ids: readonly string[] = PRE_EQUIPPED_SKILLS): SkillSlot[] {
  const blocked = new Set<string>(passiveTable.filter((r) => r.blocked_by !== '').map((r) => r.id));
  const usable = ids.filter((id) => !blocked.has(id));
  const bar: SkillSlot[] = [];
  for (let i = 0; i < SKILL_SLOTS; i += 1) {
    bar.push({ id: usable[i] ?? null, cooldown: 0 });
  }
  return bar;
}

/**
 * 上限的**唯一公式**（口径 B：基础值 + 耐力/智慧派生值）。
 *
 * 只认「当前穿戴 + 该玩家自己的星图节点」，两者都在 `PLAYER_KEYS` / hash 里，
 * 所以本机 deploy、远端入座、帧末收敛三处必须用这一份，别各自复刻。
 * `attributePointsFrom` 内含 `usableGear`：破损件完全失效、双武器只算激活槽。
 */
export function vitalsOf(gear: InventoryState, starNodes: readonly string[]): Vitals {
  return vitalsFrom(attributePointsFrom(gear, starNodes), {
    hp: PLAYER_HP_MAX,
    mana: PLAYER_MANA_MAX,
  });
}

/** 当前值按 oldMax→newMax 等比缩放：整数取模 + 整除，不引入浮点比例乘算。 */
function scaleCurrent(current: number, oldMax: number, newMax: number): number {
  if (oldMax <= 0) return Math.min(newMax, Math.max(0, Math.trunc(current)));
  const numerator = Math.trunc(current) * newMax;
  const scaled = (numerator - (numerator % oldMax)) / oldMax;
  return Math.min(newMax, Math.max(0, scaled));
}

/**
 * 把上限收敛到该玩家**当前穿戴 + 星图**，当前血 / 蓝按比例缩放（去尾 + 钳位）。
 *
 * 帧同步落点：`stepAll()` 帧末按 `sortedPlayers` 对全体各跑一次的共享系统，
 * 因此覆盖三类同源变化 —— 服务器贴定的 equip/unequip/active 命令帧、
 * 拾取时武器自动进空武器槽、装备耐久打到 0 / 修好后失效或恢复。
 * 这几个数都进 hash，两端在同一帧末读同一份 S ⇒ 逐位一致。
 * 上限没变时是纯 no-op，不会把喝药 / 回复 / 挨打的当前值反复去尾抹掉。
 */
export function syncPlayerVitals(p: Player): void {
  const v = vitalsOf(p.runInventory, p.starNodes);
  if (p.maxHp === v.hpMax && p.maxMana === v.manaMax) return;
  p.hp = scaleCurrent(p.hp, p.maxHp, v.hpMax);
  p.mana = scaleCurrent(p.mana, p.maxMana, v.manaMax);
  p.maxHp = v.hpMax;
  p.maxMana = v.manaMax;
}

/**
 * 出征时把上限落到这一局的角色上，并把血 / 蓝拉满。
 *
 * 洗点 / 换装后下一局立刻生效；局内也能实时生效（见 `syncPlayerVitals`）。
 * 设计 6.4「局内不能换 build」仍成立：Worker 只在 deploy 时收到一份节点快照，
 * 之后没有任何接口能改 `starNodes`，能改的只有穿戴。
 */
export function applyStarMods(s: GameState, mods: CombatModifiers): void {
  const vitals = vitalsOf(s.runInventory, mods.starNodes);
  s.maxHp = vitals.hpMax;
  s.hp = s.maxHp;
  s.maxMana = vitals.manaMax;
  s.mana = s.maxMana;
}

/* ------------------------------------------------- 单局骨架（搜打撤，设计文档 10） */

/**
 * 关卡类型。三类共用同一套地图与战斗，差别只在「什么算结束、死了掉什么」：
 *
 * - `story`  主线：清怪即完成，失败不掉装备（剧情优先，不惩罚）
 * - `dungeon` 副本：必须撤离才算带走；死亡掉落留在原地（捡回一次待做）
 * - `pvpve`  搜打撤：必须撤离；死亡全部掉落
 *
 * 自动验收夹具默认 `story`，所以「清怪 → 通关」的旧链路一条都没变。
 */
export type RunKind = 'story' | 'dungeon' | 'pvpve';

/** 一局 15 分钟（设计文档 10.1）。局内不区分阶段，只按剩余时间推进开门档位。 */
export const RUN_SECONDS = 900;
/**
 * 引导 8–12 秒，取区间下限 8 秒：搜打撤里「撤」要利索，站桩越久越像罚站。
 * 分 3 段给音效/光效（设计文档 10.6）。
 */
export const PORTAL_GUIDE_SECONDS = 8;
export const PORTAL_STAGE_COUNT = 3;
/** 站在这个半径内才允许引导（世界像素，约 2 格）。 */
export const PORTAL_RADIUS = 64;
/** 每扇门可开启次数：一次只送 1 人，送走即变灰门（最多 4 人开局 / 最终 6 扇）。 */
export const PORTAL_USES = 1;
/** 夹具没有门字段时的环带回退门数。 */
export const PORTAL_COUNT = 5;

/**
 * 验收脚本（`project play`）统一带的固定 seed，见 `meta-ui/shell-bridge.js`。
 * 玩家 PVE 每局 crypto 随机、联机由服务端下发；验收局靠它保持可复现。
 */
export const FIXTURE_RUN_SEED = 0x5eed1234;

/**
 * 撤离门的分档开放**只作用于正式图的玩家局**：`arena-test.ts` 夹具、单测与
 * 带验收固定 seed 的 `project play` 沿用「开局全门可用」，写死门坐标的验收
 * 才不会被节奏改动打挂。判据同时被 `reset()` 与 `updatePortalSchedule()` 用。
 */
export function portalScheduleOn(map: ArenaMap, seed: number): boolean {
  return map.id === 'Arena' && (seed >>> 0) !== FIXTURE_RUN_SEED;
}

/**
 * 一扇传送门。`progress` 只在玩家主动引导时增长，受击 / 离开 / 闪避只把它
 * 清零 —— **不给硬直**（设计文档 10.6 v4 修正：清空进度本身就是惩罚）。
 */
export interface Portal {
  readonly id: number;
  x: number;
  y: number;
  /** 0..1 当前引导进度；`1` 的同一帧即开启并送走玩家。 */
  progress: number;
  /** 剩余开启次数；耗尽 = 永久关闭。 */
  uses: number;
  /** 已从这里撤离的人数。 */
  opened: number;
  state: 'armed' | 'spent';
  /** 本帧玩家是否站在门圈内（纯表现，不参与判定）。 */
  inRange: boolean;
}

/**
 * 传送门的坐标**来自 LDtk**（`ArenaMap.portals`，编辑器里可拖动）：门是地图的一部分，
 * 摆在哪由地形决定，不由运行时猜。
 *
 * 这里只做三件事：吸附到可走格、去掉完全重合的门、给每扇门补状态。
 * 只有**没有门字段的地图**（自动验收夹具 `arena-test.ts`）才回退到椭圆环带布点，
 * 保证任何一张图都有出口 —— 回退分支与地图数据无关，纯几何、确定性。
 */
export function createPortals(w: World, count = PORTAL_COUNT): Portal[] {
  const spots: { x: number; y: number }[] = [];
  const fromMap = w.map.portals;
  if (fromMap !== undefined) {
    for (const spot of fromMap) {
      const at = nearestWalkable(w, spot.x, spot.y);
      // 只去重「吸附后落在同一点」的门；摆得近是地图作者的意图，不替人挪。
      if (spots.some((q) => Math.sqrt((q.x - at.x) * (q.x - at.x) + (q.y - at.y) * (q.y - at.y)) < 1)) continue;
      spots.push(at);
    }
  }
  if (spots.length === 0) {
    const { pxWid, pxHei } = w.map;
    const cx = pxWid / 2;
    const cy = pxHei / 2;
    const rx = Math.max(w.grid * 2, pxWid * 0.34);
    const ry = Math.max(w.grid * 2, pxHei * 0.34);
    for (let i = 0; i < count; i += 1) {
      let picked: { x: number; y: number } | null = null;
      for (let attempt = 0; attempt < 8 && picked === null; attempt += 1) {
        const a = -Math.PI / 2 + (Math.PI * 2 * (i + attempt * 0.19)) / count;
        const spot = nearestWalkable(w, cx + cos(a) * rx, cy + sin(a) * ry);
        const clear = spots.every((q) => Math.sqrt((q.x - spot.x) * (q.x - spot.x) + (q.y - spot.y) * (q.y - spot.y)) >= w.grid * 2);
        if (clear) picked = spot;
      }
      // 八次都挤在一起也要留一扇门：宁可重叠，也不能让本局没有出口。
      const fallbackAngle = -Math.PI / 2 + (Math.PI * 2 * i) / count;
      const spot = picked ?? nearestWalkable(
        w, cx + cos(fallbackAngle) * rx, cy + sin(fallbackAngle) * ry,
      );
      spots.push(spot);
    }
  }
  return spots.map((spot, index) => ({
    id: index,
    x: spot.x,
    y: spot.y,
    progress: 0,
    uses: PORTAL_USES,
    opened: 0,
    state: 'armed' as const,
    inRange: false,
  }));
}

/* ------------------------------------------------- 可破坏物（设计 10.5） */

/**
 * 一个可破坏物（设计 10.5「替代搜容器」）。
 *
 * 它**不是**血条怪：砸开是一段**站桩的引导**（`smash_seconds` 2–4 秒），
 * 期间不能移动、被挨打就断，砸完还会发出声响惊醒周围的怪 —— 三个要素
 * （背身、站桩、声音）凑齐，偷袭玩法才成立。
 *
 * 位置来自地图（LDtk `Destructible`），运行时只做吸附，不布点。
 */
export interface DestructibleObj {
  /** 稳定 id：地图实体 id（`destructible_c_r`）。 */
  readonly uid: string;
  /** `destructible.xlsx` 的行 id（crate / coffer / reliquary），不是显示名。 */
  readonly kind: string;
  x: number;
  y: number;
  /** 0..1 砸开进度；`broken` 为 true 时恒为 1。 */
  progress: number;
  /**
   * **已经砸开**：整局不可逆的唯一判据（命中、起手、绘制、小地图全都只认它）。
   *
   * 曾经把这个信息塞在 `rubble > 0` 里 —— 结果残骸 6 秒后倒计时归零，
   * 箱子就在地图上"复活"了（2026-11-16 用户实测）。`broken` 与残骸倒计时
   * 必须分开：前者是**状态**，后者只是**表现还剩几秒**。
   */
  broken: boolean;
  /**
   * 残骸剩余秒数（**纯表现**）：> 0 时画几块散落木板并淡出，归零后地上什么都不画。
   * 它不参与任何玩法判定 —— 判「砸开没有」永远看 `broken`。
   */
  rubble: number;
  /** 本帧是否正在被砸（纯表现：挥砍动作 / 尘土 / 进度条）。 */
  smashing: boolean;
}

/**
 * 正在砸的那一个。`total` 在起手时按表算好，之后不再重算 ——
 * 中途换武器 / 换乘区不该让已经砸了一半的箱子变长。
 */
export interface SmashState {
  readonly uid: string;
  readonly kind: string;
  t: number;
  readonly total: number;
}

/** 可破坏物：站位半径（世界像素）—— 站不到这里就得先走过去。 */
export const SMASH_RANGE = 72;
/** 砸开时每 `SMASH_SWING_SECONDS` 秒补一次挥砍动作（「有挥砍音效」的动作侧等价物）。 */
export const SMASH_SWING_SECONDS = 0.45;
/** 残骸留在地上的秒数：砸完还能读出「这里被我砸过」。 */
export const RUBBLE_SECONDS = 6;

/**
 * 从地图生成这一局的可破坏物。`reset()` 每次都重建，所以重开一局（R）会把
 * 砸掉的箱子放回去 —— 那是「重玩这张图」，不是「这一局的战果」。
 */
export function spawnDestructibles(map: ArenaMap): DestructibleObj[] {
  return (map.destructibles ?? []).map((entry) => ({
    uid: entry.id,
    kind: entry.kind,
    x: entry.x,
    y: entry.y,
    progress: 0,
    broken: false,
    rubble: 0,
    smashing: false,
  }));
}

export interface Particle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  life: number;
  max: number;
  size: number;
  color: string;
}

/**
 * 伤害跳字：**纯表现（V 层）**，和 `particles` / `toast` 同级。
 *
 * 由两个伤害出口在扣血当帧生成，绘制层按本机座位过滤后画在受击者头顶。
 * 它不进 `state-hash.ts` 的 `SHARED_KEYS` / `PLAYER_KEYS`、不参与任何判定，
 * 所以两端即使各自只画与自己相关的那几条也不会分叉；判定层也**不读**本机身份
 * （`fromPlayerId` / `targetPlayerId` 都来自伤害来源与目标实体）。
 */
export interface DamagePop {
  /** 世界坐标：受击者头顶。 */
  x: number;
  y: number;
  /** 这一下实际扣掉的血量（绘制时取整）。 */
  amount: number;
  /** 受击的是玩家还是怪；玩家必须带 id 才能判断「是不是我」。 */
  target: 'player' | 'monster';
  targetPlayerId?: string;
  /** 施加伤害的玩家 id（怪 / 环境伤害为空）。 */
  fromPlayerId?: string;
  /** 施加方阵营，用来区分「其他玩家打我」和「怪物打我」。 */
  sourceOwner?: 'player' | 'monster' | 'world';
  /** 同帧多段伤害的横向错列，按队列长度算，不用随机。 */
  drift: number;
  life: number;
  max: number;
}

export interface Skeleton {
  x: number;
  y: number;
  /** 出生地（`map.monsters` 的 LDtk 实体坐标 / GM 召唤点）：脱战归位的目的地。 */
  readonly homeX: number;
  readonly homeY: number;
  hp: number;
  maxHp: number;
  alive: boolean;
  attackCd: number;
  hit: number;
  bob: number;
  /**
   * Screen-space heading toward the player (radians, 0 = +x, +PI/2 = down).
   * The painter uses it to turn the body (front / back + mirror) instead of
   * sliding a always-facing-camera sprite across the floor.
   */
  face: number;
  /** Counts down from `SWING_TIME` after a landed blow; drives the lunge. */
  swing: number;
  /** Walk-cycle counter advanced only while the body actually moves. */
  stride: number;
  /** True while this monster is actually covering ground this frame. */
  moving: boolean;
  /** Authored monster id from `monster.xlsx`; drives the loot pool. */
  monsterId: string;
  /** Cached A* route to the current goal, recomputed on a timer. */
  path: Vec[];
  repath: number;
  /** 身上挂着的状态（硬控 / DOT / 元素附着），规则见 `status.ts`。 */
  statuses: StatusInstance[];
  /**
   * 是否已经被惊醒（设计 10.5「破坏会惊醒周围的怪」）。
   *
   * 感知半径是**每只怪**的 `monster.xlsx::sense_radius`：玩家走进圈里、
   * 挨了一刀、或者附近有东西被砸开，它就醒了。脱战超距后走回 `homeX/homeY`
   * 并重新睡下，之后照旧能被这三个入口唤醒（不是整局单向）。
   * 没醒的怪只站着盯人 —— 这就是「先清场再破坏」能成立的前提。
   */
  awake: boolean;
  /**
   * 本帧的移动目标：追人 / 回出生地 / 原地。用于路径缓存失效（切目标强制重算）
   * 与「归位态 vs 追击态」的滞回判据；**不参与索敌**（索敌恒为 `nearestPlayer`）。
   * 进 skeletons hash 组，两端逐位一致。
   */
  goal: 'player' | 'home' | 'none';
  /**
   * 每个**怪物技能**的剩余冷却，按 `monster.xlsx::skills` 的顺序一一对应
   * （`monster-skills.ts::monsterSkillsOf()` 是唯一读序的地方）。
   *
   * 存成稀疏数组而不是定长：`state.ts` 不能 import 技能表（那会把
   * `projectile-runtime` 拉进状态模块，形成真正的运行时环）。没写过的位置
   * 一律当 0（= 立刻可放），写回时按下标补上，长度自然长成技能数。
   *
   * 可选：单测 / 验收夹具手搓 `Skeleton` 字面量时不必关心冷却（缺省 = 全就绪）。
   */
  skillCd?: number[];
}

/**
 * 一件掉落物从爆点飞到落点的表现状态（用户 2026-11-17「喷射式掉落」）。
 * **只影响绘制**：拾取、命中、名字牌仍以 `Drop.x/y`（落点）为权威，
 * 所以飞行期间玩家点名字牌走过去，落地那一刻正好能捡 —— 玩法断言不用改。
 */
export interface DropFlight {
  /** 爆点（世界像素）：怪的死亡点 / 箱子中心 / 上一局的死亡点。 */
  readonly fromX: number;
  readonly fromY: number;
  /** 抛物线峰值高度（像素）。 */
  readonly height: number;
  /** 飞行时长（秒，不含 delay）。 */
  readonly duration: number;
  /** 起跳延迟（秒）：多件依次错开 = 一件一件往外掉。 */
  readonly delay: number;
  /** 已经过的时间（秒）；由 `updateDrops()` 每帧推进。 */
  t: number;
}

/** 喷射式掉落的统一节奏：峰值高度 / 飞行时长 / 每件起跳间隔。 */
export const DROP_FLIGHT_HEIGHT = 58;
export const DROP_FLIGHT_SECONDS = 0.58;
export const DROP_FLIGHT_STAGGER = 0.12;

/** 一件掉落物的飞行初始状态；`index` 决定它在「一件接一件往外掉」里的次序。 */
export function makeDropFlight(fromX: number, fromY: number, index: number): DropFlight {
  return {
    fromX,
    fromY,
    height: DROP_FLIGHT_HEIGHT + (index % 3) * 7,
    duration: DROP_FLIGHT_SECONDS,
    delay: index * DROP_FLIGHT_STAGGER,
    t: 0,
  };
}

/**
 * 飞行中物品本体的视觉位置（世界像素）。**落点 `Drop.x/y` 与名牌从不改变** ——
 * 拾取判定、命中、投影、点击坐标全部锚在落点，只有绘制层读这里把剑画在半空。
 * 这样「飞到空中再落地」是纯表现，不会让正在点名字牌的玩家点空。
 */
export function dropFlightPose(drop: Drop): {
  x: number; y: number; groundY: number; airborne: boolean;
} {
  const flight = drop.flight;
  if (flight === undefined) {
    return { x: drop.x, y: drop.y, groundY: drop.y, airborne: false };
  }
  const stage = flight.t - flight.delay;
  if (stage >= flight.duration) {
    return { x: drop.x, y: drop.y, groundY: drop.y, airborne: false };
  }
  // 起跳前停在爆点：一件一件错开，而不是同时弹出。
  const u = Math.max(0, stage) / flight.duration;
  const groundY = flight.fromY + (drop.y - flight.fromY) * u;
  const x = flight.fromX + (drop.x - flight.fromX) * u;
  const lift = sin(Math.PI * u) * flight.height;
  return { x, y: groundY - lift, groundY, airborne: stage >= 0 };
}

/**
 * 落地了没有 —— 掉出来的东西**落地之后才显名、才能点、才能捡**
 * （用户 2026-11-17：「爆出来的物品要掉到地上才显示名称，才可以拾取」）。
 *
 * 判据是飞行状态自己：`updateDrops()` 在落地那一帧清掉 `flight`，
 * 这里再兜一层时间判断，所以单测里手搓的 Drop 也能问。
 */
export function dropLanded(drop: Drop): boolean {
  const flight = drop.flight;
  if (flight === undefined) return true;
  return flight.t >= flight.delay + flight.duration;
}

/**
 * **实例字段平铺在掉落物上**（`Partial<ItemFields>`）：耐久 / 耐久上限 / 重铸与
 * 修理次数 / 词条 / 恒定伤害 / 法强 / 防具主词条 / 堆叠数量 / 展示字段。
 * 遗物与当场爆装用 `itemFields()` 整份写入，捡起时 `itemFields(drop)` 整份搬回
 * `ItemInstance` —— 中间层不再各写一份白名单。没有字段 = 老存档 / 演示剑：
 * 攻击侧回落旧的中值口径，保证向后兼容。`Drop` 进 hash，两端必须同源构造。
 */
export interface Drop extends Partial<ItemFields> {
  /** Stable identity for an explicit pickup order / cross-window request. */
  uid: string;
  x: number;
  y: number;
  /** Visual / compatibility category: every weapon drop is drawn as a sword. */
  kind: 'longsword';
  t: number;
  /** Authored item id, present when this drop came from a weighted loot roll. */
  itemId?: string;
  name?: string;
  monsterId?: string;
  /**
   * 这一件是**上一局阵亡掉在副本里的遗物**（设计 4）。绘制层据此画一圈冷白边，
   * 结算时 `leftoverDeathDrops()` 靠它把没捡走的写回死亡掉落槽。
   */
  fromDeathDrop?: boolean;
  /**
   * Result of `layoutDrops()` for the CURRENT frame. `undefined` means "not
   * laid out yet" (a drop created this frame, or a unit-test fixture), which
   * falls back to the single-item anchor. `null` means "still in flight" --
   * such a drop has no plate until it lands.
   */
  label?: DropLabel | null;
  /** 飞行动画状态；落地后由 `updateDrops()` 清掉。详见 `DropFlight`。 */
  flight?: DropFlight;
}

/**
 * Ground loot is a TINY model plus a name plate, and the plate is the ONLY
 * click target. The old 26px radius around the item swallowed the whole monster
 * standing on it: a player aiming at the skeleton kept ordering a pickup.
 * 用户 2026-12-12：小模型也不再可点，只有点名牌才下单拾取。
 */
/** 小模型的展示半径（世界像素）：**不参与点击判定**，名牌才是唯一命中区。 */
export const DROP_MODEL_RADIUS = 12;
/**
 * 拾取半径（世界像素）：`classifyPointer()` 的「要不要走过去」与
 * `updateDrops()` 的「够不够得着」共用同一个数，不许两处各写一个 50。
 * 已经在半径内只下单拾取、不再走位，两端由同一份 S 得出同一份结论。
 */
export const DROP_PICKUP_RANGE = 50;
/** Top of the tiny model above the ground point; the plate floats above it. */
export const DROP_MODEL_TOP = -26;
export const DROP_LABEL_H = 20;
export const DROP_LABEL_GAP = 8;
/**
 * 每件散落物的名牌**先挂在自己正上方**；牌面真重叠时才逐行往上错开，
 * 一列最多这么多行，再挤不下就往旁边开列。它只是换列阈值，**不是显示总数上限**：
 * 落地的散落物一件都不能没有名牌。5 行 × 24px = 96px，再高就有出屏风险。
 */
export const DROP_LABEL_ROWS = 5;
/** Vertical spacing of fanned-out plates: plate height + 4px breathing room. */
export const DROP_LABEL_STEP = DROP_LABEL_H + 4;
/**
 * 牌面之间的空隙（世界像素）：既用于「要不要错开」的碰撞判定余量，
 * 也用于左右开列时的列间距。名牌只在会互相盖住时才挪开。
 */
export const DROP_PILE_GAP = 6;

/**
 * 白 < 绿 < 蓝 < 紫 < 橙 < 暗金；未知品质排在白之下。
 * 2026-12-09 补暗金：以前落到 default 0，暗金会排在所有品质之前，
 * 与「稀有度越高越后面飞出」正好相反。
 */
export function dropQualityRank(quality?: string): number {
  switch (quality) {
    case '白': return 1;
    case '绿': return 2;
    case '蓝': return 3;
    case '紫': return 4;
    case '橙': return 5;
    case '暗金': return 6;
    default: return 0;
  }
}

/** A laid-out plate: box + how far it had to move from its own anchor. */
export interface DropLabel {
  x: number;
  y: number;
  w: number;
  h: number;
  /** 往上错开的行数：0 = 正对这件散落物的默认牌位。 */
  index: number;
  /** 往旁边开出的列号：0 = 自己锚点列，1 = 右侧，2 = 左侧，依次类推。 */
  column: number;
}

/** Display name of a drop; unlabelled debug drops still read as a sword. */
export function dropLabelName(drop: Drop): string {
  return drop.name !== undefined && drop.name.length > 0 ? drop.name : '长剑';
}

/** Plate width estimated from the name (CJK glyphs are ~1em at 12px). */
function labelWidth(name: string): number {
  return Math.max(44, Array.from(name).length * 13 + 20);
}

/**
 * The plate box a drop would get on its own. The column keeps this as its
 * bottom entry, so a single drop (or the last of a pile) looks exactly like it
 * always did.
 */
export function dropLabelAnchor(drop: Drop): { x: number; y: number; w: number; h: number } {
  const w = labelWidth(dropLabelName(drop));
  const bottom = drop.y + DROP_MODEL_TOP - DROP_LABEL_GAP;
  return { x: drop.x - w / 2, y: bottom - DROP_LABEL_H, w, h: DROP_LABEL_H };
}

/**
 * The plate's WORLD-space box. `attack.ts` uses it for hit testing and
 * `paint.ts` for drawing, so the visible highlight and the clickable area can
 * never disagree. Returns null only while the drop is still in flight.
 */
export function dropLabelRect(drop: Drop): DropLabel | null {
  // 还在空中：**没有名牌**。名牌就是点击目标（见 `attack.ts::dropAtPoint`），
  // 所以"落地才显名"和"落地才能捡"是同一条判据，不会各走一套。
  if (!dropLanded(drop)) return null;
  if (drop.label !== undefined) return drop.label;
  return { ...dropLabelAnchor(drop), index: 0, column: 0 };
}

/** One weighted loot roll, recorded for the run report and settlement. */
export interface LootRecord {
  monsterId: string;
  itemId: string;
  name: string;
  quality: string;
  damageMin: number;
  damageMax: number;
  /** 三级抽取的来源：部位级类别与掉落档位（`monster.xlsx::tier`）。 */
  category: string;
  tier: string;
}

/**
 * 掉落 uid：`drop-${runKey}-${dropSeq}`，序号属于 `S`（`GameState.dropSeq`），
 * 每局从 0 数起；key 属于本局，跨局不同。
 *
 * 序号挂在 state 上而不是模块全局：帧同步里两台机器开局前玩过的局数不同，
 * 全局计数器会得到不同 uid（`drop-1` / `drop-3`），uid 既进全状态 hash，又是
 * `pickupTarget` 的匹配键，于是两端对不上。
 *
 * 但只靠每局归零的序号会让不同局的掉落撞名：掉落 uid 随物品原样回大厅、
 * 留在仓库与装备栏，两局各留一件的第 K 件掉落都是 `drop-K`，`findItem()`
 * 先扫网格再扫装备栏，会搬错对象（2026-12-26 线上「装备栏拖进仓库怎么也
 * 拖不掉」）。所以拼上本局唯一的 `runKey`：PVP 由 relay 生成随开局下发，
 * PVE 由壳层出征时生成，两端拿到同一个值，既不撞号也不分叉。
 *
 * `runKey` 缺省（旧夹具 / 单测不带）时由 `runSeed` 派生，两端同种子仍一致。
 */
export function fallbackRunKey(seed: number): string {
  return 's' + (seed >>> 0).toString(36);
}

export function nextDropUid(s: GameState): string {
  s.dropSeq += 1;
  return `drop-${s.runKey}-${s.dropSeq}`;
}

/** 区域的稳定 id：和掉落 uid 同理，序号属于 `S`，每局归零。 */
export function nextZoneUid(s: GameState): number {
  s.zoneSeq += 1;
  return s.zoneSeq;
}

export interface Player {
  /**
   * 稳定身份。单机恒为 `'p0'`；联机时用座位 id。
   *
   * 它是「谁是最近的玩家」这类判定的破平键：两端算 argmin 时距离可能完全相同，
   * 只有按 id 破平才能保证选出同一个。**不要用数组下标**——远端玩家的插入顺序
   * 等于网络到达顺序，两端不同。
   */
  id: string;
  /** 头顶显示名（联机时来自座位名单）。单机为空。 */
  name?: string;
  x: number;
  y: number;
  vx: number;
  vy: number;
  face: number;
  /**
   * Walk-cycle counter, advanced by ground DISTANCE (see `STRIDE_PIXELS`), so
   * the step rate always matches the speed the body is actually moving.
   */
  stride: number;
  /** 当前血量。远端玩家同样有 —— 怪物打谁，谁掉血。 */
  hp: number;
  maxHp: number;
  invuln: number;
  dodge: number;
  dodgeCd: number;
  attackCd: number;
  attackFx: number;
  hurt: number;
  /**
   * 本帧是否挨了一次「能打断引导」的技能命中（`skill.xlsx::interrupt = 1`）。
   * 帧首由 `tickTimers()` 清零、帧中由 `damagePlayer()` 置位、帧末由
   * `advanceCast()` 读取；只服务读条打断，不参与闪红 / 无敌帧。
   * 判定层字段，必须进 `state-hash.ts::PLAYER_KEYS`（两端逐位一致）。
   */
  castBreak: boolean;
  /** 指向性技能待发指令；null = 没有。S 层字段，进 PLAYER_KEYS / hash。 */
  castTarget: CastTarget | null;
  trail: { x: number; y: number; life: number }[];
  /** 冲锋进行中；null = 没在位移。绘制层据此画前倾 + 残影。 */
  dash: DashState | null;
  /** 施法姿态剩余秒数：> 0 时手臂保持抬起（举杖读条），归零回站姿。 */
  castPose: number;
  /**
   * 玩家身上的状态（设计 8.4 对玩家同样成立：禁锢禁移动、沉默禁技能…）。
   * 当前没有怪物技能会施加状态 —— 支撑逻辑与单测已就位，等怪物技能批次接来源。
   */
  statuses: StatusInstance[];
  /**
   * 这个玩家的**操作意图**（点哪里、想打谁、走到哪、在砸什么）。
   *
   * 为什么挂在玩家身上而不是 `GameState` 上：规则函数要按玩家各跑一遍
   * （`classifyPointer` / `walk` / `updateDestructibles` / 拾取），两个人共用
   * 一份意图就等于「远端玩家用我的意图行动」——这正是两端画面不一致的来源。
   *
   * `GameState` 上的同名字段保留为**代理 getter**，指向 `players[me].intent`：
   * 渲染、HUD、相机这些第一人称视角的代码继续写 `s.target` 就行。
   */
  intent: PlayerIntent;

  /* ---------------------------------------------------------------
   * 按玩家隔离的**战斗资源**。
   *
   * 为什么必须挂在 Player 上：帧同步里每台机器都跑完整模拟，所以每台机器
   * 都持有全体玩家的背包 / 法力 / 技能栏 / 读条 —— 不需要「去看对方背包」。
   * 玩家死亡时直接读 `p.runInventory` 就能把装备爆成掉落物。
   *
   * `GameState` 上的同名字段改成了代理 getter 指向 `this.player.xxx`：
   * `updatePlayer()` 临时把 `s.player` 指向当前玩家，所有既有规则函数
   * （普攻 / 技能 / 药水 / 耐久 / 拾取）就自动作用于那个人。
   * --------------------------------------------------------------- */
  runInventory: InventoryState;
  weaponSlots: [WeaponId | null, WeaponId | null];
  activeWeaponSlot: 0 | 1;
  carriedItems: string[];
  mana: number;
  maxMana: number;
  skillBar: SkillSlot[];
  starSkills: readonly string[];
  /**
   * 星图点亮节点（**进 PLAYER_KEYS / hash**）。
   *
   * 2026-12-04：以前每帧演算用的是「每台机器自己造的一份全局乘区」，
   * A 端拿 A 的星图算全体、B 端拿 B 的星图算全体 ⇒ 同一个技能两端伤害不同。
   * 现在乘区按**当前迭代的玩家实体**现算，数据来自云端下发的每座位快照，
   * 两端对同一个人拿到同一份节点列表。
   */
  starNodes: readonly string[];
  cast: CastState | null;
  /** 霜序旋转技持续状态；null = 没在转。S 层，进 PLAYER_KEYS / hash。 */
  spin: SpinState | null;
  /** 霜锋秘仪跃砸；null = 没在跃。S 层，进 PLAYER_KEYS / hash。 */
  verdictLeap: VerdictLeap | null;
  /** 神行线持续状态（S 层，进 PLAYER_KEYS / hash）。恒非 null，空值走 emptyAthena()。 */
  athena: AthenaState;
  /** 铭刻的逐帧状态（S 层，进 PLAYER_KEYS / hash）：叠潮叠层 / 润泽窗口 / 醉眼目标冷却。 */
  passiveState: PassiveState;
  /**
   * 法杖能量：按**装备实例 uid** 一条（S 层，进 PLAYER_KEYS / hash）。
   * 只挂在局内玩家实体上，不写进 `ItemInstance`（实例会被透传进存档 / 掉落）；
   * 缺键 = 满值。逐帧恢复见 `staff-energy.ts::recoverStaffEnergy()`。
   */
  staffEnergy: Record<string, number>;
  manaSurge: number;
  /** 红药剩余生效秒数：> 0 时按每秒速率缓慢回血。 */
  hpSurge: number;
  channel: number | null;
  /**
   * 联机 PVP 阵亡后的**按玩家**结算时钟（秒）：
   * `-1` = 未阵亡；`> 0` = 倒计时中；`0` = 可以提示「撤离失败」。
   *
   * 属于 `S`：由 `tickTimers()` 对全体玩家按帧递减、进全状态 hash，两端逐位
   * 一致。它**不是**全局结局 —— 死者 `hp <= 0` 后停止行动、当场爆装，其余
   * 玩家继续跑同一帧；只有死者本机的 `V` 层会据此弹结算面板。
   * 单机 / PVE 恒为 -1，那条链路仍由 `s.gameOver` 收口，逐位不变。
   */
  deathTimer: number;
  /**
   * 这个玩家是**主动点「放弃比赛」**离场的（不是被打死 / 超时）。
   *
   * 属于 `S`、进 `PLAYER_KEYS`：两端都从同一条输入帧里读到它，本机结算面板
   * 才能据此决定「直接回大厅」还是「弹面板等玩家点返回大厅」，而不会出现
   * 一端回大厅、另一端还在局里的分叉。
   */
  giveUp: boolean;
  /**
   * 这个玩家已经**从传送门撤离成功**（联机 PVP 的按玩家出口）。
   *
   * 属于 `S`、进 `PLAYER_KEYS`：撤离由服务器贴定的 `extractChannel` 帧两端同帧
   * 推演，只有当前迭代的那个玩家实体被置位，不是 `s.extracted` 那种全局结局。
   * 置位后该实体停止行动、不再被索敌 / 选中 / 绘制（世界里消失，`hp` 同时归零
   * 复用既有阵亡过滤），但**实体本身保留在 `s.players`**：平台删名单时不能凭空
   * 摘掉一个还在 hash 里的人物，见 AGENTS.md「联机房间内玩家存在性铁律」。
   * 只有本人那一端据此发 `result` 走 `settle() → leaveBattle() → finishSettle()`，
   * 其余玩家继续跑同一份帧，直到最后一个人被击败或撤离。
   * 单机 / PVE 恒为 false，那条链路仍由 `s.extracted` 收口，逐位不变。
   */
  extracted: boolean;
  /**
   * 局内维修引导（S 层，进 PLAYER_KEYS / hash）：把维修道具拖到装备槽后起手，
   * 5 秒内移速 -70%、可自由移动，受击不打断，主动攻击 / 技能 / 闪避打断；
   * 时间到才按 `toolUid` 取走一件并补 `amount` 点耐久，打断不扣道具。
   * `seconds` 按 `dt` 逐帧衰减，与 `hpSurge` 同一口径；两端同一份 F ⇒ 逐位一致。
   */
  repair: RepairState | null;
}

/** 一次局内维修引导的持久状态（挂在玩家实体上，进 hash）。 */
export interface RepairState {
  /** 起手时锁定的那一叠维修道具 uid；完成时按 uid 取走一件。 */
  readonly toolUid: string;
  /** 目标装备槽下标（`runInventory.equipped` 的 10 个槽）。 */
  readonly slot: number;
  /** 起手时从 `consumable.xlsx` 读到的档位点数，存进 S 免得完成时再读一次表。 */
  readonly amount: number;
  /** 起手时从 `item.xlsx` 读到的工具品质；只允许修品质 ≤ 它的装备。 */
  readonly toolQuality: string;
  /** 剩余引导秒数。 */
  readonly seconds: number;
}

/**
 * 弹道统计（只做观测）。验收脚本靠它区分「打空了」「撞墙了」「飞满射程消散了」——
 * 这三件事在画面上都表现为「伤害没跳」，没有计数器就分不清是设计还是 bug。
 */
export interface ProjectileStats {
  /** 出手次数（玩家 + 怪物）。 */
  fired: number;
  /**
   * 其中**玩家**出手的次数。
   *
   * `fired` 是两边混着数的：地图上 20 只弓手/法师一刻不停地在射，验收脚本要
   * 断言「这一下没打出飞行体」时会被它们的箭粒掉。分成两个计数器，而不是让
   * 脚本去猜（2026-11-18 怪物技能批次踩到）。
   */
  playerFired: number;
  /** 命中身体的次数（含穿透的第二、三个目标）。 */
  hits: number;
  /** 打中玩家的次数。 */
  playerHits: number;
  /** 撞墙销毁。 */
  blocked: number;
  /** 出界销毁。 */
  outOfBounds: number;
  /** 飞满射程消散（没打中任何东西）。 */
  fizzled: number;
  /** 触发过多少次溅射（火球）。 */
  splashes: number;
}

export function zeroProjectileStats(): ProjectileStats {
  return {
    fired: 0, playerFired: 0, hits: 0, playerHits: 0,
    blocked: 0, outOfBounds: 0, fizzled: 0, splashes: 0,
  };
}

export interface GameState {
  t: number;
  attacks: number;
  hp: number;
  maxHp: number;
  kills: number;
  /**
   * 本局累计经验（设计 6.1：等级只来自击杀经验）。它是**本局**的事实，
   * 结算时随 `RunResult.xp` 交给主窗口，由 `talent/` 结算升级并写存档；
   * Worker 不认识「等级」，也不持有跨局进度。
   */
  xp: number;
  /**
   * 「我」这个玩家的快捷引用（= `players.find(p => p.id === me)`）。
   *
   * 渲染、HUD、相机、输入分类全部读它 —— 那些是**第一人称视角**的东西，
   * 只关心自己。世界规则（怪物索敌、物品拾取、伤害结算）必须读 `players`，
   * 否则就是「怪物只追本机」那个 bug 的根源（见 docs/net-sync-design.md §1）。
   */
  player: Player;
  /**
   * 所有在场玩家（实体化的容器）。单机时只有一个，就是上面那个对象本身。
   *
   * 任何「对某个玩家」的判定都要遍历它：索敌取最近、拾取看谁先到、
   * 伤害记 `fromPlayerId`。遍历顺序必须按 `id` 排序或用距离+id 破平，
   * 不许依赖数组下标（远端插入顺序 = 网络到达顺序）。
   */
  players: Player[];
  /** 我在 `players` 里的 `id`。单机恒为 `'p0'`。 */
  me: string;
  /**
   * 是否联机对局。`false` = 纯本地（含 PVE 副本），死亡掉落走局末结算写存档；
   * `true` 且 `runKind === 'pvpve'` 时阵亡当场爆装。由 `applySeat` 设置。
   */
  online: boolean;
  /**
   * 局内 GM「一击必杀」（**仅单机副本的本机调试态**）。
   *
   * 开着时 `damageSkeleton()` 把这一下的结算量抬到目标当前血量，击退 / 撞墙 /
   * 击杀计数 / 经验 / 掉落仍走原来的唯一出口；只有手动关掉才恢复正常伤害。
   *
   * 它挂在 `S` 上而不是 `game.pack.ts` 的闭包里，纯粹因为伤害出口在 combat 层；
   * **故意不进 `state-hash.ts::SHARED_KEYS`**：联机局一律拒绝开启，且
   * `damageSkeleton()` 额外以 `!s.online` 兜底，两端读到的恒为 false，
   * 不会产生第二份判定口径。与 `camera` / `toast` 同属本机视角状态。
   *
   * `createState()` 只在 Worker 启动时跑一次，`reset()` / `deployRun()` /
   * `setArena()` 都不写这个字段 —— 所以开关**跨局保留**，符合「开启后一直生效、
   * 手动关掉才恢复」。唯一的自动复位是进联机局（GM 在联机禁用）。
   */
  gmOneHitKill: boolean;
  target: { x: number; y: number };
  moveMode: MoveMode;
  targetEnemy: number | null;
  /** 点中的另一个玩家 id；与 `targetEnemy` 互斥，见 `PlayerIntent`。 */
  targetPlayerId: string | null;
  /**
   * Enemy index under the free cursor this frame, using the SAME hit test as a
   * click. Pure feedback: the painter rings it and the page turns the pointer
   * into a sword. It never orders anything and is never part of the input
   * classification.
   */
  hoverEnemy: number | null;
  /**
   * Drop uid whose NAME PLATE is under the free cursor. When
   * set, `hoverEnemy` is NULL: the plate wins the pointer so the page shows the
   * move cursor, not the sword, even though a monster stands on the same spot.
   */
  hoverDrop: string | null;
  /**
   * 指针下的可破坏物 uid（设计 10.5）。和 `hoverDrop` 一样只是反馈：
   * 它让箱子亮一圈、并告诉玩家「这一下会砸而不是走」。
   */
  hoverDestructible: string | null;
  /**
   * 指针下的**对方玩家** id（V 层，只给指向性技能编码目标用）。
   *
   * 玩家不是 `skeletons`，所以 `hoverEnemy` 永远报不出一个「人」；以前
   * `targetCode` 只能退到 `targetPlayerId`（必须先点一下锁定），于是鼠标
   * 悬停在人身上按引雷得到 code=0，既不起手也不追击。这里与 `hoverEnemy`
   * 互斥，按点击判定同一份优先级产出，不进帧、不进 hash。
   */
  hoverFoeId: string | null;
  attackOrder: boolean;
  /**
   * The button currently down. `vx/vy` are the press point in VIEW space (used
   * to tell a click from a drag, camera-independent); `wx/wy` are the same
   * point in world space, kept only as a fallback when a release arrives
   * without a pointer position. `hold` flips only when the pointer has
   * actually travelled past `CLICK_DRAG_PIXELS` on screen.
   */
  press: {
    vx: number;
    vy: number;
    wx: number;
    wy: number;
    hold: boolean;
  } | null;
  skeletons: Skeleton[];
  drops: Drop[];
  /**
   * 「别人」的视图（只读派生）：`players` 里除我之外的人。
   *
   * 以前这是一份独立的 `RemoteActor[]` 影子数组 —— 位置由手写的镜像规则算，
   * 血量/状态/攻击一概没有，于是「同一个怪追两个人」「A 捡了 B 还看得见」。
   * 现在远端就是 `players` 里的真玩家，这里只是给绘制和投影用的筛选视图。
   */
  readonly remotes: Player[];
  /**
   * The COMPLETE in-run inventory lives in this Worker's heap: bag + all ten
   * equipment slots, `stash` always empty. The main window holds a separate
   * lobby InventoryState; neither heap can read the other's object.
   */
  runInventory: InventoryState;
  /** Derived from `runInventory.equipped[0/1]`; only the active one hits. */
  weaponSlots: [WeaponId | null, WeaponId | null];
  activeWeaponSlot: 0 | 1;
  gameOver: boolean;
  cleared: boolean;
  particles: Particle[];
  /** 伤害跳字：纯表现事件队列，不进帧同步 hash（见 `DamagePop`）。 */
  damagePops: DamagePop[];
  toast: { text: string; life: number } | null;
  /**
   * 当前 `withPlayer()` 迭代的玩家 id —— **纯 V 层**，只给 `say()` 判断这条
   * 横幅该不该在本机显示，不进 `S` / `SHARED_KEYS` / hash、不参与任何判定。
   *
   * 联机 `step()` 对全体玩家跑同一份逻辑，别人切武器槽 / 喝药 / 放技能时
   * 本机也会执行到对应的 `say()`。两端按 id 排序绑定、绑定与恢复对称，
   * 所以这个字段两端的内容一致，只有 `me` 各随本机 —— 过滤只改「看不看得见」，
   * 不会产生两份 `F`。循环外的共享系统（传送门开启 / 时间耗尽）恒为 null，
   * 这类对全体同时发生的公共事件照常播报。
   */
  toastActorId: string | null;
  /** Active map. The acceptance fixture by default, arena.ldtk after deploy. */
  map: ArenaMap;
  /** Precomputed tile grid / collision queries for `map`. */
  world: World;
  /** Camera top-left in WORLD pixels; the single authority for input + paint. */
  camera: { x: number; y: number };
  /** A* waypoints in world pixels for the current move order. */
  path: Vec[];
  /** Deterministic seed: identical seed + identical kills = identical loot. */
  runSeed: number;
  /**
   * 本局掉落 uid 的 key（2026-12-26）：PVP 由 relay 随开局下发，PVE 由壳层在
   * 出征时生成。写进 `state-hash.ts::SHARED_KEYS` 进 hash，两端必须是同一个值。
   *
   * uid 格式 `drop-${runKey}-${dropSeq}` 让不同局的掉落不再同名：局内掉落的
   * uid 会随物品带回大厅并长期留在仓库 / 装备栏，若每局都从 `drop-1` 数起，
   * 两局各留一件的第 K 件掉落会同 uid，`findItem()` 会命中错误的那一件。
   */
  runKey: string;
  /** Seeded PRNG, rebuilt on reset. Not projected (functions are not JSON). */
  rng: () => number;
  /** Every weighted roll this run, in order. Drives the loot report. */
  lootLog: LootRecord[];
  /** Authored item ids explicitly picked up this run (run report). */
  carriedItems: string[];
  /** Drop uid the player clicked; null = no pickup order. */
  pickupTarget: string | null;
  /** 送达 / 结算用不到，但绘制层与投影都要读：法力、技能栏与读条状态。 */
  mana: number;
  maxMana: number;
  /** 7 格技能栏；`cooldown > 0` 时按不动。 */
  skillBar: SkillSlot[];
  /**
   * 本局带进来的主动技能（星图点亮顺序）。`reset()` 重建技能栏时用它，
   * 所以「重开一局」不会把玩家的星图配置换回夹具兜底表。
   */
  starSkills: readonly string[];
  /**
   * 本局带进来的星图节点（代理到当前玩家实体）。`deployRun()` 用它写本机，
   * 联机每帧演算再按各自实体的 `starNodes` 现算乘区。
   */
  starNodes: readonly string[];
  /** 正在读条的技能；null = 没在读条。 */
  cast: CastState | null;
  /** 蓝药剩余生效秒数：> 0 时按每秒速率缓慢回蓝。 */
  manaSurge: number;
  /** 红药剩余生效秒数：> 0 时按每秒速率缓慢回血。 */
  hpSurge: number;
  /** 技能视觉事件队列（只写不读，见 `SkillFx`）。 */
  skillFx: SkillFx[];
  waves: Wave[];
  /* ---------------------------------------------------- 状态与反应链 */
  /** 地面区域（火墙 / 毒池 / 冰面 / 水洼），每帧结算见 `reactions.ts::updateZones`。 */
  zones: Zone[];
  /** 海沫囚笼的边界钳制（设计 §3.4），每帧结算见 `reactions.ts::updateBarriers()`。 */
  barriers: Barrier[];
  /** 霜封大地的霜墙（2026-12-05）：不可打碎的线段障碍，见 `skills.ts::updateDemeter()`。 */
  walls: FrostWall[];
  apolloMarks: ApolloMark[];
  apolloRevealed: ApolloReveal[];
  /** 天威印记（v2.4 §2）：雷印 / 敕令印。每帧结算见 `zeus.ts::updateZeus()`。 */
  seals: ZeusSeal[];
  /** 天威雷场：不带元素的规则区域，每 0.5s 直接扣血并续感电。 */
  ruleZones: RuleZone[];
  /** 最近发生的反应（只留最后 8 条，供投影与验收取证）。 */
  reactions: ReactionRecord[];
  /* ------------------------------------------------ 弹道（2026-11-16） */
  /**
   * 在飞的弹道。**箭矢与法术弹共用同一条管道**：形态（指向性 / 非指向性）与
   * 数值（速度 / 射程 / 溅射 / 追踪）都来自 `projectile.xlsx`，见
   * `projectile-runtime.ts`。绘制层只读它画方块箭 / 光球。
   */
  projectiles: Projectile[];
  /** 弹道自增序号：id 稳定且不跨局重复（投影与单测据此定位一支箭）。 */
  projectileSeq: number;
  /** 掉落 uid 序号：和 projectileSeq 一样属于 S，每局归零（见 `nextDropUid`）。 */
  dropSeq: number;
  /** 地面区域 uid 序号（属于 S，每局归零）。 */
  zoneSeq: number;
  /** 弹道统计：**只做观测**，不参与任何规则（验收脚本靠它断言「撞墙了 / 打空了」）。 */
  projectileStats: ProjectileStats;
  /* ---------------------------------------------------- 单局骨架（搜打撤） */
  /** 关卡类型；只影响「什么算结束 / 死了掉什么」，不改变战斗。 */
  runKind: RunKind;
  /** 本局剩余秒数，900 → 0。归零 = 超时未撤离，全部丢失。 */
  runSeconds: number;
  /**
   * 本局出生基点：`deployRun()` 按 `runSeed` 从地图候选点里选一次，之后整局不变
   * （R 重开也沿用）。全体玩家共用它再按 id 微偏移，坐标进 hash。
   */
  spawnBase: { x: number; y: number };
  /** 本图的全部传送门（固定几何，`reset()` 重建）。 */
  portals: Portal[];
  /** 正在引导的传送门 id；null = 没在引导。 */
  channel: number | null;
  /**
   * 视野**全局基础**半径（世界像素）：天赋 / buff / debuff 直接改它，进 SHARED_KEYS/hash。
   * 每个玩家的实际半径在 `passives.ts::playerVisionRadius(p, base)` 里按自己的星图派生
   * （判定层按玩家各算一份，V 层只画本机那份），派生量不写回这里。
   * 默认 14 格 = 448px，见 `combat_rule.xlsx::vision_base_cells`
   * （经 `sight.ts::VISION_BASE_CELLS` 转出）。
   */
  visionRadius: number;
  /** 已从传送门撤离：本局成功，整份带回。 */
  extracted: boolean;
  /** 时间耗尽没撤离：本局失败，整份丢失。 */
  timedOut: boolean;
  /* --------------------------------------------------- 可破坏物（10.5） */
  /** 本图的可破坏物（`reset()` 按地图重建）。 */
  destructibles: DestructibleObj[];
  /** 正在砸的那一个；null = 没在砸。 */
  smash: SmashState | null;
  /** 玩家点击锁定、正在走过去的可破坏物 uid；null = 没有。 */
  smashTarget: string | null;
}

export interface RunConfig {
  readonly seed?: number;
  readonly map?: ArenaMap;
}

export function createState(config: RunConfig = {}): GameState {
  const map: ArenaMap = config.map ?? testArena;
  const world = makeWorld(map);
  const { x, y } = map.spawn;
  const state: GameState = {
    t: 0,
    attacks: 0,
    get hp() { return this.player.hp; },
    set hp(v) { this.player.hp = v; },
    get maxHp() { return this.player.maxHp; },
    set maxHp(v) { this.player.maxHp = v; },
    kills: 0,
    xp: 0,
    player: {
      id: 'p0',
      x, y, vx: 0, vy: 0, face: 0, stride: 0,
      hp: PLAYER_HP_MAX, maxHp: PLAYER_HP_MAX,
      invuln: 0, dodge: 0, dodgeCd: 0, attackCd: 0,
      attackFx: 0, hurt: 0, castBreak: false, castTarget: null, trail: [], dash: null, castPose: 0, statuses: [],
      runInventory: seedFixturePotions(createInventoryState(0), POTION_COUNT, FIXTURE_HP_POTIONS),
      weaponSlots: [null, null],
      activeWeaponSlot: 0,
      carriedItems: [],
      mana: PLAYER_MANA_MAX,
      maxMana: PLAYER_MANA_MAX,
      skillBar: createSkillBar(),
      starSkills: PRE_EQUIPPED_SKILLS,
      starNodes: [],
      cast: null,
      spin: null,
      verdictLeap: null,
      athena: emptyAthena(),
      passiveState: emptyPassiveState(),
      staffEnergy: {},
      manaSurge: 0,
      hpSurge: 0,
      channel: null,
      deathTimer: -1,
      giveUp: false,
      extracted: false,
      repair: null,
      intent: {
        target: { x, y },
        moveMode: 'idle',
        targetEnemy: null,
        targetPlayerId: null,
        attackOrder: false,
        press: null,
        path: [],
        pickupTarget: null,
        smash: null,
        smashTarget: null,
      },
    },
    players: [],
    me: 'p0',
    online: false,
    /* ---------------------------------------------------------------
     * 「我」的意图：全部代理到 `players[me].intent`。
     *
     * 保留这层代理是为了让 455 处 `s.player.xxx` / `s.target` 不必改一次——
     * 视角、HUD、相机本来就只关心「我」。**规则函数不许读这些代理**，必须读
     * 传进来的那个玩家的 `p.intent`，否则远端玩家会用我的意图行动。
     * --------------------------------------------------------------- */
    get target() { return this.player.intent.target; },
    set target(v) { this.player.intent.target = v; },
    get moveMode() { return this.player.intent.moveMode; },
    set moveMode(v) { this.player.intent.moveMode = v; },
    get targetEnemy() { return this.player.intent.targetEnemy; },
    set targetEnemy(v) { this.player.intent.targetEnemy = v; },
    get targetPlayerId() { return this.player.intent.targetPlayerId; },
    set targetPlayerId(v) { this.player.intent.targetPlayerId = v; },
    get attackOrder() { return this.player.intent.attackOrder; },
    set attackOrder(v) { this.player.intent.attackOrder = v; },
    get press() { return this.player.intent.press; },
    set press(v) { this.player.intent.press = v; },
    get path() { return this.player.intent.path; },
    set path(v) { this.player.intent.path = v; },
    get pickupTarget() { return this.player.intent.pickupTarget; },
    set pickupTarget(v) { this.player.intent.pickupTarget = v; },
    get smash() { return this.player.intent.smash; },
    set smash(v) { this.player.intent.smash = v; },
    get smashTarget() { return this.player.intent.smashTarget; },
    set smashTarget(v) { this.player.intent.smashTarget = v; },
    hoverEnemy: null,
    hoverDrop: null,
    hoverDestructible: null,
    hoverFoeId: null,
    skeletons: [],
    drops: [],
    get remotes() {
      // 已撤离的人从世界里消失：只做绘制 / 只读投影用，实体仍留在 players 进 hash。
      return this.players.filter((p) => p.id !== this.me && !p.extracted);
    },
    // 下面这批「资源」全部代理到 `this.player`：帧同步里每台机器都持有
    // 全体玩家的背包 / 法力 / 技能栏 / 读条（见 Player 接口注释）。
    get runInventory() { return this.player.runInventory; },
    set runInventory(v: InventoryState) { this.player.runInventory = v; },
    get weaponSlots() { return this.player.weaponSlots; },
    set weaponSlots(v: [WeaponId | null, WeaponId | null]) { this.player.weaponSlots = v; },
    get activeWeaponSlot() { return this.player.activeWeaponSlot; },
    set activeWeaponSlot(v: 0 | 1) { this.player.activeWeaponSlot = v; },
    gmOneHitKill: false,
    gameOver: false,
    cleared: false,
    particles: [],
    damagePops: [],
    toast: null,
    toastActorId: null,
    map,
    world,
    camera: cameraFor(world, x, y),
    runSeed: config.seed ?? DEFAULT_RUN_SEED,
    runKey: fallbackRunKey(config.seed ?? DEFAULT_RUN_SEED),
    rng: makeRng(config.seed ?? DEFAULT_RUN_SEED),
    lootLog: [],
    get carriedItems() { return this.player.carriedItems; },
    set carriedItems(v: string[]) { this.player.carriedItems = v; },
    get mana() { return this.player.mana; },
    set mana(v: number) { this.player.mana = v; },
    get maxMana() { return this.player.maxMana; },
    set maxMana(v: number) { this.player.maxMana = v; },
    get skillBar() { return this.player.skillBar; },
    set skillBar(v: SkillSlot[]) { this.player.skillBar = v; },
    get starSkills() { return this.player.starSkills; },
    set starSkills(v: readonly string[]) { this.player.starSkills = v; },
    get starNodes() { return this.player.starNodes; },
    set starNodes(v: readonly string[]) { this.player.starNodes = v; },
    get cast() { return this.player.cast; },
    set cast(v: CastState | null) { this.player.cast = v; },
    get manaSurge() { return this.player.manaSurge; },
    set manaSurge(v: number) { this.player.manaSurge = v; },
    get hpSurge() { return this.player.hpSurge; },
    set hpSurge(v: number) { this.player.hpSurge = v; },
    skillFx: [],
    waves: [],
    zones: [],
    barriers: [],
    walls: [],
    apolloMarks: [],
    apolloRevealed: [],
    seals: [],
    ruleZones: [],
    reactions: [],
    projectiles: [],
    projectileSeq: 0,
    dropSeq: 0,
    zoneSeq: 0,
    projectileStats: zeroProjectileStats(),
    runKind: 'story',
    runSeconds: RUN_SECONDS,
    spawnBase: { x, y },
    portals: [],
    get channel() { return this.player.channel; },
    set channel(v: number | null) { this.player.channel = v; },
    visionRadius: VISION_BASE_CELLS * 32,
    extracted: false,
    timedOut: false,
    destructibles: [],
  };
  // 单机 = 一个玩家。`player` 与 `players[0]` 是**同一个对象**，
  // 所以现有的 `s.player.xxx` 写法全部继续有效，行为逐位不变。
  state.players = [state.player];
  reset(state);
  return state;
}

/**
 * Every skeleton comes from the LDtk entity layer. There is NO default spawn
 * count and NO hard-coded coordinate: `map.monsters` is the only authority.
 */
export function spawnFromMap(map: ArenaMap): Skeleton[] {
  return map.monsters.map((m, i) => makeSkeleton(m.monsterId, m.x, m.y, i));
}

/**
 * 单只怪的实体构造：`spawnFromMap()` 与局内 GM 召唤共用这一份，
 * 避免地图布点与召唤出来的怪字段不一致（属性一律由 `monster.xlsx` 驱动）。
 * `index` 只影响攻击冷却 / 步态错开的初值，不参与判定。
 */
export function makeSkeleton(monsterId: string, x: number, y: number, index = 0): Skeleton {
  // 血量与普攻 / 技能伤害一样由表驱动：`monster.xlsx::hp` 是定值，不按本机装备
  // 或 loadout 缩放（S / hash 两端必须同源）。表缺行才回落旧夹具值 66。
  const hp = monsterRow(monsterId)?.hp ?? 66;
  return {
    x,
    y,
    homeX: x,
    homeY: y,
    hp,
    maxHp: hp,
    alive: true,
    attackCd: 0.8 + (index % 4) * 0.25,
    hit: 0,
    bob: (index % 3) * 1.4,
    face: Math.PI / 2,
    swing: 0,
    stride: index % 4,
    moving: false,
    monsterId,
    path: [],
    repath: 0,
    statuses: [],
    awake: false,
    goal: 'none',
    skillCd: [],
  };
}

/** Switch the active arena (called on `deploy`) and rebuild the run. */
export function setArena(s: GameState, map: ArenaMap): void {
  s.map = map;
  s.world = makeWorld(map);
  s.spawnBase = { x: map.spawn.x, y: map.spawn.y };
  reset(s);
}

export function reset(s: GameState): void {
  s.t = 0;
  s.attacks = 0;
  s.hp = s.maxHp;
  s.kills = 0;
  s.xp = 0;
  // A restart replays THIS run: the brought-in equipment and everything picked
  // up so far stay in `runInventory`. Nothing is silently borrowed or returned.
  syncWeaponSlots(s);
  s.gameOver = false;
  s.cleared = false;
  // 尸体遗物（`fromDeathDrop`）是**这张图上本来就有的东西**，重开一局（R）不能把它
  // 一起扫掉 —— 否则玩家一按 R 就把自己的遗物「扫」没了，而存档里还记着它们。
  // 已经捡走的不在 `drops` 里，所以这里也不会造出复制品。`deployRun()` 才清空全部。
  s.drops = s.drops.filter((d) => d.fromDeathDrop === true);
  s.particles.length = 0;
  s.damagePops.length = 0;
  // A run restart must reproduce the same loot sequence for the same seed.
  s.rng = makeRng(s.runSeed);
  s.lootLog.length = 0;
  s.carriedItems.length = 0;
  s.pickupTarget = null;
  s.toast = {
    text: '单击移动 / 攻击 · 长按跟随 · 空格闪避 · Q W T 技能 · X 蓝药',
    life: 4.2,
  };
  s.toastActorId = null;
  // 技能与法力是「本局」资源：重开一局 = 满蓝、满药、冷却清零。
  s.mana = s.maxMana;
  s.manaSurge = 0;
  s.hpSurge = 0;
  s.cast = null;
  for (const p of s.players) {
    p.spin = null; p.verdictLeap = null; p.athena = emptyAthena();
    p.passiveState = emptyPassiveState();
    // 维修引导是本局资源：重开一局不带上一局没走完的 5 秒（也没扣过道具）。
    p.repair = null;
    // 法杖能量同样是「本局」资源：重开一局每把杖满值，不带上一局的欠账。
    p.staffEnergy = {};
  }
  s.walls.length = 0;
  s.apolloMarks.length = 0;
  s.apolloRevealed.length = 0;
  s.skillFx.length = 0;
  s.waves.length = 0;
  // 技能栏按「本局带进来的星图技能」重建：重开一局不能把玩家的配置换回兜底表。
  s.skillBar = createSkillBar(s.starSkills);
  // 状态与区域是「本局」资源：重开一局 = 身上干净、地上干净。
  s.zones.length = 0;
  s.reactions.length = 0;
  // 在飞的弹道也是「本局」资源：重开一局不该有上一局的箭还在天上飞。
  s.projectiles.length = 0;
  s.projectileSeq = 0;
  // 掉落 uid 每局重新数：uid = `drop-${runKey}-${dropSeq}`，runKey 跨局唯一，
  // 序号只在同一局内单调递增，两端从同一份开局状态出发，第一件掉落必然同名。
  // `reset()` 只保留上一局遗留的尸体遗物，它们 uid 带的是同一个 runKey，
  // 序号要接着现有最大值数，不能和新掉落撞号。`deployRun()` 清空全部掉落后才归零。
  s.dropSeq = 0;
  const prefix = `drop-${s.runKey}-`;
  for (const drop of s.drops) {
    if (!drop.uid.startsWith(prefix)) continue;
    const n = Number(drop.uid.slice(prefix.length));
    if (Number.isFinite(n) && n > s.dropSeq) s.dropSeq = n;
  }
  // 区域序号同样是 S：一局一清，两端不靠「之前玩过几局」对齐。
  s.zoneSeq = 0;
  s.projectileStats = zeroProjectileStats();
  // 单局骨架：计时归零、门重建（次数是「本局」资源，重开一局就恢复）。
  s.runSeconds = RUN_SECONDS;
  s.portals = portalScheduleOn(s.map, s.runSeed) ? [] : createPortals(s.world);
  s.channel = null;
  s.extracted = false;
  s.timedOut = false;
  // 可破坏物是「这张图上的东西」：重开一局全部放回去（砸掉的那一局不算数）。
  s.destructibles = spawnDestructibles(s.map);
  s.smash = null;
  s.smashTarget = null;
  s.moveMode = 'idle';
  s.targetEnemy = null;
  s.targetPlayerId = null;
  s.hoverEnemy = null;
  s.hoverDrop = null;
  s.hoverDestructible = null;
  s.hoverFoeId = null;
  s.attackOrder = false;
  s.press = null;
  const p = s.player;
  p.x = s.spawnBase.x;
  p.y = s.spawnBase.y;
  p.vx = 0;
  p.vy = 0;
  p.face = SPAWN_FACE;
  p.stride = 0;
  p.invuln = 0;
  p.dodge = 0;
  p.dodgeCd = 0;
  p.attackCd = 0;
  p.attackFx = 0;
  p.hurt = 0;
  p.castBreak = false;
  p.trail.length = 0;
  p.dash = null;
  p.castPose = 0;
  p.statuses.length = 0;
  // 一局重置回「未阵亡」：联机 PVP 的独立结算时钟也是本局资源。
  p.deathTimer = -1;
  p.giveUp = false;
  p.extracted = false;
  s.target = { x: p.x, y: p.y };
  s.path = [];
  // view-only: 复位本机座位的 V 层视角；不进帧、不进 S 对账。
  s.camera = cameraFor(s.world, p.x, p.y);
  s.skeletons = spawnFromMap(s.map);
}

// Re-exported so combat render/engine code keeps a single source for the view box.
export { VIEW_H, VIEW_W };
