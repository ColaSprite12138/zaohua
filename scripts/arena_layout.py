#!/usr/bin/env python3
"""arena 布局（设计 11）：地块 / 分区 / 建筑 / 实体点位。

2026-11-18 重做，用户给的三个问题与对应的改法：

1. **四区太规整、区内也太规整** → 分区不再按矩形铺满，每区是一块**不规则地块**
   （4 个错位矩形并集 + 大尺度噪声吃掉边界，角被磨掉、边上长出半岛）。
   区内的墙也不是等距柱阵 / 四面大墙：院墙按 5–9 格一段抖动 ±1 格，院子之间
   用带门的连接墙连成一片，长廊的墙带是阶梯斜墙。地块之外是 VOID（崖 / 深林），
   所以**地图外轮廓本身就是不规则的**。

2. **区块之间像大平原** → 区与区之间留 40–80 格 VOID 带，只靠 8 条**带墙走廊**
   连通（宽 7 格、有转折）。走廊两侧是 VOID，读起来是"甬道 / 石桥"。

3. **地图太小**（旧图 8192px，走速 205px/s，横穿实测 40 秒）→ 840×544 格
   = 26880×17408 px。目标：横穿 BFS 最短路径 2–2.5 分钟（实测 115 秒 / 23.6k px，
   玩家实际走更长）。由 `preview_map.py` 实测，不靠感觉。

2026-11-18 第二轮（用户四条反馈的第二轮）又加了两件事：

5. **正中新增第五区 `vault`（奥林匹斯圣库）**：全图唯一的高价值战利品区，四块地块各外移
   120 格让出天井，四个区各有一条支线通进去。它也是唯一"填满再挖"的**库房群**
   （9 间房 + 3 格门洞 + 货架），怪与可破坏物的密度是四区的 5–6 倍。
6. **走廊改到最后挖**。以前先挖走廊、再建各区，斯多亚长廊与塔耳塔洛斯那种"整区填满墙"的
   地形会把走廊中段重填成 WALL —— 图上还留着路的样子，人走过去是死路。
   现在 `build_terrain()` 的顺序是 land → 各区 → 走廊，并且走廊端点会被吸附到
   **区内主连通块**（`_zone_main_block`），不会再停在墙里的一小块空地上。

每区的地形语言（这是战斗节奏，不是美术）：

    Ａ 阿戈拉圣院 court      围合：11 个尺寸不一的院子用带门连接墙串成一片 + 窄巷 + 假山
                             → 卡门、绕后、被堵死
    Ｂ 斯多亚长廊 corridor   线性：一条**蛇形**主廊（来回折返）+ 梳齿支廊 + 非等距柱列
                             → 横穿必须来回走，视线被切成一段一段
    Ｃ 塔耳塔洛斯 cavern     有机：噪声岩体 + 蜿蜒洞道 + 大石柱   → 没有一条长直边
    Ｄ 爱琴水榭 wateryard  分割：不规则湖 + 三座桥 + 池心亭      → 桥是唯一咽喉

**确定性**：所有"随机"都是 (坐标, 盐) 的哈希，重跑逐字节一致，不依赖种子文件。
"""
from __future__ import annotations

import math
from collections import deque

# 840×544 格 @32px = 26880×17408 px。2026-11-18 第二轮扩图：为了在正中塞下
# 第五区「奥林匹斯圣库」，四块地块各向外平移 120 格，中间留出 190×144 格的天井。
COLS, ROWS, GRID = 840, 544, 32
FLOOR, WALL, PAVED, VOID = 0, 1, 2, 3

# 分区（设计 11）。前 6 个字段与旧版一致：id / 名字 / col / row / cols / rows。
# 这里的矩形**只是包围盒**（大地图标签、zoneRect、粗筛），真实形状在 AREA 里，
# 逐格归属由 `build_land()` 光栅化成 `zone` 表导出。
#
# 第五区 `vault`（奥林匹斯圣库）在正中：四块地块各平移 120 格让出来的天井里，
# **只有**四条走廊分别从四区通进来 —— 它是全图唯一的高价值战利品区。
# 分区 id 改名（2026-11-28 希腊化）后，**哈希盐仍用旧 id**，保证地形与实体点位逐格不变。
SALT_IDS = ('court', 'corridor', 'cavern', 'wateryard', 'vault')

ZONES = [
    ('agora', '阿戈拉圣院', 36, 24, 286, 190),
    ('stoa', '斯多亚长廊', 516, 30, 307, 194),
    ('tartarus', '塔耳塔洛斯', 520, 370, 302, 174),
    ('aegean', '爱琴水榭', 36, 368, 291, 172),
    ('olympus', '奥林匹斯圣库', 350, 244, 140, 102),
]
ZONE_INDEX = {z[0]: i for i, z in enumerate(ZONES)}

# 每区的地块 = **手工多边形轮廓**（扫描线填充 + 边界噪声抖动 ±8 格）。
# 为什么不用矩形并集：矩形再怎么拼，看过去仍是"圆角方块"；多边形才能做出
# 半岛、凹湾、斜切角 —— 也就是用户要的"现实里的地块边角不会那么整齐"。
# 四块地块是**四套独立的剪影语言**（2026-11-29 美术重做），不是同一套多边形
# 平移 / 镜像出来：阿戈拉是「北台阶 + 东长岬 + 南深湾」，斯多亚是「西锯齿收腰 +
# 东南方台」，塔耳塔洛斯是「北裂谷 + 南碎舌」，爱琴是「西大凹湾 + 东北细臂 +
# 斜切南岸」。包围盒、区内建筑坐标与走廊端点保持原样，只改边缘形状。
OUTLINE = {
    'agora': [
        (34, 70), (56, 36), (102, 22), (150, 36), (186, 20), (238, 32),
        (270, 20), (302, 44), (316, 74), (342, 102), (324, 128), (312, 138),
        (320, 158), (288, 180), (252, 176), (234, 162), (208, 168), (186, 198),
        (152, 186), (116, 206), (76, 188), (50, 168), (30, 130), (46, 96),
    ],
    'stoa': [
        (516, 40), (560, 26), (620, 34), (680, 24), (740, 32), (792, 48), (822, 82),
        (808, 112), (824, 148), (790, 174), (818, 200), (780, 220),
        (730, 220), (716, 208), (664, 226), (612, 206), (564, 220), (520, 194),
        (538, 162), (516, 138), (540, 106), (518, 72),
    ],
    'tartarus': [
        (520, 388), (556, 368), (592, 382), (616, 366), (642, 408), (668, 388),
        (704, 368), (748, 382), (792, 370), (822, 404), (810, 440), (824, 474),
        (806, 512), (762, 524), (730, 506), (692, 534), (652, 514), (612, 538),
        (572, 512), (538, 524), (520, 486), (540, 456), (518, 424),
    ],
    'aegean': [
        (36, 388), (74, 368), (128, 376), (176, 364), (224, 378), (268, 366),
        (306, 390), (336, 376), (326, 426), (306, 452), (324, 486), (296, 522),
        (250, 536), (206, 516), (160, 542), (112, 520), (68, 538), (38, 508),
        (78, 478), (60, 448), (52, 418),
    ],
    # 奥林匹斯圣库：140×102 的不规则地块，四角各缺一块（四条走廊从缺角进来）。
    'olympus': [
        (356, 268), (372, 250), (404, 246), (432, 252), (462, 244), (484, 258),
        (490, 286), (482, 310), (488, 332), (470, 344), (440, 338), (414, 346),
        (388, 338), (362, 336), (350, 314), (356, 292),
    ],
}

# 区之间的走廊：(区 A, 区 B, 折线, 宽度)。每条都要落进两端的区里、中段穿过 VOID 带。
# `verify()` 校验「每对相邻区 ≥2 条（通往奥林匹斯圣库的 ≥1 条）」。
#
# 2026-11-18 第二轮：四区各外移 120 格，走廊坐标整批重算；新增四条
# 「区 ↔ 奥林匹斯圣库」的支线，全部从**区角**贴着天井边缘进入，不与区际走廊交叉
# （交叉会让两条路并成一个口子，"每对相邻区 2 条"就数不准了）。
CORRIDORS = [
    # 环形动线：阿戈拉圣院 → 斯多亚长廊 → 塔耳塔洛斯 → 爱琴水榭 → 阿戈拉圣院，每对 2 条
    ('agora', 'stoa', [(300, 70), (400, 60), (520, 72)], 7),
    ('agora', 'stoa', [(270, 160), (390, 178), (520, 168)], 7),
    ('stoa', 'tartarus', [(780, 200), (812, 280), (780, 380)], 7),
    ('stoa', 'tartarus', [(620, 205), (600, 290), (620, 375)], 7),
    ('tartarus', 'aegean', [(540, 510), (430, 520), (320, 500)], 7),
    ('tartarus', 'aegean', [(540, 420), (430, 430), (320, 420)], 7),
    ('aegean', 'agora', [(150, 380), (120, 290), (150, 200)], 7),
    ('aegean', 'agora', [(260, 378), (290, 290), (260, 200)], 7),
    # 支线：四个区各一条通往正中奥林匹斯圣库（高价值区必须有路，但不能是大道）
    ('agora', 'olympus', [(230, 185), (300, 230), (360, 265)], 6),
    ('stoa', 'olympus', [(540, 190), (500, 220), (470, 270)], 6),
    ('tartarus', 'olympus', [(540, 390), (500, 370), (470, 330)], 6),
    ('aegean', 'olympus', [(330, 380), (340, 360), (360, 330)], 6),
]

# ------------------------------------------------------------------ 哈希 / 噪声
#
# 64×64 的噪声表：vnoise 不再每次算 4 次哈希，大图（320k 格）生成时间从 ~8s 降到 ~2s。
_NOISE = None


