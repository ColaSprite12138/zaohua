import { describe, expect, it } from 'vitest';
import { dropAtPoint, hitTestEnemy } from '../attack.ts';
import {
  createState,
  DROP_LABEL_ROWS,
  DROP_LABEL_STEP,
  dropLabelAnchor,
  dropLabelRect,
  refreshHover,
  step, syncWeaponSlots,
  type GameState,
  type StepInput,
} from '../simulation.ts';
import { canPlayerSee } from '../visibility.ts';
import { MELEE_RANGE_BARE, PLAYER_MOVE_SPEED } from '../state.ts';
import { gearMoveSpeedOf } from '../attributes.ts';
import { moveGoalOf, moveSpeedFactors, moveSpeedOf } from '../movement.ts';
import { applyStatus } from '../status.ts';
import { VIEW_H, VIEW_W } from '../../shared/constants.ts';
import { cameraFor, nearestWalkable, walkable } from '../world.ts';
import { arena } from '../../resource/maps/arena.generated.ts';

const input = (over: Partial<StepInput> = {}): StepInput => ({
  mouse: undefined,
  pointerDown: false,
  pointerHeld: false,
  pointerUp: false,
  dodge: false,
  ...over,
});

function frames(s: GameState, n: number, over: Partial<StepInput> = {}): void {
  for (let i = 0; i < n; i += 1) step(s, 1 / 60, input(over));
}

/** 武器门禁夹具：表内大剑 + 实例主词条钉在 22，让普攻断言仍是旧空手基线。 */
function arm(s: GameState): void {
  s.runInventory.equipped[0] = { uid: 'fixture-weapon', defId: '10001', damage: 22, spell: 0 };
  syncWeaponSlots(s);
}

/**
 * 夹具里第一只怪距玩家 482px，超出默认视野 448px —— 它本来就站在迷雾里。
 * 要验「看得见时」的点击 / 光标契约，就把视野放宽到 640（合法区间 8–120 格）。
 * 视野外的行为由下面那组用例单独钉住，不许靠改断言绕过。
 */
function seeFixtureEnemies(s: GameState): void {
  s.visionRadius = 640;
}

/** One short click: down, three held frames (~67 ms), then release. */
function click(s: GameState, x: number, y: number): void {
  const mouse = { x, y };
  step(s, 1 / 60, input({ mouse, pointerDown: true, pointerHeld: true }));
  frames(s, 3, { mouse, pointerHeld: true });
  step(s, 1 / 60, input({ mouse, pointerUp: true }));
}

/**
 * Press and DRAG: following is a distance decision now, so a hold that never
 * moves the pointer stays a click (and would attack on release).
 */
function hold(s: GameState, x: number, y: number, seconds = 0.4): void {
  step(s, 1 / 60, input({ mouse: { x, y }, pointerDown: true, pointerHeld: true }));
  frames(s, Math.round(seconds * 60), { mouse: { x: x + 40, y }, pointerHeld: true });
}

function release(s: GameState, x: number, y: number): void {
  step(s, 1 / 60, input({ mouse: { x, y }, pointerUp: true }));
}

