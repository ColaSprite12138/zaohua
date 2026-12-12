/**
 * 技能栏 + 法力契约（设计文档 8.2 / 8.3 / 9.3）。
 *
 * 这些断言锁住四件「改一次就会崩一片」的事：
 * 1. 法力**不自动恢复**，只由技能扣、蓝药涨、重开一局回满；
 * 2. 起手被拒绝必须是**免费**的（不扣蓝、不进冷却、不伤怪）；
 * 3. 读条技能被**表里 interrupt=1 的技能命中**或闪避打断后**不退蓝、冷却照走**；
 *    普攻 / 弹道 / DOT / 区域 / 怪物伤害只掉血，打不断读条；
 * 4. 技能击杀与普攻击杀走**同一条**死亡 / 掉落路径。
 */

import { describe, expect, it } from 'vitest';
import { damagePlayer } from '../attack.ts';
import { monsterSource, playerSource } from '../source.ts';
import { beginSkill, advanceCast, drinkPotion, skillBreakdown, tickSkills, updateWaves } from '../skills.ts';
import { SKILLS, skillDef } from '../skills.ts';
import { NO_MODIFIERS } from '../modifiers.ts';
import {
  PLAYER_MANA_MAX, POTION_COUNT, POTION_MANA, POTION_SECONDS, PRE_EQUIPPED_SKILLS,
  POTION_MP_ID, countConsumable,
  SKILL_SLOTS, createState, deployRun, projection, reset, step, syncWeaponSlots,
  type GameState, type StepInput,
} from '../simulation.ts';
import { skillModel } from '../../game/voxel.ts';
import { skillReady, skillWeaponAllowed } from '../skills.ts';
import { orderSmash } from '../destructibles.ts';

const input = (over: Partial<StepInput> = {}): StepInput => ({
  mouse: undefined,
  pointerDown: false,
  pointerHeld: false,
  pointerUp: false,
  dodge: false,
  ...over,
});

/**
 * 摆一组静止的靶子。`attackCd` 拉满 999 秒：靶子不会还手，也不会有普攻把
 * 玩家打死，技能打出的伤害就是唯一变量。
 */
/**
 * 武器门禁夹具（2026-12-09）：表内武器行让 `activeWeaponClass()` 认得出类别，
 * 实例主词条钉死（damage 22 / spell 0）是为了让数值断言仍等于旧空手基线。
 */
function arm(s: GameState, defId = '60001'): void {
  s.runInventory.equipped[0] = { uid: 'fixture-weapon', defId, damage: 22, spell: 0 };
  syncWeaponSlots(s);
}

function stage(s: GameState, spots: [number, number][]): void {
  // 技能用例默认手持法杖（ares / zeus / poseidon 三条线）。
  arm(s);
  s.skeletons = spots.map(([x, y]) => ({
    x, y, homeX: x, homeY: y, hp: 66, maxHp: 66, alive: true,
    attackCd: 999, hit: 0, bob: 0, face: Math.PI / 2, swing: 0,
    stride: 0, moving: false, monsterId: '100001', path: [], repath: 999,
    statuses: [], awake: true, goal: 'none',
  }));
}

function tick(s: GameState, seconds: number, over: Partial<StepInput> = {}, dt = 0.05): void {
  let left = seconds;
  while (left > 1e-9) {
    const d = Math.min(dt, left);
    step(s, d, input(over));
    left -= d;
  }
}

const SLOT = { harvest_gift: 0, quick_step: 1, divine_edict: 2 } as const;

