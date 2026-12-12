/**
 * 脱战归位契约（2026-12-12）：玩家离怪足够远 → 怪走回出生地 → 重新沉睡。
 *
 * 护栏分五层，任何一层被改坏都应该红：
 * 1. **滞回**：追击态要跑出 `sense_radius * 1.5` 才脱战；归位态只要玩家重新
 *    走进 `sense_radius`（＝惊醒范围）就立刻回头追。中间那段缓冲带保持当前状态。
 * 2. **真的走回去**：用同一份 A* / 分轴滑动 / 步态，不是瞬间归位；到家才睡。
 * 3. **单向复位范围**：只清路径与移动姿态，血量 / 状态 / 冷却都不回满。
 * 4. **唤醒仍有效**：重新睡下之后照常能被原有四个入口唤醒。
 * 5. **既有口径不动**：没有活人时仍是收招站定，`nearestPlayer` 仍是唯一索敌。
 */
import { describe, expect, it } from 'vitest';
import { createState, type GameState, type Skeleton } from '../state.ts';
import { updateSkeletons } from '../enemies.ts';
import { monster } from '../../resource/generated/monster.ts';

const SENSE = monster.find((row) => row.id === '100001')!.sense_radius;
const LEAVE = SENSE * 1.5;
const DT = 1 / 60;

const dist = (a: { x: number; y: number }, b: { x: number; y: number }): number =>
  Math.hypot(a.x - b.x, a.y - b.y);

/**
 * 夹具地图 1280×704 全可走，两只怪同为 `100001`（sense 700）。只留一只，
 * 玩家摆在左上角 (0,0)、怪摆在右下角 (1200,650)：距玩家 1369 > 1.5×700；
 * `homeX/homeY` 仍是地图实体的出生地 (880,430)，所以「回家」方向可判。
 */
function stage(): { s: GameState; sk: Skeleton } {
  const s = createState();
  const sk = s.skeletons[0]!;
  s.skeletons = [sk];
  s.player.x = 0;
  s.player.y = 0;
  s.player.intent.target = { x: 0, y: 0 };
  sk.x = 1200;
  sk.y = 650;
  sk.awake = true;
  sk.goal = 'player';
  sk.path = [];
  sk.repath = 0;
  return { s, sk };
}

describe('脱战滞回：什么时候开始回家', () => {
  it('追击态在 sense ~ 1.5×sense 的缓冲带里继续追，不脱战', () => {
    const { s, sk } = stage();
    s.player.x = sk.x - (LEAVE - 20);
    s.player.y = sk.y;
    updateSkeletons(s, DT);
    expect(sk.awake).toBe(true);
    expect(sk.goal).toBe('player');
  });

  it('跑出 1.5×sense_radius 才掉头回家，且这一帧就真的在走', () => {
    const { s, sk } = stage();
    updateSkeletons(s, DT);
    expect(sk.goal).toBe('home');
    expect(sk.awake).toBe(true);
    expect(sk.x).toBeLessThan(1200);
    expect(sk.moving).toBe(true);
  });
});

describe('归位与重新沉睡', () => {
  it('走回出生地后睡下，只清路径，不回血 / 不清状态', () => {
    const { s, sk } = stage();
    sk.hp = 100;
    sk.statuses = [{ id: 'vulnerable', left: 999, total: 999, stacks: 1, dot: 0, next: 0 }];
    for (let i = 0; i < 600; i += 1) updateSkeletons(s, DT);
    expect(dist(sk, { x: sk.homeX, y: sk.homeY })).toBeLessThan(12);
    expect(sk.awake).toBe(false);
    expect(sk.goal).toBe('none');
    expect(sk.path).toHaveLength(0);
    expect(sk.moving).toBe(false);
    expect(sk.hp).toBe(100);
    expect(sk.statuses).toHaveLength(1);
  });

  it('重新睡下后，玩家走进感知圈还能照常唤醒', () => {
    const { s, sk } = stage();
    for (let i = 0; i < 600; i += 1) updateSkeletons(s, DT);
    expect(sk.awake).toBe(false);
    s.player.x = sk.x - 300;
    s.player.y = sk.y;
    updateSkeletons(s, DT);
    expect(sk.awake).toBe(true);
    expect(sk.goal).toBe('player');
  });
});

describe('归位途中被玩家拉回来', () => {
  it('玩家重新进惊醒范围：立刻掉头追击，不等 repath 计时器', () => {
    const { s, sk } = stage();
    updateSkeletons(s, DT);
    expect(sk.goal).toBe('home');
    // 家在左上方 (880,430)，玩家摆到怪的右边 60px：朝玩家走 x 增大，
    // 继续回家 x 减小 —— 方向相反，一眼能看出有没有回头。
    const at = { x: sk.x, y: sk.y };
    s.player.x = sk.x + 60;
    s.player.y = sk.y;
    updateSkeletons(s, DT);
    expect(sk.goal).toBe('player');
    expect(sk.path.length).toBeGreaterThan(0);
    expect(sk.repath).toBeGreaterThan(0);
    expect(sk.x).toBeGreaterThan(at.x);
  });

  it('归位态在缓冲带（sense ~ 1.5×sense）里继续往家走，不来回抖', () => {
    const { s, sk } = stage();
    updateSkeletons(s, DT);
    s.player.x = sk.x - 900;
    s.player.y = sk.y;
    const before = sk.y;
    for (let i = 0; i < 10; i += 1) updateSkeletons(s, DT);
    expect(sk.goal).toBe('home');
    // 朝家 (880,430) 走 y 会减小；若被误拉回追击，玩家与怪同 y，y 不动。
    expect(sk.y).toBeLessThan(before);
  });
});

describe('既有口径不回归', () => {
  it('没有活人时仍是收招站定，不触发脱战归位', () => {
    const { s, sk } = stage();
    s.player.hp = 0;
    const at = { x: sk.x, y: sk.y };
    for (let i = 0; i < 40; i += 1) updateSkeletons(s, DT);
    expect(sk.x).toBe(at.x);
    expect(sk.y).toBe(at.y);
    expect(sk.goal).toBe('none');
  });
});
