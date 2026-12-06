/**
 * 法杖能量条 —— **按装备实例 uid** 各存一条（用户 2026-12-06 口径）。
 *
 * | 规则 | 落点 |
 * |:--|:--|
 * | 每把法杖自己一条 | `Player.staffEnergy[uid]`，uid 是 `ItemInstance.uid` |
 * | 只随时间恢复 | 本文件 `recoverStaffEnergy(p, dt)`，按帧用 `dt`，禁墙钟 / 随机数 |
 * | 切槽后离手的杖继续恢复 | 恢复遍历**所有**局内实例（两个武器槽 + 背包），不挑当前激活槽 |
 * | 换一把新杖就花新杖那条 | 键是 uid；新实例首次出现即满值，之后只按自己的 `regen` 回 |
 * | 局内状态、每局满值、不进存档 | 挂在 `Player`（局内实体）而不是 `ItemInstance`：实例会被 `{...i}` 透传进掉落 / 结算 / 存档，能量挂上去就会跨局泄漏 |
 * | 帧同步 | `staffEnergy` 在 `state-hash.ts::PLAYER_KEYS`；每帧**重建整张表**，键集合恒等于当前实例集合，两端逐位一致 |
 *
 * 数值只有一个来源：`weapon.xlsx::energy_max / energy_regen / energy_cost`，
 * 经 `attack-spec.ts::weaponSpec()` 派生成 `spec.staffEnergy`，本模块不读表。
 */

import { weaponSpec, type AttackSpec, type StaffEnergyRule } from './attack-spec.ts';
import type { Player } from './state.ts';

/** 一件局内法杖实例（只要 uid / defId，不碰背包格坐标）。 */
interface StaffInstance { readonly uid: string; readonly defId: string }

/**
 * 当前**手持**法杖的能量规格与实例 uid。非能量武器 / 空槽返回 null。
 * 只认 `activeWeaponSlot` 那一个实例；`recoverStaffEnergy` 不认这个限制。
 */
export function activeStaff(p: Player): { rule: StaffEnergyRule; uid: string } | null {
  const item = p.runInventory.equipped[p.activeWeaponSlot] ?? null;
  if (item === null) return null;
  const rule = weaponSpec(item.defId).staffEnergy;
  return rule === undefined ? null : { rule, uid: item.uid };
}

/** 缺键 = 这把杖刚进局 / 刚被造出来 → 满值。不让任何路径凭空回满已有实例。 */
export function energyOf(p: Player, uid: string, max: number): number {
  const value = p.staffEnergy[uid];
  return value === undefined ? max : value;
}

/**
 * 出手前检查：当前法杖的能量够不够这一发。不够就什么也不做（拒绝一律免费：
 * 不进冷却、不扣耐久、不发射），由调用方说一句话。
 */
export function hasStaffEnergy(p: Player, spec: AttackSpec): boolean {
  if (spec.staffEnergy === undefined) return true;
  const active = activeStaff(p);
  return active !== null && energyOf(p, active.uid, active.rule.max) >= active.rule.cost;
}

/**
 * 发射那一刻扣能量（与 `beginSkill` 同口径：消耗与冷却都在起手这一瞬间完成）。
 * 返回是否真的扣到了；false 的调用方必须放弃发射，不能发一发「免费的球」。
 */
export function spendStaffEnergy(p: Player, spec: AttackSpec): boolean {
  if (spec.staffEnergy === undefined) return true;
  const active = activeStaff(p);
  if (active === null) return false;
  const now = energyOf(p, active.uid, active.rule.max);
  if (now < active.rule.cost) return false;
  p.staffEnergy[active.uid] = now - active.rule.cost;
  return true;
}

/**
 * 逐帧恢复：遍历该玩家**局内所有**法杖实例，按 uid 排序后重建整张能量表。
 *
 * 顺序与键集合两端必须一致，所以不依赖 `Object.keys` 的插入顺序、不懒写键：
 * 每件实例（含离手 / 背包里的）这一帧都有一个确定的值，物品离开局内背包时
 * 它的键随整表重建一起消失。共享系统只跑一次，每个玩家在 `tickTimers` 里各跑一次。
 */
export function recoverStaffEnergy(p: Player, dt: number): void {
  const items: StaffInstance[] = [];
  for (const item of p.runInventory.equipped) {
    if (item !== null) items.push({ uid: item.uid, defId: item.defId });
  }
  for (const item of p.runInventory.bag) {
    items.push({ uid: item.uid, defId: item.defId });
  }
  items.sort((a, b) => (a.uid < b.uid ? -1 : a.uid > b.uid ? 1 : 0));
  const next: Record<string, number> = {};
  for (const item of items) {
    const rule = weaponSpec(item.defId).staffEnergy;
    if (rule === undefined) continue;
    const now = energyOf(p, item.uid, rule.max);
    next[item.uid] = Math.min(rule.max, now + rule.regen * dt);
  }
  p.staffEnergy = next;
}