def _h01(*parts) -> float:
    x = 0x811C9DC5
    for p in parts:
        if isinstance(p, str):
            for ch in p:
                x = ((x ^ ord(ch)) * 16777619) & 0xFFFFFFFF
        else:
            v = int(p) & 0xFFFFFFFF
            for _ in range(4):
                x = ((x ^ (v & 0xFF)) * 16777619) & 0xFFFFFFFF
                v >>= 8
    return x / 4294967296.0


def _noise_table():
    global _NOISE
    if _NOISE is None:
        _NOISE = [[_h01('n', i, j) for j in range(64)] for i in range(64)]
    return _NOISE


def vnoise(x: float, y: float, salt: int = 0) -> float:
    """值噪声（双线性 + smoothstep）。salt 换表偏移，避免各区纹理撞脸。"""
    tab = _noise_table()
    xi = math.floor(x)
    yi = math.floor(y)
    fx = x - xi
    fy = y - yi
    ox = (salt * 17) & 63
    oy = (salt * 31) & 63
    x0 = (xi + ox) & 63
    y0 = (yi + oy) & 63
    x1 = (x0 + 1) & 63
    y1 = (y0 + 1) & 63
    u = fx * fx * (3 - 2 * fx)
    v = fy * fy * (3 - 2 * fy)
    a = tab[x0][y0] * (1 - u) + tab[x1][y0] * u
    b = tab[x0][y1] * (1 - u) + tab[x1][y1] * u
    return a * (1 - v) + b * v


def fbm(x: float, y: float, salt: int = 0) -> float:
    """两层值噪声，归一化到 ~0..1（均值 0.5）。"""
    total = vnoise(x, y, salt) * 0.62
    total += vnoise(x * 2.07, y * 2.07, salt + 11) * 0.28
    return total / 0.90


# ------------------------------------------------------------------ 画布
class Canvas:
    """地形 + 地块 + 分区归属。四个表各自独立：

    - `t`    地形值（0 地 / 1 墙 / 2 铺装 / 3 虚空）—— 运行时的碰撞权威
    - `land` 地块（1 = 这块地在建筑群范围内，0 = 崖 / 深林）
    - `zone` 分区下标（-1 = 还没定）
    - `road` 通路（走廊 / 桥 / 甬道）。后画的岩体与水面**不许盖住它** ——
             B→C 的走廊曾经被塔耳塔洛斯的噪声岩体重填成墙，图上是一条走不通的虚线。
    """

    __slots__ = ('t', 'land', 'zone', 'road')

    def __init__(self) -> None:
        self.t = [[VOID] * COLS for _ in range(ROWS)]
        self.land = [[0] * COLS for _ in range(ROWS)]
        self.zone = [[-1] * COLS for _ in range(ROWS)]
        self.road = [[0] * COLS for _ in range(ROWS)]

    def inside(self, c: int, r: int) -> bool:
        return 0 <= c < COLS and 0 <= r < ROWS

    def set(self, c: int, r: int, value: int) -> None:
        if self.inside(c, r):
            self.t[r][c] = value

    def wall(self, c: int, r: int) -> None:
        """只在有地、且不是通路的地方砌墙。

        地块边界把墙裁掉（不会伸进虚空），`road` 把墙挡开（走廊 / 桥 / 甬道
        不会被后画的院墙、假山、岩体堵死）。
        """
        if self.inside(c, r) and self.land[r][c] and not self.road[r][c]:
            self.t[r][c] = WALL

    def floor(self, c: int, r: int, value: int = FLOOR) -> None:
        if self.inside(c, r) and self.land[r][c]:
            self.t[r][c] = value

    def fill(self, c0: int, r0: int, c1: int, r1: int, value: int) -> None:
        for r in range(max(0, r0), min(ROWS - 1, r1) + 1):
            for c in range(max(0, c0), min(COLS - 1, c1) + 1):
                self.set(c, r, value)


# ------------------------------------------------------------------ 地块
def _scanline_fill(g: Canvas, poly, index: int, wobble: float = 8.0, scale: float = 34.0) -> None:
    """多边形扫描线填充 + 边界抖动。

    每行求多边形与水平线的交点，排序后成对填区间 —— 凹多边形（本项目全是凹的）
    也正确。两侧边界各加一个 ±`wobble` 的低频噪声，于是边是弯的、有缺口和半岛。
    """
    edges = [(poly[i], poly[(i + 1) % len(poly)]) for i in range(len(poly))]
    ys = [p[1] for p in poly]
    r0 = max(0, int(min(ys)) - 2)
    r1 = min(ROWS - 1, int(max(ys)) + 2)
    for r in range(r0, r1 + 1):
        xs = []
        for (x0, y0), (x1, y1) in edges:
            if (y0 <= r < y1) or (y1 <= r < y0):
                t = (r - y0) / (y1 - y0)
                xs.append(x0 + t * (x1 - x0))
        if len(xs) < 2:
            continue
        xs.sort()
        for i in range(0, len(xs) - 1, 2):
            a = xs[i]
            b = xs[i + 1]
            # 左右边界各抖一下：同一行内部用连续噪声，行与行之间也连续。
            a += (fbm(r / scale, 11.0, index * 13) - 0.5) * 2.0 * wobble
            b += (fbm(r / scale, 29.0, index * 13) - 0.5) * 2.0 * wobble
            for c in range(max(0, int(round(a))), min(COLS - 1, int(round(b))) + 1):
                g.land[r][c] = 1
                g.zone[r][c] = index
                g.t[r][c] = FLOOR


def build_land(g: Canvas) -> None:
    """把每区的地块写进 land / zone，其余保持 VOID。"""
    for zone_id, index in ZONE_INDEX.items():
        _scanline_fill(g, OUTLINE[zone_id], index)


# ------------------------------------------------------------------ 走廊
def _sweep(points, width, salt, visit, width_jitter=1.6, bend=0.0, min_rr=0.0):
    """沿折线做圆形扫掠，每步回调 visit(c, r)。

    `width_jitter` / `bend` / `min_rr` 只给区际走廊用（2026-11-29）：路要有宽有窄、
    不能笔直、且最窄仍走得过去。`carve_path`（桥 / 主廊 / 库房门洞）不传这三个
    参数，行为与改动前完全一致。
    """
    radius = width / 2.0
    for i in range(len(points) - 1):
        x0, y0 = points[i]
        x1, y1 = points[i + 1]
        seg = max(1.0, math.hypot(x1 - x0, y1 - y0))
        steps = int(seg * 2)
        # 单位法向：垂直偏移只在段中间生效，两个端点不动，走廊口不会被挪走。
        nx, ny = -(y1 - y0), (x1 - x0)
        nlen = math.hypot(nx, ny) or 1.0
        nx, ny = nx / nlen, ny / nlen
        for s in range(steps + 1):
            t = s / steps
            cx = x0 + (x1 - x0) * t
            cy = y0 + (y1 - y0) * t
            if bend:
                off = math.sin(t * math.pi) * bend * (fbm(cx * 0.13, cy * 0.13, salt + 41) - 0.5) * 2
                cx += nx * off
                cy += ny * off
            rr = radius + (fbm(cx * 0.55, cy * 0.55, salt) - 0.5) * width_jitter
            if width_jitter > 1.6:
                # 低频调制：整段路一起变宽 / 变窄，而不是逐格锯齿。
                rr += (fbm(cx * 0.06, cy * 0.06, salt + 7) - 0.5) * 3.0
            if min_rr:
                rr = max(min_rr, rr)
            R = int(rr) + 1
            for dy in range(-R, R + 1):
                for dx in range(-R, R + 1):
                    if dx * dx + dy * dy > rr * rr:
                        continue
                    visit(int(round(cx)) + dx, int(round(cy)) + dy)


def carve_path(g: Canvas, points, width: int, value: int = FLOOR,
               force: bool = False) -> None:
    """挖一条走廊。

    `force=False`：只把 VOID / 地面改成 `value`，不铲平已有的墙（走廊穿过院内时
    不会把院墙一起推掉）。
    `force=True`：**填满再挖**模式 —— 先铺一片岩体、再用它挖出廊道（斯多亚长廊就这么做）。
    两种情况都打 `road` 标记，保护它不被后续的岩体 / 水面覆盖。
    """
    def visit(c, r):
        if not g.inside(c, r):
            return
        g.land[r][c] = 1
        if force or g.t[r][c] in (VOID, FLOOR, PAVED):
            g.t[r][c] = value
        g.road[r][c] = 1
    _sweep(points, width, 3, visit)


def _zone_main_block(g: Canvas, zi: int) -> set[tuple[int, int]]:
    """本区可走格里的**最大连通块**（4 邻接，和运行时判定一致）。

    走廊端点必须落在这块上。落在别处时，走廊会停在一小撮被墙围住的坑里：
    图上看着"路画到了"，人走过去却是死路 —— 2026-11-18 右上↔右下不连通
    就是这么来的（斯多亚长廊整区填满墙，走廊端点正好在墙里）。
    """
    walk = (FLOOR, PAVED)
    cells = {(c, r) for r in range(ROWS) for c in range(COLS)
             if g.zone[r][c] == zi and g.t[r][c] in walk}
    best: set[tuple[int, int]] = set()
    seen: set[tuple[int, int]] = set()
    for start in cells:
        if start in seen:
            continue
        comp = {start}
        q = deque([start])
        seen.add(start)
        while q:
            c, r = q.popleft()
            for dc, dr in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                n = (c + dc, r + dr)
                if n in cells and n not in comp:
                    comp.add(n)
                    seen.add(n)
                    q.append(n)
        if len(comp) > len(best):
            best = comp
    return best