describe('skill bar and mana', () => {
  it('starts with seven slots, three equipped skills, full mana and the fixture potions', () => {
    const s = createState();
    arm(s);
    expect(s.skillBar).toHaveLength(SKILL_SLOTS);
    expect(s.skillBar.map((slot) => slot.id)).toEqual([
      ...PRE_EQUIPPED_SKILLS,
      ...Array.from({ length: SKILL_SLOTS - PRE_EQUIPPED_SKILLS.length }, () => null),
    ]);
    expect(s.mana).toBe(PLAYER_MANA_MAX);
    expect(countConsumable(s.runInventory, POTION_MP_ID)).toBe(POTION_COUNT);
    expect(s.cast).toBeNull();
    // 每个预置技能都必须有定义（星图接线后这里换成玩家点出来的技能）。
    for (const id of PRE_EQUIPPED_SKILLS) expect(skillDef(id)).not.toBeNull();
    const p = projection(s);
    expect(p.skills).toHaveLength(SKILL_SLOTS);
    expect(p.skills[SLOT.harvest_gift]?.ready).toBe(true);
    expect(p.cast).toBeNull();
  });

  it('a sweep spends mana, starts its cooldown and hits only what is in reach', () => {
    const s = createState();
    stage(s, [[s.player.x + 60, s.player.y], [s.player.x + 400, s.player.y]]);
    const spend = SKILLS.harvest_gift!.cost;
    const expectedDamage = skillBreakdown(s, SKILLS.harvest_gift!).total;
    expect(beginSkill(s, SLOT.harvest_gift, null, NO_MODIFIERS)).toBe('ok');
    expect(s.mana).toBe(PLAYER_MANA_MAX - spend);
    expect(s.skillBar[SLOT.harvest_gift]!.cooldown).toBe(SKILLS.harvest_gift!.cooldown);
    expect(s.skeletons[0]!.hp).toBe(66 - expectedDamage);
    expect(s.skeletons[1]!.hp).toBe(66); // 400px 远，够不着
  });

  it('a skill that cannot be paid for is refused for free', () => {
    const s = createState();
    stage(s, [[s.player.x + 60, s.player.y]]);
    s.mana = 3;
    expect(beginSkill(s, SLOT.harvest_gift, null, NO_MODIFIERS)).toBe('mana');
    expect(s.mana).toBe(3);
    expect(s.skillBar[SLOT.harvest_gift]!.cooldown).toBe(0);
    expect(s.skeletons[0]!.hp).toBe(66);
  });

  it('a cooling skill is refused, and becomes ready again when the cooldown expires', () => {
    const s = createState();
    stage(s, []);
    expect(beginSkill(s, SLOT.harvest_gift, null, NO_MODIFIERS)).toBe('ok');
    const afterFirst = s.mana;
    expect(beginSkill(s, SLOT.harvest_gift, null, NO_MODIFIERS)).toBe('cooling');
    expect(s.mana).toBe(afterFirst);
    tick(s, SKILLS.harvest_gift!.cooldown + 0.1);
    expect(s.skillBar[SLOT.harvest_gift]!.cooldown).toBe(0);
    expect(beginSkill(s, SLOT.harvest_gift, null, NO_MODIFIERS)).toBe('ok');
    expect(s.mana).toBe(afterFirst - SKILLS.harvest_gift!.cost);
  });

  it('empty and out-of-range slots are refused', () => {
    const s = createState();
    stage(s, []);
    // 7 格现在默认带满（Q 横扫 / W 冲锋 / T 冰锥 / F 火墙 / G 毒池 / V 水浪 / C 落雷），
    // 所以「空格子」要自己造一个 —— 断言的是空槽不扣蓝、不进冷却，不是某一格恰好空着。
    s.skillBar[5] = { id: null, cooldown: 0 };
    expect(beginSkill(s, 5, null, NO_MODIFIERS)).toBe('empty');
    expect(beginSkill(s, SKILL_SLOTS, null, NO_MODIFIERS)).toBe('empty');
    expect(beginSkill(s, -1, null, NO_MODIFIERS)).toBe('empty');
    expect(s.mana).toBe(PLAYER_MANA_MAX);
  });

  it('mana never regenerates on its own', () => {
    const s = createState();
    stage(s, []);
    beginSkill(s, SLOT.harvest_gift, null, NO_MODIFIERS);
    const spent = s.mana;
    tick(s, 12);
    expect(s.mana).toBe(spent);
    expect(s.skillBar[SLOT.harvest_gift]!.cooldown).toBe(0);
  });

  it('a skill kill drops loot exactly like a sword swing', () => {
    const s = createState();
    stage(s, [[s.player.x + 50, s.player.y]]);
    s.skeletons[0]!.hp = 10; // 横扫 38 一定诛杀
    beginSkill(s, SLOT.harvest_gift, null, NO_MODIFIERS);
    expect(s.skeletons[0]!.alive).toBe(false);
    expect(s.kills).toBe(1);
    expect(s.drops).toHaveLength(1);
    expect(s.lootLog).toHaveLength(1);
  });

  it('the dash is a DASH over time, not a teleport', () => {
    const s = createState();
    stage(s, []);
    arm(s, '10001'); // 神行线要大剑
    const startX = s.player.x;
    expect(beginSkill(s, SLOT.quick_step, { x: startX + 600, y: s.player.y }, NO_MODIFIERS)).toBe('ok');
    // 起手那一帧一步都还没走：冲锋是分帧推进的（用户：不能是瞬移）。
    expect(s.player.dash).not.toBeNull();
    expect(s.player.x).toBeCloseTo(startX, 5);
    tick(s, 0.1);
    const midway = s.player.x - startX;
    expect(midway).toBeGreaterThan(40);
    expect(midway).toBeLessThan(SKILLS.quick_step!.reach);
    expect(s.player.dash).not.toBeNull();
    tick(s, 0.3);
    expect(s.player.dash).toBeNull();
    expect(s.player.x - startX).toBeCloseTo(SKILLS.quick_step!.reach, 0);
  });

  it('the dash damages an enemy exactly once while passing through it', () => {
    const s = createState();
    const startX = s.player.x;
    stage(s, [[startX + 120, s.player.y]]);
    arm(s, '10001'); // 神行线要大剑
    const expectedDamage = skillBreakdown(s, SKILLS.quick_step!).total;
    beginSkill(s, SLOT.quick_step, { x: startX + 600, y: s.player.y }, NO_MODIFIERS);
    tick(s, 0.4);
    expect(s.player.x).toBeGreaterThan(startX + 150);
    expect(s.skeletons[0]!.hp).toBe(66 - expectedDamage);
  });

  it('a zero-length frame never cancels the dash', () => {
    // 浏览器里输入事件那一帧的 dt 可能是 0：旧判定「位移为 0 就算撞墙」会把冲锋当场砍掉
    //（playthrough 里实测只冲出 117px 就停了）。
    const s = createState();
    stage(s, []);
    arm(s, '10001'); // 神行线要大剑
    const startX = s.player.x;
    beginSkill(s, SLOT.quick_step, { x: startX + 600, y: s.player.y }, NO_MODIFIERS);
    step(s, 0, input());
    expect(s.player.dash).not.toBeNull();
    tick(s, 0.08);
    expect(s.player.dash).not.toBeNull();
    tick(s, 0.4);
    expect(s.player.dash).toBeNull();
    expect(s.player.x - startX).toBeCloseTo(SKILLS.quick_step!.reach, 0);
  });

  it('every skill leaves a distinguishable effect record behind', () => {
    const s = createState();
    stage(s, [[s.player.x + 60, s.player.y]]);
    beginSkill(s, SLOT.harvest_gift, null, NO_MODIFIERS);
    const kinds = s.skillFx.map((fx) => fx.kind);
    expect(kinds).toContain('emberRing');
    // 地面灼痕活得比闪光久：技能放完还能读出「刚才往哪扫的」。
    expect(kinds).toContain('emberMark');
    // 特效会自己过期，不会一直堆在状态里。
    tick(s, 3.6);
    expect(s.skillFx).toHaveLength(0);
  });

  it('the dash stops at the wall instead of teleporting through it', () => {
    const s = createState();
    s.player.x = 60;
    s.player.y = 470;
    stage(s, []);
    arm(s, '10001'); // 神行线要大剑
    const from = s.player.x;
    beginSkill(s, SLOT.quick_step, { x: 0, y: 470 }, NO_MODIFIERS);
    // 地图边界之外不可站：冲不出世界，也不会把玩家留在墙里。
    expect(s.player.x).toBeGreaterThan(0);
    expect(s.player.x).toBeLessThanOrEqual(from);
  });
});