describe('click-to-move / held-cursor movement contract', () => {
  it('hovering the pointer never moves the player', () => {
    const s = createState();
    const x = s.player.x;
    const y = s.player.y;
    frames(s, 90, { mouse: { x: 100, y: 300 } });
    expect(s.player.x).toBe(x);
    expect(s.player.y).toBe(y);
    expect(s.moveMode).toBe('idle');
  });

  it('a click on the ground moves there, stops, and never attacks', () => {
    const s = createState();
    const dest = { x: 700, y: 400 };
    click(s, dest.x, dest.y);
    expect(s.attackOrder).toBe(false);
    expect(s.targetEnemy).toBe(null);

    frames(s, 240, { mouse: dest });
    expect(Math.hypot(s.player.x - dest.x, s.player.y - dest.y)).toBeLessThan(7);
    expect(s.moveMode).toBe('idle');
    expect(s.attacks).toBe(0);

    const x = s.player.x;
    const y = s.player.y;
    frames(s, 90, { mouse: { x: 1200, y: 650 } });
    expect(s.player.x).toBe(x);
    expect(s.player.y).toBe(y);
    expect(s.moveMode).toBe('idle');
  });

  it('跨逻辑步的短点击：松手帧鼠标已移走，仍按下达落点结算（不被判成拖拽）', () => {
    // 真机 2026-12-08：down 帧锁存落点 A，up 帧读到的 h.mouse 已移向下一个
    // 落点 B。旧实现在这一帧算出 drag > 12 并把 press 升级成 hold，
    // 但 pointerHeld=false 既不进 follow 分支、pointerUp 分支又跳过 setTarget
    // ⇒ 点击被静默吞掉（实测 29 次点击只有 11 次下达指令）。
    const s = createState();
    const dest = { x: 700, y: 400 };
    const moved = { x: 900, y: 520 };
    step(s, 1 / 60, input({ mouse: dest, pointerDown: true, pointerHeld: true }));
    // 中间安静帧：手已松开，鼠标移到了别处。
    step(s, 1 / 60, input({ mouse: moved }));
    step(s, 1 / 60, input({ mouse: moved, pointerUp: true }));
    expect(s.press).toBe(null);
    expect(Math.round(s.target.x)).toBe(dest.x);
    expect(Math.round(s.target.y)).toBe(dest.y);
    expect(s.moveMode).toBe('point');
    expect(s.attackOrder).toBe(false);
  });

  it('clicking any quadrant walks the matching direction', () => {
    for (const [sx, sy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]] as const) {
      const s = createState();
      const dest = { x: s.player.x + sx * 190, y: s.player.y + sy * 100 };
      click(s, dest.x, dest.y);
      frames(s, 24, { mouse: dest });
      expect((s.player.x - 400) * sx).toBeGreaterThan(0);
      expect((s.player.y - 470) * sy).toBeGreaterThan(0);
    }
  });

  it('a held left button follows the live cursor; release freezes the waypoint', () => {
    const s = createState();
    const startX = s.player.x;
    hold(s, 900, 400, 0.45);
    expect(s.moveMode).toBe('follow');
    frames(s, 20, { mouse: { x: 900, y: 400 }, pointerHeld: true });
    expect(s.player.x).toBeGreaterThan(startX);

    frames(s, 40, { mouse: { x: 200, y: 600 }, pointerHeld: true });
    expect(s.target.x).toBe(200);
    expect(s.target.y).toBe(600);
    expect(s.moveMode).toBe('follow');

    release(s, 200, 600);
    expect(s.moveMode).toBe('point');
    frames(s, 10, { mouse: { x: 1200, y: 300 } });
    expect(s.target.x).toBe(200);
    expect(s.target.y).toBe(600);
    expect(s.moveMode).toBe('point');
  });

  it('a dodge keeps its own waypoint even while the cursor is held elsewhere', () => {
    const s = createState();
    click(s, 700, 400);
    frames(s, 30, { mouse: { x: 700, y: 400 } });
    const before = s.player.x;

    step(s, 1 / 60, input({ mouse: { x: 200, y: 300 }, pointerHeld: true, dodge: true }));
    expect(s.target.x).toBeGreaterThan(before);
    frames(s, 10, { mouse: { x: 200, y: 300 }, pointerHeld: true });
    expect(s.player.x).toBeGreaterThan(before);
    expect(s.target.x).toBeGreaterThan(before);
  });
});

describe('targeted melee contract', () => {
  it('a ground click near, but not on, an enemy never attacks', () => {
    const s = createState();
    const sk = s.skeletons[0];
    expect(sk).toBeDefined();
    click(s, sk!.x, sk!.y - 120);
    frames(s, 30);
    expect(s.attacks).toBe(0);
    expect(s.attackOrder).toBe(false);
  });

  it('clicking an enemy in range swings once and damages only that enemy', () => {
    const s = createState();
    arm(s);
    const target = s.skeletons[0]!;
    const bystanderHp = s.skeletons[1]!.hp;
    // 空手可达距离是 58（2026-11-17 收紧，原先 140）；留 18px 余量，
    // 免得"玩家被 nearestWalkable 挪几像素"就把这条边界用例推翻。
    s.player.x = target.x - (MELEE_RANGE_BARE - 18);
    s.player.y = target.y;
    const hpBefore = target.hp;

    click(s, target.x, target.y - 30);
    expect(s.attacks).toBe(1);
    expect(target.hp).toBe(hpBefore - 22);
    expect(s.skeletons[1]!.hp).toBe(bystanderHp);
    expect(s.attackOrder).toBe(false);
    expect(s.targetEnemy).toBe(null);

    // One click = one swing; no auto-repeat.
    frames(s, 60, { mouse: { x: target.x, y: target.y - 30 } });
    expect(s.attacks).toBe(1);
  });

  it('clicking a distant enemy approaches first and swings only in range', () => {
    const s = createState();
    arm(s);
    seeFixtureEnemies(s);
    const target = s.skeletons[0]!;
    const bystanderHp = s.skeletons[1]!.hp;
    const hpBefore = target.hp;

    click(s, target.x, target.y - 30);
    expect(s.attackOrder).toBe(true);
    expect(s.targetEnemy).toBe(0);
    expect(s.attacks).toBe(0);

    frames(s, 240, { mouse: { x: target.x, y: target.y - 30 } });
    expect(s.attacks).toBe(1);
    expect(target.hp).toBeLessThan(hpBefore);
    expect(s.skeletons[1]!.hp).toBe(bystanderHp);
    expect(s.attackOrder).toBe(false);
  });

  it('clicking the tiny model under an enemy is NOT a pickup (name plate only)', () => {
    const s = createState();
    // Snapshot the position: the skeleton chases the player during stepping.
    const dropX = s.skeletons[0]!.x;
    const dropY = s.skeletons[0]!.y;
    s.drops.push({ uid: 'test-drop-a', x: dropX, y: dropY, kind: 'longsword', t: 0 });
    s.player.x = dropX - 80;
    s.player.y = dropY;

    // 用户 2026-12-12：小模型不再可点，只有名字牌才下单拾取。
    click(s, dropX, dropY);
    expect(s.pickupTarget).toBe(null);
    expect(s.hoverDrop).toBe(null);
    expect(s.attackOrder).toBe(false);
    expect(s.attacks).toBe(0);
    // 这一点按正常优先级交给怪 / 箱子 / 地面，不再被掉落物吞掉。
  });

  it('a body-centre click still attacks the enemy even with a drop at its feet', () => {
    const s = createState();
    arm(s);
    const sx = s.skeletons[0]!.x;
    const sy = s.skeletons[0]!.y;
    const hp0 = s.skeletons[0]!.hp;
    s.drops.push({ uid: 'test-drop-b', x: sx, y: sy, kind: 'longsword', t: 0 });
    s.player.x = sx - (MELEE_RANGE_BARE - 18);
    s.player.y = sy;

    click(s, sx, sy - 30);
    expect(s.attacks).toBe(1);
    expect(s.skeletons[0]!.hp).toBeLessThan(hp0);
  });

  it('a long hold cancels a pending attack order and never attacks', () => {
    const s = createState();
    arm(s);
    seeFixtureEnemies(s);
    const target = s.skeletons[0]!;
    click(s, target.x, target.y - 30);
    expect(s.attackOrder).toBe(true);

    hold(s, 300, 300, 0.4);
    expect(s.moveMode).toBe('follow');
    expect(s.attackOrder).toBe(false);
    expect(s.targetEnemy).toBe(null);
    expect(s.attacks).toBe(0);
  });
});

