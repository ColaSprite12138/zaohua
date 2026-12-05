/**
 * 星图节点 → 战斗数据的唯一注入点（2026-12-04 口径 B）。
 *
 * `talent/` 只决定玩家点了哪些节点、输出节点 id；本模块按同一张
 * `resource/generated/starmap.ts` 解释。口径 B 之后**没有乘法乘区**：
 * 星图节点给的是基础属性点数（`attr_*`），由 `combat/attributes.ts` 汇总成
 * 派生值；技能伤害按每个技能自己的系数加算，见 `skills.ts::resolveSkill`。
 *
 * 这里只剩两件事：把点亮节点列表带进运行时（`starNodes`，远端影子同源），
 * 以及保留本来就是绝对值像素的 `range_px`。
 */

import { starmap } from '../resource/generated/starmap.ts';
import { passive } from '../resource/generated/passive.ts';

export interface CombatModifiers {
  /** Star nodes picked outside the run (`talent/index.ts::effectsOf`). */
  readonly starNodes: readonly string[];
  /** 攻击距离的绝对值加成（像素）。0 = 无加成。 */
  meleeRangeBonus(): number;
}

export const NO_MODIFIERS: CombatModifiers = {
  starNodes: [],
  meleeRangeBonus: () => 0,
};

const BY_ID = new Map(starmap.map((row) => [row.id as string, row]));
/** 猎径：铭刻表里的 `range_px` 与词条共用同一条绝对像素出口。挂起行不参与。 */
function passiveRange(nodes: readonly string[]): number {
  let total = 0;
  for (const row of passive) {
    if (row.stat !== 'range_px' || row.blocked_by !== '') continue;
    if (nodes.some((id) => BY_ID.get(id)?.passive_id === row.id)) total += row.value as number;
  }
  return total;
}

/** Sum one effect column over the picked nodes. Unknown ids are ignored. */
function sum(nodes: readonly string[], effect: string): number {
  let total = 0;
  for (const id of nodes) {
    const row = BY_ID.get(id);
    if (row === undefined || row.effect !== effect) continue;
    total += row.magnitude;
  }
  return total;
}

export function createModifiers(nodes: readonly string[]): CombatModifiers {
  if (nodes.length === 0) return NO_MODIFIERS;
  return {
    starNodes: [...nodes],
    meleeRangeBonus: () => sum(nodes, 'range_px') + passiveRange(nodes),
  };
}
