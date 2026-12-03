/**
 * 开局生命 / 法力上限：**只依赖「带了什么」与「点了什么星图」，不依赖地图**。
 *
 * 联机局里某个人的属性可能不是他自己的客户端算的（入座后关页面，只剩服务端
 * 那份 loadout + 星图快照），所以每个客户端必须用同一份公式现算，
 * 否则他眼里的自己和你眼里的他会差几十点血 ⇒ 进 hash ⇒ 分叉。
 *
 * 2026-12-04 口径 B：**不再乘任何百分比乘区**，改成
 * `基础值 + 耐力/智慧派生值`。属性点数由 `combat/attributes.ts` 从
 * 穿戴装备与已点亮节点汇总，两端同源。
 */

import { deriveAttributes, type AttributePoints } from './attributes.ts';

export type VitalsBase = {
  readonly hp: number;
  readonly mana: number;
};

export type Vitals = { readonly hpMax: number; readonly manaMax: number };

/** 基础值 + 属性派生值，取整到整数点（和 `applyStarMods` 逐位一致）。 */
export function vitalsFrom(points: AttributePoints, base: VitalsBase): Vitals {
  const d = deriveAttributes(points);
  return {
    hpMax: Math.round(base.hp + d.hpBonus),
    manaMax: Math.round(base.mana + d.manaBonus),
  };
}