describe('ground loot: name plate is the ONLY click target', () => {
  /**
   * The bug this guards: loot used to claim a 26px circle around the item, so a
   * monster standing on a drop could not be attacked -- every click near its
   * feet ordered a pickup. 用户 2026-12-12 定案后 loot 只认名字牌：
   * 点小模型不再拾取，名牌是玩家主动瞄准的显式目标。
   */
  it('hovering a drop name plate reports the drop and suppresses the sword', () => {
    const s = createState();
    const sk = s.skeletons[0]!;
    // Inside the monster's hold range, so it does not walk off during the test.
    s.player.x = sk.x - 30;
    s.player.y = sk.y;
    s.drops.push({
      uid: 'plate-hover', x: sk.x, y: sk.y, kind: 'longsword', t: 0, name: '提丰之牙',
    });
    const rect = dropLabelRect(s.drops[0]!)!;

    step(s, 1 / 60, input({ mouse: { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 } }));
    expect(s.hoverDrop).toBe('plate-hover');
    expect(s.hoverEnemy).toBe(null);

    // The same monster a few pixels above the plate is still a sword target.
    const live = s.skeletons[0]!;
    step(s, 1 / 60, input({ mouse: { x: live.x, y: live.y - 30 } }));
    expect(s.hoverDrop).toBe(null);
    expect(s.hoverEnemy).toBe(0);
  });

  it('clicking the name plate loots even with a monster standing on the drop', () => {
    const s = createState();
    const sk = s.skeletons[0]!;
    // Out of pickup range (50px): the order must survive the release frame.
    s.player.x = sk.x - 80;
    s.player.y = sk.y;
    const dropX = sk.x;
    const dropY = sk.y;
    s.drops.push({
      uid: 'plate-click', x: dropX, y: dropY, kind: 'longsword', t: 0, name: '提丰之牙',
    });
    const rect = dropLabelRect(s.drops[0]!)!;

    click(s, rect.x + rect.w / 2, rect.y + rect.h / 2);
    expect(s.attackOrder).toBe(false);
    expect(s.attacks).toBe(0);
    expect(s.pickupTarget).toBe('plate-click');
    expect(s.moveMode).toBe('point');
    // The waypoint is the ITEM, not the plate floating 40px above it.
    expect(s.target.x).toBeCloseTo(dropX, 5);
    expect(s.target.y).toBeCloseTo(dropY, 5);
  });

  it('a pickup click inside the pickup range only picks up, never walks', () => {
    const s = createState();
    const sk = s.skeletons[0]!;
    // 20px < 50px 拾取半径：这一下点名牌应该当帧就把东西捡走，不留走位。
    s.player.x = sk.x - 20;
    s.player.y = sk.y;
    s.drops.push({
      uid: 'plate-near', x: sk.x, y: sk.y, kind: 'longsword', t: 0, name: '阿提卡铁剑',
    });
    const rect = dropLabelRect(s.drops[0]!)!;

    click(s, rect.x + rect.w / 2, rect.y + rect.h / 2);
    expect(s.drops).toHaveLength(0);
    expect(s.pickupTarget).toBe(null);
    expect(s.weaponSlots[0]).toBe('longsword');
    expect(s.moveMode).toBe('idle');
    expect(s.path).toEqual([]);
    expect(s.target.x).toBeCloseTo(s.player.x, 5);
    expect(s.target.y).toBeCloseTo(s.player.y, 5);
    // 之后再跑几帧也不许朝已经空掉的掉落点挪过去。
    const x0 = s.player.x, y0 = s.player.y;
    frames(s, 6);
    expect(s.player.x).toBeCloseTo(x0, 5);
    expect(s.player.y).toBeCloseTo(y0, 5);
  });

  it('clicking the tiny model itself is a plain move, not a pickup', () => {
    const s = createState();
    const dropX = s.player.x + 200;
    const dropY = s.player.y;
    s.drops.push({ uid: 'plate-far', x: dropX, y: dropY, kind: 'longsword', t: 0, name: '阿提卡铁剑' });

    // 正中小模型（旧规则 ≤12px 会拾取）：现在只算一次地面移动，连悬停都不亮。
    click(s, dropX, dropY);
    expect(s.pickupTarget).toBe(null);
    expect(s.hoverDrop).toBe(null);
    expect(s.attacks).toBe(0);
    expect(s.moveMode).toBe('point');
    expect(s.target.x).toBe(dropX);
  });
});

