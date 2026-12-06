/**
 * 32 枚技能图标的运行时入口（AI 生成，方块像素图标牌，见 docs/feedback.md）。
 *
 * 与 `passive-icon-atlas.ts` / `collectible-atlas.ts` 同一套口径：Engine Worker
 * 里没有 `<img>`，也不能 fetch 工程目录，所以图集以 base64 随代码走；
 * `createImageBitmap` 只解码一次。每格 = HUD_SLOT(46px)，图标牌铺满整格。
 * 图集未就绪时调用方**留白**（不回退体素方块），下一帧 paint 自然补上。
 * 纯 V 层：不进 S、不进帧、不进 hash。
 */

import {
  SKILL_ICON_CELL,
  SKILL_ICON_PNG_BASE64,
  SKILL_ICON_RECTS,
} from './skill-icons.generated.ts';

let bitmap: ImageBitmap | null = null;
let started = false;

/** 每帧调也无所谓，只解码一次。 */
export function loadSkillIcons(): void {
  if (started) return;
  started = true;
  try {
    const binary = atob(SKILL_ICON_PNG_BASE64);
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

export function skillIconReady(): boolean {
  return bitmap !== null;
}

/** 该 id 在图集里登记过；图集未就绪时据此决定留白。 */
export function hasSkillIcon(id: string): boolean {
  return SKILL_ICON_RECTS[id] !== undefined;
}

/** 把一枚图标牌铺满 (x, y, size, size)。返回 false = 尚未解码 / 未知 id。 */
export function drawSkillIcon(
  g: CanvasRenderingContext2D,
  id: string,
  x: number,
  y: number,
  size: number,
): boolean {
  const rect = SKILL_ICON_RECTS[id];
  if (bitmap === null || rect === undefined) return false;
  g.imageSmoothingEnabled = false;
  g.drawImage(
    bitmap,
    rect.x, rect.y, rect.w, rect.h,
    Math.round(x), Math.round(y), Math.round(size), Math.round(size),
  );
  return true;
}

export const SKILL_ICON_NATIVE_CELL = SKILL_ICON_CELL;
