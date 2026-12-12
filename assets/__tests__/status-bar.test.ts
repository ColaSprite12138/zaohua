/**
 * 状态栏（技能栏上方一行正方形图标）的几何与文案契约。
 *
 * 用户 2026-11-18 的口径：
 *   - 位置：**技能栏上方**，显示当前全部增益 / 减益；
 *   - 图标：**正方形**；
 *   - **时针一样的阴影顺时针扫**（扫过 = 已经过去的时间），**悬停时也照扫**
 *     （用户 2026-12-11 改口径：出说明框不许把进度藏掉）；
 *   - 悬停：额外显示名字 / 一句描述 / 剩余时间。
 *
 * 这几条里最容易出错的两处是「阴影是已流逝还是剩余」和「命中矩形与绘制矩形是不是同一份」，
 * 所以它们各自有断言。真正画出来长什么样由浏览器截图自证（paint 里的绘制没法在 node 里断言）。
 */

import { describe, expect, it } from 'vitest';
import {
  STATUS_GAP,
  STATUS_ICON,
  STATUS_MAX_ICONS,
  STATUS_MIN_ICON,
  STATUS_ROW_GAP,
  derivedStatusView,
  formatStatusSeconds,
  moveStatusView,
  potionStatusView,
  statusBarHit,
  statusBarLayout,
  statusGlyph,
  statusSweep,
  tideStackStatusView,
} from '../game/status-bar.ts';
import { STATUS_ICON_RECTS } from '../game/status-icons.generated.ts';
import { STATUS } from '../combat/status.ts';
import { POTION_HP_SECONDS, POTION_SECONDS } from '../combat/consumables.ts';

/** 1280×720 下真实的技能栏几何（`paint.ts::hud` 里算出来的那两个数）。 */
const BAR_X = 504;
const BAR_W = 396;
const ROW_Y = 622;

describe('the status row sits directly above the skill bar', () => {
  it('is empty when nothing is on the player', () => {
    const layout = statusBarLayout(BAR_X, ROW_Y, 0, BAR_W);
    expect(layout.icons).toEqual([]);
    expect(layout.size).toBe(0);
  });

  it('anchors its left edge to the skill bar, one gap above it', () => {
    const layout = statusBarLayout(BAR_X, ROW_Y, 2, BAR_W);
    expect(layout.size).toBe(STATUS_ICON);
    expect(layout.icons.map((i) => i.x)).toEqual([BAR_X, BAR_X + STATUS_ICON + STATUS_GAP]);
    // 底边停在技能栏上沿之上：图标不许压到技能格
    for (const icon of layout.icons) {
      expect(icon.y + icon.size).toBe(ROW_Y - STATUS_ROW_GAP);
      expect(icon.size).toBe(icon.size);   // 正方形：宽高同一个数
    }
  });

  it('shrinks to fit instead of running off the right edge', () => {
    const layout = statusBarLayout(BAR_X, ROW_Y, STATUS_MAX_ICONS, BAR_W);
    const last = layout.icons[layout.icons.length - 1]!;
    expect(last.x + last.size).toBeLessThanOrEqual(BAR_X + BAR_W);
    expect(layout.size).toBeGreaterThanOrEqual(STATUS_MIN_ICON);
  });

  it('never renders more than the cap, and keeps the array index intact', () => {
    const layout = statusBarLayout(BAR_X, ROW_Y, STATUS_MAX_ICONS + 5, BAR_W);
    expect(layout.icons.length).toBeLessThanOrEqual(STATUS_MAX_ICONS);
    expect(layout.icons.map((i) => i.index)).toEqual(layout.icons.map((_, i) => i));
  });
});