describe('every landed drop keeps its own name plate above it', () => {
  /** A drop whose plate is 85px wide (five CJK glyphs). */
  const loot = (uid: string, quality: string, x: number, y: number) => ({
    uid, x, y, kind: 'longsword' as const, t: 0, name: '阿提卡铁剑', quality,
  });
  const TIERS = ['白', '绿', '蓝', '紫', '橙', '白'];

  /** No two plates may cover each other: what is drawn is what is clickable. */
  const expectDisjoint = (rects: NonNullable<ReturnType<typeof dropLabelRect>>[]): void => {
    for (let i = 0; i < rects.length; i += 1) {
      for (let j = i + 1; j < rects.length; j += 1) {
        const a = rects[i]!;
        const b = rects[j]!;
        const overlapX = Math.abs((a.x + a.w / 2) - (b.x + b.w / 2)) < (a.w + b.w) / 2;
        const overlapY = Math.abs((a.y + a.h / 2) - (b.y + b.h / 2)) < (a.h + b.h) / 2;
        expect(overlapX && overlapY).toBe(false);
      }
    }
  };

  it('lifts overlapping plates row by row, then opens a side column -- no cap', () => {
    const s = createState();
    TIERS.forEach((quality, i) => s.drops.push(loot(`q${i}`, quality, 700, 300)));
    step(s, 1 / 60, input({ mouse: { x: 100, y: 100 } }));

    const rects = s.drops.map((drop) => dropLabelRect(drop));
    // 六件全都有牌：旧规则第 6 件 label=null，现在必须挂上。
    expect(rects.every((r) => r !== null)).toBe(true);
    const rows = (rects as NonNullable<typeof rects[number]>[])
      .slice()
      .sort((a, b) => a.column - b.column || a.index - b.index);
    // 品质最高的先占自己的锚点，其余逐行往上；第 6 件开右侧列。
    expect(rows.map((r) => `${r.column}:${r.index}`))
      .toEqual(['0:0', '0:1', '0:2', '0:3', '0:4', '1:0']);
    for (let i = 1; i < DROP_LABEL_ROWS; i += 1) {
      expect(rows[i - 1]!.y - rows[i]!.y).toBe(DROP_LABEL_STEP);
    }
    const anchor = dropLabelAnchor(s.drops[0]!);
    expect(rows[0]!.y).toBe(anchor.y);
    expect(rows[5]!.x).toBeGreaterThan(rows[0]!.x + rows[0]!.w);
    expectDisjoint(rows);
  });

  it('a click on a lifted plate picks that item, not the anchored one', () => {
    const s = createState();
    s.drops.push(loot('low', '白', 700, 300));
    s.drops.push(loot('high', '橙', 700, 300));
    step(s, 1 / 60, input({ mouse: { x: 100, y: 100 } }));

    const low = dropLabelRect(s.drops[0]!)!;
    expect(low.index).toBe(1);
    click(s, low.x + low.w / 2, low.y + low.h / 2);
    expect(s.pickupTarget).toBe('low');
    expect(s.attackOrder).toBe(false);
    expect(s.attacks).toBe(0);
  });

  it('a drop well aside the pile still gets a plate right above itself', () => {
    const s = createState();
    // 250px 外的第 6 件：旧并查集传递合并会把它算进同一堆、被截断藏牌，
    // 也就是「红框里的散落物上方没有名字」那个 bug。放宽视野才点得到它。
    seeFixtureEnemies(s);
    TIERS.forEach((quality, i) => s.drops.push(
      loot(`q${i}`, quality, i === 5 ? 950 : 700, 300),
    ));
    step(s, 1 / 60, input({ mouse: { x: 100, y: 100 } }));

    const far = dropLabelRect(s.drops[5]!)!;
    expect(far).not.toBe(null);
    expect(far.x + far.w / 2).toBeCloseTo(950, 6);
    expect(far.y).toBe(dropLabelAnchor(s.drops[5]!).y);
    expect(far.index).toBe(0);
    expect(far.column).toBe(0);
    click(s, far.x + far.w / 2, far.y + far.h / 2);
    expect(s.pickupTarget).toBe('q5');
    expect(s.attacks).toBe(0);
  });

  it('a large pile never hides a plate and never stacks two on one spot', () => {
    const s = createState();
    for (let i = 0; i < 12; i += 1) {
      s.drops.push(loot(`q${i}`, TIERS[i % TIERS.length]!, 700, 300));
    }
    step(s, 1 / 60, input({ mouse: { x: 100, y: 100 } }));
    const rects = s.drops.map((drop) => dropLabelRect(drop));
    expect(rects.every((r) => r !== null)).toBe(true);
    const rows = rects as NonNullable<typeof rects[number]>[];
    expect(rows.every((r) => r.index < DROP_LABEL_ROWS)).toBe(true);
    expectDisjoint(rows);
  });
});

