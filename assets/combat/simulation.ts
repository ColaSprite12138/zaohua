/**
 * Combat module facade: frame orchestration + the stable read projection.
 *
 * Everything here delegates to a subsystem. Keep `step()` free of gameplay
 * rules so a subsystem can be rewritten without touching the frame order.
 */

import { updateZeus } from './zeus.ts';
import { playerVisionRadius, updatePassives } from './passives.ts';
import { VIEW_H, VIEW_W } from '../shared/constants.ts';
import { dropAtPoint, hitTestEnemy, hitTestPlayer, retirePlayer } from './attack.ts';
import { weaponSpec } from './attack-spec.ts';
import { ammoCount, projectileSnapshot, updateProjectiles } from './projectile-runtime.ts';
import { resolveAttackOrder } from './ranged.ts';
import { activeStaff, energyOf, recoverStaffEnergy } from './staff-energy.ts';
import { updateSkeletons } from './enemies.ts';
import { setTarget, stopChase, tickDamagePops, tickParticles, tickToast } from './effects.ts';
import {
  applyDodge, classifyPointer, resolveBodyOverlap, walk,
} from './movement.ts';
import { createModifiers, NO_MODIFIERS, type CombatModifiers } from './modifiers.ts';
import { makeRng } from './loot.ts';
import { say } from './effects.ts';
import { applyRunCommand, makeRunInventory, takeRunItem, type RunCommand } from './run-inventory.ts';
import { updateExtraction, updatePortalSchedule, updateRunClock } from './extraction.ts';
import { burstEquipmentOnDeath, placePlayerDrop, spawnDeathDrop, type DeathDropPayload } from './death-drop.ts';
import { tickStatuses, updateBarriers, updateZones } from './reactions.ts';
import { statusSnapshot } from './status.ts';
import {
  tickDestructibles, updateDestructibles, destructibleDef, destructibleAtPoint,
} from './destructibles.ts';
import { zoneAt, zonesOf } from './zones.ts';
import { visionRadiusOf } from './sight.ts';
import {
  advanceCast, beginSkill, isWarningSkill, skillDef, skillReady, tickSkillFx, tickSkills, updateApollo, updateAthena, updateDemeter, updateVerdictLeap, updateWaves,
  updateDash,
} from './skills.ts';
import {
  advanceRepair, beginRepair, countConsumable, drinkPotion, healPotion, usePotionStack,
  POTION_HP_ID, POTION_MP_ID,
} from './consumables.ts';
import { activeWeaponBroken, durabilitySnapshot } from './durability.ts';
import type { RunLoadout } from '../meta/inventory.ts';
import {
  activeWeapon, applyStarMods, createState, dropLabelName, dropLabelRect, fallbackRunKey,
  PRE_EQUIPPED_SKILLS, reset, setArena,
  syncPlayerVitals, syncWeaponSlots, type GameState, type Player, type RunKind, type StepInput,
} from './state.ts';
import { playerById, runSpawnPoint, sortedPlayers, withPlayer } from './players.ts';
import { canCasterSeeTarget, canPlayerSee } from './visibility.ts';
import { checkCleared, layoutDrops, switchWeaponSlot, updateDrops } from './weapons.ts';
import { cameraFor, worldToScreen, type ArenaMap } from './world.ts';

/**
 * 当前武器需要的弹药：`id` + 背包里还剩几件。近战 / 空手返回 null。
 * HUD（`paint.ts`）与出手前检查（`ranged.ts`）读的是同一份计数。
 */
export function activeAmmo(s: GameState): { id: string; count: number } | null {
  const spec = weaponSpec(activeWeapon(s));
  if (spec.ammoId === undefined) return null;
  return { id: spec.ammoId, count: ammoCount(s, spec.ammoId) };
}

/**
 * 「这一帧什么都没按」：缺席者在 `I_all` 里那一格的值。
 *
 * **这是内存里的一个共享常量，不是一帧、也不是一个网络包**：没操作就不发包
 * （上行 `intent-filter.ts` 的定稿），这里只是把「没有新指令」表达成一个值，
 * 不分配、不进带宽、不改 tick、不进 history。
 *
 * 为什么必须有这个值：玩法进度不是输入直接产生的，而是挂在 `S` 上的持久意图
 * 靠每帧 `dt` 演化（`walk` / `smash.t` / `attackOrder` / `advanceCast` /
 * `updateExtraction`）。点击那一帧只写意图，之后几十个安静帧仍要模拟这个人；
 * 少了这一格 = 他整帧不演化 = 两端一致地砸不开箱子、走不到位、补刀不出手。
 *
 * v1「填空 = 永久分叉」只对帧**迟到**成立：那一版填空等于替对方编了一段没
 * 发生过的过去。v2 帧号与贴帧权收归服务器，迟到由 `sync-driver` 挡在 `F` 之外，
 * 缺席只剩「这一帧没操作」一种含义。
 */
export const EMPTY_STEP_INPUT: StepInput = {
  mouse: undefined,
  pointerDown: false,
  pointerHeld: false,
  pointerUp: false,
  dodge: false,
  switchWeapon: null,
  skill: null,
  potion: false,
  healPotion: false,
  extractChannel: false,
  giveUp: false,
  pointerOnHud: false,
  targetCode: 0,
  // 与 `toStepInput(emptyInputFrame())` 逐字段一致：两座位用例钉死这条，
  // 差一个字段就会让「缺席者」和「空输入」在两端算出不同的世界。
  runCmd: null,
};

/**
 * 一台客户端这一帧的完整输入表 `I_all(t)`：按玩家 id 索引，**全体玩家都在表里**。
 *
 * 表由 `net/assemble-inputs.ts::assembleInputs()` 在 `F` 之外按 `s.players` 展开；
 * `F` 只按 id 取值，不认识「本机 / 远端」，也不判断谁在表里。模拟集合锚定在
 * `S`（两端一致、进 hash），而不是「这一帧收到了谁」 —— 后者会被上行过滤、
 * 丢包、补帧与名单变化改变。
 */
export type PlayerInputs = ReadonlyMap<string, StepInput>;

/**
 * 随时间衰减的**按玩家**字段：全体玩家按 id 排序各推进一次。
 *
 * 2026-11-21 真机分叉根因：这里原来只写 `const p = s.player`，只推进本机。
 * 另一端看到的远端玩家 dodge / dodgeCd / attackFx / hurt / 技能 CD /
 * castPose / manaSurge 全部冻结 —— B 看到 A 一直挥刀，`classifyPointer` 又
 * 因为 `dodge > 0` 把 A 后续的点击全吞掉，于是「A 自己能动、B 看不到」。
 * 两端跑同一份源码却读到不同状态，等价于两套逻辑。
 *
 * `tickSkills()` 读的技能栏 / 法力 / 施法姿态是 `s.player` 的代理字段，
 * 所以必须先 `withPlayer()` 钉住迭代上下文。共享的技能特效与 toast 在循环外
 * **各跑一次**，不能每玩家各减一遍。
 */
function tickTimers(s: GameState, dt: number): void {
  for (const p of sortedPlayers(s)) {
    withPlayer(s, p, () => {
      p.invuln = Math.max(0, p.invuln - dt);
      p.dodge = Math.max(0, p.dodge - dt);
      p.dodgeCd = Math.max(0, p.dodgeCd - dt);
      p.attackCd = Math.max(0, p.attackCd - dt);
      p.attackFx = Math.max(0, p.attackFx - dt);
      p.hurt = Math.max(0, p.hurt - dt);
      // 「本帧可打断命中」只在当前帧有效：帧首清、帧中由 damagePlayer 置位、
      // 帧末由 advanceCast 读。若让它跨帧残留，玩家在窗口里重新起手会立刻被旧命中打断。
      p.castBreak = false;
      // 联机 PVP 阵亡结算时钟：同样按帧递减、对全体玩家各跑一次。
      // -1（未阵亡）和 0（已就绪）都不再动，所以归零那一刻两端完全一致。
      if (p.deathTimer > 0) p.deathTimer = Math.max(0, p.deathTimer - dt);
      // 法杖能量：按帧用 dt 恢复，遍历该玩家所有实例（离手的也回），
      // 显式传 p 而不是读 `s.player`，全体玩家各跑一次、两端同结论。
      recoverStaffEnergy(p, dt);
      // 技能冷却与蓝药药效：和别的计时器同一条时间轴。
      tickSkills(s, dt);
    });
  }
  tickSkillFx(s, dt);
  tickToast(s, dt);
}

