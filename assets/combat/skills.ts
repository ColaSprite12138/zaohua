/**
 * 主动技能栏 + 法力（设计文档 8.2 / 8.3 / 9.3）。
 *
 * 三条规则写死在这里，别的模块只读结果：
 *
 * 1. **法力不自动恢复**。技能起手就扣蓝，扣不回来；续航只靠蓝药（`drinkPotion`）
 *    与「撤离 / 重开一局」。这就是 9.2 里法术「躲着回蓝」的那段空窗期。
 * 2. **一次按键 = 一次起手**。冷却中、蓝不够、空格子、读条中、正在引导传送门、
 *    本局已结束 —— 六种情况全部拒绝起手，且**不扣蓝、不进冷却**（拒绝必须是免费的，
 *    否则玩家连按会自己把自己罚死）。
 * 3. **读条技能只能被特定技能打断**（`skill.xlsx::interrupt`）。普攻、弹道、DOT /
 *    地面区域、怪物出刀都**不**打断：只有表里标 1 的技能（会击退 / 推开目标或
 *    施加硬控）命中时，才在 `Player.castBreak` 上留一个本帧标记，`advanceCast()`
 *    只认这个标记。闪避仍主动打断。打断后**蓝不退还、冷却照常走**：站桩读条
 *    要有代价，否则「打断」在 PVP 里不成立。
 *
 * 伤害只走 `attack.ts::damageSkeleton()` —— 技能击杀和普攻击杀必须掉落同一份战利品。
 * 本模块不 import 引擎 / DOM，也不持有第二份状态。
 */

import { resolveZeusSkill, onZeusHit } from './zeus.ts';
import { atan2, cos, sin } from '../net/trig.ts';
import { damagePlayer, damageSkeleton, type SkeletonDamageOptions } from './attack.ts';
import { activeWeaponBroken, activeWeaponClass, weaponUsable, wearWeapon } from './durability.ts';
import { WEAPON_LABEL, type WeaponClass } from './attack-spec.ts';
import { deriveFrom } from './attributes.ts';
import { noteCombat, skillCdMul, stackPower } from './passives.ts';
import { weaponDamage } from './run-inventory.ts';
import { burst, say, stopChase } from './effects.ts';
import { canStand } from './movement.ts';
import { walkable } from './world.ts';
import type { CombatModifiers } from './modifiers.ts';
import { playerById, sortedPlayers } from './players.ts';
import { playerSource } from './source.ts';
import { combat_rule } from '../resource/generated/combat_rule.ts';
import { POTION_HP_HEAL, POTION_HP_SECONDS, POTION_MANA, POTION_SECONDS } from './consumables.ts';
// 蓝药已经是背包物品（`consumables.ts`），这里只做转出，历史 import 路径不变。
export { drinkPotion } from './consumables.ts';
export { POTION_HP_HEAL, POTION_HP_SECONDS, POTION_MANA, POTION_SECONDS, healPotion, countConsumable } from './consumables.ts';
import { skill as skillTable } from '../resource/generated/skill.ts';
import { passive as passiveTable, type PassiveRow } from '../resource/generated/passive.ts';
import { fireProjectile } from './projectile-runtime.ts';
import { applyElement, applyElementToPlayer, renewZone, spawnBarrier, spawnZone } from './reactions.ts';
import { surgeFront } from './surge-math.ts';
import { applyStatus, clearStatus, lockedFlags, statusOf } from './status.ts';
import {
  activeWeapon, DASH_SPEED, SKILL_SLOTS, STRIDE_PIXELS,
  type CastState, type ElementId, type GameState, type Player, type SkillFx, type SkillFxKind,
  type SkillSlot, type StatusId, type Wave,
} from './state.ts';

/**
 * 技能的作用形态。加一个「新技能」= 复用这七种之一，或在这里加一种 + 一个 resolver。
 *
 * - `sweep` 以自身为圆心的范围
 * - `dash`  分帧位移，沿途命中
 * - `bolt`  直线走廊（瞬发判定，没有飞行时间）
 * - `cone`  朝光标方向的一扇形（水浪）
 * - `zone`  在光标处放一片地面区域（火墙 / 毒池）
 * - `strike` 在光标处砸一片圆形（落雷）
 * - `missile` **弹道法术**（火球）：真的飞出去，能被打断视线 / 被走位躲开，
 *   落点才结算。和 `bolt` 的区别是「有飞行时间」，这是非指向性的核心
 */
export type SkillKind =
  | 'sweep' | 'dash' | 'bolt' | 'cone' | 'zone' | 'strike' | 'missile'
  /** 沧溟终极：朝光标方向推出一条**长方形**大浪（不是扇形）；方形落点囚笼。 */
  | 'surge' | 'cage';

/** 地面区域规格：`zone` 类技能用。 */
export interface SkillZone {
  readonly element: ElementId;
  readonly radius: number;
  readonly life: number;
}

export interface SkillDef {
  readonly id: string;
  readonly name: string;
  readonly kind: SkillKind;
  /** 起手扣的法力。 */
  readonly cost: number;
  /** 冷却秒数（起手即开始走，读条被打断也不退）。 */
  readonly cooldown: number;
  /** 读条秒数；0 = 瞬发。 */
  readonly castTime: number;
  readonly damage: number;
  /** 技能三系数（口径 B）：效果 = 原数值 + 普攻伤害×atkScale + 法术强度×spellScale + 治疗强度×healScale。 */
  readonly atkScale: number;
  readonly spellScale: number;
  readonly healScale: number;
  /** sweep: 半径 / dash: 冲刺距离 / bolt: 走廊长度 / cone+strike: 作用距离（世界像素）。 */
  readonly reach: number;
  /** dash: 撞到目标的判定半宽 / bolt: 走廊半宽 / cone: 半角×reach / strike+zone: 半径。 */
  readonly width: number;
  /** HUD 上的一句话说明。 */
  readonly hint: string;
  /** 体素图标键（`voxel.ts::skillModel()`）。 */
  readonly icon: string;
  /** 命中后挂的元素附着（反应链的输入）；没有 = 纯物理技能。 */
  readonly element?: ElementId;
  /** 命中后额外上的状态（流血 / 减速…），与元素附着互不影响。 */
  readonly status?: StatusId;
  /** 留一片地面区域（火墙 / 毒池）。 */
  readonly zone?: SkillZone;
  /** `missile` 形态用的弹道原型（`projectile.xlsx` 的一行）。 */
  readonly projectile?: string;
  /** physical 受力量加成 / spell 受智慧加成（星图属性节点的产出）。 */
  readonly school: 'physical' | 'spell';
  /** 落点型技能：超距时先走过去再放（skill.xlsx::approach，数据驱动，不靠 kind 猜）。 */
  readonly approach: boolean;
  /** 指向性技能（skill.xlsx::targeted）：1 = 必须锁定目标，超距由 S 层每帧追击到射程再放。 */
  readonly targeted: boolean;
  /** 命中能否打断对方的引导类技能（skill.xlsx::interrupt）：1 = 带击退 / 位移或硬控的技能。 */
  readonly interrupt: boolean;
}

/**
 * 技能的**机制**（这部分是代码，不是数值）：作用形态、元素归属、挂什么状态、用哪个图标。
 *
 * 数值（蓝耗 / CD / 读条 / 伤害 / 射程 / 区域半径与时长）与文案在
 * `assets/resource/tables/skill.xlsx` —— 改数值改表 + `python scripts/export_tables.py`，
 * 不需要碰代码。两边按 `id` join，缺一边会在加载时直接抛错（宁可白屏也别线上少一个技能）。
 */
interface SkillMechanics {
  readonly kind: SkillKind;
  readonly icon: string;
  readonly element?: ElementId;
  readonly status?: StatusId;
  /** 地面区域的元素；半径与时长在表里。 */
  readonly zoneElement?: ElementId;
  /** `missile` 形态的弹道原型 id（数值 / 溅射 / 落地留火都在 `projectile.xlsx`）。 */
  readonly projectile?: string;
}

/**
 * 30 个星图主动技能的机制表（`starmap.xlsx` 的主动节点）。
 *
 * 数值全在 `skill.xlsx`，这里只声明作用形态、元素归属与图标键。
 * **元素归属是设计决定，不是数值**；反应链由 `reactions.ts` 按 element 判定。
 */
const SKILL_MECHANICS: Readonly<Record<string, SkillMechanics>> = Object.freeze({
  ember_bolt: Object.freeze({ kind: 'bolt', icon: 'ember_bolt', element: 'ares' }),
  rend_formation: Object.freeze({ kind: 'sweep', icon: 'rend_formation', element: 'demeter' }),
  forge_burst: Object.freeze({ kind: 'zone', icon: 'forge_burst', element: 'ares', zoneElement: 'ares' }),
  ult_ares: Object.freeze({ kind: 'zone', icon: 'ult_ares', element: 'ares', zoneElement: 'ares' }),
  ult_hephaestus: Object.freeze({ kind: 'strike', icon: 'ult_hephaestus', element: 'ares', status: 'vulnerable' }),
  // 沧溟按 starmap-skills.md §4.2 落形态：潮拍 / 怒海吞天是扇形 cone，
  // 海沫缚是唯一留场区域（5s 泡沫池），囚笼是落点 strike + root。
  tide_splash: Object.freeze({ kind: 'cone', icon: 'tide_splash', element: 'poseidon' }),
  surge_wave: Object.freeze({ kind: 'bolt', icon: 'surge_wave', element: 'poseidon' }),
  foam_bind: Object.freeze({ kind: 'zone', icon: 'foam_bind', element: 'poseidon', zoneElement: 'poseidon' }),
  // 怒海吞天 = 向前翻涌的长方形大浪；海沫囚笼 = 方形判定（与方框预警 / 方框 fx 三者一致）。
  // 命中额外挂 slow 2.5s（设计 §3.3，复用 status.xlsx，零新状态行）。
  // 不能塞进 def.status：hit()/hitPlayer() 是「先挂 status、再挂元素」，
  // slow 是霜序附着，会被随后挂上的 poseidon 湿身触发冻结反应当场消耗。
  // 所以按文档原落点在 updateWaves() 命中出口之后补一次 applyStatus。
  ult_poseidon: Object.freeze({ kind: 'surge', icon: 'ult_poseidon', element: 'poseidon' }),
  // 纯牢笼（设计 §3.4）：去掉 root；命中仍保留落地 84 伤，但不挂附着 / 状态 / 打断。
  ult_aphrodite: Object.freeze({ kind: 'cage', icon: 'ult_aphrodite', element: 'poseidon' }),
  // 天威五技能（2026-12-01）：5 个独立图标。
  // 机制形态仍按现行表（bolt×3 / strike×2）；v2.4 新机制落地时同步改 kind。
  spark_call: Object.freeze({ kind: 'bolt', icon: 'spark_call', element: 'zeus' }),
  sky_bolt: Object.freeze({ kind: 'bolt', icon: 'sky_bolt', element: 'zeus' }),
  divine_edict: Object.freeze({ kind: 'bolt', icon: 'divine_edict', element: 'zeus' }),
  ult_zeus: Object.freeze({ kind: 'strike', icon: 'ult_zeus', element: 'zeus' }),
  ult_hera: Object.freeze({ kind: 'strike', icon: 'ult_hera', element: 'zeus' }),
  // 双曜五技能（2026-12-05）：按重设计稿 §4.1「叠毒兑现」接管。
  sun_arrow: Object.freeze({ kind: 'missile', icon: 'sun_arrow', element: 'apollo', projectile: 'sun_arrow' }),
  plague_arrow: Object.freeze({ kind: 'missile', icon: 'plague_arrow', element: 'apollo', projectile: 'plague_arrow' }),
  moon_piercer: Object.freeze({ kind: 'missile', icon: 'moon_piercer', element: 'apollo', projectile: 'moon_piercer_arrow' }),
  ult_apollo: Object.freeze({ kind: 'zone', icon: 'ult_apollo', element: 'apollo', zoneElement: 'apollo' }),
  ult_artemis: Object.freeze({ kind: 'missile', icon: 'ult_artemis', element: 'apollo', projectile: 'hunt_arrow' }),
  // 霜序五技能（2026-12-05）：按 skills-mechanics-redesign.md §4.2 重设计稿 + 旋转技 v2。
  // 新机制由 demeter.ts::resolveDemeterSkill() 按 id 接管，这里的 kind 只作兜底 / 图标接线。
  frost_dust: Object.freeze({ kind: 'bolt', icon: 'frost_dust', element: 'demeter' }),
  frost_field: Object.freeze({ kind: 'zone', icon: 'frost_field', element: 'demeter', zoneElement: 'demeter' }),
  // 烬火环已换到兵燹线（ares_mid_a）：以自身为圆心的火环，独立图标。
  harvest_gift: Object.freeze({ kind: 'sweep', icon: 'harvest_gift', element: 'ares' }),
  ult_demeter: Object.freeze({ kind: 'surge', icon: 'ult_demeter', element: 'demeter' }),
  ult_dionysus: Object.freeze({ kind: 'strike', icon: 'ult_dionysus', element: 'demeter', status: 'petrify' }),
  quick_step: Object.freeze({ kind: 'dash', icon: 'quick_step', element: 'athena' }),
  tactical_wall: Object.freeze({ kind: 'bolt', icon: 'tactical_wall', element: 'athena' }),
  winged_step: Object.freeze({ kind: 'bolt', icon: 'winged_step', element: 'athena' }),
  ult_athena: Object.freeze({ kind: 'strike', icon: 'ult_athena', element: 'athena' }),
  ult_hermes: Object.freeze({ kind: 'strike', icon: 'ult_hermes', element: 'athena' }),
});

