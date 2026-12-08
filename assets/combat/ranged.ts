/**
 * 出手分派：**一个点击指令，按当前武器槽决定是走近战还是放箭**。
 *
 * 以前这里只有近战一条路（`MELEE_RANGE` + `swingAtTarget`），于是弓箭在代码里
 * 是一把「射程 170 的剑」：点一下怪就贴脸砍。远程武器的形态其实早就写在
 * `attack-spec.ts` 里了（`weapon_subtype` 决定），只是没人读它。本文件就是那个读者。
 *
 * 三条规则：
 * 1. **范围从 spec 来**：近战读 `weapon.xlsx::range`（空手读 `combat_rule.xlsx::melee_range_bare`），
 *    远程读 `projectile.xlsx` 的射程；近战再叠星图 / 铭刻的 `range_px`（没有射程词条）。
 * 2. **远程扣弹药，不扣「出手耐久」**：箭是消耗品（`costKind: 'ammo'`），
 *    武器耐久在**命中**时按伤害扣（`projectile-runtime.ts`）—— 打空只丢一支箭。
 * 3. **没箭就是打不出去**：拒绝要说话（toast），并且**不进冷却、不扣耐久**，
 *    否则玩家会以为「卡住了」。
 */

import { atan2 } from '../net/trig.ts';
import { ARROW_ID, weaponSpec, type AttackSpec } from './attack-spec.ts';
import { clearAttackOrder, swingAtPlayer, swingAtTarget } from './attack.ts';
import { attackIntervalMul, noteCombat, stackPower } from './passives.ts';
import { activeWeaponBroken, activeWeaponClass, wearWeapon } from './durability.ts';
import { say, setTarget } from './effects.ts';
import { ammoCount, fireProjectile, takeAmmo } from './projectile-runtime.ts';
import type { CombatModifiers } from './modifiers.ts';
import { deriveFrom } from './attributes.ts';
import { playerById } from './players.ts';
import { weaponDamage } from './run-inventory.ts';
import { hasStaffEnergy, spendStaffEnergy } from './staff-energy.ts';
import { lockedFlags } from './status.ts';
import {
  activeWeapon, PLAYER_SWING_TIME,
  type GameState, type Player,
} from './state.ts';

/** 走到点再放箭：`range - 8` 与近战同一条「差一点就算够到」的宽容。 */
const RANGE_SLACK = 8;

/**
 * 一发远程普攻的伤害。**法杖与弓是两条口径**（用户 2026-12-06）：
 * - 法杖：等同角色**面板的法术强度**（`deriveFrom(...).spellDamage` =
 *   智慧派生 + 智慧词条 + 星图 + 当前法杖的 `spell` 主词条），不吃攻击力白值 /
 *   力量 / 装备乘区；
 * - 剑弓：武器白值（`weapon.xlsx::damage_min/max` 的中值 / 实例恒定值）+ 力量派生。
 *
 * 用显式传进来的 `attacker` 而不是 `s.player`：判定层每人一份状态，两端同结论。
 */
function rangedDamage(attacker: Player, spec: AttackSpec, weaponId: string | null): number {
  if (spec.staffEnergy !== undefined) {
    return Math.trunc(deriveFrom(attacker.runInventory, attacker.starNodes).spellDamage);
  }
  const baseline = weaponId === null
    ? spec.damage
    : (weaponDamage(weaponId, attacker.runInventory) ?? spec.damage);
  return Math.trunc(baseline
    + deriveFrom(attacker.runInventory, attacker.starNodes,
      stackPower(attacker, attacker.passiveState.stacks)).physicalDamage);
}

/**
 * 一次点击攻击指令的解析。顺序：够不着就靠近 → 冷却好了就出手 → 否则原地等。
 * 近战 / 远程的唯一差别在 `spec`；**打怪还是打人**由 `intent` 里互斥的两个
 * 目标字段决定，走同一份射程 / 冷却 / 星图乘区，不存在「本机特供」分支。
 */
