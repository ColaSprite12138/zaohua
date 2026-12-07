import { describe, expect, it } from 'vitest';
import { collectInstantClicks, collectClickDowns, type PhaseEventLike } from '../click-events.ts';

const ev = (
  phase: PhaseEventLike['phase'],
  x: number,
  y: number,
  patch: Partial<PhaseEventLike> = {},
): PhaseEventLike => ({
  pointerId: 1, phase, x, y, pointerType: 'mouse', ...patch,
});

describe('collectInstantClicks', () => {
  it('一渲染帧里两次完整点击 → 两次，各自用按下那一刻的落点', () => {
    const events = [
      ev('down', 700, 360), ev('up', 704, 362),
      ev('down', 900, 420), ev('up', 902, 421),
    ];
    expect(collectInstantClicks(events)).toEqual([
      { x: 700, y: 360 }, { x: 900, y: 420 },
    ]);
  });

  it('未配对的 down / up 是跨帧拖动，不收进瞬时点击', () => {
    expect(collectInstantClicks([ev('down', 100, 100)])).toEqual([]);
    expect(collectInstantClicks([ev('up', 100, 100)])).toEqual([]);
    expect(collectInstantClicks([ev('down', 100, 100), ev('move', 140, 130)])).toEqual([]);
  });

  it('cancel 作废尚未配对的 down', () => {
    expect(collectInstantClicks([
      ev('down', 100, 100), ev('cancel', 100, 100), ev('up', 100, 100),
    ])).toEqual([]);
  });

  it('只认鼠标事件；触摸 / 笔不进鼠标按钮簇', () => {
    expect(collectInstantClicks([
      ev('down', 100, 100, { pointerType: 'touch' }),
      ev('up', 100, 100, { pointerType: 'touch' }),
      ev('down', 300, 300, { pointerType: 'pen' }),
      ev('up', 300, 300, { pointerType: 'pen' }),
    ])).toEqual([]);
  });

  it('不同 pointerId 的点击各自配对，顺序即发生顺序', () => {
    expect(collectInstantClicks([
      ev('down', 10, 10, { pointerId: 1 }),
      ev('down', 20, 20, { pointerId: 2 }),
      ev('up', 20, 20, { pointerId: 2 }),
      ev('up', 10, 10, { pointerId: 1 }),
    ])).toEqual([{ x: 20, y: 20 }, { x: 10, y: 10 }]);
  });

  it('没有事件 / undefined 时返回空数组', () => {
    expect(collectInstantClicks(undefined)).toEqual([]);
    expect(collectInstantClicks([])).toEqual([]);
  });

  it('collectClickDowns：每次按下都留一个落点，不要求同帧抬起', () => {
    const events = [
      ev('down', 700, 360), ev('move', 720, 370), ev('up', 720, 370),
      ev('down', 900, 420),
      ev('down', 300, 300, { pointerType: 'touch' }),
    ];
    expect(collectClickDowns(events)).toEqual([
      { x: 700, y: 360 }, { x: 900, y: 420 },
    ]);
    expect(collectClickDowns(undefined)).toEqual([]);
  });
});