/**
 * 表 → `SkillDef` 的**唯一 join 点**。
 *
 * 表里有 `zone_radius > 0` 而机制里没写 `zoneElement`（或反过来）都是接线错误，
 * 直接抛错：静默丢一片地面区域会让「风 + 火」这类反应永远打不出来。
 */
function buildSkills(): Record<string, SkillDef> {
  const out: Record<string, SkillDef> = {};
  for (const row of skillTable) {
    const mech = SKILL_MECHANICS[row.id];
    if (mech === undefined) {
      throw new Error(`skill.xlsx 有 id=${row.id}，但 skills.ts 没有对应机制（kind/element/icon）`);
    }
    const wantsZone = row.zone_radius > 0;
    if (wantsZone !== (mech.zoneElement !== undefined)) {
      throw new Error(`技能 ${row.id} 的区域配置与机制不符：表 zone_radius=${row.zone_radius}，机制 zoneElement=${mech.zoneElement ?? '无'}`);
    }
    // 弹道形态与「有没有指定弹」必须一致：少了会打出一发没有数值的弹，
    // 多了会让一个瞬发技能偷偷变成飞行体。
    if ((mech.kind === 'missile') !== (mech.projectile !== undefined)) {
      throw new Error(`技能 ${row.id} 的形态与弹道配置不符：kind=${mech.kind}，projectile=${mech.projectile ?? '无'}`);
    }
    out[row.id] = Object.freeze({
      id: row.id,
      name: row.name,
      kind: mech.kind,
      cost: row.cost,
      cooldown: row.cooldown,
      castTime: row.cast_time,
      damage: row.damage,
      atkScale: row.atk_scale,
      spellScale: row.spell_scale,
      healScale: row.heal_scale,
      reach: row.reach,
      width: row.width,
      hint: row.hint,
      icon: mech.icon,
      school: row.school === 'spell' ? 'spell' : 'physical',
      approach: row.approach === 1,
      targeted: row.targeted === 1,
      interrupt: row.interrupt === 1,
      ...(mech.element !== undefined ? { element: mech.element } : {}),
      ...(mech.status !== undefined ? { status: mech.status } : {}),
      ...(mech.zoneElement !== undefined
        ? { zone: Object.freeze({ element: mech.zoneElement, radius: row.zone_radius, life: row.zone_life }) }
        : {}),
      ...(mech.projectile !== undefined ? { projectile: mech.projectile } : {}),
    });
  }
  for (const id of Object.keys(SKILL_MECHANICS)) {
    if (out[id] === undefined) {
      throw new Error(`skills.ts 机制表里有 ${id}，但 skill.xlsx 里没有这一行（数值没地方来）`);
    }
  }
  return out;
}

export const SKILLS: Readonly<Record<string, SkillDef>> = Object.freeze(buildSkills());

/**
 * 六权能线 ↔ 手持武器（`docs/design/starmap-skills.md` §1.2「3 / 2 / 1」）。
 *
 * 用 `SkillDef.element`（= 权能线）当判据，不读 `school`：**school 现在只用于
 * 悬停框配色**，且 `skill.xlsx` 里的 school 与设计稿 R2 不一致（霜序 5 个技能是
 * `spell` 却属大剑、兵燹线混填、双曜与神行同为 `physical` 却分弓与大剑），
 * 它无法区分三种武器。30 个主动技能在机制表里都带 element，缺一行直接拒绝起手。
 */
const DOMAIN_WEAPON: Readonly<Record<ElementId, WeaponClass>> = Object.freeze({
  ares: 'staff', zeus: 'staff', poseidon: 'staff',
  demeter: 'sword', athena: 'sword',
  apollo: 'bow',
});

/** 这个技能要求哪一类武器；没有权能线登记 = 不允许起手。 */
export function skillWeaponClass(def: SkillDef): WeaponClass | null {
  return def.element === undefined ? null : DOMAIN_WEAPON[def.element];
}

/** 起手门禁 / HUD 就绪态共用：读 `withPlayer()` 绑定后的共享装备状态。 */
export function skillWeaponAllowed(s: GameState, def: SkillDef): boolean {
  const want = skillWeaponClass(def);
  return want !== null && activeWeaponClass(s) === want;
}

/** 免费拒绝的提示文案：一眼看出该切哪把武器。 */
export function skillWeaponNotice(s: GameState, def: SkillDef): string {
  const want = skillWeaponClass(def);
  return want === null
    ? `「${def.name}」没有登记武器要求`
    : `「${def.name}」需要${WEAPON_LABEL[want]} · 当前是${WEAPON_LABEL[activeWeaponClass(s)]}`;
}

/** 起手被拒绝的原因。`ok` 之外的每一种都**不扣蓝、不进冷却**。 */
export type CastResult =
  | 'ok' | 'empty' | 'cooling' | 'mana' | 'busy' | 'ended'
  /** 沉默 / 硬控：技能入口被状态封住（设计 8.4）。 */
  | 'silenced'
  /** 手持武器与技能所属权能线不匹配（含空手 / 武器损坏）：免费拒绝。 */
  | 'weapon'
  /** 禁锢：位移技能也一起禁掉（但普通技能照常）。 */
  | 'rooted'
  /** v4 被动格：免费拒绝，不扣蓝 / 不进 CD / 不打断当前动作。 */
  | 'passive';

/**
 * 天火铸炉的 `cast_time` 语义是「落点预警时长」，不是引导：
 * 不站桩、可自由移动 / 闪避，倒计时必定走完。
 *
 * ⚠ `simulation.ts::updatePlayer()` 的 `pinned` 判定也必须用这一个函数。
 * 2026-11-30 真机实测事故：上一轮只把 `advanceCast()` 的 `pinPlayer()` 对预警跳过，
 * 但 `p.cast !== null` 仍会把玩家钉住 → HUD 读条条没了，人却不能移动、闪避也没位移。
 */
export function isWarningSkill(id: string | null): boolean {
  return id === 'ult_hephaestus';
}

export function skillDef(id: string | null): SkillDef | null {
  if (id === null) return null;
  return SKILLS[id] ?? null;
}

const PASSIVE_BY_ID = new Map<string, PassiveRow>(
  passiveTable.map((r) => [r.id as string, r]),
);

/** 铭刻只读视图：HUD / ready / 起手拒绝共用同一份注册表，不造假的 SkillDef。 */
export function passiveRow(id: string | null): PassiveRow | null {
  if (id === null) return null;
  return PASSIVE_BY_ID.get(id) ?? null;
}

/** 本局是否已经不能再操作（撤离 / 超时 / 阵亡 / 清场）。 */
function runOver(s: GameState): boolean {
  return s.gameOver || s.extracted || s.timedOut;
}

/** HUD / 投影用：这一格现在能不能按。 */
export function skillReady(s: GameState, slot: SkillSlot): boolean {
  if (passiveRow(slot.id) !== null) return false;
  const def = skillDef(slot.id);
  if (def === null || runOver(s)) return false;
  // 武器门禁也决定 HUD 就绪态：手里拿错武器时技能格置灰（与起手判据同源）。
  if (!skillWeaponAllowed(s, def)) return false;
  const locks = lockedFlags(s.player);
  if (locks.noSkill) return false;
  if (locks.noMove && def.kind === 'dash') return false;
  return slot.cooldown <= 0 && s.mana >= def.cost;
}

/**
 * **按玩家**的冷却 / 药效 / 施法姿态推进。冷却在 `reset()` 之外只能由这里递减。
 *
 * 调用方必须用 `withPlayer()` 把迭代上下文钉在当前玩家上：这里读的
 * `s.skillBar` / `s.mana` / `s.player.castPose` 全是 `s.player` 的代理字段。
 * 全体玩家按 id 排序各跑一次，两端逐位相同。
 *
 * 共享的技能特效寿命**不在这里**（见 `tickSkillFx`）：它若按玩家数递减 N 次，
 * 两端人数不同时特效消失时刻就会分叉。
 */
export function tickSkills(s: GameState, dt: number): void {
  for (const slot of s.skillBar) {
    slot.cooldown = Math.max(0, slot.cooldown - dt);
  }
  s.player.castPose = Math.max(0, s.player.castPose - dt);
  // 红药：按表里的总量与秒数逐帧回血，和蓝药同一套帧同步口径。
  if (s.hpSurge > 0) {
    const hpSpan = Math.min(dt, s.hpSurge);
    s.hpSurge = Math.max(0, s.hpSurge - hpSpan);
    s.hp = Math.min(s.maxHp, s.hp + (POTION_HP_HEAL / POTION_HP_SECONDS) * hpSpan);
    if (s.hp >= s.maxHp) s.hpSurge = 0;
  }
  if (s.manaSurge <= 0) return;
  const span = Math.min(dt, s.manaSurge);
  s.manaSurge = Math.max(0, s.manaSurge - span);
  s.mana = Math.min(s.maxMana, s.mana + (POTION_MANA / POTION_SECONDS) * span);
  if (s.mana >= s.maxMana) s.manaSurge = 0;
}

/** 共享的技能特效寿命：每帧全局只递减一次，绘制层只读、不自己数秒。 */
export function tickSkillFx(s: GameState, dt: number): void {
  for (const fx of s.skillFx) fx.life -= dt;
  s.skillFx = s.skillFx.filter((fx) => fx.life > 0);
}

/**
 * 起手一个技能。瞬发技能在**这一帧**就结算完；读条技能只写 `s.cast`，
 * 由 `advanceCast()` 推进（玩家在读条期间被钉住）。
 *
 * `aim` 是光标的世界坐标；没有光标（键盘操作 / 自动化）时用朝向推一个点，
 * 让「冲 / 射」永远有方向可算。
 */