export function resolveAttackOrder(s: GameState, mods: CombatModifiers): void {
  const p = s.player;
  if (p.dodge > 0 || !s.attackOrder) return;
  // 缴械 / 硬控（晕眩、冻结、麻痹…）：普攻入口在这里一次性挡住。
  // **必须说一句话**：静默吞掉会让「点了没反应」看起来像卡了 —— 这一句也是
  // 玩家第一次知道「打我的是缴械，不是我的鼠标」（2026-11-18 怪物技能批次）。
  if (lockedFlags(p).noAttack) {
    say(s, '被缴械 · 这一下打不出去');
    clearAttackOrder(s);
    return;
  }
  // 空手不能攻击（用户 2026-12-09）：**槽里没有武器或武器耐久归零**时，
  // 点怪 / 点人都不出手，只有 `orderSmash()` 的可破坏物还能砸。
  // 与技能门禁共用 `activeWeaponClass()`，读的是 withPlayer 绑定的共享装备状态；
  // 撤销指令 + 停走位，拒绝免费（不进冷却、不扣耐久、不发射弹药）。
  if (activeWeaponClass(s) === 'bare') {
    say(s, '空手不能攻击 · 先装备武器，空手只能破坏可破坏物');
    clearAttackOrder(s);
    setTarget(s, p.x, p.y);
    s.moveMode = 'idle';
    return;
  }
  const foe = s.targetPlayerId !== null ? playerById(s, s.targetPlayerId) : null;
  const index = s.targetEnemy;
  const sk = index !== null ? s.skeletons[index] : undefined;
  const target = foe !== null && foe.hp > 0
    ? foe
    : (sk !== undefined && sk.alive ? sk : null);
  // 目标死了 / 离场就撤销指令，绝不改打别的身体。
  if (target === null) {
    clearAttackOrder(s);
    return;
  }
  const tx = target.x;
  const ty = target.y;
  const weaponId = activeWeapon(s);
  const armed = weaponId !== null && !activeWeaponBroken(s);
  const spec = weaponSpec(armed ? weaponId : null);
  // 距离的真源就是 `spec`：近战 = 这把武器在 `weapon.xlsx::range` 里的值，
  // 空手 / 拿坏了的武器 = `BARE_HANDS`，远程 = `projectile.xlsx` 的射程。
  // 攻击距离词条（长臂）已删；星图 / 铭刻的 `range_px` 仍由 meleeRangeBonus 叠加。
  const range = spec.kind === 'melee'
    ? spec.range + mods.meleeRangeBonus()
    : spec.range;
  const d = Math.sqrt((tx - p.x) * (tx - p.x) + (ty - p.y) * (ty - p.y));
  if (d > range - RANGE_SLACK) {
    setTarget(s, tx, ty);
    s.moveMode = 'point';
    return;
  }
  if (p.attackCd > 0) {
    setTarget(s, p.x, p.y);
    s.moveMode = 'point';
    return;
  }
  // 法杖能量不足：拒绝一律免费（沿用技能起手的口径）—— 不进冷却、不扣耐久、
  // 不发射，但**必须说一句话**，否则「点了没反应」看起来像卡了。撤销指令后
  // 由玩家在能量回到 cost 之后重新点；能量只随时间恢复，不能靠连点催熟。
  if (!hasStaffEnergy(p, spec)) {
    say(s, '法杖能量不足 · 等它自己恢复');
    clearAttackOrder(s);
    setTarget(s, p.x, p.y);
    s.moveMode = 'idle';
    return;
  }
  if (spec.kind === 'melee') {
    if (foe !== null && target === foe) swingAtPlayer(s, p, foe, mods);
    else swingAtTarget(s, index as number, mods);
  } else if (foe !== null && target === foe) {
    fireRangedAtPlayer(s, p, foe, spec, mods);
  } else {
    fireRangedAt(s, index as number, spec, mods);
  }
  clearAttackOrder(s);
  setTarget(s, p.x, p.y);
  s.moveMode = 'idle';
}

/**
 * 放一发远程普攻。`targeting: 'locked'` 把目标下标交给弹道运行时，箭会朝它转向；
 * 非指向性的武器（目前没有，留给「法术武器」那一批）只认出手角度。
 *
 * 返回是否真的打出去了 —— 没箭时返回 false，**冷却与耐久都不动**。
 */