describe('hover feedback (sword cursor + ring)', () => {
  it('the skeleton under the free cursor is reported, nothing else is', () => {
    const s = createState();
    seeFixtureEnemies(s);
    const sk = s.skeletons[0]!;
    step(s, 1 / 60, input({ mouse: { x: sk.x, y: sk.y - 30 } }));
    expect(s.hoverEnemy).toBe(0);

    const before = s.hoverEnemy;
    step(s, 1 / 60, input({ mouse: { x: 120, y: 120 } }));
    expect(before).toBe(0);
    expect(s.hoverEnemy).toBe(null);
  });

  it('hover is suppressed while the pointer is on the HUD minimap', () => {
    const s = createState();
    const sk = s.skeletons[0]!;
    step(s, 1 / 60, input({ mouse: { x: sk.x, y: sk.y - 30 }, pointerOnHud: true }));
    expect(s.hoverEnemy).toBe(null);
  });

  it('hover never moves the player or orders an attack', () => {
    const s = createState();
    const sk = s.skeletons[0]!;
    const x = s.player.x;
    const y = s.player.y;
    for (let i = 0; i < 40; i += 1) {
      step(s, 1 / 60, input({ mouse: { x: sk.x, y: sk.y - 30 } }));
    }
    expect(s.player.x).toBe(x);
    expect(s.player.y).toBe(y);
    expect(s.attackOrder).toBe(false);
    expect(s.attacks).toBe(0);
  });

  it('a click that just misses the body box still targets that skeleton', () => {
    const s = createState();
    const sk = s.skeletons[0]!;
    // Body centre is clickable, and a 33px sideways miss is inside the assist
    // radius around the torso (a chasing skeleton is hard to pin exactly).
    expect(hitTestEnemy(s, sk.x, sk.y - 30)).toBe(0);
    expect(hitTestEnemy(s, sk.x + 33, sk.y - 30)).toBe(0);
    // Far away, or high above the skull, there is nothing to target.
    expect(hitTestEnemy(s, sk.x + 80, sk.y - 30)).toBe(null);
    expect(hitTestEnemy(s, sk.x, sk.y - 120)).toBe(null);
  });
});

describe('视野之外只能下达移动命令（用户 2026-12-06）', () => {
  it('视野外的怪：无剑光标 / 无悬停环，点击只落一次地面移动', () => {
    const s = createState();
    const sk = s.skeletons[0]!;
    const at = { x: sk.x, y: sk.y - 30 };
    expect(canPlayerSee(s, s.player.id, at.x, at.y)).toBe(false);

    step(s, 1 / 60, input({ mouse: at }));
    expect(s.hoverEnemy).toBe(null);
    expect(s.hoverFoeId).toBe(null);
    expect(s.hoverDrop).toBe(null);
    expect(s.hoverDestructible).toBe(null);
    // refreshHover 的返回值就是「这一下会不会出剑光标」。
    expect(refreshHover(s, at, false)).toBe(false);

    click(s, at.x, at.y);
    expect(s.attackOrder).toBe(false);
    expect(s.targetEnemy).toBe(null);
    expect(s.attacks).toBe(0);
    expect(s.pickupTarget).toBe(null);
    expect(s.smashTarget).toBe(null);
    expect(s.moveMode).toBe('point');
    // 落点是点击处（nearestWalkable 可能吸附几像素），不是怪的当前坐标。
    expect(Math.abs(s.target.x - at.x)).toBeLessThan(100);
    expect(Math.abs(s.target.y - at.y)).toBeLessThan(100);
  });

  it('视野外的掉落名字牌：不报拾取、不产生拾取指令', () => {
    const s = createState();
    const sk = s.skeletons[0]!;
    s.drops.push({ uid: 'far-plate', x: sk.x, y: sk.y, kind: 'longsword', t: 0, name: '雾里的剑' });
    const rect = dropLabelRect(s.drops[0]!)!;
    const at = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
    expect(canPlayerSee(s, s.player.id, at.x, at.y)).toBe(false);

    step(s, 1 / 60, input({ mouse: at }));
    expect(s.hoverDrop).toBe(null);
    expect(refreshHover(s, at, false)).toBe(false);

    click(s, at.x, at.y);
    expect(s.pickupTarget).toBe(null);
    expect(s.attackOrder).toBe(false);
    expect(s.attacks).toBe(0);
    expect(s.moveMode).toBe('point');
  });
});

