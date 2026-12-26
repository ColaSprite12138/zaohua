/**
 * 掉落 uid 跨局撞号回归（2026-12-26 线上 bug）。
 *
 * 以前 uid = `drop-${dropSeq}`，每局出征 dropSeq 归零，所有局的第 K 件掉落
 * 都叫 `drop-K`。掉落随物品带回大厅留在仓库 / 装备栏后，两局各留一件的
 * 同序号掉落同名，`findItem()` 先扫网格再扫装备栏 → 拖装备栏物品只搬走了
 * 仓库里那件同 uid 的。现在 uid = `drop-${runKey}-${dropSeq}`：runKey 进
 * SHARED_KEYS hash，PVP 由 relay 下发、PVE 由壳层出征时生成。
 */
import { describe, expect, it } from 'vitest';
import { arena } from '../../resource/maps/arena.generated.ts';
import { hashGameState } from '../../net/state-hash.ts';
import { createState, deployRun, setArena, type GameState } from '../simulation.ts';
import { fallbackRunKey, nextDropUid, reset } from '../state.ts';

function fresh(): GameState {
  const s = createState();
  setArena(s, arena);
  return s;
}

describe('掉落 uid 带 runKey', () => {
  it('同一次出征内按 dropSeq 递增，格式 drop-<runKey>-<seq>', () => {
    const s = fresh();
    deployRun(s, { seed: 1, runKey: 'p1-abc' });
    expect(nextDropUid(s)).toBe('drop-p1-abc-1');
    expect(nextDropUid(s)).toBe('drop-p1-abc-2');
  });

  it('两次出征配不同 runKey：各自第一件掉落不再同名', () => {
    const a = fresh();
    deployRun(a, { seed: 7, runKey: 'p1-aaa' });
    const first = nextDropUid(a);
    const b = fresh();
    deployRun(b, { seed: 7, runKey: 'p1-bbb' });
    const second = nextDropUid(b);
    expect(first).toBe('drop-p1-aaa-1');
    expect(second).toBe('drop-p1-bbb-1');
    expect(first).not.toBe(second);
  });

  it('带入局的旧局物品 uid 不会撞上本局新掉落', () => {
    const s = fresh();
    deployRun(s, { seed: 7, runKey: 'p1-old' });
    const carriedUid = nextDropUid(s); // 上一局掉进背包、这局带着出征的那件
    const carried = { uid: carriedUid, defId: '10006', container: 'bag' as const, col: 0, row: 0 };
    deployRun(s, {
      seed: 8,
      runKey: 'p1-new',
      loadout: { bag: [carried], equipped: [null, null, null, null, null, null, null, null, null, null], activeWeaponSlot: 0 },
    });
    expect(nextDropUid(s)).not.toBe(carriedUid);
    expect(s.runInventory.bag[0]?.uid).toBe(carriedUid);
  });

  it('同种子同 runKey 的两端 uid 与全状态 hash 一致（帧同步前提）', () => {
    const a = fresh();
    const b = fresh();
    deployRun(a, { seed: 99, runKey: 'p9-shared' });
    deployRun(b, { seed: 99, runKey: 'p9-shared' });
    expect(nextDropUid(a)).toBe(nextDropUid(b));
    a.drops.push({ uid: nextDropUid(a), x: 0, y: 0, kind: 'longsword', t: 0 } as never);
    b.drops.push({ uid: nextDropUid(b), x: 0, y: 0, kind: 'longsword', t: 0 } as never);
    expect(hashGameState(a, 0)).toBe(hashGameState(b, 0));
  });

  it('runKey 参与 hash：只换 runKey 两端就对不上', () => {
    const a = fresh();
    const b = fresh();
    deployRun(a, { seed: 5, runKey: 'key-a' });
    deployRun(b, { seed: 5, runKey: 'key-b' });
    expect(hashGameState(a, 0)).not.toBe(hashGameState(b, 0));
  });

  it('旧夹具不带 runKey 时按 seed 派生：同种子一致、异种子不撞', () => {
    const a = fresh();
    const b = fresh();
    const c = fresh();
    deployRun(a, { seed: 5 });
    deployRun(b, { seed: 5 });
    deployRun(c, { seed: 6 });
    expect(a.runKey).toBe(fallbackRunKey(5));
    expect(nextDropUid(a)).toBe(nextDropUid(b));
    expect(nextDropUid(a)).not.toBe(nextDropUid(c));
  });

  it('每次出征都重写 runKey，不沿用上一局的值', () => {
    const s = fresh();
    deployRun(s, { seed: 1, runKey: 'p1-first' });
    nextDropUid(s);
    deployRun(s, { seed: 2, runKey: 'p2-second' });
    expect(s.runKey).toBe('p2-second');
    expect(nextDropUid(s)).toBe('drop-p2-second-1');
  });

  it('局内 reset() 保留尸体遗物后，新掉落接着遗物序号继续数', () => {
    const s = fresh();
    deployRun(s, { seed: 1, runKey: 'p1-reset' });
    nextDropUid(s);
    s.drops.push({
      uid: nextDropUid(s), x: 0, y: 0, kind: 'longsword', t: 0, fromDeathDrop: true,
    } as never);
    reset(s);
    expect(s.drops).toHaveLength(1);
    expect(nextDropUid(s)).toBe('drop-p1-reset-3');
  });
});