export function fireRangedAt(
  s: GameState,
  index: number,
  spec: AttackSpec,
  mods: CombatModifiers,
): boolean {
  const p = s.player;
  const sk = s.skeletons[index];
  if (sk === undefined || !sk.alive || p.spin !== null) return false;
  if (spec.ammoId !== undefined) {
    if (ammoCount(s, spec.ammoId) <= 0) {
      say(s, '没有箭了 · 去搜刮箭矢，或者换近战（1 / 2 切槽）');
      return false;
    }
    takeAmmo(s, spec.ammoId);
  }
  // 能量与弹药一样在**起手这一瞬间**消耗；扣不到就不发射（门禁已在 resolveAttackOrder）。
  if (!spendStaffEnergy(p, spec)) return false;
  const weaponId = activeWeapon(s);
  const damage = rangedDamage(p, spec, weaponId);
  noteCombat(p);
  // 发射这一瞬按起手次数扣武器耐久（与命中 / 伤害无关，打空也扣）。
  wearWeapon(s, 1, p);
  p.attackCd = spec.cooldown * attackIntervalMul(p);
  // 拉弓也是一次「出手动作」：绘制层据此抬手，玩家看得出这一发真的放出去了。
  p.attackFx = PLAYER_SWING_TIME;
  p.face = atan2(sk.y - p.y, sk.x - p.x);
  s.attacks += 1;
  fireProjectile(s, {
    owner: 'player',
    ownerId: p.id,
    projectileId: spec.projectileId ?? ARROW_ID,
    damage,
    from: { x: p.x, y: p.y },
    targetIndex: spec.targeting === 'locked' ? index : null,
    aim: { x: sk.x, y: sk.y },
    angle: p.face,
    sourceId: weaponId ?? spec.id,
  });
  return true;
}

/**
 * 远程普攻**打另一个玩家**（PVP 互砍的弹道出口）。
 *
 * 与 `fireRangedAt` 共用弹药 / 能量 / 冷却 / 伤害 / 射程规则，只有目标形态不同：
 * `targetIndex` 只认 `skeletons` 下标，所以对玩家改用 `targetPlayerId`。
 * **指向性**（法杖能量球）才传它，弹道运行时按 id 追踪这个玩家；
 * **非指向性**（普通攻击弓箭）不传，仍是「起手角度直飞、走位能躲」。
 * 两条共用同一份 `collectTargets()` 目标集合，不额外造一套锁定逻辑。
 * `ownerId` 必须是发射者，弹道命中时的伤害来源才认得出「这支箭是谁的」。
 */
export function fireRangedAtPlayer(
  s: GameState,
  attacker: Player,
  target: Player,
  spec: AttackSpec,
  mods: CombatModifiers,
): boolean {
  if (s.player.spin !== null) return false;
  if (spec.ammoId !== undefined) {
    if (ammoCount(s, spec.ammoId) <= 0) {
      say(s, '没有箭了 · 去搜刮箭矢，或者换近战（1 / 2 切槽）');
      return false;
    }
    takeAmmo(s, spec.ammoId);
  }
  if (!spendStaffEnergy(attacker, spec)) return false;
  const weaponId = activeWeapon(s);
  const damage = rangedDamage(attacker, spec, weaponId);
  noteCombat(attacker);
  wearWeapon(s, 1, attacker);
  attacker.attackCd = spec.cooldown * attackIntervalMul(attacker);
  attacker.attackFx = PLAYER_SWING_TIME;
  attacker.face = atan2(target.y - attacker.y, target.x - attacker.x);
  s.attacks += 1;
  fireProjectile(s, {
    owner: 'player',
    ownerId: attacker.id,
    projectileId: spec.projectileId ?? ARROW_ID,
    damage,
    from: { x: attacker.x, y: attacker.y },
    targetIndex: null,
    targetPlayerId: spec.targeting === 'locked' ? target.id : null,
    aim: { x: target.x, y: target.y },
    angle: attacker.face,
    sourceId: weaponId ?? spec.id,
  });
  return true;
}