describe('cast time and interruption', () => {
  it('the ice shard pins the player, then damages the corridor it aims down', () => {
    const s = createState();
    const px = s.player.x;
    const py = s.player.y;
    // 正前方 140px 一个靶子，正后方 140px 一个靶子。
    stage(s, [[px + 140, py], [px - 140, py]]);
    expect(beginSkill(s, SLOT.divine_edict, { x: px + 600, y: py }, NO_MODIFIERS)).toBe('ok');
    expect(s.cast).not.toBeNull();
    expect(projection(s).cast?.id).toBe('divine_edict');

    // 读条中给一个地面点击：玩家必须原地不动（和引导传送门同一套站桩）。
    tick(s, 0.2, { mouse: { x: px + 40, y: py + 200 }, pointerDown: true, pointerUp: true });
    expect(Math.hypot(s.player.x - px, s.player.y - py)).toBeLessThan(1);
    expect(s.cast).not.toBeNull();

    tick(s, SKILLS.divine_edict!.castTime);
    expect(s.cast).toBeNull();
    expect(s.skeletons[0]!.hp).toBe(66 - SKILLS.divine_edict!.damage);
    expect(s.skeletons[1]!.hp).toBe(66); // 背后的靶子不在走廊里
  });

  it('a normal hit no longer interrupts the cast', () => {
    const s = createState();
    stage(s, [[s.player.x + 140, s.player.y]]);
    beginSkill(s, SLOT.divine_edict, { x: s.player.x + 600, y: s.player.y }, NO_MODIFIERS);
    const spent = s.mana;
    // 普攻 / 怪物出刀：只写 hurt（闪红），不带 breaksCast。
    damagePlayer(s, 8, { source: monsterSource('100001') }, s.player);
    expect(s.player.hurt).toBeGreaterThan(0);
    expect(s.player.castBreak).toBe(false);
    advanceCast(s, 0.05, NO_MODIFIERS);
    expect(s.cast).not.toBeNull();
    expect(s.mana).toBe(spent);
    expect(s.skeletons[0]!.hp).toBe(66);
  });

  it('a skill hit tagged interrupt=0 does not interrupt the cast either', () => {
    const s = createState();
    stage(s, []);
    const def = skillDef('divine_edict')!;
    expect(def.interrupt).toBe(false);
    beginSkill(s, SLOT.divine_edict, { x: s.player.x + 600, y: s.player.y }, NO_MODIFIERS);
    damagePlayer(s, 8, {
      source: playerSource(def.id, def.name, 'foe'), breaksCast: def.interrupt,
    }, s.player);
    expect(s.player.castBreak).toBe(false);
    advanceCast(s, 0.05, NO_MODIFIERS);
    expect(s.cast).not.toBeNull();
  });

  it('a skill hit tagged interrupt=1 breaks the cast without refunding mana or the cooldown', () => {
    const s = createState();
    stage(s, []);
    const breaker = skillDef('quick_step')!;
    expect(breaker.interrupt).toBe(true);
    beginSkill(s, SLOT.divine_edict, { x: s.player.x + 600, y: s.player.y }, NO_MODIFIERS);
    const spent = s.mana;
    damagePlayer(s, 8, {
      source: playerSource(breaker.id, breaker.name, 'foe'), breaksCast: breaker.interrupt,
    }, s.player);
    expect(s.player.castBreak).toBe(true);
    advanceCast(s, 0.05, NO_MODIFIERS);
    expect(s.cast).toBeNull();
    expect(s.mana).toBe(spent);
    expect(s.skillBar[SLOT.divine_edict]!.cooldown).toBeGreaterThan(0);
  });

  it('a dodge also breaks the cast', () => {
    const s = createState();
    stage(s, []);
    beginSkill(s, SLOT.divine_edict, { x: s.player.x + 300, y: s.player.y }, NO_MODIFIERS);
    tick(s, 0.1, { dodge: true });
    expect(s.cast).toBeNull();
    expect(s.player.dodge).toBeGreaterThan(0);
  });

  it('a finished run refuses every skill, and a channelled portal blocks casting', () => {
    const s = createState();
    stage(s, []);
    s.channel = 0;
    expect(beginSkill(s, SLOT.harvest_gift, null, NO_MODIFIERS)).toBe('busy');
    s.channel = null;
    s.gameOver = true;
    expect(beginSkill(s, SLOT.harvest_gift, null, NO_MODIFIERS)).toBe('ended');
    s.gameOver = false;
    s.extracted = true;
    expect(beginSkill(s, SLOT.harvest_gift, null, NO_MODIFIERS)).toBe('ended');
  });
});

