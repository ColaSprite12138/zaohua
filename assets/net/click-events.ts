/**
 * 从引擎的逐事件队列里恢复「一帧内发生了几次点击」。
 *
 * ## 为什么需要这一层
 *
 * `InputSnapshot.mouse.justPressed(0)` / `justReleased(0)` 来自
 * `@forgeax/engine-input::digital-input.ts::ButtonLatch`：三个 `[boolean,boolean,boolean]`
 * 数组，一帧里多次 down/up 只会把 `pressed[0]` / `released[0]` 各置一次 true，
 * `clearFrame()` 每帧清零。所以**一个渲染帧最多被识别成一次点击**，而且落点只能
 * 读 `snapshot.mouse.position`（最后一次事件的坐标）—— 掉帧时两次点击挤进同一
 * 渲染帧，前一次就凭空消失，后一次还带走它的落点。
 *
 * 引擎其实把每条事件都留在了 `InputSnapshot.pointerEvents` 里
 * （`browser-backend.ts::phaseQueue` 为每次 pointerdown/up push 一条
 * `PointerPhaseEvent`，带各自的 x/y）。这里只做一个纯函数：把「本帧按下且抬起」
 * 的事件按 `pointerId` 配成对，返回**每一次点击按下那一刻的坐标**，顺序即发生顺序。
 *
 * 未配对的 down / up 是长按拖动（跨帧），故意不收进来 —— 它们继续走
 * `input-latch.ts` 原有的 `pointerDown` / `pointerHeld` / `pointerUp` 单值路径，
 * 拖动行为一帧不改。
 *
 * 这里刻意不 import 任何引擎类型（结构化类型兼容），与 `assets/net` 其它模块一样
 * 保持可在 node 里单测。
 */

/** 与 `PointerPhaseEvent` 兼容的最小形状。坐标是 canvas physical pixels。 */
export type PhaseEventLike = {
  readonly pointerId: number;
  readonly phase: 'down' | 'move' | 'up' | 'cancel';
  readonly x: number;
  readonly y: number;
  readonly pointerType: string;
};

/** 一次瞬时点击的落点（canvas physical pixels，取 down 那一刻）。 */
export type ClickPoint = { readonly x: number; readonly y: number };

/**
 * 只认鼠标：触摸 / 笔的 down 不会更新 `ButtonLatch` 的鼠标按钮簇，
 * 而 `justPressed(0)` 是左键语义；混进来会把手势变成移动指令。
 *
 * `PointerPhaseEvent` 不带 `button` 字段，无法逐条区分左右键；由调用方用
 * `snapshot.mouse.justPressed(0)` 作为「左键确实被按过」的门槛（见 game.pack.ts）。
 */
/**
 * 本帧**每一次**鼠标按下的坐标（不要求同帧抬起）。
 *
 * 给「点击特效」这类诊断用：它反映浏览器真正给了几次 pointerdown，
 * 不受 `ButtonLatch` 一帧一组布尔的限制，也不要求 down/up 配成对。
 * 与 `collectInstantClicks` 分开是为了不把长按拖动混进点击队列。
 */
export function collectClickDowns(
  events: readonly PhaseEventLike[] | undefined,
): ClickPoint[] {
  if (events === undefined || events.length === 0) return [];
  const out: ClickPoint[] = [];
  for (const ev of events) {
    if (ev.pointerType === 'mouse' && ev.phase === 'down') out.push({ x: ev.x, y: ev.y });
  }
  return out;
}

export function collectInstantClicks(
  events: readonly PhaseEventLike[] | undefined,
): ClickPoint[] {
  if (events === undefined || events.length === 0) return [];
  const out: ClickPoint[] = [];
  const pending = new Map<number, PhaseEventLike>();
  for (const ev of events) {
    if (ev.pointerType !== 'mouse') continue;
    if (ev.phase === 'down') {
      // 同一 pointerId 在同一帧里出现两次 down（浏览器丢了中间的 up）：
      // 后一次覆盖前一次，与 ButtonLatch 的电平语义保持一致。
      pending.set(ev.pointerId, ev);
    } else if (ev.phase === 'up') {
      const down = pending.get(ev.pointerId);
      if (down === undefined) continue;
      out.push({ x: down.x, y: down.y });
      pending.delete(ev.pointerId);
    } else if (ev.phase === 'cancel') {
      pending.delete(ev.pointerId);
    }
  }
  return out;
}
