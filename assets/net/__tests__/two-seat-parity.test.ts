/**
 * 两座位闭环回归：一台帧钟服务器 + 两个各自跑 `stepAll()` 的客户端。
 *
 * 复现的线上故障（2026-11-22 用户报的 PVP 不同步）：
 *   「A 砸箱子，A 砸开了 B 一直砸不开；A 砍骷髅，A 掉血 B 不掉血。」
 *
 * 根因在旧的**输入装配层**：`advanceNet` 按 `netPlayerId` 把服务器帧表拆成
 * 「本机 input + 远端表」，`simulation.ts::collectInputs` 又只给本机垫空帧。
 * v2 里「这一帧某人不在表里」= 他没操作，本该对所有人按空输入推进；旧实现却让
 * 远端安静帧整帧 `continue`。于是 A 站着砸箱 / 等普攻冷却 / 走最后几步的那些
 * 帧只在 A 端推进 —— 两端跑同一份源码却得到两份不同的世界。
 *
 * 现在生产与测试共用 `net/assemble-inputs.ts::assembleInputs()`：整张帧表按
 * `s.players` 展开成完整 `I_all`，`stepAll()` 只认这张表，不认识本机身份。
 * 为什么必须手写这条链路：单进程单玩家永远发现不了「本机 / 远端不对等」，
 * 也只有真帧钟 + 真缺席帧才能覆盖 `intent-filter.ts`「没有操作就不发包」的形态。
 */
import { describe, expect, it } from 'vitest';
import { arena } from '../../resource/maps/arena.generated.ts';
import {
  createModifiers, createState, deployRun, setArena, stepAll, updateView,
  EMPTY_STEP_INPUT, type GameState, type StepInput,
} from '../../combat/simulation.ts';
import { createRemotePlayer, nearestPlayer, withPlayer } from '../../combat/players.ts';
import { updatePortalSchedule } from '../../combat/extraction.ts';
import { beginSmash } from '../../combat/destructibles.ts';
import { onDirectHit } from '../../combat/passives.ts';
import { canPlayerSee, visibilityViewers } from '../../combat/visibility.ts';
import { fireProjectile } from '../../combat/projectile-runtime.ts';
import { collectDrop } from '../../combat/run-inventory.ts';
import { attributePointsFrom, gearMoveSpeedOf, gearReductionOf } from '../../combat/attributes.ts';
import { applyElementToPlayer, spawnBarrier, spawnZone } from '../../combat/reactions.ts';
import { playerSource } from '../../combat/source.ts';
import { SMASH_RANGE, dropQualityRank, nextDropUid, nextZoneUid, vitalsOf } from '../../combat/state.ts';
import { damageSkeleton } from '../../combat/attack.ts';
import { WORLD_SOURCE } from '../../combat/source.ts';
import { hashGameParts, hashGameState } from '../../net/state-hash.ts';
import { NET_HZ } from '../../net/step-clock.ts';
import { advanceFrame, createFrameLog, submitIntent } from '../../net/frame-log.ts';
import { emptyInputFrame, toStepInput, type InputFrame } from '../../net/input-frame.ts';
import { assembleInputs } from '../../net/assemble-inputs.ts';
import {
  accept, canStep, createSyncDriver, take, type SyncDriver,
} from '../../net/sync-driver.ts';

const DT = 1 / NET_HZ;
const TICKS = 300;
const A = 'user-a';
const B = 'user-b';

type Spot = { x: number; y: number };
type Seat = { id: string; state: GameState; driver: SyncDriver };

function makeClient(me: string, peer: string): GameState {
  const s = createState();
  setArena(s, arena);
  s.online = true;
  s.player.id = me;
  s.me = me;
  deployRun(s, { kind: 'pvpve', seed: 1234 });
  s.players = [s.player, createRemotePlayer(peer, peer, s.map.spawn, undefined, s.world)];
  return s;
}

/** 两端的世界从同一组坐标出发：本用例只测「输入缺席」，不测出生点。 */
function placeBoth(a: GameState, b: GameState, spots: Record<string, Spot>): void {
  for (const s of [a, b]) {
    for (const p of s.players) {
      const at = spots[p.id];
      if (!at) continue;
      p.x = at.x;
      p.y = at.y;
      p.face = 0;
      p.intent.target = { x: at.x, y: at.y };
      p.intent.moveMode = 'idle';
      p.intent.path = [];
    }
  }
}

function seat(me: string, peer: string): Seat {
  return { id: me, state: makeClient(me, peer), driver: createSyncDriver(0, 1) };
}

/**
 * 武器门禁夹具（2026-12-09）：两端给 A 装同一把表内武器（默认大剑），
 * 实例主词条钉在 22，让普攻断言仍是旧空手基线；`weaponSlots` 进 hash。
 */
function armBoth(a: GameState, b: GameState, defId = '10001'): void {
  for (const st of [a, b]) {
    const p = st.players.find((q) => q.id === A)!;
    p.runInventory.equipped[0] = { uid: 'weapon-a', defId, damage: 22, spell: 0 };
    p.weaponSlots[0] = defId;
    p.activeWeaponSlot = 0;
    p.runInventory.activeWeaponSlot = 0;
  }
}

/**
 * 跑 `ticks` 帧。`intents(tick)` 返回这一帧到达服务器的意图；返回空数组就是
 * 「客户端没发包」，服务器贴帧时这个玩家不在表里 —— 正是要测的形态。
 */
function runTicks(
  seats: Seat[],
  ticks: number,
  intents: (tick: number) => { id: string; frame: InputFrame }[],
  onTick?: (tick: number) => void,
): void {
  const log = createFrameLog();
  for (let i = 0; i < ticks; i += 1) {
    const tick = log.frame + 1;
    for (const entry of intents(tick)) submitIntent(log, entry.id, entry.frame);
    advanceFrame(log);
    // 全员空帧不建 history 行（frame-log 的规则），客户端照样收到这个 tick。
    const row = log.history.get(tick) ?? new Map<string, InputFrame>();
    for (const s of seats) {
      accept(s.driver, { tick, frames: row });
      while (canStep(s.driver)) {
        const packet = take(s.driver);
        if (!packet) break;
        // 与 `game.pack.ts::advanceNet` 完全同一条装配路径：整张帧表 →
        // assembleInputs → stepAll。测试不再自己复刻「本机 / 远端」拆包。
        const stamped = new Map<string, StepInput>();
        for (const [pid, frame] of packet.frames) stamped.set(pid, toStepInput(frame));
        const inputs = assembleInputs(stamped, s.state.players, EMPTY_STEP_INPUT);
        stepAll(s.state, DT, inputs, createModifiers([]));
        // view-only: 悬停环 / 相机是 V 层，各随本机座位，不进世界演算。
        updateView(s.state, inputs.get(s.state.me) ?? EMPTY_STEP_INPUT);
      }
    }
    onTick?.(tick);
  }
}

function frameAt(patch: Partial<InputFrame>): InputFrame {
  return { ...emptyInputFrame(0), ...patch };
}

/** 一次短按：按下帧 + 松开帧，之后一个意图都不发。 */
function clicks(at: Spot, ...starts: number[]): (tick: number) => { id: string; frame: InputFrame }[] {
  return (tick) => {
    for (const start of starts) {
      if (tick === start) return [{ id: A, frame: frameAt({ pointerDown: true, mouse: { ...at } }) }];
      if (tick === start + 1) return [{ id: A, frame: frameAt({ pointerUp: true, mouse: { ...at } }) }];
    }
    return [];
  };
}

/** 两端逐位一致的唯一硬证据（见 MEMORY：`mismatches===0` 才算同帧世界一致）。 */
function expectSameWorld(a: Seat, b: Seat): void {
  expect(hashGameState(b.state, TICKS)).toBe(hashGameState(a.state, TICKS));
}

describe('输入装配层：一张完整表，不认识本机', () => {
  it('本机缺席补的空帧与远端兜底的空帧是同一个值', () => {
    // 旧结构有两处空帧来源：`emptyInputFrame(tick)` 给本机、`EMPTY_STEP_INPUT`
    // 给远端。只要两者差一个字段，两端就会算出不同的世界。现在只剩一个常量。
    expect(EMPTY_STEP_INPUT).toEqual(toStepInput(emptyInputFrame(123)));
  });

  it('缺席者按 S.players 补空，名单顺序与「谁是本机」都不影响表', () => {
    const frame = frameAt({ pointerDown: true, mouse: { x: 100, y: 200 } });
    const stamped = new Map<string, StepInput>([[A, toStepInput(frame)]]);
    const one = assembleInputs(stamped, [{ id: A }, { id: B }], EMPTY_STEP_INPUT);
    const two = assembleInputs(stamped, [{ id: B }, { id: A }], EMPTY_STEP_INPUT);
    expect([...one.keys()].sort()).toEqual([A, B].sort());
    expect(one.get(A)).toEqual(toStepInput(frame));
    expect(one.get(B)).toBe(EMPTY_STEP_INPUT);
    for (const [id, value] of one) expect(two.get(id)).toBe(value);
    expect(two.size).toBe(one.size);
  });
});

describe('两座位：A 的操作必须在 B 的世界里生效', () => {
  it('A 站着砸箱子：两端同一帧砸开，掉落的 uid 也必须一致', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    const crate = sa.state.destructibles[0]!;
    placeBoth(sa.state, sb.state, {
      [A]: { x: crate.x - SMASH_RANGE + 24, y: crate.y },
      [B]: { x: crate.x + 400, y: crate.y },
    });
    const brokeAt = new Map<string, number>();

    // 按下 → 松开（短按 = 砸这个箱子），此后完全不动。`hasActivity` 会把
    // 「和上一帧等价」的帧全滤掉，所以 tick≥2 时 A 一帧都不发。
    runTicks([sa, sb], TICKS, clicks(crate, 0), (tick) => {
      for (const [tag, s] of [['A', sa.state], ['B', sb.state]] as const) {
        if (!brokeAt.has(tag) && s.destructibles[0]!.broken) brokeAt.set(tag, tick);
      }
    });

    expect(sa.state.destructibles[0]!.broken).toBe(true);
    expect(sb.state.destructibles[0]!.broken).toBe(true);
    expect(brokeAt.get('B')).toBe(brokeAt.get('A'));
    expect(sb.state.drops.map((d) => d.uid)).toEqual(sa.state.drops.map((d) => d.uid));
    expectSameWorld(sa, sb);
  });

  it('A 的短点击跨帧松开：松手帧鼠标已移走，两端仍同帧下达按下时的落点', () => {
    // 用户 2026-12-08 真机根因：up 帧读到 h.mouse（新落点），旧实现把短点击
    // 判成拖拽并跳过 setTarget。这里让两端吃同一张服务器贴定的帧表，
    // 断言 A 的目标在两端一致、且按下落点真的被下达（没被静默吞掉）。
    const sa = seat(A, B);
    const sb = seat(B, A);
    // 两座位的远端玩家初始坐标按 id 派生，必须先对齐（其余用例同款夹具）。
    const a0 = { x: sa.state.player.x, y: sa.state.player.y };
    placeBoth(sa.state, sb.state, { [A]: a0, [B]: { x: a0.x + 300, y: a0.y } });
    // 落在 A 身边的可走地板上：大地图里离得太远会被 nearestWalkable 夹回出生点，
    // 那样断言测的就不是「点击有没有被吞」了。
    const at = { x: a0.x + 120, y: a0.y + 40 };
    const moved = { x: at.x + 140, y: at.y + 90 };
    runTicks([sa, sb], TICKS, (tick) => {
      if (tick === 0) return [{ id: A, frame: frameAt({ pointerDown: true, mouse: { ...at } }) }];
      if (tick === 1) return [{ id: A, frame: frameAt({ pointerUp: true, mouse: { ...moved } }) }];
      return [];
    });
    const onA = sa.state.players.find((p) => p.id === A)!.intent.target;
    const onB = sb.state.players.find((p) => p.id === A)!.intent.target;
    expect(onB.x).toBe(onA.x);
    expect(onB.y).toBe(onA.y);
    expect(Math.abs(onA.x - at.x)).toBeLessThan(40);
    expect(Math.abs(onA.y - at.y)).toBeLessThan(40);
    expect(Math.abs(onA.x - moved.x)).toBeGreaterThan(40);
    expectSameWorld(sa, sb);
  });

  it('A 砍骷髅：同帧到手的那一刀两端都掉血', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    armBoth(sa.state, sb.state);
    const sk = sa.state.skeletons[0]!;
    const initialHp = sk.hp;
    placeBoth(sa.state, sb.state, {
      [A]: { x: sk.x - 40, y: sk.y },
      [B]: { x: sk.x + 600, y: sk.y },
    });

    runTicks([sa, sb], TICKS, clicks(sk, 0));

    expect(sa.state.skeletons[0]!.hp).toBeLessThan(initialHp);
    expect(sb.state.skeletons[0]!.hp).toBe(sa.state.skeletons[0]!.hp);
    expectSameWorld(sa, sb);
  });

  it('两端开局前的历史局数不同，第一件掉落 / 第一个区域的 uid 仍相同', () => {
    // A 之前玩过一局：旧实现里模块全局计数器会记住这件事，B 却是全新页面，
    // 于是第一件掉落两端拿到 drop-3 / drop-1 —— uid 进 hash 又是拾取匹配键。
    const a = createState();
    deployRun(a, { kind: 'pvpve', seed: 1234 });
    nextDropUid(a);
    nextDropUid(a);
    nextZoneUid(a);
    deployRun(a, { kind: 'pvpve', seed: 1234 });

    const b = createState();
    deployRun(b, { kind: 'pvpve', seed: 1234 });

    expect(nextDropUid(a)).toBe(nextDropUid(b));
    expect(nextZoneUid(a)).toBe(nextZoneUid(b));
    expect(hashGameState(a, 0)).toBe(hashGameState(b, 0));
  });

  it('A 在普攻冷却里补刀：结算发生在「静默帧」，B 掉血不能少', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    armBoth(sa.state, sb.state);
    const sk = sa.state.skeletons[0]!;
    placeBoth(sa.state, sb.state, {
      [A]: { x: sk.x - 40, y: sk.y },
      [B]: { x: sk.x + 600, y: sk.y },
    });

    // 第 1 刀在 tick 1 出手，第 2 次点击落在冷却里 → `attackOrder` 挂着，
    // 真正结算的那个 tick A 一个意图都没发（旧实现里 B 端把 A 整帧跳过）。
    runTicks([sa, sb], TICKS, clicks(sk, 0, 3));

    expect(sa.state.attacks).toBe(2);
    expect(sb.state.attacks).toBe(2);
    expect(sb.state.skeletons[0]!.hp).toBe(sa.state.skeletons[0]!.hp);
    expectSameWorld(sa, sb);
  });
});