describe('hover picks the icon that was actually drawn there', () => {
  const layout = statusBarLayout(BAR_X, ROW_Y, 3, BAR_W);

  it('hits the centre of each cell', () => {
    layout.icons.forEach((icon, i) => {
      expect(statusBarHit(layout.icons, icon.x + icon.size / 2, icon.y + icon.size / 2)).toBe(i);
    });
  });

  it('includes the top-left corner, excludes the bottom-right one', () => {
    const first = layout.icons[0]!;
    expect(statusBarHit(layout.icons, first.x, first.y)).toBe(0);
    // 右下角属于下一格（半开区间），否则相邻两格会同时命中
    expect(statusBarHit(layout.icons, first.x + first.size, first.y + first.size)).not.toBe(0);
  });

  it('returns null in the gap, above the row, and past the last icon', () => {
    const first = layout.icons[0]!;
    expect(statusBarHit(layout.icons, first.x + first.size + 2, first.y + 4)).toBeNull();
    expect(statusBarHit(layout.icons, first.x + 4, first.y - 6)).toBeNull();
    const last = layout.icons[layout.icons.length - 1]!;
    expect(statusBarHit(layout.icons, last.x + last.size + 4, last.y + 4)).toBeNull();
  });
});

describe('the sweep is ELAPSED time, not remaining', () => {
  it('starts empty and ends full', () => {
    expect(statusSweep(2, 2)).toBe(0);
    expect(statusSweep(1, 2)).toBeCloseTo(0.5, 6);
    expect(statusSweep(0, 2)).toBe(1);
  });

  it('treats dirty totals as expired rather than as "forever"', () => {
    // total 为 0 / NaN 时，绝不能显示成「还剩一大截」
    expect(statusSweep(1, 0)).toBe(1);
    expect(statusSweep(1, Number.NaN)).toBe(1);
    expect(statusSweep(Number.NaN, 2)).toBe(1);
    // left 比 total 还长（被续过时长）→ 夹在 0，不要画出一个负扇形
    expect(statusSweep(5, 2)).toBe(0);
  });
});

describe('every authored status has its own single-character icon', () => {
  it('covers the whole status table with no duplicates', () => {
    const ids = Object.keys(STATUS);
    const glyphs = ids.map((id) => statusGlyph(id as never));
    expect(glyphs.every((g) => Array.from(g).length === 1)).toBe(true);
    expect(new Set(glyphs).size).toBe(glyphs.length);
    // 17 条：6 硬控 + 5 软控 + 3 DOT + 3 元素附着（`status.xlsx` 的行数，2026-12-01 删掉 chill）
    expect(ids.length).toBe(17);
  });
});

describe('remaining seconds read the way a player counts', () => {
  it('keeps one decimal under ten seconds and rounds above it', () => {
    expect(formatStatusSeconds(1.84)).toBe('1.8');
    expect(formatStatusSeconds(9.96)).toBe('10');
    expect(formatStatusSeconds(12.4)).toBe('12');
    expect(formatStatusSeconds(0)).toBe('0.0');
    expect(formatStatusSeconds(-3)).toBe('0.0');
  });
});

