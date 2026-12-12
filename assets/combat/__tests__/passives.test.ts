/**
 * 星图铭刻 v4（`docs/design/starmap-skills.md` §5）的独立验收。
 *
 * 一条表一个生成物、一张注册表一个统一结算模块；这里逐条验 10 条已落地铭刻的
 * 派生 / 逐帧状态 / 占栏拒绝，以及三处 S 层状态确实进了 hash。
 */
import { describe, expect, it } from 'vitest';
import { starmap } from '../../resource/generated/starmap.ts';
import { passive } from '../../resource/generated/passive.ts';
import { createState, createModifiers } from '../simulation.ts';
import { hashGameState } from '../../net/state-hash.ts';
import { beginSkill, passiveRow, skillReady } from '../skills.ts';
import { applyStatus } from '../status.ts';
import { deriveFrom } from '../attributes.ts';
import {
  attackIntervalMul, capOf, dodgeCdMul, firstStrikeCap, firstStrikePct,
  hasPassive, isSilentSmash, moveSpeedMul, onDirectHit, passiveIdsOf, rangeBonus,
  skillCdMul, stackCap, stackPower, statOf, statusDurationMul,
  EXFIL_THRESHOLD, OUT_OF_COMBAT_IDLE, noteCombat,
  playerVisionRadius, repairTimeMul, updatePassives, visionBonusPx, windowMoveMul,
} from '../passives.ts';
import { beginRepair } from '../consumables.ts';
import { createRemotePlayer } from '../players.ts';
import { visibilityViewers } from '../visibility.ts';
import { createSkillBar } from '../state.ts';
import { VISION_BASE_CELLS } from '../sight.ts';
import { PASSIVE_ICON_RECTS } from '../../game/passive-icons.generated.ts';
import { createStarMap, createStarState, unlockedSkills } from '../../talent/index.ts';
import { constellation } from '../../resource/generated/constellation.ts';

/** 找到指向某铭刻的被动节点 id。 */
function nodeOf(id: string): string {
  const row = starmap.find((r) => r.passive_id === id);
  if (row === undefined) throw new Error(`no node for ${id}`);
  return row.id;
}
function withMark(id: string) {
  const s = createState();
  s.player.starNodes = [nodeOf(id)];
  return s;
}

describe('注册表与已接上的铭刻', () => {
  it('12 行全部接上，无挂起行；冬藏参与结算', () => {
    expect(passive).toHaveLength(12);
    expect(passive.filter((r) => r.blocked_by !== '')).toHaveLength(0);
    const s = createState();
    s.player.starNodes = [nodeOf('ares_oath'), nodeOf('demeter_oath')];
    expect(passiveIdsOf(s.player)).toEqual(['ares_oath', 'demeter_oath']);
    expect(hasPassive(s.player, 'demeter_oath')).toBe(true);
  });

  it('匠手已接上：铭刻生效，判定层与 V 层共用同一份静音判据', () => {
    const marked = withMark('hephaestus_oath').player;
    expect(passiveIdsOf(marked)).toEqual(['hephaestus_oath']);
    expect(isSilentSmash(marked)).toBe(true);
    expect(isSilentSmash(withMark('ares_oath').player)).toBe(false);
    expect(createSkillBar(['hephaestus_oath'])[0]!.id).toBe('hephaestus_oath');
  });

  it('statOf / capOf 只读注册表，同轴取最强不相乘', () => {
    expect(statOf(withMark('ares_oath').player, 'status_duration_self')).toBeCloseTo(-0.3);
    expect(statOf(withMark('ares_oath').player, 'range_px')).toBe(0);
    expect(capOf('first_strike_pct')).toBe(100);
    expect(stackCap()).toBe(3);
  });
});