describe('blue potions', () => {
  it('restore mana slowly and consume one BAG ITEM per drink', () => {
    const s = createState();
    stage(s, []);
    s.mana = 40;
    expect(drinkPotion(s)).toBe(true);
    // 药是背包物品（8.3）：喝一瓶，背包里就少一瓶（没有第二份计数器）。
    expect(countConsumable(s.runInventory, POTION_MP_ID)).toBe(POTION_COUNT - 1);
    tick(s, POTION_SECONDS / 2);
    const half = s.mana;
    expect(half).toBeGreaterThan(40);
    expect(half).toBeLessThan(PLAYER_MANA_MAX);
    tick(s, POTION_SECONDS);
    // 法力上限从 100 提到 200 后，一瓶蓝药（+60）不再能回满：
    // 期望值改成「起始值 + 表里的回复量」，上限仍由 `Math.min` 兜住。
    // 分帧累加有浮点残差，按 5 位小数比。
    expect(s.mana).toBeCloseTo(Math.min(s.maxMana, 40 + POTION_MANA), 5);
    expect(s.manaSurge).toBe(0);
  });

  it('are not wasted at full mana or when the bag has none', () => {
    const s = createState();
    stage(s, []);
    expect(drinkPotion(s)).toBe(false);
    expect(countConsumable(s.runInventory, POTION_MP_ID)).toBe(POTION_COUNT);
    s.mana = 10;
    // 把背包里的蓝药全扔掉：拒绝必须免费，法力与背包都不动。
    s.runInventory.bag = s.runInventory.bag.filter((it) => it.defId !== POTION_MP_ID);
    expect(drinkPotion(s)).toBe(false);
    expect(s.mana).toBe(10);
    expect(countConsumable(s.runInventory, POTION_MP_ID)).toBe(0);
  });

  it('a second bottle while the first is still working is refused (no stacking)', () => {
    const s = createState();
    stage(s, []);
    s.mana = 40;
    expect(drinkPotion(s)).toBe(true);
    expect(drinkPotion(s)).toBe(false);
    expect(countConsumable(s.runInventory, POTION_MP_ID)).toBe(POTION_COUNT - 1);
  });

  it('a restart refills mana and cooldowns but NOT the potion bag', () => {
    const s = createState();
    stage(s, []);
    beginSkill(s, SLOT.harvest_gift, null, NO_MODIFIERS);
    s.mana = 40;
    expect(drinkPotion(s)).toBe(true); // 喝掉一瓶
    const left = countConsumable(s.runInventory, POTION_MP_ID);
    expect(left).toBe(POTION_COUNT - 1);
    reset(s);
    expect(s.mana).toBe(PLAYER_MANA_MAX);
    // 药是物品：重开一局不会凭空补满，喝掉的就是喝掉了（5.2 的消耗品出口）。
    expect(countConsumable(s.runInventory, POTION_MP_ID)).toBe(left);
    expect(s.cast).toBeNull();
    for (const slot of s.skillBar) expect(slot.cooldown).toBe(0);
  });

  it('cooldowns tick through the shared frame timer, not by the skill itself', () => {
    const s = createState();
    stage(s, []);
    arm(s, '10001'); // 神行线要大剑
    beginSkill(s, SLOT.quick_step, null, NO_MODIFIERS);
    const before = s.skillBar[SLOT.quick_step]!.cooldown;
    tickSkills(s, 1);
    expect(s.skillBar[SLOT.quick_step]!.cooldown).toBeCloseTo(before - 1, 5);
  });
});