/**
 * PVP 互砍（2026-11-24）：新增 `intent.targetPlayerId`、`DamageSource.fromPlayerId`、
 * 弹道敌对过滤、技能/区域对玩家的结算，全都是进 `S` 的新字段与新规则。
 * 按工程铁律，任何新判定都必须有「两个不同本机身份 + 安静帧」的闭环用例，
 * 断言两端 `hashGameState` 相同；同进程单测与单机 playthrough 测不到这类分叉。
 */
describe('两座位：PVP 互砍的两端必须是同一个世界', () => {
  /**
   * 两人贴身站，清掉会抢点击的箱子 / 掉落；**怪必须留着** —— 清光会让
   * `checkCleared()` 判定清场、冻结全场，所有用例都会失真。
   *
   * 锚点固定在出生点旁的空地 `(2274, 1632)`：离最近怪 1170px，超过骷髅弓手
   * `sense_radius 760`；实测 300 tick 内全场 0 只怪被唤醒、A 保持满血。
   * 旧锚点取 `destructibles[0]`（地图改版后落在 5940,3696），正好进了弓手射程，
   * A 在 120 tick 里被射两箭各 6 点，害「自己铺的火不烧自己」误报 500→488
   * （2026-11-30 逐帧定位：不是火球自伤，也不是帧同步分叉）。
   * 下面的距离校验防止地图再改版时静默回归 —— 该换锚点，不能放宽断言。
   */
  const CLEARING = { x: 2274, y: 1632 };
  function placeRivals(a: GameState, b: GameState): Spot {
    let nearestMob = Infinity;
    for (const sk of a.skeletons) {
      const dx = sk.x - CLEARING.x;
      const dy = sk.y - CLEARING.y;
      nearestMob = Math.min(nearestMob, Math.sqrt(dx * dx + dy * dy));
    }
    if (nearestMob < 900) {
      throw new Error(
        `锚点 (${CLEARING.x},${CLEARING.y}) 离最近怪只有 ${nearestMob.toFixed(0)}px，`
        + '已不是无怪区域；请重新挑点，不要放宽断言',
      );
    }
    const foe = { x: CLEARING.x + 60, y: CLEARING.y };
    placeBoth(a, b, { [A]: { x: CLEARING.x, y: CLEARING.y }, [B]: foe });
    for (const s of [a, b]) {
      s.destructibles = [];
      s.drops = [];
    }
    return foe;
  }

  function hpOf(s: GameState, id: string): number {
    return s.players.find((p) => p.id === id)!.hp;
  }

  /** 两端给 A 装**同一把**法杖（同 uid / 同词条），让法术强度有非零来源。 */
  function armStaff(a: GameState, b: GameState): void {
    for (const st of [a, b]) {
      const p = st.players.find((q) => q.id === A)!;
      p.runInventory.equipped[0] = {
        uid: 'staff-a', defId: '60001',
        affixes: [{ id: 'intellect', stat: 'attr_intellect', value: 10 }],
        spell: 30,   // 主词条实例值（runInventory 进 PLAYER_KEYS/hash）
      };
      p.weaponSlots[0] = '60001';
      p.activeWeaponSlot = 0;
      p.runInventory.activeWeaponSlot = 0;
    }
  }

  it('A 点击并砍中 B：之后一个包都不发，两端仍逐位一致', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    armBoth(sa.state, sb.state);
    const foe = placeRivals(sa.state, sb.state);
    const before = hpOf(sa.state, B);

    // 短按点的是对方的躯干（世界坐标），不是箱子 / 怪；此后 A 完全静默。
    runTicks([sa, sb], TICKS, clicks({ x: foe.x, y: foe.y - 30 }, 0));

    expect(sa.state.attacks).toBeGreaterThan(0);
    expect(sb.state.attacks).toBe(sa.state.attacks);
    expect(hpOf(sa.state, B)).toBe(hpOf(sb.state, B));
    expect(hpOf(sa.state, B)).toBeLessThan(before);
    expectSameWorld(sa, sb);
  });

  it('A 的法杖能量球追踪 B：能量按帧恢复、伤害只吃法术强度、两端逐位一致', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    const foe = placeRivals(sa.state, sb.state);
    armStaff(sa.state, sb.state);
    const before = hpOf(sa.state, B);

    // 短按点 B 的躯干；此后全员静默，能量在安静帧里靠 dt 慢慢回。
    // 40 tick ≈ 1.67s：能量球慢（260px/s）也足够飞完 60px 并命中。
    runTicks([sa, sb], 40, clicks({ x: foe.x, y: foe.y - 30 }, 0));

    const energyA = sa.state.players.find((p) => p.id === A)!.staffEnergy['staff-a'];
    const energyB = sb.state.players.find((p) => p.id === A)!.staffEnergy['staff-a'];
    expect(energyA).toBeDefined();
    expect(energyA).toBe(energyB);
    // 出手扣过 20，之后按 8/s 回了一小截；没回满，说明能量确实被消耗过。
    expect(energyA!).toBeLessThan(100);
    expect(energyA!).toBeGreaterThan(80);
    expect(sa.state.projectileStats.fired).toBeGreaterThan(0);
    expect(sa.state.projectileStats.fired).toBe(sb.state.projectileStats.fired);
    // 智慧 10 点 × 2 = 20 法术强度；不吃武器白值 / 力量派生。
    expect(hpOf(sa.state, B)).toBe(hpOf(sb.state, B));
    expect(hpOf(sa.state, B)).toBeLessThan(before);
    expectSameWorld(sa, sb);
  });

  it('A 起手横扫，命中落在静默帧：技能打人的伤害来源也必须两端一致', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    armStaff(sa.state, sb.state); // 烬火环属兵燹线，要法杖
    const foe = placeRivals(sa.state, sb.state);
    const before = hpOf(sa.state, B);

    // 只有 tick 0 发一个技能键，之后 90 帧全员空输入。
    runTicks([sa, sb], 90, (tick) => tick === 0
      ? [{ id: A, frame: frameAt({ skill: 0, mouse: { x: foe.x, y: foe.y } }) }]
      : []);

    expect(hpOf(sa.state, B)).toBe(hpOf(sb.state, B));
    expect(hpOf(sa.state, B)).toBeLessThan(before);
    expectSameWorld(sa, sb);
  });

  /**
   * 下面三条补的是「判定发生在按玩家循环之外」的路径：弹道直击 / 溅射 /
   * 火墙续状态 / 阵亡爆装都在 `updateProjectiles` / `updateZones` 里结算，
   * 此时 `withPlayer()` 已经还原了 `s.player`。一旦有人图省事写 `?? s.player`
   * 兜底，伤害就会落到各端自己的本机座位上 —— 同进程单测看不出来，只有
   * 两个不同 `s.me` 跑同一张帧表才抓得住。
   */
  function fireSameShot(
    a: GameState, b: GameState, spec: string, damage: number, aimRange?: number,
  ): void {
    const target = a.players.find((p) => p.id === B)!;
    const aim = { x: target.x, y: target.y };
    for (const st of [a, b] as const) {
      const shooter = st.players.find((p) => p.id === A)!;
      // 弹道实体属于 S：两端放的是同一发箭（同 ownerId / 同 aim / 同 seq）。
      // `ownerId` 显式给 A，绝不让它退回 `s.player.id` 的兜底分支。
      fireProjectile(st, {
        owner: 'player', ownerId: A, projectileId: spec, damage,
        from: { x: shooter.x, y: shooter.y }, sourceId: spec,
        aim, targetIndex: null, ...(aimRange === undefined ? {} : { aimRange }),
      });
    }
  }

  it('A 的箭命中 B：弹道直击按被打身体 id 结算，两端同一份血', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    placeRivals(sa.state, sb.state);
    const before = hpOf(sa.state, B);
    fireSameShot(sa.state, sb.state, 'arrow', 14);

    runTicks([sa, sb], 60, () => []);

    expect(hpOf(sa.state, B)).toBeLessThan(before);
    expect(hpOf(sa.state, B)).toBe(hpOf(sb.state, B));
    expect(hpOf(sa.state, A)).toBe(hpOf(sb.state, A));
    expectSameWorld(sa, sb);
  });

  it('A 的火球命中 B：溅射不双倍、火墙只烧别人，两端仍逐位一致', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    placeRivals(sa.state, sb.state);
    const before = hpOf(sa.state, B);
    const selfBefore = hpOf(sa.state, A);
    fireSameShot(sa.state, sb.state, 'fireball', 9, 60);

    // 命中后还有 4.5 秒火墙：必须让 `updateZones` 对全体玩家各判一次 hurts()。
    runTicks([sa, sb], 120, () => []);

    expect(hpOf(sa.state, B)).toBeLessThan(before);
    // 自己铺的火不烧自己（fromPlayerId === A 被 hurts 拒掉）。
    expect(hpOf(sa.state, A)).toBe(selfBefore);
    expect(hpOf(sa.state, A)).toBe(hpOf(sb.state, A));
    expectSameWorld(sa, sb);
  });

  it('B 被 A 砍倒：爆装掉落 uid / deathTimer 两端一致，谁都不置 gameOver', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    armBoth(sa.state, sb.state);
    const foe = placeRivals(sa.state, sb.state);
    for (const st of [sa.state, sb.state] as const) {
      st.players.find((p) => p.id === B)!.hp = 1;
    }

    runTicks([sa, sb], TICKS, clicks({ x: foe.x, y: foe.y - 30 }, 0));

    const deadA = sa.state.players.find((p) => p.id === B)!;
    const deadB = sb.state.players.find((p) => p.id === B)!;
    expect(deadA.hp).toBe(0);
    expect(deadB.hp).toBe(0);
    expect(deadA.deathTimer).toBe(deadB.deathTimer);
    expect(sa.state.drops.map((d) => d.uid)).toEqual(sb.state.drops.map((d) => d.uid));
    expect(sa.state.gameOver).toBe(false);
    expect(sb.state.gameOver).toBe(false);
    // 尸体不再是猎物：阵亡后怪在两端都只能盯还活着的 A（2026-11-25 实测回归）。
    const skA = sa.state.skeletons.find((x) => x.alive)!;
    const skB = sb.state.skeletons.find((x) => x.alive)!;
    expect(nearestPlayer(sa.state, skA.x, skA.y)!.id).toBe(A);
    expect(nearestPlayer(sb.state, skB.x, skB.y)!.id).toBe(A);
    expectSameWorld(sa, sb);
  });

  it('A 点「放弃比赛」：两端同帧爆装、giveUp 标记与全状态 hash 一致', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    placeRivals(sa.state, sb.state);
    // 两端给 A 塞同一件物品：爆装会把它从背包摘掉并生成共享掉落，
    // 少塞一端或只在一端执行，drops 分项立刻分叉。
    for (const st of [sa.state, sb.state] as const) {
      st.players.find((p) => p.id === A)!.runInventory.bag.push({
        uid: 'give-up-loot', defId: '10006', container: 'bag', col: 0, row: 0,
      } as never);
    }

    // tick 2 由服务器贴帧：A 的放弃意图广播给两个座位，同帧执行。
    runTicks([sa, sb], TICKS, (tick) => tick === 2
      ? [{ id: A, frame: frameAt({ giveUp: true }) }]
      : []);

    const aOnA = sa.state.players.find((p) => p.id === A)!;
    const aOnB = sb.state.players.find((p) => p.id === A)!;
    expect(aOnA.hp).toBe(0);
    expect(aOnB.hp).toBe(0);
    expect(aOnA.giveUp).toBe(true);
    expect(aOnB.giveUp).toBe(true);
    // 主动放弃不等 5 秒结算时钟：本机 V 层下一拍就能直接回大厅。
    expect(aOnA.deathTimer).toBe(0);
    expect(aOnB.deathTimer).toBe(0);
    expect(sa.state.drops.length).toBeGreaterThan(0);
    expect(sa.state.drops.map((d) => d.uid)).toEqual(sb.state.drops.map((d) => d.uid));
    // 另一个人仍在局内：这是按玩家离场，不是全局结局。
    expect(sa.state.gameOver).toBe(false);
    expect(sb.state.gameOver).toBe(false);
    expect(sa.state.players.find((p) => p.id === B)!.hp)
      .toBe(sb.state.players.find((p) => p.id === B)!.hp);
    expectSameWorld(sa, sb);
  });

  it('PVP 元素反应：玩家身上触发冻结，两端 statuses / reactions 全状态一致', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    placeRivals(sa.state, sb.state);
    // 两端对同一个目标施加同一组附着：湿身 → 霜序，按 REACTIONS 命中 freeze。
    for (const s of [sa.state, sb.state] as const) {
      const target = s.players.find((p) => p.id === B)!;
      applyElementToPlayer(s, target, 'poseidon');
      applyElementToPlayer(s, target, 'demeter');
    }
    const bA = sa.state.players.find((p) => p.id === B)!;
    const bB = sb.state.players.find((p) => p.id === B)!;
    expect(bA.statuses.some((st) => st.id === 'freeze')).toBe(true);
    expect(bB.statuses.some((st) => st.id === 'freeze')).toBe(true);
    expect(sa.state.reactions.length).toBeGreaterThan(0);
    // 冻结到期、状态计时推进也必须两端逐位一致（安静帧才是分叉高发区）。
    runTicks([sa, sb], 120, () => []);
    expectSameWorld(sa, sb);
  });

  it('A 读条被 B 的 interrupt=1 技能打断：castBreak 是判定层字段，两端必须一致', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    const foe = placeRivals(sa.state, sb.state);
    // tick 0：A 起手冰锥读条，B 起手横扫（skill.xlsx::interrupt=1，贴身半径 170）。
    // 此后全员静默，打断在帧末 advanceCast 里结算 —— 正是分叉高发的安静帧。
    runTicks([sa, sb], 90, (tick) => tick === 0 ? [
      { id: A, frame: frameAt({ skill: 2, mouse: { x: foe.x + 200, y: foe.y } }) },
      { id: B, frame: frameAt({ skill: 0, mouse: { x: CLEARING.x, y: CLEARING.y } }) },
    ] : []);

    const aA = sa.state.players.find((p) => p.id === A)!;
    const aB = sb.state.players.find((p) => p.id === A)!;
    expect(aA.cast).toBeNull();
    expect(aB.cast).toBeNull();
    expect(aA.castBreak).toBe(aB.castBreak);
    expectSameWorld(sa, sb);
  });

  it('怒海吞天：共享 wave 两端逐位一致（浪头推进只跑一次）', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    placeRivals(sa.state, sb.state);
    for (const s of [sa.state, sb.state] as const) {
      const a = s.players.find((p) => p.id === A)!;
      const b = s.players.find((p) => p.id === B)!;
      a.x = 0; a.y = 0;
      b.x = 100; b.y = 0;
      s.waves.push({
        defId: 'ult_poseidon', ownerId: A,
        x: 0, y: 0, dirX: 1, dirY: 0,
        reach: 480, width: 110, damage: 20,
        max: 2.4, startedAt: s.t, front: 0,
      });
    }
    let slowAt30: boolean[] = [];
    runTicks([sa, sb], 120, () => [], (tick) => {
      if (tick === 30) {
        slowAt30 = [sa.state, sb.state].map(
          (s) => s.players.find((p) => p.id === B)!.statuses.some((st) => st.id === 'slow'),
        );
      }
    });
    expect(hpOf(sa.state, B)).toBe(hpOf(sb.state, B));
    // 命中额外挂 slow 2.5s（设计 §3.3）；tick 30 = 1.25s，浪已扫过 B、状态未过期。
    expect(slowAt30).toEqual([true, true]);
    expectSameWorld(sa, sb);
  });

  it('不熄战神火海：区域自身直伤与续期扩圈两端逐位一致', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    const foe = placeRivals(sa.state, sb.state);
    for (const s of [sa.state, sb.state]) {
      const b = s.players.find((p) => p.id === B)!;
      b.x = foe.x;
      b.y = foe.y;
      spawnZone(s, 'ares', foe.x, foe.y, 140, 6,
        playerSource('ult_ares', '不熄战神', A), true);
    }
    const before = hpOf(sa.state, B);
    const beforeA = hpOf(sa.state, A);
    runTicks([sa, sb], 120, () => []);

    expect(hpOf(sa.state, B)).toBe(hpOf(sb.state, B));
    expect(hpOf(sa.state, B)).toBeLessThan(before);
    // A 是施法者、也在圈内，但自己的火海不烧自己。
    expect(hpOf(sa.state, A)).toBe(beforeA);
    const za = sa.state.zones.find((z) => z.renew !== undefined);
    const zb = sb.state.zones.find((z) => z.renew !== undefined);
    expect(za).toBeDefined();
    expect(zb).toBeDefined();
    // 只有「区域自身直伤」能驱动续期；burn DOT 每跳不经过这条出口。
    expect(za!.radius).toBeGreaterThan(140);
    expect(za!.radius).toBe(zb!.radius);
    expect(za!.renew!.budget).toBeCloseTo(zb!.renew!.budget, 6);
    expectSameWorld(sa, sb);
  });

  it('不熄战神火海：累计 12s 后必熄，不成为永久场地', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    const foe = placeRivals(sa.state, sb.state);
    for (const s of [sa.state, sb.state]) {
      const b = s.players.find((p) => p.id === B)!;
      b.x = foe.x;
      b.y = foe.y;
      spawnZone(s, 'ares', foe.x, foe.y, 140, 6,
        playerSource('ult_ares', '不熄战神', A), true);
    }
    // 300 tick = 12.5s，超过 ARES_RENEW_MAX_LIFE；budget 归零后只按剩余寿命熄灭。
    runTicks([sa, sb], TICKS, () => []);
    expect(sa.state.zones.some((z) => z.renew !== undefined)).toBe(false);
    expect(sb.state.zones.some((z) => z.renew !== undefined)).toBe(false);
    expectSameWorld(sa, sb);
  });

  it('海沫囚笼：玩家与怪的边界钳制两端一致，施法者不受影响', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    const center = { x: CLEARING.x, y: CLEARING.y };
    placeRivals(sa.state, sb.state);
    for (const s of [sa.state, sb.state]) {
      const b = s.players.find((p) => p.id === B)!;
      b.x = center.x + 400;
      b.y = center.y;
      const sk = s.skeletons[0];
      if (sk !== undefined) {
        sk.x = center.x - 400;
        sk.y = center.y;
        sk.alive = true;
      }
      // 落地那一刻的快照：B 与第 0 只怪；A 是施法者，不在 targets 里。
      spawnBarrier(s, A, center.x, center.y, 90, 5, [`p:${B}`, 'sk:0']);
    }
    runTicks([sa, sb], 3, () => []);
    for (const [tag, s] of [['A', sa.state], ['B', sb.state]] as const) {
      const b = s.players.find((p) => p.id === B)!;
      expect(b.x, `${tag} 座位的 B 被钳回右边界`).toBe(center.x + 90);
      const sk = s.skeletons[0];
      if (sk !== undefined) expect(sk.x, `${tag} 座位的怪被钳回左边界`).toBe(center.x - 90);
      const a = s.players.find((p) => p.id === A)!;
      expect(a.x, `${tag} 座位的施法者不被钳制`).toBe(center.x);
    }
    expectSameWorld(sa, sb);
  });

  it('定点扣血：B 穿 4.3% 胸甲 + 意志词条，A 砍中 B 后两端 hp 与 hash 一致', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    armBoth(sa.state, sb.state);
    const foe = placeRivals(sa.state, sb.state);
    for (const s of [sa.state, sb.state]) {
      const p = s.players.find((q) => q.id === B)!;
      // 护甲主词条带一位小数，意志词条给 3 点 → 两个独立乘区都从同源 S 派生。
      p.runInventory.equipped[7] = {
        uid: 'chest-b', defId: '55005',
        main: { kind: 'reduction', value: 4.3 },
        affixes: [{ id: 'attr_will_green', stat: 'attr_will', value: 3 }],
      };
    }
    const before = hpOf(sa.state, B);
    runTicks([sa, sb], TICKS, clicks({ x: foe.x, y: foe.y - 30 }, 0));

    expect(sa.state.attacks).toBeGreaterThan(0);
    expect(hpOf(sa.state, B)).toBe(hpOf(sb.state, B));
    expect(hpOf(sa.state, B)).toBeLessThan(before);
    // 定点商本身就是整数：1 点血差会在 quantize 后差 1024，hash 当场报。
    expectSameWorld(sa, sb);
  });
});

