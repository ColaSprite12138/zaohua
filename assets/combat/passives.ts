/**
 * 星图铭刻（设计稿 `docs/design/starmap-skills.md` §5 v4）。
 *
 * 一张 `passive.xlsx` 参数表 + 一份注册表 + 一个统一派生/结算模块，不是 12 段逻辑。
 * 数值唯一来源是 `resource/generated/passive.ts`；`starmap.xlsx::passive_id` 只负责指路。
 *
 * 帧同步口径：
 *  - `passiveIdsOf()` 只读 `p.starNodes`（按玩家实体、已在 PLAYER_KEYS/hash），
 *    与 `createModifiers(p.starNodes)` 同源，不产生新的输入分流；
 *  - `updatePassives()` 在共享系统区全局跑一次，内部按 `sortedPlayers()` 逐人推进；
 *  - 所有计时按 tick 的 `dt` 累加，禁 `Date.now` / `Math.random`；
 *  - 挂起行（`blocked_by !== ''`）只留在注册表里，不参与任何结算。
 */
import { passive, type PassiveRow } from '../resource/generated/passive.ts';
import { starmap } from '../resource/generated/starmap.ts';
import { sortedPlayers } from './players.ts';
import { clampVision } from './sight.ts';
import { emptyPassiveState, type GameState, type Player } from './state.ts';

export type PassiveId = typeof passive[number]['id'];
export const PASSIVES: readonly PassiveRow[] = passive;

const BY_ID = new Map<string, PassiveRow>(passive.map((r) => [r.id as string, r]));
const STAR_BY_ID = new Map<string, (typeof starmap)[number]>(
  starmap.map((r) => [r.id as string, r]),
);

/** 局面里真正在生效的铭刻（挂起行不算）。按 `passive.xlsx` 行序，两端一致。 */
export function passiveIdsOf(p: { starNodes: readonly string[] }): string[] {
  const out: string[] = [];
  for (const row of passive) {
    if (row.blocked_by !== '') continue;
    for (const nodeId of p.starNodes ?? []) {
      const node = STAR_BY_ID.get(nodeId);
      if (node !== undefined && node.passive_id === row.id) {
        if (!out.includes(row.id as string)) out.push(row.id as string);
        break;
      }
    }
  }
  return out;
}

export function hasPassive(p: { starNodes: readonly string[] }, id: string): boolean {
  return passiveIdsOf(p).includes(id);
}

/**
 * 取某个参数键的值。同轴取最强（负值取更负、正值取更大），**不相乘、不累加**。
 * 没有这条铭刻返回 0。
 */
export function statOf(p: { starNodes: readonly string[] }, stat: string): number {
  let best = 0;
  for (const id of passiveIdsOf(p)) {
    const row = BY_ID.get(id);
    if (row === undefined || row.stat !== stat) continue;
    const v = row.value as number;
    if (v < 0 ? v < best : v > best) best = v;
  }
  return best;
}

/** 该 stat 对应行的上限（没有配 cap 时返回 0）。 */
export function capOf(stat: string): number {
  for (const row of passive) {
    if (row.stat === stat) return row.cap as number;
  }
  return 0;
}

export function passiveById(id: string): PassiveRow | null {
  return BY_ID.get(id) ?? null;
}

/* ------------------------------ 派生只读查询 ------------------------------ */

export const statusDurationMul = (p: Player): number => 1 + statOf(p, 'status_duration_self');
export const skillCdMul = (p: Player): number => 1 + statOf(p, 'skill_cd_pct');
export const attackIntervalMul = (p: Player): number => 1 + statOf(p, 'attack_interval_pct');
export const rangeBonus = (p: Player): number => statOf(p, 'range_px');
export const dodgeCdMul = (p: Player): number => 1 + statOf(p, 'dodge_cd_pct');
export const moveSpeedMul = (p: Player): number => 1 + statOf(p, 'move_speed_pct');
export const visionBonusPx = (p: Player): number => statOf(p, 'vision_cells') * 32;
/**
 * 某个玩家的**实际视野半径**：全局基础半径（S 层，可被 buff/debuff 改、进 hash）
 * + 他自己铭刻的加成（从 starNodes 纯派生，不写 GameState、不进 hash）。
 * 判定层按玩家各算一份，V 层只画本机那份；两端同一份 S 必然得出同一份结论。
 */
export function playerVisionRadius(
  p: { starNodes: readonly string[] }, base: number,
): number {
  return clampVision(base + statOf(p, 'vision_cells') * 32);
}
export const repairTimeMul = (p: Player): number => statOf(p, 'repair_time_mul') || 1;
/**
 * 匠手（2026-12-12 接上）：把开箱声响 / 暴露半径压到 `open_exposure_radius` 表值 0。
 * 判定层（惊醒怪）与 V 层（砸箱一次性音）共用这一份判据，从 `starNodes` 纯派生，
 * 不写 S、不新增状态；两端同一份 S 必然得出同一个「谁静音」。
 */
export const isSilentSmash = (p: Player): boolean =>
  hasPassive(p, 'hephaestus_oath') && statOf(p, 'open_exposure_radius') <= 0;