describe('art wiring', () => {
  it('every skill resolves to a voxel icon (no text glyphs in the HUD)', () => {
    for (const def of Object.values(SKILLS)) {
      const model = skillModel(def.icon);
      expect(model, `${def.id} 缺体素图标`).not.toBeNull();
      expect(model!.voxels.length).toBeGreaterThan(5);
    }
    expect(skillModel('no-such-skill')).toBeNull();
  });

  // docs/design/starmap-skills.md §4.7：形状先于颜色，同形态技能不许撞脸。
  it('兵燹五技能各有独立图标', () => {
    const ids = ['ember_bolt', 'harvest_gift', 'forge_burst', 'ult_ares', 'ult_hephaestus'];
    const icons = ids.map((id) => {
      const def = SKILLS[id];
      expect(def, `${id} 不在技能库里`).toBeDefined();
      expect(skillModel(def!.icon), `${id} 的图标解析不到体素模型`).not.toBeNull();
      return def!.icon;
    });
    expect(new Set(icons).size).toBe(ids.length);
  });

  it('怒海吞天：浪头扫到谁才伤谁，远处目标在浪到达前不掉血', () => {
    const s = createState();
    stage(s, [[100, 0], [400, 0]]);
    expect(SKILLS.ult_poseidon).toBeDefined();
    s.waves.push({
      defId: 'ult_poseidon', ownerId: s.player.id,
      x: 0, y: 0, dirX: 1, dirY: 0,
      reach: 480, width: 110, damage: 20,
      max: 2.4, startedAt: s.t, front: 0,
    });
    // u=0.2 → front≈117：近处 along=100 被扫到，远处 along=400 还没到。
    s.t += 2.4 * 0.2;
    updateWaves(s);
    expect(s.skeletons[0]!.hp).toBeLessThan(66);
    expect(s.skeletons[1]!.hp).toBe(66);
    // u=0.82 → front=480：远处这时才掉血，且只结算一次。
    s.t += 2.4 * (0.82 - 0.2);
    updateWaves(s);
    expect(s.skeletons[1]!.hp).toBeLessThan(66);
    const after = s.skeletons[1]!.hp;
    updateWaves(s);
    expect(s.skeletons[1]!.hp).toBe(after);
  });
});