def _snap_into(block: set[tuple[int, int]], p: tuple[int, int],
               radius: int = 48) -> tuple[int, int]:
    """把走廊端点吸附到 `block` 里离它最近的格子（限制半径，别把走廊拉进区中心）。"""
    if p in block:
        return p
    best = None
    best_d = None
    for d in range(1, radius + 1):
        for dr in range(-d, d + 1):
            for dc in range(-d, d + 1):
                if max(abs(dc), abs(dr)) != d:
                    continue
                q = (p[0] + dc, p[1] + dr)
                if q not in block:
                    continue
                dd = dc * dc + dr * dr
                if best_d is None or dd < best_d:
                    best_d = dd
                    best = q
        if best is not None:
            return best
    return p


def build_corridors(g: Canvas) -> None:
    """走廊的地形 + 分区归属。

    分区按「到两个端点的距离」分半 —— 分界线是两端点的**垂直平分线**，
    垂直于走廊走向。这样一条走廊在 `zoneChannels()` 里正好算一段过渡。
    已经属于某个区的格子（走廊伸进区里的那截）保留原分区。
    """
    blocks: dict[int, set[tuple[int, int]]] = {}
    for a, b, points, width in CORRIDORS:
        ia, ib = ZONE_INDEX[a], ZONE_INDEX[b]
        if ia not in blocks:
            blocks[ia] = _zone_main_block(g, ia)
        if ib not in blocks:
            blocks[ib] = _zone_main_block(g, ib)
        # 端点吸附进区内主连通块：不然走廊会停在墙里的一小块空地上。
        pts = [_snap_into(blocks[ia], points[0])] + list(points[1:-1]) \
            + [_snap_into(blocks[ib], points[-1])]
        ax, ay = pts[0]
        bx, by = pts[-1]
        fresh: list[tuple[int, int]] = []

        def visit(c, r, fresh=fresh):
            if not g.inside(c, r):
                return
            if not g.land[r][c]:
                fresh.append((c, r))
            g.land[r][c] = 1
            # 走廊**强制**挖通：它撞上院墙的地方就是门洞。第一版只改 VOID/地面，
            # 结果走廊撞在院墙上就停住 —— A↔D 的两条通道全是断头（不可达 6k 格）。
            g.t[r][c] = FLOOR
            g.road[r][c] = 1
        # 区际走廊：宽窄起伏 + 中段横向弯曲，最窄仍保 4 格可走。
        _sweep(pts, width, 3, visit, width_jitter=5.0, bend=7.0, min_rr=2.0)
        # 路上建筑 / 阻挡：贴走廊一侧放 2×2 岩体，玩家从另一侧绕。
        # 只放中段（t 0.22~0.76），出入口保持畅通。g.wall() 会跳过 road 格，
        # 所以这里直接写 g.t。
        segs = []
        total = 0.0
        for i in range(len(pts) - 1):
            d = math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1])
            segs.append((pts[i], pts[i + 1], d))
            total += d
        for k in range(4):
            want = total * (0.22 + 0.18 * k)
            acc = 0.0
            for pa, pb, d in segs:
                if acc + d < want:
                    acc += d
                    continue
                t = (want - acc) / max(1.0, d)
                cx = pa[0] + (pb[0] - pa[0]) * t
                cy = pa[1] + (pb[1] - pa[1]) * t
                nx, ny = -(pb[1] - pa[1]), (pb[0] - pa[0])
                nlen = math.hypot(nx, ny) or 1.0
                side = 1 if _h01('roadblock', a, b, k, 'side') > 0.5 else -1
                off = side * max(2.0, width / 2 - 1)
                px = cx + nx / nlen * off
                py = cy + ny / nlen * off
                for dy in range(-1, 1):
                    for dx in range(-1, 1):
                        cc, rr = int(round(px)) + dx, int(round(py)) + dy
                        if g.inside(cc, rr) and g.land[rr][cc] and g.road[rr][cc]:
                            g.t[rr][cc] = WALL
                break
        for c, r in fresh:
            da = (c - ax) ** 2 + (r - ay) ** 2
            db = (c - bx) ** 2 + (r - by) ** 2
            if g.zone[r][c] < 0:
                g.zone[r][c] = ia if da <= db else ib


def fill_unclaimed(g: Canvas) -> None:
    """还没归属的陆地格（区的形状缝隙、走廊漏网）归最近的区。"""
    q = deque()
    for r in range(ROWS):
        for c in range(COLS):
            if g.land[r][c] and g.zone[r][c] >= 0:
                q.append((c, r))
    while q:
        c, r = q.popleft()
        z = g.zone[r][c]
        for dc, dr in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            nc, nr = c + dc, r + dr
            if not g.inside(nc, nr) or not g.land[nr][nc] or g.zone[nr][nc] >= 0:
                continue
            g.zone[nr][nc] = z
            q.append((nc, nr))


# ------------------------------------------------------------------ 通用零件
def ragged_h(g: Canvas, c0: int, c1: int, row: int, thick: int, salt: str,
             seg: int = 7, jitter: int = 1, gap: tuple[int, int] | None = None) -> None:
    """一条**手砌感**的横墙：每 5–9 格换一次基线偏移，不出现 CAD 直线。"""
    c = c0
    k = 0
    while c <= c1:
        ln = seg + int(_h01(salt, 'len', k) * 3)
        off = int(_h01(salt, 'off', k) * (2 * jitter + 1)) - jitter
        for cc in range(c, min(c + ln, c1 + 1)):
            if gap is not None and gap[0] <= cc <= gap[1]:
                continue
            for t in range(thick):
                g.wall(cc, row + off + t)
        c += ln
        k += 1


def ragged_v(g: Canvas, r0: int, r1: int, col: int, thick: int, salt: str,
             seg: int = 7, jitter: int = 1, gap: tuple[int, int] | None = None) -> None:
    r = r0
    k = 0
    while r <= r1:
        ln = seg + int(_h01(salt, 'len', k) * 3)
        off = int(_h01(salt, 'off', k) * (2 * jitter + 1)) - jitter
        for rr in range(r, min(r + ln, r1 + 1)):
            if gap is not None and gap[0] <= rr <= gap[1]:
                continue
            for t in range(thick):
                g.wall(col + off + t, rr)
        r += ln
        k += 1


def slanted_wall(g: Canvas, x0: int, y0: int, x1: int, y1: int, thick: int,
                 salt: str, gaps=()) -> None:
    """阶梯斜墙。以网格为单位斜着走，读起来是"顺着地势砌的墙"，不是 CAD 直线。

    `gaps` 是 `t` 区间（0..1），落在里面的段留门洞。
    """
    n = int(max(abs(x1 - x0), abs(y1 - y0)))
    for i in range(n + 1):
        t = i / max(1, n)
        if any(a <= t <= b for a, b in gaps):
            continue
        cx = int(round(x0 + (x1 - x0) * t))
        cy = int(round(y0 + (y1 - y0) * t))
        wob = 1 if _h01(salt, i) < 0.25 else 0
        for d in range(thick + wob):
            g.wall(cx, cy + d)


def rock(g: Canvas, c: int, r: int, rad: float, salt: str = 'rock') -> None:
    """一块假山 / 石柱：圆形 + 噪声，边缘不规则。"""
    R = int(rad) + 2
    for dy in range(-R, R + 1):
        for dx in range(-R, R + 1):
            d = math.hypot(dx, dy)
            rr = rad + (fbm((c + dx) * 0.7, (r + dy) * 0.7, 5) - 0.5) * 2.2
            if d <= rr:
                g.wall(c + dx, r + dy)


# ------------------------------------------------------------------ Ａ 阿戈拉圣院
# (c0, r0, w, h)：16 个院子。**四行，但行高不同、列宽差 3 倍、行首错位** ——
# 等列等距的"九宫格"是用户点名的问题，这里刻意让每行起点 38/44/46 不齐、
# 列宽从 26 到 86 不等，院子之间留 8–16 格巷子。
COURTS = [
    # 行 1（y 26–72）
    (44, 32, 44, 34), (94, 26, 72, 42), (174, 36, 40, 30), (222, 26, 86, 46),
    # 行 2（y 82–140）行首左移 6 格
    (38, 82, 64, 30), (110, 82, 42, 54), (158, 86, 56, 28), (222, 86, 46, 30),
    (276, 84, 36, 56),
    # 行 3（y 148–178）
    (44, 148, 36, 30), (88, 148, 70, 30), (166, 148, 44, 26), (218, 148, 62, 30),
    # 行 4（y 184–206）贴南边的一排矮院
    (46, 184, 56, 22), (108, 184, 68, 22), (184, 184, 78, 22),
]

# 院子之间的连接墙：把 11 个院子串成**一片建筑群**（而不是散落在空地上）。
# (x0, y0, x1, y1, 门洞 t 区间) —— 斜着连，别连成正交网格。
LINKS = [
    (96, 52, 108, 52, [(0.45, 0.75)]),
    (170, 58, 184, 56, [(0.2, 0.5)]),
    (236, 70, 252, 66, [(0.5, 0.8)]),
    (96, 120, 110, 118, [(0.1, 0.45)]),
    (180, 120, 196, 116, [(0.55, 0.9)]),
    (72, 76, 68, 92, [(0.3, 0.7)]),
    (232, 132, 232, 146, [(0.1, 0.5)]),
    (258, 92, 268, 96, [(0.4, 0.8)]),
    (118, 158, 132, 156, [(0.3, 0.7)]),
    (182, 176, 200, 170, [(0.2, 0.6)]),
    (140, 70, 140, 96, [(0.4, 0.8)]),
    (242, 78, 250, 90, []),
]