/** 叠潮层数上限、每层给两条派生值各多少。 */
export const stackCap = (): number => capOf('stack_power_per_layer');
export const stackPower = (p: Player, stacks: number): number =>
  statOf(p, 'stack_power_per_layer') * stacks;
/** 润泽窗口倍率。 */
export const windowMoveMul = (p: Player): number => 1 + statOf(p, 'exfil_move_window');
/** 醉眼百分比与单次上限。 */
export const firstStrikePct = (p: Player): number => statOf(p, 'first_strike_pct');
export const firstStrikeCap = (): number => capOf('first_strike_pct');

/* ------------------------------ S 层状态 --------------------------------- */

export { emptyPassiveState };

/** -1 = 尚未进入战斗（脱战窗口只对参战过的玩家开放）。 */
export const OUT_OF_COMBAT_IDLE = -1;
/** 脱战门槛（秒）与窗口时长（秒）。 */
export const EXFIL_THRESHOLD = 5;
export const EXFIL_WINDOW = 3;

/** 一次战斗事件（出手 / 挨打 / 被施加负面状态 / 闪避）：开始或重置脱战计时。 */
export function noteCombat(p: Player): void {
  p.passiveState.outOfCombat = 0;
}

/**
 * 共享系统：每帧全局跑一次，内部按 sortedPlayers 逐人推进。
 * 所有衰减按 dt 累加，不读墙钟、不抽随机。
 */
export function updatePassives(s: GameState, dt: number): void {
  const cap = stackCap();
  const players = sortedPlayers(s);
  for (const p of players) {
    const st = p.passiveState;
    // 叠潮：3s 未命中后每 0.5s 掉一层。
    if (st.stacks > 0) {
      st.stackIdle += dt;
      if (st.stackIdle > 3) {
        // 只把「超出 3s 的那一段」计入掉层计时，大 dt 一次补帧也不能多扣层。
        st.stackDecay += Math.min(dt, st.stackIdle - 3);
        while (st.stackDecay >= 0.5 && st.stacks > 0) {
          st.stacks -= 1;
          st.stackDecay -= 0.5;
        }
      } else {
        st.stackDecay = 0;
      }
      st.stacks = Math.min(cap, st.stacks);
    }
    // 润泽：必须先参战，脱战 5s 才给一次 3s 窗口；窗口结束回到未参战，
    // 所以不打仗时不会循环触发，一次战斗事件最多兑现一次。
    if (st.outOfCombat !== OUT_OF_COMBAT_IDLE) st.outOfCombat += dt;
    if (st.window > 0) {
      st.window = Math.max(0, st.window - dt);
      if (st.window === 0) st.outOfCombat = OUT_OF_COMBAT_IDLE;
    } else if (st.outOfCombat >= EXFIL_THRESHOLD && hasPassive(p, 'aphrodite_oath')) {
      st.window = EXFIL_WINDOW;
      st.outOfCombat = OUT_OF_COMBAT_IDLE;
    }
    // 醉眼：按目标冷却逐帧递减，空项剔除，键序稳定。
    if (st.firstStrikeCd.length > 0) {
      for (const e of st.firstStrikeCd) e.left = Math.max(0, e.left - dt);
      st.firstStrikeCd = st.firstStrikeCd
        .filter((e) => e.left > 0)
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    }
  }
}

/* ------------------------------ 命中注入 ---------------------------------- */

/** `targetCode` 解析成最大生命；找不到目标返回 0（不结算）。 */
export function maxHpOf(s: GameState, key: string): number {
  if (key.startsWith('p:')) {
    const p = s.players.find((q) => q.id === key.slice(2));
    return p === undefined ? 0 : p.maxHp;
  }
  if (key.startsWith('sk:')) {
    const sk = s.skeletons[Number(key.slice(3))];
    return sk === undefined ? 0 : sk.maxHp;
  }
  return 0;
}

/**
 * 一次**主动起手的直接命中**入口。DOT / 区域 tick / 反应引爆不许调。
 * 返回醉眼该追加的伤害（0 = 不追加）；调用方必须用 damageSkeleton()/damagePlayer() 兑现。
 */
export function onDirectHit(
  s: GameState, attacker: Player, targetKey: string, isBasicAttack: boolean,
): number {
  const st = attacker.passiveState;
  noteCombat(attacker);
  // 叠潮：命中叠层，重置掉层计时。
  if (hasPassive(attacker, 'poseidon_oath')) {
    st.stacks = Math.min(stackCap(), st.stacks + 1);
    st.stackIdle = 0;
    st.stackDecay = 0;
  }
  if (!isBasicAttack || !hasPassive(attacker, 'dionysus_oath')) return 0;
  const entry = st.firstStrikeCd.find((e) => e.key === targetKey);
  if (entry !== undefined && entry.left > 0) return 0;
  const pct = firstStrikePct(attacker);
  const cap = firstStrikeCap();
  const maxHp = maxHpOf(s, targetKey);
  if (pct <= 0 || maxHp <= 0) return 0;
  if (entry !== undefined) entry.left = 10;
  else st.firstStrikeCd.push({ key: targetKey, left: 10 });
  st.firstStrikeCd.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return Math.trunc(Math.min(maxHp * pct, cap));
}
