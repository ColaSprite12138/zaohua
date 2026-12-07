/**
 * 17 枚状态效果图标的运行时入口（AI 生成，方块像素图标牌，见 docs/feedback.md）。
 *
 * 与 `skill-icon-atlas.ts` 同一套口径：Engine Worker 里没有 `<img>`，也不能 fetch
 * 工程目录，所以图集以 base64 随代码走；`createImageBitmap` 只解码一次。
 * 每格 = status-bar.ts::STATUS_ICON (34px)，图标牌铺满整格。
 * 图集未就绪时调用方**留白**（不回退汉字字形），下一帧 paint 自然补上。
 * 纯 V 层：不进 S、不进帧、不进 hash。
 */

import {
  STATUS_ICON_CELL,
  STATUS_ICON_PNG_BASE64,
  STATUS_ICON_RECTS,
} from './status-icons.generated.ts';

let bitmap: ImageBitmap | null = null;
let started = false;

/** 每帧调也无所谓，只解码一次。 */
export function loadStatusIcons(): void {
  if (started) return;
  started = true;
  try {
    const binary = atob(STATUS_ICON_PNG_BASE64);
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

export function statusIconReady(): boolean {
  return bitmap !== null;
}

/** 该 id 在图集里登记过；图集未就绪时据此决定留白。 */
export function hasStatusIcon(id: string): boolean {
  return STATUS_ICON_RECTS[id] !== undefined;
}

/** 把一枚图标牌铺满 (x, y, size, size)。返回 false = 尚未解码 / 未知 id。 */
export function drawStatusIconBitmap(
  g: CanvasRenderingContext2D,
  id: string,
  x: number,
  y: number,
  size: number,
): boolean {
  const rect = STATUS_ICON_RECTS[id];
  if (bitmap === null || rect === undefined) return false;
  g.imageSmoothingEnabled = false;
  g.drawImage(
    bitmap,
    rect.x, rect.y, rect.w, rect.h,
    Math.round(x), Math.round(y), Math.round(size), Math.round(size),
  );
  return true;
}

export const STATUS_ICON_NATIVE_CELL = STATUS_ICON_CELL;