describe('常驻派生类铭刻', () => {
  it('不熄：自身负面状态时长 -30%，元素附着不受影响', () => {
    const s = withMark('ares_oath');
    expect(statusDurationMul(s.player)).toBeCloseTo(0.7);
    applyStatus(s.player, 'root');
    expect(s.player.statuses[0]!.left).toBeCloseTo(s.player.statuses[0]!.total);
    expect(s.player.statuses[0]!.total).toBeLessThan(3);
  });

  it('雷眼：只给带它的玩家自己 +2 格，全局基础不动', () => {
    const s = withMark('zeus_oath');
    const base = VISION_BASE_CELLS * 32;
    expect(visionBonusPx(s.player)).toBe(64);
    updatePassives(s, 1 / 24);
    expect(s.visionRadius).toBe(base);
    expect(playerVisionRadius(s.player, s.visionRadius)).toBe((VISION_BASE_CELLS + 2) * 32);
    const peer = createRemotePlayer('p1', '', { x: 0, y: 0 });
    peer.starNodes = [];
    s.players.push(peer);
    const viewers = visibilityViewers(s);
    expect(viewers.find((v) => v.id === 'p0')!.radius).toBe(512);
    expect(viewers.find((v) => v.id === 'p1')!.radius).toBe(448);
  });

  it('威仪 / 日轮 / 先见 / 疾影 / 猎径各自读自己的参数', () => {
    expect(skillCdMul(withMark('hera_oath').player)).toBeCloseTo(0.92);
    expect(attackIntervalMul(withMark('apollo_oath').player)).toBeCloseTo(0.9);
    expect(dodgeCdMul(withMark('athena_oath').player)).toBeCloseTo(0.8);
    expect(moveSpeedMul(withMark('hermes_oath').player)).toBeCloseTo(1.08);
    expect(rangeBonus(withMark('artemis_oath').player)).toBe(40);
    expect(createModifiers([nodeOf('artemis_oath')]).meleeRangeBonus()).toBe(40);
  });
});

describe('冬藏：修复时间 ×0.6（2026-12-12 接上）', () => {
  /** 一件磨损的白剑 + 一叠白锉刀，够 `beginRepair()` 的品质门禁。 */
  function repairReady(s: ReturnType<typeof createState>): void {
    s.player.runInventory.bag = [
      { uid: 'tool-a', defId: '30004', count: 3, container: 'bag', col: 0, row: 0 },
    ];
    s.player.runInventory.equipped[0] = {
      uid: 'weapon-a', defId: '10001', damage: 22, durability: 60,
    };
  }

  it('倍率只读 starNodes：带冬藏起手 3 秒，不带仍是表值 5 秒', () => {
    expect(repairTimeMul(createState().player)).toBe(1);
    const marked = withMark('demeter_oath');
    expect(repairTimeMul(marked.player)).toBeCloseTo(0.6);
    repairReady(marked);
    const r = beginRepair(marked, marked.player, 'tool-a', 0);
    expect(r).not.toBeNull();
    expect(r!.seconds).toBeCloseTo(3);

    const plain = createState();
    repairReady(plain);
    expect(beginRepair(plain, plain.player, 'tool-a', 0)!.seconds).toBe(5);
  });
});

describe('叠潮：命中叠层与衰减', () => {
  it('上限 3 层，3s 未命中每 0.5s 掉一层，两条派生值同时加', () => {
    const s = withMark('poseidon_oath');
    for (let i = 0; i < 5; i += 1) onDirectHit(s, s.player, 'sk:0', false);
    expect(s.player.passiveState.stacks).toBe(3);
    expect(stackPower(s.player, 3)).toBe(3);
    const d = deriveFrom(s.runInventory, s.player.starNodes, 3);
    const base = deriveFrom(s.runInventory, s.player.starNodes);
    expect(d.physicalDamage - base.physicalDamage).toBe(3);
    expect(d.spellDamage - base.spellDamage).toBe(3);
    updatePassives(s, 3.5);
    expect(s.player.passiveState.stacks).toBe(2);
    onDirectHit(s, s.player, 'sk:0', false);
    expect(s.player.passiveState.stackIdle).toBe(0);
    expect(s.player.passiveState.stacks).toBe(3);
  });
});

