/**
 * 法杖能量条 / 能量球普攻的独立验收（2026-12-06）。
 *
 * 覆盖四条口径：实例级能量、只随时间恢复、不同品质上限 / 恢复不同、
 * 能量球指向性且伤害只吃法术强度（外加能量不足「拒绝一律免费」与命中磨耐久）。
 */
import { describe, expect, it } from 'vitest';
// 先走门面加载，避开 projectile-runtime ↔ monster-skills 的模块初始化循环。
import { createState, syncWeaponSlots } from '../simulation.ts';
import { weaponSpec } from '../attack-spec.ts';
import {
  energyOf, hasStaffEnergy, recoverStaffEnergy, spendStaffEnergy,
} from '../staff-energy.ts';
import { resolveAttackOrder, fireRangedAt } from '../ranged.ts';
import { updateProjectiles } from '../projectile-runtime.ts';
import { NO_MODIFIERS } from '../modifiers.ts';
import { deriveFrom, staffSpellOf } from '../attributes.ts';

const FRAME = 1 / 24;

function armed(defId = '60001') {
  const s = createState();
  s.runInventory.equipped[0] = {
    uid: 'staff-a', defId,
    affixes: [{ id: 'intellect', stat: 'attr_intellect', value: 10 }],
    spell: 30,   // 掉落时从 spell_min/max 掷出的实例主词条
  };
  syncWeaponSlots(s);
  // 怪挪到杖的射程内、躯干高度附近，出手不必先走位。
  const sk = s.skeletons[0]!;
  sk.x = s.player.x + 120;
  sk.y = s.player.y;
  s.targetEnemy = 0;
  s.attackOrder = true;
  return { s, sk };
}

describe('能量挂在实例上，只随时间恢复', () => {
  it('两把法杖各一条，切槽后离手的那把继续按自己的速度回', () => {
    const { s } = armed('60001');
    s.runInventory.equipped[1] = { uid: 'staff-c', defId: '60003' };
    syncWeaponSlots(s);
    const p = s.player;
    const a = weaponSpec('60001').staffEnergy!;
    const c = weaponSpec('60003').staffEnergy!;
    expect(c.max).toBeGreaterThan(a.max);
    expect(c.regen).toBeGreaterThan(a.regen);

    // 起手花掉当前手持那把的能量。
    expect(spendStaffEnergy(p, weaponSpec('60001'))).toBe(true);
    expect(energyOf(p, 'staff-a', a.max)).toBe(a.max - a.cost);
    expect(p.staffEnergy['staff-c']).toBeUndefined();

    // 逐帧恢复：两把都写进表里，离手的 staff-a 也回（切到槽 1）。
    p.activeWeaponSlot = 1;
    p.runInventory.activeWeaponSlot = 1;
    for (let i = 0; i < 24; i += 1) recoverStaffEnergy(p, FRAME);
    expect(p.staffEnergy['staff-c']).toBe(c.max);       // 新实例满值
    expect(p.staffEnergy['staff-a']).toBeCloseTo(a.max - a.cost + a.regen, 5);
    // 换到另一把杖用的是另一条能量，不共享。
    expect(energyOf(p, 'staff-a', a.max)).not.toBe(energyOf(p, 'staff-c', c.max));
  });

  it('主词条只认激活槽：无实例值回退区间中值，离手的杖不进面板', () => {
    const { s } = armed();
    const p = s.player;
    // 60003 的 spell_min/max = 100/130，没有实例 spell 字段 → 中值 115。
    s.runInventory.equipped[0] = { uid: 'staff-a', defId: '60003' };
    expect(staffSpellOf(p.runInventory)).toBe(115);
    p.runInventory.activeWeaponSlot = 1;
    expect(staffSpellOf(p.runInventory)).toBe(0);
  });

  it('恢复只走 dt，钳在上限；实例离开局内背包时它的键随整表消失', () => {
    const { s } = armed('60001');
    const p = s.player;
    const rule = weaponSpec('60001').staffEnergy!;
    expect(spendStaffEnergy(p, weaponSpec('60001'))).toBe(true);
    for (let i = 0; i < 24 * 20; i += 1) recoverStaffEnergy(p, FRAME);
    expect(p.staffEnergy['staff-a']).toBe(rule.max);
    s.runInventory.equipped[0] = null;
    recoverStaffEnergy(p, FRAME);
    expect(p.staffEnergy['staff-a']).toBeUndefined();
  });
});

describe('能量不足：拒绝一律免费', () => {
  it('不进冷却、不发射、不扣耐久，但要说一句话', () => {
    const { s } = armed();
    const p = s.player;
    const rule = weaponSpec('60001').staffEnergy!;
    p.staffEnergy['staff-a'] = rule.cost - 1;
    expect(hasStaffEnergy(p, weaponSpec('60001'))).toBe(false);
    resolveAttackOrder(s, NO_MODIFIERS);
    expect(s.toast?.text).toMatch(/能量不足/);
    expect(p.attackCd).toBe(0);
    expect(s.projectiles).toHaveLength(0);
    expect(p.staffEnergy['staff-a']).toBe(rule.cost - 1);
    expect(s.runInventory.equipped[0]!.durability).toBeUndefined();
    expect(s.attackOrder).toBe(false);
  });

  it('够一发才扣，伤害等于角色面板法术强度（智慧 20 + 法杖主词条 30）', () => {
    const { s } = armed();
    const p = s.player;
    const rule = weaponSpec('60001').staffEnergy!;
    // 面板法术强度 = 智慧 10 点 × 2 + 这把杖的 spell 实例值 30；
    // 不吃 damage_min/max（攻击力）、不吃力量派生、不吃装备乘区。
    expect(deriveFrom(p.runInventory, p.starNodes).spellDamage).toBe(50);
    resolveAttackOrder(s, NO_MODIFIERS);
    expect(s.projectiles).toHaveLength(1);
    const shot = s.projectiles[0]!;
    expect(shot.specId).toBe('energy_orb');
    expect(shot.targetId).toBe('m0');               // 指向性：锁住点中的那一只
    expect(shot.damage).toBe(50);                   // = 面板值，不是 46 / 武器中值
    expect(p.staffEnergy['staff-a']).toBe(rule.max - rule.cost);
    expect(p.attackCd).toBeGreaterThan(0);
  });

  it('fireRangedAt 是第二道保险：能量扣不到就不发射', () => {
    const { s } = armed();
    const p = s.player;
    p.staffEnergy['staff-a'] = 0;
    expect(fireRangedAt(s, 0, weaponSpec('60001'), NO_MODIFIERS)).toBe(false);
    expect(s.projectiles).toHaveLength(0);
    expect(p.attackCd).toBe(0);
  });
});

describe('命中才磨耐久', () => {
  it('能量球飞到目标才掉血，并扣发射者那把杖的耐久', () => {
    const { s, sk } = armed();
    resolveAttackOrder(s, NO_MODIFIERS);
    const hpBefore = sk.hp;
    for (let i = 0; i < 30 && s.projectileStats.hits === 0; i += 1) {
      updateProjectiles(s, FRAME);
    }
    expect(s.projectileStats.hits).toBeGreaterThan(0);
    expect(sk.hp).toBeLessThan(hpBefore);
    // 仅造成伤害：不挂状态、不留区域、不溅射。
    expect(sk.statuses).toHaveLength(0);
    expect(s.zones).toHaveLength(0);
    expect(s.runInventory.equipped[0]!.durability).toBeLessThan(110);
  });
});