/** Advance one frame. `dt` is seconds, already clamped by the caller. */
/**
 * 单个玩家的一帧。`s.player` 已由 `withPlayer()` 绑定成 `p`，全体玩家逐字
 * 跑同一段代码 —— 没有 `isMe` 分支，没有「本机才普攻 / 才放技能」。
 *
 * 判定层**不读** `s.camera`（那是本机座位的 V 层状态）：需要视图原点时
 * `classifyPointer()` 按当前迭代玩家的坐标现算，两端一致。帧结束后
 * `step()` 才把相机写成本机座位的视角，只给绘制与只读投影用。
 */
function updatePlayer(
  s: GameState,
  p: Player,
  input: StepInput,
  dt: number,
  modifiers: CombatModifiers,
): void {
  // **所有玩家跑同一套规则**。技能、药水、普攻、砸箱、读条、撤离都通过
  // `s.player` 的代理字段作用于当前迭代玩家；两端按 id 排序绑定，逐位相同。
  // 技能起手排在最前面：瞬发技能这一帧就结算，读条技能这一帧就把玩家钉住，
  // 所以下面的移动 / 攻击分支必须看到最新的 `s.cast`。
  if (input.potion === true) drinkPotion(s);
  if (input.healPotion === true) healPotion(s);
  if (input.skill !== undefined && input.skill !== null) {
    const entry = s.skillBar[input.skill];
    const def = entry ? skillDef(entry.id) : null;
    const code = input.targetCode ?? 0;
    if (def !== null && def.targeted) {
      // 指向性技能：对着空气（code=0）直接拒绝且不扣蓝 / 不进 CD；
      // 有目标则只把「A 朝 B 放技能」写进 S，由共享系统每逻辑帧推演到位。
      if (code !== 0 && p.hp > 0) {
        const pos = targetPosOf(s, code);
        // 视野之外的目标不接受指向性指令；与 `updateTargetedSkills` 的
        // 取消条件读同一份视野，且按当前迭代玩家 id 取，两端逐位一致。
        if (pos !== null && canPlayerSee(s, p.id, pos.x, pos.y)) {
          s.player.castTarget = { slot: input.skill, targetCode: code };
        }
      }
    } else {
      beginSkill(s, input.skill, input.mouse ?? null, modifiers);
    }
  }
  // 指向性技能：玩家**手动**移动 / 闪避就取消待发指令。
  // 被控不是玩家主动输入（由规则施加），不在这里取消；S 层自动追击的
  // setTarget 也不产生输入帧，所以不会自己把自己取消。
  if (s.player.castTarget !== null
      && (input.pointerDown || input.pointerUp || input.pointerHeld || input.dodge)) {
    s.player.castTarget = null;
  }
  // 1 / 2 only changes which slot is in use; it never moves items or attacks.
  if (input.switchWeapon !== undefined && input.switchWeapon !== null) {
    switchWeaponSlot(s, input.switchWeapon);
  }
  // 站桩：砸箱子 / 引导传送门 / 读条技能，都按当前玩家各判一份。
  // 天火铸炉是「落点预警」不是引导：`p.cast` 非 null 只用于两端同步画预警圈，
  // 不能当站桩条件。否则预警期间 classifyPointer / walk 全被跳过 →
  // 无法移动，闪避虽然设了 p.dodge 却没有位移（2026-11-30 真机实测事故）。
  const pinned = p.intent.smash !== null
    || (p.cast !== null && !isWarningSkill(p.cast.id))
    || p.channel !== null;
  // 冲锋进行中：位移由 `updateDash()` 接管，普通走位与普攻让位。
  const dashing = p.dash !== null;
  if (!pinned && !dashing) classifyPointer(s, input);
  applyDodge(s, input.dodge);
  /*
   * 维修引导排在 `classifyPointer` 之后（这一帧才有本帧的攻击意图）、
   * `resolveAttackOrder` 之前（打断优先于出手）：主动攻击 / 技能 / 闪避
   * 会在同一帧取消引导，不会既修好又打出去。作用于显式传入的 p，
   * 两端在 withPlayer 上下文里按同一份 S 推演。
   */
  advanceRepair(s, p, input, dt);
  /**
   * 出手判定排在 `walk()` **之前**（用户 2026-12-03）。
   *
   * 点击敌人那一帧 `classifyPointer` 先把走位目标设成对方坐标并点亮
   * `moveMode='point'`，旧顺序让 `walk` 先迈一小步，之后才轮到出手判定
   * 挥刀并清指令 —— 每点一次就前进一步，直到两个玩家模型完全重合。
   * 先判出手：已在射程内这一帧就出手并置 `idle`，不再位移；够不着时
   * `resolveAttackOrder` 自己 `setTarget` 追击，`walk` 同帧就能走。
   * 出手成功后 `clearAttackOrder()` 清掉指令，不再继续追。
   * `applyDodge` 仍在前面，闪避压制出手的老规矩不变。
   */
  if (!pinned && !dashing) resolveAttackOrder(s, modifiers);
  if (!pinned && !dashing) walk(s, dt);
  if (dashing) updateDash(s, dt, modifiers);
  // 可破坏物：走到就起手、站桩进度、挨打 / 闪避 / 走开就断。
  // 共享的残骸 / smashing 推进已拆到 `tickDestructibles()`，全局只跑一次。
  updateDestructibles(s, dt);
}

/**
 * 帧里的「物品序号」反查成 uid。
 *
 * 变长 uid 塞不进定长输入帧，所以上行时按 `[bag, equipped(非空), safe]`
 * 的顺序编成下标。两端背包在 PLAYER_KEYS / hash 里逐位一致，且命令只在
 * 服务器贴定的那一帧执行 ⇒ 同一序号在两端必然指向同一个物品。
 */
function runItemUid(run: GameState['runInventory'], index: number): string | null {
  if (index < 0 || index > 254) return null;
  const uids: string[] = [];
  for (const it of run.bag) uids.push(it.uid);
  for (const it of run.equipped) if (it !== null) uids.push(it.uid);
  for (const it of run.safe ?? []) uids.push(it.uid);
  return uids[index] ?? null;
}

/** 把帧里的命令还原成背包命令，作用于「当前按 id 迭代的那个玩家」。 */
function applyFrameRunCmd(s: GameState, p: Player, cmd: StepInput['runCmd']): void {
  if (cmd === null || cmd === undefined) return;
  const uid = cmd.item === 255 ? null : runItemUid(p.runInventory, cmd.item);
  /*
   * 拖出背包丢弃：同一帧在**这个发起者实体**上摘除物品并生成地面掉落物。
   * 落点只由 p.x/y 决定（`placePlayerDrop`），两端从同一份 S 算出同一件 Drop，
   * 与「本机是谁」无关；序号失效时两端一致地什么都不做。
   */
  if (cmd.action === 'drop' && uid !== null) {
    const item = takeRunItem(p.runInventory, uid);
    if (item !== null) placePlayerDrop(s, p, item);
    syncWeaponSlots(s);
    return;
  }
  /*
   * 维修道具拖到装备槽：`slot` 是目标槽，`item` 反查出的 uid 是那一叠锉刀。
   * 起手只是把 5 秒引导写进玩家实体（进 hash），**不扣道具、不改耐久**；
   * `beginRepair()` 的六种拒绝都免费，两端在同一份 S 上必然得到同一结论。
   */
  if (cmd.action === 'repair' && uid !== null) {
    // 拒绝时绝不能把已有的引导覆盖成 null（那等于用一条无效命令免费取消 5 秒）。
    const next = beginRepair(s, p, uid, cmd.slot);
    if (next !== null) p.repair = next;
    return;
  }
  /*
   * 局内点击红 / 蓝药「使用」（2026-12-10）：`uid` 由序号反查到的是**被点的那一叠**，
   * 两端在 withPlayer 上下文里对同一个玩家实体消耗同一件并起同一段回复计时。
   * 与 Z/X 的 `drinkPotion` / `healPotion` 共用 `consumables.ts::applyPotion`，
   * 满血 / 满蓝 / 回复中 / 不是药水都是免费拒绝（不扣那一叠）。
   */
  if (cmd.action === 'use' && uid !== null) {
    usePotionStack(s, p.runInventory, uid);
    return;
  }
  let rc: RunCommand | null = null;
  if (cmd.action === 'place' && uid !== null) {
    rc = { action: 'place', uid, container: cmd.container, col: cmd.col, row: cmd.row };
  } else if (cmd.action === 'equip' && uid !== null) {
    rc = { action: 'equip', uid, slot: cmd.slot };
  } else if (cmd.action === 'unequip') {
    rc = { action: 'unequip', slot: cmd.slot, container: cmd.container, col: cmd.col, row: cmd.row };
  } else if (cmd.action === 'active') {
    rc = { action: 'active', slot: cmd.slot === 1 ? 1 : 0 };
  }
  if (rc === null) return;   // 序号失效 / 物品已不在：两端一致地什么都不做
  applyRunCommand(p.runInventory, rc);
  // 装备槽变动要同步武器槽；在 withPlayer 上下文里 s.player 就是 p。
  syncWeaponSlots(s);
}

