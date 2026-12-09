"""Bake the 18 in-run repair-tool icons into collectible-atlas slots.

    python scripts/bake_repair_tool_slots.py

Sources are the three AI-generated voxel-style tool images in ``generated-images/``
(copper / silver / meteoric-iron handle, one per repair tier). Each of the 18
authored tools = one tier base art + a quality-coloured diamond set into the
wooden handle, so quality is readable without a second set of AI images.

Single sources of truth (nothing here hard-codes the item list or colour hexes):
  * id / quality  -> assets/resource/generated/item.ts        (item.xlsx)
  * repair_amount -> assets/resource/generated/consumable.ts  (consumable.xlsx)
  * quality colour-> meta-ui/inventory.js::QUALITY_COLOR      (build-meta-ui output)

Output: assets/art/collectibles/slots/<id>-slot_v1.png, transparent 76x56 (2x of
the 38x28 meta-ui art cell). ``bake_collectible_atlas.py`` picks them up together
with the 77 collectibles, and both the shell (paintArt) and the Worker (paint.ts)
resolve icons by item id. Re-run after replacing any of the three AI images.
"""
import os
import re
import sys
from PIL import Image

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, 'generated-images')
SLOTS = os.path.join(ROOT, 'assets', 'art', 'collectibles', 'slots')
TIER_IMAGE = {
    20: '铜柄锉刀.png',
    50: '银柄锉刀.png',
    100: '陨铁锉刀.png',
}
SLOT_W, SLOT_H = 76, 56
PAD = 2
GEM = 9                     # 9x9 at 2x -> ~4-5px after the atlas' 2x->1x LANCZOS
OUTLINE = (26, 26, 36)


def generated_rows(path):
    """Parse the fixed '{ k: "v", k: 123 }' shape of export_tables.py output."""
    out = []
    with open(path, encoding='utf-8') as fh:
        for line in fh:
            if not line.lstrip().startswith('{'):
                continue
            row = {}
            for key, text, num in re.findall(r'(\w+):\s*(?:"([^"]*)"|(\d+))', line):
                row[key] = text if num == '' else int(num)
            if row:
                out.append(row)
    return out


def quality_colors():
    """Read QUALITY_COLOR from the transpiled meta-ui/inventory.js."""
    with open(os.path.join(ROOT, 'meta-ui', 'inventory.js'), encoding='utf-8') as fh:
        text = fh.read()
    block = re.search(r'const QUALITY_COLOR = \{(.*?)\};', text, re.S)
    if block is None:
        raise ValueError('meta-ui/inventory.js 里找不到 QUALITY_COLOR')
    out = {}
    for quality, hexcolor in re.findall(r'([\u4e00-\u9fff]+):\s*[\'"]#([0-9a-fA-F]{6})[\'"]', block.group(1)):
        out[quality] = tuple(int(hexcolor[i:i + 2], 16) for i in (0, 2, 4))
    return out


def keyout(im):
    """Same chroma key as bake_passive_icons.py::keyout (R>175, G<110, B>175)."""
    rgba = im.convert('RGBA')
    px = rgba.load()
    for y in range(rgba.height):
        for x in range(rgba.width):
            r, g, b, _ = px[x, y]
            if r > 175 and g < 110 and b > 175:
                px[x, y] = (r, g, b, 0)
    box = rgba.getbbox()
    return rgba.crop(box) if box else rgba


def wooden_handle_center(im):
    """Warm wood / bronze pixels (not magenta, not the grey/iron blade)."""
    px = im.load()
    xs, ys = [], []
    for y in range(im.height):
        for x in range(im.width):
            r, g, b, a = px[x, y]
            if a == 0:
                continue
            if r > 110 and r > b * 1.4 and g > b * 1.15 and r > g * 1.1:
                xs.append(x)
                ys.append(y)
    if not xs:
        return im.width // 2, im.height // 3
    return round(sum(xs) / len(xs)), round(sum(ys) / len(ys))


def draw_gem(im, cx, cy, color):
    """GEMxGEM diamond: dark rim, quality colour, one highlight pixel."""
    hi = tuple(min(255, round(c * 0.55 + 255 * 0.45)) for c in color)
    px = im.load()
    rad = GEM // 2
    for dy in range(-rad, rad + 1):
        for dx in range(-rad, rad + 1):
            d = abs(dx) + abs(dy)
            if d > rad:
                continue
            x, y = cx + dx, cy + dy
            if not (0 <= x < im.width and 0 <= y < im.height):
                continue
            c = OUTLINE if d == rad else (hi if d == 0 else color)
            px[x, y] = (*c, 255)


def base_slot(path):
    art = keyout(Image.open(path))
    scale = min((SLOT_W - 2 * PAD) / art.width, (SLOT_H - 2 * PAD) / art.height)
    size = (max(1, round(art.width * scale)), max(1, round(art.height * scale)))
    slot = Image.new('RGBA', (SLOT_W, SLOT_H), (0, 0, 0, 0))
    slot.paste(art.resize(size, Image.Resampling.LANCZOS),
               ((SLOT_W - size[0]) // 2, (SLOT_H - size[1]) // 2))
    return slot


def main():
    items = {r['id']: r for r in generated_rows(
        os.path.join(ROOT, 'assets', 'resource', 'generated', 'item.ts'))}
    effects = {r['id']: int(r.get('repair_amount', 0)) for r in generated_rows(
        os.path.join(ROOT, 'assets', 'resource', 'generated', 'consumable.ts'))}
    colors = quality_colors()
    bases = {amount: base_slot(os.path.join(SRC, filename)) for amount, filename in TIER_IMAGE.items()}
    tools = [(iid, int(amount), items[iid]['quality'])
             for iid, amount in effects.items() if amount in TIER_IMAGE and iid in items]
    if len(tools) != 18 or len(colors) != 6:
        raise ValueError(f'期望 18 个维修道具 / 6 档品质色，实际 {len(tools)} / {len(colors)}')
    os.makedirs(SLOTS, exist_ok=True)
    for iid, amount, quality in sorted(tools):
        slot = bases[amount].copy()
        cx, cy = wooden_handle_center(slot)
        draw_gem(slot, cx, cy, colors[quality])
        slot.save(os.path.join(SLOTS, f'{iid}-slot_v1.png'))
        print(f'[ OK ] {iid}-slot_v1.png  {amount} 点 · {quality} · 宝石 ({cx},{cy})')
    print(f'[ OK ] {len(tools)} repair-tool slots written')


if __name__ == '__main__':
    sys.exit(main())
