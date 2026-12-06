/**
 * META — 仓库解锁（第 2 / 3 个仓库的金币出口）。
 *
 * PURE LOGIC, zero imports（与 `inventory.ts` / `shop.ts` 同一条规则）：
 * 档位与价格由 `tables/stash.xlsx` 的生成物注入，这里**一个数字都不写**。
 * 三个仓库的容器结构与切页在 `inventory.ts`，本文件只管「花钱开下一页」。
 *
 * 顺序与 `shop.ts::buySafe()` 一致：**先看表价，再看钱，最后才改状态并扣钱**。
 * `unlock` 回调由调用方注入（必须是「只开下一页」那个函数），它拒绝时一分钱不扣。
 */

/** `stash.xlsx` 一行。`slot` 是第几个仓库（1-based）；1 号默认解锁，不进表。 */
export interface StashRow {
  readonly id: string;
  readonly name: string;
  readonly slot: number;
  readonly price: number;
}

export type StashUnlockOutcome = 'bought' | 'poor' | 'maxed' | 'noPrice';

interface Wallet {
  gold: number;
}

/** 表里这一档的价格；缺行 / 没填价 / 负数一律 0（= 买不到，不许白送）。 */
export function unlockPrice(rows: readonly StashRow[], slot: number): number {
  const row = unlockRow(rows, slot);
  if (row === null) return 0;
  const n = row.price;
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/** 按 `slot` 找行（表里顺序写乱也不影响）。 */
export function unlockRow(rows: readonly StashRow[], slot: number): StashRow | null {
  for (const row of rows) {
    if (Number.isFinite(row.slot) && Math.round(row.slot) === Math.round(slot)) return row;
  }
  return null;
}

/** 金币够不够；0 价 = 表里没这一档，按"买不起"处理。 */
export function canAffordUnlock(rows: readonly StashRow[], slot: number, gold: number): boolean {
  const price = unlockPrice(rows, slot);
  return price > 0 && gold >= price;
}

/**
 * 花钱解锁下一页。`slot` 是 1-based 的仓库编号（2 或 3）。
 * `unlock` 返回 false = 跳级 / 重复付款 / 到顶，一律按 `'maxed'` 处理且不扣钱。
 */
export function buyStashUnlock(
  rows: readonly StashRow[],
  wallet: Wallet,
  slot: number,
  unlock: (slot: number) => boolean,
): StashUnlockOutcome {
  const price = unlockPrice(rows, slot);
  if (price <= 0) return 'noPrice';
  if (wallet.gold < price) return 'poor';
  if (!unlock(slot)) return 'maxed';
  wallet.gold = Math.max(0, Math.round(wallet.gold - price));
  return 'bought';
}

/** 弹框 / 图标 tooltip 的一行文案，避免页面各写一份格式。 */
export function unlockLabel(row: StashRow): string {
  return `${row.name} · ${unlockPrice([row], row.slot)} 金`;
}
