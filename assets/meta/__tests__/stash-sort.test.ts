import { describe, expect, it } from 'vitest';
import { item } from '../../resource/generated/item.ts';
import { compactStash, type CompactDef, type CompactItem, type CompactSpec } from '../stash-sort.ts';

/** 与 meta-ui/trade.js 的 QUALITY_ORDER 同源（页面传进来，模块内没有第二份）。 */
const QUALITY_ORDER = ['白', '绿', '蓝', '紫', '橙', '暗金'];
const STASH: CompactSpec = { cols: 16, rows: 30 };

type Row = (typeof item)[number];
const ROWS = item as readonly Row[];
const defById = new Map<string, CompactDef>(ROWS.map((r) => [String(r.id), {
  cols: r.cols, rows: r.rows, quality: r.quality,
}]));
const defOf = (defId: string): CompactDef =>
  defById.get(String(defId)) ?? { cols: 1, rows: 1, quality: '白' };

/** 把真实表的一批行做成仓库里的物品实例。 */
function instances(rows: readonly Row[], tag = 'u'): CompactItem[] {
  return rows.map((r) => ({ uid: tag + r.id, defId: String(r.id) }));
}

function coverOf(
  result: ReturnType<typeof compactStash>, spec: CompactSpec,
  lookup: (id: string) => CompactDef = defOf,
) {
  const cover = new Uint8Array(spec.cols * spec.rows);
  let overlap = false, outOfBounds = false;
  for (const p of result.placements) {
    const d = lookup(p.item.defId);
    const c = p.rotated ? d.rows : d.cols, r = p.rotated ? d.cols : d.rows;
    if (!Number.isInteger(p.col) || !Number.isInteger(p.row)
      || p.col < 0 || p.row < 0 || p.col + c > spec.cols || p.row + r > spec.rows) {
      outOfBounds = true;
      continue;
    }
    for (let y = p.row; y < p.row + r; y += 1) {
      for (let x = p.col; x < p.col + c; x += 1) {
        const k = y * spec.cols + x;
        if (cover[k]) overlap = true;
        cover[k] = 1;
      }
    }
  }
  let last = -1;
  for (let i = 0; i < cover.length; i += 1) if (cover[i]) last = i;
  let holes = 0;
  for (let i = 0; i <= last; i += 1) if (!cover[i]) holes += 1;
  return { overlap, outOfBounds, holes, cells: cover.reduce((s, v) => s + v, 0) };
}

function assertLegal(
  result: ReturnType<typeof compactStash>, spec: CompactSpec,
  lookup: (id: string) => CompactDef = defOf,
) {
  const c = coverOf(result, spec, lookup);
  expect(c.overlap).toBe(false);
  expect(c.outOfBounds).toBe(false);
  expect(c.holes).toBe(result.holes);
  return c;
}