/**
 * 天威共享状态闭环（2026-12-01，v2.4 §2）：
 * `seals` / `ruleZones` 是 GameState 顶层共享字段，进 SHARED_KEYS 与 hash。
 * 两个座位各自跑 stepAll，印记倒计时 / 到期引爆 / 雷场 0.5s tick 都在
 * updateZeus() 里全局跑一次 —— 任何一端多跑一次、或目标顺序不一致，hash 必分叉。
 */
describe('天威 zeus 共享状态', () => {
  it('印记到期引爆 + 雷场 6 次 tick 后两端全状态 hash 一致', () => {
    const a = makeClient(A, B);
    const b = makeClient(B, A);
    const spot = { x: a.map.spawn.x, y: a.map.spawn.y };
    placeBoth(a, b, { [A]: spot, [B]: { x: spot.x + 60, y: spot.y } });
    for (const s of [a, b]) {
      // 本用例只钉共享状态逐位一致：清空怪 / 箱子 / 掉落，排除 AI 索敌等既有噪声。
      s.skeletons = [];
      s.destructibles = [];
      s.drops = [];
      s.seals.push({ kind: 'spark', ownerId: A, target: `p:${B}`, life: 4, cd: 0, damage: 18 });
      s.ruleZones.push({
        uid: 1, x: spot.x, y: spot.y, radius: 120,
        life: 3, max: 3, next: 0.5, ticks: 0, ownerId: A,
      });
    }
    const inputs = new Map<string, StepInput>([
      [A, EMPTY_STEP_INPUT], [B, EMPTY_STEP_INPUT],
    ]);
    for (let tick = 0; tick < TICKS; tick += 1) {
      stepAll(a, DT, inputs);
      stepAll(b, DT, inputs);
    }
    expect(hashGameState(a, TICKS)).toBe(hashGameState(b, TICKS));
    // 共享系统确实结算过：雷场到期移除；印记引爆后 8s 内置冷却走完才清除。
    expect(a.ruleZones).toHaveLength(0);
    expect(b.ruleZones).toHaveLength(0);
    expect(a.seals).toHaveLength(0);
    expect(b.seals).toHaveLength(0);
  });
});

