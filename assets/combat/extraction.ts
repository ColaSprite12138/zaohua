/**
 * 单局骨架（搜打撤）：15 分钟倒计时、三段式阶段、传送门引导与撤离。
 *
 * 设计文档 `docs/design/game-design.md` 第 10 章。三条规则写死在这里：
 *
 * 1. **一局 900 秒**。时间归零 = `timedOut`，本局全部丢失（撤离是强制的，不是可选的）。
 * 2. **阶段只是节奏提示**：0–4 探索 / 4–11 交战 / 11–15 撤离。
 * 3. **门分档开放**（正式图玩家局）：开局一门都没有；剩余 10 / 5 / 3 分钟各
 *    新增 1 / 2 / 3 扇（累计 1 → 3 → 6），按 `runSeed` 从地图点位里确定性选。
 *    夹具 / 单测 / 验收固定 seed 沿用「开局全门可用」。开门是共享系统，`stepAll()`
 *    全局只跑一次，新门进 `s.portals`（SHARED_KEYS / hash）。
 * 4. **引导是主动行为**：站在门圈内按 E，8 秒分 3 段。受击 / 离开 / 闪避只清零
 *    进度，不给硬直（v4 决策）。每扇门只送 1 人，送走即变灰门。
 *
 * 这个模块不碰战斗、不碰背包：它只读玩家位置 / `hurt` / `dodge`，只写本局的
 * 计时、阶段与门状态。
 */

import { burst, pinPlayer, say } from './effects.ts';
import {
  PHASE_EXTRACT_AT, PHASE_FIGHT_AT, PORTAL_GUIDE_SECONDS, PORTAL_RADIUS,
  PORTAL_STAGE_COUNT, RUN_SECONDS, createPortals, portalScheduleOn,
  type GameState, type Portal, type RunPhase,
} from './state.ts';

/**
 * 开门档位：`leftSeconds` 是**剩余**秒数，`count` 是这一档**新增**几扇。
 * 剩余 10 / 5 / 3 分钟 = 600 / 300 / 180 秒（已过 5 / 10 / 12 分钟）。
 */
const PORTAL_OPENINGS = [
  { leftSeconds: 600, count: 1 },
  { leftSeconds: 300, count: 2 },
  { leftSeconds: 180, count: 3 },
] as const;

/** 剩余秒数 → 累计应开的门数（1 → 3 → 6）。 */
export function portalTargetCount(runSeconds: number): number {
  let total = 0;
  for (const wave of PORTAL_OPENINGS) {
    if (runSeconds <= wave.leftSeconds) total += wave.count;
  }
  return total;
}

/**
 * 按本局 seed 洗牌后的**全部门点位**。纯函数：只读 `world` 与 `runSeed`，
 * 不写 S、不用 `Math.random` —— 两端同一份地图 + 同一个 seed 必然同序同 id。
 * 只在开门那一帧调一次（一局最多三次），不进状态、不进 hash。
 */
function portalCandidates(s: GameState): Portal[] {
  const pool = createPortals(s.world);
  let h = (s.runSeed >>> 0) ^ 0x9e3779b9;
  for (let i = pool.length - 1; i > 0; i -= 1) {
    h = Math.imul(h ^ (h >>> 15), 0x85ebca6b) >>> 0;
    h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
    const j = ((h ^ (h >>> 16)) >>> 0) % (i + 1);
    const tmp = pool[i]!;
    pool[i] = pool[j]!;
    pool[j] = tmp;
  }
  return pool;
}

/**
 * 每帧推进开门节奏（共享系统：`stepAll()` 里全局只跑一次，放在时钟之后）。
 * `s.portals.length` 就是已开档位（`spent` 的门不删），所以两端不需要额外
 * 的「开到第几档」状态；新门直接进 SHARED_KEYS 的 `portals` 参与对账。
 */
export function updatePortalSchedule(s: GameState): void {
  if (!portalScheduleOn(s.map, s.runSeed) || runFinished(s)) return;
  const target = portalTargetCount(s.runSeconds);
  if (s.portals.length >= target) return;
  const pool = portalCandidates(s);
  const opened: Portal[] = [];
  while (s.portals.length < Math.min(target, pool.length)) {
    const next = pool[s.portals.length]!;
    s.portals.push(next);
    opened.push(next);
  }
  if (opened.length === 0) return;
  for (const portal of opened) burst(s, portal.x, portal.y - 40, '#67e8f9', 34, 220);
  say(s, `传送门开启 · 新增 ${opened.length} 处（剩余 ${Math.ceil(s.runSeconds / 60)} 分钟）`);
}

/** 剩余秒数 → 阶段。分段点是「已过去的秒数」。 */
export function phaseAt(runSeconds: number): RunPhase {
  const elapsed = RUN_SECONDS - runSeconds;
  if (elapsed >= PHASE_EXTRACT_AT) return 'extract';
  if (elapsed >= PHASE_FIGHT_AT) return 'fight';
  return 'explore';
}

/** 本局是否已经结束（撤离 / 超时 / 阵亡 / 主线完成）。 */
export function runFinished(s: GameState): boolean {
  return s.extracted || s.timedOut || s.gameOver || s.cleared;
}

/**
 * 倒计时与阶段推进。结束时停表：已结算的一局不再继续烧时间。
 * 只在这里改 `runSeconds` / `phase` / `timedOut`，别处一律只读。
 */