export function beginSkill(
  s: GameState,
  slot: number,
  aim: { x: number; y: number } | null,
  mods: CombatModifiers,
): CastResult {
  if (runOver(s)) return 'ended';
  // 霜序旋转技期间不可放其它技能（设计稿 v2）；旋转本身不读条，故单独判。
  if (s.channel !== null || s.cast !== null || s.player.spin !== null) return 'busy';
  // 沉默 / 硬控封住技能入口；禁锢额外封掉位移技能（设计 8.4）。
  // 两种拒绝都在扣蓝之前，**一律免费**。
  const locks = lockedFlags(s.player);
  if (locks.noSkill) {
    say(s, '被控制中 · 无法释放技能');
    return 'silenced';
  }
  if (!Number.isInteger(slot) || slot < 0 || slot >= SKILL_SLOTS) return 'empty';
  const entry = s.skillBar[slot];
  if (entry === undefined) return 'empty';
  const mark = passiveRow(entry.id);
  if (mark !== null) {
    say(s, `${mark.name} · 自动生效，无需按键`);
    return 'passive';
  }
  const def = skillDef(entry.id);
  if (def === null) return 'empty';
  // 武器门禁排在扣蓝 / 冷却之前，且**全技能无豁免**（位移 / 保命也一样）；
  // 被动格在上面已单独返回，不受门禁（设计稿 §6）。拒绝必须免费且可读。
  if (!skillWeaponAllowed(s, def)) {
    say(s, skillWeaponNotice(s, def));
    return 'weapon';
  }
  if (locks.noMove && def.kind === 'dash') {
    say(s, '被禁锢 · 位移技能用不出来');
    return 'rooted';
  }
  // 神行疾行：锚点还在时，同一次按键的语义是「回程」；起手那一帧已扣蓝、
  // CD 已走，所以这里不扣蓝不进冷却，必须排在 cooling / mana 检查之前。
  // 显式接一个 Player 参数，避免此处反复读 s.player（本机上下文守卫预算）。
  const actor = s.player;
  if (def.id === 'quick_step' && actor.athena.anchor !== null) {
    const anchor = actor.athena.anchor;
    if (canStand(s.world, anchor.x, anchor.y)) {
      actor.x = anchor.x;
      actor.y = anchor.y;
    }
    actor.athena.anchor = null;
    actor.dash = null;
    // 回程一律瞬移：清走位意图 / A* 路点 / 速度 / 残影，否则玩家仍有移动指令时
    // 会和「被拖回去」的表现打架，产生错位打滑。
    stopChase(s, actor);
    actor.trail.length = 0;
    // 专属 fx 也是渲染层硬切信号：见 game.pack.ts 的 ATHENA_RETURN_FX。
    spawnFx(s, fxKindFor(def.id, 'impact'), actor.x, actor.y, actor.face, 30, 0.45);
    return 'ok';
  }
  if (entry.cooldown > 0) return 'cooling';
  if (s.mana < def.cost) {
    say(s, `法力不足 · 「${def.name}」需要 ${def.cost} 点`);
    return 'mana';
  }

  const p = s.player;
  // 技能起手（含放空）也算参战：润泽的脱战计时从这里开始。
  noteCombat(p);
  // 武器耐久按**起手次数**扣 −1：六种免费拒绝都在上面 return，落空也扣，
  // 与命中 / 伤害无关。回程分支（quick_step 锚点）在扣蓝之前 return，不算新起手。
  wearWeapon(s, 1, p);
  const point = aim ?? {
    x: p.x + cos(p.face) * (def.reach + 40),
    y: p.y + sin(p.face) * (def.reach + 40),
  };

  // 扣蓝 + 进冷却都发生在「起手」这一瞬间：读条被打断也不退还（见文件头）。
  s.mana = Math.max(0, s.mana - def.cost);
  entry.cooldown = def.cooldown * skillCdMul(p);
  p.face = atan2(point.y - p.y, point.x - p.x);
  // 起手要打断普攻的后摇指令，否则「普攻 → 技能」会两个动作一起结算。
  s.attackOrder = false;
  s.targetEnemy = null;
  s.targetPlayerId = null;

  if (def.castTime <= 0) {
    resolveSkill(s, def, point, mods);
    return 'ok';
  }
  const cast: CastState = {
    slot, id: def.id, t: 0, total: def.castTime, aimX: point.x, aimY: point.y,
  };
  s.cast = cast;
  // 同步到玩家实体：PLAYER_KEYS 已有 cast，两端一致 → PVP 对手也能看到落点预警。
  s.player.cast = cast;
  // 天火铸炉：cast_time 语义是「落点预警时长」，不是引导 ——
  // 不举杖、不 spawn 脚下法阵、不钉住玩家，瞬发后仍可自由移动。
  const warning = isWarningSkill(def.id);
  if (!warning) {
    p.castPose = def.castTime;
    spawnFx(s, 'cast', p.x, p.y, p.face, def.reach, def.castTime);
    pinPlayer(s);
  }
  burst(s, p.x, p.y - 30, warning ? '#ffd166' : '#8be9fd', 12, 70);
  return 'ok';
}

/** 读条中禁止移动 / 普攻 —— 和传送门引导同一套「站桩」。 */
function pinPlayer(s: GameState): void {
  const p = s.player;
  s.moveMode = 'idle';
  s.path = [];
  s.target = { x: p.x, y: p.y };
  s.attackOrder = false;
  s.targetEnemy = null;
  s.targetPlayerId = null;
  p.vx = 0;
  p.vy = 0;
}

/**
 * 推进读条。必须在 `updateSkeletons()` **之后**调用：受击是这一帧写进去的，
 * 同一帧就要能把读条打断，而不是等下一帧。
 */
/**
 * 清施法状态：withPlayer 只切 `s.player`、不切 `s.cast`，而 advanceCast 会对
 * 每个玩家各调一次。必须按**对象引用**找到真正持有这份 cast 的玩家，
 * 否则会清掉排序最前那个玩家的 cast、施法者本人的预警一直挂着。
 */
function clearCast(s: GameState): void {
  const cast = s.cast;
  s.cast = null;
  if (cast === null) return;
  for (const p of s.players) {
    if (p.cast === cast) p.cast = null;
  }
}

export function advanceCast(s: GameState, dt: number, mods: CombatModifiers): void {
  const cast = s.cast;
  if (cast === null) return;
  // 显式接住当前迭代的玩家：读条结算全程只读这一份实体，不额外读 s.player。
  const p = s.player;
  const def = skillDef(cast.id);
  if (def === null || runOver(s)) {
    clearCast(s);
    return;
  }
  // 预警不是引导：天火铸炉不受击 / 闪避打断，也不钉住玩家，
  // 倒计时必定走完，结束那一刻才结算伤害（与陨石落地同帧）。
  const warning = isWarningSkill(def.id);
  // 只认「本帧挨了一次表里 interrupt=1 的技能命中」。普攻 / 弹道 / DOT /
  // 区域 / 怪物伤害只写 hurt，不写 castBreak，所以打不断引导。
  if (!warning && p.castBreak) {
    clearCast(s);
    p.castPose = 0;
    say(s, `「${def.name}」被打断了 · 法力与冷却不退还`);
    return;
  }
  if (!warning && p.dodge > 0) {
    clearCast(s);
    p.castPose = 0;
    say(s, `闪避打断了「${def.name}」· 法力与冷却不退还`);
    return;
  }
  cast.t += dt;
  if (cast.t < cast.total) {
    if (!warning) pinPlayer(s);
    return;
  }
  clearCast(s);
  p.castPose = 0;
  resolveSkill(s, def, { x: cast.aimX, y: cast.aimY }, mods);
}

/**
 * 技能效果的完整分解（口径 B）。**判定层与局内技能详情框共用这一份公式**，
 * UI 不再复刻第二份。数值来自同源的装备 / 星图快照与静态表，联机两端一致。
 */
export interface SkillBreakdown {
  readonly base: number;
  /** 普通攻击伤害 = 武器白值 + 力量派生值。 */
  readonly attackPower: number;
  /** 法术强度（智慧派生）。 */
  readonly spellPower: number;
  /** 治疗强度（信仰派生）。 */
  readonly healPower: number;
  readonly atkBonus: number;
  readonly spellBonus: number;
  readonly healBonus: number;
  readonly total: number;
}

export function skillBreakdown(s: GameState, def: SkillDef): SkillBreakdown {
  // 口径：所有运算结果只保留整数位，不四舍五入；每一项加成单独去尾后再相加，
  // 保证判定层与局内 / 局外 UI 看到的每一行都是同一个整数。
  const whole = (v: number): number => Math.trunc(v);
  const p = s.player;
  const d = deriveFrom(s.runInventory, p.starNodes,
    stackPower(p, p.passiveState.stacks));
  const wid = activeWeapon(s);
  const bare = combat_rule[0].bare_hands_damage;
  const white = whole(wid !== null && !activeWeaponBroken(s)
    ? (weaponDamage(wid, s.runInventory) ?? bare) : bare);
  const attackPower = whole(white + d.physicalDamage);
  const spellPower = whole(d.spellDamage);
  const healPower = whole(d.healing);
  const atkBonus = whole(attackPower * def.atkScale);
  const spellBonus = whole(spellPower * def.spellScale);
  const healBonus = whole(healPower * def.healScale);
  return {
    base: whole(def.damage), attackPower, spellPower, healPower,
    atkBonus, spellBonus, healBonus,
    total: whole(def.damage + atkBonus + spellBonus + healBonus),
  };
}

/** 按形态结算：`kind` 是唯一分派点，加技能不碰输入 / 状态 / 绘制。 */
function resolveSkill(
  s: GameState,
  def: SkillDef,
  aim: { x: number; y: number },
  _mods: CombatModifiers,
): void {
  // 口径 B：效果 = 原数值 + 普攻伤害×系数 + 法术强度×系数 + 治疗强度×系数，
  // 全部按加法相加，不再过任何乘法乘区。DOT / 区域伤害走各自的状态数值，
  // 不吃这三项，避免同一节点双吃。
  const damage = skillBreakdown(s, def).total;
  // 天威五技能（v2.4 §2）：新机制接管结算，不再跑旧几何伤害。
  if (resolveZeusSkill(s, def, aim, damage)) return;
  // 霜序五技能（2026-12-05）：重设计稿 §4.2 + 旋转技 v2 接管结算。
  if (resolveDemeterSkill(s, def, aim, damage)) return;
  // 双曜五技能（2026-12-05）：重设计稿 §4.1「叠毒兑现」接管结算。
  if (resolveApolloSkill(s, def, aim, damage)) return;
  // 神行五技能（2026-12-05）：重设计稿 §4.3「位置编辑」接管结算。
  if (resolveAthenaSkill(s, def, aim, damage)) return;
  if (def.kind === 'sweep') sweep(s, def, damage);
  else if (def.kind === 'dash') startDash(s, def, aim, damage);
  else if (def.kind === 'bolt') bolt(s, def, aim, damage);
  else if (def.kind === 'cone') cone(s, def, aim, damage);
  else if (def.kind === 'surge') surge(s, def, aim, damage);
  else if (def.kind === 'cage') cage(s, def, aim, damage);
  else if (def.kind === 'zone') zone(s, def, aim, damage);
  else if (def.kind === 'missile') missile(s, def, aim, damage);
  else strike(s, def, aim, damage);
}

/**
 * 命中的**唯一出口**：先扣血（走 `damageSkeleton`，击杀 / 掉落只有一套），
 * 再挂元素附着与附加状态。
 *
 * 元素附着排在伤害之后：被这一下打死的人不该再上状态（也不会触发反应），
 * 反过来「先上元素再打死」会让最后一击的反应伤害拿不到击杀计数。
 */
function hit(
  s: GameState,
  index: number,
  def: SkillDef,
  damage: number,
  options: Omit<SkeletonDamageOptions, 'source'> = {},
  /** 显式施法者：共享 wave 在 withPlayer 循环外推进，不能误读 s.player。 */
  actor: Player = s.player,
  /** 海沫囚笼保留落地伤害但不挂附着 / 状态（设计 §3.4「纯牢笼」）。 */
  attach = true,
): void {
  const aliveBefore = s.skeletons[index]?.alive === true;
  // 技能伤害的来源恒为「玩家 + 这个技能」，带上施法者 id 才能区分自伤与互砍。
  const source = playerSource(def.id, def.name, actor.id);
  damageSkeleton(s, index, damage, {
    ...options, source, direct: { attacker: actor, basic: false },
  });
  // 武器耐久按起手次数扣，命中出口不再按伤害扣（`beginSkill` 已扣过）。
  const sk = s.skeletons[index];
  if (sk === undefined || !sk.alive) return;
  if (!attach) return;
  if (def.status !== undefined) applyStatus(sk, def.status, { source });
  if (def.element !== undefined) applyElement(s, index, def.element, { source });
  onZeusHit(s, actor.id, `sk:${index}`, def.id);
}

/**
 * 技能的「打人」出口（PVP 互砍）。与 `hit()` 同一份技能伤害 / 来源规则，只把
 * 结算从 `damageSkeleton` 换成 `damagePlayer(..., target)`；`hurts()` 会在扣血前
 * 拒绝「施法者自己」，这里再挡一次是为了不给自己刷命中特效与 `hits` 计数。
 *
 * `actor` / `target` 都由调用方从共享状态显式传入，不读本机座位；目标一律按
 * `sortedPlayers()` 遍历，两端顺序逐位一致。
 */
function hitPlayer(
  s: GameState, actor: Player, target: Player,
  def: SkillDef, damage: number, color: string,
  /** 与 hit() 对称：海沫囚笼的落地伤害不挂附着 / 状态。 */
  attach = true,
): boolean {
  if (target.id === actor.id || target.hp <= 0) return false;
  const before = target.hp;
  const source = playerSource(def.id, def.name, actor.id);
  // 打断资格来自表：只有 interrupt=1 的技能命中才给被打者留本帧标记。
  damagePlayer(s, damage, {
    color, source, breaksCast: def.interrupt,
    direct: { attacker: actor, basic: false },
  }, target);
  const after = target.hp;
  // §2.5 #1：PVP 命中与 PVE 的 hit() 对称 —— 死后不挂状态，活着才上附着与附加状态。
  if (after > 0 && attach) {
    if (def.status !== undefined) applyStatus(target, def.status, { source });
    if (def.element !== undefined) applyElementToPlayer(s, target, def.element, { source });
  }
  onZeusHit(s, actor.id, `p:${target.id}`, def.id);
  return after < before;
}

/**
 * 技能 → 专属特效形状（2026-11-29，兵燹五技能）。
 *
 * 背景：所有 `bolt` 技能原本都画青色霜痕、所有 `strike` 都画紫色落雷 ——
 * 不但同形态撞脸，颜色还和权能相反（火系技能画成冰）。这里按技能 id 把
 * 「主形态 fx」重映射成独立形状；没登记的 skill 一律 fallback 到原 kind，
 * 所以其余 25 个技能零回归。`impact`（命中炸点）与 `cast`（读条法阵）是
 * 通用反馈，不参与重映射。
 *
 * 形状定义在 `paint.ts::drawBrandedFx()`，全部是整数格方块（art-style.md §2）。
 */
