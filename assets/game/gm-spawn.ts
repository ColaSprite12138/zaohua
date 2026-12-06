/**
 * 局内 GM 召唤（**仅单机副本**）。
 *
 * 这是局外管理动作，不是帧同步输入帧：壳层通过 BroadcastChannel 发一条
 * `gmSpawn`，Worker 在两次逻辑帧之间把一只表驱动的怪塞进 `S.skeletons`。
 * 联机下必须拒绝 —— `skeletons` 进 hash，两端各自召唤会立刻分叉。
 *
 * 落点口径：本机角色当前 `face` 方向前方约 2 格，吸附到最近可站立格；
 * 遇到墙就沿朝向回退重试，绝不穿墙 / 落到身后 / 卡进地形。
 */
import { monsterRow } from '../combat/loot.ts';
import { canStand } from '../combat/movement.ts';
import { makeSkeleton, type GameState } from '../combat/state.ts';
import { BODY_RADIUS, clearWalk, nearestWalkable, type Vec } from '../combat/world.ts';
import { cos, sin } from '../net/trig.ts';

/** 沿朝向找第一个「能站、不穿墙、仍在身前」的落点。 */
export function gmSpawnPoint(game: GameState): Vec {
  const p = game.player;
  const grid = game.world.grid;
  const fx = cos(p.face);
  const fy = sin(p.face);
  const from = { x: p.x, y: p.y };
  // 2 格起步，每次回退 1/4 格；最坏退到半格附近。
  for (let i = 0; i <= 6; i += 1) {
    const reach = grid * (2 - i * 0.25);
    const want = { x: p.x + fx * reach, y: p.y + fy * reach };
    const at = nearestWalkable(game.world, want.x, want.y);
    const dx = at.x - p.x;
    const dy = at.y - p.y;
    if (dx * fx + dy * fy < grid * 0.5) continue;       // 吸附不能跑到身后
    if (!canStand(game.world, at.x, at.y)) continue;         // 身体四极也不能插墙
    if (!clearWalk(game.world, from, at, BODY_RADIUS)) continue; // 中间不能隔一堵墙
    return at;
  }
  // 极端地形（被围死）时退到脚下：重叠由下一帧 resolveBodyOverlap() 推开。
  return from;
}

/** 返回是否真的召唤成功（怪物 id 不在表里 = 失败，不脏世界）。 */
export function gmSpawnMonster(game: GameState, monsterId: string): boolean {
  if (monsterRow(monsterId) === undefined) return false;
  const at = gmSpawnPoint(game);
  game.skeletons.push(makeSkeleton(monsterId, at.x, at.y, game.skeletons.length));
  return true;
}