describe('润泽：脱战窗口', () => {
  it('必须先参战，脱战 5s 只给一次 3s 窗口，不无限续', () => {
    const s = withMark('aphrodite_oath');
    expect(windowMoveMul(s.player)).toBeCloseTo(1.2);
    // 没打过仗，等再久也不触发。
    updatePassives(s, 30);
    expect(s.player.passiveState.window).toBe(0);
    noteCombat(s.player);
    updatePassives(s, EXFIL_THRESHOLD - 1);
    expect(s.player.passiveState.window).toBe(0);
    updatePassives(s, 1.01);
    expect(s.player.passiveState.window).toBeGreaterThan(0);
    updatePassives(s, 3.01);
    expect(s.player.passiveState.window).toBe(0);
    expect(s.player.passiveState.outOfCombat).toBe(OUT_OF_COMBAT_IDLE);
    updatePassives(s, 30);
    expect(s.player.passiveState.window).toBe(0);
  });

  it('纯状态施加不算参战（受伤统一由 damagePlayer 覆盖）', () => {
    const s = withMark('aphrodite_oath');
    noteCombat(s.player);
    updatePassives(s, EXFIL_THRESHOLD - 1);
    applyStatus(s.player, 'root');
    expect(s.player.passiveState.outOfCombat).toBeCloseTo(EXFIL_THRESHOLD - 1);
  });
});

describe('醉眼：每目标首次普攻命中', () => {
  it('玩家 500 HP → 30 点，同目标 10s 冷却，含怪', () => {
    const s = withMark('dionysus_oath');
    expect(firstStrikePct(s.player)).toBeCloseTo(0.06);
    expect(firstStrikeCap()).toBe(100);
    expect(onDirectHit(s, s.player, 'p:p0', true)).toBe(30);
    expect(onDirectHit(s, s.player, 'p:p0', true)).toBe(0);
    expect(onDirectHit(s, s.player, 'sk:0', true)).toBe(Math.trunc(s.skeletons[0]!.maxHp * 0.06));
    expect(s.player.passiveState.firstStrikeCd).toHaveLength(2);
    expect(s.player.passiveState.firstStrikeCd[0]!.key < s.player.passiveState.firstStrikeCd[1]!.key).toBe(true);
    updatePassives(s, 10.01);
    expect(s.player.passiveState.firstStrikeCd).toHaveLength(0);
    expect(onDirectHit(s, s.player, 'p:p0', true)).toBe(30);
  });

  it('技能命中不算普攻，但会叠潮 / 清脱战计时', () => {
    const s = withMark('dionysus_oath');
    expect(onDirectHit(s, s.player, `sk:0`, false)).toBe(0);
    expect(s.player.passiveState.firstStrikeCd).toHaveLength(0);
    expect(s.player.passiveState.outOfCombat).toBe(0);
  });
});

describe('占栏与免费拒绝', () => {
  const map = createStarMap(starmap, constellation);

  it('unlockedSkills 按点亮顺序输出 passive_id，冬藏接上后同样占栏', () => {
    const st = createStarState();
    st.picks = [nodeOf('ares_oath'), nodeOf('demeter_oath')];
    const ids = unlockedSkills(st, map);
    expect(ids).toEqual(['ares_oath', 'demeter_oath']);
    const bar = createSkillBar(ids);
    expect(bar[0]!.id).toBe('ares_oath');
    expect(bar[1]!.id).toBe('demeter_oath');
    expect(passiveRow('ares_oath')?.name).toBe('不熄');
    expect(passiveRow('harvest_gift')).toBeNull();
  });

  it('被动格不能起手、不扣蓝、不进冷却', () => {
    const s = createState();
    s.skillBar = createSkillBar([nodeOf('ares_oath')]);
    // createSkillBar 收的是铭刻 id，直接给一份带铭刻的栏位。
    s.skillBar[0]!.id = 'ares_oath';
    expect(skillReady(s, s.skillBar[0]!)).toBe(false);
    const before = s.mana;
    expect(beginSkill(s, 0, null, createModifiers([]))).toBe('passive');
    expect(s.mana).toBe(before);
    expect(s.skillBar[0]!.cooldown).toBe(0);
  });

  it('12 个铭刻各有一枚烘焙好的专属图标', () => {
    expect(Object.keys(PASSIVE_ICON_RECTS).sort()).toEqual(passive.map((row) => row.id).sort());
  });

  it('证红：passiveState 改动会改变全状态 hash', () => {
    const s = withMark('poseidon_oath');
    onDirectHit(s, s.player, 'sk:0', false);
    const a = hashGameState(s, 1);
    s.player.passiveState.stacks = 2;
    expect(hashGameState(s, 1)).not.toBe(a);
  });
});