/**
 * 世界演算的唯一入口 `F`：`S(t+1) = F(S(t), I_all(t))`。
 *
 * `inputs` 是**已经展开完整**的一张表，由 `net/assemble-inputs.ts` 在 `F` 之外
 * 按 `s.players` 展开（缺席 = `EMPTY_STEP_INPUT`）。这里不认识「本机 / 远端」，
 * 不判断「谁在表里」，只按 `sortedPlayers(s)` 对全体玩家各跑一遍。
 *
 * 2026-11-22 的 PVP 分叉根因就是旧签名 `step(s, dt, 本机input, mods, 远端表)`：
 * 输入装配层知道「我是谁」，两端各自只保证本机座位被模拟。现在整张表由调用方
 * 原样交给 `F`，本机身份只留在 `updateView()`（V 层）与局外结算里。
 */
/** 目标编码 → 当前世界坐标；两端读同一份 S，结果逐位一致。 */
function targetPosOf(s: GameState, code: number): { x: number; y: number } | null {
  if (code > 0) {
    const sk = s.skeletons[code - 1];
    return sk === undefined || !sk.alive ? null : { x: sk.x, y: sk.y };
  }
  if (code < 0) {
    const p = sortedPlayers(s)[-code - 1];
    return p === undefined || p.hp <= 0 ? null : { x: p.x, y: p.y };
  }
  return null;
}

/**
 * 指向性技能的共享推演：每个逻辑帧全局一次、按 id 排序。
 *
 * 起手那一帧把「A 朝目标 B 释放技能」写进 `Player.castTarget`（S 层、进 hash）；
 * 之后无论目标怎么移动，这里都按**当前坐标**重设走位意图，直到进射程才走
 * 正常 `beginSkill`（扣蓝 / CD / 读条）。两端同一份 S + 同一份 F ⇒ 同一 tick
 * 判到位；期间的每个安静帧都不需要上行包。
 */
function updateTargetedSkills(s: GameState, mods: CombatModifiers): void {
  for (const p of sortedPlayers(s)) {
    const ct = p.castTarget;
    if (ct === null) continue;
    // Player.skillBar 才是当前迭代玩家的技能栏；GameState.skillBar 是 s.player
    // 的代理，在这里读会指向本机座位（两端不同 ⇒ 分叉）。
    const entry = p.skillBar[ct.slot];
    const def = entry ? skillDef(entry.id) : null;
    // 目标死亡 / 消失由 targetPosOf 的 alive / hp 判定负责。
    const pos = targetPosOf(s, ct.targetCode);
    // 取消条件（用户 12-02 定稿）：目标死亡、目标出施法者视野。
    // **被控制不取消**、**不加超时**。视野用当前逻辑帧的瞬时几何可见性，
    // 四端按 S 里同一份施法者视野算，结论逐位一致。
    if (def === null || pos === null || p.hp <= 0
        || !canCasterSeeTarget(s, p.id, pos.x, pos.y)) {
      p.castTarget = null;
      // 取消（目标死亡 / 离场 / 施法者阵亡 / 失去视野）必须连追击意图一起清：
      // 只清 castTarget 的话，残留的「最后一次可见落点」会让 walk() 继续
      // 把人带到目标消失的位置（用户 2026-12-03）。
      withPlayer(s, p, () => { stopChase(s, p); });
      continue;
    }
    const dx = pos.x - p.x;
    const dy = pos.y - p.y;
    const d = Math.sqrt(dx * dx + dy * dy);
    if (d <= def.reach - 8) {
      p.castTarget = null;
      withPlayer(s, p, () => {
        // 先停走位再起手：技能放出去的那一刻起不再朝目标多走一步。
        // stopChase 在 beginSkill 之前，技能自己要设的位移（冲锋等）仍有效。
        stopChase(s, p);
        beginSkill(s, ct.slot, pos, s.online ? createModifiers(p.starNodes) : mods);
      });
    } else {
      withPlayer(s, p, () => {
        setTarget(s, pos.x, pos.y);
        // setTarget 只更新落点与 A* path，walk() 还要求 moveMode !== 'idle'；
        // 每帧重新点亮，目标移动时走位才不会停在原地。
        p.intent.moveMode = 'point';
      });
    }
  }
}