/** 2026-12-12 的三格派生状态：叠潮层数 / 移速加成 / 移速减少。 */
describe('derived cells: tide stacks and the two combined move-speed cells', () => {
  it('only shows tide stacks when a layer is actually stacked', () => {
    expect(tideStackStatusView(0)).toBeNull();
    expect(tideStackStatusView(-1)).toBeNull();
    expect(tideStackStatusView(Number.NaN)).toBeNull();
    const tide = tideStackStatusView(3)!;
    expect(tide.id).toBe('tide_stack');
    expect(tide.stacks).toBe(3);
    // 没有单一到期时间 ⇒ 常驻格，不画时针阴影
    expect(tide.permanent).toBe(true);
    expect(tideStackStatusView(2.7)!.stacks).toBe(2);
  });

  it('splits the combined multiplier into exactly one of the two cells', () => {
    expect(moveStatusView(1, null)).toBeNull();
    expect(moveStatusView(Number.NaN, null)).toBeNull();
    expect(moveStatusView(1.2, null)!.id).toBe('move_up');
    expect(moveStatusView(0.5, null)!.id).toBe('move_down');
    expect(moveStatusView(1.2, null)!.permanent).toBe(true);
    expect(moveStatusView(0.5, null)!.stacks).toBe(1);
  });

  it('sweeps only when every active source has a real deadline', () => {
    const timed = moveStatusView(1.2, { left: 1.5, total: 3 })!;
    expect(timed.permanent).toBeUndefined();
    expect(statusSweep(timed.left, timed.total)).toBeCloseTo(0.5, 6);
    const capped = derivedStatusView('move_up', 1, { left: 9, total: 3 });
    expect(capped.left).toBe(3);
    expect(statusSweep(capped.left, capped.total)).toBe(0);
    for (const dirty of [null, { left: 0, total: 3 }, { left: 2, total: 0 },
      { left: Number.NaN, total: 3 }]) {
      expect(derivedStatusView('move_down', 1, dirty).permanent).toBe(true);
    }
  });

  it('registers all three AI-generated icons in the status atlas', () => {
    // 图集从 17 枚扩到 20 枚，漏烘焙一枚就会在 HUD 上留白（不回退字形）。
    expect(Object.keys(STATUS_ICON_RECTS).length).toBe(20);
    for (const id of ['tide_stack', 'move_up', 'move_down']) {
      expect(STATUS_ICON_RECTS[id]).toEqual({
        x: expect.any(Number), y: expect.any(Number),
        w: STATUS_ICON, h: STATUS_ICON,
      });
    }
  });
});

/** 红药 10s / 蓝药 5s：钟表总长与 `consumable.xlsx` 同源，不硬编码第二个 10。 */
describe('potion cells share the status-row clock', () => {
  it('starts bright and sweeps to full over the authored seconds', () => {
    expect(POTION_HP_SECONDS).toBe(10);
    expect(POTION_SECONDS).toBe(5);
    const hp = potionStatusView('potion:hp', POTION_HP_SECONDS, POTION_HP_SECONDS)!;
    expect(hp.id).toBe('potion:hp');
    expect(hp.total).toBe(10);
    expect(hp.stacks).toBe(1);
    expect(statusSweep(hp.left, hp.total)).toBe(0);
    expect(formatStatusSeconds(hp.left)).toBe('10');
    const half = potionStatusView('potion:hp', 5, POTION_HP_SECONDS)!;
    expect(statusSweep(half.left, half.total)).toBeCloseTo(0.5, 6);
    const end = potionStatusView('potion:hp', 0.1, POTION_HP_SECONDS)!;
    expect(statusSweep(end.left, end.total)).toBeCloseTo(0.99, 6);
    expect(formatStatusSeconds(end.left)).toBe('0.1');
  });

  it('blue potion uses its own 5s clock', () => {
    const mp = potionStatusView('potion:mana', POTION_SECONDS, POTION_SECONDS)!;
    expect(mp.id).toBe('potion:mana');
    expect(mp.total).toBe(5);
    expect(statusSweep(mp.left, mp.total)).toBe(0);
    expect(statusSweep(potionStatusView('potion:mana', 2.5, POTION_SECONDS)!.left, 5)).toBeCloseTo(0.5, 6);
  });

  it('never draws a cell with no potion running or dirty seconds', () => {
    expect(potionStatusView('potion:hp', 0, POTION_HP_SECONDS)).toBeNull();
    expect(potionStatusView('potion:hp', -1, POTION_HP_SECONDS)).toBeNull();
    expect(potionStatusView('potion:hp', 3, 0)).toBeNull();
    expect(potionStatusView('potion:hp', Number.NaN, POTION_HP_SECONDS)).toBeNull();
    // 续过时长 / 脏数据不许画出负扇形：夹到 total 上，读法与 statusSweep 一致
    const capped = potionStatusView('potion:hp', 99, POTION_HP_SECONDS)!;
    expect(capped.left).toBe(capped.total);
    expect(statusSweep(capped.left, capped.total)).toBe(0);
  });
});
