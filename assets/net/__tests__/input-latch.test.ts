import { describe, expect, it } from 'vitest';
import {
  capture, createInputLatch, emptyRawInput, take, type RawInput,
} from '../input-latch.ts';
import { NO_SKILL } from '../input-frame.ts';

const raw = (patch: Partial<RawInput> = {}): RawInput => ({ ...emptyRawInput(), ...patch });

describe('input-latch', () => {
  it('同一渲染帧跑 3 个逻辑步，点击边沿只给第一步', () => {
    const latch = createInputLatch();
    capture(latch, raw({ pointerDown: true, mouse: { x: 10, y: 20 } }));
    expect(take(latch, 0).pointerDown).toBe(true);
    expect(take(latch, 1).pointerDown).toBe(false);
    expect(take(latch, 2).pointerDown).toBe(false);
    // 持续态在后续步里仍然成立。
    expect(take(latch, 3).mouse).toEqual({ x: 10, y: 20 });
  });

  it('放弃比赛是一次性边沿：等齐期间不丢、取走即清', () => {
    const latch = createInputLatch();
    capture(latch, raw({ giveUp: true }));
    capture(latch, raw());
    capture(latch, raw());
    expect(take(latch, 0).giveUp).toBe(true);
    expect(take(latch, 1).giveUp).toBe(false);
  });

  it('等齐期间连续几帧没有逻辑步，点击边沿不会丢失（联机回归）', () => {
    const latch = createInputLatch();
    capture(latch, raw({ pointerDown: true, mouse: { x: 100, y: 200 } }));
    // 这 3 帧引擎照样渲染、照样 capture，但 runnableTick 为 null，不调 take。
    capture(latch, raw());
    capture(latch, raw());
    capture(latch, raw({ pointerHeld: true }));
    const frame = take(latch, 7);
    expect(frame.pointerDown).toBe(true);
    expect(frame.mouse).toEqual({ x: 100, y: 200 });
    expect(frame.pointerHeld).toBe(true);
    // 取走一次之后不能重复生效。
    expect(take(latch, 8).pointerDown).toBe(false);
  });

  it('多帧内的多个不同边沿会合并在同一次 take 里，且不重复', () => {
    const latch = createInputLatch();
    capture(latch, raw({ pointerDown: true }));
    capture(latch, raw({ dodge: true }));
    capture(latch, raw({ healPotion: true, skill: 3 }));
    const frame = take(latch, 0);
    expect(frame.pointerDown).toBe(true);
    expect(frame.dodge).toBe(true);
    expect(frame.healPotion).toBe(true);
    expect(frame.skill).toBe(3);
    const next = take(latch, 1);
    expect(next.dodge).toBe(false);
    expect(next.skill).toBe(NO_SKILL);
  });

  it('mouse 为 null 的帧沿用上一个已知位置（sticky）', () => {
    const latch = createInputLatch();
    capture(latch, raw({ mouse: { x: 321, y: 654 } }));
    capture(latch, raw());
    expect(take(latch, 0).mouse).toEqual({ x: 321, y: 654 });
  });

  it('一帧内两次瞬时点击 → 逐条排队，落点各自独立，不与单值边沿重复', () => {
    const latch = createInputLatch();
    // 引擎的 ButtonLatch 一帧只留一组布尔；raw 里那组是「被压过的」形态，
    // 两次真实点击由 pointerEvents 恢复成 clickPoints 传进来。
    capture(latch, raw({
      pointerDown: true, pointerUp: true, mouse: { x: 900, y: 420 },
      dodge: true,
    }), [{ x: 700, y: 360 }, { x: 900, y: 420 }]);

    const a = take(latch, 0);
    expect(a.pointerDown).toBe(true);
    expect(a.pointerUp).toBe(true);
    expect(a.pointerHeld).toBe(false);
    expect(a.mouse).toEqual({ x: 700, y: 360 });
    expect(a.dodge).toBe(true);

    const b = take(latch, 1);
    expect(b.pointerDown).toBe(true);
    expect(b.pointerUp).toBe(true);
    expect(b.mouse).toEqual({ x: 900, y: 420 });
    // 其它边沿「取走即清」，不能被第二条点击重复带出。
    expect(b.dodge).toBe(false);

    const c = take(latch, 2);
    expect(c.pointerDown).toBe(false);
    expect(c.pointerUp).toBe(false);
    // 队列空后回到持续态（sticky 的最新鼠标）。
    expect(c.mouse).toEqual({ x: 900, y: 420 });
  });

  it('有瞬时点击队列时，长按 / 拖动仍走原有单值边沿路径', () => {
    const latch = createInputLatch();
    capture(latch, raw({ pointerDown: true, pointerHeld: true, mouse: { x: 100, y: 100 } }));
    expect(take(latch, 0).pointerDown).toBe(true);
    capture(latch, raw({ pointerUp: true, mouse: { x: 150, y: 150 } }));
    expect(take(latch, 1).pointerUp).toBe(true);
    expect(take(latch, 2).pointerDown).toBe(false);
  });

  it('点击 / 技能边沿锁存按键帧落点，空帧的当前鼠标不能覆盖（两步走位回归）', () => {
    const latch = createInputLatch();
    // ① 超距按键：先广播移动指令，落点是进场点。
    capture(latch, raw({ pointerDown: true, mouse: { x: 200, y: 300 } }));
    expect(take(latch, 0).mouse).toEqual({ x: 200, y: 300 });
    // ② 等待帧：鼠标在动，但没有边沿 → 不发包。
    capture(latch, raw({ mouse: { x: 210, y: 310 } }));
    // ③ 到位帧：skill + 原始落点（cast-approach 写回 aimX/aimY）。
    capture(latch, raw({ skill: 4, mouse: { x: 900, y: 900 } }));
    // ④ 联机锁步还没 take：又过两个渲染帧，当前鼠标继续移动。
    capture(latch, raw({ mouse: { x: 230, y: 330 } }));
    capture(latch, raw({ mouse: { x: 240, y: 340 } }));
    const frame = take(latch, 1);
    expect(frame.skill).toBe(4);
    expect(frame.mouse).toEqual({ x: 900, y: 900 });
    // 边沿取走后回到持续态，不再锁着旧落点。
    expect(take(latch, 2).mouse).toEqual({ x: 240, y: 340 });
  });
});