export function stepAll(
  s: GameState,
  dt: number,
  inputs: PlayerInputs,
  modifiers: CombatModifiers = NO_MODIFIERS,
): void {
  // 已结算的一局完全冻结：撤离 / 超时和阵亡一样，不再走时间、不再挨打。
  if (s.gameOver || s.extracted || s.timedOut) {
    // Nothing below can be clicked any more: drop the sword cursor / hover ring.
    s.hoverEnemy = null;
    // 一局结束了就不该再有读条在走（阵亡时可能正读到一半）。
    // 全体玩家都清，别只清 `s.player`（那是本机）。
    for (const p of sortedPlayers(s)) p.cast = null;
    return;
  }

  s.t += dt;
  tickTimers(s, dt);
  // 单局骨架：倒计时 / 阶段推进。本帧之后的所有系统读的都是这一份时间。
  updateRunClock(s, dt);
  // 撤离门分档开放（共享系统，全局一次；读刚更新的 `runSeconds`）。
  updatePortalSchedule(s);
  /**
   * 超时 = 在场所有人同时结束（用户 2026-12-04）：联机 PVP 里每个人的
   * 装备栏 + 背包当场爆成地上的掉落，保险格仍按 `splitOnDeath()` 回家。
   * 只结算本机是不行的 —— `drops` 进 hash，漏一个人两端当场分叉。
   * 单机 PVE 不在这里生成共享掉落：副本走局末 `deathDrop` 遗物（下次
   * 进本可捡回一次）、主线整份带回，两条链路保持隔离。
   * 下一帧 `stepAll` 会在帧首因 `s.timedOut` 直接返回，所以这里只跑一次；
   * `burstEquipmentOnDeath()` 本身也可重入（爆过之后 `lost` 为空）。
   */
  if (s.timedOut && s.online && s.runKind === 'pvpve') {
    for (const p of sortedPlayers(s)) {
      if (p.hp <= 0) continue;
      burstEquipmentOnDeath(s, p);
      p.hp = 0;
      // 0 = 本机 V 层立刻弹结算面板，等玩家点「返回大厅」才算离开战斗。
      p.deathTimer = 0;
    }
  }
  // 共享的可破坏物表现（残骸倒计时 / `smashing` 复位）**全局只跑一次**。
  // 以前它塞在 `updatePlayer()` 里，N 个玩家就多减 N 次 rubble、把
  // `smashing` 反复清掉；两端人数一变，进度立刻分叉。
  tickDestructibles(s, dt);

  // 每个玩家各跑一遍自己的这一帧，**按 id 排序**。
  // 顺序必须在两端一致：同一帧两个人砸同一个箱子 / 抢同一件掉落时，
  // 谁先结算决定结果，而 `players` 的数组顺序来自网络到达顺序。
  for (const p of sortedPlayers(s)) {
    // 倒下的人不再行动：远端玩家阵亡后不该继续挥刀 / 走位。
    if (p.hp <= 0) continue;
    // `assembleInputs` 已按 `s.players` 展开完整表（缺席 = 空输入）；
    // 这里的 `?? EMPTY` 只是防御调用方漏装配，**不是按本机分流**。
    // 绝不 `undefined → continue`：跳过整帧会冻住砸箱 / 冷却 / 走位。
    const pi = inputs.get(p.id) ?? EMPTY_STEP_INPUT;
    /*
     * 联机：乘区按**当前迭代的玩家实体**现算，节点来自云端下发的每座位快照，
     * 两端对同一个人拿到同一份 ⇒ 不会再出现「A 端用 A 的星图算 A 的技能、
     * B 端用 B 的星图算同一个技能」。
     * 单机 / 夹具仍沿用调用方传入的乘区：单测用第 4 个参数验证倍率，
     * 这条兼容路径不进联机演算。
     */
    const pMods = s.online ? createModifiers(p.starNodes) : modifiers;
    withPlayer(s, p, () => {
      // 局内背包命令必须排在 updatePlayer 之前、且在这一帧的 withPlayer 上下文里：
      // 命令来自服务器贴定的帧表，两端同帧、按同一个玩家实体执行，
      // 不再由任何客户端本地直接改 runInventory。
      applyFrameRunCmd(s, p, pi.runCmd);
      /**
       * 「放弃比赛」来自服务器贴定的输入帧：两端在同一逻辑帧对同一个
       * 玩家实体爆装并标记离场，绝不能由本机直接切大厅。
       * 单机同样走这条 —— 局末 `settleOnDeath()` 会按关卡规则处理
       * （副本留遗物、主线整份带回），不再走旧的 `abort` 丢弃链路。
       */
      if (pi.giveUp === true) {
        retirePlayer(s, p);
        return;
      }
      updatePlayer(s, p, pi, dt, pMods);
    });
  }

  updateSkeletons(s, dt);
  // 弹道：怪与玩家在这一帧都可能刚出手，所以推进排在两边都动完之后。
  // 命中会在 `damageSkeleton` / `damagePlayer` 里结算（含击杀、掉落、阵亡）。
  updateProjectiles(s, dt);
  // 向前推进的浪：与弹道同属「两边都动完之后」的共享系统，全局只跑一次。
  // 浪头 front 与视觉 fx 共用 surgeFront(reach, u)，伤害只落在刚被扫过的区间。
  updateWaves(s);
  // 霜序旋转段结算 / 霜墙阻挡：与浪同属「两边都动完之后」的共享系统，全局只跑一次。
  updateDemeter(s, dt);
  // 霜锋秘仪跃砸：起跳 → S 层逐帧砸向落点 → 到达才结算，全局只跑一次。
  updateVerdictLeap(s);
  // 双曜追猎标记：4s 到期落下 40 伤，全局只跑一次。
  updateApollo(s);
  // 天威印记 / 雷场：与浪同属「两边都动完之后」的共享系统，全局只跑一次。
  updateZeus(s, dt);
  // Nobody may stand inside anybody. Runs after both sides moved AND after
  // swing knockback, so a hit never leaves two bodies fused.
  resolveBodyOverlap(s);
  // 神行：锚点 / 相位 / 提速逐帧衰减；托运目标在重叠解算之后摆到玩家身后，
  // 否则这一帧会被 separate() 推开，看上去不像「带着一起走」。全局只跑一次。
  updateAthena(s, dt);
  // 指向性技能：放在**所有玩家移动之后**，用当前逻辑帧的最终位置算视野 / 射程。
  // 共享系统全局只跑一次、按 id 排序；安静帧靠 S 层 castTarget 推演，不再上行包。
  updateTargetedSkills(s, modifiers);
  // 海沫囚笼的边界钳制：两边都动完、也解完单位重叠之后再把越界目标钳回方框，
  // 否则这一帧会留一个「先越界再拉回」的位置抖动。全局只跑一次。
  updateBarriers(s, dt);
  // 地面区域先给圈内续状态（会触发反应、可能当场打死人），再统一跑 DOT 与过期。
  // 顺序反了会让「刚踩进火里」晚一帧才点燃，截图与断言都读不到。
  updateZones(s, dt);
  tickStatuses(s, dt);
  // 铭刻：叠潮叠层衰减 / 润泽脱战窗口 / 醉眼按目标冷却，共享系统全局只跑一次。
  // 排在所有命中与区域结算之后，本帧 onDirectHit 叠的层不会立刻被扣掉。
  updatePassives(s, dt);
  updateDrops(s, dt);
  // Piles fan out AFTER collection resolved, so every frame paints (and every
  // click tests) the same quality-ranked column.
  layoutDrops(s);
  checkCleared(s);
  // 撤离放在受击之后：同一帧挨打就立刻打断引导，不能靠「先抽完进度」蒙过去。
  // 读条中按 E 不生效：两套「站桩」不能并行，先把这一发读完再引导。
  // 读条与撤离也必须按玩家各跑一遍：只推进「我」的 cast，远端玩家在两端
  // 都读不完条。顺序仍按 id 排序，且与上面受击的先后顺序无关（受击在
  // updateSkeletons 里已经写进各自的 `hurt`）。
  for (const p of sortedPlayers(s)) {
    if (p.hp <= 0) continue;
    // 同上：缺席 = 空输入，读条 / 撤离也必须对全体玩家对称推进。
    const pi = inputs.get(p.id) ?? EMPTY_STEP_INPUT;
    withPlayer(s, p, () => {
      updateExtraction(s, dt, pi.extractChannel === true && p.cast === null);
      // 读条结束那一刻的技能结算同样按该玩家的星图乘区，不能用全局那份。
      advanceCast(s, dt, s.online ? createModifiers(p.starNodes) : modifiers);
    });
  }
  /**
   * 上限收敛：帧末的共享系统，按 id 排序对**全体**玩家各跑一次（含倒下的人）。
   * 排在所有会改「生效穿戴」的系统之后，所以一条链路覆盖三种同源变化：
   * 服务器贴定的 equip/unequip/active 命令帧（`applyFrameRunCmd`）、
   * 拾取时武器自动进空武器槽（`updateDrops → collectDrop`）、
   * 装备耐久打到 0 或修好后失效/恢复（`attributePointsFrom::usableGear`）。
   * maxHp / maxMana / hp / mana 都进 hash，两端在同一帧末读同一份 S 现算，
   * 没有本机特权、也不需要额外的网络命令；当前血蓝按比例缩放，见 state.ts。
   */
  for (const p of sortedPlayers(s)) syncPlayerVitals(p);
  tickParticles(s, dt);
  // 跳字与粒子同一条时间轴：纯表现，不进 hash、不进对账。
  tickDamagePops(s, dt);
}

/**
 * V 层：用**本机自由指针**重算悬停目标。**不进帧、不进 hash、不参与任何判定**。
 *
 * 指针必须由渲染帧直接传进来，绝不能读服务器贴定帧里本机那一格输入：
 * `intent-filter.ts` 规定「没操作就不发意图」，安静 tick 上那一格是
 * `EMPTY_STEP_INPUT.mouse === undefined`。拿它算 hover 就会在鼠标静静停在怪
 * 身上时把剑光标刷回默认箭头，有输入时又变回来 —— 真机录屏里的「剑 ↔ 白
 * 鼠标来回跳、最后停在白鼠标」正是这条链路。
 *
 * 优先级与 `movement.ts` 的点击判定一致：掉落名牌 > 可破坏物 > 对方玩家 > 怪。
 * 返回「这一下点下去会不会打 / 会不会砸」，供主窗口切攻击光标；掉落名牌
 * 保持默认光标（点下去是拾取，不是攻击）。
 *
 * `hoverFoeId` 同时记下悬停到的对方玩家：玩家不在 `skeletons` 里，
 * `hoverEnemy` 报不出「人」，指向性技能需要一个 V 层目标才能编码。
 */