type FxRemap = Partial<Record<SkillFxKind, SkillFxKind>>;
const BRANDED_FX: Readonly<Record<string, FxRemap>> = Object.freeze({
  ember_bolt: Object.freeze({ bolt: 'emberBolt', frostMark: 'emberMark' }),
  harvest_gift: Object.freeze({ sweep: 'emberRing', sweepMark: 'emberMark' }),
  forge_burst: Object.freeze({ fire: 'forgeSea', venom: 'forgeSea' }),
  ult_ares: Object.freeze({ fire: 'aresPillar', venom: 'aresPillar' }),
  ult_hephaestus: Object.freeze({ shock: 'hephaestusHammer' }),
  // 沧溟五技能（2026-11-30）：形状与兵燹完全分开，见 skill-fx.ts::SKILL_FX_SPECS。
  // 目前 foam_bind 在机制表里仍是 bolt；fire / venom 一并预留，落 zone 形态时零改动。
  tide_splash: Object.freeze({ bolt: 'tideFan', tide: 'tideFan', frostMark: 'wetMark' }),
  surge_wave: Object.freeze({ bolt: 'surgeWall', frostMark: 'wetMark' }),
  foam_bind: Object.freeze({ bolt: 'foamPool', fire: 'foamPool', venom: 'foamPool', frostMark: 'wetMark' }),
  // surge() 借 'bolt' 这个走廊原语做重映射（不新增 SkillFxKind）；shock 是旧路径兜底。
  ult_poseidon: Object.freeze({ bolt: 'tideDeluge', shock: 'tideDeluge', tide: 'tideDeluge' }),
  ult_aphrodite: Object.freeze({ shock: 'foamCage' }),
  // 天威五技能（2026-12-01，规格 v2）：形状按 v2.4 新机制，接线仍走现行表的 fx 通道。
  // bolt() 产生 'bolt' + 'frostMark'(life 3.2)；strike() 产生 'shock'。
  // sky_bolt 的雷场借 frostMark 的 3.2s 承载设计初值 3s；机制落地后改由 RuleZone 驱动。
  spark_call: Object.freeze({ bolt: 'zeusSealApply', frostMark: 'zeusMark' }),
  sky_bolt: Object.freeze({ bolt: 'zeusMark', frostMark: 'thunderField' }),
  divine_edict: Object.freeze({ bolt: 'edictContract', frostMark: 'zeusMark' }),
  ult_zeus: Object.freeze({ shock: 'thunderCurtain' }),
  ult_hera: Object.freeze({ shock: 'heraPull' }),
  // 霜序五技能（2026-12-05）：按重设计稿的形状重映射，见美术规格 §4。
  // 常驻层（旋转环 / 霜墙 / 冰锋 / 减速域）另由 paint.ts 直接读 S 层状态绘制，不走 fx。
  // 通道必须与 resolver 实际 spawnFx 的基础 kind 对齐：
  // bolt() 发 bolt+frostMark，zone() 发 tide 与 fire/venom，strike() 发 fire 与 shock。
  // bolt() 发 bolt + frostMark；两个通道都要收口，否则残留仍走通用青色霜痕。
  frost_dust: Object.freeze({ bolt: 'frostSlash', frostMark: 'frostSlash' }),
  // zone() 的 tide 通道在角色脚下（起手霜雾），fire/venom 通道在墙的落点。
  // 二者必须分开：让起手霜雾画在脚下，不会与真正的墙位置混淆。
  frost_field: Object.freeze({ tide: 'frostTell', fire: 'frostWall', venom: 'frostWall' }),
  ult_demeter: Object.freeze({ bolt: 'iceFront' }),
  ult_dionysus: Object.freeze({ fire: 'frostLeap', shock: 'frostVerdict' }),
  // 神行五技能：通道必须与 resolveAthenaSkill 实际 spawnFx 的基础 kind 对齐。
  // dash×3 / sweep×2 各自重映射，不再全部复用通用形状。
  quick_step: Object.freeze({ dash: 'athenaDash', impact: 'athenaReturn' }),
  tactical_wall: Object.freeze({ sweep: 'athenaRift' }),
  winged_step: Object.freeze({ dash: 'athenaChain' }),
  ult_athena: Object.freeze({ sweep: 'athenaVerdict' }),
  ult_hermes: Object.freeze({ dash: 'athenaSwap' }),
  // 双曜：通道与 bolt()/strike() 实际 spawnFx 的基础 kind 一一对应，
  // bolt 的 frostMark 与 strike 的 fire 都要收口，否则残留/起手落通用青色或火色。
  sun_arrow: Object.freeze({ fire: 'apolloTrace', bolt: 'apolloSun', frostMark: 'apolloTrace' }),
  plague_arrow: Object.freeze({ fire: 'apolloTrace', bolt: 'apolloPlague', venom: 'apolloPlague', frostMark: 'apolloTrace' }),
  moon_piercer: Object.freeze({ fire: 'apolloTrace', bolt: 'apolloMoon', frostMark: 'apolloTrace' }),
  ult_apollo: Object.freeze({ fire: 'apolloTrace', shock: 'apolloRain', venom: 'apolloRain' }),
  ult_artemis: Object.freeze({ fire: 'apolloTrace', shock: 'apolloHunt' }),
});

function fxKindFor(skillId: string, kind: SkillFxKind): SkillFxKind {
  return BRANDED_FX[skillId]?.[kind] ?? kind;
}

/** 记一条视觉事件。特效只是「这一帧发生了什么」的记录，逻辑从不去读它。 */
function spawnFx(
  s: GameState,
  kind: SkillFxKind,
  x: number,
  y: number,
  angle: number,
  reach: number,
  max: number,
): void {
  const fx: SkillFx = { kind, x, y, angle, reach, life: max, max };
  s.skillFx.push(fx);
}

/**
 * 横扫：以玩家为圆心，`reach` 内全部命中（不分敌我朝向，清填线用）。
 * 视觉上给一条**扇形刀光**（`sweep`），不是「一圈平均的粒子」—— 用户要的是
 * 「一眼看出这是什么技能」，扇形和人挥剑的方向对得上才读得出来。
 */
function sweep(s: GameState, def: SkillDef, damage: number): void {
  const p = s.player;
  let hits = 0;
  // 烬火环 hint 承诺「击退贴身目标」，且用户要求「击退距离与火环动画范围一致」：
  // drawRing 峰值 r = 18 + reach*spread = 193，sweep 判定 reach+20 = 195。
  // 目标被推到 R+24（环外）而不是固定 51px；逐段 8px 步进 + walkable/canStand 挡墙。
  // 不走 damageSkeleton 的大推力：wall_bounce_knockback=1.2，大推力会变成「撞墙眩晕」
  // 而不是推飞，所以烬火环的 hit() 传 knockback:0，位移自己按共享坐标算（两端一致）。
  const R = def.reach + 20;
  const isRing = def.id === 'harvest_gift';
  const pushTo = (
    obj: { x: number; y: number }, ux: number, uy: number,
    dist: number, can: (x: number, y: number) => boolean,
  ): void => {
    let done = 0;
    while (done < dist) {
      const step = Math.min(8, dist - done);
      const nx = obj.x + ux * step;
      const ny = obj.y + uy * step;
      if (!can(nx, ny)) break;
      obj.x = nx;
      obj.y = ny;
      done += step;
    }
  };
  const monsterCan = (x: number, y: number): boolean => walkable(s.world, x, y);
  const playerCan = (x: number, y: number): boolean => canStand(s.world, x, y);
  for (let i = 0; i < s.skeletons.length; i += 1) {
    const sk = s.skeletons[i];
    if (sk === undefined || !sk.alive) continue;
    const dx = sk.x - p.x;
    const dy = sk.y - p.y;
    const len = Math.sqrt(dx * dx + dy * dy) || 1;
    if (len > R) continue;
    const ux = dx / len;
    const uy = dy / len;
    hit(s, i, def, damage, {
      dirX: ux, dirY: uy, color: '#ffd166',
      knockback: isRing ? 0 : 1.4,
    });
    if (isRing && sk.alive) pushTo(sk, ux, uy, Math.max(0, R - len) + 24, monsterCan);
    spawnFx(s, 'impact', sk.x, sk.y, p.face, 26, 0.45);
    hits += 1;
  }
  // 同一刀也砍范围内的其他玩家：按 id 排序遍历，两端命中顺序一致。
  // damagePlayer 不支持击退，命中成功后按同一份确定性公式推位置并挡墙。
  for (const foe of sortedPlayers(s)) {
    if (foe.id === p.id || foe.hp <= 0) continue;
    const dx = foe.x - p.x;
    const dy = foe.y - p.y;
    const len = Math.sqrt(dx * dx + dy * dy) || 1;
    if (len > R) continue;
    const ux = dx / len;
    const uy = dy / len;
    if (hitPlayer(s, p, foe, def, damage, '#ffd166')) {
      pushTo(foe, ux, uy, isRing ? Math.max(0, R - len) + 24 : 22.4, playerCan);
      spawnFx(s, 'impact', foe.x, foe.y, p.face, 26, 0.45);
      hits += 1;
    }
  }
  spawnFx(s, fxKindFor(def.id, 'sweep'), p.x, p.y, p.face, def.reach, 0.85);
  // 地面灼痕：闪光只有 0.3 秒，但「刚才往哪边扫了一刀」要能留在地面上。
  spawnFx(s, fxKindFor(def.id, 'sweepMark'), p.x, p.y, p.face, def.reach, 3.2);
  // 挥剑动作照常走（手臂真的抡一圈），再补一圈外向的碎块做「扫出去」的方向感。
  p.attackFx = 0.3;
  for (let a = 0; a < 10; a += 1) {
    const ang = p.face + (a / 9 - 0.5) * 2.2;
    burst(s, p.x + cos(ang) * 52, p.y + sin(ang) * 34, '#ffd166', 3, 210);
  }
  burst(s, p.x, p.y - 26, '#fff3c4', 12, 110);
  if (hits === 0) say(s, `「${def.name}」没有命中`);
}

/**
 * 冲锋：**起手只压状态，位移交给 `updateDash()` 分帧推进**。
 *
 * 旧实现沿方向一次算到底，看起来就是瞬移（用户原话）。现在按 `DASH_SPEED`
 * 每帧走一小段：画面里能看到人冲过去、身后拖残影、撞到怪时才结算那一下。
 */
function startDash(
  s: GameState,
  def: SkillDef,
  aim: { x: number; y: number },
  damage: number,
): void {
  const p = s.player;
  const dx = aim.x - p.x;
  const dy = aim.y - p.y;
  const d = Math.sqrt((dx) * (dx) + (dy) * (dy)) || 1;
  p.face = atan2(dy, dx);
  p.dash = {
    travelled: 0,
    total: def.reach,
    ux: dx / d,
    uy: dy / d,
    damage,
    hit: [],
    hitPlayers: [],
    skillId: def.id,
  };
  spawnFx(s, 'dash', p.x, p.y, p.face, def.reach, 0.35);
  burst(s, p.x, p.y, '#8be9fd', 8, 90);
}

/**
 * 推进冲锋。每帧：按速度走一步（撞墙就停，可沿墙滑）、给沿途目标结算一次、
 * 留残影与尘土。走完 / 撞墙 / 位移为 0 时收尾。
 */
