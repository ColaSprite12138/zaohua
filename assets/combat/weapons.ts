/** Weapon drops, the two weapon slots and the run-clear condition. */

import { burst, say, stopChase } from './effects.ts';
import { itemDef, itemFields } from '../meta/inventory.ts';
import { collectDrop, ensureItemCatalog } from './run-inventory.ts';
import { sortedPlayers, withPlayer } from './players.ts';
import {
  activeWeapon, dropLabelAnchor, dropLanded, dropQualityRank, syncWeaponSlots,
  DROP_LABEL_ROWS, DROP_LABEL_STEP, DROP_PICKUP_RANGE, DROP_PILE_GAP,
  type Drop, type DropLabel, type GameState,
} from './state.ts';

function weaponName(defId: string): string {
  try {
    return itemDef(defId).name;
  } catch {
    return defId;
  }
}

/** Switching only changes which slot is active; the melee resolver reads it. */
export function switchWeaponSlot(s: GameState, slot: 0 | 1): void {
  if (s.activeWeaponSlot === slot) return;
  ensureItemCatalog();
  s.activeWeaponSlot = slot;
  s.runInventory.activeWeaponSlot = slot;
  const weapon = activeWeapon(s);
  say(s, weapon === null
    ? `切换至武器槽 ${slot + 1}（空手）· 按 ${slot === 0 ? 2 : 1} 换回`
    : `切换至武器槽 ${slot + 1}：${weaponName(weapon)}`);
}

/**
 * Pickups are EXPLICIT: only a click on a drop sets `pickupTarget`, and the
 * item is collected when the player actually reaches it. Walking past a drop
 * never collects it. An empty weapon slot is preferred; once both are full the
 * item needs a free footprint in the RUN bag (owned by this same Worker heap).
 * A full bag leaves the drop on the ground.
 */
export function updateDrops(s: GameState, dt: number): void {
  for (const drop of s.drops) {
    drop.t += dt;
    if (drop.flight === undefined) continue;
    // 飞行只推进表现；落地即清掉状态，之后绘制回到原来的静止浮动。
    drop.flight.t += dt;
    if (drop.flight.t >= drop.flight.delay + drop.flight.duration) drop.flight = undefined;
  }
  // 拾取按玩家 id 排序结算：同一帧两个人点同一件东西，谁先拿到在两端一致。
  // 只处理 `s.pickupTarget`（本机）会让「B 捡走的东西」在 A 的地上永远还在。
  for (const p of sortedPlayers(s)) {
    const uid = p.intent.pickupTarget;
    if (uid === null) continue;
    const index = s.drops.findIndex((d) => d.uid === uid);
    if (index < 0) {
      // 别人先捡走 / 本帧已消失：**连同为它下的走位一起撤掉**，
      // 不许再朝那个已经没有东西的坐标走。
      p.intent.pickupTarget = null;
      withPlayer(s, p, () => stopChase(s, p));
      continue;
    }
    const drop = s.drops[index]!;
    // 还在空中：**等它落地**。点不到（没有名牌）就不会下单，这里是兜底：
    // 手快 / 旧指令 / 传送门回程都可能在人已经站上落点时东西还在飞。
    if (!dropLanded(drop)) continue;
    if (Math.sqrt((drop.x - p.x) * (drop.x - p.x) + (drop.y - p.y) * (drop.y - p.y)) >= DROP_PICKUP_RANGE) continue;

    /**
     * 每台机器都持有**全体玩家**的背包副本（P3 实体化），所以「背包满」必须
     * 对每个玩家判，不能只对 `p.id === s.me` 判。以前远端拾取直接把东西从
     * 共享 `drops` 删掉、不检查背包，A 满包留在地上的东西在 B 端却消失了 ——
     * 这就是「同一个掉落两端在不在地上不一样」的分叉源。
     * `withPlayer()` 让 `syncWeaponSlots()` / `s.carriedItems` 等代理字段
     * 落在当前玩家身上，两端逐位相同。
     */
    withPlayer(s, p, () => {
      const label = drop.name ? `「${drop.name}」` : '长剑';
      const itemId = drop.itemId ?? 'longsword';
      // 遗物 / 爆装把整份实例字段平铺在 Drop 上（`placeLeftover` 写的），
      // 普通掉落没有 `defId` 字段 —— 有就整份搬回实例，没有就走位置参数。
      const fields = drop.defId === undefined ? undefined : itemFields(drop);
      const picked = collectDrop(
        p.runInventory, drop.uid, itemId, drop.durability, drop.affixes, drop.damage, drop.spell, drop.main,
        fields,
      );
      // Clear the order even on failure so the toast is not re-emitted every frame.
      p.intent.pickupTarget = null;
      /**
       * 拾取指令已结算（成功 / 满包）：立刻撤掉为它下的走位。
       * 否则 `classifyPointer` 那一帧 setTarget(drop) 留下的落点与 path
       * 会让玩家在东西已经进包之后继续走到掉落点（用户 2026-12-11 报）。
       * 两端在同一逻辑帧对同一个玩家实体执行，intent 进 hash 仍逐位一致。
       */
      stopChase(s, p);
      if (picked.where === 'full') {
        say(s, `背包已满 · ${label} 留在地上`);
        return;
      }

      s.drops.splice(index, 1);
      p.carriedItems.push(itemId);
      syncWeaponSlots(s);
      if (picked.where === 'weapon') {
        say(s, `已拾取 ${label} · 装备到武器槽 ${(picked.slot ?? 0) + 1} · 按 1 / 2 切换`);
      } else {
        say(s, `已拾取 ${label} · 放入背包（占用 2×3 格）`);
      }
    });
    burst(s, p.x, p.y - 30, '#ffd166', 20, 175);
  }
}