/**
 * 指向性技能（2026-12-02 用户方案）：一条「A 朝 B 放技能」指令上行后，
 * 之后全是安静帧，由 S 层 `Player.castTarget` 持久推演；两端同一份 F
 * ⇒ 同一 tick 判到位 / 超时。castTarget 进 PLAYER_KEYS，分叉能被 hash 看见。
 */
describe('指向性技能 castTarget', () => {
  it('A 对远处 B 起手后全空帧推演，两端全状态 hash 一致', () => {
    const a = makeClient(A, B);
    const b = makeClient(B, A);
    const spot = { x: a.map.spawn.x, y: a.map.spawn.y };
    placeBoth(a, b, { [A]: spot, [B]: { x: spot.x + 400, y: spot.y } });
    for (const s of [a, b]) {
      s.skeletons = [];
      s.destructibles = [];
      s.drops = [];
      // GameState.skillBar 是 `s.player` 的代理：必须按玩家实体逐个设，
      // 否则 B 客户端会设到本机 B 头上，A 仍是默认技能 ⇒ 用例假分叉。
      for (const p of s.players) p.skillBar[0] = { id: 'spark_call', cooldown: 0 };
    }
    // 起手帧只有 A 上报一条带 targetCode 的意图；B 在 sortedPlayers([A,B])
    // 里是下标 1，编码 -(1+1) = -2。
    const first = new Map<string, StepInput>([
      [A, { ...EMPTY_STEP_INPUT, skill: 0, targetCode: -2 }],
      [B, EMPTY_STEP_INPUT],
    ]);
    const quiet = new Map<string, StepInput>([
      [A, EMPTY_STEP_INPUT], [B, EMPTY_STEP_INPUT],
    ]);
    stepAll(a, DT, first);
    stepAll(b, DT, first);
    // 此后不再上行任何包。
    for (let tick = 1; tick < TICKS; tick += 1) {
      stepAll(a, DT, quiet);
      stepAll(b, DT, quiet);
    }
    expect(hashGameState(a, TICKS)).toBe(hashGameState(b, TICKS));
    expect(a.players.find((p) => p.id === A)!.castTarget).toBeNull();
    expect(b.players.find((p) => p.id === A)!.castTarget).toBeNull();
  });

  it('目标出施法者视野：四端算同一份 C 的视野，同一 tick 取消且 hash 一致', () => {
    const a = makeClient(A, B);
    const b = makeClient(B, A);
    const spot = { x: a.map.spawn.x, y: a.map.spawn.y };
    placeBoth(a, b, { [A]: spot, [B]: { x: spot.x + 400, y: spot.y } });
    for (const s of [a, b]) {
      s.skeletons = [];
      s.destructibles = [];
      s.drops = [];
      for (const p of s.players) p.skillBar[0] = { id: 'spark_call', cooldown: 0 };
    }
    const first = new Map<string, StepInput>([
      [A, { ...EMPTY_STEP_INPUT, skill: 0, targetCode: -2 }],
      [B, EMPTY_STEP_INPUT],
    ]);
    const quiet = new Map<string, StepInput>([
      [A, EMPTY_STEP_INPUT], [B, EMPTY_STEP_INPUT],
    ]);
    // 起手帧目标仍在默认视野内（448px），指令门禁放行 —— 这条用例要验的是
    // `updateTargetedSkills` 的「目标出视野」取消路径，不能让上游门禁短路掉。
    stepAll(a, DT, first);
    stepAll(b, DT, first);
    expect(a.players.find((p) => p.id === A)!.castTarget).not.toBeNull();
    // 两端同时把基础视野压到夹取下限 256px：目标出视野，视野是确定性派生量，
    // 两端按同一份 S 算结论，`visionRadius` 本身在 SHARED_KEYS 里进 hash。
    for (const s of [a, b]) s.visionRadius = 32;
    for (let tick = 1; tick < 20; tick += 1) {
      stepAll(a, DT, quiet);
      stepAll(b, DT, quiet);
    }
    expect(hashGameState(a, 20)).toBe(hashGameState(b, 20));
    expect(a.players.find((p) => p.id === A)!.castTarget).toBeNull();
    expect(b.players.find((p) => p.id === A)!.castTarget).toBeNull();
  });

  it('目标起手就在视野外：两端都拒绝写入 castTarget，hash 一致', () => {
    const a = makeClient(A, B);
    const b = makeClient(B, A);
    const spot = { x: a.map.spawn.x, y: a.map.spawn.y };
    placeBoth(a, b, { [A]: spot, [B]: { x: spot.x + 400, y: spot.y } });
    for (const s of [a, b]) {
      s.skeletons = [];
      s.destructibles = [];
      s.drops = [];
      for (const p of s.players) p.skillBar[0] = { id: 'spark_call', cooldown: 0 };
      s.visionRadius = 32;
    }
    const first = new Map<string, StepInput>([
      [A, { ...EMPTY_STEP_INPUT, skill: 0, targetCode: -2 }],
      [B, EMPTY_STEP_INPUT],
    ]);
    stepAll(a, DT, first);
    stepAll(b, DT, first);
    expect(a.players.find((p) => p.id === A)!.castTarget).toBeNull();
    expect(b.players.find((p) => p.id === A)!.castTarget).toBeNull();
    expect(hashGameState(a, 1)).toBe(hashGameState(b, 1));
  });
});

/**
 * 视野之外只能下达移动命令（用户 2026-12-06）：门禁写在 `classifyPointer`
 * 里，按当前迭代玩家从 S 现算可见性。两个不同本机身份必须得出同一份结论，
 * 否则 A 点了「自己看得见」的怪，B 端演算 A 的点击时会判成移动 ⇒ 分叉。
 */
describe('视野之外只能下达移动命令', () => {
  it('A 点视野外的怪：两端都不产生攻击指令，逐帧 hash 一致', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    const spot = { x: sa.state.map.spawn.x, y: sa.state.map.spawn.y };
    placeBoth(sa.state, sb.state, {
      [A]: spot,
      [B]: { x: spot.x + 400, y: spot.y },
    });
    const far = { x: spot.x + 900, y: spot.y };
    for (const s of [sa.state, sb.state]) {
      s.skeletons[0]!.x = far.x;
      s.skeletons[0]!.y = far.y;
      s.destructibles = [];
      s.drops = [];
    }
    expect(canPlayerSee(sa.state, A, far.x, far.y)).toBe(false);

    runTicks([sa, sb], 60, clicks(far, 0));

    const intentA = sa.state.players.find((p) => p.id === A)!.intent;
    const onB = sb.state.players.find((p) => p.id === A)!.intent;
    expect(sa.state.attacks).toBe(0);
    expect(sb.state.attacks).toBe(0);
    expect(intentA.attackOrder).toBe(false);
    expect(onB.attackOrder).toBe(false);
    expect(intentA.moveMode).toBe('point');
    expect(onB.moveMode).toBe('point');
    expectSameWorld(sa, sb);
  });
});

/** 霜序新 S 层状态：spin / walls 进 hash 后，两端必须逐帧一致。 */
describe('霜序新共享状态（2026-12-05）', () => {
  it('A 旋转 3s，两端安静帧跑满 180 tick，全状态 hash 一致', () => {
    const a = makeClient(A, B);
    const b = makeClient(B, A);
    const spot = { x: a.map.spawn.x, y: a.map.spawn.y };
    // 两个座位拉开到旋转半径外，只钉 spin 状态本身，排除命中 / 装备磨损噪声。
    placeBoth(a, b, { [A]: spot, [B]: { x: spot.x + 200, y: spot.y } });
    for (const s of [a, b]) {
      s.skeletons = [];
      s.destructibles = [];
      s.drops = [];
      for (const p of s.players) p.face = 0;
      const pa = s.players.find((p) => p.id === A);
      if (pa !== undefined) pa.spin = { ticks: 72, segments: 0, damage: 12 };
    }
    const inputs = new Map<string, StepInput>([[A, EMPTY_STEP_INPUT], [B, EMPTY_STEP_INPUT]]);
    for (let tick = 0; tick < 180; tick += 1) {
      stepAll(a, DT, inputs);
      stepAll(b, DT, inputs);
    }
    expect(hashGameState(a, 180)).toBe(hashGameState(b, 180));
    for (const s of [a, b]) {
      const pa = s.players.find((p) => p.id === A);
      expect(pa?.spin ?? null).toBe(null);
    }
  });
});

/** 神行新 S 层状态：anchor / phaseTicks / hasteTicks / carry 进 hash 后，两端必须逐帧一致。 */
describe('神行新共享状态（2026-12-05）', () => {
  it('A 挂 3s 锚点 / 相位 / 提速并托运 B，安静帧跑满 180 tick 后全状态 hash 一致', () => {
    const a = makeClient(A, B);
    const b = makeClient(B, A);
    const spot = { x: a.map.spawn.x, y: a.map.spawn.y };
    // 两个座位拉开，避免重叠解算 / 命中给用例引入噪声。
    placeBoth(a, b, { [A]: spot, [B]: { x: spot.x + 200, y: spot.y } });
    for (const s of [a, b]) {
      s.skeletons = [];
      s.destructibles = [];
      s.drops = [];
      for (const p of s.players) p.face = 0;
      const pa = s.players.find((p) => p.id === A);
      const bi = s.players.findIndex((p) => p.id === B);
      if (pa !== undefined) {
        pa.athena = {
          anchor: { x: pa.x, y: pa.y, ticks: 72 },
          phaseTicks: 72,
          hasteTicks: 36,
          // dash 为 null ⇒ 第一帧就放下目标并挂 slow，覆盖 carry 的收尾分支。
          carry: {
            kind: 'player', index: Math.max(0, bi),
            travelled: 0, total: 320, ux: 1, uy: 0, damage: 0,
          },
        };
      }
    }
    const inputs = new Map<string, StepInput>([[A, EMPTY_STEP_INPUT], [B, EMPTY_STEP_INPUT]]);
    for (let tick = 0; tick < 180; tick += 1) {
      stepAll(a, DT, inputs);
      stepAll(b, DT, inputs);
    }
    expect(hashGameState(a, 180)).toBe(hashGameState(b, 180));
    for (const s of [a, b]) {
      const pa = s.players.find((p) => p.id === A);
      expect(pa?.athena.anchor ?? null).toBe(null);
      expect(pa?.athena.phaseTicks).toBe(0);
      expect(pa?.athena.hasteTicks).toBe(0);
      expect(pa?.athena.carry ?? null).toBe(null);
    }
  });
});

/** 霜锋秘仪跃砸：verdictLeap 是 S 层逻辑位移，进 hash，两端必须逐帧一致。 */
describe('霜锋秘仪跃砸（S 层逻辑位移）', () => {
  it('A 起跳后逐帧砸向落点，两端全状态 hash 一致', () => {
    const a = makeClient(A, B);
    const b = makeClient(B, A);
    const spot = { x: a.map.spawn.x, y: a.map.spawn.y };
    placeBoth(a, b, { [A]: spot, [B]: { x: spot.x + 200, y: spot.y } });
    for (const s of [a, b]) {
      s.skeletons = [];
      s.destructibles = [];
      s.drops = [];
      for (const p of s.players) p.face = 0;
      const pa = s.players.find((p) => p.id === A);
      if (pa !== undefined) pa.verdictLeap = {
        fromX: pa.x, fromY: pa.y, toX: pa.x + 100, toY: pa.y, ticks: 12, damage: 90,
      };
    }
    const inputs = new Map<string, StepInput>([[A, EMPTY_STEP_INPUT], [B, EMPTY_STEP_INPUT]]);
    for (let tick = 0; tick < 180; tick += 1) {
      stepAll(a, DT, inputs);
      stepAll(b, DT, inputs);
    }
    expect(hashGameState(a, 180)).toBe(hashGameState(b, 180));
    for (const s of [a, b]) {
      const pa = s.players.find((p) => p.id === A);
      expect(pa?.verdictLeap ?? null).toBe(null);
    }
  });
});