export function updateDash(s: GameState, dt: number, _mods: CombatModifiers): void {
  const dash = s.player.dash;
  if (dash === null) return;
  const p = s.player;
  // dt = 0 的帧（暂停 / 输入事件的同一帧）不推进也不许结束冲锋 ——
  // 之前用「位移为 0 就收尾」判定撞墙，结果浏览器里一个零长度帧就把冲锋砍掉了。
  if (dt <= 0) return;
  const step = Math.min(DASH_SPEED * dt, dash.total - dash.travelled);
  const nx = p.x + dash.ux * step;
  const ny = p.y + dash.uy * step;
  let moved = 0;
  // 和走路同一套 10px 探针：冲锋不能穿墙，撞上就沿墙滑一段再停。
  if (canStand(s.world, nx, ny)) {
    p.x = nx;
    p.y = ny;
    moved = step;
  } else if (canStand(s.world, nx, p.y)) {
    p.x = nx;
    moved = step;
  } else if (canStand(s.world, p.x, ny)) {
    p.y = ny;
    moved = step;
  }
  p.stride += moved / STRIDE_PIXELS;
  dash.travelled += moved;
  // 残影：每帧往 trail 里塞一个，绘制层画成方块拖影（冲刺的「速度感」在这里）。
  // 残影留得比位移本身久一点（0.45s > 0.23s）：冲完身后还有一条彗尾，读得出来。
  if (moved > 0.5) p.trail.push({ x: p.x, y: p.y, life: 0.45 });

  for (let i = 0; i < s.skeletons.length; i += 1) {
    const sk = s.skeletons[i];
    if (sk === undefined || !sk.alive || dash.hit.includes(i)) continue;
    if (Math.sqrt((sk.x - p.x) * (sk.x - p.x) + (sk.y - p.y) * (sk.y - p.y)) > 44) continue;
    dash.hit.push(i);
    const def = skillDef(dash.skillId);
    if (def !== null) {
      hit(s, i, def, dash.damage, { dirX: dash.ux, dirY: dash.uy, color: '#8be9fd', knockback: 1.7 });
    } else {
      damageSkeleton(s, i, dash.damage, {
        dirX: dash.ux, dirY: dash.uy, color: '#8be9fd', knockback: 1.7,
        source: playerSource(dash.skillId, dash.skillId, p.id),
      });
    }
    spawnFx(s, 'impact', sk.x, sk.y, p.face, 30, 0.45);
    burst(s, sk.x, sk.y - 20, '#cfe8ff', 14, 200);
  }

  // 冲锋沿途也撞其他玩家：和怪一样「同一个人只挨一次」，命中表存在 `dash`
  // 里（进 hash），所以两端不会一个人挨两下、另一个人没挨。
  for (const foe of sortedPlayers(s)) {
    if (foe.id === p.id || foe.hp <= 0 || dash.hitPlayers.includes(foe.id)) continue;
    if (Math.sqrt((foe.x - p.x) * (foe.x - p.x) + (foe.y - p.y) * (foe.y - p.y)) > 44) continue;
    dash.hitPlayers.push(foe.id);
    const def = skillDef(dash.skillId);
    if (def !== null) {
      hitPlayer(s, p, foe, def, dash.damage, '#8be9fd');
    } else {
      damagePlayer(s, dash.damage, {
        color: '#8be9fd',
        source: playerSource(dash.skillId, dash.skillId, p.id),
      }, foe);
    }
    spawnFx(s, 'impact', foe.x, foe.y, p.face, 30, 0.45);
    burst(s, foe.x, foe.y - 20, '#cfe8ff', 14, 200);
  }

  // 「想走但一步都没走成」才算撞墙；走满距离也算结束。
  const blocked = step > 0.5 && moved <= 0.5;
  if (blocked || dash.travelled >= dash.total) {
    p.dash = null;
    burst(s, p.x, p.y - 18, '#cfe8ff', 12, 150);
    if (blocked) say(s, '冲锋被墙挡住了');
  }
}

/** 冰锥：直线走廊判定（起点玩家、方向光标、长 `reach`、半宽 `width`）。 */
function bolt(s: GameState, def: SkillDef, aim: { x: number; y: number }, damage: number): void {
  const p = s.player;
  let ux = aim.x - p.x;
  let uy = aim.y - p.y;
  const d = Math.sqrt((ux) * (ux) + (uy) * (uy)) || 1;
  ux /= d;
  uy /= d;
  let hits = 0;
  let farthest = 0;
  for (let i = 0; i < s.skeletons.length; i += 1) {
    const sk = s.skeletons[i];
    if (sk === undefined || !sk.alive) continue;
    const rx = sk.x - p.x;
    const ry = sk.y - p.y;
    // 目标在走廊上的投影（0..reach）与偏离走廊中心线的距离。
    const along = rx * ux + ry * uy;
    if (along < 0 || along > def.reach) continue;
    const side = Math.abs(rx * uy - ry * ux);
    if (side > def.width + 18) continue;
    hit(s, i, def, damage, { dirX: ux, dirY: uy, color: '#8be9fd', knockback: 0.6 });
    spawnFx(s, 'impact', sk.x, sk.y, atan2(uy, ux), 30, 0.45);
    burst(s, sk.x, sk.y - 20, '#8be9fd', 16, 190);
    hits += 1;
    farthest = Math.max(farthest, along);
  }
  // 走廊上的其他玩家同样吃这一发（PVP）。`farthest` 按「走廊命中」推进，
  // 不按是否真的扣血 —— 它决定冰面落点，是共享状态，两端必须逐位一致。
  for (const foe of sortedPlayers(s)) {
    if (foe.id === p.id || foe.hp <= 0) continue;
    const rx = foe.x - p.x;
    const ry = foe.y - p.y;
    const along = rx * ux + ry * uy;
    if (along < 0 || along > def.reach) continue;
    if (Math.abs(rx * uy - ry * ux) > def.width + 18) continue;
    hitPlayer(s, p, foe, def, damage, '#8be9fd');
    spawnFx(s, 'impact', foe.x, foe.y, atan2(uy, ux), 30, 0.45);
    burst(s, foe.x, foe.y - 20, '#8be9fd', 16, 190);
    hits += 1;
    farthest = Math.max(farthest, along);
  }
  const angle = atan2(uy, ux);
  // 一条会「射出去」的冰锥（绘制层按角度铺晶体块），比原来的固定光点清楚得多。
  spawnFx(s, fxKindFor(def.id, 'bolt'), p.x, p.y, angle, def.reach, 0.85);
  // 霜痕：同一条走廊留一层结霜，走过去还看得出冰锥是朝哪打的。
  spawnFx(s, fxKindFor(def.id, 'frostMark'), p.x, p.y, angle, def.reach, 3.2);
  // 冰面（真实区域，不是纯装饰）：走廊上留一片薄冰，踩上去减速，也是「冰」的附着。
  if (def.zone !== undefined) {
    const at = Math.min(def.reach, farthest > 0 ? farthest : def.reach * 0.7);
    spawnZone(s, def.zone.element, p.x + ux * at, p.y + uy * at, def.zone.radius, def.zone.life,
      playerSource(def.id, def.name, p.id));
  }
  if (hits === 0) say(s, `「${def.name}」没有命中`);
}

/**
 * 水浪：朝光标方向的一个扇形，命中即「湿身」（水元素附着）。
 *
 * 它单独打不出伤害以外的收益 —— 这正是 8.5「每一环都必须单独有收益」的要求：
 * 湿身本身不值钱，但配冰锥 / 落雷就是冻结 / 麻痹。水浪自己也有 20 点伤害和击退，
 * 所以「水浪空了」也不至于完全白放。
 */
function cone(s: GameState, def: SkillDef, aim: { x: number; y: number }, damage: number): void {
  const p = s.player;
  const angle = atan2(aim.y - p.y, aim.x - p.x);
  let hits = 0;
  for (let i = 0; i < s.skeletons.length; i += 1) {
    const sk = s.skeletons[i];
    if (sk === undefined || !sk.alive) continue;
    const rx = sk.x - p.x;
    const ry = sk.y - p.y;
    const along = Math.sqrt((rx) * (rx) + (ry) * (ry));
    if (along > def.reach + 20) continue;
    // 角度差取短弧：左后方和右后方的目标不能都被算进正面扇形。
    let diff = atan2(ry, rx) - angle;
    while (diff > Math.PI) diff -= Math.PI * 2;
    while (diff < -Math.PI) diff += Math.PI * 2;
    if (Math.abs(diff) > def.width) continue;
    hit(s, i, def, damage, { dirX: cos(angle), dirY: sin(angle), color: '#60a5fa', knockback: 0.9 });
    spawnFx(s, 'impact', sk.x, sk.y, angle, 24, 0.45);
    hits += 1;
  }
  // 扇形里的其他玩家同样吃这一发（和怪用同一份角度 / 距离判据）。
  for (const foe of sortedPlayers(s)) {
    if (foe.id === p.id || foe.hp <= 0) continue;
    const rx = foe.x - p.x;
    const ry = foe.y - p.y;
    if (Math.sqrt(rx * rx + ry * ry) > def.reach + 20) continue;
    let diff = atan2(ry, rx) - angle;
    while (diff > Math.PI) diff -= Math.PI * 2;
    while (diff < -Math.PI) diff += Math.PI * 2;
    if (Math.abs(diff) > def.width) continue;
    hitPlayer(s, p, foe, def, damage, '#60a5fa');
    spawnFx(s, 'impact', foe.x, foe.y, angle, 24, 0.45);
    hits += 1;
  }
  // cone 的专属形状也走重映射表（潮拍 / 怒海吞天各一条），其余 cone 保持 'tide'。
  spawnFx(s, fxKindFor(def.id, 'tide'), p.x, p.y, angle, def.reach, 0.85);
  if (hits === 0) say(s, `「${def.name}」没有命中`);
}

/**
 * 预铺地面（火墙 / 毒池）：在光标处放一片区域，落点被钳到 `reach` 内。
 *
 * 区域**不靠一次性伤害**，而是每 0.4 秒给圈内续一次状态（点燃 / 中毒），
 * 伤害由 DOT 跳 —— 所以「站在里面」才是惩罚，走开就慢慢熄。
 */
function zone(s: GameState, def: SkillDef, aim: { x: number; y: number }, damage: number): void {
  const p = s.player;
  if (def.zone === undefined) return;
  let dx = aim.x - p.x;
  let dy = aim.y - p.y;
  const d = Math.sqrt((dx) * (dx) + (dy) * (dy)) || 1;
  if (d > def.reach) {
    dx = (dx / d) * def.reach;
    dy = (dy / d) * def.reach;
  }
  const x = p.x + dx;
  const y = p.y + dy;
  const radius = def.zone.radius;
  let hits = 0;
  for (let i = 0; i < s.skeletons.length; i += 1) {
    const sk = s.skeletons[i];
    if (sk === undefined || !sk.alive) continue;
    if (Math.sqrt((sk.x - x) * (sk.x - x) + (sk.y - y) * (sk.y - y)) > radius + 16) continue;
    // 落地这一下给少量伤害 + 轻推，真正的输出交给区域里的 DOT。
    hit(s, i, def, damage, { knockback: 0.4, color: def.zone.element === 'ares' ? '#fb923c' : '#4ade80' });
    spawnFx(s, 'impact', sk.x, sk.y, p.face, 22, 0.45);
    hits += 1;
  }
  for (const foe of sortedPlayers(s)) {
    if (foe.id === p.id || foe.hp <= 0) continue;
    if (Math.sqrt((foe.x - x) * (foe.x - x) + (foe.y - y) * (foe.y - y)) > radius + 16) continue;
    hitPlayer(s, p, foe, def, damage, def.zone.element === 'ares' ? '#fb923c' : '#4ade80');
    spawnFx(s, 'impact', foe.x, foe.y, p.face, 22, 0.45);
    hits += 1;
  }
  // 区域来源带施法者 id：`updateZones()` 才能做到「自己的火墙不烧自己、
  // 别人的火墙会烧我」，而不是把全体玩家当成一个阵营一刀切。
  const created = spawnZone(s, def.zone.element, x, y, radius, def.zone.life,
    playerSource(def.id, def.name, p.id), def.id === 'ult_ares');
  // 落地 44 伤是「火海自身伤害」的第二个触发源（设计 §3.1 定案 A）；
  // 空放不续期，之后只有区域直伤 tick 能续。
  if (created !== null && hits > 0) renewZone(created);
  spawnFx(s, fxKindFor(def.id, def.zone.element === 'ares' ? 'fire' : 'venom'), x, y, p.face, radius, 0.85);
  say(s, `「${def.name}」铺开 · ${hits > 0 ? `命中 ${hits} 个目标` : '地面已点燃'}`);
}

/**
 * 弹道法术（火球）：**真的飞出去**，不是瞬发的走廊判定。
 *
 * 这是「非指向性」在玩家侧的落点：起手只决定角度，之后不再修正 —— 怪走开就
 * 打空（`projectile.xlsx::fireball` 的 homing = 0）。代价与收益都在这条上：
 * 换来了 640px 的射程、92px 的溅射和落地一片火，换来的是「可能白放一发」。
 *
 * 命中 / 撞墙 / 飞满射程的结算统一在 `projectile-runtime.ts`：溅射与火焰区域
 * 都由弹道原型决定，技能这边只负责「扔出去」。
 */
function missile(
  s: GameState, def: SkillDef, aim: { x: number; y: number }, damage: number,
): void {
  const p = s.player;
  if (def.projectile === undefined) return;
  // 落点钳到 reach 内：和火墙 / 落雷同一条「不能隔半张图丢」的规矩。
  let dx = aim.x - p.x;
  let dy = aim.y - p.y;
  const d = Math.sqrt((dx) * (dx) + (dy) * (dy)) || 1;
  if (d > def.reach) {
    dx = (dx / d) * def.reach;
    dy = (dy / d) * def.reach;
  }
  const spot = { x: p.x + dx, y: p.y + dy };
  const angle = atan2(dy, dx);
  // 方向型箭（日矢 / 月华穿云）：鼠标只指方向，飞满弹道表射程才消失；
  // 落点型（瘟疫毒箭铺池 / 月狩箭指定目标）仍钳到落点。
  const directional = def.id === 'sun_arrow' || def.id === 'moon_piercer';
  p.face = angle;
  p.castPose = Math.max(p.castPose, 0.24);
  fireProjectile(s, {
    owner: 'player',
    ownerId: p.id,
    projectileId: def.projectile,
    damage,
    from: { x: p.x, y: p.y },
    aim: spot,
    angle,
    // 「点哪炸哪」只对落点型生效；方向型不传，取 projectile.xlsx 的 range。
    aimRange: directional ? undefined : Math.sqrt((dx) * (dx) + (dy) * (dy)),
    sourceId: def.id,
  });
  spawnFx(s, fxKindFor(def.id, 'fire'), p.x, p.y, angle, 26, 0.35);
}