export function updateRunClock(s: GameState, dt: number): void {
  if (runFinished(s)) return;
  s.runSeconds = Math.max(0, s.runSeconds - dt);
  if (s.runSeconds <= 0) {
    s.phase = 'ended';
    s.timedOut = true;
    s.channel = null;
    say(s, '时间耗尽 · 未撤离，本局全部丢失');
    return;
  }
  const next = phaseAt(s.runSeconds);
  if (next === s.phase) return;
  s.phase = next;
  // 阶段只是节奏事实，不带任务指引 —— 副本 / 搜打撤不弹「该去干什么」。
  if (next === 'fight') say(s, '进入交战阶段');
  else if (next === 'extract') say(s, '进入撤离阶段 · 剩余 4 分钟');
}

/** 最近的一扇可用传送门，且玩家站在它的引导圈内。 */
export function portalInReach(s: GameState): Portal | null {
  let best: Portal | null = null;
  let bestD = Infinity;
  for (const portal of s.portals) {
    if (portal.state !== 'armed') continue;
    const d = Math.sqrt((portal.x - s.player.x) * (portal.x - s.player.x) + (portal.y - s.player.y) * (portal.y - s.player.y));
    if (d > PORTAL_RADIUS || d >= bestD) continue;
    best = portal;
    bestD = d;
  }
  return best;
}

/** 引导中禁止移动 / 攻击：把玩家钉在门口，让「站桩」真的成立。 */
function startChannel(s: GameState, portal: Portal): void {
  s.channel = portal.id;
  portal.progress = 0;
  pinPlayer(s);
  // 主线给完整说明（第一次玩需要知道规则）；副本 / 搜打撤只确认「开始引导」，
  // 不重复教学，也不弹「去撤离」这种任务指引。
  say(s, s.runKind === 'story'
    ? `引导传送门 · ${PORTAL_GUIDE_SECONDS} 秒 · 受击 / 离开 / 闪避会清空进度`
    : `引导传送门 · ${PORTAL_GUIDE_SECONDS} 秒`);
}

function breakChannel(s: GameState, portal: Portal, reason: string): void {
  // 只清进度，不给硬直 —— v4 明确去掉了原来的 3 秒惩罚。
  portal.progress = 0;
  s.channel = null;
  say(s, reason);
}

/** 开启并送走玩家。单人：本局立刻结束，整份战利品带回。 */
function extractThrough(s: GameState, portal: Portal): void {
  portal.progress = 1;
  portal.uses = Math.max(0, portal.uses - 1);
  portal.opened += 1;
  if (portal.uses === 0) portal.state = 'spent';
  s.channel = null;
  s.extracted = true;
  s.phase = 'ended';
  pinPlayer(s);
  burst(s, portal.x, portal.y - 40, '#67e8f9', 34, 220);
  say(s, '撤离成功 · 本局战利品全部带回');
}

/**
 * 每帧推进撤离：门圈的 inRange、按 E 起手、引导进度、打断、撤离结算。
 * `channelPressed` = 本帧刚按下 E（justPressed），不是按住。
 */
export function updateExtraction(s: GameState, dt: number, channelPressed: boolean): void {
  const reach = portalInReach(s);
  // 主线清场（`cleared`）只是「目标达成」，**不算这一局的出口**：清完场走传送门
  // 回城同样合法，所以这里只被撤离 / 超时 / 阵亡挡住。副本与搜打撤根本没有
  // `cleared`（`checkCleared` 只在 story 生效），路径一致。
  const finished = s.extracted || s.timedOut || s.gameOver;
  for (const portal of s.portals) {
    portal.inRange = !finished && reach !== null && portal.id === reach.id;
  }
  if (finished) {
    s.channel = null;
    return;
  }

  if (s.channel === null) {
    if (channelPressed && reach !== null) startChannel(s, reach);
    return;
  }

  const portal = s.portals.find((p) => p.id === s.channel) ?? null;
  if (portal === null || portal.state !== 'armed') {
    s.channel = null;
    return;
  }
  // 再按一次 E = 主动取消，否则玩家会被「引导中禁止移动」困在门口。
  if (channelPressed) {
    breakChannel(s, portal, '已取消引导');
    return;
  }
  if (s.player.hurt > 0) {
    breakChannel(s, portal, '受击打断了引导 · 进度清空');
    return;
  }
  if (s.player.dodge > 0) {
    breakChannel(s, portal, '闪避打断了引导 · 进度清空');
    return;
  }
  if (Math.sqrt((portal.x - s.player.x) * (portal.x - s.player.x) + (portal.y - s.player.y) * (portal.y - s.player.y)) > PORTAL_RADIUS) {
    breakChannel(s, portal, '离开传送门 · 进度清空');
    return;
  }

  const before = portal.progress;
  portal.progress = Math.min(1, before + dt / PORTAL_GUIDE_SECONDS);
  const stageBefore = Math.floor(before * PORTAL_STAGE_COUNT);
  const stageNow = Math.floor(portal.progress * PORTAL_STAGE_COUNT);
  if (stageNow > stageBefore) {
    burst(s, portal.x, portal.y - 44, '#8be9fd', 12, 140);
    if (stageNow < PORTAL_STAGE_COUNT) {
      say(s, `传送门引导 ${stageNow} / ${PORTAL_STAGE_COUNT}`);
    }
  }
  if (portal.progress >= 1) extractThrough(s, portal);
  else pinPlayer(s);
}
