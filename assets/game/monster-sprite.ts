/**
 * 骷髅剑士的 AI 概念图精灵（位图例外，见 docs/feedback.md）。
 *
 * 与 collectible-atlas.ts 同一套口径：Engine Worker 里没有 `<img>`，也不能 fetch
 * 工程目录，所以位图以 base64 随代码走，createImageBitmap 只解码一次；未就绪时
 * `drawMonsterSprite()` 返回 false，调用方回退 `SKELETON` 体素模型，画面不开天窗。
 *
 * 单方向正面 + 水平镜像（左向），无走路帧（位移靠 bob），受击 / 冻结用整体白闪版。
 * 纯 V 层：不进 S、不进帧、不进 hash，不改变判定半径。
 */

import {
  MONSTER_SPRITE_W,
  MONSTER_SPRITE_H,
  MONSTER_SPRITE_LAYOUT_H,
  MONSTER_SPRITE_PNG_BASE64,
  MONSTER_SPRITE_FLASH_PNG_BASE64,
} from './monster-sprite.generated.ts';

export const SPRITE_MONSTER_ID = '100001';
/** 布局像素高度；血条 / 状态标记 / 悬停环 / 阴影都按它对齐。 */
export const SPRITE_LAYOUT_H = MONSTER_SPRITE_LAYOUT_H;
/** 布局像素宽度，按源图宽高比等比算，不拉伸。 */
export const SPRITE_LAYOUT_W = Math.round(SPRITE_LAYOUT_H * MONSTER_SPRITE_W / MONSTER_SPRITE_H);

let bitmap: ImageBitmap | null = null;
let flashBitmap: ImageBitmap | null = null;
let started = false;

function decode(base64: string): Promise<ImageBitmap> {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return createImageBitmap(new Blob([bytes], { type: 'image/png' }));
}

/** 每帧调也无所谓，只解码一次；任意一张失败都回退体素。 */
export function loadMonsterSprite(): void {
  if (started) return;
  started = true;
  try {
    void Promise.all([decode(MONSTER_SPRITE_PNG_BASE64), decode(MONSTER_SPRITE_FLASH_PNG_BASE64)])
      .then(([normal, flash]) => { bitmap = normal; flashBitmap = flash; })
      .catch(() => { bitmap = null; flashBitmap = null; });
  } catch {
    bitmap = null;
    flashBitmap = null;
  }
}

export function monsterSpriteReady(): boolean {
  return bitmap !== null && flashBitmap !== null;
}

/**
 * 脚底锚点 (x, y) 处画精灵。`flip` 只做水平镜像，不旋转（单方向契约）。
 * 返回 false 表示未就绪，调用方应画原来的体素模型。
 */
export function drawMonsterSprite(
  g: CanvasRenderingContext2D,
  x: number,
  y: number,
  opts: { flip: boolean; flash: boolean },
): boolean {
  const img = opts.flash ? flashBitmap : bitmap;
  if (img === null) return false;
  g.save();
  g.imageSmoothingEnabled = false;
  g.translate(Math.round(x), Math.round(y));
  if (opts.flip) g.scale(-1, 1);
  g.drawImage(img, -Math.round(SPRITE_LAYOUT_W / 2), -SPRITE_LAYOUT_H, SPRITE_LAYOUT_W, SPRITE_LAYOUT_H);
  g.restore();
  return true;
}
