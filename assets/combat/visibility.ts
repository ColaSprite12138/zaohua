/**
 * 每逻辑帧的「队伍视野」确定性派生视图（2026-12-02 用户方案）。
 *
 * ## 场景
 * C 向 D 下达指向性技能，广播给 A / B / C / D；C 因为没进射程在追 D。
 * D 躲进遮挡物导致「C 看不到 D」这一事件发生 ⇒ C 必须停下来并取消技能，
 * 同时 A / B 也必须在同一 tick 得出「C 看不到 D」，否则 A 会以为 C 还在追，
 * 两端 `castTarget` 一个清了一个没清，世界当场分叉。
 *
 * 因此**每个逻辑帧都要按 S 里每个玩家实体各算一份视野**，让它参与逻辑判定；
 * 但**显示层仍只画本机那一份**（迷雾 / 相机是 V 层），其它队伍的视野只进运算。
 *
 * ## 确定性（关键）
 * 只读当前帧的 S：玩家坐标、全局基础 `state.visionRadius`（在 `SHARED_KEYS` 进 hash）、
 * 每个玩家自己的 `starNodes`（进 PLAYER_KEYS）、`s.world` 的视线遮挡。**不读**本机相机 /
 * 探索记忆 / 迷雾渐显 / `s.me` / `isMe`。每个玩家的实际半径 = 基础 + 他自己的铭刻加成，
 * 是从 S 纯函数派生出来的量，**不写 GameState、不进 hash**；真正进 hash 的是由它触发的
 * S 层变化（例如 `castTarget` 被清）。
 * 两端跑同一份 `F` 必然得到同一份可见性结论。
 *
 * ## 接口预留
 * `VisibilityViewer` 目前等于一个玩家实体；将来若有组队，一个队伍可含多个
 * viewer（可见性取并集）。更多场景（队友共享信息标记、怪的索敌视野、
 * 小地图暴露等）在这个模块里加函数即可，不用改 `stepAll` / `F` 的其它部分。
 * 当前处理两种场景：施法者是否看得见它的指向性技能目标、玩家是否看得见
 * 自己点击 / 悬停的那个世界点（视野外只许下移动命令）。
 */
import { inSight } from './sight.ts';
import { playerVisionRadius } from './passives.ts';
import type { GameState } from './state.ts';

/** 一支「队伍」在本帧的视野主体；按 id 排序，两端逐位一致。 */
export interface VisibilityViewer {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly radius: number;
}

/**
 * 生成当前逻辑帧全体视野主体（每个玩家一份）。
 * 用**当前帧的位置**调用，不要在移动之前缓存。
 */
export function visibilityViewers(s: GameState): VisibilityViewer[] {
  // 已撤离的人连视野主体都不算：人已经从世界里消失，不能再给队友「开图」。
  return [...s.players]
    .filter((p) => !p.extracted)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((p) => ({
      id: p.id, x: p.x, y: p.y,
      // 每个玩家自己的半径：全局基础 + 他自己的铭刻加成（星图节点已在 hash）。
      radius: playerVisionRadius(p, s.visionRadius),
    }));
}

/** 单个视野主体的瞬时几何可见性：视野半径 + 墙体视线遮挡，判目标中心点。 */
export function canSee(s: GameState, viewer: VisibilityViewer, x: number, y: number): boolean {
  return inSight(s.world, viewer.x, viewer.y, x, y, viewer.radius);
}

/**
 * 某个玩家此刻是否看得见世界点 (x, y)：半径 + 墙体遮挡，用 S 里那份视野。
 *
 * `playerId` 在全体视野主体里取对应那一份，保证 A / B / C / D 四端算的是同一份
 * 视野，而不是各自的本机相机视野。点击 / 悬停的指令门禁与施法共用这一份结论。
 */
export function canPlayerSee(
  s: GameState, playerId: string, x: number, y: number,
): boolean {
  const viewer = visibilityViewers(s).find((v) => v.id === playerId);
  return viewer === undefined ? false : canSee(s, viewer, x, y);
}

/** 施法者是否看得见它的指向性技能目标（`updateTargetedSkills` 的取消条件）。 */
export function canCasterSeeTarget(
  s: GameState, casterId: string, x: number, y: number,
): boolean {
  return canPlayerSee(s, casterId, x, y);
}
