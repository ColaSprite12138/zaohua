# 怪物名录设计草案：普通怪 / 四区精英 / 宝库 Boss

> **状态**：设计草稿（2026-12-03），未落地、未跑验证。按 `docs/README.md` 规矩 3 新建模块册，
> 定稿后才回写 `game-design.md`。本稿只写设计，**不改任何表、不改任何代码、不改地图**。
> **权威引用**：`c10-run-map.md` §10.4 / §11.2、`c12-numbers.md` §12.3、`c08-combat.md` §8.4、
> `starmap-v3.md` §5、`HANDOFF.md`；表与代码：`monster.xlsx` / `monster_skill.xlsx` /
> `projectile.xlsx` / `status.xlsx` / `combat_rule.xlsx` / `combat/enemies.ts` /
> `combat/monster-skills.ts` / `combat/projectile-runtime.ts` / `combat/reactions.ts` /
> `scripts/arena_layout.py`。

---

## 0. 结论先行

| 项 | 结论 |
|:--|:--|
| 交付内容 | **新增 6 种普通怪**（全部 `skills=""`）+ **4 种精英**（左上/左下/右上/右下各 1）+ **1 种 Boss**（中央宝库） |
| 技能总量 | 精英各 2 招、Boss 4 招，共 **12 条新 `monster_skill` 行**；**零新机制**，全部由现有 2 种 `kind` + 现有状态表 + 现有弹道列表达 |
| 四区考点 | 左上「拉距离」/ 右上「断视线」/ 右下「别站地面区域」/ 左下「别被粘住」，四个动词互不重复 |
| Boss 节奏 | **用 CD 阶梯代替血量分阶段**：进场全技能在 CD，9/12/16/22 秒逐个解锁，无需新机制 |
| 数值锚 | 用「基准刀数」而非秒：`HP = 刀数 × 35`（绿装均值 / 0.4s 普攻）；精英 30 刀 / Boss 150 刀 |
| 落地前置 | 只需 **1 处必改代码**（HP 定值列）+ **1 处地图定点** + **1 处表现层**；其余全是配表行 |
| 证据等级 | **L1**（只读了表与代码，未跑 playthrough / 未跑两座位 parity）→ 全稿标 `hypothesis`，不写「可采纳」 |

---

## 1. 现状：能复用什么，不能复用什么

### 1.1 现有怪物与地图

| 现有怪 | id | 形态 | 现有技能 |
|:--|:--|:--|:--|
| 骷髅剑士 | `100001` | melee | `sunder`（贴脸 `disarm`） |
| 骷髅弓手 | `200001` | projectile `monster_arrow` | 无 |
| 骷髅法师 | `100002` | projectile `monster_bolt` | 火球 / 禁魔诅咒 / 石化凝视 |

| 分区 | 方位 | 地形语言 | 现有刷怪配额 |
|:--|:--|:--|:--|
| `agora` 阿戈拉圣院 | **左上** | 16 个错位院子 + 带门连接墙 + 假山 | 15 |
| `stoa` 斯多亚长廊 | **右上** | 蛇形主廊折返 + 梳齿支廊 + 贴边廊柱 | 15 |
| `tartarus` 塔耳塔洛斯 | **右下** | fbm 岩体洞道 + 大石柱 | 15 |
| `aegean` 爱琴水榭 | **左下** | 不规则湖 + 三座桥 + 池心亭 | 15 |
| `olympus` 奥林匹斯圣库 | **正中宝库** | 9 间库房 + 3 格门洞 + 货架 | 20 |

### 1.2 七个可复用机制单元（本稿全部技能只许从这里组合）

