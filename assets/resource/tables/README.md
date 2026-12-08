# 数据表目录（人工维护的唯一数据入口）

这里放**人工修改的 Excel 表**，是数值与配置的唯一权威源。程序不直接读 `.xlsx`。

## 约定

- 文件名：小写 snake_case + `.xlsx`（如 `item.xlsx`）。由 `assets/resource/__tests__/tables.test.ts` 强制校验。
- 每个文件的**第一个 Sheet 为数据 Sheet**，首行是字段名（英文 snake_case），第二行起是数据；
  第一列为主键 `id`（全表唯一）。其余 Sheet 视为说明，不参与导出。
- 单元格只写基础类型：整数 / 小数 / 字符串 / 布尔（`TRUE`/`FALSE`）。
  公式、合并单元格、宏、条件格式一律禁止 —— 导出器不做求值，且遇到公式直接报错。
- **禁止手工修改 `generated/` 里的任何文件**：那是转换产物，重新导出即被覆盖。
- 新增表后，在对应模块的 `CONTEXT.md` 里登记「表名 → 消费方」，否则视为无人使用的数据。

## 转换链

```bash
python scripts/export_tables.py            # 重新导出 generated/*.ts
python scripts/export_tables.py --check    # CI/验收：生成物过期或成孤儿则失败
```

`scripts/export_tables.py` 用纯标准库解析 OOXML（无需 openpyxl / node 依赖，兼容 Python 3.7+），
把每张表的第一个 Sheet 导出成 `generated/<表名>.ts`：一个 `as const` 常量数组 + 对应 Row 类型。
文件头记录源 `.xlsx` 的 SHA-256；模块只 import 生成物，import 路径固定为
`../resource/generated/<表名>.ts`。

**包完整性护栏（2026-11-12）**：导出器实际只读 workbook / rels / 第一个 sheet /
sharedStrings，**不读 `styles.xml`**。曾有两张表的 `styles.xml` 把 `<border>` 误写成
`<border/>` 却让 `--check` 一直绿，Excel 每次打开都提示「修复并删除该部件」。
现在 `export_tables.py::validate_package()` 在导出与 `--check` 时校验所有 `.xml` / `.rels`
部件可解析、关系目标齐全、恰好一个 Sheet；`tables.test.ts` 另做一次独立的包级标签配对检查。
**不要手工拼 OOXML 部件**；新增 / 修改表请用 Excel 另存，或跑完上述两道检查再提交。

## 现有表

| 表 | 字段 | 消费方 |
|:--|:--|:--|
| `attribute.xlsx` | `id, name, points, hp_per_point, mana_per_point, physical_per_point, spell_per_point, healing_per_point, reduction_per_point, hint` | `combat/attributes.ts`（人物基础属性 → 派生数值，全部绝对值加算） |
| `item.xlsx` | `id, name, item_type, stack_size` | `combat` / `meta`（身份、类型、**堆叠上限**；`item_type=消耗品` → 1×1 且不可装备） |
| `shop.xlsx` | `id, name, kind, item_id, qty, price, safe_cols` | `meta/shop.ts`（**金币出口**：`kind=potion` 买物品 / `kind=safe` 保险格扩容）；`meta-ui` 顶栏商店面板 |
| `workshop.xlsx` | `id, kind, quality, cost, max_times, unit_price, step_pct, max_loss_pct` | `meta/workshop.ts`（**金币出口**：`kind=reforge` 洗词条（每件 `max_times` 次）/ `kind=repair` 修耐久（`unit_price` × `step_pct^次数`，并按补回量永久扣 `max_loss_pct` 的上限））；`meta-ui` 顶栏工坊面板 |
| `weapon.xlsx` | `id, quality, weapon_subtype, damage_min, damage_max, durability, range` | `combat`（伤害、攻击方式、耐久上限、**近战可达距离**）、`meta`（品质颜色 / 耐久条） |
| `monster.xlsx` | `id, name, walk_speed, attack_interval, attack_damage, xp, sense_radius, attack_kind, projectile, skills, hp, tier, pve_drops, online_drops, pve_guarantee, online_guarantee` | `combat`（手感值 + **普攻形态** + **招数列表** + **掉落计划**：`tier` = normal/elite/boss，两种模式的件数与保底品质）；`attack-spec.ts::monsterSpec()` 只查这张表，没有第二个 `if (id === …)`；2026-12-09 去掉 `loot_pool_id`，分布改由 `loot_drop.xlsx` 管 |
| `monster_skill.xlsx` | `id, name, kind, damage, cooldown, range, projectile, status, status_duration, hint` | `combat/monster-skills.ts`（**怪物技能**：`kind=projectile` 走弹道（状态挂在弹道行上）/ `kind=burst` 以怪为圆心的一次性范围 + 自带状态）。2026-11-18 加入；没有 `element` 列 —— 玩家侧没有元素反应链，写了也是死列 |
| `loot_drop.xlsx` | `id, mode, tier, axis, group, key, weight` | `combat`（**三级抽取规则表**，2026-12-09 取代 `loot_pool.xlsx`）：`axis=category` 是部位级 10 类，`axis=quality` 按 `group`(equipment/collectible/consumable) 给品质权重；**不写行 = 该档必定不出该品质/类别**；`mode` 由 `s.online` 决定，`tier` 取 normal/elite/boss/crate/coffer/reliquary。具体物品不进表，由 `item.xlsx` 按 (类别, 品质) 筛候选 |
| `skill.xlsx` | `id, name, cost, cooldown, cast_time, damage, reach, width, zone_radius, zone_life, hint` | `combat`（技能数值） |
| `status.xlsx` | `id, name, category, duration, max_stacks, dot, move_mul, attack_interval_mul, damage_taken_mul, no_move, no_attack, no_skill, no_dodge, hint` | `combat`（状态数值） |
| `projectile.xlsx` | `id, name, speed, range, hit_radius, splash_radius, pierce, homing, element, status, zone_radius, zone_life, visual, hint` | `combat`（弹道：加入 2026-11-16。`homing>0` = 指向性追踪，`splash_radius / zone_radius` = 落点爆炸与留火） |
| `combat_rule.xlsx` | 单行全局常量 + `mainline_star_points, explore_star_points` + `vision_base_cells, vision_min_cells, vision_max_cells` | `combat` / `talent`（手感 + 星图一次性点数 + 视野半径，默认 14 格） |
| `consumable.xlsx` | `id, hp_restore, hp_seconds, mana_restore, mana_seconds, hint` | `combat`（喝药效果，按 id join；`hp_seconds` / `mana_seconds` 为 0 表示一口回） |
| `level.xlsx` | `id, level, xp_to_next, star_points` | `talent`（升级曲线，18 级封顶） |
| `constellation.xlsx` | `id, name, color, requirement, x, y, hint` | `talent`（亲和门槛 + 面板布局） |
| `starmap.xlsx` | `id, constellation, name, kind, effect, magnitude, cost, aff_fire…aff_wind, skill_id, hint` | `talent`（规则）+ `combat`（乘区） |