/** 霜刃逐帧推进：wave 进 SHARED_KEYS，两端必须按同一 front 增量结算。 */
describe('霜刃逐帧推进（弹道与伤害同源）', () => {
  it('wave 推进 0.85s 后两端全状态 hash 一致', () => {
    const a = makeClient(A, B);
    const b = makeClient(B, A);
    const spot = { x: a.map.spawn.x, y: a.map.spawn.y };
    placeBoth(a, b, { [A]: spot, [B]: { x: spot.x + 600, y: spot.y } });
    for (const s of [a, b]) {
      s.skeletons = [];
      s.destructibles = [];
      s.drops = [];
      for (const p of s.players) p.face = 0;
      const pa = s.players.find((p) => p.id === A);
      if (pa === undefined) continue;
      s.waves.push({ defId: 'frost_dust', ownerId: A, x: pa.x, y: pa.y,
        dirX: 1, dirY: 0, reach: 500, width: 18, damage: 18,
        max: 0.85, startedAt: s.t, front: 0 });
    }
    const inputs = new Map<string, StepInput>([[A, EMPTY_STEP_INPUT], [B, EMPTY_STEP_INPUT]]);
    for (let tick = 0; tick < 180; tick += 1) {
      stepAll(a, DT, inputs);
      stepAll(b, DT, inputs);
    }
    expect(hashGameState(a, 180)).toBe(hashGameState(b, 180));
    expect(a.waves).toHaveLength(0);
  });
});

/** 双曜追猎标记：apolloMarks 进 SHARED_KEYS，两端必须逐帧一致。 */
describe('双曜追猎标记（S 层共享）', () => {
  it('标记 4s 到期结算后两端全状态 hash 一致', () => {
    const a = makeClient(A, B);
    const b = makeClient(B, A);
    const spot = { x: a.map.spawn.x, y: a.map.spawn.y };
    placeBoth(a, b, { [A]: spot, [B]: { x: spot.x + 200, y: spot.y } });
    for (const s of [a, b]) {
      s.skeletons = [];
      s.destructibles = [];
      s.drops = [];
      for (const p of s.players) p.face = 0;
      s.apolloMarks.push({ ownerId: A, targetCode: `p:${B}`, ticks: 96, damage: 40 });
    }
    const inputs = new Map<string, StepInput>([[A, EMPTY_STEP_INPUT], [B, EMPTY_STEP_INPUT]]);
    for (let tick = 0; tick < 180; tick += 1) {
      stepAll(a, DT, inputs);
      stepAll(b, DT, inputs);
    }
    expect(hashGameState(a, 180)).toBe(hashGameState(b, 180));
    expect(a.apolloMarks).toHaveLength(0);
  });
});

/** 月华穿云探测高亮：apolloRevealed 进 SHARED_KEYS，两端必须逐帧一致。 */
describe('月华穿云探测高亮（S 层共享）', () => {
  it('高亮 3s 到期后两端全状态 hash 一致', () => {
    const a = makeClient(A, B);
    const b = makeClient(B, A);
    const spot = { x: a.map.spawn.x, y: a.map.spawn.y };
    placeBoth(a, b, { [A]: spot, [B]: { x: spot.x + 200, y: spot.y } });
    for (const s of [a, b]) {
      s.skeletons = [];
      s.destructibles = [];
      s.drops = [];
      for (const p of s.players) p.face = 0;
      s.apolloRevealed.push({ targetCode: `p:${B}`, ticks: 72 });
    }
    const inputs = new Map<string, StepInput>([[A, EMPTY_STEP_INPUT], [B, EMPTY_STEP_INPUT]]);
    for (let tick = 0; tick < 180; tick += 1) {
      stepAll(a, DT, inputs);
      stepAll(b, DT, inputs);
    }
    expect(hashGameState(a, 180)).toBe(hashGameState(b, 180));
    expect(a.apolloRevealed).toHaveLength(0);
  });
});

/** 星图铭刻 v4：三处新增 S 层状态在安静帧推进，两端必须逐位一致。 */
describe('铭刻三处 S 层状态（2026-12-05）', () => {
  it('叠潮衰减 / 润泽窗口 / 醉眼目标冷却 / 雷眼视野：安静帧两端 hash 一致', () => {
    const marks = [
      'poseidon_oath_n3', 'aphrodite_oath_n3', 'dionysus_oath_n3', 'zeus_oath_n3',
    ];
    const a = makeClient(A, B);
    const b = makeClient(B, A);
    const spot = { x: a.map.spawn.x, y: a.map.spawn.y };
    placeBoth(a, b, { [A]: spot, [B]: { x: spot.x + 200, y: spot.y } });
    for (const s of [a, b]) {
      s.skeletons = [];
      s.destructibles = [];
      s.drops = [];
      const pa = s.players.find((p) => p.id === A)!;
      pa.starNodes = marks;
      // 同帧直接命中：两端各自跑同一份结算，得到同一份叠层 / 冷却 / 视野。
      onDirectHit(s, pa, `p:${B}`, true);
      onDirectHit(s, pa, 'sk:0', false);
    }
    const quiet = new Map<string, StepInput>([
      [A, EMPTY_STEP_INPUT], [B, EMPTY_STEP_INPUT],
    ]);
    for (let tick = 0; tick < 300; tick += 1) {
      stepAll(a, DT, quiet);
      stepAll(b, DT, quiet);
    }
    expect(hashGameState(a, 300)).toBe(hashGameState(b, 300));
    const pa = a.players.find((p) => p.id === A)!;
    const pb = b.players.find((p) => p.id === A)!;
    expect(pa.passiveState).toEqual(pb.passiveState);
    expect(pa.passiveState.stacks).toBe(0);
    expect(pa.passiveState.firstStrikeCd).toHaveLength(0);
    expect(a.visionRadius).toBe(b.visionRadius);
  });
});

/** 雷眼：视野加成按玩家各自星图派生，不能全房共享一个最大半径。 */
describe('铭刻视野按玩家派生（2026-12-06）', () => {
  it('A 点雷眼 B 不点：两端各自算出同一组不对称半径，安静帧 hash 一致', () => {
    const a = makeClient(A, B);
    const b = makeClient(B, A);
    const spot = { x: a.map.spawn.x, y: a.map.spawn.y };
    placeBoth(a, b, { [A]: spot, [B]: { x: spot.x + 200, y: spot.y } });
    for (const s of [a, b]) {
      s.skeletons = [];
      s.destructibles = [];
      s.drops = [];
      s.players.find((p) => p.id === A)!.starNodes = ['zeus_oath_n3'];
    }
    const va = visibilityViewers(a);
    const vb = visibilityViewers(b);
    expect(va).toEqual(vb);
    expect(va.find((v) => v.id === A)!.radius).toBe(16 * 32);
    expect(va.find((v) => v.id === B)!.radius).toBe(14 * 32);
    expect(a.visionRadius).toBe(14 * 32);
    const quiet = new Map<string, StepInput>([
      [A, EMPTY_STEP_INPUT], [B, EMPTY_STEP_INPUT],
    ]);
    for (let tick = 0; tick < 60; tick += 1) {
      stepAll(a, DT, quiet);
      stepAll(b, DT, quiet);
    }
    expect(hashGameState(a, 60)).toBe(hashGameState(b, 60));
  });
});

/** 防具 / 首饰主词条按玩家各自穿戴派生，不能全房共享一份。 */
describe('装备主词条按玩家派生（2026-12-07）', () => {
  it('B 穿减伤 / 移速 / 属性主词条：两端算出同一组值，安静帧 hash 一致', () => {
    const a = makeClient(A, B);
    const b = makeClient(B, A);
    const spot = { x: a.map.spawn.x, y: a.map.spawn.y };
    placeBoth(a, b, { [A]: spot, [B]: { x: spot.x + 200, y: spot.y } });
    for (const s of [a, b]) {
      s.skeletons = [];
      s.destructibles = [];
      s.drops = [];
      const p = s.players.find((q) => q.id === B)!;
      p.runInventory.equipped[7] = {
        uid: 'chest-b', defId: '55005', main: { kind: 'reduction', value: 6 },
      };
      p.runInventory.equipped[9] = {
        uid: 'boots-b', defId: '57005', main: { kind: 'move_speed', value: 18 },
      };
      p.runInventory.equipped[2] = {
        uid: 'ring-b', defId: '51005', main: { kind: 'random_attr', stat: 'will', value: 9 },
      };
    }
    const gearB = { equipped: a.players.find((q) => q.id === B)!.runInventory.equipped, activeWeaponSlot: 0 };
    expect(gearReductionOf(gearB)).toBeCloseTo(0.06);
    expect(gearMoveSpeedOf(gearB)).toBe(18);
    expect(attributePointsFrom(gearB, []).will).toBe(9);
    expect(gearReductionOf({ equipped: a.players.find((q) => q.id === A)!.runInventory.equipped, activeWeaponSlot: 0 })).toBe(0);
    const quiet = new Map<string, StepInput>([
      [A, EMPTY_STEP_INPUT], [B, EMPTY_STEP_INPUT],
    ]);
    for (let tick = 0; tick < 60; tick += 1) {
      stepAll(a, DT, quiet);
      stepAll(b, DT, quiet);
    }
    expect(hashGameState(a, 60)).toBe(hashGameState(b, 60));
  });
});

/** 三级抽取多件掉落：件数、保底、飞行顺序都必须在两端逐项一致。 */
describe('三级抽取多件掉落（2026-12-09）', () => {
  it('Boss 12 件：两端 drops / lootLog / hash 一致，且稀有度越高越后飞出', () => {
    const a = makeClient(A, B);
    const b = makeClient(B, A);
    const spot = { x: a.map.spawn.x, y: a.map.spawn.y };
    placeBoth(a, b, { [A]: spot, [B]: { x: spot.x + 200, y: spot.y } });
    for (const s of [a, b]) {
      s.destructibles = [];
      s.drops = [];
      s.lootLog.length = 0;
      // 只留一只 Boss：档位来自 monster.xlsx，件数 12、保底紫。
      s.skeletons = [s.skeletons[0]!];
      s.skeletons[0]!.monsterId = '900001';
      s.skeletons[0]!.hp = 1;
    }
    expect(damageSkeleton(a, 0, 9999, { source: WORLD_SOURCE, dirX: 1, dirY: 0 })).toBe(true);
    expect(damageSkeleton(b, 0, 9999, { source: WORLD_SOURCE, dirX: 1, dirY: 0 })).toBe(true);
    expect(a.drops).toHaveLength(12);
    expect(b.drops).toHaveLength(12);
    expect(a.lootLog).toHaveLength(12);
    expect(a.drops.map((d) => [d.uid, d.itemId, d.quality, d.flight?.delay]))
      .toEqual(b.drops.map((d) => [d.uid, d.itemId, d.quality, d.flight?.delay]));
    expect(a.lootLog).toEqual(b.lootLog);
    // 保底紫真的出现；飞行 index 按品质升序，暗金排最后。
    expect(a.lootLog.some((r) => r.quality === '紫')).toBe(true);
    const ranks = a.drops.map((d) => dropQualityRank(d.quality));
    expect(ranks).toEqual([...ranks].sort((x, y) => x - y));
    expect(a.drops.map((d) => d.flight?.delay))
      .toEqual(a.drops.map((_d, i) => i * 0.12));
    expect(a.drops).toEqual(b.drops);
    expect(hashGameParts(a)).toEqual(hashGameParts(b));
    expect(hashGameState(a, 0)).toBe(hashGameState(b, 0));

    const quiet = new Map<string, StepInput>([[A, EMPTY_STEP_INPUT], [B, EMPTY_STEP_INPUT]]);
    for (let tick = 0; tick < 60; tick += 1) {
      stepAll(a, DT, quiet);
      stepAll(b, DT, quiet);
    }
    expect(hashGameState(a, 60)).toBe(hashGameState(b, 60));
  });
});