| # | 机制 | 落点 | 能表达 | 不能表达 |
|:--|:--|:--|:--|:--|
| 1 | `monster_skill.kind = projectile` | `monster-skills.ts` | 朝玩家**此刻**位置的非指向性弹道；走位可躲 | 追踪、散射、多发齐射 |
| 2 | `monster_skill.kind = burst` | `monster-skills.ts` | 以怪为圆心 `range` 内一次伤害 + **一个** `status` | 多状态、多目标（`castMonsterSkill` 只结算当前目标 1 人） |
| 3 | `projectile.xlsx` 已有 10 列 | `projectile-runtime.ts` | 速度 / 射程 / 溅射 / `status` / `element` / `zone_radius`+`zone_life` / `visual` | 新弹道形状（`visual` 只有 `arrow`/`orb`） |
| 4 | `status.xlsx` 18 条 | `status.ts` | 硬控 / 软控 / DOT / 元素附着，含 `status_duration` 覆盖 | 新状态（要加行 + 加 `StatusId`） |
| 5 | 地面区域 | `projectile-runtime.ts::explode()` → `spawnZone()` | **撞墙 / 飞满射程也会生成**（`resolveImpact`），所以躲开直击仍会被封走位 | 区域跟随怪物移动 |
| 6 | 元素反应链 | `reactions.ts` | 玩家站进元素区域时 `applyElementToPlayer` 可触发 freeze / paralyze / detonate | **直击命中玩家不会挂元素附着**（`projectile-runtime.ts` 注明玩家侧只上 `status`），元素必须走地面区域路径 |
| 7 | `monster.xlsx` 5 个数值列 + `sense_radius` | `enemies.ts` | 移速 / 出刀间隔 / 每刀伤害 / 感知半径 / 沉睡与惊醒 | 血量（`spawnFromMap()` 现在写死 `hp: 66`） |

### 1.3 必须写死的硬约束

1. **HP 是定值，不随本机装备缩放**。怪的 `hp/maxHp` 进 `S` 与全状态 hash；按「本机 loadout」算血量 = 两个座位建出两个世界。要做动态难度得先解决同源，本次不做。
2. **技能优先级**：`pickMonsterSkill()` 选「已就绪且 CD 最长」的一招，同 CD 按表序；`range` 不够直接跳过。想让大招先出场，就把它的 CD 设成最长。
3. **进场全技能在 CD**（`enemies.ts` 首次见怪时 `cds[i] = cooldown`）→ 每只精英 / Boss 的**起手一定是一次普攻**，不会开场秒控。这正好代替了"分阶段"。
4. **视线硬条件**：`castMonsterSkill()` 先查 `lineOfSight`，隔墙不放招。这是「断视线」考点的物理基础。
5. **可躲**：所有弹道非指向性；`burst` 在无敌帧砸空且不占 CD。硬控因此满足 §8.4「非指向性 + 长 CD」。
6. **弹道技能必须 `monster_skill.range ≤ projectile.range`**，否则放招后弹在半路消散，读成"怪在乱放"。
7. `monster_skill.xlsx` 校验：projectile 行必须填 `projectile` 且 `status` 留空（状态挂在弹道上）；burst 行必须 `projectile` 留空。`status_duration=0` 表示用 `status.xlsx` 默认时长。
8. **目前没有起手预警**：`castMonsterSkill()` 当帧结算，`sk.swing` 只是 0.34s 后摇；`hint` 存了但不进 HUD。§10.4 写的「明显起手 / 可被招架」在代码里都不存在（招架全工程无实现）。本稿的可反应性**只靠**慢弹速、长 CD、可见地面区域、走位与地形，**不依赖读条预警**。要加预警属于新机制，需单独确认。
9. `map.monsters[].wave` 目前只是标签，运行时不读；不能拿它做精英阶段。
10. **点燃禁疗未接线**：`status.ts::healingBlocked()` 存在，但 `consumables.ts::healPotion()` 没调它。本稿不把「禁疗」当考点，`burn` 只当 DOT 用。

---

## 2. 数值锚（公式、参数、边界）

```
基准单刀伤害 D_hit = (30 + 40) / 2 = 35        // weapon.xlsx 绿装 10002
基准攻击间隔      = 0.4s                      // combat_rule.xlsx::player_attack_cd
基准 DPS  D_ref   = 35 / 0.4 = 87.5
HP = 基准刀数 × 35        TTK_upper = 刀数 × 0.4s
```

> 用**刀数**而不是秒做锚：技能伤害是额外 DPS，所以「刀数 × 0.4s」是 TTK 上界，实测一定更短；这样锚点可验算、又天然留了余量。

| 档位 | 基准刀数 | HP | 基准 TTK 上界 | 普攻伤害 | 单次技能伤害 | 掉落池 | 经验 |
|:--|:--|:--|:--|:--|:--|:--|:--|
| 填线普通怪 | 2 | 40–60 | 0.8s | 5–7 | — | 1 / 2 / 3 | 8–15 |
| 重甲普通怪 | 4 | 120 | 1.6s | 12–16 | — | 1 / 3 | 14–16 |
| **精英** | **30** | **1050** | **12s** | 10–20 | 8–34 | **4** | 120 |
| **Boss** | **150** | **5250** | **60s** | 26 | 18–40 | **4** | 600 |