/** 落雷：读条结束后在光标处砸一片圆形（雷元素附着）。 */
function strike(s: GameState, def: SkillDef, aim: { x: number; y: number }, damage: number): void {
  const p = s.player;
  // 命中 / 爆点颜色按技能身份分：沧溟走水蓝，其余（含天火铸炉）保持原紫色零回归。
  const tint = def.id === 'ult_poseidon' || def.id === 'ult_aphrodite'
    ? '#60a5fa' : '#c084fc';
  let dx = aim.x - p.x;
  let dy = aim.y - p.y;
  const d = Math.sqrt((dx) * (dx) + (dy) * (dy)) || 1;
  if (d > def.reach) {
    dx = (dx / d) * def.reach;
    dy = (dy / d) * def.reach;
  }
  const x = p.x + dx;
  const y = p.y + dy;
  let hits = 0;
  for (let i = 0; i < s.skeletons.length; i += 1) {
    const sk = s.skeletons[i];
    if (sk === undefined || !sk.alive) continue;
    if (Math.sqrt((sk.x - x) * (sk.x - x) + (sk.y - y) * (sk.y - y)) > def.width) continue;
    hit(s, i, def, damage, { color: tint, knockback: 1.1 });
    spawnFx(s, 'impact', sk.x, sk.y, atan2(sk.y - y, sk.x - x), 30, 0.45);
    burst(s, sk.x, sk.y - 26, tint, 16, 220);
    hits += 1;
  }
  for (const foe of sortedPlayers(s)) {
    if (foe.id === p.id || foe.hp <= 0) continue;
    if (Math.sqrt((foe.x - x) * (foe.x - x) + (foe.y - y) * (foe.y - y)) > def.width) continue;
    hitPlayer(s, p, foe, def, damage, tint);
    spawnFx(s, 'impact', foe.x, foe.y, atan2(foe.y - y, foe.x - x), 30, 0.45);
    burst(s, foe.x, foe.y - 26, tint, 16, 220);
    hits += 1;
  }
  // 天火铸炉的落地冲击要「有余韵」：0.85s 时兑现段只有约 0.36s，读成闪一下就没了。
  // 拉到 1.8s 且把 hitAt 前移（见 skill-fx.ts 注册表），陨石下落段仍约 0.58s，
  // 砸地之后留 1.22s；其余 strike 技能保持 0.85s 零回归。
  // 沧溟两个终极也要 1.8s 余韵：0.85s 时专属形状只在兑现后一闪而过，
  // 被 1s 读条预警盖掉（2026-11-30 真机反馈「像天火铸炉」）。
  const shockLife = def.id === 'ult_hephaestus' || def.id === 'ult_poseidon'
    || def.id === 'ult_aphrodite' ? 1.8 : 0.85;
  spawnFx(s, fxKindFor(def.id, 'shock'), x, y, -Math.PI / 2, def.width, shockLife);
  if (hits === 0) say(s, `「${def.name}」落空了`);
}

/**
 * 怒海吞天：朝光标方向推出一条**长方形**大浪（不是扇形）。
 * 判定 `0 <= along <= reach` 且 `|side| <= width`，与预警 / fx 的长方形轮廓同源。
 * **伤害不再在起手这一帧一次性结算**：只生成共享 wave + 视觉 fx，
 * 由 updateWaves() 每 tick 按浪头 front 增量结算 —— 浪扫到谁才打谁。
 * 帧钟 `startedAt = s.t`，与 fx 的 `1 - life/max` 逐帧同源。
 */
function surge(s: GameState, def: SkillDef, aim: { x: number; y: number }, damage: number): void {
  const p = s.player;
  let ux = aim.x - p.x;
  let uy = aim.y - p.y;
  const d = Math.sqrt(ux * ux + uy * uy) || 1;
  ux /= d;
  uy /= d;
  const angle = atan2(uy, ux);
  s.waves.push({
    defId: def.id, ownerId: p.id,
    x: p.x, y: p.y, dirX: ux, dirY: uy,
    reach: def.reach, width: def.width, damage,
    // 万物霜寂冰锋：沿 300px 走廊推进 4s（设计 §4.2）；其余浪仍是 2.4s。
    max: def.id === 'ult_demeter' ? 4 : 2.4, startedAt: s.t, front: 0,
  });
  // 'bolt' 是走廊原语，重映射到 tideDeluge（长方形翻涌浪），不新增 SkillFxKind。
  // fx 寿命与 wave.max 同源，两者用同一个 surgeFront(reach, u) 推进。
  spawnFx(s, fxKindFor(def.id, 'bolt'), p.x, p.y, angle, def.reach, def.id === 'ult_demeter' ? 4 : 2.4);
}

/**
 * 每 tick 推进所有浪（全局只跑一次，挂在 stepAll 的共享系统里）。
 *
 * 只打 `along ∈ (上一帧 front, 当前 front]` 且 `|side| <= width` 的目标：
 * 浪头单调前进，每个目标只会被扫到一次，不需要「已命中集合」这种额外状态。
 * 目标按 sortedPlayers() / skeletons 固定顺序遍历，两端逐位一致。
 */
export function updateWaves(s: GameState): void {
  if (s.waves.length === 0) return;
  const alive: Wave[] = [];
  for (const wave of s.waves) {
    const def = skillDef(wave.defId);
    const owner = s.players.find((q) => q.id === wave.ownerId);
    if (def === null || owner === undefined) continue;
    const u = (s.t - wave.startedAt) / Math.max(0.001, wave.max);
    const front = surgeFront(wave.reach, u);
    // 怒海吞天 / 万物霜寂冰锋：命中额外挂 slow 2.5s。放在 hit()/hitPlayer()
    // 之后，顺序是「先附着、后减速」，slow 不会被冻结反应当场吃掉。
    // 冰锋是 0 落地直伤的推进场（表 damage=0），只推状态不重复扣血。
    const icefront = def.id === 'ult_demeter';
    // 霜刃命中也挂 slow 2.5s（沿用 bolt() 原有的减速口径）。
    const slowSource = def.id === 'ult_poseidon' || icefront || def.id === 'frost_dust'
      ? playerSource(def.id, def.name, owner.id) : undefined;
    if (front > wave.front) {
      const nx = -wave.dirY;
      const ny = wave.dirX;
      const inBand = (rx: number, ry: number): boolean => {
        const along = rx * wave.dirX + ry * wave.dirY;
        if (along <= wave.front || along > front) return false;
        return Math.abs(rx * nx + ry * ny) <= wave.width;
      };
      for (let i = 0; i < s.skeletons.length; i += 1) {
        const sk = s.skeletons[i];
        if (sk === undefined || !sk.alive) continue;
        if (!inBand(sk.x - wave.x, sk.y - wave.y)) continue;
        if (icefront && icePush(s, sk, wave.dirX, wave.dirY)) {
          // 撞墙 / 地形边缘：吃口径 B 同一份 breakdown 结果（用户 2026-12-12 A 口径）。
          // wave.damage 由 surge() 起手时写入并进 S / hash，两端同源，不走第二份数值。
          hit(s, i, def, wave.damage, { knockback: 0 }, owner);
        }
        if (!icefront) hit(s, i, def, wave.damage, {
          dirX: wave.dirX, dirY: wave.dirY, color: '#60a5fa', knockback: 1.4,
        }, owner);
        if (slowSource !== undefined && s.skeletons[i]?.alive === true) {
          applyStatus(s.skeletons[i]!, 'slow', { source: slowSource });
        }
        spawnFx(s, 'impact', sk.x, sk.y, atan2(wave.dirY, wave.dirX), 30, 0.45);
        burst(s, sk.x, sk.y - 26, '#60a5fa', 16, 220);
      }
      for (const foe of sortedPlayers(s)) {
        if (foe.id === owner.id || foe.hp <= 0) continue;
        if (!inBand(foe.x - wave.x, foe.y - wave.y)) continue;
        if (icefront && icePush(s, foe, wave.dirX, wave.dirY)) {
          hitPlayer(s, owner, foe, def, wave.damage, '#8be9fd');
        }
        if (!icefront) hitPlayer(s, owner, foe, def, wave.damage, '#60a5fa');
        if (slowSource !== undefined && foe.hp > 0) {
          applyStatus(foe, 'slow', { source: slowSource });
        }
        spawnFx(s, 'impact', foe.x, foe.y, atan2(wave.dirY, wave.dirX), 30, 0.45);
        burst(s, foe.x, foe.y - 26, '#60a5fa', 16, 220);
      }
    }
    wave.front = front;
    if (u < 1) alive.push(wave);
  }
  s.waves = alive;
}

/* ---------------------------------------------------------------- 霜序 2026-12-05
 * 依据：docs/design/skills-mechanics-redesign.md §4.2（重设计稿）
 *     + 本会话旋转技 v2 定稿 + docs/design/forgeax-霜序线技能美术规格.md
 * 全部是 S 层：spin 挂在玩家实体、walls / waves 在 GameState 顶层，均进 hash。
 * 判定用 dx*dx+dy*dy（不用三角函数），周期按逻辑 tick（不用 Date.now）。
 */
const SPIN_TICKS = 72;              // 24Hz × 3s
const SPIN_SEGMENT_TICKS = 12;      // 每 0.5s 一段，共 6 段
const SPIN_RADIUS = 120;
function spinRadius(): number { return skillDef('rend_formation')?.reach ?? SPIN_RADIUS; }
/** 冰锋推挤：沿浪方向推 8px；前方有霜墙则不位移，改由调用方结算撞墙伤。 */
function icePush(s: GameState, body: { x: number; y: number }, dx: number, dy: number): boolean {
  const nx = body.x + dx * 8;
  const ny = body.y + dy * 8;
  for (const w of s.walls) {
    const rx = nx - w.x;
    const ry = ny - w.y;
    if (Math.abs(rx * w.dirX + ry * w.dirY) > w.half + 12) continue;
    if (Math.abs(rx * -w.dirY + ry * w.dirX) <= w.thick + 12) return true;
  }
  body.x = nx;
  body.y = ny;
  return false;
}
const FROST_WALL_SECONDS = 4;
/** 跃砸：前 6 tick 原地起跳，后 6 tick 逐帧砸向落点（24Hz，共 0.5s）。 */
const VERDICT_RISE_TICKS = 6;
const VERDICT_SLAM_TICKS = 6;
const VERDICT_LEAP_TICKS = VERDICT_RISE_TICKS + VERDICT_SLAM_TICKS;

/**
 * 霜锋秘仪共享系统：每 tick 全局只跑一次，按 sortedPlayers() 固定顺序。
 * 起跳阶段 S 层坐标不动（V 层画高高跃起）；砸落阶段逐帧真实改 p.x/p.y，
 * 相机读的是逻辑坐标所以镜头自然跟随；到达落点才用显式 actor 结算伤害。
 */
export function updateVerdictLeap(s: GameState): void {
  for (const p of sortedPlayers(s)) {
    const leap = p.verdictLeap;
    if (leap === null) continue;
    leap.ticks -= 1;
    if (leap.ticks >= VERDICT_SLAM_TICKS) continue;
    if (leap.ticks > 0) {
      const t = (VERDICT_SLAM_TICKS - leap.ticks) / VERDICT_SLAM_TICKS;
      const nx = leap.fromX + (leap.toX - leap.fromX) * t;
      const ny = leap.fromY + (leap.toY - leap.fromY) * t;
      if (walkable(s.world, nx, ny)) { p.x = nx; p.y = ny; }
      continue;
    }
    p.verdictLeap = null;
    const def = skillDef('ult_dionysus');
    if (def === null) continue;
    const r2 = def.width * def.width;
    for (let i = 0; i < s.skeletons.length; i += 1) {
      const sk = s.skeletons[i];
      if (sk === undefined || !sk.alive) continue;
      const dx = sk.x - p.x;
      const dy = sk.y - p.y;
      if (dx * dx + dy * dy > r2) continue;
      hit(s, i, def, leap.damage, { knockback: 0.9 }, p);
    }
    for (const foe of sortedPlayers(s)) {
      if (foe.id === p.id || foe.hp <= 0) continue;
      const dx = foe.x - p.x;
      const dy = foe.y - p.y;
      if (dx * dx + dy * dy > r2) continue;
      hitPlayer(s, p, foe, def, leap.damage, '#8be9fd');
    }
    spawnFx(s, fxKindFor(def.id, 'shock'), p.x, p.y, -Math.PI / 2, def.width, 1.35);
    spawnFx(s, fxKindFor(def.id, 'fire'), p.x, p.y, p.face, 26, 0.35);
  }
}

