/**
 * 怒海吞天的浪头推进曲线（2026-11-30）。
 *
 * **伤害判定（updateWaves）与视觉绘制（drawSurge）必须共用这一份**：
 * 以前 surge() 在起手那一帧就把整条走廊一次性结算，浪却用 2.4s 推过去，
 * 于是「浪还没打到人，人先掉血」。现在两边都读 `surgeFront(reach, u)`，
 * u 同源（wave 用 `(s.t - startedAt)/max`，fx 用 `1 - life/max`），
 * 保证「front 扫过谁，这一帧才打谁」。
 *
 * 零依赖纯函数：combat 与 game 两层都能 import，离线预览单文件编译也带得动。
 */
export const SURGE_DRIVE = 0.82;

/** 前 82% 的时间线性推进到最远端，之后收招。 */
export function surgeDrive(u: number): number {
  if (u <= 0) return 0;
  if (u >= SURGE_DRIVE) return 1;
  return u / SURGE_DRIVE;
}

/** 浪头距起点的世界像素：u=0 → 0（没人受伤），u=SURGE_DRIVE → reach。 */
export function surgeFront(reach: number, u: number): number {
  return reach * surgeDrive(u);
}