/** 拖出背包丢弃：命令经帧表贴帧后，两端必须在同一逻辑帧摘除并生成同一件掉落物。 */
describe('局内拖出背包丢弃（2026-12-09）', () => {
  it('drop 命令两端 drops / hash 一致，只摘发起者那一件', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    const spot = { x: sa.state.map.spawn.x, y: sa.state.map.spawn.y };
    placeBoth(sa.state, sb.state, { [A]: spot, [B]: { x: spot.x + 200, y: spot.y } });
    for (const s of [sa.state, sb.state]) {
      s.drops = [];
      const p = s.players.find((q) => q.id === A)!;
      p.runInventory.bag = [];
      p.runInventory.equipped = Array.from({ length: 10 }, () => null);
      p.runInventory.safe = [];
      expect(collectDrop(p.runInventory, 'drop-me', '30002').where).toBe('bag');
    }
    const bBag = (s: GameState) => s.players.find((q) => q.id === B)!.runInventory.bag.length;
    const beforeB = bBag(sa.state);
    // item=0 是 [bag..., equipped..., safe...] 里的下标，两端按发起者实体解析。
    const dropFrame = frameAt({
      runCmd: { action: 'drop', item: 0, slot: 0, container: 'bag', col: 0, row: 0 },
    });
    let flightChecked = false;
    runTicks([sa, sb], 30, (tick) => tick === 1 ? [{ id: A, frame: dropFrame }] : [], (tick) => {
      if (tick !== 3) return;
      // 爆装同款喷射落地动画：起跳不延迟、两端飞行状态逐位一致。
      expect(sa.state.drops[0]!.flight?.delay).toBe(0);
      expect(sa.state.drops[0]!.flight?.height).toBe(58);
      expect(sa.state.drops).toEqual(sb.state.drops);
      flightChecked = true;
    });
    expect(flightChecked).toBe(true);

    const da = sa.state.drops;
    const db = sb.state.drops;
    expect(da).toHaveLength(1);
    expect(da[0]).toMatchObject({ itemId: '30002' });
    expect(da[0]!.fromDeathDrop).toBeUndefined(); // 不写回任何人的存档
    expect(da[0]!.flight).toBeUndefined();        // 落地后飞行态按既有规则清掉
    expect(da).toEqual(db);
    for (const s of [sa.state, sb.state]) {
      expect(s.players.find((q) => q.id === A)!.runInventory.bag).toEqual([]);
      expect(bBag(s)).toBe(beforeB); // 没有误摘另一个座位的东西
    }
    expectSameWorld(sa, sb);
  });
});

/**
 * 局内维修锉刀（2026-12-09）：命令经帧表贴帧 → `Player.repair` 进 hash →
 * 5 秒引导逐帧衰减 → 完成才按 uid 取走一件并补耐久。两座位必须逐位一致。
 */
describe('局内维修锉刀：5 秒引导两端闭环', () => {
  /**
   * 两端给 A 装同一把磨损的表内武器 + 同一叠 3 件 20 点锉刀。
   * `weaponDefId` 决定装备品质（10001 白 / 10006 暗金），`toolDefId` 决定工具品质
   * （30004 白 / 30019 暗金 20 点），用来覆盖品质门禁的 =、<、> 三种关系。
   */
  function repairFixture(sa: Seat, sb: Seat, weaponDefId = '10001', toolDefId = '30004'): void {
    // 两个座位必须分开：重叠解算按 players 数组顺序推人，两端数组顺序相反会先分叉。
    const spot = { x: sa.state.map.spawn.x, y: sa.state.map.spawn.y };
    placeBoth(sa.state, sb.state, { [A]: spot, [B]: { x: spot.x + 200, y: spot.y } });
    armBoth(sa.state, sb.state, weaponDefId);
    for (const s of [sa.state, sb.state]) {
      const p = s.players.find((q) => q.id === A)!;
      p.runInventory.bag = [];
      p.runInventory.equipped[0] = { uid: 'weapon-a', defId: weaponDefId, damage: 22, durability: 60 };
      expect(collectDrop(p.runInventory, 'tool-a', toolDefId).where).toBe('bag');
      p.runInventory.bag[0] = { ...p.runInventory.bag[0]!, count: 3 };
    }
  }
  const pA = (s: GameState) => s.players.find((q) => q.id === A)!;
  const repairFrame = frameAt({
    runCmd: { action: 'repair', item: 0, slot: 0, container: 'bag', col: 0, row: 0 },
  });

  it('贴帧起手、引导中 hash 一致；5 秒后两端同帧只扣一件并补 20 点', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    repairFixture(sa, sb);
    let guided = false;
    runTicks([sa, sb], 140, (tick) => tick === 1 ? [{ id: A, frame: repairFrame }] : [], (tick) => {
      if (tick !== 5) return;
      const ra = pA(sa.state).repair;
      const rb = pA(sb.state).repair;
      expect(ra).not.toBeNull();
      expect(ra).toEqual(rb);              // toolUid / slot / amount / toolQuality / seconds 逐位一致
      expect(ra!.amount).toBe(20);
      expect(ra!.toolQuality).toBe('白');  // 品质锁进 S，完成时不再依赖查表
      expect(ra!.seconds).toBeLessThan(5); // 真的在衰减，不是静态标记
      expect(hashGameState(sa.state, tick)).toBe(hashGameState(sb.state, tick));
      guided = true;
    });
    expect(guided).toBe(true);
    for (const s of [sa.state, sb.state]) {
      const p = pA(s);
      expect(p.repair).toBeNull();
      expect(p.runInventory.equipped[0]!.durability).toBe(80);
      expect(p.runInventory.equipped[0]!.durabilityMax).toBeUndefined(); // 不扣上限
      expect(p.runInventory.bag[0]!.count).toBe(2);                       // 只取一件
    }
    expectSameWorld(sa, sb);
  });

  it('闪避打断：两端同帧取消引导，不扣道具、不加耐久', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    repairFixture(sa, sb);
    runTicks([sa, sb], 30, (tick) => {
      if (tick === 1) return [{ id: A, frame: repairFrame }];
      if (tick === 10) return [{ id: A, frame: frameAt({ dodge: true }) }];
      return [];
    });
    for (const s of [sa.state, sb.state]) {
      const p = pA(s);
      expect(p.repair).toBeNull();
      expect(p.runInventory.equipped[0]!.durability).toBe(60);
      expect(p.runInventory.bag[0]!.count).toBe(3);
    }
    expectSameWorld(sa, sb);
  });

  it('品质门禁 · 工具品质低于装备：两端一致免费拒绝（不扣道具、不加耐久）', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    repairFixture(sa, sb, '10006', '30004'); // 暗金剑 vs 白锉刀
    runTicks([sa, sb], 30, (tick) => tick === 1 ? [{ id: A, frame: repairFrame }] : []);
    for (const s of [sa.state, sb.state]) {
      const p = pA(s);
      expect(p.repair).toBeNull();
      expect(p.runInventory.equipped[0]!.durability).toBe(60);
      expect(p.runInventory.bag[0]!.count).toBe(3);
    }
    expectSameWorld(sa, sb);
  });

  it('品质门禁 · 工具品质高于装备：两端同帧完成，toolQuality 进 hash', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    repairFixture(sa, sb, '10001', '30019'); // 白剑 vs 暗金 20 点锉刀
    let guided = false;
    runTicks([sa, sb], 140, (tick) => tick === 1 ? [{ id: A, frame: repairFrame }] : [], (tick) => {
      if (tick !== 5) return;
      expect(pA(sa.state).repair?.toolQuality).toBe('暗金');
      expect(pA(sa.state).repair).toEqual(pA(sb.state).repair);
      expect(hashGameState(sa.state, tick)).toBe(hashGameState(sb.state, tick));
      guided = true;
    });
    expect(guided).toBe(true);
    for (const s of [sa.state, sb.state]) {
      const p = pA(s);
      expect(p.repair).toBeNull();
      expect(p.runInventory.equipped[0]!.durability).toBe(80);
      expect(p.runInventory.bag[0]!.count).toBe(2);
    }
    expectSameWorld(sa, sb);
  });

  it('冬藏：带铭刻的玩家起手 3 秒引导，两端同帧完成且 hash 一致', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    repairFixture(sa, sb);
    // 铭刻挂在玩家实体上（starNodes 已在 PLAYER_KEYS / hash），两端必须同源。
    for (const s of [sa.state, sb.state]) pA(s).starNodes = ['demeter_oath_n3'];
    let guided = false;
    // 100 tick ≈ 4.17s：够 3 秒完成，但不够不带铭刻的 5 秒引导。
    runTicks([sa, sb], 100, (tick) => tick === 1 ? [{ id: A, frame: repairFrame }] : [], (tick) => {
      if (tick !== 5) return;
      const ra = pA(sa.state).repair;
      expect(ra).not.toBeNull();
      expect(ra).toEqual(pA(sb.state).repair);
      expect(ra!.seconds).toBeGreaterThan(2.7); // 起手是 3 秒，不是表值 5 秒
      expect(ra!.seconds).toBeLessThan(3);      // 真的在逐帧衰减
      expect(hashGameState(sa.state, tick)).toBe(hashGameState(sb.state, tick));
      guided = true;
    });
    expect(guided).toBe(true);
    for (const s of [sa.state, sb.state]) {
      const p = pA(s);
      expect(p.repair).toBeNull();
      expect(p.runInventory.equipped[0]!.durability).toBe(80);
      expect(p.runInventory.bag[0]!.count).toBe(2);
    }
    expectSameWorld(sa, sb);
  });
});

/**
 * 容器尺寸进 S（2026-12-10 用户拍板）：局外选好保险格规格 / 买好背包档位，
 * 出征时固化进 `RunLoadout.grid`，由 CVM 开局快照同源下发，落到每个玩家实体的
 * `runInventory` 上（`PLAYER_KEYS` 已覆盖 ⇒ 自动进 hash）。
 *
 * 两端「谁是谁」不同，但**每个人的规格必须与对面眼里的一致**；少带一项、
 * 或者各端读本机存档，第一帧 `players` 分项就会分叉。
 */
describe('容器尺寸进 S：规格不同但同源，两座位逐位一致', () => {
  type Grid = { bagCols: number; bagRows: number; safeCols: number; safeRows: number };
  const GRID_A: Grid = { bagCols: 12, bagRows: 6, safeCols: 3, safeRows: 3 };
  const GRID_B: Grid = { bagCols: 8, bagRows: 6, safeCols: 2, safeRows: 1 }; // 赠送 1×2

  function loadout(grid: Grid) {
    return {
      bag: [], safe: [],
      equipped: Array.from({ length: 10 }, () => null),
      activeWeaponSlot: 0 as const,
      grid,
    };
  }

  function capacitySeat(me: string, peer: string, mine: Grid, theirs: Grid): Seat {
    const s = createState();
    setArena(s, arena);
    s.online = true;
    s.player.id = me;
    s.me = me;
    // 本机实体也只能用快照建（CVM 同源），不许读本机 deployment 的 loadout。
    deployRun(s, {
      kind: 'pvpve', seed: 1234, loadout: loadout(mine), stars: { nodes: [], skills: [] },
    });
    s.players = [s.player, createRemotePlayer(peer, peer, s.map.spawn, {
      loadout: loadout(theirs), stars: { nodes: [], skills: [] },
    }, s.world)];
    return { id: me, state: s, driver: createSyncDriver(0, 1) };
  }

  it('两端规格落位一致，跑完空帧全状态 hash 相同；篡改一端即被抓出', () => {
    const sa = capacitySeat(A, B, GRID_A, GRID_B);
    const sb = capacitySeat(B, A, GRID_B, GRID_A);
    placeBoth(sa.state, sb.state, { [A]: { x: 100, y: 100 }, [B]: { x: 300, y: 100 } });
    for (const s of [sa.state, sb.state]) {
      expect(s.players.find((p) => p.id === A)!.runInventory.safeGrid).toEqual({ cols: 3, rows: 3 });
      expect(s.players.find((p) => p.id === A)!.runInventory.bagGrid).toEqual({ cols: 12, rows: 6 });
      expect(s.players.find((p) => p.id === B)!.runInventory.safeGrid).toEqual({ cols: 2, rows: 1 });
    }
    runTicks([sa, sb], 120, () => []);
    expectSameWorld(sa, sb);

    // 护栏必须能证伪：只改一端某个玩家的规格，`players` 分项就要变。
    sb.state.players.find((p) => p.id === A)!.runInventory.safeGrid = { cols: 2, rows: 2 };
    expect(hashGameState(sb.state, TICKS)).not.toBe(hashGameState(sa.state, TICKS));
  });
});

/**
 * 非正方形物品自动旋转（2026-12-10）：命令只带 `{col,row}`，两端从同一份 S
 * 用同一份 `fitRotation()` 推出朝向并写进 `runInventory.safe`（进 hash）。
 * 单测用一个座位天然测不到「一端转了一端没转」，这里必须两座位闭环。
 */