/** A laid-out box, before the bookkeeping fields are attached. */
type PlateBox = { x: number; y: number; w: number; h: number };

/**
 * Do two plates actually cover each other? Only 2px of breathing room: the
 * fan-out step is 24px, so the next row up must NOT count as a collision.
 */
function platesCollide(a: PlateBox, b: PlateBox): boolean {
  const dx = Math.abs((a.x + a.w / 2) - (b.x + b.w / 2));
  const dy = Math.abs((a.y + a.h / 2) - (b.y + b.h / 2));
  return dx <= (a.w + b.w) / 2 + 2 && dy <= (a.h + b.h) / 2 + 2;
}

/**
 * EVERY landed drop keeps a plate of its OWN, anchored just above its own
 * model. Only when a plate would cover an already placed one is it lifted a
 * row; once a column is full the next candidate opens a side column. No piles,
 * no display cap: a name never wanders away from the item it names.
 *
 * Called every frame after `updateDrops()`, so picking one up lets the others
 * fall back toward their anchors. Pure geometry on the stable `s.drops` order:
 * it only writes `drop.label`, and both painter and `dropAtPoint()` read that
 * same result, so what is drawn is what is clickable.
 */
export function layoutDrops(s: GameState): void {
  // 还在飞的物件不参与排版：它们既没有名牌，也不该把地上的杂物挤开。
  const landed: { drop: Drop; order: number; anchor: PlateBox }[] = [];
  for (let i = 0; i < s.drops.length; i += 1) {
    const drop = s.drops[i]!;
    if (!dropLanded(drop)) {
      drop.label = null;
      continue;
    }
    landed.push({ drop, order: i, anchor: dropLabelAnchor(drop) });
  }
  const n = landed.length;
  if (n === 0) return;

  // 品质高的先占自己的锚点；同品质保持掉落顺序（两端同一张表，不进本机状态）。
  landed.sort((a, b) => (
    dropQualityRank(b.drop.quality) - dropQualityRank(a.drop.quality) || a.order - b.order
  ));
  let maxW = 0;
  for (const entry of landed) maxW = Math.max(maxW, entry.anchor.w);
  // 列候选：0（自己上方）、右、左、更右、更左…… 按 n 放宽，保证找得到空位。
  const columns = Math.ceil(n / DROP_LABEL_ROWS) * 2 + 1;
  const placed: PlateBox[] = [];
  for (const entry of landed) {
    const anchor = entry.anchor;
    const cx = anchor.x + anchor.w / 2;
    let chosen: DropLabel | null = null;
    for (let column = 0; column < columns && chosen === null; column += 1) {
      const side = column === 0 ? 0 : (column % 2 === 1 ? 1 : -1);
      const level = Math.ceil(column / 2);
      const columnCx = cx + side * level * (maxW + DROP_PILE_GAP);
      for (let row = 0; row < DROP_LABEL_ROWS; row += 1) {
        const box: PlateBox = {
          x: columnCx - anchor.w / 2,
          y: anchor.y - row * DROP_LABEL_STEP,
          w: anchor.w,
          h: anchor.h,
        };
        if (placed.some((p) => platesCollide(p, box))) continue;
        chosen = { ...box, index: row, column };
        break;
      }
    }
    // 候选表已按 n 放宽，正常走不到这里；兜底也必须有牌，绝不藏牌。
    const label = chosen ?? { ...anchor, index: 0, column: 0 };
    entry.drop.label = label;
    placed.push(label);
  }
}

/**
 * 主线（`story`）才「清怪即完成」。副本与搜打撤必须从传送门撤离 —— 否则杀掉
 * 最后一只怪就自动结算，玩家没有「撤不撤」这个决定，风险规则整个不成立。
 */
export function checkCleared(s: GameState): void {
  if (s.runKind !== 'story') return;
  const hasWeapon = s.weaponSlots.some((w) => w !== null);
  if (!s.cleared && hasWeapon && s.skeletons.every((sk) => !sk.alive)) {
    s.cleared = true;
    say(s, '目标达成 · 走向传送门撤离（R 重开）');
  }
}