`level.xlsx` / `constellation.xlsx` / `starmap.xlsx` 的初版由一次性脚本生成，该脚本已删除：
表本身就是权威源，**直接用 Excel / openpyxl 改表**，再跑 `export_tables.py` 与 `--check`。工程禁止手写 OOXML 部件。

> **2026-11-16 更新（改表的工具链）**：现在 `python -m pip install openpyxl` 可用（引擎自带的 3.13；
> 注意 PATH 上的 `pip` 是另一个 3.7，必须用 `python -m pip`）。`projectile.xlsx`（新表）与
> `loot_pool.xlsx` / `skill.xlsx` 的追加行就是这样写的：`load_workbook` → 追加行 → `save`，
> 然后**必须**跑 `python scripts/export_tables.py` 并确认 `--check` 通过（`validate_package()`
> 会拦住 openpyxl 写坏包的极端情况）。openpyxl 会给出一条 "no default style" 警告，无害。

**`item` / `weapon` 必须按 `id` join**：`item.xlsx` 只放物品通用信息，`weapon.xlsx` 只放武器
专属数值。两表当前各 13 行、id 集合严格 1:1，由 `tables.test.ts` 守住。join 点只有两个：
`combat/loot.ts::authoredItem()`（战斗运行时）与 `scripts/inject-shell.mjs`（局外物品目录注入），
**不要在别处各写一份 join**。

`weapon_subtype` 是攻击方式的**唯一权威**：`近战` → 近战规格、`远程` → 投射物规格。
`30001` 是 `item_type=弹药` / `weapon_subtype=子弹` 的弹药，**不是可发射武器本体**；
禁止用 id 前缀（`1xxxx` / `2xxxx`）推断攻击方式。未来加「法术」只需在
`attack-spec.ts::SUBTYPE_SPEC` 加一行映射。

**`range` = 这把武器能锁到多远（像素）**（2026-11-17 加，用户要求「攻击距离能在 excel 里配」）：

- **近战**行填具体距离（当前六把长剑都是 `88`），**每把可以不同** —— 短剑 70 / 长剑 88 /
  巨剑 110 这种梯度直接改表即可，不动代码；
- **远程**行的 `range` 约定为 `0`，表示「交给弹道」：射程由 `projectile.xlsx::arrow.range`
  决定（箭能飞多远玩家看得见，两处各写一份必然漂移）。谁在远程行填了具体数字，
  `attack-spec.test.ts` 会红；
- **非武器**（`30001` 子弹）同样是 `0`，不会被误当成武器；
- **空手**没有武器行，距离在 `combat_rule.xlsx::melee_range_bare`（当前 `58`）。

判定链只有一处：`attack-spec.ts::weaponSpec(itemId).range` → `combat/ranged.ts` 拿它和
星图 `range_px`、词条「长臂」相加。改表流程照旧：改 `.xlsx` → `python scripts/export_tables.py`
→ `python scripts/export_tables.py --check` → 跑验收。

原始表由用户提供的 `xls/item.xlsx` / `xls/loot.xlsx` 规范化而来：中文表头改为英文
snake_case、首列补唯一 `id`、伤害范围 `10,15` 拆成 `damage_min` / `damage_max` 两列数值、
`loot.xlsx` 的「怪物掉落池」与「掉落池」两个 Sheet 拆成两张单 Sheet 表。
2026-11-12 用户手改 `item.xlsx` 拆出「道具 / 武器」两个 Sheet 后，按用户选定的 **A 方案**
拆成两个单 Sheet 工作簿（导出器只读第一个 Sheet）。
**数值完全照搬，未做任何平衡性改动。**