**边界（不许越）**

- 单次技能伤害 ≤ **60**（玩家 500 HP 的 12%），避免一招定生死，与 §12.3「长 TTK、留还手空间」一致。
- 不新增 >1.5s 的硬控；`petrify` 2s 是 `status.xlsx` 既存值，配 18s CD + 连点闪避缩短，沿用不新造。
- 精英 / Boss 与 §12.3 的 TTK 锚点**只在绿装基准下成立**。蓝装以上自然缩短，这是装备差距体现为清场效率，属设计意图；但必须由 playthrough 确认不会短到"没有技能交换"。
- `loot_pool=4` 是现有最高价值池，一次 `rollPool()`；**Boss 多件掉落 / 保底属于新机制，本稿不做**。
- HP 只给机制留出演出时间，不是难度本身。难度来自 §3–§5 四个不重复的应对动词；**禁止靠继续加 HP 加码**。

---

## 3. 普通怪：新增 6 种，全部 `skills=""`

> 差异只来自两种普攻形态 + 5 个数值列 + `sense_radius` + 掉落池，不引入任何技能。
> **现有 3 只保持不动**（见 §7 待确认 1）。

| id | 名称 | 普攻形态 | 移速 | 间隔 | 伤害 | 感知 | HP | XP | 池 | 角色 / 玩家动词 |
|:--|:--|:--|:--|:--|:--|:--|:--|:--|:--|:--|
| `100003` | 骸骨苦役 | melee | 58 | 1.35 | 5 | 620 | 40 | 8 | 1 | 填线：最脆最密，2 刀一片，负责"爽" |
| `100004` | 断矛卫兵 | melee | 46 | 1.60 | 12 | 680 | 120 | 16 | 1 | 重甲填线：4 刀、走得慢，逼玩家**换目标或绕开** |
| `100005` | 疾行骸犬 | melee | 132 | 0.90 | 7 | 820 | 42 | 12 | 1 | 追逃：不靠技能，靠移速逼走位、逼放弃砸箱 |
| `100006` | 埋骨伏者 | melee | 70 | 1.10 | 16 | **260** | 60 | 14 | 3 | 埋伏：视野 14 格≈448px > 感知 260px，**看得见它、它还没醒**，可绕开也可被背身 |
| `200002` | 灰烬投石者 | projectile `heavy_slag` | 52 | 2.10 | 11 | 800 | 55 | 14 | 2 | 压制：慢速大弹（220px/s），长间隔，走位可躲；逼玩家别站定砸箱 |
| `200003` | 骨笛哨卫 | projectile `monster_bolt` | 60 | 1.50 | 6 | **1100** | 50 | 15 | 2 | 远哨：感知最大，远远就醒并追来，把"选路线"变成"要不要先处理它" |

> 注：哨卫**不会通知其他怪**。`wakeNoise()` 只由破坏物触发，别把它读成"警报怪"。

---

## 4. 四区精英：每区 1 只，各 2 招

### 4.1 摆放与考点

| 方位 | zone | 地形 | 精英 | 考点动词 | 为什么放这里 |
|:--|:--|:--|:--|:--|:--|
| 左上 | `agora` | 院墙 / 门 / 假山 | `300001` 执盾百夫长 | **拉距离** | 门与假山让"距离"可经营，贴脸砸地才有惩罚 |
| 右上 | `stoa` | 蛇形折返主廊 + 廊柱 | `300002` 回廊祭司 | **断视线** | 折返与柱子天然给 `lineOfSight` 制造遮挡 |
| 右下 | `tartarus` | 岩洞 + 大石柱 | `300003` 铸炉巨像 | **别站地面区域** | 洞道窄，落点留火会把唯一通路占住 |
| 左下 | `aegean` | 湖 + 三桥 | `300004` 潮汐司钥 | **别被粘住** | 桥是唯一咽喉，减速 / 冻结在桥上代价最大 |

四只共用：`HP 1050` / `loot_pool_id 4` / `xp 120`，`sense_radius 700–760`。

