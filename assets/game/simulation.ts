/**
 * Compatibility facade for the engine/render layer.
 *
 * Gameplay rules now live in `assets/combat/` (see `combat/CONTEXT.md`).
 * This file only re-exports the public surface so `game.pack.ts`, `paint.ts`,
 * tests and playthrough scripts keep a stable import path. New code should
 * import from the owning module directly.
 */

export { VIEW_W, VIEW_H, MINIMAP } from '../shared/constants.ts';
export type { Vec } from '../shared/constants.ts';
export {
  cameraFor, findPath, makeWorld, nearestWalkable, screenToWorld,
  worldToScreen, walkable, blocks, inBounds, lineOfSight,
} from '../combat/world.ts';
export type { ArenaMap, World } from '../combat/world.ts';

export {
  createState,
  reset,
  step,
  stepAll,
  updateView,
  EMPTY_STEP_INPUT,
  projection,
  deployRun,
  setArena,
  activeWeapon,
  syncWeaponSlots,
  NO_MODIFIERS,
  createModifiers,
  PLAYER_HP_MAX,
  CLICK_DRAG_PIXELS,
  DROP_LABEL_GAP,
  DROP_LABEL_H,
  DROP_LABEL_ROWS,
  DROP_LABEL_STEP,
  DROP_MODEL_RADIUS,
  DROP_MODEL_TOP,
  DROP_PILE_GAP,
  dropLabelAnchor,
  dropLabelName,
  dropLabelRect,
  dropFlightPose,
  makeDropFlight,
  DROP_FLIGHT_HEIGHT,
  DROP_FLIGHT_SECONDS,
  DROP_FLIGHT_STAGGER,
  dropQualityRank,
  MELEE_RANGE_BARE,
  MONSTER_SWING_TIME,
  PLAYER_SWING_TIME,
  STRIDE_PIXELS,
  RUN_SECONDS,
  PORTAL_GUIDE_SECONDS,
  PORTAL_STAGE_COUNT,
  PORTAL_RADIUS,
  PORTAL_USES,
  PORTAL_COUNT,
  runFinished,
  // 技能栏与法力（设计 8.2 / 8.3）：绘制层读技能定义与格子数。
  SKILLS,
  SKILL_SLOTS,
  PRE_EQUIPPED_SKILLS,
  PLAYER_MANA_MAX,
  PLAYER_ATTACK_CD,
  DASH_SPEED,
  PLAYER_DODGE_CD,
  POTION_COUNT,
  POTION_MANA,
  POTION_SECONDS,
  skillDef,
  skillReady,
  createSkillBar,
  // 状态与反应链（设计 8.4 / 8.5）：绘制层读状态定义画标记，读区域画地面效果。
  STATUS,
  ELEMENT_LABEL,
  // 耐久与消耗品（设计 5.2 / 7.4 / 8.3）：绘制层读耐久条与药瓶数。
  countConsumable,
  durabilityMaxOf,
  durabilityOf,
  maxDurability,
  POTION_HP_ID,
  POTION_MP_ID,
  POTION_HP_HEAL, POTION_HP_SECONDS,
  DOT_TICK_SECONDS,
  statusDef,
  statusSnapshot,
  lockedFlags,
  // 可破坏物（设计 10.5）：绘制层读定义画箱子与进度。
  destructibleDef,
  destructibleAtPoint,
  DESTRUCTIBLE_HALF_WIDTH,
  DESTRUCTIBLE_TOP,
  DESTRUCTIBLE_BOTTOM,
  SMASH_RANGE,
  // 分区（设计 11）：绘制层画区域名 / 大地图，验收读玩家所在区。
  zonesOf,
  zoneAt,
  zoneRect,
  zoneLinks,
  zoneIndexAt,
  // 视野（2026-11-18）：只报告性接口 —— 画遮罩与剔除视野外的实体。
  inSight,
  sightPolygon,
  visionRadiusOf,
  fogFieldFor,
  FOG_MAX_SHADE,
  FOG_TEXEL,
  // 弹道（2026-11-16）：绘制层画箭 / 火球，HUD 读弹药，验收读飞行体与计数。
  BODY_LIFT,
  PROJECTILES,
  activeAmmo,
  ammoCount,
  fireProjectile,
  needsAmmo,
  projectileProfile,
  projectileSnapshot,
  takeAmmo,
  updateProjectiles,
  weaponSpec,
} from '../combat/simulation.ts';
export type { ProjectileStats, ProjectileProfile } from '../combat/simulation.ts';
export type { RunLoadout } from '../meta/inventory.ts';
export {
  applyRunCommand, ensureItemCatalog, makeRunInventory, snapshotRun,
  weaponDamage,
} from '../combat/run-inventory.ts';
export type { RunCommand } from '../combat/run-inventory.ts';
export type {
  CombatModifiers,
  Drop,
  GameState,
  MoveMode,
  Particle,
  Player,
  Portal,
  RunKind,
  Skeleton,
  StepInput,
  Deployment,
  StatusHost,
  StatusId,
  StatusInstance,
  ElementId,
  ReactionId,
  Zone,
  DestructibleObj,
  SmashState,
  DestructibleDef,
  ArenaZone,
} from '../combat/simulation.ts';