describe('自动旋转进 S：4×2 孙子兵法拖进 2×4 保险格', () => {
  it('place 命令贴帧后两端同帧转 90°，全状态 hash 一致', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    const spot = { x: sa.state.map.spawn.x, y: sa.state.map.spawn.y };
    placeBoth(sa.state, sb.state, { [A]: spot, [B]: { x: spot.x + 200, y: spot.y } });
    for (const s of [sa.state, sb.state]) {
      const p = s.players.find((q) => q.id === A)!;
      p.runInventory.bag = [];
      p.runInventory.equipped = Array.from({ length: 10 }, () => null);
      p.runInventory.safe = [];
      p.runInventory.safeGrid = { cols: 4, rows: 2 }; // 2×4 = 2 行 4 列
      p.runInventory.safeCols = 4;
      p.runInventory.safeRows = 2;
      // 孙子兵法 = 4×2（2 列 4 行），原朝向放不进只有 2 行的保险格。
      expect(collectDrop(p.runInventory, 'book-a', '46602').where).toBe('bag');
    }
    const placeFrame = frameAt({
      runCmd: { action: 'place', item: 0, slot: 0, container: 'safe', col: 0, row: 0 },
    });
    runTicks([sa, sb], 20, (tick) => tick === 1 ? [{ id: A, frame: placeFrame }] : [], () => {});
    for (const s of [sa.state, sb.state]) {
      const inv = s.players.find((q) => q.id === A)!.runInventory;
      expect(inv.bag).toEqual([]);
      expect(inv.safe).toHaveLength(1);
      expect(inv.safe[0]).toMatchObject({ uid: 'book-a', defId: '46602', col: 0, row: 0, rotated: true });
      expect(s.players.find((q) => q.id === B)!.runInventory.safe).toEqual([]);
    }
    expectSameWorld(sa, sb);
    // 朝向真的进 hash：只抹掉一端的 `rotated`，`players` 分项必须当场分叉。
    const tampered = sb.state.players.find((p) => p.id === A)!.runInventory;
    tampered.safe[0] = { ...tampered.safe[0]!, rotated: false };
    expect(hashGameState(sb.state, TICKS)).not.toBe(hashGameState(sa.state, TICKS));
  });
});

/**
 * 局内点击红 / 蓝药「使用」（2026-12-10，RUN_ACTION_USE=7）：命令块只带一个
 * 物品序号，两端都在 withPlayer 上下文里反查到**被点的那一叠**，只扣这一叠
 * 一瓶并起同一段回复计时。背包格与保险格都要覆盖：后者 Z/X 键盘喝不到。
 */
describe('局内点击药「使用」：use 命令两座位闭环', () => {
  const pA = (s: GameState) => s.players.find((q) => q.id === A)!;

  function useFixture(sa: Seat, sb: Seat): void {
    const spot = { x: sa.state.map.spawn.x, y: sa.state.map.spawn.y };
    placeBoth(sa.state, sb.state, { [A]: spot, [B]: { x: spot.x + 200, y: spot.y } });
    for (const s of [sa.state, sb.state]) {
      const p = pA(s);
      p.runInventory.bag = [{ uid: 'hp-a', defId: '30002', container: 'bag', col: 0, row: 0, count: 3 }];
      p.runInventory.equipped = Array.from({ length: 10 }, () => null);
      p.runInventory.safe = [{ uid: 'mp-a', defId: '30003', container: 'safe', col: 0, row: 0, count: 2 }];
      p.hp = 100;
      p.mana = 10;
    }
  }

  it('背包那一叠（item=0）：只扣这一叠一瓶，两端起同一段回血计时', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    useFixture(sa, sb);
    const bBag = (s: GameState) => s.players.find((q) => q.id === B)!.runInventory.bag.length;
    const beforeB = bBag(sa.state);
    const useFrame = frameAt({
      runCmd: { action: 'use', item: 0, slot: 0, container: 'bag', col: 0, row: 0 },
    });
    let checked = false;
    runTicks([sa, sb], 30, (tick) => tick === 1 ? [{ id: A, frame: useFrame }] : [], (tick) => {
      if (tick !== 3) return;
      expect(pA(sa.state).hpSurge).toBeGreaterThan(0);
      expect(pA(sa.state).hpSurge).toBe(pA(sb.state).hpSurge);
      expect(hashGameState(sa.state, tick)).toBe(hashGameState(sb.state, tick));
      checked = true;
    });
    expect(checked).toBe(true);
    for (const s of [sa.state, sb.state]) {
      expect(pA(s).runInventory.bag[0]!.count).toBe(2);
      expect(pA(s).runInventory.safe![0]!.count).toBe(2); // 没误喝另一叠
      expect(bBag(s)).toBe(beforeB); // 没误摘另一个座位的东西
    }
    expectSameWorld(sa, sb);
  });

  it('保险格那一叠（item=1）：序号越过背包 / 穿戴仍精确命中，两端一致', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    useFixture(sa, sb);
    const useFrame = frameAt({
      runCmd: { action: 'use', item: 1, slot: 0, container: 'safe', col: 0, row: 0 },
    });
    let checked = false;
    runTicks([sa, sb], 30, (tick) => tick === 1 ? [{ id: A, frame: useFrame }] : [], (tick) => {
      if (tick !== 3) return;
      expect(pA(sa.state).manaSurge).toBeGreaterThan(0);
      expect(pA(sa.state).manaSurge).toBe(pA(sb.state).manaSurge);
      expect(hashGameState(sa.state, tick)).toBe(hashGameState(sb.state, tick));
      checked = true;
    });
    expect(checked).toBe(true);
    for (const s of [sa.state, sb.state]) {
      const inv = pA(s).runInventory;
      // `takeFromStack` 把剩 1 件的叠写成 `count: undefined`（缺省即 1 件）。
      expect(inv.safe![0]!.count ?? 1).toBe(1);
      expect(inv.bag[0]!.count).toBe(3); // 背包那叠红药没动
    }
    expectSameWorld(sa, sb);
  });
});

/** 匠手（2026-12-12）：声响半径按砸箱玩家的星图派生，两端必须逐位一致。 */
describe('铭刻匠手：开箱声响半径按玩家置 0', () => {
  it('A 带匠手 B 不带：起手到砸开整条链路两端 hash 一致', () => {
    const a = makeClient(A, B);
    const b = makeClient(B, A);
    const spot = { x: a.map.spawn.x, y: a.map.spawn.y };
    placeBoth(a, b, { [A]: spot, [B]: { x: spot.x + 200, y: spot.y } });
    for (const s of [a, b]) {
      const pa = s.players.find((p) => p.id === A)!;
      pa.starNodes = ['hephaestus_oath_n3'];
      const obj = s.destructibles[0]!;
      pa.x = obj.x;
      pa.y = obj.y + 40;
      pa.intent.target = { x: pa.x, y: pa.y };
      s.skeletons = [];  // 只钉共享状态逐位一致，排除 AI 索敌等既有噪声
      s.drops = [];
      withPlayer(s, pa, () => expect(beginSmash(s, obj)).toBe('ok'));
    }
    expect(b.destructibles[0]!.uid).toBe(a.destructibles[0]!.uid);
    const quiet = new Map<string, StepInput>([[A, EMPTY_STEP_INPUT], [B, EMPTY_STEP_INPUT]]);
    for (let tick = 0; tick < 180; tick += 1) {
      stepAll(a, DT, quiet);
      stepAll(b, DT, quiet);
    }
    expect(hashGameState(a, 180)).toBe(hashGameState(b, 180));
    expect(a.destructibles[0]!.broken).toBe(true);
    expect(b.destructibles[0]!.broken).toBe(true);
  });
});

/**
 * 脱战归位（2026-12-12）：`homeX/homeY` 与 `goal='home'` 都进 skeletons hash，
 * 归位 / 回睡是 S 层判定，不能让两个座位算出两份世界。
 */
describe('怪物脱战归位：两座位闭环', () => {
  it('醒目起点 + 安静帧跑满：至少一只回睡，两端全状态 hash 逐位一致', () => {
    const a = makeClient(A, B);
    const b = makeClient(B, A);
    const spot = { x: a.map.spawn.x, y: a.map.spawn.y };
    placeBoth(a, b, { [A]: spot, [B]: { x: spot.x + 200, y: spot.y } });
    for (const s of [a, b]) {
      s.destructibles = [];
      s.drops = [];
      for (const sk of s.skeletons) {
        sk.awake = true;
        sk.goal = 'player';
        sk.path = [];
        sk.repath = 0;
      }
    }
    const quiet = new Map<string, StepInput>([[A, EMPTY_STEP_INPUT], [B, EMPTY_STEP_INPUT]]);
    for (let tick = 0; tick < 180; tick += 1) {
      stepAll(a, DT, quiet);
      stepAll(b, DT, quiet);
    }
    expect(hashGameState(a, 180)).toBe(hashGameState(b, 180));
    // 归位分支真的跑到了：正式图里离出生点很远的怪会到家重新睡下。
    expect(a.skeletons.some((sk) => !sk.awake && sk.goal === 'none')).toBe(true);
    for (let i = 0; i < a.skeletons.length; i += 1) {
      const x = a.skeletons[i]!;
      const y = b.skeletons[i]!;
      expect(y.awake).toBe(x.awake);
      expect(y.goal).toBe(x.goal);
      expect(y.x).toBe(x.x);
      expect(y.y).toBe(x.y);
      expect(y.homeX).toBe(x.homeX);
      expect(y.homeY).toBe(x.homeY);
    }
  });
});

/**
 * 上限实时收敛（2026-12-12）：`stepAll()` 帧末按 `sortedPlayers` 对全体各跑一次
 * `syncPlayerVitals()`。三类会改「生效穿戴」的帧演算结果都必须两端同源收敛：
 * 服务器贴定的 equip/unequip/active 命令帧、拾取时武器自动进空槽、耐久打到 0
 * 或修好后失效/恢复。当前血蓝按 oldMax→newMax 等比缩放（去尾 + 钳位）。
 */
const VITAL_AFFIXES = [
  { id: 'attr_stamina_parity', stat: 'attr_stamina', value: 4 },
  { id: 'attr_intellect_parity', stat: 'attr_intellect', value: 3 },
];

/** 把两端 A 的背包清空、怪 / 箱 / 掉落清掉，并把血蓝设成中间值（便于验缩放）。 */
function vitalsFixture(s: GameState): void {
  s.skeletons = [];
  s.destructibles = [];
  s.drops = [];
  const p = playerOf(s, A);
  p.runInventory.bag = [];
  p.runInventory.equipped = Array.from({ length: 10 }, () => null);
  p.runInventory.safe = [];
  p.hp = Math.floor(p.maxHp / 2);
  p.mana = Math.floor(p.maxMana / 2);
}

function playerOf(s: GameState, id: string) {
  return s.players.find((q) => q.id === id)!;
}

describe('上限实时收敛：贴帧穿脱两座位闭环（2026-12-12）', () => {
  it('equip / unequip 命令帧：两端逐帧 hash 一致，上限涨落且当前血蓝等比缩放', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    const spot = { x: sa.state.map.spawn.x, y: sa.state.map.spawn.y };
    placeBoth(sa.state, sb.state, { [A]: spot, [B]: { x: spot.x + 200, y: spot.y } });
    for (const s of [sa.state, sb.state]) {
      vitalsFixture(s);
      const p = playerOf(s, A);
      // 51005 = 戒指，进 bag（item=0），命令帧里 equip 到槽 2。
      expect(collectDrop(p.runInventory, 'vital-ring', '51005', undefined, VITAL_AFFIXES).where).toBe('bag');
    }
    const before = playerOf(sa.state, A);
    const baseHp = before.maxHp;
    const baseMana = before.maxMana;
    const hpBefore = before.hp;
    const manaBefore = before.mana;
    const equipFrame = frameAt({
      runCmd: { action: 'equip', item: 0, slot: 2, container: 'bag', col: 0, row: 0 },
    });
    const unequipFrame = frameAt({
      runCmd: { action: 'unequip', item: 255, slot: 2, container: 'bag', col: 0, row: 0 },
    });
    let wornHp = -1;
    let wornMana = -1;
    let wornMaxHp = -1;
    let wornMaxMana = -1;
    let wornChecked = false;
    let strippedChecked = false;
    runTicks([sa, sb], 30, (tick) => {
      if (tick === 1) return [{ id: A, frame: equipFrame }];
      if (tick === 16) return [{ id: A, frame: unequipFrame }];
      return [];
    }, (tick) => {
      expect(hashGameState(sa.state, tick)).toBe(hashGameState(sb.state, tick));
      const p = playerOf(sa.state, A);
      const q = playerOf(sb.state, A);
      expect(q.maxHp).toBe(p.maxHp);
      expect(q.hp).toBe(p.hp);
      if (tick === 8) {
        const v = vitalsOf(p.runInventory, p.starNodes);
        expect(p.runInventory.equipped[2]).toMatchObject({ uid: 'vital-ring' });
        expect(v.hpMax).toBeGreaterThan(baseHp);
        expect(v.manaMax).toBeGreaterThan(baseMana);
        expect(p.maxHp).toBe(v.hpMax);
        expect(p.maxMana).toBe(v.manaMax);
        expect(p.hp).toBe(Math.trunc(hpBefore * v.hpMax / baseHp));
        expect(p.mana).toBe(Math.trunc(manaBefore * v.manaMax / baseMana));
        expect(playerOf(sa.state, B).maxHp).toBe(baseHp); // 只收敛发起者
        wornHp = p.hp; wornMana = p.mana; wornMaxHp = p.maxHp; wornMaxMana = p.maxMana;
        wornChecked = true;
      }
      if (tick === 24) {
        expect(p.maxHp).toBe(baseHp);
        expect(p.maxMana).toBe(baseMana);
        expect(p.hp).toBe(Math.trunc(wornHp * baseHp / wornMaxHp));
        expect(p.mana).toBe(Math.trunc(wornMana * baseMana / wornMaxMana));
        expect(p.hp).toBeLessThan(wornHp);   // 脱一下不刷血
        expect(p.mana).toBeLessThan(wornMana);
        strippedChecked = true;
      }
    });
    expect(wornChecked).toBe(true);
    expect(strippedChecked).toBe(true);
    expectSameWorld(sa, sb);
  });
});