describe('武器门禁（2026-12-09）', () => {
  /** [技能, 需要的武器行, 拿错的武器行]：六条权能线各取一个基础技。 */
  const LINES: readonly [string, string, string][] = [
    ['spark_call', '60001', '20001'],   // 天威 → 法杖
    ['tide_splash', '60001', '10001'],  // 沧溟 → 法杖
    ['ember_bolt', '60001', '20001'],   // 兵燹 → 法杖
    ['frost_dust', '10001', '60001'],   // 霜序 → 大剑
    ['quick_step', '10001', '60001'],   // 神行 → 大剑
    ['sun_arrow', '20001', '10001'],    // 双曜 → 弓
  ];

  for (const [id, good, wrong] of LINES) {
    it(`${id} 只认自己的武器：拒绝免费、HUD 置灰、换对了就能放`, () => {
      const s = createState();
      stage(s, []);
      s.skillBar[0] = { id, cooldown: 0 };
      s.mana = PLAYER_MANA_MAX;
      const def = SKILLS[id]!;
      arm(s, wrong);
      expect(skillWeaponAllowed(s, def)).toBe(false);
      expect(skillReady(s, s.skillBar[0]!)).toBe(false);
      expect(projection(s).skills[0]?.ready).toBe(false);
      expect(beginSkill(s, 0, null, NO_MODIFIERS)).toBe('weapon');
      expect(s.mana).toBe(PLAYER_MANA_MAX);
      expect(s.skillBar[0]!.cooldown).toBe(0);
      expect(s.toast?.text).toContain('需要');
      arm(s, good);
      expect(skillReady(s, s.skillBar[0]!)).toBe(true);
      expect(beginSkill(s, 0, null, NO_MODIFIERS)).toBe('ok');
    });
  }

  it('空手与损坏武器都放不出技能', () => {
    const s = createState();
    stage(s, []);
    s.skillBar[0] = { id: 'spark_call', cooldown: 0 };
    s.runInventory.equipped[0] = null;
    syncWeaponSlots(s);
    expect(beginSkill(s, 0, null, NO_MODIFIERS)).toBe('weapon');
    arm(s, '60001');
    s.runInventory.equipped[0] = { uid: 'broken-staff', defId: '60001', durability: 0 };
    expect(beginSkill(s, 0, null, NO_MODIFIERS)).toBe('weapon');
    expect(s.mana).toBe(PLAYER_MANA_MAX);
  });

  it('空手不能攻击，但可破坏物仍然能砸', () => {
    const s = createState();
    const sk = s.skeletons[0]!;
    sk.x = s.player.x + 40;
    sk.y = s.player.y;
    const hpBefore = sk.hp;
    s.targetEnemy = 0;
    s.attackOrder = true;
    step(s, 1 / 60, input());
    expect(s.attacks).toBe(0);
    expect(sk.hp).toBe(hpBefore);
    expect(s.attackOrder).toBe(false);
    expect(s.toast?.text).toContain('空手不能攻击');
    // 空手唯一允许的破坏行为：点击箱子照常下达破坏意图。
    const obj = s.destructibles[0]!;
    orderSmash(s, obj);
    expect(s.smashTarget).toBe(obj.uid);
  });
});

