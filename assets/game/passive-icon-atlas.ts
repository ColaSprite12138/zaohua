/**
 * 12 个被动铭刻图标的运行时入口（AI 生成，见 docs/feedback.md）。
 *
 * 与 `atlas.ts` 同一套口径：Engine Worker 里没有 `<img>`，也不能 fetch 工程目录，
 * 所以图集以 base64 随代码走；`createImageBitmap` 只解码一次。
 * 未解码好 / 未知 id 时 `drawPassiveIcon` 返回 false，调用方回退体素图标，
 * 画面永远不会因为异步解码而开天窗。
 */

import {
  PASSIVE_ICON_CELL,
  PASSIVE_ICON_PNG_BASE64,
  PASSIVE_ICON_RECTS,
} from './passive-icons.generated.ts';

let bitmap: ImageBitmap | null = null;
let started = false;

/** 每帧调也无所谓，只解码一次。 */
export function loadPassiveIcons(): void {
  if (started) return;
  started = true;
  try {
    const binary = atob(PASSIVE_ICON_PNG_BASE64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const blob = new Blob([bytes], { type: 'image/png' });
    void createImageBitmap(blob).then(
      (decoded) => { bitmap = decoded; },
      () => { bitmap = null; },
    );
  } catch {
    bitmap = null;
  }
}

export function passiveIconReady(): boolean {
  return bitmap !== null;
}

/**
 * 把一枚被动图标画进方形区域。**不进 S、不进帧、不进 hash**，纯 V 层。
 * 返回 false 表示图集未就绪或 id 未登记，调用方应画原来的体素模型。
 */
export function drawPassiveIcon(
  g: CanvasRenderingContext2D,
  id: string,
  x: number,
  y: number,
  size: number,
): boolean {
  const rect = PASSIVE_ICON_RECTS[id];
  if (bitmap === null || rect === undefined) return false;
  g.imageSmoothingEnabled = false;
  g.drawImage(
    bitmap,
    rect.x, rect.y, rect.w, rect.h,
    Math.round(x), Math.round(y), Math.round(size), Math.round(size),
  );
  return true;
}

export const PASSIVE_ICON_NATIVE_CELL = PASSIVE_ICON_CELL;