def build_court(g: Canvas) -> None:
    """院子 = 2–3 格厚的院墙环 + 1 个门洞 + 院内铺装；再用连接墙串成一片。"""
    for k, (c0, r0, w, h) in enumerate(COURTS):
        c1, r1 = c0 + w, r0 + h
        thick = 2 + (k % 2)
        sides = ['n', 's', 'w', 'e']
        door_side = sides[int(_h01('court', k, 'side') * 4) % 4]
        # **相对的两条边各开一个门**：单门院子一旦门被家具/院墙错位堵住，
        # 整座院子就变成封闭盒子（第一版有 4.6k 格不可达，就是这么来的）；
        # 而且单门在搜打撤里等于一个必死走廊，本区要的是"绕后"。
        door_sides = {door_side, sides[(sides.index(door_side) + 2) % 4]}
        door_pos = 0.25 + _h01('court', k, 'pos') * 0.5
        span_h = (c0 + 2, c1 - 2)
        span_v = (r0 + 2, r1 - 2)

        def gap_for(side: str, span: tuple[int, int]) -> tuple[int, int] | None:
            if side not in door_sides:
                return None
            a = int(span[0] + (span[1] - span[0]) * door_pos) - 1
            return (a, a + 3)

        ragged_h(g, c0, c1, r0, thick, 'courtn%d' % k, seg=6, gap=gap_for('n', span_h))
        ragged_h(g, c0, c1, r1 - thick + 1, thick, 'courts%d' % k, seg=6, gap=gap_for('s', span_h))
        ragged_v(g, r0, r1, c0, thick, 'courtw%d' % k, seg=6, gap=gap_for('w', span_v))
        ragged_v(g, r0, r1, c1 - thick + 1, thick, 'courte%d' % k, seg=6, gap=gap_for('e', span_v))
        for r in range(r0 + thick, r1 - thick + 1):
            for c in range(c0 + thick, c1 - thick + 1):
                g.floor(c, r, PAVED)

        # 院内的家具（假山 / 老树 / 石桌）：**只放院内**，不放巷子里 ——
        # 巷子堵死一个点，整片院子就变成一个封闭盒子（第一版就是这样，
        # 出生点可达面积只有 14 格）。院内是玩家战斗的场地，摆东西正好切视线。
        for j in range(3):
            fx = c0 + 8 + int(_h01('yard', k, j, 'x') * max(1, w - 16))
            fy = r0 + 8 + int(_h01('yard', k, j, 'y') * max(1, h - 16))
            rock(g, fx, fy, 4.6 + _h01('yard', k, j, 'r') * 2.6, 'courtrock')

    for k, (x0, y0, x1, y1, gaps) in enumerate(LINKS):
        slanted_wall(g, x0, y0, x1, y1, 2, 'link%d' % k, gaps)

    # 几块巷口地标（小半径，只切视线不堵路）。
    for c, r, rad in ((100, 78, 4.5), (168, 138, 5.0), (300, 108, 4.0),
                      (70, 200, 4.0), (262, 76, 4.5)):
        rock(g, c, r, rad, 'courtrock')


# ------------------------------------------------------------------ Ｂ 斯多亚长廊
def build_gallery(g: Canvas) -> None:
    """**填满再挖**：整区先砌成实心建筑群，再抠出一条**蛇形**主廊 + 梳齿支廊。

    为什么这样：第一版是"空地上画几条墙带"，量出来 95% 可走 —— 那是广场，不是廊。
    填满之后墙上只剩廊道，横穿必须走完一整趟再折回来，这才是"斯多亚长廊"，
    也才是横穿时间的主要来源。
    """
    zi = ZONE_INDEX['stoa']
    for r in range(ROWS):
        for c in range(COLS):
            if g.zone[r][c] == zi and g.land[r][c] and not g.road[r][c]:
                g.t[r][c] = WALL

    main = [(530, 58), (806, 66), (806, 118), (536, 128), (536, 180), (804, 188), (804, 212)]
    carve_path(g, main, 19, PAVED, force=True)

    # 梳齿：从主廊**向外**伸的短死路（上层只向上、下层只向下、中层不超过层间距
    # 的一半）—— 齿一旦穿过层间墙，蛇形就被抄近路，横穿时间立刻掉一半。
    teeth = [
        (556, 62, 'n', 26), (594, 68, 'n', 38), (632, 72, 'n', 24),
        (672, 76, 'n', 34), (714, 80, 'n', 22), (756, 84, 'n', 30),
        (566, 136, 's', 26), (606, 142, 's', 34), (648, 146, 's', 22),
        (690, 152, 's', 30), (732, 156, 's', 24), (776, 160, 's', 26),
        (622, 126, 'n', 18), (724, 128, 's', 18), (672, 130, 'n', 16),
    ]
    for k, (c, r, up, ln) in enumerate(teeth):
        dy = -1 if up == 'n' else 1
        bend = int(_h01('tooth', k, 'bend') * 9) - 4
        pts = [(c, r), (c + bend, r + dy * ln * 0.55), (c - bend, r + dy * ln)]
        carve_path(g, pts, 8 + (k % 3), FLOOR, force=True)

    # 廊柱：贴主廊两侧的半柱（不占中间通道），位置全哈希 —— 不排成栅栏。
    for k in range(18):
        c = 538 + int(_h01('col', k, 'c') * 254)
        lane = (58, 124, 186)[int(_h01('col', k, 'lane') * 3)]
        off = -8 if _h01('col', k, 'side') < 0.5 else 8
        r = lane + off + int(_h01('col', k, 'dy') * 5) - 2
        size = 2 if _h01('col', k, 's') < 0.72 else 3
        for dr in range(size):
            for dc in range(size):
                g.wall(c + dc, r + dr)

    # 两间侧室：靠东段墙角，门朝主廊。
    for k, (c0, r0) in enumerate(((720, 34), (720, 140))):
        ragged_h(g, c0, c0 + 30, r0, 3, 'roomv%d' % k)
        ragged_h(g, c0, c0 + 30, r0 + 18, 3, 'roomw%d' % k)
        ragged_v(g, r0, r0 + 18, c0, 3, 'roomn%d' % k)
        ragged_v(g, r0, r0 + 18, c0 + 30, 3, 'roome%d' % k)
        for r in range(r0 + 3, r0 + 18):
            for c in range(c0 + 3, c0 + 30):
                g.floor(c, r, PAVED)
        carve_path(g, [(c0 + 14, r0 + 18), (c0 + 14, r0)], 4, FLOOR, force=True)


# ------------------------------------------------------------------ Ｃ 塔耳塔洛斯
def build_cavern(g: Canvas) -> None:
    """噪声岩体：`fbm > 阈值` 的地方是石头，剩下的天然是蜿蜒洞道。

    阈值从 0.56 往下试，直到主连通块占可走格 ≥ 80%。
    """
    zi = ZONE_INDEX['tartarus']
    cells = [(c, r) for r in range(ROWS) for c in range(COLS)
             if g.land[r][c] and g.zone[r][c] == zi]
    if not cells:
        return
    best = None
    for attempt, threshold in enumerate((0.56, 0.545, 0.53, 0.515, 0.50, 0.485)):
        for c, r in cells:
            if g.road[r][c]:
                continue        # 走廊不许被岩体重填（会变成走不通的虚线）
            g.t[r][c] = WALL if fbm(c / 15.0, r / 15.0, 21) > threshold else FLOOR
        for k in range(26):
            c = 530 + int(_h01('crock', attempt, k, 'c') * 280)
            r = 382 + int(_h01('crock', attempt, k, 'r') * 150)
            rock(g, c, r, 2.5 + _h01('crock', k, 'rad') * 4.5, 'cavernrock')
        ratio = _main_share(g, cells)
        if best is None or ratio > best[1]:
            best = (threshold, ratio)
        if ratio >= 0.80:
            return
    threshold = best[0]
    for c, r in cells:
        if g.road[r][c]:
            continue
        g.t[r][c] = WALL if fbm(c / 15.0, r / 15.0, 21) > threshold else FLOOR


def _main_share(g: Canvas, cells) -> float:
    """可走格里，最大连通块占比。"""
    walk = {(c, r) for c, r in cells if g.t[r][c] in (FLOOR, PAVED)}
    if not walk:
        return 0.0
    seen: set[tuple[int, int]] = set()
    best = 0
    for start in walk:
        if start in seen:
            continue
        comp = {start}
        q = deque([start])
        seen.add(start)
        while q:
            c, r = q.popleft()
            for dc, dr in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                n = (c + dc, r + dr)
                if n in walk and n not in comp:
                    comp.add(n)
                    seen.add(n)
                    q.append(n)
        best = max(best, len(comp))
    return best / len(walk)