describe('口径 B：技能效果 = 原数值 + 三类系数加成', () => {
  it('三类加成按加法相加，且系数来自 skill.xlsx', () => {
    const s = createState();
    const def = SKILLS.rend_formation!;
    const b = skillBreakdown(s, def);
    expect(b.base).toBe(def.damage);
    // 口径：每一项加成单独去尾，最终效果也是整数，不四舍五入。
    expect(b.atkBonus).toBe(Math.trunc(b.attackPower * def.atkScale));
    expect(b.spellBonus).toBe(Math.trunc(b.spellPower * def.spellScale));
    expect(b.healBonus).toBe(Math.trunc(b.healPower * def.healScale));
    expect(b.total).toBe(Math.trunc(b.base + b.atkBonus + b.spellBonus + b.healBonus));
    expect(Number.isInteger(b.total)).toBe(true);
    expect(def.atkScale).toBeGreaterThan(0);
    expect(def.spellScale).toBe(0);
  });

  it('星图力量点数会抬高物理技能效果', () => {
    const plain = createState();
    const buffed = createState();
    deployRun(buffed, { stars: { skills: [], nodes: ['ares_base_n1'] } });
    const def = SKILLS.rend_formation!;
    expect(skillBreakdown(buffed, def).total)
      .toBeGreaterThan(skillBreakdown(plain, def).total);
  });

  it('法术技能吃法术强度、不吃普攻伤害系数', () => {
    const s = createState();
    const def = SKILLS.divine_edict ?? skillDef('divine_edict')!;
    expect(def.spellScale).toBeGreaterThan(0);
    expect(def.atkScale).toBe(0);
    const b = skillBreakdown(s, def);
    expect(b.atkBonus).toBe(0);
    expect(b.total).toBeCloseTo(def.damage + b.spellPower * def.spellScale, 6);
  });
});
