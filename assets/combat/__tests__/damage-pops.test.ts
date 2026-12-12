/**
 * 伤害跳字（2026-12-04）：只画与我相关的四类，玩家交锋大字 / 怪物交锋小字。
 *
 * 另一条同样重要的护栏：跳字是纯表现，绝不能进帧同步 hash —— 两端各自只画
 * 与自己相关的那几条，若它进了 `S` 的指纹，联机当场报假分叉。
 */
import { describe, expect, it } from 'vitest';
import { arena } from '../../resource/maps/arena.generated.ts';
import { hashGameState } from '../../net/state-hash.ts';
import { damagePlayer, damageSkeleton, swingAtTarget } from '../attack.ts';
import {
  damagePopStyle, DAMAGE_POP_COLOR_INCOMING, DAMAGE_POP_COLOR_OUTGOING,
  DAMAGE_POP_LIFE, DAMAGE_POP_SIZE_MONSTER, DAMAGE_POP_SIZE_PLAYER,
  tickDamagePops,
} from '../effects.ts';
import { NO_MODIFIERS } from '../modifiers.ts';
import { createRemotePlayer } from '../players.ts';
import { syncWeaponSlots } from '../state.ts';
import { monsterSource, playerSource, WORLD_SOURCE } from '../source.ts';
import {
  createState, deployRun, setArena, type GameState, type Player,
} from '../simulation.ts';

const ME = 'user-a';
const FOE = 'user-b';

function twoSeats(): { s: GameState; me: Player; foe: Player } {
  const s = createState();
  setArena(s, arena);
  s.online = true;
  s.player.id = ME;
  s.me = ME;
  deployRun(s, { kind: 'pvpve', seed: 1234 });
  const me = s.player;
  const foe = createRemotePlayer(FOE, FOE, s.map.spawn, undefined, s.world);
  foe.x = me.x + 60;
  foe.y = me.y;
  foe.intent.target = { x: foe.x, y: foe.y };
  s.players = [me, foe];
  s.skeletons = [{
    x: me.x + 90, y: me.y, homeX: me.x + 90, homeY: me.y, hp: 200, maxHp: 200, alive: true,
    attackCd: 999, hit: 0, bob: 0, face: Math.PI / 2, swing: 0,
    stride: 0, moving: false, monsterId: '100001', path: [], repath: 999,
    statuses: [], awake: true, goal: 'none',
  }];
  s.drops = [];
  s.destructibles = [];
  s.damagePops.length = 0;
  me.invuln = 0;
  foe.invuln = 0;
  // 空手无基础攻击力，夹具要显式装剑才能让 swingAtTarget 产生跳字。
  me.runInventory.equipped[0] = { uid: 'fixture-sword', defId: '10001' };
  syncWeaponSlots(s);
  return { s, me, foe };
}

describe('两个伤害出口都留下跳字事件', () => {
  it('我普攻打怪：事件标出施法者、数值等于实际扣血，画小字', () => {
    const { s } = twoSeats();
    const hp = s.skeletons[0]!.hp;
    swingAtTarget(s, 0, NO_MODIFIERS);
    expect(s.damagePops).toHaveLength(1);
    const pop = s.damagePops[0]!;
    expect(pop.target).toBe('monster');
    expect(pop.fromPlayerId).toBe(ME);
    expect(pop.amount).toBeCloseTo(hp - s.skeletons[0]!.hp, 5);
    expect(damagePopStyle(pop, ME)).toEqual({
      size: DAMAGE_POP_SIZE_MONSTER, color: DAMAGE_POP_COLOR_OUTGOING,
    });
  });

  it('我打其他玩家：大字；其他玩家打我：大字且红色', () => {
    const { s, me, foe } = twoSeats();
    damagePlayer(s, 20, { source: playerSource('sword', '长剑', ME), invuln: false }, foe);
    expect(damagePopStyle(s.damagePops[0]!, ME)).toEqual({
      size: DAMAGE_POP_SIZE_PLAYER, color: DAMAGE_POP_COLOR_OUTGOING,
    });
    s.damagePops.length = 0;
    damagePlayer(s, 20, { source: playerSource('sword', '长剑', FOE), invuln: false }, me);
    expect(damagePopStyle(s.damagePops[0]!, ME)).toEqual({
      size: DAMAGE_POP_SIZE_PLAYER, color: DAMAGE_POP_COLOR_INCOMING,
    });
  });

  it('怪物打我：小字且红色', () => {
    const { s, me } = twoSeats();
    damagePlayer(s, 20, { source: monsterSource('100001'), invuln: false }, me);
    const pop = s.damagePops[0]!;
    expect(pop.targetPlayerId).toBe(ME);
    expect(pop.amount).toBeCloseTo(20, 5);
    expect(damagePopStyle(pop, ME)).toEqual({
      size: DAMAGE_POP_SIZE_MONSTER, color: DAMAGE_POP_COLOR_INCOMING,
    });
  });
});

describe('只显示与我相关的四类', () => {
  it('别人打怪、怪打别人、环境打我都不画', () => {
    const { s, me, foe } = twoSeats();
    damageSkeleton(s, 0, 10, {
      knockback: 0, source: playerSource('harvest_gift', '烬火环', FOE),
    });
    damagePlayer(s, 20, {
      source: monsterSource('100001'), invuln: false,
    }, foe);
    damagePlayer(s, 20, { source: WORLD_SOURCE, invuln: false }, me);
    expect(s.damagePops).toHaveLength(3);
    for (const pop of s.damagePops) expect(damagePopStyle(pop, ME)).toBeNull();
  });
});

describe('纯表现：不进帧同步指纹，寿命按 dt 衰减', () => {
  it('状态里多一批跳字，hash 逐位相同', () => {
    const a = twoSeats().s;
    const b = twoSeats().s;
    damagePlayer(a, 20, { source: monsterSource('100001'), invuln: false }, a.player);
    // b 扣同样的血但不留跳字，两边 S 完全一致。
    damagePlayer(b, 20, { source: monsterSource('100001'), invuln: false }, b.player);
    b.damagePops.length = 0;
    expect(a.damagePops).toHaveLength(1);
    expect(hashGameState(a, 1)).toBe(hashGameState(b, 1));
  });

  it('超过存活秒数后队列清空', () => {
    const { s, me } = twoSeats();
    damagePlayer(s, 20, { source: monsterSource('100001'), invuln: false }, me);
    tickDamagePops(s, DAMAGE_POP_LIFE * 0.4);
    expect(s.damagePops).toHaveLength(1);
    expect(s.damagePops[0]!.life).toBeLessThan(DAMAGE_POP_LIFE);
    tickDamagePops(s, DAMAGE_POP_LIFE);
    expect(s.damagePops).toHaveLength(0);
  });
});
