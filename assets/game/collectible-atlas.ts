/**
 * 77 枚收藏品图标的局内运行时入口（AI 生成，见 docs/feedback.md）。
 *
 * 与 `atlas.ts` / `passive-icon-atlas.ts` 同一套口径：Engine Worker 里没有
 * `<img>`，也不能 fetch 工程目录，所以图集以 base64 随代码走；
 * `createImageBitmap` 只解码一次。未就绪 / 未知 id 时 `drawCollectibleIcon`
 * 返回 false，调用方回退 `itemModel()` 体素模型，画面永远不开天窗。
 * 纯 V 层：不进 S、不进帧、不进 hash。
 */

import {
  COLLECTIBLE_ATLAS_PNG_BASE64,
  COLLECTIBLE_RECTS,
} from './collectible-atlas.generated.ts';

let bitmap: ImageBitmap | null = null;
let started = false;

/** 每帧调也无所谓，只解码一次。 */
export function loadCollectibleAtlas(): void {
  if (started) return;
  started = true;
  try {
    const binary = atob(COLLECTIBLE_ATLAS_PNG_BASE64);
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

export function collectibleAtlasReady(): boolean {
  return bitmap !== null;
}

/** 该 id 在图集里登记过（= 收藏品）。图集未就绪时据此决定留白还是画体素。 */
export function hasCollectibleIcon(id: string): boolean {
  return COLLECTIBLE_RECTS[id] !== undefined;
}

/**
 * 把一枚收藏品图标**等比居中**画进 (x, y, w, h) 区域，短边透明留白。
 * 返回 false 表示图集未就绪或 id 未登记，调用方应画原来的体素模型。
 */
export function drawCollectibleIcon(
  g: CanvasRenderingContext2D,
  id: string,
  x: number,
  y: number,
  w: number,
  h: number,
): boolean {
  const rect = COLLECTIBLE_RECTS[id];
  if (bitmap === null || rect === undefined) return false;
  const s = Math.min(w / rect.w, h / rect.h);
  const dw = Math.max(1, Math.round(rect.w * s));
  const dh = Math.max(1, Math.round(rect.h * s));
  g.imageSmoothingEnabled = false;
  g.drawImage(
    bitmap,
    rect.x, rect.y, rect.w, rect.h,
    Math.round(x + (w - dw) / 2), Math.round(y + (h - dh) / 2), dw, dh,
  );
  return true;
}