### 4.2 四份精英卡

**① 左上 `agora` · 执盾百夫长（`300001`）** — melee，移速 56 / 间隔 1.25 / 普攻 18 / 感知 760

| 技能 id | 名称 | kind | 引用 | 伤害 | CD | range | 状态 | 复用来源 |
|:--|:--|:--|:--|:--|:--|:--|:--|:--|
| `agora_slam` | 盾墙震地 | `burst` | — | 34 | 12 | 110 | `stun` 1.2s | `status.xlsx::stun` + `burst` |
| `agora_brand` | 焚门印 | `projectile` | `fireball`（既有） | 22 | 9 | 480 | 状态在弹道 | `fireball` 的 `zone_radius 62 / zone_life 4.5` |

- 玩法：远距离吃焚门印（落点留火，封自己的退路），贴近吃震地晕眩。`range` 分工让两招都出场；CD 12 > 9，近距离优先震地。
- 反制：闪避 `burst`（无敌帧砸空、不占 CD）；别往自己刚走过的门口退。

**② 右上 `stoa` · 回廊祭司（`300002`）** — projectile `monster_bolt`，移速 54 / 间隔 1.6 / 普攻 12 / 感知 700

| 技能 id | 名称 | kind | 引用 | 伤害 | CD | range | 状态 | 复用来源 |
|:--|:--|:--|:--|:--|:--|:--|:--|:--|
| `stoa_hush` | 缄口令 | `projectile` | `silence_orb`（既有） | 12 | 8 | 520 | `silence` 2s（挂在弹道） | `projectile.xlsx::status` |
| `stoa_gaze` | 廊柱凝视 | `projectile` | `petrify_gaze`（既有） | 10 | 18 | 540 | `petrify` 2s（挂在弹道） | 同上 |

- 玩法：两招都是**非指向性慢弹**（320 / 280 px/s），蛇形主廊里绕一根柱子就能让 `lineOfSight` 失败、怪直接不放招。
- 反制：卡柱 / 拐角断视线；被沉默时仍可普攻与走位（§8.4），不是罚站。
- 注意：这两行 `monster_skill.status` **必须留空**，状态写在弹道上，否则启动即抛校验错。

**③ 右下 `tartarus` · 铸炉巨像（`300003`）** — melee，移速 50 / 间隔 1.4 / 普攻 20 / 感知 720

| 技能 id | 名称 | kind | 引用 | 伤害 | CD | range | 状态 | 复用来源 |
|:--|:--|:--|:--|:--|:--|:--|:--|:--|
| `tartarus_eruption` | 炉心爆燃 | `burst` | — | 30 | 14 | 150 | `burn` 3.5s（DOT 4/s） | `status.xlsx::burn` |
| `tartarus_cinder` | 落烬 | `projectile` | `fireball`（既有） | 18 | 8 | 460 | 状态在弹道 | 落地留火 + 溅射 92 |

- 玩法：`resolveImpact()` 保证**撞墙 / 飞满射程也生成火区**，所以走位躲开直击仍会被占住洞道；`burn` 让"硬站在 DOT 里换血"变亏。
- 反制：换路线、把怪引离 narrow 洞道再打；不要把它当"躲一发就完事"。
- 明确不依赖「点燃禁疗」（`healingBlocked()` 未接 `healPotion()`，见 §1.3 第 10 条）。

**④ 左下 `aegean` · 潮汐司钥（`300004`）** — projectile `monster_bolt`，移速 58 / 间隔 1.55 / 普攻 10 / 感知 740

| 技能 id | 名称 | kind | 引用 | 伤害 | CD | range | 状态 | 复用来源 |
|:--|:--|:--|:--|:--|:--|:--|:--|:--|
| `aegean_lash` | 潮鞭 | `projectile` | `tide_spear`（新行） | 12 | 8 | 540 | `slow` 2.5s（挂在弹道） | `status.xlsx::slow` |
| `aegean_pool` | 涌泉 | `projectile` | `tide_pool`（新行） | 8 | 14 | 460 | 无（走元素区域） | `element: poseidon` + `zone_radius 78 / zone_life 4.0` |