/**
 * 霜序五技能按 id 接管结算，返回 true 表示已处理（不再跑旧 kind 的几何伤害）。
 *
 * 旋转技走口径 B 的「A 方案」：整技能加成只算一次、均摊到 6 段、逐段去尾取整，
 * 余数丢弃不补首段 —— 低属性下加成会被截成 0，这是用户 12-05 明确选定的口径。
 */
/** 双曜五技能按 id 接管结算；返回 true 表示不再跑旧 kind 的几何伤害。 */
function resolveApolloSkill(
  s: GameState, def: SkillDef, aim: { x: number; y: number }, damage: number,
): boolean {
  const p = s.player;
  // 月华穿云 / 瘟疫银箭 / 月狩穿云都走 missile() 的真飞行体：
  // 伤害跟着弹道走（弹道与伤害同源铁律），这里不再做一次性走廊结算。

  // ② 日轮疫雨：落点铺毒区 + 立即引爆全场带毒层目标 + 清空毒层。
  if (def.id === 'ult_apollo') {
    zone(s, def, aim, damage);
    const rule = combat_rule[0];
    const source = playerSource(def.id, def.name, p.id);
    for (let i = 0; i < s.skeletons.length; i += 1) {
      const sk = s.skeletons[i];
      if (sk === undefined || !sk.alive) continue;
      const st = statusOf(sk, 'poison');
      if (st === null) continue;
      damageSkeleton(s, i, Math.max(rule.detonate_min, st.stacks * rule.detonate_per_stack),
        { color: '#4ade80', knockback: 0, source });
      clearStatus(sk, 'poison');
    }
    for (const foe of sortedPlayers(s)) {
      if (foe.hp <= 0) continue;
      const st = statusOf(foe, 'poison');
      if (st === null) continue;
      damagePlayer(s, Math.max(rule.detonate_min, st.stacks * rule.detonate_per_stack),
        { color: '#4ade80', source }, foe);
      clearStatus(foe, 'poison');
    }
    return true;
  }
  return false;
}

const APOLLO_MARK_TICKS = 96;      // 24Hz × 4s
const APOLLO_REVEAL_TICKS = 72;   // 24Hz × 3s

/** 命中即高亮：同一目标只留一份、刷新时长，数组顺序两端一致。 */
function apolloReveal(s: GameState, code: string): void {
  const existing = s.apolloRevealed.find((r) => r.targetCode === code);
  if (existing !== undefined) { existing.ticks = APOLLO_REVEAL_TICKS; return; }
  s.apolloRevealed.push({ targetCode: code, ticks: APOLLO_REVEAL_TICKS });
}

/** 追猎标记共享系统：每 tick 全局只跑一次，按 apolloMarks 数组原序，两端一致。 */
export function updateApollo(s: GameState): void {
  s.apolloRevealed = s.apolloRevealed.filter((r) => { r.ticks -= 1; return r.ticks > 0; });
  if (s.apolloMarks.length === 0) return;
  const alive = [];
  for (const mark of s.apolloMarks) {
    mark.ticks -= 1;
    if (mark.ticks > 0) { alive.push(mark); continue; }
    const source = playerSource('ult_artemis', '月狩穿云', mark.ownerId);
    if (mark.targetCode.startsWith('sk:')) {
      const i = Number(mark.targetCode.slice(3));
      const sk = s.skeletons[i];
      if (sk !== undefined && sk.alive) {
        damageSkeleton(s, i, mark.damage, { color: '#4ade80', knockback: 0, source });
      }
    } else if (mark.targetCode.startsWith('p:')) {
      const foe = playerById(s, mark.targetCode.slice(2));
      if (foe !== null && foe.hp > 0) {
        damagePlayer(s, mark.damage, { color: '#4ade80', source }, foe);
      }
    }
  }
  s.apolloMarks = alive;
}

export { APOLLO_MARK_TICKS, APOLLO_REVEAL_TICKS };

function resolveDemeterSkill(
  s: GameState, def: SkillDef, aim: { x: number; y: number }, damage: number,
): boolean {
  const p = s.player;
  // 霜刃：按「弹道与伤害同源」铁律收口 —— 不再走 bolt() 一帧全走廊 hit()，
  // 改为生成共享 wave，由 updateWaves() 按 surgeFront(reach, u) 逐帧增量结算。
  // wave.width 取 bolt() 原本的走廊半宽 def.width + 18，判定形状零变化。
  if (def.id === 'frost_dust') {
    let dux = aim.x - p.x;
    let duy = aim.y - p.y;
    const dd = Math.sqrt(dux * dux + duy * duy) || 1;
    dux /= dd;
    duy /= dd;
    const dang = atan2(duy, dux);
    const dmax = 0.85;
    s.waves.push({
      defId: def.id, ownerId: p.id,
      x: p.x, y: p.y, dirX: dux, dirY: duy,
      reach: def.reach, width: def.width + 18, damage,
      max: dmax, startedAt: s.t, front: 0,
    });
    // 主 fx 与 wave 共用 max/u：fx 的 1-life/max == wave 的 (s.t-startedAt)/max。
    spawnFx(s, fxKindFor(def.id, 'bolt'), p.x, p.y, dang, def.reach, dmax);
    spawnFx(s, fxKindFor(def.id, 'frostMark'), p.x, p.y, dang, def.reach, 3.2);
    p.face = dang;
    return true;
  }
  if (def.id === 'rend_formation') {
    const bonus = damage - def.damage;
    p.spin = {
      ticks: SPIN_TICKS,
      segments: 0,
      damage: Math.trunc(def.damage + Math.trunc(bonus / 6)),
    };
    // 不 spawn 起手位置的长寿命 fx：旋转视觉全部由 drawDemeterLayers 读 p.spin
    // 现算（跟着角色移动），否则释放位置会留下一大片碎块 / 圆环残影。
    return true;
  }
  if (def.id === 'frost_field') {
    let ux = aim.x - p.x;
    let uy = aim.y - p.y;
    const d = Math.sqrt(ux * ux + uy * uy) || 1;
    ux /= d;
    uy /= d;
    const dist = Math.min(d, def.reach);
    const wx = p.x + ux * dist;
    const wy = p.y + uy * dist;
    s.walls.push({
      // 墙垂直于角色→光标方向（-uy, ux）：角色面对一整面墙，而不是沿朝向的一条线。
      // 判定（updateDemeter / icePush）与绘制（paint.ts）都读这对 dir，天然同源。
      ownerId: p.id, x: wx, y: wy, dirX: -uy, dirY: ux,
      half: Math.trunc(def.reach / 2), thick: Math.trunc(def.width / 2),
      life: FROST_WALL_SECONDS,
    });
    // 数组顺序必须两端一致（walls 进 SHARED_KEYS，emit 按数组原序）。
    s.walls.sort((a, b) => (
      a.ownerId < b.ownerId ? -1 : a.ownerId > b.ownerId ? 1 : (a.x - b.x) || (a.y - b.y)
    ));
    // 墙脚减速域直接复用既有 zone 机制（表 zone_radius=80 / zone_life=3）。
    zone(s, def, { x: wx, y: wy }, damage);
    return true;
  }
  if (def.id === 'ult_dionysus') {
    // 先高高跃起、再一下砸过去：S 层分帧位移由 updateVerdictLeap() 推进，
    // 落点到达才结算伤害（与「弹道与伤害同源」铁律一致）。钳位公式与 strike() 同源。
    const ddx = aim.x - p.x;
    const ddy = aim.y - p.y;
    const dd = Math.sqrt(ddx * ddx + ddy * ddy) || 1;
    const k = dd > def.reach ? def.reach / dd : 1;
    const tx = p.x + ddx * k;
    const ty = p.y + ddy * k;
    const spot = walkable(s.world, tx, ty) ? { x: tx, y: ty } : { x: p.x, y: p.y };
    p.verdictLeap = {
      fromX: p.x, fromY: p.y, toX: spot.x, toY: spot.y,
      ticks: VERDICT_LEAP_TICKS, damage,
    };
    return true;
  }
  return false;
}

/**
 * 霜序共享系统：每 tick 全局只跑一次（挂在 stepAll 的共享系统里）。
 * ① 旋转 6 段圆形结算；② 霜墙寿命与线段阻挡。
 * 目标一律按 sortedPlayers() / skeletons 下标固定顺序遍历，两端逐位一致。
 */
export function updateDemeter(s: GameState, dt: number): void {
  for (const p of sortedPlayers(s)) {
    const spin = p.spin;
    if (spin === null) continue;
    spin.ticks -= 1;
    if (spin.ticks % SPIN_SEGMENT_TICKS === 0) {
      const def = skillDef('rend_formation');
      if (def !== null) {
        const source = playerSource(def.id, def.name, p.id);
        const r2 = spinRadius() * spinRadius();
        for (let i = 0; i < s.skeletons.length; i += 1) {
          const sk = s.skeletons[i];
          if (sk === undefined || !sk.alive) continue;
          const dx = sk.x - p.x;
          const dy = sk.y - p.y;
          if (dx * dx + dy * dy > r2) continue;
          hit(s, i, def, spin.damage, { knockback: 0 }, p);
          // slow 必须在 hit() 之后单独挂：hit() 是「先 status、后元素」，
          // slow 同时是霜序附着，塞进 def.status 会被元素反应当场消耗。
          if (s.skeletons[i]?.alive === true) applyStatus(sk, 'slow', { source });
        }
        for (const foe of sortedPlayers(s)) {
          if (foe.id === p.id || foe.hp <= 0) continue;
          const dx = foe.x - p.x;
          const dy = foe.y - p.y;
          if (dx * dx + dy * dy > r2) continue;
          hitPlayer(s, p, foe, def, spin.damage, '#8be9fd');
          if (foe.hp > 0) applyStatus(foe, 'slow', { source });
        }
        spin.segments += 1;
        spawnFx(s, 'impact', p.x, p.y, p.face, 30, 0.3);
      }
    }
    if (spin.ticks <= 0) p.spin = null;
  }
  const aliveWalls: typeof s.walls = [];
  for (const w of s.walls) {
    w.life -= dt;
    if (w.life <= 0) continue;
    const nx = -w.dirY;
    const ny = w.dirX;
    /** 撞墙即沿法线推出，只钳坐标、不改速度、不叠状态（与 barriers 同口径）。 */
    const block = (body: { x: number; y: number }, radius: number): void => {
      const rx = body.x - w.x;
      const ry = body.y - w.y;
      const along = rx * w.dirX + ry * w.dirY;
      if (Math.abs(along) > w.half + radius) return;
      const side = rx * nx + ry * ny;
      const limit = w.thick + radius;
      if (Math.abs(side) >= limit) return;
      const push = (limit - Math.abs(side)) * (side >= 0 ? 1 : -1);
      body.x += nx * push;
      body.y += ny * push;
    };
    for (const p of sortedPlayers(s)) if (p.hp > 0) block(p, 12);
    for (let i = 0; i < s.skeletons.length; i += 1) {
      const sk = s.skeletons[i];
      if (sk !== undefined && sk.alive) block(sk, 10);
    }
    aliveWalls.push(w);
  }
  s.walls = aliveWalls;
}

/* ═══════════════════════════════════════════════════════════════════════════
 * 神行 `athena` 五技能（2026-12-05，设计稿 v2.4 §4.3「位置编辑」）
 *
 * 机制正本：docs/design/skills-mechanics-redesign.md §4.3；美术规格：
 * docs/design/forgeax-神行线技能美术规格.md。全部是 S 层判定，
 * 视觉只由 spawnFx() 记事件，判定不读 s.skillFx、不读本机身份。
 *
 * 帧同步纪律：范围一律 dx*dx+dy*dy；目标遍历按 skeletons 下标 + sortedPlayers
 * id 顺序；所有持续状态挂在 Player.athena（进 PLAYER_KEYS / hash），
 * 按 sortedPlayers 全体逐帧衰减；共享系统全局只跑一次。
 * ═══════════════════════════════════════════════════════════════════════════ */

const ATHENA_ANCHOR_TICKS = 72;      // 24Hz × 3s
const ATHENA_PHASE_TICKS = 72;       // 24Hz × 3s
const ATHENA_HASTE_TICKS = 36;       // 24Hz × 1.5s
const ATHENA_RIFT_KNOCKBACK = 90;
const ATHENA_CARRY_GAP = 24;
const ATHENA_VULNERABLE_SECONDS = 3;
const ATHENA_SLOW_SECONDS = 1;
const ATHENA_COLOR = '#a7f3d0';

/** 沿单位向量推一段距离：逐段 8px 步进 + 地形挡墙，与 sweep::pushTo 同口径。 */
function athenaPush(
  s: GameState, body: { x: number; y: number }, ux: number, uy: number,
  dist: number, isPlayer: boolean,
): void {
  let done = 0;
  while (done < dist) {
    const step = Math.min(8, dist - done);
    const nx = body.x + ux * step;
    const ny = body.y + uy * step;
    if (isPlayer ? !canStand(s.world, nx, ny) : !walkable(s.world, nx, ny)) break;
    body.x = nx;
    body.y = ny;
    done += step;
  }
}