export function refreshHover(
  s: GameState,
  pointer: { readonly x: number; readonly y: number } | undefined,
  noHover: boolean,
): boolean {
  if (s.gameOver || s.extracted || s.timedOut || s.cleared
    || noHover || pointer === undefined) {
    s.hoverDrop = null;
    s.hoverDestructible = null;
    s.hoverEnemy = null;
    s.hoverFoeId = null;
    return false;
  }
  const { x, y } = pointer;
  // view-only: 悬停 / 光标只报本机视线之内的东西 —— 视野外没有剑光标、
  // 没有悬停环，指向性技能也拿不到那个目标编码。判定层 `classifyPointer`
  // 用同一份 `canPlayerSee` 挡指令，所以「看得见才下攻击命令」两端一致。
  // 名牌例外与判定层同源：它可能浮在墙 / 虚空 / 地图外，命中后按**掉落落点**
  // 判可见，让「看得到名牌」与「点得下去」不打架。
  const visible = canPlayerSee(s, s.me, x, y); // view-only: 光标 / 悬停反馈只按本机座位算
  const plate = dropAtPoint(s, x, y);
  // view-only: 名牌命中后的可见性同样只驱动本机光标，不进 F / hash
  const drop = plate !== null && canPlayerSee(s, s.me, plate.x, plate.y)
    ? plate : null;
  s.hoverDrop = drop === null ? null : drop.uid;
  // 可破坏物的点击盒是精确矩形，先于怪的 46px 容错判（点箱子=砸，不是砍怪）。
  const crate = plate === null && visible ? destructibleAtPoint(s, x, y) : null;
  s.hoverDestructible = crate === null ? null : crate.uid;
  const foe = plate === null && crate === null && visible
    ? hitTestPlayer(s, x, y, s.me) // view-only: 本机座位只用于排除自己、决定光标，不参与世界演算
    : null;
  s.hoverFoeId = foe === null ? null : foe.id;
  s.hoverEnemy = plate === null && crate === null && foe === null && visible
    ? hitTestEnemy(s, x, y)
    : null;
  return crate !== null || foe !== null || s.hoverEnemy !== null;
}

/**
 * V 层：逻辑步之后的悬停反馈 + 相机。**不进帧、不进 hash、不参与任何判定**。
 *
 * 这里明确允许读「本机」—— 血条、UI 面板、死亡结算提示本来就该各随本机座位。
 * 关键是它写在 `stepAll()` 之外：`F` 里没有任何本机身份，调用方演算完再单独调。
 * 联机时 `viewInput` 取服务器贴定帧里本机那一格，**只是逻辑步内的兜底**；
 * 渲染帧还会用本机自由指针再调一次 `refreshHover()`，那次才是光标权威值。
 */
export function updateView(s: GameState, viewInput: StepInput): void {
  // 与 `stepAll()` 的冻结分支保持一致：一局结束后不再画指针环、不再动相机。
  if (s.gameOver || s.extracted || s.timedOut) {
    refreshHover(s, undefined, true);
    return;
  }
  // Hover feedback LAST: it must describe the frame that is about to be
  // painted, using the very same hit test a click would use. Loot's name plate
  // wins the pointer over an enemy standing on the same spot -- that is what
  // turns the sword cursor back into the move cursor and promises a pickup.
  refreshHover(s, viewInput.mouse, s.cleared || viewInput.pointerOnHud === true);
  // Camera is the single authority for input and painting. Updating it AFTER
  // movement keeps this frame's screen->world conversion (done by the engine
  // before step) consistent with what paint() will draw.
  // view-only: 这里写的是**本机座位的 V 层视角**，只给绘制与只读投影用，
  // 判定层不读它、它不进输入帧、不进全状态 hash。两端各自跟随自己座位。
  s.camera = cameraFor(s.world, s.player.x, s.player.y);
}

/**
 * 单机 / PVE / 单测入口：把单条输入装成一张完整表，再走同一个 `F`。
 *
 * 纯 PVE 里 `s.players = [p0]`，这张单元素表与联机按 `s.players` 展开的表
 * 结构完全相同 —— 两条通路共用一份世界演算，差别只是表从哪来。
 */
export function step(
  s: GameState,
  dt: number,
  input: StepInput,
  modifiers: CombatModifiers = NO_MODIFIERS,
): void {
  stepAll(s, dt, new Map([[s.player.id, input]]), modifiers);
  updateView(s, input);
}

/**
 * Deploy a run. The main window hands over its ENTIRE bag + equipment as a
 * structured-cloned `RunLoadout`; the Worker builds its own InventoryState
 * from it. Nothing is "borrowed" and nothing is shared by reference.
 *
 * Monster population is owned solely by the active map's LDtk entity layer.
 * The engine calls `setArena(state, arena)` before this to select the playable
 * LDtk map; there is NO count field anywhere in the deployment protocol.
 */
export interface Deployment {
  readonly seed?: number;
  /**
   * 本局掉落 uid 的 key（2026-12-26）：PVP 由 relay 随开局下发，PVE 由壳层在
   * 出征时生成。进 `SHARED_KEYS` hash，两端必须是同一个值；缺省按 seed 派生。
   */
  readonly runKey?: string;
  readonly loadout?: RunLoadout;
  /**
   * 关卡类型。缺省 `story`：自动验收夹具与旧链路都是「清怪即通关」。
   * 正式出征（壳层）发 `pvpve` —— 必须从传送门撤离才算带走战利品。
   */
  readonly kind?: RunKind;
  /**
   * 星图快照（设计 6.2 / 6.4）：**局内不能改 build**，所以整局只在 deploy
   * 时收到这一份。`skills` 是点亮的主动技能（点亮顺序＝技能栏顺序），
   * `nodes` 是点亮的节点 id，由 `modifiers.ts` 解释成乘区。
   * 缺省 = 夹具兜底（`PRE_EQUIPPED_SKILLS` + 无乘区）。
   */
  readonly stars?: {
    readonly skills?: readonly string[];
    readonly nodes?: readonly string[];
  };
  /**
   * 上一局阵亡遗落在副本里的东西（设计 4）。只有 `dungeon` 会产出它；
   * 摆点规则在 `combat/death-drop.ts`，这里只负责转发。
   */
  readonly deathDrop?: DeathDropPayload;
}

const EMPTY_LOADOUT: RunLoadout = {
  bag: [],
  equipped: [null, null, null, null, null, null, null, null, null, null],
  activeWeaponSlot: 0,
};

export function deployRun(s: GameState, config: Deployment = {}): void {
  s.runSeed = config.seed ?? s.runSeed;
  s.rng = makeRng(s.runSeed);
  s.runKind = config.kind ?? 'story';
  // 本局唯一的掉落 key：每次出征都要重写（不能沿用上一局的值），缺省按种子派生，
  // 同种子的两端仍然拿到同一个 key。
  const key = typeof config.runKey === 'string' ? config.runKey.trim() : '';
  s.runKey = key ? key.slice(0, 48) : fallbackRunKey(s.runSeed);
  // 星图技能先落到 state 上，`reset()` 重建技能栏时读它 —— 重开一局也不会
  // 把玩家的配置换回夹具兜底表。没点技能就是空手（设计 6.2）。
  s.starSkills = config.stars?.skills ? [...config.stars.skills] : PRE_EQUIPPED_SKILLS;
  s.runInventory = makeRunInventory(config.loadout ?? EMPTY_LOADOUT);
  // 出生基点必须在 reset() 之前定：reset 把全体玩家摆回这个点。
  s.spawnBase = runSpawnPoint(s.map, s.runSeed);
  reset(s);
  // 出征是「一张干净的新图」：`reset()` 会保留尸体遗物（R 重开要用），这里才清空。
  // 清空之后 uid 序号也归零：两端从同一份开局状态出发，第一件掉落必然同名。
  s.drops.length = 0;
  s.dropSeq = 0;
  spawnDeathDrop(s, config.deathDrop);
  // 乘区在 reset 之后落：reset 会把 hp 拉回 maxHp，而 maxHp 这里才被星图改写。
  // 节点列表同时写进玩家实体（进 hash）：联机每帧演算按该实体现算乘区，
  // 不再用「每台机器一份全局乘区」。联机时这份来自云端下发的自己那份快照。
  const nodes = [...(config.stars?.nodes ?? [])];
  s.starNodes = nodes;
  applyStarMods(s, createModifiers(nodes));
  const armed = s.weaponSlots.filter((w) => w !== null).length;
  const carried = s.runInventory.bag.length
    + s.runInventory.equipped.filter((it) => it !== null).length;
  const mode = s.runKind === 'pvpve' ? '搜打撤' : s.runKind === 'dungeon' ? '副本' : '主线';
  // 只有主线给「该干什么」的指引；副本与搜打撤默认玩家知道要撤离，不弹任务提示。
  const hint = s.runKind === 'story' ? ' · 找传送门撤离' : '';
  say(s, armed > 0
    ? `${mode} · 带入 ${carried} 件物品（${armed} 件武器）${hint}`
    : `${mode} · 徒手，带入 ${carried} 件物品${hint}`);
}