describe('名牌浮到地图 / 视野外：按掉落落点判可见（用户 2026-12-12）', () => {
  /** 真地图上找一个可达主区格：名牌牌心落在墙 / 虚空，落点本身看得见。 */
  function edgePlateFixture(): { s: GameState; spot: { x: number; y: number } } | null {
    const s = createState();
    const w = s.world;
    const grid = w.grid;
    for (let r = 0; r < w.rows; r += 1) {
      for (let c = 0; c < w.cols; c += 1) {
        if (w.reachable[r * w.cols + c] !== 1) continue;
        const x = (c + 0.5) * grid;
        const y = (r + 0.5) * grid;
        // dropLabelAnchor: bottom = y - 26 - 8, 牌心再往上 10px。
        const plateY = y - 54 + 10;
        if (walkable(w, x, plateY)) continue;
        // 玩家站在落点下方 3 格（> DROP_PICKUP_RANGE，所以这一下要寻路）。
        const py = y + 3 * grid;
        if (!walkable(w, x, py)) continue;
        s.player.x = x;
        s.player.y = py;
        if (!canPlayerSee(s, s.player.id, x, y)) continue;
        if (canPlayerSee(s, s.player.id, x, plateY)) continue;
        return { s, spot: { x, y } };
      }
    }
    return null;
  }

  it('点名牌：悬停认得它，点击按落点寻路并下单拾取', () => {
    const fixture = edgePlateFixture();
    expect(fixture).not.toBeNull();
    const { s, spot } = fixture!;
    s.drops.push({
      uid: 'edge-plate', x: spot.x, y: spot.y, kind: 'longsword', t: 0, name: '磨损奥波尔',
    });
    const rect = dropLabelRect(s.drops[0]!)!;
    const at = { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2 };
    // 复现前提：牌本身在墙 / 虚空里，按点击点判视野会 false。
    expect(canPlayerSee(s, s.player.id, at.x, at.y)).toBe(false);
    expect(dropAtPoint(s, at.x, at.y)?.uid).toBe('edge-plate');

    expect(refreshHover(s, at, false)).toBe(false);
    expect(s.hoverDrop).toBe('edge-plate');
    step(s, 1 / 60, input({ mouse: at }));
    expect(s.hoverDrop).toBe('edge-plate');

    click(s, at.x, at.y);
    expect(s.pickupTarget).toBe('edge-plate');
    expect(s.attackOrder).toBe(false);
    // 走位目标是**物品落点**，不是悬在地图外的名牌位置。
    expect(Math.abs(s.target.x - spot.x)).toBeLessThan(40);
    expect(Math.abs(s.target.y - spot.y)).toBeLessThan(40);
    expect(s.moveMode).toBe('point');
    expect(s.drops.length).toBe(1);
    // 走到落点、进入 DROP_PICKUP_RANGE 后由 updateDrops() 结算，东西真的进包。
    frames(s, 180);
    expect(s.drops.length).toBe(0);
    expect(s.pickupTarget).toBe(null);
    expect(s.carriedItems).toContain('longsword');
  });
});

describe('body vs body collision', () => {
  it('the player cannot walk through a monster', () => {
    const s = createState();
    const sk = s.skeletons[0]!;
    s.player.x = sk.x - 160;
    s.player.y = sk.y;

    // Click 60px PAST the monster: the order is a ground move, not an attack.
    const dest = { x: sk.x + 60, y: sk.y };
    click(s, dest.x, dest.y);
    expect(s.attackOrder).toBe(false);

    frames(s, 200, { mouse: dest });
    const gap = Math.hypot(s.player.x - sk.x, s.player.y - sk.y);
    expect(gap).toBeGreaterThan(21);
    expect(s.player.x).toBeLessThan(sk.x + 60);
  });

  it('two monsters never share one footprint', () => {
    const s = createState();
    const [a, b] = s.skeletons;
    // Stack them on purpose: the frame must untangle them.
    b!.x = a!.x + 3;
    b!.y = a!.y;
    frames(s, 30);
    const gap = Math.hypot(a!.x - b!.x, a!.y - b!.y);
    expect(gap).toBeGreaterThan(19);
  });

  it('separation never pushes a body into a wall', () => {
    const s = createState();
    const sk = s.skeletons[0]!;
    // Wall the pair into the top-right corner, where x is clamped by the map.
    const cols = s.world.cols;
    const rows = s.world.rows;
    const grid = s.world.grid;
    sk.x = cols * grid - 12;
    sk.y = 12;
    s.player.x = sk.x - 4;
    s.player.y = sk.y;
    frames(s, 4);
    expect(s.player.x).toBeGreaterThanOrEqual(0);
    expect(s.player.y).toBeGreaterThanOrEqual(0);
    expect(s.player.x).toBeLessThanOrEqual(cols * grid);
    expect(s.player.y).toBeLessThanOrEqual(rows * grid);
  });
});