- 玩法链（**全部是既有反应**）：`STATUS[slow].element = demeter`，所以潮鞭的减速同时是霜序附着；玩家再站进涌泉区域时，`applyElementToPlayer(poseidon)` 命中「沧溟 + 霜序」→ **冥后之冬 freeze 1.5s**（`reactions.ts::REACTIONS` 已有）。桥上被冻 = 最大代价。
- 反制：躲潮鞭（非指向性）、别踩水潭；冻结是玩家自己踩出来的，不是指向性硬控，符合 §8.4。
- **设计陷阱**：不能靠给弹道填 `element: poseidon` 来挂湿身——玩家侧直击只上 `status`，元素必须走地面区域路径（§1.2 #6）。

### 4.3 新增 `projectile.xlsx` 行（4 行，全是既有列）

| id | 用途 | speed | range | hit_radius | status | element | zone_radius | zone_life | visual |
|:--|:--|:--|:--|:--|:--|:--|:--|:--|:--|
| `heavy_slag` | 灰烬投石者普攻 | 220 | 700 | 24 | — | — | 0 | 0 | `orb` |
| `tide_spear` | 潮鞭 | 300 | 600 | 18 | `slow` | — | 0 | 0 | `arrow` |
| `tide_pool` | 涌泉 | 260 | 520 | 20 | — | `poseidon` | 78 | 4.0 | `orb` |
| `vault_decree_orb` | Boss 敕令 | 240 | 640 | 22 | `silence` | — | 0 | 0 | `orb` |

> 全部 `splash_radius=0 / pierce=0 / homing=0`；`visual` 只允许 `arrow` / `orb`。
> `tide_pool` 的 `status` 留空：元素附着交给 `zone`，避免直击与区域重复挂状态。

---

## 5. 中央宝库 Boss：`900001` 奥林匹斯守库者

**定位**：四课合考，不是四只精英的数值叠加。`melee` / 移速 60 / 间隔 1.2 / 普攻 26 / 感知 900 / **HP 5250** / `xp 600` / `loot_pool_id 4`。

| 技能 id | 名称 | kind | 引用 | 伤害 | CD | range | 状态 | 考的是哪一课 |
|:--|:--|:--|:--|:--|:--|:--|:--|:--|
| `vault_decree` | 缄库敕令 | `projectile` | `vault_decree_orb`（新行） | 18 | **22** | 560 | `silence` 2s | 断视线 / 技能流应对 |
| `vault_quake` | 圣库震落 | `burst` | — | 40 | **16** | 200 | `stun` 1.2s | 拉距离 |
| `vault_brand` | 贪渎烙印 | `burst` | — | 24 | **12** | 150 | `vulnerable` 3s（受伤 +30%） | 状态叠加：被连到就雪崩 |
| `vault_volley` | 焚库余烬 | `projectile` | `fireball`（既有） | 26 | **9** | 480 | 状态在弹道 | 地面区域 / 别退自己路 |

**节奏（无需新机制）**

```
t=0    进场：4 招全部在 CD（enemies.ts 首次见怪）→ 只有普攻，给玩家读场地的时间
t=9    焚库余烬 解锁
t=12   贪渎烙印 解锁
t=16   圣库震落 解锁
t=22   缄库敕令 解锁 → 之后按「CD 最长优先」循环，形成 大招→短招补刀
```

> 这就是用 **CD 阶梯**代替「血量分阶段」：`pickMonsterSkill()` 只认 CD 与 range，代码里没有阶段概念；
> 玩家感受到的却是压力逐级爬升，且两端逐位一致（不需要往 `S` 里加 phase 字段）。

**明确不做**（都是新机制，本次不碰）：召唤小怪、狂暴 / 血量阶段、护盾、读条预警、专属掉落表、Boss 多件掉落、Boss 房门锁。

---

## 6. 落地前置（本次文档不改，只列清单）

| # | 改动 | 位置 | 性质 |
|:--|:--|:--|:--|
| 1 | `monster.xlsx` 增 `hp` 列；`spawnFromMap()` 从 `hp: 66` 改成读表（缺行回落 66） | `state.ts` | **唯一必改的代码**；HP 进 S / hash，必须是定值 |
| 2 | 在四个区腹地 + 宝库中央各放 1 个固定怪点（`mid` = 精英 / Boss id） | `arena_layout.py::place_entities()` → `gen_arena_map.py` 已把 `mid` 写成 `monsterId`，无需改 | 地图定点；默认**在现有配额之外 +1**，不减普通怪密度 |
| 3 | 按 `monsterId` 前缀区分体型 / 色边（`3`=精英、`9`=Boss） | `game/paint.ts` | **纯 V 层**，不进 S、不进 hash |
| 4 | 配表行：`monster.xlsx` +11、`monster_skill.xlsx` +12、`projectile.xlsx` +4 | 表 → `export_tables.py --check` → 重新生成 | 零代码 |