# ------------------------------------------------------------------ Ｄ 爱琴水榭
def build_wateryard(g: Canvas) -> None:
    """不规则湖 + 三座桥 + 池心亭。桥是唯一近路，绕湖要多走 40–90 秒。"""
    zi = ZONE_INDEX['aegean']
    cx, cy, rx, ry = 160.0, 456.0, 104.0, 48.0
    for r in range(372, ROWS):
        for c in range(38, 330):
            if g.zone[r][c] != zi or not g.land[r][c] or g.road[r][c]:
                continue
            dx = (c - cx) / rx
            dy = (r - cy) / ry
            edge = dx * dx + dy * dy
            wobble = (fbm(c / 22.0, r / 22.0, 31) - 0.5) * 0.55
            if edge + wobble < 1.0:
                g.t[r][c] = VOID

    # 池心亭已撤（2026-11-29）：它把湖心 16×16 全砌成 WALL，而桥的
    # carve_path(force=False) 不铲已有墙，桥被这 256 格墙拦腰截断，
    # 左右两岸走不通。湖心保持 VOID，桥直接从水面铺过去。

    bridges = [
        ([(112, 398), (118, 442), (110, 518)], 5),
        ([(54, 460), (110, 442), (176, 464), (256, 446)], 5),
        ([(210, 406), (186, 442), (216, 504)], 5),
    ]
    for points, width in bridges:
        carve_path(g, points, width, PAVED)

    # 湖岸小院：三个，尺寸不同，门朝水。
    for k, (c0, r0, w, h) in enumerate(((44, 382, 28, 22), (238, 384, 32, 24), (44, 500, 30, 22))):
        ragged_h(g, c0, c0 + w, r0, 3, 'wy%d' % k)
        ragged_h(g, c0, c0 + w, r0 + h, 3, 'wyb%d' % k)
        ragged_v(g, r0, r0 + h, c0, 3, 'wyv%d' % k)
        ragged_v(g, r0, r0 + h, c0 + w, 3, 'wyv2%d' % k)
        for r in range(r0 + 3, r0 + h):
            for c in range(c0 + 3, c0 + w):
                g.floor(c, r, PAVED)
        dc = c0 + w if c0 < 140 else c0
        east = c0 < 140
        for r in range(r0 + 9, r0 + 13):
            # 门洞 3 格 + 向外 4 格：ragged_v 的抖动会把 3 格墙涨到 4 格，
            # 只挖 3 格会被多出来的那一格堵死（最下角小院实测 545 格孤岛）。
            span = range(dc, dc + 7) if east else range(dc - 4, dc + 3)
            for c in span:
                if g.inside(c, r) and g.land[r][c] and not g.road[r][c]:
                    g.t[r][c] = FLOOR

    # 湖里的碎岛：给"水面不空"的读法，不可达也没关系。
    for k in range(11):
        c = 60 + int(_h01('islet', k, 'c') * 200)
        r = 408 + int(_h01('islet', k, 'r') * 100)
        for dy in range(-2, 3):
            for dx in range(-3, 4):
                cc, rr = c + dx, r + dy
                if math.hypot(dx / 3.0, dy / 2.0) <= 1.0 and g.inside(cc, rr):
                    if g.t[rr][cc] == VOID and not g.road[rr][cc]:
                        g.t[rr][cc] = WALL


# ------------------------------------------------------------------ Ｅ 奥林匹斯圣库
# 正中的第五区：**全图唯一的高价值战利品区**。地形语言是"库房"——
# 整区先砌成实心建筑群，再挖出 9 间大小不一的库房，房与房之间只靠 3 格宽的门洞
# 相连，房内再摆货架。所以这里的交战永远是"推门 → 两三只怪贴脸"，
# 和四区那种开阔院子完全两种压力（这也是"高价值"的代价）。
VAULT_ROOMS = [
    (354, 248, 396, 274), (400, 248, 440, 274), (444, 248, 486, 274),
    (354, 278, 396, 316), (400, 278, 440, 316), (444, 278, 486, 316),
    (354, 320, 396, 342), (400, 320, 440, 342), (444, 320, 486, 342),
]
# 每道门洞都是 3 格宽的一条短扫掠：(起点, 终点)。
VAULT_DOORS = [
    ((394, 261), (403, 261)), ((438, 261), (447, 261)),
    ((394, 297), (403, 297)), ((438, 297), (447, 297)),
    ((394, 331), (403, 331)), ((438, 331), (447, 331)),
    ((375, 272), (375, 281)), ((420, 272), (420, 281)), ((465, 272), (465, 281)),
    ((375, 314), (375, 323)), ((420, 314), (420, 323)), ((465, 314), (465, 323)),
]


def build_vault(g: Canvas) -> None:
    """库房群：整区填实 → 挖 9 间房 → 每间配 2–3 个门洞 → 房内摆货架。"""
    zi = ZONE_INDEX['olympus']
    for r in range(ROWS):
        for c in range(COLS):
            if g.zone[r][c] == zi and g.land[r][c] and not g.road[r][c]:
                g.t[r][c] = WALL

    for c0, r0, c1, r1 in VAULT_ROOMS:
        for r in range(r0 + 3, r1 - 2):
            for c in range(c0 + 3, c1 - 2):
                g.floor(c, r, PAVED)

    for a, b in VAULT_DOORS:
        carve_path(g, [a, b], 4, PAVED, force=True)

    # 房内货架：2 格厚的长条，横竖混排 —— 每一排都切断一次视线，
    # 没有"一眼看穿整间库房"的机会。
    for k in range(13):
        c = 360 + int(_h01('shelf', k, 'c') * 116)
        r = 254 + int(_h01('shelf', k, 'r') * 78)
        ln = 5 + int(_h01('shelf', k, 'len') * 8)
        horiz = _h01('shelf', k, 'dir') < 0.5
        for i in range(ln):
            for t in range(2):
                if horiz:
                    g.wall(c + i, r + t)
                else:
                    g.wall(c + t, r + i)

    # 中央那间（R5）的石台：库房的视觉中心，也是唯一的高台。
    rock(g, 420, 297, 5.5, 'vaultrock')


# ------------------------------------------------------------------ 新增小房间
# 真·可碰撞的小房间（2026-11-29）：墙走 g.wall()，road 格受保护，不会堵主廊 /
# 走廊；房内 g.floor() 挖空，所以在「填满再挖」的长廊区也能开出侧室。
# 每间 2 格厚墙 + 四面 3 格门洞 + 房内铺装 + 2 个 2×2 石柱（真挡路、切视线）。
# 坐标挑各区腹地，避开出生点 / 走廊端点 / 湖面；olympus 已有 9 间库房，不重复加。
ROOMS = [
    # 出生点所在的 agora 不放新房：16 个既有院子已经由 V 层画成小房间；
    # 更重要的是任何地形改动都会重排 `_scatter` 的可走候选格，怪物点位会整体
    # 洗牌，出生点附近那只 200001 弓手可能消失（弹道 E2E 依赖它）。
    # stoa 廊侧室
    (596, 44, 24, 18), (690, 132, 26, 18), (556, 96, 20, 16),
    # tartarus 岩屋
    (596, 402, 24, 18), (700, 462, 26, 18), (560, 470, 20, 16),
    # aegean 水榭小屋（避开湖 x56-264 / y408-504）
    (270, 400, 20, 16), (272, 466, 20, 18), (206, 508, 22, 16),
]


def _dig_out(g: Canvas, c: int, r: int, dc: int, dr: int) -> None:
    """从门口向外挖引道，直到接到主廊(road)或原有可走地面，最多 20 格。

    没有它，开在「填满再挖」的实心墙区里的侧室会变成看得见进不去的孤岛。
    """
    for step in range(1, 21):
        cc, rr = c + dc * step, r + dr * step
        if not g.inside(cc, rr) or not g.land[rr][cc]:
            return
        if g.road[rr][cc] or g.t[rr][cc] in (FLOOR, PAVED):
            return
        g.floor(cc, rr, PAVED)


def build_rooms(g: Canvas) -> None:
    """新增可碰撞小房间：先挖空房内，再砌墙，最后四面开门并向外挖通。"""
    for c0, r0, w, h in ROOMS:
        c1, r1 = c0 + w, r0 + h
        thick = 2
        # 房内铺装（g.floor 只在 land 内生效，不会把崖 / 虚空改成地面）
        for r in range(r0 + thick, r1 - thick):
            for c in range(c0 + thick, c1 - thick):
                g.floor(c, r, PAVED)
        # 四周 2 格厚墙
        for c in range(c0, c1):
            for t in range(thick):
                g.wall(c, r0 + t)
                g.wall(c, r1 - 1 - t)
        for r in range(r0, r1):
            for t in range(thick):
                g.wall(c0 + t, r)
                g.wall(c1 - 1 - t, r)
        # 四面各开一个 3 格门洞，并向外挖 4 格短通道保证连通
        mc, mr = c0 + w // 2, r0 + h // 2
        for d in (-1, 0, 1):
            for t in range(thick):
                g.floor(mc + d, r0 + t, PAVED)
                g.floor(mc + d, r1 - 1 - t, PAVED)
                g.floor(c0 + t, mr + d, PAVED)
                g.floor(c1 - 1 - t, mr + d, PAVED)
            _dig_out(g, mc + d, r0, 0, -1)
            _dig_out(g, mc + d, r1 - 1, 0, 1)
            _dig_out(g, c0, mr + d, -1, 0)
            _dig_out(g, c1 - 1, mr + d, 1, 0)
        # 房内 2×2 石柱：真挡路，切视线
        for pc, pr in ((c0 + 5, r0 + 5), (c1 - 7, r1 - 7)):
            for dy in range(2):
                for dx in range(2):
                    g.wall(pc + dx, pr + dy)


# ------------------------------------------------------------------ 实体布点
SPAWN = (66, 48)
# 出生点周围不放怪的半径（曼哈顿格数）。36 格 ≈ 1150px ≈ 两个多屏幕宽，
# 比任何怪的感知半径都大：开局有一段时间可以看清地形，而不是先挨一刀。
SAFE_SPAWN_CELLS = 36


def _reachable(g: Canvas, start: tuple[int, int]) -> set[tuple[int, int]]:
    walk = (FLOOR, PAVED)
    seen = {start}
    q = deque([start])
    while q:
        c, r = q.popleft()
        for dc, dr in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            nc, nr = c + dc, r + dr
            n = (nc, nr)
            if n in seen or not (0 <= nc < COLS and 0 <= nr < ROWS):
                continue
            if g.t[nr][nc] not in walk:
                continue
            seen.add(n)
            q.append(n)
    return seen