describe('整理仓库：前缀连续填满优先，品质次之', () => {
  it('77 件收藏品（443 格）：前缀零空洞、全放入、不重叠、不越界', () => {
    // 旧口径（品质降序 + findFirstFit）在这一批上前缀有 20 个空洞。
    const items = instances(ROWS.filter((r) => r.item_type === '收藏品'));
    expect(items).toHaveLength(77);
    const result = compactStash(items, defOf, STASH, QUALITY_ORDER, true);
    expect(result.holes).toBe(0);
    expect(result.placements).toHaveLength(77);
    expect(result.leftovers).toHaveLength(0);
    const c = assertLegal(result, STASH);
    expect(c.cells).toBe(443);
  });

  it('真实表混装（装备 + 收藏品 + 补给）同样零空洞、一件不丢', () => {
    // 确定性取样：每 3 件取 1 件，覆盖各种尺寸 / 品质，不依赖随机数。
    const sample = ROWS.filter((_, i) => i % 3 === 0);
    const items = instances(sample);
    const result = compactStash(items, defOf, STASH, QUALITY_ORDER, true);
    expect(result.holes).toBe(0);
    expect(result.placements.length + result.leftovers.length).toBe(items.length);
    expect(result.placements).toHaveLength(items.length);
    assertLegal(result, STASH);
  });

  it('品质优先：零空洞方案里高品质整体靠前', () => {
    const items = instances(ROWS.filter((r) => r.item_type === '收藏品'));
    const result = compactStash(items, defOf, STASH, QUALITY_ORDER, true);
    expect(result.holes).toBe(0);
    const pos = new Map<string, number>();
    result.placements.forEach((p) => pos.set(p.item.uid, p.row * STASH.cols + p.col));
    const avg = (q: string) => {
      const us = items.filter((it) => defOf(it.defId).quality === q).map((it) => pos.get(it.uid)!);
      return us.reduce((s, v) => s + v, 0) / us.length;
    };
    expect(avg('暗金')).toBeLessThan(avg('白'));
    expect(avg('橙')).toBeLessThan(avg('绿'));
  });

  it('同形状物品按品质降序占位（紧凑前提下的品质口径）', () => {
    const spec: CompactSpec = { cols: 2, rows: 2 };
    const defs = new Map<string, CompactDef>([
      ['a', { cols: 1, rows: 1, quality: '暗金' }],
      ['b', { cols: 1, rows: 1, quality: '蓝' }],
      ['c', { cols: 1, rows: 1, quality: '绿' }],
      ['d', { cols: 1, rows: 1, quality: '白' }],
    ]);
    const items: CompactItem[] = ['d', 'c', 'b', 'a'].map((k) => ({ uid: k, defId: k }));
    const result = compactStash(items, (id) => defs.get(id)!, spec, QUALITY_ORDER, true);
    expect(result.holes).toBe(0);
    expect(result.placements.slice()
      .sort((x, y) => (x.row * spec.cols + x.col) - (y.row * spec.cols + y.col))
      .map((p) => p.item.uid)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('旋转能填满、不旋转会留洞：4×4 里三根竖条 + 一根横条', () => {
    const spec: CompactSpec = { cols: 4, rows: 4 };
    const defs = new Map<string, CompactDef>([
      ['v', { cols: 1, rows: 4, quality: '紫' }],
      ['h', { cols: 4, rows: 1, quality: '白' }],
    ]);
    const items: CompactItem[] = [
      { uid: 'v1', defId: 'v' }, { uid: 'v2', defId: 'v' },
      { uid: 'v3', defId: 'v' }, { uid: 'h1', defId: 'h' },
    ];
    const of = (id: string) => defs.get(id)!;
    const rotated = compactStash(items, of, spec, QUALITY_ORDER, true);
    expect(rotated.holes).toBe(0);
    expect(rotated.placements).toHaveLength(4);
    expect(rotated.placements.some((p) => p.rotated)).toBe(true);
    expect(coverOf(rotated, spec, of).cells).toBe(16);
    const fixed = compactStash(items, of, spec, QUALITY_ORDER, false);
    expect(fixed.placements.length).toBeLessThan(4);
    expect(fixed.placements.length + fixed.leftovers.length).toBe(4);
    expect(coverOf(fixed, spec, of).cells).toBeLessThan(16);
  });

  it('幂等：把整理结果再整理一次仍是零空洞、同件数', () => {
    const items = instances(ROWS.filter((r) => r.item_type === '收藏品'));
    const once = compactStash(items, defOf, STASH, QUALITY_ORDER, true);
    const again = compactStash(
      once.placements.map((p) => ({ ...p.item, rotated: p.rotated })),
      defOf, STASH, QUALITY_ORDER, true);
    expect(again.holes).toBe(0);
    expect(again.placements).toHaveLength(items.length);
    assertLegal(again, STASH);
  });

  it('超容量：不丢件、不重叠，装不下的进 leftovers 由页面兜底', () => {
    const items = instances(ROWS); // 196 件共 842 格 > 480 格
    const result = compactStash(items, defOf, STASH, QUALITY_ORDER, true);
    expect(result.placements.length + result.leftovers.length).toBe(items.length);
    expect(new Set([...result.placements.map((p) => p.item.uid), ...result.leftovers.map((i) => i.uid)]).size)
      .toBe(items.length);
    const c = assertLegal(result, STASH);
    expect(c.cells).toBe(STASH.cols * STASH.rows); // 填满优先：480 格一格不空
  });

  it('空输入 / 非法格子不炸，物品原样留在 leftovers', () => {
    expect(compactStash([], defOf, STASH, QUALITY_ORDER, true).holes).toBe(0);
    const one = instances(ROWS.slice(0, 1));
    const bad = compactStash(one, defOf, { cols: 0, rows: 10 }, QUALITY_ORDER, true);
    expect(bad.placements).toHaveLength(0);
    expect(bad.leftovers).toEqual(one);
  });
});