describe('click duration must not change the action', () => {
  it('a slow but stationary press still attacks the enemy under the cursor', () => {
    const s = createState();
    arm(s);
    const sk = s.skeletons[0]!;
    // Stand close enough that the skeleton holds still (it only chases beyond 40px).
    s.player.x = sk.x - 30;
    s.player.y = sk.y;
    const m = { x: sk.x, y: sk.y - 30 };

    step(s, 1 / 60, input({ mouse: m, pointerDown: true, pointerHeld: true }));
    // A deliberate click can easily take 600 ms; the pointer never moves.
    frames(s, 36, { mouse: m, pointerHeld: true });
    expect(s.attacks).toBe(0); // nothing happens while the button is merely down
    expect(s.moveMode).toBe('idle'); // a stationary press is not a follow

    step(s, 1 / 60, input({ mouse: m, pointerUp: true }));
    expect(s.attacks).toBe(1); // the release still attacks
  });

  it('a slow but stationary press on the ground is a plain move order', () => {
    const s = createState();
    const dest = { x: 700, y: 400 };
    step(s, 1 / 60, input({ mouse: dest, pointerDown: true, pointerHeld: true }));
    frames(s, 36, { mouse: dest, pointerHeld: true });
    expect(s.moveMode).toBe('idle');
    step(s, 1 / 60, input({ mouse: dest, pointerUp: true }));
    expect(s.moveMode).toBe('point');
    expect(s.target.x).toBe(dest.x);
    expect(s.attacks).toBe(0);
  });

  it('dragging while the button is down follows the cursor and never attacks', () => {
    const s = createState();
    const sk = s.skeletons[0]!;
    s.player.x = sk.x - 30;
    s.player.y = sk.y;
    const start = { x: sk.x, y: sk.y - 30 };
    step(s, 1 / 60, input({ mouse: start, pointerDown: true, pointerHeld: true }));
    frames(s, 12, { mouse: { x: start.x + 40, y: start.y }, pointerHeld: true });
    expect(s.moveMode).toBe('follow');
    step(s, 1 / 60, input({ mouse: { x: start.x + 40, y: start.y }, pointerUp: true }));
    expect(s.attacks).toBe(0);
    expect(s.attackOrder).toBe(false);
  });
});

describe('a moving camera must not change what a click means', () => {
  /**
   * The bug this guards: `press` used to be stored in WORLD space, so while the
   * player walked (camera scrolling) a perfectly still cursor kept changing its
   * world position. After ~12 px of camera travel the "did the pointer move?"
   * test fired, the click became a follow, and clicking an enemy issued a move.
   */
  it('a still cursor stays a click while the camera scrolls beneath it', () => {
    const s = createState({ map: arena });
    // Map centre: the camera only leaves (0,0) once the player is far enough
    // from the world edge, and that is exactly the case being guarded here.
    const spot = nearestWalkable(s.world, s.map.pxWid / 2, s.map.pxHei / 2);
    s.player.x = spot.x;
    s.player.y = spot.y;
    s.camera = cameraFor(s.world, s.player.x, s.player.y);
    expect(s.camera.x).toBeGreaterThan(0);

    // Exactly what the engine feeds the simulation: the world point under the
    // cursor, recomputed every frame from the CURRENT camera.
    const view = { x: VIEW_W * 0.72, y: VIEW_H * 0.4 };
    const at = () => ({ x: s.camera.x + view.x, y: s.camera.y + view.y });

    step(s, 1 / 60, input({ mouse: at(), pointerDown: true, pointerHeld: true }));
    const camStart = s.camera.x;

    // Walk right: the camera follows, so the world point under the cursor moves
    // by tens of pixels even though the pointer never moved on screen.
    for (let i = 0; i < 12; i += 1) {
      s.player.x += 4;
      step(s, 1 / 60, input({ mouse: at(), pointerHeld: true }));
    }
    expect(Math.abs(s.camera.x - camStart)).toBeGreaterThan(12);
    expect(s.press?.hold).toBe(false);
    expect(s.moveMode).toBe('idle');

    step(s, 1 / 60, input({ mouse: at(), pointerUp: true }));
    expect(s.attackOrder).toBe(false);
    expect(s.moveMode).toBe('point');
    // The waypoint is the ground the player aimed at WHEN PRESSING. It must NOT
    // be the world point that has since scrolled under the cursor: that one has
    // drifted by the whole camera delta and would send the character off course.
    expect(Math.abs(s.target.x - (s.camera.x + view.x))).toBeGreaterThan(20);
  });

  it('a real drag still becomes a follow while the camera scrolls', () => {
    const s = createState({ map: arena });
    const spot = nearestWalkable(s.world, s.map.pxWid / 2, s.map.pxHei / 2);
    s.player.x = spot.x;
    s.player.y = spot.y;
    s.camera = cameraFor(s.world, s.player.x, s.player.y);

    const view = { x: VIEW_W * 0.5, y: VIEW_H * 0.5 };
    const at = (dx = 0) => ({ x: s.camera.x + view.x + dx, y: s.camera.y + view.y });
    step(s, 1 / 60, input({ mouse: at(), pointerDown: true, pointerHeld: true }));
    s.player.x += 4;
    step(s, 1 / 60, input({ mouse: at(40), pointerHeld: true }));
    expect(s.moveMode).toBe('follow');
  });
});