describe('上限实时收敛：拾取自动进空武器槽（2026-12-12）', () => {
  it('没有命令帧：updateDrops 拾取进槽，帧末收敛后两端上限与 hash 一致', () => {
    const a = makeClient(A, B);
    const b = makeClient(B, A);
    const spot = { x: a.map.spawn.x, y: a.map.spawn.y };
    placeBoth(a, b, { [A]: spot, [B]: { x: spot.x + 200, y: spot.y } });
    for (const s of [a, b]) {
      vitalsFixture(s);
      const p = playerOf(s, A);
      // 已落地的表内武器，站在落点上并下好拾取指令：下一个安静帧由
      // `updateDrops → collectDrop` 自动塞进空武器槽，不是 runCmd 命令帧。
      s.drops = [{
        uid: 'vital-drop', x: spot.x, y: spot.y, kind: 'longsword', t: 0,
        itemId: '10001', affixes: VITAL_AFFIXES,
      }];
      p.intent.pickupTarget = 'vital-drop';
    }
    const baseHp = playerOf(a, A).maxHp;
    const baseMana = playerOf(a, A).maxMana;
    const quiet = new Map<string, StepInput>([[A, EMPTY_STEP_INPUT], [B, EMPTY_STEP_INPUT]]);
    for (let tick = 1; tick <= 30; tick += 1) {
      stepAll(a, DT, quiet);
      stepAll(b, DT, quiet);
      expect(hashGameState(a, tick)).toBe(hashGameState(b, tick));
    }
    for (const s of [a, b]) {
      const p = playerOf(s, A);
      const v = vitalsOf(p.runInventory, p.starNodes);
      expect(p.runInventory.equipped[0]).toMatchObject({ uid: 'vital-drop' });
      expect(s.drops).toHaveLength(0);
      expect(v.hpMax).toBeGreaterThan(baseHp);
      expect(v.manaMax).toBeGreaterThan(baseMana);
      expect(p.maxHp).toBe(v.hpMax);
      expect(p.maxMana).toBe(v.manaMax);
      expect(p.hp).toBeLessThanOrEqual(p.maxHp);
      expect(p.mana).toBeLessThanOrEqual(p.maxMana);
      expect(playerOf(s, B).maxHp).toBe(baseHp);
    }
  });
});

describe('上限实时收敛：耐久失效 / 修好（2026-12-12）', () => {
  it('没有命令帧：帧内耐久变化后帧末收敛，两端上限与 hash 一致', () => {
    const a = makeClient(A, B);
    const b = makeClient(B, A);
    const spot = { x: a.map.spawn.x, y: a.map.spawn.y };
    placeBoth(a, b, { [A]: spot, [B]: { x: spot.x + 200, y: spot.y } });
    const arm = (s: GameState, durability: number): void => {
      const p = playerOf(s, A);
      // 10001 在 weapon.xlsx 里有耐久上限，usableGear 会按当前耐久判失效/生效。
      p.runInventory.equipped[0] = {
        uid: 'worn-vital', defId: '10001', durability, affixes: VITAL_AFFIXES,
      };
      p.weaponSlots[0] = '10001';
      p.activeWeaponSlot = 0;
      p.runInventory.activeWeaponSlot = 0;
    };
    for (const s of [a, b]) {
      vitalsFixture(s);
      arm(s, 40);
    }
    const baseHp = playerOf(a, A).maxHp;
    const baseMana = playerOf(a, A).maxMana;
    const quiet = new Map<string, StepInput>([[A, EMPTY_STEP_INPUT], [B, EMPTY_STEP_INPUT]]);
    let tick = 0;
    const run = (frames: number): void => {
      for (let i = 0; i < frames; i += 1) {
        tick += 1;
        stepAll(a, DT, quiet);
        stepAll(b, DT, quiet);
        expect(hashGameState(a, tick)).toBe(hashGameState(b, tick));
      }
    };
    run(1); // 帧末收敛到「生效中」的上限
    const wornMaxHp = playerOf(a, A).maxHp;
    const wornMaxMana = playerOf(a, A).maxMana;
    expect(wornMaxHp).toBeGreaterThan(baseHp);
    expect(wornMaxMana).toBeGreaterThan(baseMana);

    // 等价于帧内磨损到 0 / 5 秒维修引导完成后的那份 S：两端同源，无命令帧。
    for (const s of [a, b]) arm(s, 0);
    run(2);
    for (const s of [a, b]) {
      const p = playerOf(s, A);
      expect(p.maxHp).toBe(baseHp);
      expect(p.maxMana).toBe(baseMana);
      expect(p.hp).toBeLessThanOrEqual(p.maxHp);
    }
    for (const s of [a, b]) arm(s, 40);
    run(2);
    for (const s of [a, b]) {
      const p = playerOf(s, A);
      expect(p.maxHp).toBe(wornMaxHp);
      expect(p.maxMana).toBe(wornMaxMana);
    }
  });
});

/**
 * 同类装备槽交换（2026-12-12）：把主武器拖到副武器槽时，两槽互换，被顶替的
 * 那件回到源槽而不是落进背包。局外拖放与这里的帧命令共用 `equipItem()`，
 * 所以两端必须在服务器贴定的同一帧得到同一份 `runInventory` / `weaponSlots`。
 */
describe('同类装备槽交换：贴帧 equip 两座位闭环（2026-12-12）', () => {
  it('A 把主武器拖到副武器槽：两端互换、背包不增、逐帧 hash 一致', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    const spot = { x: sa.state.map.spawn.x, y: sa.state.map.spawn.y };
    placeBoth(sa.state, sb.state, { [A]: spot, [B]: { x: spot.x + 200, y: spot.y } });
    for (const s of [sa.state, sb.state]) {
      const p = playerOf(s, A);
      p.runInventory.bag = [];
      p.runInventory.safe = [];
      p.runInventory.equipped = Array.from({ length: 10 }, () => null);
      p.runInventory.equipped[0] = { uid: 'swap-main', defId: '10001', damage: 22, durability: 60 };
      p.runInventory.equipped[1] = { uid: 'swap-off', defId: '10006', damage: 33, durability: 40 };
      p.runInventory.activeWeaponSlot = 0;
      p.activeWeaponSlot = 0;
      p.weaponSlots = ['10001', '10006'];
    }
    // 序号表是 [bag, equipped 非空, safe]；bag / safe 为空 ⇒ equipped[0] 为 item 0。
    const swapFrame = frameAt({
      runCmd: { action: 'equip', item: 0, slot: 1, container: 'bag', col: 0, row: 0 },
    });
    runTicks([sa, sb], 30, (tick) => tick === 1 ? [{ id: A, frame: swapFrame }] : [], (tick) => {
      expect(hashGameState(sa.state, tick)).toBe(hashGameState(sb.state, tick));
    });
    for (const s of [sa.state, sb.state]) {
      const p = playerOf(s, A);
      expect(p.runInventory.equipped[0]).toMatchObject({ uid: 'swap-off', durability: 40 });
      expect(p.runInventory.equipped[1]).toMatchObject({ uid: 'swap-main', durability: 60 });
      expect(p.runInventory.bag).toHaveLength(0);
      expect(p.runInventory.safe).toHaveLength(0);
      expect(p.runInventory.activeWeaponSlot).toBe(0);
      expect(p.activeWeaponSlot).toBe(0);
      expect(p.weaponSlots).toEqual(['10006', '10001']);
    }
    expectSameWorld(sa, sb);
  });
});

/**
 * 联机撤离出口（2026-12-18 用户口径）：A 读条撤离成功后，只有 A 在 S 里
 * 撤离消失，B 不能被一起带出，对局继续跑到最后一个人被击败或撤离。
 *
 * 旧实现把 `s.extracted`（SHARED_KEYS 全局结局）置位 ⇒ 两端同帧冻结、
 * 两端都发 result，B 的壳层弹「撤离成功」并 `rooms.leave()`。这里用真帧钟
 * + 真缺席帧断言：全局结局始终没置、两端逐帧 hash 相同、A/B 的标记各自独立。
 */
describe('联机撤离按玩家结算：A 走后 B 继续（2026-12-18）', () => {
  it('A 撤离 → 两端同帧一致、只有 A 消失、B 继续玩到自己也撤离', () => {
    const sa = seat(A, B);
    const sb = seat(B, A);
    for (const s of [sa.state, sb.state]) {
      // 正式图玩家局是分档开门：剩余 299 秒 ⇒ 一次开满 3 扇（两端同 seed 同序）。
      s.runSeconds = 299;
      // 夹具里不放怪，免得受击打断引导（两端同一份 S，不引入本机特权）。
      s.skeletons = [];
      updatePortalSchedule(s);
    }
    expect(sa.state.portals.map((p) => p.id)).toEqual(sb.state.portals.map((p) => p.id));
    // 座位夹具各自把「本机」放在 spawnBase、远端放在 map.spawn，两端天然不同；
    // 先把两个人钉到各自门圈中心对齐，再交给真帧钟（与其他用例的 placeBoth 同理）。
    const aGate = sa.state.portals[0]!;
    const bGate = sa.state.portals[1]!;
    placeBoth(sa.state, sb.state, {
      [A]: { x: aGate.x, y: aGate.y },
      [B]: { x: bGate.x, y: bGate.y },
    });
    const A_EXTRACT_AT = 2;
    const B_EXTRACT_AT = 210;
    const intents = (tick: number) => {
      if (tick === A_EXTRACT_AT) return [{ id: A, frame: frameAt({ extractChannel: true }) }];
      if (tick === B_EXTRACT_AT) return [{ id: B, frame: frameAt({ extractChannel: true }) }];
      return [];
    };
    runTicks([sa, sb], 420, intents, (tick) => {
      expect(hashGameState(sa.state, tick), `tick ${tick}`).toBe(hashGameState(sb.state, tick));
      if (tick === A_EXTRACT_AT + 200) {
        // 引导 8 秒 = 192 帧（24Hz），此处 A 已经走了，B 还在局里。
        for (const s of [sa.state, sb.state]) {
          expect(s.extracted, '全局结局不该被置位').toBe(false);
          expect(s.gameOver).toBe(false);
          expect(s.timedOut).toBe(false);
          expect(playerOf(s, A).extracted).toBe(true);
          expect(playerOf(s, A).hp).toBe(0);
          expect(playerOf(s, B).extracted).toBe(false);
          expect(playerOf(s, B).hp).toBeGreaterThan(0);
        }
        // B 端看不到 A 这个人，也不该再吃到 A 提供的视野。
        expect(sb.state.remotes.map((p) => p.id)).toEqual([]);
        expect(visibilityViewers(sb.state).map((v) => v.id)).toEqual([B]);
        // 对局没有冻结：时钟、单局倒计时都还在走。
        expect(sb.state.t).toBeGreaterThan(0);
        expect(sb.state.runSeconds).toBeLessThan(299);
      }
    });
    // 最后一个人撤离也不置全局结局；两人各自带标记留在名单里进 hash。
    for (const s of [sa.state, sb.state]) {
      expect(s.extracted).toBe(false);
      expect(playerOf(s, A).extracted).toBe(true);
      expect(playerOf(s, B).extracted).toBe(true);
      expect(s.t).toBeGreaterThan(0);
      expect(s.runSeconds).toBeLessThan(299);
    }
    expectSameWorld(sa, sb);
  });
});