def _open_cells(g: Canvas, zi: int, reach: set[tuple[int, int]]) -> list[tuple[int, int]]:
    """本区里"四周一圈都能站"且从出生点走得到的格子 —— 实体只往这些格上放。

    走廊（road）不撒实体：路是通行用的，怪 / 门 / 箱子摆上去既堵路，又会让
    走廊宽度变化牵动整张候选表、把怪物点位整体洗牌（2026-11-29 弹道 E2E 就这么
    红过一次）。
    """
    out = []
    for r in range(1, ROWS - 1):
        for c in range(1, COLS - 1):
            if g.zone[r][c] != zi or g.t[r][c] not in (FLOOR, PAVED):
                continue
            # 区际走廊（连接两个区的那段）不撒实体；区内主廊 / 桥 / 门洞的
            # road 仍算（stoa 是「填满再挖」，可走格几乎全在主廊上，全排掉
            # 会让那一区刷不满怪）。
            if g.road[r][c] and (c < 320 or c > 520 or r < 60 or r > 520):
                continue
            if (c, r) not in reach:
                continue
            if all(g.t[r + dr][c + dc] in (FLOOR, PAVED)
                   for dr, dc in ((1, 0), (-1, 0), (0, 1), (0, -1), (0, 0))):
                out.append((c, r))
    return out


def _scatter(g: Canvas, zi: int, count: int, gap: int, salt: str,
             taken: list[tuple[int, int]], reach: set[tuple[int, int]],
             hard_gap: int = 0) -> list[tuple[int, int]]:
    """确定性撒点：从"可站格"里按哈希挑，要求彼此间距 ≥ gap、离 taken 的已有实体
    ≥ hard_gap。挑不满就少放（宁可少一只怪，也不要把两只叠在一格里）。"""
    cells = _open_cells(g, zi, reach)
    if not cells:
        return []
    out: list[tuple[int, int]] = []
    for k in range(count * 260):
        if len(out) >= count:
            break
        idx = int(_h01(salt, k, 'p') * len(cells)) % len(cells)
        c, r = cells[idx]
        if any(abs(c - tc) + abs(r - tr) < gap for tc, tr in out):
            continue
        if any(abs(c - tc) + abs(r - tr) < hard_gap for tc, tr in taken):
            continue
        out.append((c, r))
    return out


# 每区的实体配额：(门, 怪, 可破坏物)。
# 四区刻意稀疏（单局 15 分钟只走 1–3 个区，铺满就变成割草）；奥林匹斯圣库是
# **全图唯一的高价值区**，密度按可走面积算是四区的 5–6 倍 —— 推一扇门就有
# 两三只贴脸，这是"值不值得进去"的赌注。
SPAWNS = {
    'agora': (5, 15, 15),
    'stoa': (5, 15, 15),
    'tartarus': (5, 15, 15),
    'aegean': (5, 15, 15),
    'olympus': (3, 20, 22),
}

# 出生候选点（LDtk 实体名沿用 `EventSite`）：**四个角区各 2 处，正中宝库不放**，
# 由 `layout()` 原样交给 `gen_arena_map.py` 写进 LDtk，不再用 `_scatter()` 撒。
# 这 8 格是按「到最近怪的距离 ≥ 那只怪的 `monster.xlsx::sense_radius` + 1200px」
# 选出来的（余量 1261–2824px），任意两点 ≥2817px，且四个 ±52px 微偏移都能站人。
# 手工坐标是布局的一部分：和 `SPAWN` / `ZONES` / `OUTLINE` 一样写在这里，
# 保证重跑生成链逐字节一致；`verify()` 另有一条 1800px 的保守下限守着。
SPAWN_SITES = {
    'agora': [(156, 202), (270, 200)],
    'stoa': [(800, 60), (710, 56)],
    'tartarus': [(716, 514), (820, 404)],
    'aegean': [(190, 520), (138, 452)],
}
SPAWN_SITE_MIN_MONSTER_PX = 1800


# ------------------------------------------------------------ 人工定点（2026-12-10 分布优化落地）
# 现网 .ldtk 里手工改过 / 编辑器里拖过的实体，以及本轮新增点位。HANDOFF 红线④：
# arena_layout.py 是唯一手写布局，gen_arena_map.py 重跑必须复现同一份，所以定点写在这里，
# 不能只改 .ldtk。顺序与 gen_arena_map.py 写 Entities 层的顺序一致。
MONSTER_ID_OVERRIDES = {
    (41, 72): '200002',
    (74, 172): '200003',
    (93, 158): '100003',
    (100, 396): '100004',
    (115, 395): '300004',
    (121, 36): '100003',
    (168, 125): '300001',
    (182, 81): '200002',
    (246, 136): '100003',
    (289, 45): '100004',
    (322, 247): '100004',
    (414, 291): '900001',
    (652, 454): '300003',
    (695, 142): '300002',
}

# 潮汐司钥：从左下区边角移到靠中间、离走廊 4 格 -> 8 格，且不进出生点安全圈。
# 右上簇打散（2026-12-12）：9 个自动撒点挤在 (695~748, 137~155)，移到斯多亚长廊
# **区内**蛇形主廊的三条横段（build_gallery 的 main，宽 19 格 PAVED），不是区际甬道。
# 走 MONSTER_MOVES 而不是改撒点规则：候选表一动会把全部 79 个自动撒点洗牌。
MONSTER_MOVES = [
    ((115, 395), (195, 412), '300004'),
    ((745, 153), (574, 59), '100001'),
    ((740, 155), (642, 67), '100001'),
    ((741, 146), (753, 111), '100001'),
    ((705, 143), (763, 120), '200001'),
    ((698, 137), (667, 123), '100002'),
    ((695, 142), (579, 126), '300002'),
    ((703, 148), (579, 181), '100002'),
    ((748, 145), (670, 184), '100001'),
    ((712, 138), (761, 187), '200001'),
]

# 人工定点（2026-12-12 分布定稿）：下面共 102 个坐标 = 原「四角区各 +10」40 个
# + 四角补密 41 个 + 区际甬道 21 个。全部避开 8 个出生点的 sense_radius + 1200px
# 门禁再留 200px 余量（实测距任一 EventSite ≥2200px）。甬道/主廊上的怪用定点表
# 落地，不动 _open_cells() 的撒点候选表，否则 79 个自动撒点会整体洗牌。
EXTRA_MONSTERS = [
    (45, 116, '100001', 3),
    (58, 130, '100002', 3),
    (65, 132, '100002', 1),
    (77, 142, '100001', 1),
    (100, 523, '100003', 1),
    (109, 382, '100002', 3),
    (114, 145, '100004', 1),
    (150, 77, '100002', 3),
    (165, 121, '200001', 1),
    (173, 79, '100002', 1),
    (179, 28, '200001', 2),
    (205, 382, '100001', 3),
    (225, 402, '100001', 3),
    (254, 415, '100002', 2),
    (258, 521, '200001', 2),
    (263, 412, '100001', 3),
    (278, 325, '200001', 2),
    (306, 494, '100001', 3),
    (324, 109, '100001', 2),
    (332, 368, '100001', 1),
    (424, 180, '100004', 1),
    (453, 64, '100001', 2),
    (524, 424, '100001', 2),
    (528, 475, '100001', 1),
    (569, 428, '100002', 1),
    (582, 486, '100003', 2),
    (583, 394, '100001', 3),
    (594, 32, '100001', 3),
    (609, 461, '200001', 2),
    (610, 314, '200001', 1),
    (621, 110, '100001', 2),
    (639, 405, '100001', 1),
    (652, 166, '100001', 1),
    (689, 160, '100002', 3),
    (702, 405, '100001', 3),
    (713, 440, '100002', 2),
    (560, 51, '100001', 1),
    (620, 60, '100001', 3),
    (774, 177, '200001', 2),
    (800, 255, '100001', 3),
    (44, 82, '200002', 1),
    (242, 65, '200001', 2),
    (144, 93, '200001', 3),
    (157, 57, '100003', 1),
    (95, 81, '100002', 2),
    (136, 41, '100002', 3),
    (116, 75, '100002', 1),
    (86, 78, '100004', 2),
    (104, 85, '100001', 3),
    (223, 135, '100001', 1),
    (218, 82, '100001', 2),
    (560, 100, '200001', 2),
    (694, 189, '200001', 3),
    (494, 179, '200001', 1),
    (612, 190, '100002', 2),
    (608, 243, '100002', 3),
    (597, 189, '100002', 1),
    (611, 132, '100002', 2),
    (539, 164, '100004', 3),
    (683, 140, '100001', 1),
    (681, 128, '100001', 2),
    (713, 407, '200001', 3),
    (615, 347, '200001', 1),
    (811, 294, '100003', 2),
    (547, 425, '100002', 3),
    (608, 301, '100002', 1),
    (644, 497, '100002', 2),
    (470, 427, '200003', 3),
    (798, 319, '100001', 1),
    (730, 411, '100001', 2),
    (786, 513, '100001', 3),
    (70, 390, '200001', 1),
    (79, 493, '200001', 2),
    (323, 494, '100003', 3),
    (283, 388, '100002', 1),
    (294, 456, '100002', 2),
    (265, 491, '100002', 3),
    (278, 405, '100004', 1),
    (186, 395, '100001', 2),
    (259, 399, '100001', 3),
    (259, 427, '100001', 1),
    (377, 62, '100001', 1),
    (443, 62, '100001', 2),
    (357, 173, '100003', 3),
    (432, 175, '200001', 1),
    (805, 262, '200001', 2),
    (803, 314, '100004', 3),
    (606, 264, '100002', 1),
    (604, 318, '100002', 2),
    (463, 517, '100001', 3),
    (397, 514, '100001', 1),
    (462, 425, '100003', 2),
    (400, 430, '200001', 3),
    (129, 317, '200001', 1),
    (128, 265, '100004', 2),
    (281, 316, '100002', 3),
    (283, 268, '100002', 1),
    (490, 237, '100001', 2),
    (510, 375, '100001', 3),
    (490, 357, '100003', 1),
    (339, 362, '200001', 2),
    (349, 347, '200001', 3),
]