/**
 * 半径内最近目标：怪按下标、玩家按 sortedPlayers 座位，距离平方最小者胜；
 * 距离完全相等时玩家优先（固定破平规则，两端一致，不依赖数组到达顺序）。
 */
function nearestAthenaTarget(
  s: GameState, p: Player, radius: number,
  origin: { x: number; y: number } = p,
): { kind: 'sk' | 'player'; index: number; x: number; y: number } | null {
  let best: { kind: 'sk' | 'player'; index: number; x: number; y: number } | null = null;
  let bestD2 = radius * radius;
  for (let i = 0; i < s.skeletons.length; i += 1) {
    const sk = s.skeletons[i];
    if (sk === undefined || !sk.alive) continue;
    const dx = sk.x - p.x;
    const dy = sk.y - p.y;
    const d2 = dx * dx + dy * dy;
    if (d2 > bestD2) continue;
    bestD2 = d2;
    best = { kind: 'sk', index: i, x: sk.x, y: sk.y };
  }
  const players = sortedPlayers(s);
  for (let i = 0; i < players.length; i += 1) {
    const foe = players[i];
    if (foe === undefined || foe.id === p.id || foe.hp <= 0) continue;
    const dx = foe.x - p.x;
    const dy = foe.y - p.y;
    const d2 = dx * dx + dy * dy;
    if (d2 > bestD2) continue;
    bestD2 = d2;
    best = { kind: 'player', index: i, x: foe.x, y: foe.y };
  }
  return best;
}

/** 神行五技能按 id 接管结算；返回 true 表示不再跑旧 kind 的几何伤害。 */
function resolveAthenaSkill(
  s: GameState, def: SkillDef, aim: { x: number; y: number }, damage: number,
): boolean {
  const p = s.player;
  if (def.id === 'quick_step') {
    // 起手记下起点锚点，位移交给既有 updateDash() 分帧推进；
    // 同键第二次按下在 beginSkill 里走「回程」，不扣蓝不进 CD。
    p.athena.anchor = { x: p.x, y: p.y, ticks: ATHENA_ANCHOR_TICKS };
    startDash(s, def, aim, damage);
    spawnFx(s, fxKindFor(def.id, 'dash'), p.x, p.y, p.face, def.reach, 0.35);
    return true;
  }
  if (def.id === 'tactical_wall') {
    // 风隙：以自身为圆心整圈震开 + 击退 90px；随后 3s 忽略单位碰撞 / 提速。
    const r = def.reach;
    const r2 = r * r;
    for (let i = 0; i < s.skeletons.length; i += 1) {
      const sk = s.skeletons[i];
      if (sk === undefined || !sk.alive) continue;
      const dx = sk.x - p.x;
      const dy = sk.y - p.y;
      const d2 = dx * dx + dy * dy;
      if (d2 > r2) continue;
      const len = Math.sqrt(d2) || 1;
      hit(s, i, def, damage, { dirX: dx / len, dirY: dy / len, color: ATHENA_COLOR, knockback: 0 }, p);
      if (sk.alive) athenaPush(s, sk, dx / len, dy / len, ATHENA_RIFT_KNOCKBACK, false);
    }
    for (const foe of sortedPlayers(s)) {
      if (foe.id === p.id || foe.hp <= 0) continue;
      const dx = foe.x - p.x;
      const dy = foe.y - p.y;
      const d2 = dx * dx + dy * dy;
      if (d2 > r2) continue;
      const len = Math.sqrt(d2) || 1;
      if (hitPlayer(s, p, foe, def, damage, ATHENA_COLOR)) {
        athenaPush(s, foe, dx / len, dy / len, ATHENA_RIFT_KNOCKBACK, true);
      }
    }
    p.athena.phaseTicks = ATHENA_PHASE_TICKS;
    spawnFx(s, fxKindFor(def.id, 'sweep'), p.x, p.y, p.face, r, 0.85);
    return true;
  }
  if (def.id === 'winged_step') {
    // 信使疾影：冲刺 + 只带第一个目标；落点放下并 slow 1s。
    let ux = aim.x - p.x;
    let uy = aim.y - p.y;
    const d = Math.sqrt(ux * ux + uy * uy) || 1;
    ux /= d;
    uy /= d;
    const target = nearestAthenaTarget(s, p, def.reach);
    p.athena.carry = target === null ? null : {
      kind: target.kind, index: target.index,
      travelled: 0, total: def.reach, ux, uy, damage,
    };
    startDash(s, def, aim, damage);
    spawnFx(s, fxKindFor(def.id, 'dash'), p.x, p.y, p.face, def.reach, 0.35);
    return true;
  }
  if (def.id === 'ult_athena') {
    // 神锋裁决：整圈扫 + 易伤 3s + 把圈内敌对目标统一推到 r 边界（摆成一圈）。
    // 自己站圆心不动；易伤不叠层数（applyStatus 只续时长，机制明确不叠层）。
    const r = def.reach;
    const source = playerSource(def.id, def.name, p.id);
    for (let i = 0; i < s.skeletons.length; i += 1) {
      const sk = s.skeletons[i];
      if (sk === undefined || !sk.alive) continue;
      const dx = sk.x - p.x;
      const dy = sk.y - p.y;
      const len = Math.sqrt(dx * dx + dy * dy) || 1;
      if (len > r) continue;
      hit(s, i, def, damage, { dirX: dx / len, dirY: dy / len, color: ATHENA_COLOR, knockback: 0 }, p);
      if (s.skeletons[i]?.alive === true) {
        applyStatus(sk, 'vulnerable', { duration: ATHENA_VULNERABLE_SECONDS, source });
      }
      if (sk.alive) athenaPush(s, sk, dx / len, dy / len, Math.max(0, r - len), false);
    }
    for (const foe of sortedPlayers(s)) {
      if (foe.id === p.id || foe.hp <= 0) continue;
      const dx = foe.x - p.x;
      const dy = foe.y - p.y;
      const len = Math.sqrt(dx * dx + dy * dy) || 1;
      if (len > r) continue;
      if (hitPlayer(s, p, foe, def, damage, ATHENA_COLOR)) {
        applyStatus(foe, 'vulnerable', { duration: ATHENA_VULNERABLE_SECONDS, source });
        athenaPush(s, foe, dx / len, dy / len, Math.max(0, r - len), true);
      }
    }
    spawnFx(s, fxKindFor(def.id, 'sweep'), p.x, p.y, p.face, r, 1.35);
    spawnFx(s, 'impact', p.x, p.y, p.face, r, 0.45);
    return true;
  }
  if (def.id === 'ult_hermes') {
    // 双蛇疾影：与选中目标交换位置（指向性，不画范围圈）；
    // 自身提速 1.5s、目标 slow 1s。两端按同一份排序选同一个人。
    // 指向性：aim 是选中的那个单位的位置，按 aim 就近取目标，不再「最近目标」。
    const target = nearestAthenaTarget(s, p, def.reach, aim);
    if (target === null) {
      say(s, `「${def.name}」范围内没有目标`);
      return true;
    }
    const subject = target.kind === 'sk'
      ? s.skeletons[target.index]
      : sortedPlayers(s)[target.index];
    if (subject === undefined) return true;
    if (canStand(s.world, target.x, target.y) && canStand(s.world, p.x, p.y)) {
      const px = p.x;
      const py = p.y;
      p.x = target.x;
      p.y = target.y;
      subject.x = px;
      subject.y = py;
    }
    p.athena.hasteTicks = ATHENA_HASTE_TICKS;
    applyStatus(subject, 'slow', {
      duration: ATHENA_SLOW_SECONDS,
      source: playerSource(def.id, def.name, p.id),
    });
    spawnFx(s, fxKindFor(def.id, 'dash'), p.x, p.y, p.face, def.reach, 0.6);
    return true;
  }
  return false;
}

/**
 * 神行共享系统：每 tick 全局只跑一次（stepAll 的重叠解算之后）。
 * 锚点 / 相位 / 提速逐帧衰减；托运目标摆在玩家身后，冲刺结束就放下 + slow。
 * 只遍历 sortedPlayers，绝不读 s.player 当本机身份。
 */
export function updateAthena(s: GameState, _dt: number): void {
  const players = sortedPlayers(s);
  const carryDef = skillDef('winged_step');
  for (const p of players) {
    const a = p.athena;
    if (a.anchor !== null) {
      a.anchor.ticks -= 1;
      if (a.anchor.ticks <= 0) a.anchor = null;
    }
    if (a.phaseTicks > 0) a.phaseTicks -= 1;
    if (a.hasteTicks > 0) a.hasteTicks -= 1;
    const c = a.carry;
    if (c === null) continue;
    const source = playerSource('winged_step', carryDef?.name ?? '信使疾影', p.id);
    if (c.kind === 'sk') {
      const sk = s.skeletons[c.index];
      if (sk === undefined || !sk.alive) { a.carry = null; continue; }
      if (p.dash !== null) {
        const nx = p.x - c.ux * ATHENA_CARRY_GAP;
        const ny = p.y - c.uy * ATHENA_CARRY_GAP;
        if (walkable(s.world, nx, ny)) { sk.x = nx; sk.y = ny; }
      } else {
        applyStatus(sk, 'slow', { duration: ATHENA_SLOW_SECONDS, source });
        a.carry = null;
      }
    } else {
      const foe = players[c.index];
      if (foe === undefined || foe.hp <= 0) { a.carry = null; continue; }
      if (p.dash !== null) {
        const nx = p.x - c.ux * ATHENA_CARRY_GAP;
        const ny = p.y - c.uy * ATHENA_CARRY_GAP;
        if (canStand(s.world, nx, ny)) { foe.x = nx; foe.y = ny; }
      } else {
        applyStatus(foe, 'slow', { duration: ATHENA_SLOW_SECONDS, source });
        a.carry = null;
      }
    }
  }
}

/** 边界钳制寿命（设计 §3.4：5 秒不能出圈）。 */
const CAGE_BARRIER_SECONDS = 5;
/** 牢笼 fx 在机制结束后留 0.25s 收尾淡出，保证「亮着」的部分覆盖整个 5s 钳制。 */
const CAGE_FX_FADE_SECONDS = 0.25;

/**
 * 海沫囚笼：落点**方形**判定 `max(|dx|,|dy|) <= width`。
 * 判定 / 读条预警 / 兑现 fx 三者统一成方框，不再出现「预警是圆、兑现是方」。
 *
 * **纯牢笼（设计 §3.4）**：落地 84 伤保留，但去掉 `root`、不挂湿身附着 /
 * debuff、不打断读条（`skill.xlsx::interrupt=0`）；命中时处于方框内的敌对目标
 * （玩家 + 怪）接下来 5 秒被钳制在边界内，圈内仍可移动 / 攻击 / 闪避 / 喝药。
 * 施法者自己不受影响、可自由进出。
 */
function cage(s: GameState, def: SkillDef, aim: { x: number; y: number }, damage: number): void {
  const p = s.player;
  let dx = aim.x - p.x;
  let dy = aim.y - p.y;
  const d = Math.sqrt(dx * dx + dy * dy) || 1;
  if (d > def.reach) {
    dx = (dx / d) * def.reach;
    dy = (dy / d) * def.reach;
  }
  const x = p.x + dx;
  const y = p.y + dy;
  let hits = 0;
  const targets: string[] = [];
  for (let i = 0; i < s.skeletons.length; i += 1) {
    const sk = s.skeletons[i];
    if (sk === undefined || !sk.alive) continue;
    if (Math.max(Math.abs(sk.x - x), Math.abs(sk.y - y)) > def.width) continue;
    hit(s, i, def, damage, { color: '#60a5fa', knockback: 0.6 }, p, false);
    targets.push(`sk:${i}`);
    spawnFx(s, 'impact', sk.x, sk.y, 0, 30, 0.45);
    hits += 1;
  }
  for (const foe of sortedPlayers(s)) {
    if (foe.id === p.id || foe.hp <= 0) continue;
    if (Math.max(Math.abs(foe.x - x), Math.abs(foe.y - y)) > def.width) continue;
    hitPlayer(s, p, foe, def, damage, '#60a5fa', false);
    targets.push(`p:${foe.id}`);
    spawnFx(s, 'impact', foe.x, foe.y, 0, 30, 0.45);
    hits += 1;
  }
  spawnBarrier(s, p.id, x, y, def.width, CAGE_BARRIER_SECONDS, targets);
  // 动画必须活到「画地为牢」结束（5s），不能 1.8s 就播完；多出的 0.25s 只用于收尾淡出。
  spawnFx(s, fxKindFor(def.id, 'shock'), x, y, -Math.PI / 2, def.width,
    CAGE_BARRIER_SECONDS + CAGE_FX_FADE_SECONDS);
  if (hits === 0) say(s, `「${def.name}」落空了`);
}

