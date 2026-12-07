/**
 * 敌方技能美术的「同怪不重复」护栏（用户 2026-12-08 要求）。
 *
 * 只查静态注册表与表 join，不画像素：像素一致性由示意接触表 / 编译产物预览守。
 */
import { describe, expect, it } from 'vitest';
import { ENEMY_FX_SPECS, ENEMY_SHOTS, ENEMY_SKILL_ART, enemyArtConflicts, isEnemyBurstFx } from '../game/enemy-fx.ts';
import { monster as monsterRows } from '../resource/generated/monster.ts';
import { monster_skill as skillRows } from '../resource/generated/monster_skill.ts';

const art = ENEMY_SKILL_ART as Readonly<Record<string, {
  readonly owner: string; readonly shot: string; readonly zone: string; readonly burst: string;
}>>;

/** 3 / 9 前缀怪的全部技能 id，顺序按 monster.xlsx::skills。 */
function eliteSkillIds(): string[] {
  const out: string[] = [];
  for (const row of monsterRows) {
    const id = String(row.id);
    if (!id.startsWith('3') && !id.startsWith('9')) continue;
    for (const skill of String(row.skills).split(',').filter((s) => s !== '')) out.push(skill);
  }
  return out;
}

describe('enemy skill art', () => {
  it('gives every elite / boss skill a distinct piece of art on its owner', () => {
    expect(enemyArtConflicts()).toEqual([]);
  });

  it('registers every skill an elite or boss can actually cast', () => {
    const ids = eliteSkillIds().sort();
    expect(ids.length).toBe(12);
    expect(Object.keys(art).sort()).toEqual(ids);
    for (const id of ids) {
      const entry = art[id]!;
      // 每条至少有一种可见形状（飞行体 / 地面区域 / burst 兑现）。
      expect(entry.shot !== '' || entry.zone !== '' || entry.burst !== '', id).toBe(true);
      expect(monsterRows.some((row) => String(row.id) === entry.owner), id).toBe(true);
    }
  });

  it('every skill registers starmap-style fx timing, a 5-tier ramp and a capped glow', () => {
    // 参考 docs/design/starmap-skills.md §4.7 / skill-fx.ts::SKILL_FX_SPECS：
    // 色阶、命中节奏、拖尾、光晕由注册表驱动，不许各函数自己硬编码。
    for (const [id, art] of Object.entries(ENEMY_SKILL_ART)) {
      const spec = ENEMY_FX_SPECS[id];
      expect(spec, id).toBeDefined();
      expect(spec!.ramp.length, id).toBe(5);
      expect(spec!.hitAt, id).toBeGreaterThanOrEqual(0);
      expect(spec!.hitAt, id).toBeLessThanOrEqual(1);
      expect(spec!.glow, id).toBeLessThanOrEqual(0.22); // 去光污染口径
      expect(art.owner, id).toBeTruthy();
    }
  });

  it('has a painter for every projectile skill and a burst fx for every burst skill', () => {
    for (const row of skillRows) {
      if (row.kind === 'projectile') {
        expect(Object.prototype.hasOwnProperty.call(ENEMY_SHOTS, row.projectile), row.id).toBe(true);
      } else {
        expect(isEnemyBurstFx(String(row.id)), row.id).toBe(true);
      }
    }
  });
});