# +52（四角补密，右上最多；狭小房间 / 道路尽头、优先怪群边缘）+18（出生点附近，仅木箱 / 铜箱）。
EXTRA_DESTRUCTIBLES = [
    ('crate', 184, 21),
    ('crate', 114, 28),
    ('crate', 169, 28),
    ('coffer', 598, 41),
    ('crate', 718, 55),
    ('reliquary', 40, 68),
    ('reliquary', 302, 69),
    ('coffer', 527, 69),
    ('reliquary', 257, 73),
    ('crate', 717, 77),
    ('reliquary', 40, 78),
    ('coffer', 712, 83),
    ('coffer', 250, 84),
    ('crate', 625, 106),
    ('reliquary', 618, 114),
    ('reliquary', 717, 147),
    ('coffer', 736, 147),
    ('reliquary', 688, 150),
    ('reliquary', 734, 154),
    ('coffer', 737, 160),
    ('coffer', 85, 162),
    ('reliquary', 730, 162),
    ('coffer', 82, 170),
    ('reliquary', 768, 174),
    ('crate', 727, 175),
    ('reliquary', 778, 175),
    ('crate', 69, 178),
    ('coffer', 735, 178),
    ('crate', 74, 183),
    ('coffer', 433, 184),
    ('coffer', 265, 185),
    ('crate', 270, 190),
    ('coffer', 158, 191),
    ('coffer', 180, 196),
    ('coffer', 147, 209),
    ('coffer', 503, 211),
    ('coffer', 278, 221),
    ('reliquary', 273, 331),
    ('reliquary', 337, 359),
    ('coffer', 343, 368),
    ('coffer', 607, 383),
    ('reliquary', 216, 405),
    ('reliquary', 691, 405),
    ('crate', 253, 408),
    ('coffer', 809, 408),
    ('reliquary', 204, 409),
    ('coffer', 213, 413),
    ('coffer', 819, 413),
    ('crate', 805, 420),
    ('coffer', 577, 421),
    ('coffer', 738, 423),
    ('coffer', 636, 442),
    ('crate', 645, 458),
    ('reliquary', 652, 460),
    ('coffer', 596, 470),
    ('crate', 659, 475),
    ('coffer', 588, 478),
    ('reliquary', 583, 482),
    ('reliquary', 784, 486),
    ('coffer', 206, 499),
    ('coffer', 724, 502),
    ('coffer', 732, 503),
    ('coffer', 727, 509),
    ('crate', 371, 512),
    ('crate', 416, 513),
    ('reliquary', 103, 514),
    ('coffer', 202, 515),
    ('coffer', 113, 518),
    ('crate', 106, 520),
    ('crate', 182, 528),


    # +100（2026-12-11 荒漠补密）：按「到最近箱的路径距离(4 邻接 BFS)最远」逐格
    # 贪心选点，只补四角区（宝库已最密不动；走廊 zoneGrid 为 '.'，import_map.py
    # 要求实体必须落在分区内，不能放）；品类沿用现有比例，出生候选点 20 格内
    # 不放舍利匣。点位写死在这里，保证重跑生成链逐字节复现。
    ('coffer', 604, 235),
    ('crate', 427, 435),
    ('reliquary', 816, 282),
    ('coffer', 68, 458),
    ('reliquary', 256, 444),
    ('coffer', 813, 105),
    ('crate', 122, 311),
    ('reliquary', 561, 370),
    ('coffer', 603, 139),
    ('coffer', 651, 142),
    ('crate', 153, 454),
    ('reliquary', 500, 503),
    ('coffer', 45, 111),
    ('reliquary', 156, 168),
    ('coffer', 44, 113),
    ('crate', 609, 310),
    ('reliquary', 493, 418),
    ('coffer', 359, 419),
    ('coffer', 268, 530),
    ('crate', 95, 111),
    ('reliquary', 651, 65),
    ('coffer', 345, 103),
    ('reliquary', 578, 190),
    ('coffer', 212, 166),
    ('crate', 76, 187),
    ('reliquary', 507, 373),
    ('coffer', 225, 31),
    ('coffer', 798, 229),
    ('crate', 294, 278),
    ('reliquary', 791, 330),
    ('coffer', 112, 375),
    ('reliquary', 663, 193),
    ('coffer', 363, 57),
    ('crate', 682, 113),
    ('reliquary', 558, 33),
    ('coffer', 262, 122),
    ('coffer', 562, 164),
    ('crate', 753, 111),
    ('reliquary', 527, 128),
    ('coffer', 260, 383),
    ('coffer', 797, 57),
    ('coffer', 134, 178),
    ('crate', 163, 30),
    ('reliquary', 129, 254),
    ('coffer', 204, 455),
    ('coffer', 148, 82),
    ('crate', 144, 351),
    ('reliquary', 305, 85),
    ('coffer', 813, 201),
    ('reliquary', 109, 125),
    ('coffer', 518, 412),
    ('crate', 118, 429),
    ('reliquary', 800, 442),
    ('coffer', 308, 392),
    ('coffer', 755, 410),
    ('crate', 788, 517),
    ('reliquary', 169, 87),
    ('coffer', 107, 24),
    ('reliquary', 280, 33),
    ('coffer', 625, 174),
    ('crate', 54, 36),
    ('reliquary', 204, 64),
    ('coffer', 760, 86),
    ('coffer', 246, 483),
    ('crate', 623, 498),
    ('reliquary', 187, 66),
    ('coffer', 272, 176),
    ('reliquary', 112, 132),
    ('coffer', 702, 469),
    ('crate', 458, 509),
    ('reliquary', 585, 134),
    ('coffer', 651, 134),
    ('coffer', 47, 156),
    ('crate', 55, 380),
    ('reliquary', 523, 475),
    ('coffer', 667, 505),
    ('reliquary', 574, 68),
    ('coffer', 786, 128),
    ('crate', 545, 160),
    ('reliquary', 327, 173),
    ('coffer', 93, 110),
    ('coffer', 233, 141),
    ('crate', 179, 151),
    ('reliquary', 108, 203),
    ('coffer', 118, 475),
    ('reliquary', 64, 83),
    ('coffer', 702, 169),
    ('crate', 563, 386),
    ('reliquary', 697, 529),
    ('coffer', 625, 44),
    ('coffer', 266, 114),
    ('crate', 311, 132),
    ('reliquary', 119, 150),
    ('coffer', 608, 277),
    ('reliquary', 395, 421),
    ('coffer', 683, 459),
    ('crate', 300, 512),
    ('reliquary', 667, 38),
    ('coffer', 70, 132),
    ('coffer', 607, 351),
]


def place_entities(g: Canvas, spawn):
    """门 / 怪 / 可破坏物按 `SPAWNS` 撒；出生候选点用 `SPAWN_SITES` 固定表。"""
    portals: list[tuple[int, int]] = []
    reach = _reachable(g, spawn)
    for zi, (zid, _name, *_bb) in enumerate(ZONES):
        portals += _scatter(g, zi, SPAWNS[zid][0], 42, 'portal%s' % SALT_IDS[zi],
                            [spawn], reach, hard_gap=60)

    # 出生点周围留一圈**安全落脚区**。以前怪离出生点只隔 7 格（曼哈顿 224px）——
    # 开局还没看清画面就有一只剑士贴身，"站着等撤离阶段"那类验收也必死。
    # 睡着的怪不会主动过来，所以这一圈留够（36 格 ≈ 1150px）就等于开局给一个
    # 观察窗口；出圈之后该多凶还是多凶。
    monster_spots: list[tuple[int, int]] = []
    for zi, (zid, _name, *_bb) in enumerate(ZONES):
        monster_spots += _scatter(g, zi, SPAWNS[zid][1], 7, 'monster%s' % SALT_IDS[zi],
                                  [spawn] + portals, reach, hard_gap=SAFE_SPAWN_CELLS)

    # 出生点近处留一只远程怪（玩法契约，不是为验收开旁路）：弹道与「怪物也会
    # 远程」要在开局就能被看见。地形改动会重排 `_scatter` 的候选表，纯靠哈希
    # 可能整区刷不出弓手（2026-11-29 实测），所以显式钉一个「近 + 直线通畅」的点。
    # 该格必须仍满足上面的安全半径与候选条件，撒点失败就说明地图改坏了。
    near_archer = (41, 72)
    # 安全半径边界上多刷出来的近战会抢走 `nearestMonster` 的目标，先把它们
    # 让开，保证开局第一只遇到的就是弓手（父版也是这个分布）。
    monster_spots = [(c, r) for c, r in monster_spots
                     if abs(c - spawn[0]) + abs(r - spawn[1]) > 48
                     or (c, r) == near_archer]
    if near_archer in _open_cells(g, ZONE_INDEX['agora'], reach):
        if not any(abs(near_archer[0] - tc) + abs(near_archer[1] - tr) < 7
                   for tc, tr in monster_spots):
            monster_spots[0] = near_archer

    monsters = []
    for k, (c, r) in enumerate(monster_spots):
        roll = _h01('mid', c, r)
        mid = '100001' if roll < 0.46 else '200001' if roll < 0.80 else '100002'
        wave = 1 + int(_h01('wave', c, r) * 3)
        monsters.append((c, r, mid, min(3, wave)))

    chest_spots: list[tuple[int, int]] = []
    for zi, (zid, _name, *_bb) in enumerate(ZONES):
        chest_spots += _scatter(g, zi, SPAWNS[zid][2], 6, 'chest%s' % SALT_IDS[zi],
                                [spawn] + portals + monster_spots, reach, hard_gap=4)
    kinds = ('crate', 'coffer', 'reliquary')
    vault_zi = ZONE_INDEX['olympus']
    destructibles = []
    for k, (c, r) in enumerate(chest_spots):
        if g.zone[r][c] == vault_zi:
            # 奥林匹斯圣库里不要破木箱：库房囤的是匣与舍利匣。
            kind = 'reliquary' if _h01('ckind', c, r) < 0.62 else 'coffer'
        else:
            kind = kinds[k % 3] if _h01('ckind', c, r) < 0.55 else kinds[(k + 1) % 3]
        destructibles.append((kind, c, r))

    event_sites: list[tuple[int, int]] = []
    for _zi, (zid, _name, *_bb) in enumerate(ZONES):
        event_sites += list(SPAWN_SITES.get(zid, ()))

    # 人工定点叠加：先复现手工改过的 monsterId，再移位，最后追加新点位。
    for k, (c, r, mid, wave) in enumerate(monsters):
        override = MONSTER_ID_OVERRIDES.get((c, r))
        if override is not None:
            monsters[k] = (c, r, override, wave)
    for (sc, sr), (dc, dr), mid in MONSTER_MOVES:
        for k, (c, r, _m, wave) in enumerate(monsters):
            if (c, r) == (sc, sr):
                monsters[k] = (dc, dr, mid, wave)
                break
    monsters += list(EXTRA_MONSTERS)
    destructibles += list(EXTRA_DESTRUCTIBLES)

    return portals, monsters, destructibles, event_sites