**帧同步自检**：新增字段若进 `S`，必须同步进 `state-hash.ts` 的 `SHARED_KEYS` / 怪物状态快照；`hp` 是定值且来自同源表，不读本机存档，符合「本机无特权」。改完必跑 `scripts/verify.sh`（含 `net_parity`），两端 `mismatches===0` 才算过。

---

## 7. 待确认口径（不确认就不动文件）

| # | 问题 | 本稿默认值 |
|:--|:--|:--|
| 1 | 现有 3 只普通怪里，剑士有 `sunder`、法师有 3 招。**「普通怪没有技能」是要成为全局规则吗**？若是，需要把这几招迁到精英身上（涉及删改既有表，本稿没做） | **保留现状**；新增的 6 种普通怪一律 `skills=""` |
| 2 | 精英 / Boss 是**额外 +1 只**，还是替换掉该区 15 只里的一只？ | 额外 +1，不减普通怪密度 |
| 3 | Boss 掉落是否要「多件 / 保底 / 专属池」？现有 `rollLoot()` 只掷一次 | 沿用 `loot_pool_id=4` 一次掷骰，不加新机制 |
| 4 | 是否要求精英「明显起手 / 可被招架」？代码里两者都没有 | 本稿不依赖；若要做，属于新机制，单独确认后再设计 |

---

## 8. 验证设计（跑之前写死，事后不追认）

**证据等级 L1**：只读了表与代码，未跑 `project play`、未跑两座位 parity。按采纳门槛，L1 只允许说「方案自洽、可由现有机制表达」，**不允许说「有效」**；因此全稿标 `hypothesis`。

| 字段 | 内容 |
|:--|:--|
| `decision` | 是否采纳这套 6 + 4 + 1 名录与 12 条技能，进入配表与实现 |
| `evidence_level` | **L1**（静态代码/表推导，0 次 playthrough、0 次真机） |
| `primary_bottleneck` | 不是"怪太弱"，是 **`spawnFromMap()` 写死 66 HP + 地图只随机撒怪、没有定点精英位**；机制层已够用 |
| `released_variables` | ① `hp` 定值列 ② 新增 `monster_skill` / `projectile` 行 + 5 个固定摆放点（**恰好 2 个**） |
| `held_constant` | 绿装 10002 与星图快照、`player_attack_cd 0.4`、`enemies.ts` AI、`pickMonsterSkill`、`status.xlsx`、地图地形、掉落池、`combat_rule.xlsx` |
| `success_criteria` | 绿装单体 playthrough：4 精英 TTK 落 10–20s、Boss ≥60s；每只精英两招各出现 ≥2 次、Boss 四招全出现；四个动词各有一条可复现规避路径；联机两端 `mismatches===0` |
| `rollback_trigger` | 任一 `fail` / `stop` 立即回到「只加 `monster.xlsx` 行、`skills` 留空」的基线；**不许靠调大 HP 或加伤害加码**，先做归因（≥3 个跨层候选瓶颈 + 判别性探针） |

**四类信号**

| 信号 | 判据 |
|:--|:--|
| `pass` | 上述 success_criteria 全过，且 `verify.sh` / `net_parity` 绿 |
| `fail` | 任一精英 TTK <8s 或 >25s；Boss <45s；某招因长 CD 抢位全程 0 次；无操作玩家被硬控链锁死 >3s |
| `confounded` | 同期换了武器品质、改了 AI、改了地图摆放或改了状态表 → 归因作废，单变量重跑 |
| `stop` | 出现帧同步分叉、`check-determinism` / `check-local-context` 不过、启动即抛表校验错误 |

**验收通道**（工程铁律）：单机 TTK / 手感走 `forgeax project play scripts/xxx.mjs --json`；联机一致性走造化宿主 + 两个真账号 + `scripts/verify-two-player-net.mjs`。**58080 静态页不是验证入口**。