/**
 * Stable read projection consumed by the playthrough assertions.
 *
 * `player` / `skeletons` / `dropAt` / `target` stay SCREEN-normalised
 * (world - camera, then / VIEW_W, / VIEW_H). The acceptance fixture is exactly
 * one viewport big, so its camera is (0,0) and those numbers are unchanged
 * from the legacy one-screen arena. World-space facts are exposed separately
 * in `worldPlayer` / `camera` / `map` for the new map-runtime assertions.
 */
export function projection(s: GameState) {
  const first = s.drops[0];
  // view-only: 只读观察投影把世界坐标换算成本机屏幕坐标；`camera` 是 V 层，
  // 各随本机座位，不进帧、不进 S 对账。
  const cam = s.camera;
  const scr = (x: number, y: number) => worldToScreen(cam, x, y);
  const dropScreen = first ? scr(first.x, first.y) : null;
  // Centre of the first name plate. Only in-flight drops have no plate, so the
  // acceptance script must click one that has already landed.
  const labelled = s.drops.find((drop) => dropLabelRect(drop) !== null);
  const labelRect = labelled ? dropLabelRect(labelled) : null;
  const labelScreen = labelRect ? scr(labelRect.x + labelRect.w / 2, labelRect.y + labelRect.h / 2) : null;
  const playerScreen = scr(s.player.x, s.player.y);
  const targetScreen = scr(s.target.x, s.target.y);
  return {
    hp: s.hp,
    maxHp: s.maxHp,
    kills: s.kills,
    /** 本局累计经验（结算交给壳层）；升级由 `talent/` 在主窗口结算。 */
    xp: s.xp,
    attacks: s.attacks,
    skeletonsAlive: s.skeletons.filter((sk) => sk.alive).length,
    skeletons: s.skeletons.map((sk) => {
      const v = scr(sk.x, sk.y);
      return {
        x: v.x / VIEW_W,
        y: v.y / VIEW_H,
        hp: sk.hp,
        alive: sk.alive,
        /** authored 怪物 id（`monster.xlsx`）：验收要能区分近战与弓手。 */
        monsterId: sk.monsterId,
        // 状态（硬控 / DOT / 元素附着）：验收脚本据此断言「冻住了 / 中毒叠了几层」。
        statuses: statusSnapshot(sk),
        /** 是否已被惊醒（设计 10.5）；沉睡的怪站着盯人，不会来打你。 */
        awake: sk.awake,
        /** 本帧目标：追人 / 原地。 */
        goal: sk.goal,
      };
    }),
    attackTarget: s.targetEnemy,
    /** PVP：本次普攻锁定的另一个玩家 id；与 `attackTarget` 互斥。 */
    attackTargetPlayer: s.targetPlayerId,
    attackOrder: s.attackOrder,
    /** Enemy under the free cursor; drives the sword cursor and the hover ring. */
    hoverEnemy: s.hoverEnemy,
    /**
     * 挥砍动画还剩几秒（0..`PLAYER_SWING_TIME`）。只给验收看：
     * 「这一刀真的挥出去了、现在在第几帧」没法从别的字段推出来，
     * 而挥砍姿态（剑的角度）是纯绘制层的，浏览器验收只能靠**抓帧截图**。
     */
    attackFx: Math.round(s.player.attackFx * 1000) / 1000,
    /** Drop uid under the free cursor (name plate wins over the enemy). */
    hoverDrop: s.hoverDrop,
    /** 指针下的可破坏物 uid（点它就是砸）。 */
    hoverDestructible: s.hoverDestructible,
    /** 指针下的对方玩家 id（指向性技能的目标来源，V 层、不进 hash）。 */
    hoverFoeId: s.hoverFoeId,
    drops: s.drops.map((drop) => drop.kind),
    dropAt: dropScreen ? { x: dropScreen.x / VIEW_W, y: dropScreen.y / VIEW_H } : null,
    dropLabel: labelScreen ? { x: labelScreen.x / VIEW_W, y: labelScreen.y / VIEW_H } : null,
    /**
     * Every plate, including the fan-out bookkeeping: `x/y/w/h` are the box a
     * click must land in; `index` is how many rows the plate was lifted and
     * `column` which side column it opened (0 = above its own drop).
     * Null box = still in flight, no plate yet.
     */
    dropPlates: s.drops.map((drop) => {
      const r = dropLabelRect(drop);
      // **屏幕归一化**（和 `player` / `dropLabel` 同一套坐标）：以前这里直接
      // 拿世界坐标除 VIEW_W，相机一离开原点，脚本点到的就是世界原点附近的空地。
      const v = r ? scr(r.x, r.y) : null;
      return {
        uid: drop.uid,
        name: dropLabelName(drop),
        quality: drop.quality ?? null,
        x: v ? v.x / VIEW_W : null,
        y: v ? v.y / VIEW_H : null,
        w: r ? r.w / VIEW_W : 0,
        h: r ? r.h / VIEW_H : 0,
        index: r ? r.index : -1,
        column: r ? r.column : -1,
      };
    }),
    // Legacy field names kept for the 35-step playthrough: they report the
    // visual 'longsword' CATEGORY. The authored ids live in `weaponDefIds`.
    equippedWeapon: activeWeapon(s) !== null ? 'longsword' : null,
    weaponSlots: s.weaponSlots.map((w) => (w !== null ? 'longsword' : null)),
    weaponDefIds: [...s.weaponSlots],
    activeWeaponSlot: s.activeWeaponSlot,
    // The Worker-owned in-run inventory, exposed as a plain JSON object so
    // the main-window character panel can render it (read only). A named
    // interface has no index signature and would not satisfy the projection
    // value type, so build the literal here.
    runInventory: {
      // 耐久跟着实例走（设计 5.2）：局内面板的耐久条与「尸体遗物捡回来还是磨过的」
      // 都要读它，所以投影必须带上，不能每帧替玩家修满。
      bag: s.runInventory.bag.map((i) => ({
        uid: i.uid, defId: i.defId, container: i.container, col: i.col, row: i.row,
        // 堆叠（设计 5.1）：投影是验收与 HUD 的读面，缺了 count 就只剩"一格"，
        // 一切"几瓶 / 几支"的断言都会退化成数格子。
        ...(i.count === undefined ? {} : { count: i.count }),
        ...(i.durability === undefined ? {} : { durability: i.durability }),
      })),
      equipped: s.runInventory.equipped.map((i) => (
        i === null
          ? null
          : { uid: i.uid, defId: i.defId, ...(i.durability === undefined ? {} : { durability: i.durability }) }
      )),
      // 保险格是独立容器（设计 4）：阵亡只保它，局内面板要有自己的一栏。
      safe: (s.runInventory.safe ?? []).map((i) => ({
        uid: i.uid, defId: i.defId, container: i.container, col: i.col, row: i.row,
        ...(i.count === undefined ? {} : { count: i.count }),
        ...(i.durability === undefined ? {} : { durability: i.durability }),
      })),
      activeWeaponSlot: s.runInventory.activeWeaponSlot,
      // 出征固化的二维规格（进 S / hash）：读面画格子与判定用同一份尺寸。
      ...(s.runInventory.bagGrid === undefined ? {} : { bagGrid: { ...s.runInventory.bagGrid } }),
      ...(s.runInventory.safeGrid === undefined ? {} : { safeGrid: { ...s.runInventory.safeGrid } }),
    },
    // Run / loot contract: consumed by the loot report and by the single-page
    // settlement bridge. All values are JSON-shaped (GameProjectionValue).
    runSeed: s.runSeed,
    lootLog: s.lootLog.map((r) => ({
      monsterId: r.monsterId,
      itemId: r.itemId,
      name: r.name,
      quality: r.quality,
      damageMin: r.damageMin,
      damageMax: r.damageMax,
      category: r.category,
      tier: r.tier,
    })),
    carriedItems: [...s.carriedItems],
    pickupTarget: s.pickupTarget,
    dropItems: s.drops.map((d) => d.itemId ?? null),
    player: { x: playerScreen.x / VIEW_W, y: playerScreen.y / VIEW_H },
    /**
     * 玩家朝向（弧度，屏幕空间：0 = 右，π/2 = 下 = 正对镜头）。
     *
     * 暴露它是为了让验收脚本能断言「人物朝向 = 移动方向」—— 2026-11-16 之前
     * 只有前 / 后 + 翻转四个状态，往左下 5° 和往下左 5° 画出来是同一个人。
     */
    playerFace: s.player.face,
    /**
     * 玩家的**世界坐标**（不是屏幕归一化）。
     *
     * 屏幕上量不出位移方向：相机跟着人走，玩家永远在画面中间。验收脚本要
     * 断言「点 37° 就朝 37° 走」（而不是被 A* 量化到 0/45/90），只能读世界坐标。
     */
    playerWorld: { x: s.player.x, y: s.player.y },
    /**
     * 联机对局里的远端玩家（P2 影子角色）。单机恒为空数组。
     * 世界坐标：验收脚本要断言「A 屏幕上 B 的位置 = B 自己的位置」，
     * 而屏幕上量不出来（相机跟着自己走）。
     */
    remotes: s.remotes.map((p) => ({
      id: p.id,
      name: p.name ?? '',
      x: p.x,
      y: p.y,
      moving: Math.abs(p.vx) + Math.abs(p.vy) > 12,
      hp: p.hp,
      maxHp: p.maxHp,
    })),
    moveMode: s.moveMode,
    followingPointer: s.moveMode === 'follow',
    target: { x: targetScreen.x / VIEW_W, y: targetScreen.y / VIEW_H },
    dodging: s.player.dodge > 0,
    attackCooldown: s.player.attackCd,
    dodgeCooldown: s.player.dodgeCd,
    // 技能栏与法力（设计 8.2 / 8.3）。每格给 id / 冷却 / 蓝耗 / 现在能否按，
    // 验收脚本据此断言「按了就有反应、没钱就按不动」。
    mana: s.mana,
    maxMana: s.maxMana,
    /** 背包里的药（消耗品是物品，不是计数器）。 */
    potions: countConsumable(s.runInventory, POTION_MP_ID),
    hpPotions: countConsumable(s.runInventory, POTION_HP_ID),
    skills: s.skillBar.map((slot) => {
      const def = skillDef(slot.id);
      return {
        id: slot.id,
        name: def?.name ?? null,
        cost: def?.cost ?? 0,
        cooldown: slot.cooldown,
        cooldownMax: def?.cooldown ?? 0,
        castTime: def?.castTime ?? 0,
        ready: skillReady(s, slot),
      };
    }),
    /**
     * 两个武器槽的耐久（设计 5.2 / 7.4）。`broken` = 扣到 0、伤害已回落空手；
     * HUD 画在武器槽底部，playthrough 用它断言「打怪真的会磨损」。
     */
    durability: durabilitySnapshot(s),
    /** 当前武器是否已损坏（空手判定的唯一读法）。 */
    weaponBroken: activeWeaponBroken(s),
    /** 冲锋进行中（分帧位移，不是瞬移）；绘制层与验收脚本都读它。 */
    dashing: s.player.dash !== null,
    /** 在场技能特效数量（> 0 说明这一帧有技能表现；只做观测，不参与逻辑）。 */
    skillFx: s.skillFx.length,
    /** 读条中的技能 + 0..1 进度；null = 没在读条。 */
    cast: s.cast === null
      ? null
      : {
        id: s.cast.id,
        slot: s.cast.slot,
        progress: s.cast.total > 0 ? Math.min(1, s.cast.t / s.cast.total) : 1,
      },
    /**
     * 玩家身上的状态（硬控 / 软控 / DOT）。
     *
     * 2026-11-18 起有了真实来源：骷髅法师的禁魔弹 / 石化凝视、剑士的碎骨击。
     * 和怪物同一种快照格式，验收脚本用同一套断言
     * （`playthrough-monster-skill.mjs` 就靠它证明「沉默真的挂上了」）。
     */
    playerStatuses: statusSnapshot(s.player),
    /**
     * 地面区域（火墙 / 毒池 / 冰面）：坐标屏幕归一化，验收脚本可以直接断言
     * 「火墙在地上、被风吹大了」。`radius` 是屏幕归一化后的横向半径。
     */
    zones: s.zones.map((zone) => {
      const v = scr(zone.x, zone.y);
      return {
        uid: zone.uid,
        element: zone.element,
        x: v.x / VIEW_W,
        y: v.y / VIEW_H,
        radius: zone.radius / VIEW_W,
        left: Math.round(zone.life * 100) / 100,
        /** 谁铺的（技能 id / 弹道 id / `world`）。 */
        source: zone.source.id,
        /** 施法阵营：`player` 的区域伤不到玩家，`world` 的伤所有人。 */
        owner: zone.source.owner,
      };
    }),
    /** 最近发生的反应（最多 8 条，`id` 就是设计 8.5 的表项）。 */
    reactions: s.reactions.map((r) => ({ id: r.id, x: r.x / VIEW_W, y: r.y / VIEW_H })),
    /**
     * 在飞的弹道（箭矢 / 火球 / 骷髅箭）。坐标**屏幕归一化**（和 `player` 同一套），
     * 验收脚本据此断言「真的有一发在飞」「锁定的那一发拐过去了」。
     * `locked` = 指向性追踪中；`travelled` 是已飞距离（世界像素）。
     */
    projectiles: projectileSnapshot(s).map((p) => {
      const v = scr(p.x, p.y);
      return { ...p, x: v.x / VIEW_W, y: v.y / VIEW_H };
    }),
    /** 背包里还剩几支箭（弹药是物品，不是计数器）。 */
    ammo: activeAmmo(s)?.count ?? 0,
    /** 当前手持法杖的能量读数（非能量武器 = null）；验收与 HUD 同源。 */
    staffEnergy: (() => {
      // view-only: 只读投影按本机座位 id 取实体，不新增判定层的 `s.player` 读取。
      const me = playerById(s, s.me);
      const staff = me === null ? null : activeStaff(me);
      return staff === null || me === null ? null : {
        current: energyOf(me, staff.uid, staff.rule.max),
        max: staff.rule.max, regen: staff.rule.regen, cost: staff.rule.cost,
      };
    })(),
    /** 弹道计数：出手 / 命中 / 撞墙 / 出界 / 消散 / 溅射。 */
    projectileStats: { ...s.projectileStats },
    /**
     * 当前那一条提示（HUD 底部）。验收脚本靠它区分「按了没反应」的两种原因：
     * 真的没效果（bug）还是有话没说出来（「没有箭了」这类拒绝）。
     */
    toast: s.toast === null ? null : { text: s.toast.text, life: Math.round(s.toast.life * 10) / 10 },
    gameOver: s.gameOver,
    cleared: s.cleared,
    // World-space map runtime facts (new; existing fields above are untouched).
    camera: { x: cam.x, y: cam.y },
    worldPlayer: { x: s.player.x, y: s.player.y },
    map: { id: s.map.id, w: s.map.pxWid, h: s.map.pxHei },
    pathLength: s.path.length,
    // 单局骨架（搜打撤）：剩余时间 / 阶段 / 传送门。坐标同样屏幕归一化，
    // 所以 playthrough 可以直接点门的屏幕位置走过去。
    runKind: s.runKind,
    /** 大地图开着（M）。 */
    /**
     * 视野半径（世界像素）。场景里的迷雾多边形、小地图窗口都按它算 ——
     * 天赋 / buff / debuff 改 `state.visionRadius`，这里和画面立刻跟着变。
     */
    vision: Math.round(playerVisionRadius(s.player, s.visionRadius)),
    /** 玩家所在分区（设计 11）；没分区的图是 null。 */
    zone: (() => {
      const z = zoneAt(s.map, s.player.x, s.player.y);
      return z === null ? null : { id: z.id, name: z.name };
    })(),
    /**
     * 全部分区的**中心点**（屏幕归一化，和 `player` / `portals` 同一套坐标）。
     * 验收脚本靠它「走进下一个区」，UI 也能直接拿来画标签。
     *
     * 注意命名：`zones` 这个名字**已经被地面区域**（火墙 / 毒池）占用了，
     * 「分区」在投影里叫 `regions` —— 两个都是"区域"，但一个是地形、一个是地面效果。
     */
    regions: zonesOf(s.map).map((zone) => {
      const grid = s.map.gridSize;
      const v = scr(
        zone.col * grid + (zone.cols * grid) / 2,
        zone.row * grid + (zone.rows * grid) / 2,
      );
      return { id: zone.id, name: zone.name, x: v.x / VIEW_W, y: v.y / VIEW_H };
    }),
    runSeconds: s.runSeconds,
    extracted: s.extracted,
    timedOut: s.timedOut,
    channel: s.channel,
    portals: s.portals.map((portal) => {
      const v = scr(portal.x, portal.y);
      return {
        id: portal.id,
        x: v.x / VIEW_W,
        y: v.y / VIEW_H,
        progress: portal.progress,
        uses: portal.uses,
        state: portal.state,
        inRange: portal.inRange,
      };
    }),
    /**
     * 可破坏物（设计 10.5）：坐标屏幕归一化，验收脚本直接点它开砸。
     * `broken` = 已砸开（**唯一判据**，整局不可逆）；`rubble` 只是残骸外观还剩几秒；
     * `progress` 是 0..1 的站桩进度。
     */
    destructibles: s.destructibles.map((obj) => {
      const v = scr(obj.x, obj.y);
      return {
        uid: obj.uid,
        kind: obj.kind,
        name: destructibleDef(obj.kind).name,
        x: v.x / VIEW_W,
        y: v.y / VIEW_H,
        progress: Math.round(obj.progress * 100) / 100,
        broken: obj.broken,
        smashing: obj.smashing,
        rubble: Math.round(obj.rubble * 100) / 100,
      };
    }),
    /** 正在砸的那一个；null = 没在砸。 */
    smash: s.smash === null
      ? null
      : {
        uid: s.smash.uid,
        kind: s.smash.kind,
        progress: s.smash.total > 0 ? Math.min(1, s.smash.t / s.smash.total) : 1,
      },
  };
}