def place_props(g: Canvas, portals, monsters) -> list[tuple[str, int, int]]:
    """素材库 Props 已全部撤下（2026-11-29 用户清理初版残留美术）。

    terrace 是米黄浮空平台甲板、censer 是图集香炉，两者和体素墙是两套画法；
    地面物件改由 paint.ts 的程序化体素物件承担（五区各一套）。
    Props 图层与实体定义保留，只是不再生成实例。
    """
    return []


# ------------------------------------------------------------------ 组装
def build_terrain() -> Canvas:
    g = Canvas()
    build_land(g)
    fill_unclaimed(g)
    build_court(g)
    build_gallery(g)
    build_cavern(g)
    build_wateryard(g)
    build_vault(g)
    build_rooms(g)
    # **走廊必须最后挖**。各区建筑会（有意地）把整区砌满墙 —— 先挖的走廊会被
    # 后来的"填满再挖"重填成 WALL，图上还留着路的样子。2026-11-18 用户报的
    # 「右上和右下画了路但不连通」就是这个：斯多亚长廊↔塔耳塔洛斯的两条中段已经是实心墙。
    build_corridors(g)
    return g


def _snap_spawn(g: Canvas, want: tuple[int, int]) -> tuple[int, int]:
    """出生点吸附到最近的"能站人"的格子（院内假山正好压在脚本坐标上时别报错）。"""
    for radius in range(0, 24):
        for dr in range(-radius, radius + 1):
            for dc in range(-radius, radius + 1):
                c, r = want[0] + dc, want[1] + dr
                if not (1 <= c < COLS - 1 and 1 <= r < ROWS - 1):
                    continue
                if all(g.t[r + ddr][c + ddc] in (FLOOR, PAVED)
                       for ddr, ddc in ((0, 0), (1, 0), (-1, 0), (0, 1), (0, -1))):
                    return (c, r)
    return want


_CACHE: dict[str, object] = {}


def layout():
    """与旧版 `gen_arena_map.layout()` 同签名：地形 / props / spawn / 实体点位。

    结果缓存：`gen_arena_map.py` 先 build() 再 verify()，两次别各生成一遍（3 秒）。
    """
    if 'v' not in _CACHE:
        g = build_terrain()
        spawn = _snap_spawn(g, SPAWN)
        portals, monsters, destructibles, event_sites = place_entities(g, spawn)
        props = place_props(g, portals, monsters)
        _CACHE['v'] = (g, props, spawn, monsters, portals, destructibles, event_sites)
    g, props, spawn, monsters, portals, destructibles, event_sites = _CACHE['v']
    return (g.t, props, spawn, monsters, portals, destructibles, event_sites)


def last_canvas() -> Canvas:
    """`layout()` 生成的那份画布（verify 用，避免重跑）。"""
    layout()
    return _CACHE['v'][0]


# ------------------------------------------------------------------ 自检
def verify(g: Canvas, spawn, monsters, portals, destructibles, event_sites) -> list[str]:
    """生成期自检。返回问题列表（空 = 通过）。这些是**会让人白跑一局**的问题。"""
    problems = []
    walk = {FLOOR, PAVED}

    def walkable(c, r):
        return 0 <= c < COLS and 0 <= r < ROWS and g.t[r][c] in walk

    if not walkable(*spawn):
        problems.append('出生点 %s 不可走' % (spawn,))

    # 出生点可达性（4 邻接）
    seen = {spawn}
    q = deque([spawn])
    while q:
        c, r = q.popleft()
        for dc, dr in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            n = (c + dc, r + dr)
            if n in seen or not walkable(*n):
                continue
            seen.add(n)
            q.append(n)

    pts = ([('Monster', c, r) for c, r, _m, _w in monsters]
           + [('Portal', c, r) for c, r in portals]
           + [('Destructible', c, r) for _k, c, r in destructibles]
           + [('EventSite', c, r) for c, r in event_sites])
    for label, c, r in pts:
        if not walkable(c, r):
            problems.append('%s (%d,%d) 不可走' % (label, c, r))
        elif (c, r) not in seen:
            problems.append('%s (%d,%d) 从出生点走不到' % (label, c, r))

    # 每区必须有门 / 怪 / 可破坏物（走到那儿得有东西做）
    for zi, (zid, name, *_rest) in enumerate(ZONES):
        def in_zone(c, r):
            return g.zone[r][c] == zi
        if not any(in_zone(c, r) for c, r in portals):
            problems.append('分区 %s 没有传送门' % name)
        if not any(in_zone(c, r) for c, r, _m, _w in monsters):
            problems.append('分区 %s 没有怪' % name)
        if not any(in_zone(c, r) for _k, c, r in destructibles):
            problems.append('分区 %s 没有可破坏物' % name)

    # 出生候选点：四角区各 2 处、宝库 0 处、落在声明的区里，且不能贴着怪。
    for zid, sites in SPAWN_SITES.items():
        zi = ZONE_INDEX[zid]
        for c, r in sites:
            if g.zone[r][c] != zi:
                problems.append('出生候选点 (%d,%d) 不在 %s' % (c, r, zid))
            for mc, mr, _mid, _wave in monsters:
                d = math.hypot((c - mc) * GRID, (r - mr) * GRID)
                if d < SPAWN_SITE_MIN_MONSTER_PX:
                    problems.append('出生候选点 (%d,%d) 离怪只有 %.0fpx（下限 %d）'
                                    % (c, r, d, SPAWN_SITE_MIN_MONSTER_PX))
                    break
    for zi, (zid, name, *_rest) in enumerate(ZONES):
        want = len(SPAWN_SITES.get(zid, ()))
        got = sum(1 for c, r in event_sites if g.zone[r][c] == zi)
        if got != want:
            problems.append('分区 %s 应有 %d 个出生候选点，实际 %d' % (name, want, got))
    if len(event_sites) != sum(len(v) for v in SPAWN_SITES.values()):
        problems.append('出生候选点总数不对：%d' % len(event_sites))

    # 相邻区通道：环形四对每对 ≥2 条，通往奥林匹斯圣库每区 ≥1 条
    # （走廊条数，生成器自己知道，不用像素反推）
    pair_count: dict[tuple[int, int], int] = {}
    for a, b, _pts, _w in CORRIDORS:
        key = tuple(sorted((ZONE_INDEX[a], ZONE_INDEX[b])))
        pair_count[key] = pair_count.get(key, 0) + 1
    for (a, b), n in sorted(pair_count.items()):
        need = 1 if 'olympus' in (ZONES[a][0], ZONES[b][0]) else 2
        if n < need:
            problems.append('分区 %s 与 %s 只有 %d 条通道（设计要求 ≥%d）'
                            % (ZONES[a][1], ZONES[b][1], n, need))

    # 奥林匹斯圣库必须与**每一个**区都连通（它是这一版新增的战利品中心）
    vault = ZONE_INDEX['olympus']
    for zi, (zid, name, *_rest) in enumerate(ZONES):
        if zi == vault:
            continue
        key = tuple(sorted((zi, vault)))
        if pair_count.get(key, 0) < 1:
            problems.append('分区 %s 没有通往奥林匹斯圣库的通道' % name)

    # 尺寸与穿越目标（设计 11：单局 15 分钟，横穿 2.5–3 分钟纯移动）
    dist = [-1] * (COLS * ROWS)
    dist[spawn[1] * COLS + spawn[0]] = 0
    q = deque([spawn])
    while q:
        c, r = q.popleft()
        d = dist[r * COLS + c]
        for dc, dr in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            nc, nr = c + dc, r + dr
            if not (0 <= nc < COLS and 0 <= nr < ROWS):
                continue
            ni = nr * COLS + nc
            if dist[ni] >= 0 or g.t[nr][nc] not in walk:
                continue
            dist[ni] = d + 1
            q.append((nc, nr))
    far = max(dist)
    seconds = far * GRID / 205.0
    if seconds < 140:
        problems.append('从出生点到最远点只有 %.0f 秒（设计要求 2.5–3 分钟 = 150–180 秒）'
                        % seconds)
    return problems