describe('walk / turn presentation state (read by the painter)', () => {
  it('a chasing monster faces the player and advances its stride by distance', () => {
    const s = createState();
    const sk = s.skeletons[0]!;
    // Put it well outside strike range so it has to walk.
    sk.x = s.player.x + 220;
    sk.y = s.player.y;
    sk.stride = 0;
    const before = sk.x;
    for (let i = 0; i < 20; i += 1) step(s, 1 / 60, input());
    // Closed the gap (or at least tried to): the walk cycle only advances when
    // ground is actually covered, so a walking monster must have moved.
    expect(sk.x).toBeLessThan(before);
    expect(sk.stride).toBeGreaterThan(0);
    expect(sk.moving).toBe(true);
    // Heading points from the monster to the player: it turns, it does not
    // keep facing one fixed direction while sliding sideways.
    expect(Math.cos(sk.face)).toBeLessThan(-0.95);
  });

  it('a monster facing the other way reports the opposite heading', () => {
    const s = createState();
    const sk = s.skeletons[0]!;
    sk.x = s.player.x - 220;
    sk.y = s.player.y;
    for (let i = 0; i < 10; i += 1) step(s, 1 / 60, input());
    expect(Math.cos(sk.face)).toBeGreaterThan(0.95);
  });

  it('a pinned monster strides no further and swings instead', () => {
    const s = createState();
    const sk = s.skeletons[0]!;
    sk.x = s.player.x + 20;
    sk.y = s.player.y;
    sk.attackCd = 0;
    sk.stride = 4;
    step(s, 1 / 60, input());
    // Inside strike range: it stands and hits, so the feet do not move but a
    // swing shadow is armed for the painter.
    expect(sk.swing).toBeGreaterThan(0);
    expect(sk.moving).toBe(false);
    expect(Math.abs(sk.stride - 4)).toBeLessThan(1);
  });

  it('the player stride advances only while walking, never while hovering', () => {
    const s = createState();
    s.player.stride = 0;
    frames(s, 60, { mouse: { x: 120, y: 300 } });
    expect(s.player.stride).toBe(0);
  });
});

/** 状态栏的「移速加成 / 移速减少」两格读同一份乘区，不许 V 层另算一遍。 */
describe('move speed factors are the walk formula, not a second copy', () => {
  const read = (s: GameState) => {
    const g = moveGoalOf(s, s.player);
    const f = moveSpeedFactors(s, s.player, g.dx, g.dy, g.dist);
    const speed = moveSpeedOf(s, s.player, g.dx, g.dy, g.dist);
    return { f, speed, base: PLAYER_MOVE_SPEED + gearMoveSpeedOf(s.player.runInventory) };
  };

  it('no source: mul 1, no clock, and the HUD cell stays empty', () => {
    const { f, speed, base } = read(createState());
    expect(f.mul).toBe(1);
    expect(f.locked).toBe(false);
    expect(f.timing).toBeNull();
    expect(speed).toBeCloseTo(base * f.mul, 6);
  });

  it('slow 0.5 / athena haste 1.2 / exfil window / repair 0.3 all come from S', () => {
    const s = createState();
    applyStatus(s.player, 'slow');
    let r = read(s);
    expect(r.f.mul).toBe(0.5);
    expect(r.f.timing?.total).toBe(2.5);
    expect(r.speed).toBeCloseTo(r.base * r.f.mul, 6);

    s.player.statuses.length = 0;
    s.player.athena.hasteTicks = 36;
    r = read(s);
    expect(r.f.mul).toBe(1.2);
    expect(r.f.timing).toEqual({ left: 1.5, total: 1.5 });
    expect(r.speed).toBeCloseTo(r.base * r.f.mul, 6);

    s.player.athena.hasteTicks = 0;
    // 润泽窗口要真的点亮铭刻节点才有窗口倍率（starmap 的 passive 节点）。
    s.player.starNodes = ['aphrodite_oath_n3'];
    s.player.passiveState.window = 2;
    r = read(s);
    expect(r.f.mul).toBeCloseTo(1.2);
    expect(r.f.timing).toEqual({ left: 2, total: 3 });
    expect(r.speed).toBeCloseTo(r.base * r.f.mul, 6);

    s.player.passiveState.window = 0;
    s.player.repair = {
      toolUid: 'fixture', slot: 0, amount: 20, toolQuality: 'white', seconds: 4,
    } as typeof s.player.repair;
    r = read(s);
    expect(r.f.mul).toBe(0.3);
    expect(r.f.timing).toEqual({ left: 4, total: 5 });
    expect(r.speed).toBeCloseTo(r.base * r.f.mul, 6);

    // 冬藏把起手时长压到 3 秒：移速计时的 total 与 V 层读条同源乘倍率。
    s.player.starNodes = ['demeter_oath_n3'];
    s.player.repair = {
      toolUid: 'fixture', slot: 0, amount: 20, toolQuality: 'white', seconds: 2.4,
    } as typeof s.player.repair;
    r = read(s);
    expect(r.f.timing).toEqual({ left: 2.4, total: 3 });
  });
});