export { activeWeapon, createState, reset, setArena, syncWeaponSlots };
export type {
  Drop, GameState, MoveMode, Particle, Player, Skeleton, StepInput,
} from './state.ts';
export {
  CLICK_DRAG_PIXELS, DROP_LABEL_GAP, DROP_LABEL_H, DROP_LABEL_ROWS,
  DROP_LABEL_STEP, DROP_MODEL_RADIUS, DROP_MODEL_TOP, DROP_PICKUP_RANGE, DROP_PILE_GAP,
  dropLabelAnchor, dropLabelName, dropLabelRect, dropQualityRank,
  dropFlightPose, makeDropFlight,
  DROP_FLIGHT_HEIGHT, DROP_FLIGHT_SECONDS, DROP_FLIGHT_STAGGER,
  MELEE_RANGE_BARE,
  DASH_SPEED, MONSTER_SWING_TIME, PLAYER_ATTACK_CD, PLAYER_DODGE_CD, PLAYER_MANA_MAX,
  PLAYER_HP_MAX, PLAYER_SWING_TIME, POTION_COUNT, FIXTURE_HP_POTIONS,
  PRE_EQUIPPED_SKILLS, SKILL_SLOTS, STRIDE_PIXELS,
  PORTAL_COUNT, PORTAL_GUIDE_SECONDS,
  PORTAL_RADIUS, PORTAL_STAGE_COUNT, PORTAL_USES, RUN_SECONDS,
  DOT_TICK_SECONDS, ZONE_TICK_SECONDS, REACTION_CHAIN_RADIUS, ZONE_RADIUS_MAX,
  createPortals, createSkillBar, nextZoneUid, applyStarMods, spawnDestructibles,
  SMASH_RANGE, SMASH_SWING_SECONDS, RUBBLE_SECONDS,
} from './state.ts';
export type {
  Barrier, CastState, DashState, Portal, ReactionId, ReactionRecord, RunKind,
  SkillFx, SkillFxKind, SkillSlot, StatusHost, StatusId, StatusInstance, Zone, ZoneRenew,
  ElementId, DestructibleObj, SmashState,
} from './state.ts';
export { runFinished } from './extraction.ts';
export {
  SKILLS, advanceCast, beginSkill, drinkPotion, skillDef, skillReady, tickSkills,
  updateDash,
} from './skills.ts';
export {
  POTION_HP_HEAL, POTION_HP_SECONDS, POTION_HP_ID, POTION_MANA, POTION_MP_ID, POTION_SECONDS,
  countConsumable, healPotion,
} from './consumables.ts';
export {
  activeWeaponBroken, durabilityMaxOf, durabilityOf, durabilitySnapshot, maxDurability,
  weaponUsable,
  wearWeapon,
} from './durability.ts';
export type { SkillDef, SkillKind, SkillZone } from './skills.ts';
export {
  ELEMENT_LABEL, ELEMENT_STATUS, STATUS, applyStatus, attackIntervalMultiplier,
  clearStatus, damageTakenMultiplier, elementOn, hasStatus, lockedFlags,
  moveMultiplier, statusDef, statusOf, statusSnapshot,
} from './status.ts';
export type { LockedFlags, StatusCategory, StatusDef } from './status.ts';
export {
  REACTIONS, applyElement, growZones, reactionFor, renewZone, spawnBarrier, spawnZone,
  tickStatuses, updateBarriers, updateZones,
} from './reactions.ts';
export type { ReactionDef } from './reactions.ts';
export type { ArenaMap } from './world.ts';
export type { CombatModifiers } from './modifiers.ts';
export { createModifiers, NO_MODIFIERS } from './modifiers.ts';
export {
  DESTRUCTIBLE_BOTTOM, DESTRUCTIBLE_HALF_WIDTH, DESTRUCTIBLE_IDS, DESTRUCTIBLE_TOP,
  beginSmash, cancelSmash, destructibleAtPoint, destructibleDef,
  intactDestructibles, orderSmash, updateDestructibles,
} from './destructibles.ts';
export type { DestructibleDef } from './destructibles.ts';
export { wakeNoise } from './enemies.ts';
export {
  BODY_LIFT, PROJECTILES, ammoCount, fireProjectile, needsAmmo,
  projectileProfile, projectileSnapshot, takeAmmo, updateProjectiles,
} from './projectile-runtime.ts';
export type { ProjectileProfile, ProjectileVisual } from './projectile-runtime.ts';
export { resolveAttackOrder, fireRangedAt } from './ranged.ts';
export { weaponSpec, projectileRow, ARROW_ID, MONSTER_ARROW_ID, FIREBALL_ID } from './attack-spec.ts';
export { advanceProjectiles, makeProjectile, NO_COLLISION } from './projectiles.ts';
export type { Projectile, ProjectileHit, ProjectileFrame, HitTarget, CollisionQuery } from './projectiles.ts';
export type { ProjectileStats } from './state.ts';
export { zoneAt, zoneIndexAt, zoneLinks, zoneRect, zonesOf } from './zones.ts';
export type { ArenaZone } from './zones.ts';
// 视野（2026-11-18）：绘制层用它算"看得见哪里"，验收读 `state.visionRadius`。
export {
  clampVision, inSight, sightPolygon, visionRadiusOf,
  VISION_BASE_CELLS, VISION_MAX_CELLS, VISION_MIN_CELLS,
} from './sight.ts';
// 迷雾（2026-11-19 第四版）：格子级可见度场 + 淡入淡出，绘制层每帧推进一次。
export {
  fogFieldFor, FogField, lineOfSight, approachShade,
  FOG_FADE_IN, FOG_FADE_OUT, FOG_MAX_SHADE, FOG_PAD_CELLS, FOG_TEXEL,
} from './fog.ts';
