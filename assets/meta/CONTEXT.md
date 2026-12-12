# CONTEXT — meta（系统设计 / 局外）

> **2026-11-14：本文件是 meta / meta-ui 功能契约的正本。** 原文在 `HANDOFF.md`「当前功能契约」，
> 该节已按模块拆分迁入本文件（一处一版，HANDOFF 只留跨模块红线与验收基线）。
> 跨堆边界：局外 `InventoryState` **只在主窗口**，局内 `InventoryState` **只在 Engine Worker**，
> 两份状态**不共享对象**，只经 `BroadcastChannel('forgeax-arena-run')` 传结构化克隆快照。
> 现行接口：`takeIntoRun(lobby)` / `bringBack(lobby, loadout)` / `runInventoryFrom(loadout)` /
> `loadoutFromRun(state)`；`RunLoadout = { bag, equipped, activeWeaponSlot, insured? }`，仓库 `stash` 永不进战局。
> **阵亡结算**用 `splitOnDeath(state)`（设计 4）：返回 `{ kept, lost }`，两个堆共用同一份规则。

> 权威顺序：**本文件 = 本模块契约正本**；跨模块红线与验收基线以 `HANDOFF.md` 为准。经验库：本目录 `EXPERIENCE.md`。

## 职责

跨局持久化的系统：局外养成、多种货币、外围关卡（即**战斗入口**的节点图）；
**背包 / 仓库 / 装备栏**（格子拖放与穿戴）及其独立可视化页面 `meta-ui/index.html`；
**局外 / 局内两份状态显式搬入搬出**（`takeIntoRun` / `bringBack`）与 4174 单页的**局外唯一权威 `InventoryState`**；
**平台身份与 KV 存档**（`account.ts`：单 key 版本化 blob / 纯 JSON / 写队列；身份来自平台 `user.current`）；
**战局内背包**（B / I 打开同一份背包浮层，不冻结战斗，换装立即生效并写回存档）。

## 不负责

单局内的任何东西（`battle/` 关卡、`combat/` 战斗）；天赋树与选择（`talent/`）；数据表（`resource/`）。

> **命名红线**：`meta/` ＝局外节点图 / 战斗入口，`battle/` ＝局内关卡。同名不同生命周期，勿混。

## 格子与装备契约

| 项 | 值 | 常量 |
|:--|:--|:--|
| 背包 | 5 列 × 8 行 = 40 格 | `BAG` |
| 仓库 | 16 列 × 10 行 = 160 格 | `STASH` |
| 长剑 | 2 列 × 3 行 = 6 格 | `ITEM_DEFS.longsword` |
| 装备槽 | 10 个，索引 0/1 固定为武器槽 | `EQUIP_SLOTS` |
| 当前武器 | `activeWeaponSlot: 0 \| 1`，只有这一把生效 | `setActiveWeapon` / `activeWeapon` |

- **三处存放区域（2026-11-12 用户拍板）**：物品只能存在于 `equipped`（身上穿戴）/
  `bag`（背包）/ `stash`（仓库）。`InventoryState` **没有 `loose`**，也没有「待分配区」UI；
  `isValidInventoryState()` 只校验 `bag` / `stash` 数组与 `equipped` 长度。
- **网格约定**：`5×8` 读作 **列 × 行**（宽 × 高），与 `2×3` 一致。若设计改为行 × 列，只改 `BAG` / `STASH`。
- `canPlace` 做整数边界 + 矩形相交检查；**所有变更先校验再提交**，失败时状态完全不变。
- 装备槽按 `EquipKind` 匹配（`weapon/ring/necklace/gloves/helmet/chest/pants/boots`）；类型不符或同槽重复穿戴直接拒绝。
- **换装不静默丢物品**：槽位被占用时，被换下的优先回到对方原格位，其次 `findFirstFit()`
  （bag → stash）；**两者都放不下就整次换装拒绝、状态完全不变**（`equipItem()` 返回 `false`）。
- `createInventoryState(seedSwords = 0)` **默认空仓库**（用户 2026-11-17：「把仓库初始三把长剑删掉」）：
  新开局 / 重置 / 存档兜底都不带物品。`seedSwords` 只留给测试与演示显式传参
  （`createInventoryState(3)` 把 `sword-1..3` 放进 `(0,0) / (2,0) / (4,0)`），
  任何调用点都不许再写死 3。`bag` 初始为空，首屏没有待分配物品。
- `addToBag(state, uid, defId)` **只写 bag**：局内拾取占用真实背包 2×3 格，无空位返回 `null`
  且状态不变（掉落物留在地上）；仓库是局外存储，不参与战斗拾取。
  `findFirstFit()`（bag → stash）与 `removeItem(state, uid)` 只在**结算**时用，别与 `addToBag()` 混用。
- `ITEM_DEFS` 内置 `longsword` 作为默认占位；`registerItemDefs(rows)` 把表里的 13 行
  （`10001`-`20006` + `30001` 弹药）注册进目录，**不覆盖已有 id**，物品属性不得在别处散落。

### 物品模型（2026-11-14：格子优先画模型，文字降级）

| 项 | 契约 |
|:--|:--|
| `ItemDef.art` | voxel 模型键 `"形状:配色"`（如 `greatsword:gold`）。形状由 `itemArtShape(defId, equip)` 决定：`1xxxx`→巨剑 / `2xxxx`→弓 / `3xxxx`→箭 / `longsword`→长剑，其余按 `EquipKind` 映射（戒指 / 项链 / 护手 / 头盔 / 胸甲 / 裤子 / 靴子）|
| 配色 | `itemArtKey(defId, quality)` 用品质 → `steel/green/blue/purple/orange/gold`（`白/绿/蓝/紫/橙/暗金`），未知品质回落 `steel`。**同一个模型不同配色**，不给每种品质单独建模 |
| 模型来源 | `assets/game/voxel.ts::itemModel(key)`（同一份文件也供游戏内的手持 / 掉落 / HUD 使用）。本模块**只算键**，不 import 引擎代码，保持零 import |
| 渲染 | `meta-ui/voxel.js`（由 `build-meta-ui.mjs` 从 `voxel.ts` 转出，全局 `MetaVoxel`）把模型画进每个格子的 `<canvas>`，`modelBounds()` 的 `ax/ay` 用来精确居中 |
| `ItemDef.glyph` | **降级用**：宿主没加载 `voxel.js` 时页面才回落到文字字形；正常情况下格子里不得出现字形文字 |
| 名称 | 格子底部保留一行小字名称（品质色），模型是主体；不再显示 `2×3` 尺寸文字 |
| `ItemDef.durability` | 耐久上限（`weapon.xlsx::durability`）；当前值在物品实例的 `durability` 上（`combat/durability.ts` 写）。局外武器槽底部那条细条读这两个值 |
| 消耗品 | `item_type=消耗品`（红药 30002 / 蓝药 30003）：`equip=null`、1×1，模型是 `potion:hp` / `potion:mana`。`registerItemDefs` 按 `item_type` 推 equip 与格子，**不再默认成 2×3 武器** |
| 穿戴合法性（2026-11-15） | `normalizeEquipped(state)`：把 `equip` 与槽位不匹配的物品挪回背包（背包满则丢弃），`runInventoryFrom()` / `bringBack()` 都调用它。**只有武器能进武器槽**，拾取侧由 `combat/run-inventory.ts::collectDrop()` 保证 |
| 悬停信息卡（2026-11-15 用户要求 / 2026-11-17 改伤害口径） | 鼠标移到**背包格 / 仓库格 / 已穿戴槽**上，弹一张卡：名字（品质色）+ `item_type · 品质 · 攻击方式` + **伤害（实例值，一个数）** + 耐久（当前/上限 + 彩条，损坏时红字提示「伤害按空手算」）+ 格子大小。内容来自 `ItemDef`（表驱动的只读副本）+ 实例上的 `durability` / `damage` / `affixes`，**页面不 join 表**；节点上挂 `data-tip-def` / `data-tip-dura` / `data-tip-dmg` / `data-tip-uid`，`render()` 重建节点也不会失效（`document` 上委托 + `mousemove`）。**伤害不再显示区间**（用户 2026-11-17：「面板还显示一个范围，没有显示随机后的值」）：有实例 `damage` 就显示那一个数，没有（局外演示剑 / 老存档）显示**中值** —— 战斗代码对这两种情况用的正是中值。拖拽中不弹卡。局内背包浮层同样生效（`shell.css` 把 `.item-tip` 排除在"战斗全隐藏"之外） |

## 装备词条（设计 7.1 第一批，2026-11-17）

| 项 | 契约 |
|:--|:--|
| 规则正本 | `assets/meta/affix.ts`（**零 import**，数据由调用方传入）。页面侧将来由 `build-meta-ui.mjs` 转成 `meta-ui/affix.js`；Worker 侧直接读 `resource/generated/affix.ts` |
| 数据 | `tables/affix.xlsx`（11 条：`stat` / `scope` / `quality_min` / `value_min` / `value_max` / `weight`）+ `tables/affix_slot.xlsx`（品质 → 条数：白 0 / 绿 1 / 蓝 2 / 紫 3 / 橙 4 / 暗金 4） |
| 归属 | **属于 `ItemInstance.affixes`，不属于 defId**。同一个 `10003` 可以是锋锐 +6%，也可以是坚韧 +8%；不在 `weapon.xlsx`，任何地方都不得按 id 反查词条 |
| 三条硬约束 | ① 同一条 `stat` 在一件装备上**最多一次**（1）；② **白装 0 条**（白装是入场兜底，不给强度）；③ 词条按 `scope` 锁部位（武器 / 护甲 / 首饰，`any` 通用） |
| 条数不足 | 池子空了就**少出**，不补位、不重复 stat。暗金在护甲上常常只有 3 条，这是预期 |
| 掷骰时点 | **掉落时**一次（`attack.ts::damageSkeleton` 用 `s.rng`，与掉落池共用同一序列 → 同 seed 可复现）；拾取 / 拖放 / 存档**不重掷** |
| 跨堆 | 词条与耐久走同一条路：`Drop.affixes` → `collectDrop(...affixes)` → 实例 → `RunLoadout` → 存档。四处拷贝都以「除格子坐标外全部跟随 + 数组深拷贝」实现（`instanceOf` / `clonePlaced` / `relicOf`） |
| 遗物 | `DeathDropItem.affixes` / `LeftoverItem.affixes`：**死一次词条不消失**，捡回来还是那一把 |
| 生效规则 | `gearAffixTotal(gear, stat)`：**双武器槽只算激活那把**，其余 8 槽全算；背包 / 仓库不算 |
| 生效点 | `dmg_pct` → 普攻与远程（`weaponDamage(defId, gear)`）；`hp_pct` / `mana_pct` → 出征时 `applyStarMods()`、局内 `stepAll()` 帧末 `syncPlayerVitals()` **实时收敛上限**（当前血蓝等比缩放，见 `combat/CONTEXT.md`「上限实时收敛」）；`range_px` → 近战范围 / 弹道射程（损坏武器不给）；`dodge_cd_pct` → `applyDodge()` 的冷却 |
| sanitize | 读存档 / 收跨堆消息过 `sanitizeAffixes()`：丢未知 id、丢非有限值、同 stat 裁到第一条。**不重掷** |

## 恒定伤害属性（2026-11-17 用户纠正，与词条同通路）

> 展示口径：信息卡显示**实例值**（`ItemInstance.damage`），没有实例值时显示表里的
> **中值**（`(damage_min + damage_max) / 2`）—— 与 `weaponDamage()` 战斗侧完全一致，
> **不许**再把 `min – max` 区间画给玩家看（那是表的属性，不是这件装备的属性）。

武器**基础伤害不再是攻击时按区间现随机**，而是这件武器生成时掷一次、当场定死的实例属性。

| 项 | 契约 |
|:--|:--|
| 归属 | `ItemInstance.damage`（可选整数）**属于实例、不属于 defId**。同一把 `10006` 两件可以分别是 271 和 388；不在 `weapon.xlsx` 里查「当前值」 |
| 掷值 | `combat/loot.ts::rollWeaponDamage(defId, rng)` 从 `weapon.xlsx::[damage_min,damage_max]` 掷整数；唯一调用点是三个掉落生成点（怪物死亡 / 砸箱 / 遗物不带新掷），与词条共用 `s.rng` 同 seed 可复现 |
| 跨堆 | 与 `affixes` / `durability` 同一条路：`Drop.damage` → `collectDrop()` → 武器槽 / 背包 → 遗物 → 存档。`instanceOf()` 自动跟随；显式白名单 `wearWeapon` / `shell-bridge::relicOf` / `result.lost` 都必须带它 |
| 生效 | `combat/run-inventory.ts::weaponDamage(defId, gear)` 优先读激活槽实例 `damage`，再乘 `dmg_pct` 词条；**没有字段**（老存档 / 演示剑）回落旧中值，向后兼容 |
| 红线 | 攻击时不得现算区间；任何一次拷贝漏字段都会让这件剑过一道界面后「变回中值」。对应 combat 不变量 73 |

**这一批没做**（别当成已完成）：套装词条（凑齐生效）、独立词条 = 技能附加词条（仅最高品质）、
**词条重铸**（每件 1–3 次、扣金币）、收藏品与金币产出。三层词条届时共用同一个 `affixes` 容器，
只需在 `AffixRow` 上加 `kind`。

## 收藏品与金币（设计 5.1 / 5.2 第一批，2026-11-17）

| 项 | 契约 |
|:--|:--|
| 收藏品 | `item.xlsx` 的 `4xxxx` 77 件（2026-12-05 重写，古希腊神话主线）。**纯换金道具**：不可装备、不参与战斗、**不可叠**；7 种尺寸齐全，按"小件低品质多、大件高品质多"倾斜分布；模型 `treasure:<品质色>`（`voxel.ts::treasureShape`，方孔钱） |
| 公共属性 | `item.xlsx` 每行都有 `quality / sell_price / cols / rows / desc / lore`，武器与消耗品也不例外；`weapon.xlsx` 只留战斗属性。暗金才写 `lore`。`ItemDef` 上的同名字段只是注入后的只读副本 |
| 掉落入水口 | `loot_drop.xlsx` 三级抽取（类别 → 品质 → 具体物品，2026-12-09）；`ensureItemCatalog` 与 `inject-shell` 都把 item 行注册进物品目录 |
| 卖出规则 | `assets/meta/trade.ts`（**零 import**）两条链路：**单件出售** `unitPriceOf(rows, defId)` + 页面 `M.removeItem`；**一键卖出** `previewStashSale` / `sellStashBelow(hold, rows, belowQuality)` 只扫 `hold.stash`（当前仓库页的引用别名）、只收收藏品、品质**严格低于**阈值，原地 `splice`，返回 `{ gold, lines }`。预览与实际共用同一个 `stashHits`，金额不会分叉；rows 由宿主注入 `MetaShell.authoredItems` |
| 白名单 | 一键卖出只认 `item_type === '收藏品'`；单件出售认 `收藏品 / 武器 / 护甲 / 弹药 / 消耗品`（2026-12-10 起弓箭、红蓝药、维修锉刀点一下也弹「出售」按件换钱）。价格一律读 `item.xlsx::sell_price`，一叠按 `M.itemCount` 件结算。**一键卖出仍然不碰补给**。旧的 `sellTreasure`（三容器全卖）只留作历史护栏，UI 不再挂它 |
| 金币 | `host.wallet = { gold }`（主窗口）。唯一来源是出售物品；存档写进 `extra.wallet`（余额 0 不写字段），`decodeExtra` 读回。**没有宿主时不落盘**（沿用"本地零存盘"约定） |
| UI | 顶栏「卖出收藏品」按钮**已删**（2026-12-09）。仓库页标题行：品质下拉（`绿/蓝/紫/橙/暗金`）+「一键卖出」+「整理仓库」；背包栏标题行：「全部挪到仓库」。一键卖出先出自绘二次确认「一键卖出低于 XX 品质的收藏品，共 N 件，可获得 XX 金币，是否确认？」；点击格子里装备弹「出售 / 穿戴」，收藏品 / 弓箭 / 药水 / 锉刀只弹「出售」，已穿戴物品**只在局外**弹「脱下」（默认脱到当前仓库）。全部操作**局内禁止**（`tradeReady` 判 `runMode`） |
| 幂等 | 卖第二次是 0，不会凭空生钱。`sortStash` 调 `assets/meta/stash-sort.ts::compactStash`：按行优先把当前页前缀连续填满（允许旋转），在填满前提下品质靠前；多组确定性启发式取「连续填满格数最多 → 放入件数最多 → 品质序列字典序」最优解，放不下的保持原位；`bagToStash` 能塞多少塞多少，塞不下的留背包并提示件数 |

**这一批没做**：~~物品堆叠~~（**2026-11-17 已做，见下一节**）、~~商店~~（**同日已做**）、
~~词条重铸~~（**同日已做**，见下面的「词条重铸与修理」）。

## 词条重铸与修理（设计 5.2 / 7.2，2026-11-17）

金币的最后两个出口，也是「废装率高」的唯一缓解手段（7.2）。两块共用一套**实例账本**：
`reforges` / `repairs` / `durabilityMax` 都写在 `ItemInstance` 上，跟着物品跨堆、跨局、进存档。

| 项 | 契约 |
|:--|:--|
| 价目表 | `tables/workshop.xlsx`（`kind / quality / cost / max_times / unit_price / step_pct / max_loss_pct`）。**代码里没有一个价格**；`meta/workshop.ts` 零 import，页面与单测同一份 |
| 重铸语义 | **整件重掷**：条数不变、种类与数值全部重掷。不单条洗 —— 4 条词条的紫装单条计数就等于 12 次，直接破掉「每件 N 次」的上限 |
| 重铸次数 | `ItemInstance.reforges`，上限 `workshop.xlsx::max_times`。**当前全是 1 次**（用户 2026-11-17 定；设计稿 7.2 写的是 1–3 次，取最小值）。价格**不随次数涨**：次数本身就是上限，再叠涨价是双重惩罚 |
| 重铸直接生效 | 扣费 → 新词条立刻写进实例。**没有新旧二选一**（用户 2026-11-17 定）：它是真实的风险支出，不是预览。所以只保留一个弱保护：掷出来和原来**种类完全一样**就重掷，最多 7 次（花钱零变化最难解释） |
| 重铸不碰耐久 | 只改 `affixes` / `reforges`。设计 5.2 把耐久与词条列成两条独立出口，重铸顺手修满等于吞掉一条 |
| 品质从参数来 | `reforge(item, quality, ...)` —— **实例上没有 quality 字段**（品质是 `ItemDef` 的展示副本）。从实例读会静默拿到 `undefined` → 被当成未知品质一律拒绝（踩过，见单测「品质由参数传入」） |
| 掷骰注入 | `roll: () => AffixInstance[]`。页面传 `AFFIX.rollAffixes(rows, [{id:quality,count:当前条数}], quality, def.equip, Math.random)`；单测给固定序列。掷出 0 条 = 数据异常 → `failed`，**不扣钱不改物品** |
| 修理价格 | **（2026-12-09 改口径）** `cost = ceil(补回量 × unit_price)`，同一缺口永远同价。`step_pct` 列留表但代码不读，`repairs` 只作次数记录 |
| 修理上限损耗 | **已取消**：`maxLoss` 恒 0、`newMax` = 当前实例上限，修完回到 `newCurrent = newMax`。`max_loss_pct` 列留表但代码不读；`repair()` 不写 `durabilityMax`。「花时间省金币」改由局内三档维修锉刀承担（`combat/CONTEXT.md`「局内维修道具」） |
| 上限硬底 | 实例上限由 `durabilityMax` 自带，修理不改它。`maxDurability <= 0` 的战斗语义是「不参与耐久」，把上限磨到 0 会让一把废武器变成永不磨损 |
| 上限读数 | `inventory.ts::durabilityCap(出厂上限, durabilityMax)` / `durabilityCurrent(cap, durability)` —— **唯一实现**。战斗侧 `durabilityMaxOf()` 与工坊面板都调它，不允许页面自己再 `Math.min` 一遍 |
| 账本字段 | `durability` / `durabilityMax` / `reforges` / `repairs` 全部**缺省不写**（老存档读回 = 没修过）。`instanceOf()` 是黑名单透传，新增字段自动跟随，**不要改成白名单** |
| 可叠性 | 带上面任一账本的实例**不叠**（`isStackable()`）—— 合起来就分不清"这一叠的第二件" |
| UI | 顶栏「工坊」按钮，面板**默认收起**（要先有值得处理的装备）。列表只列**现在能做点什么**的：洗过的 + 修满的会整行消失。买不起 / 已洗过 / 耐久满 = 按钮 `disabled`；局内禁止 |
| 失败不扣钱 | 顺序铁律同 `shop.ts`：先看钱 → 再改物品 → 最后扣钱。`writeBack()` 万一找不到目标容器，页面把金币退回去 |
| 没做 | 套装词条 / 技能附加词条（还没有可洗的对象，`AffixRow.kind` 是给它们留的钩子）；「废装变原料」的材料系统（当前回收 = 单件出售装备 / 一键卖出低品质收藏品换金） |

## 物品堆叠与商店（设计 5.1 / 5.2 第二批，2026-11-17）

### 堆叠

| 项 | 契约 |
|:--|:--|
| 数量 | `ItemInstance.count`（缺省 = 1，非堆叠物品**永不写这个字段**）。数量存在**实例**上，不存 defId |
| 上限 | `item.xlsx::stack_size` → `ItemDef.stackSize` → `inventory.ts::stackLimit()`。箭 10 / 红蓝药 5 / 收藏品 1（2026-12-05 起全部不可叠）/ 武器与护甲 1 |
| 谁能叠 | `isStackable()`：上限 > 1 **且**没有词条 / 耐久 / 掷定伤害。后三者是**实例身份**，合起来就分不出来了（重铸会一次改掉两件） |
| 合堆时机 | **只在入包**（拾取 / 购买 / 补给，`addToBag`）。先填最不满的那一叠，满了才开新格 ⇒ 同一 defId 最多一个碎叠 |
| 不合堆 | 拖放不合并（拖一叠就是一叠）。想验证"一格 5 瓶"就买 5 瓶 / 捡 5 次，不要指望拖两次 |
| 取一件 | `takeFromStack` / `takeOneFromBag`：一叠里扣 1，扣到 0 才删格。**禁止再写 `splice(index,1)`** —— 那是"一箭打光一叠" |
| 件数 | `countOf(list, defId)` / `itemCount(item)`。**格数 ≠ 件数**：UI、贸易、消耗品、弹药、验收全部按件数算 |
| 读档 | `normalizeStackCounts()`：`count` 非正整数 → 清掉（读成 1）；不可叠物品上的 `count` → 清掉；**超量保留不拆**（拆格要空格，修存档不该替玩家搬东西） |
| 跨堆 | `instanceOf()` 一律深拷贝并保留 `count`（出征 / 带回 / 遗物 / 存档自动跟随） |
| 预检 | `bagHasRoomFor(state, defId, n)` 在克隆上真跑 `addToBag` —— 合堆让"还剩几格"很难估，估错就是"钱花了东西没进包" |

### 商店与保险格扩容

| 项 | 契约 |
|:--|:--|
| 价目表 | `tables/shop.xlsx`（`id / name / kind / item_id / qty / price / safe_cols`）。**代码里没有任何价格**；`meta/shop.ts` 零 import，规则与单测同一份 |
| 三种商品 | `kind=potion`（药水，写背包，可多件 / 多瓶）、`kind=item`（弓箭 ×10 / 白档剑·弓·杖，同一条 `buyItem` 路径）、`kind=safe`（保险格扩容，改 `safe_cols`）。`buyItem` 只排除 `safe`，非 safe 即物品 |
| 顺序铁律 | **先看钱 → 再放东西 / 扩容 → 最后扣钱**。`buyItem` 放不进背包返回 `'full'` 且不扣钱；`buySafe` 非"下一档"直接 `'maxed'` 不扣钱 |
| 起始金币 | `shop.ts::STARTING_GOLD`（当前 120，**开发期取值**）。页面与 `platform-store.js` 都读它，没有第二份 |
| 卖出的替代 | 旧的免费「补给药水」按钮**已删除**。补给必须花钱 —— 否则金币没有出口，经济链是断的 |
| 保险格容量 | `InventoryState.safeCols`（缺省 = `SAFE.cols` = 2）。`containerSpec(state, container)` 是唯一读法；**不要改 `SAFE` 常量**（进程级，会把别的存档一起改掉） |
| 上限 | `SAFE_MAX_COLS = 5`，不是平衡值而是版面约束（面板 230px / 格 46px）。档位 3 / 4 / 5 与价格全在 `shop.xlsx` |
| 落盘 | `safeCols` 在 InventoryState 里，跟着同一份 blob 走；`normalizeContainers()` 会把 NaN / 0 / 超上限修回合法值 |
| 金币落盘 | `extra.wallet` **余额 0 也写**（以前省略 0）。省略会让读档走"新号起始金币"兜底，等于每次刷新白送一笔钱 |
| UI | 顶栏「商店」按钮；面板**默认展开**（价目与余额要第一眼看到）；买不起 = 按钮 `disabled` + 角标「金币不足」；`×N` 角标按 `qty>1` 判断（药水 ×5 / 弓箭 ×10 同一套读法）；局内禁止（`runMode`） |
| 没做 | ~~修理 / 词条重铸~~（**2026-11-17 已做，见下一节**） |


## 单页流程与搜打撤契约（2026-11-11）

| 项 | 权威 |
|:--|:--|
| 唯一状态 | 主窗口 `window.MetaShell.state`，meta UI 与 `shell-bridge.js` 都通过 `getState()` / `setState()` 读写**同一对象** |
| 表目录注入 | `inject-shell.mjs` 把 `generated/item.ts` + `generated/weapon.ts` **按 id join** 成 `authoredItems` 写入 `MetaShell`（品质 / 伤害来自 weapon 表）；`meta-ui/index.html` 在 `registerItemDefs` 可用时注册 |
| 出征 | `takeIntoRun(lobby)` 复制 `bag + equipped` 成 `RunLoadout` 并**清空局外**，经 `BroadcastChannel('forgeax-arena-run')` 发 `deploy { seed, loadout }` |
| 局内拾取 | **完全在 Engine Worker 堆内**：`combat/run-inventory.ts::collectDrop()` 优先写 `equipped` 空武器槽，其次 `addToBag()` 占局内背包格子；满则掉落物留地上。Worker 回 `runState` 快照给只读面板 |
| 结算 | `result.loadout`（通关整份）→ `bringBack(lobby, loadout)` 覆盖回局外；阵亡时主窗口改用 `result.kept`（**保险格里的背包物品**，主线阵亡是整份），其余由 `result.lost` 进副本遗物槽；中途退出走同一条 `splitOnDeath()` 规则但**不形成遗物**。`stash` 永远保留 |
| 报告 | 没有 `SettlementReport` / `unregistered` / `overflow`：物品不是「找回来的」，搬入时整份复制、通关整份搬回、失败整份丢弃 |

### 出征 / 战斗 / 结算的阶段表（2026-11-14 由 HANDOFF 迁入）

主窗口 `window.MetaShell.state` 是**局外 `InventoryState`**；Engine Worker 的 `GameState.runInventory`
是**局内 `InventoryState`**（`stash` 恒空）。两个 JS 堆只经同源 `BroadcastChannel('forgeax-arena-run')`
传结构化克隆的快照。

| 阶段 | 行为 |
|:--|:--|
| 局外 | 配装 / 拖放；**新开局仓库是空的**（装备全靠局内捡）。顶栏只有「出征 / 返回局外 / 背包」，**没有怪物数量输入** |
| 出征 | `M.takeIntoRun(lobby)` 复制 `bag + equipped` 成 `RunLoadout` 并**清空局外这两处**（`stash` 不动）→ 发 `deploy { seed, loadout, kind:'pvpve' }`（**没有任何数量字段**；`kind` 见 `combat/extraction.ts`）→ Worker `setArena(state, arena)` 切正式 LDtk 图并 `makeRunInventory(loadout)`；主窗口 `host.enterRun(loadout)` 把角色面板切成只读快照；战斗态隐藏 meta 面板且 `#fx-shell` 指针透明 |
| 战斗拾取 | 显式点击掉落物 → 走近才拾取；`combat/run-inventory.ts::collectDrop()` 在 **Worker 堆内**优先写 `equipped` 空武器槽，其次 `addToBag()` 占真实 2×3 格，背包满则留在地上。Worker 每帧比签名，变化才发 `runState` |
| 局内换装 | 仓库面板隐藏且拖放被拦截；拖放与 1/2 一律走 `runCommand { action: place / equip / unequip / active }`，Worker 校验后回 `runState`；**局内快照永不写平台 KV** |
| 撤离 / 通关 | `result { outcome:'extracted' \| 'cleared', loadout }` 带**整份局内状态**，主窗口 `M.bringBack(lobby, loadout)` 整份覆盖回局外；不找格子、不新建实例、不统计 overflow。`extracted` = 从传送门走掉（正式玩法），`cleared` = 主线清场；**两者都算成功**，壳层文案不同（`撤离成功` / `通关`） |
| 阵亡 / 超时 | `result { outcome:'gameOver', loadout: null, kept, lost, deathAt, deathDropLeft }`，`reason:'dead'` 或 `'timedOut'`。主窗口 `bringBack(lobby, kept)`：**保险格里的背包物品（主线阵亡是整份）**；其余按关卡类型处理 —— 副本写进遗物槽（下次进本捡回一次），搜打撤直接消失。`stash` 保留。900 秒没撤离与被打死同罚，日志文案不同（`阵亡` / `超时未撤离`） |
| 中途退出 / 刷新 / 关预览 | 发 `abort`，Worker 丢弃局内状态；主窗口用最后一个 `runState` 快照按 `splitOnDeath()` 结算**保险格**（不用等 Worker 回消息 → 不形成遗物）。无宿主不写盘，刷新恢复不了局内物品 |

`RunLoadout = { bag, equipped, activeWeaponSlot }` 是**唯一**跨堆载荷：没有 `borrowed`、
没有 `carriedUids` / `lootItemIds` / `findFirstFit` 还原式入库，也没有 `overflow` / `unregistered`。

## 保险格与遗物槽（设计 4 / 5.2，2026-11-15 深夜）

| 项 | 契约 |
|:--|:--|
| 保险格容器 | `InventoryState.safe: PlacedItem[]` + `CONTAINERS.safe = SAFE`（**2 列 × 1 行**）。它**不是背包里的一块区域**（2026-11-15 用户纠正：要像三角洲的保险箱那样独立），所以背包仍是完整的 5×8 = 40 格 |
| 自动拾取 | `addToBag()` 只写 `bag`，结构上碰不到保险格 —— 「补给 / 拾取被静默保险」这个 bug 不可能再出现 |
| 移动 | 背包 ↔ 保险格 ↔ 仓库都是同一条 `placeItem(state, uid, container, col, row)`；局内 `RunCommand` 的 `place` / `unequip` 必须带 `container`（`'bag' \| 'safe'`，本局没有仓库），缺省按背包处理（旧载荷兼容） |
| 只保保险格 | 穿戴中的 10 个槽**永远算风险**，不参与保险 —— 这是设计 4「带什么下场」的核心取舍 |
| 阵亡分割 | `splitOnDeath(state) -> { kept, lost }`：`kept.safe` 就是保险格里的东西，`kept.bag/equipped` 恒空；`lost` 是背包全部 + 全部穿戴。纯函数，两个堆共用。**主线不调用它**（`combat/death-drop.ts::settleOnDeath()` 直接整份带回） |
| 载荷 | `RunLoadout.safe?: PlacedItem[]` 跟着出征 / 撤离 / 阵亡结算走；`takeIntoRun()` 会把局外 `safe` 一起清空（和 bag / equipped 一样） |
| 老存档 | v1/v2 没有 `safe` 字段：`normalizeContainers(state)` 在读存档 / 建状态时补空数组（`platform-store.js::apply()` 调用） |
| 遗物槽 | 主窗口 `window.MetaShell.deathDrop = { stage, x, y, items: [{ defId, durability? }] }`，随存档 v3 的 `envelope.extra` 落盘（`account.ts::encodeSave(state, progress, extra)` / `decodeExtra()`）。空槽不写字段 |
| 摆回地图 | 出征时 `deploy.deathDrop` → `combat/death-drop.ts::spawnDeathDrop()`（间距 44×30、过 `nearestWalkable`、带冷白环）。只有 `kind:'dungeon'` 会发送 |
| 一致性 | 遗物的耐久跟着 `Drop.durability` 走到 `collectDrop(..., durability)`，**捡回来还是磨过的那把**（5.2 的出口） |

- **中途退出也结算保险格**（用页面里最后一份 `runState` 快照），否则「主动退出比战死更亏」会逼玩家去送死；
  但退出**不形成遗物**（没死就没有尸体）。
- **再死一次 = 新遗物覆盖旧的**；PVPVE / 主线阵亡同样清空旧遗物槽（一人一具尸体）。

`file://` 双击页仍走 `createInventoryState()` 缺省路径，`MetaShell` 钩子只在 4174 注入页生效；
两条入口共用 `meta-ui/inventory.js` 生成物与 `inventory.ts` 唯一逻辑源。
`scripts/inject-shell.mjs` 把局外 UI 注入 `dist/index.html`（`build` / `play` / `package` 都会重建 `dist/`，
所以注入必须是全流程最后一步，`verify-all.sh` 放在 `package` 之后），
CSS 由 `scopeCss()` 限定到 `#fx-shell`；`--check` 防注入块漂移。

### Builder 产物链（2026-11-11 晚，发布到造化平台的前提）

`forgeax project package` 内部**重新 build 覆盖 `dist/`**、没有 post-build hook，`verifyDist` 还逐字节校验
产物，所以「先注入再打包」在引擎侧做不到。但 Game Builder 的 `buildForgeaxPlayer`
（runtime `cli.js:24817`）**优先执行工程 `package.json#scripts.package`**，这是官方留给工程的唯一接缝：

| 步骤 | 负责 |
|:--|:--|
| ① `forgeax project package` 产出纯净 Web ZIP | `scripts/package-with-shell.mjs` 调官方 CLI |
| ② 解包 / 重打包 ZIP 容器 | `scripts/zip-io.py`（Node 无内置 ZIP；内容决策不放在这里） |
| ③ 壳层写进 `index.html` | `inject-shell.mjs` 导出的 `injectInto(html)`（与 4174 同一份块） |
| ④ 同步 `forgeax-dist.json` 里 `index.html` 的 `bytes` / `sha256` | `package-with-shell.mjs` |
| ⑤ 输出 `--output` 指定路径 | Builder 之后解包到 `.game-builder/artifacts/forgeax-player` |

Builder 解包后往 `<head>` 注入 `data-zaohua-platform-init` 平台 bootstrap（`html.replace` 只替换引擎的
module script），壳层在 `</body>` 前，两者互不干扰。实测玩家产物 `index.html` 同时含
`FORGEAX_META_SHELL_BEGIN` 与 `data-zaohua-platform-init`，必需校验 5/5 通过。
`inject-shell.mjs` 带 CLI 守卫：import 它不会碰 `dist/`，4174 注入行为不变。

## 平台身份与 KV 存档契约（2026-11-11 晚改造，替换原「本地账号」节；同日按用户结论再收紧）

用户拍板：删掉自研注册/登录，直接用造化平台玩家身份；存盘按平台 KV。
随后重申收口：**发布到造化平台之前没有平台用户与云存储能力，本地只验证基础玩法，不验存盘与鉴权；
所有本地存盘逻辑与相关断言全部删除，平台云存档代码保留、上线后再验**。

| 项 | 权威 |
|:--|:--|
| 身份 | `user.current` → `user.getCurrent()`，平台容器按用户命名空间隔离；游戏内无注册 / 密码 / 登录，`meta-ui/auth-ui.js` 已删除，`#fx-auth` 遮罩与「未登录禁止出征」一并取消 |
| 存储 | **单 key `forgeax.save.v1` + 一个纯 JSON blob**：v2 是 `{schemaVersion:2, state, progress}`，`state` = 整个 `InventoryState`，`progress` = 星图进度（等级 / 经验 / 点亮节点 / 首通）。平台不解析结构，schema / 版本 / 迁移由 `assets/meta/account.ts` 独占 |
| 写路径 | `shell-bridge.js#syncBadge()`（唯一 `onRender` 钩子）每次 `render()` → `MetaStore.persist()` → `writeSave()` → 写队列（串行 + 合并，防止旧写覆盖新写） |
| 读路径 | ESM 入口 `zaohua-platform-init.js` await `storage.get(SAVE_KEY)` → `MetaShell.mountPlatformStore({ userId, initial, read, write })`；`initial` 是已 await 的值，经典壳层不处理 Promise |
| 时序 | **经典壳层脚本先于 deferred ESM 模块执行**：`meta-ui/platform-store.js` 暴露 `mountPlatform()` 但**默认休眠**（写队列为 `null`），由 ESM 推下已 await 的 `initial` 后才建立写队列并重建状态；壳层不处理 Promise |
| 数据容错 | `decodeSave()` 接受 `schemaVersion` 1..`SCHEMA_VERSION`（v1 老存档照常读背包，只是没有星图），对 null / 非对象 / 版本超前 / 结构损坏一律回退 `createInventoryState(3)`；`decodeProgress()` 只认 v2，返回原始值，由 `talent::sanitizeProgress()` 逐条校验（丢未知节点 / 丢前置不成立 / 按预算砍超额 / 等级夹范围）；`encodeSave()` 强制 `JSON.parse(JSON.stringify(...))`，因为宿主预览 `structuredClone` 与平台 `JSON.stringify` 对 Date/Map 行为不同 |
| 本地（无宿主） | **完全不存盘**：首屏用独立页已初始化的默认 `InventoryState(3)`，`MetaStore.persist()` 直接返回。没有本地 adapter / 镜像 key / `local-dev` 身份 / `simulateRefresh()`；顶栏玩家名 `—`、存档徽标隐藏 |
| 验证边界 | **本地只验基础玩法**（`verify-shell.cjs` 里 1 条 `noLocalSave` 断言保证无宿主时零写入）+ 平台 KV 纯逻辑单测（envelope / 结构校验 / 版本兜底 / 写队列，用 mock bridge 不落盘）；**存盘本身、账号隔离、跨设备恢复发布到平台后才验** |
| 引擎同步 | 登录遮罩删除后 Worker 的 `lock` / `unlock` **无生产者**（保留为协议兼容）；平台 pause/resume 走独立 `paused` 冻结位 |

`assets/meta/account.ts` **零 import**，与 `inventory.ts` 一样由 `scripts/build-meta-ui.mjs`
转译成普通脚本 `meta-ui/account.js`。`platform-store.js` 与 `account.js` 只由 `inject-shell.mjs` 注入 4174；
**独立双击页不引用这两个文件**，保持 `file://` 可开、无服务器、无身份依赖（该页仍是演示页，
改动不进存档 —— `file://` 与 `localhost:4174` 不同源，这是刻意的取舍）。

### 星图（局外养成，2026-11-15 第四批，设计 6.1–6.4）

| 项 | 权威 |
|:--|:--|
| 规则 | `assets/talent/index.ts`（零 import）→ `meta-ui/talent.js`（`build-meta-ui.mjs` 生成）；页面只调用，不复制规则 |
| 数据 | `tables/constellation.xlsx` / `starmap.xlsx` / `level.xlsx` / `combat_rule.xlsx` 的生成物由 `inject-shell.mjs` 注入成 `MetaShell.constellations / starmap / levels / starRule`；**页面里没有第二份数值** |
| 面板 | `meta-ui/index.html` 的 `#star-panel`（**在 `#fx-bag-content` 之外**）：**星座卡片**按表里的 `x/y` 排布、**不画任何连线**；上方是六色亲和条；显示等级 / 经验条 / 点数余额 / 免费洗点 |
| 只能在局外 | 战斗态下 `#fx-shell.fx-in-battle > *:not(.fx-bar):not(#fx-bag-content)` 直接隐藏面板；`pickStar()` / 洗点按钮也各自拦一次 `host.isRun()` |
| 出征 | `deploy.stars = { skills: unlockedSkills(), nodes: effectsOf() }` —— 点亮顺序即技能栏顺序 |
| 结算 | `grantRunProgress()`：`grantXp(progress, result.xp)` → 升级；成功则 `awardClear(progress, result.stage)` 记主线首通；随后 `host.renderStar()` 并写回存档 |
| 独立页 | `meta-ui/index.html` 双击打开时**没有注入数据**，面板自动隐藏（`#star-panel[hidden]`），背包演示不受影响 |

## 战局内背包契约（2026-11-11，用户选择：不冻结 + 立即生效）

- `meta-ui/index.html` 把 `.layout`（装备栏 / 背包 / 仓库）包进 `#fx-bag-content`；
  **没有待分配区**（`loose` 已删除），战斗中按 **B / I**（或顶栏「背包」按钮）打开，
  以右侧浮层显示，ESC 关闭。
- **不冻结**：`#fx-shell.fx-in-battle` 仍 `pointer-events:none`，只有浮层 `auto`；
  浮层外的点击照常打到 ForgeAX canvas，怪物继续追击；**局内背包本身不发 pause/freeze**
  （平台 lifecycle 的 pause/resume 是另一条独立契约，见下节）。
- **立即生效**：`syncBadge()` 比较 `equipped[0/1]` 与 `activeWeaponSlot` 的基线，仅把**发生变化**的槽
  经 `BroadcastChannel` 发 `equip { slots: [bool|null, bool|null], activeWeaponSlot }`；
  `null` ＝「保留该槽出征时借出的武器」，避免把借出装备覆盖掉。
- `game.pack.ts` 收到 `equip` 后直接改 `state.weaponSlots` / `activeWeaponSlot`，本局伤害与攻击距离立刻变化。
- **两份状态边界（2026-11-13 续三）**：`inventory.ts` 是零 import 的**无状态规则库**，主窗口与
  Worker 各自持有一份 `InventoryState`；跨堆只传 `RunLoadout` 快照，绝不共享引用。局内快照不写平台 KV
- **局内换装不走布尔档**：`equip { slots, activeWeaponSlot }` / `weaponLoot` / `slotLootItemIds` /
  `settleRun()` / `overflow` 都是**续三之前的历史协议，已删除**；现行只有 `runCommand` 与
  `runState` 快照，通关整份搬回、失败整份丢弃。

## 平台 lifecycle 契约（2026-11-11 晚，发布准备）

- **入口唯一**：`assets/runtime/zaohua-platform-init.js` 是 Builder 编译的非 Pack ESM 入口，
  声明 `['game.loading','game.lifecycle','user.current','storage']`、调 `game.loading()`、
  `lifecycle.register()`，await `user.getCurrent()` / `storage.get(SAVE_KEY)` 后把身份与存档
  推给 `MetaShell.mountPlatformStore()`，并在 Worker 广播 `ready` 后发一次 `game.loaded()`。
  Pack / HTML 入口都不行（apply 晚于 `app.start()`，Worker 无 `window.PlatformClient`）。
- **adapter 在壳层**：`shell-bridge.js` 挂 `window.MetaShell.platformAdapter`，
  `pause()` / `resume()` 经 `forgeax-arena-run` 频道发 `pause` / `resume` 消息，
  `getState()` 返回 `{paused}`；收到 `ready` 时补发一次 `pause`（BroadcastChannel 无积压）。
- **Worker 独立冻结位**：`game.pack.ts` 的 `paused` 与 `locked` 完全独立；
  `paused` 只让每帧跳过 `step()` 与结算，**不 reset 任何局内状态**。登录遮罩删除后
  `lock` / `unlock` 分支保留但**没有生产者**，`paused` 是唯一的冻结来源。
- **局内背包不冻结**：B / I 打开的浮层不发 pause，怪物继续追击；这里新增的 pause
  只来自造化平台宿主的生命周期指令，两者语义不同。
- **护栏**：`verify-shell.cjs` 的 2 条平台断言（40 条总数）验证 adapter 状态翻转与
  `pause`/`resume` 频道消息确实送达模拟 Worker；改这块必须保持这两条为绿。

## 旧骨架

`index.ts` 的 `Wallet` / `Inventory(capacity)` / `MetaNode` / `MetaProgress` 是最早的容量式占位，
`meta.test.ts` 仍在保护它们。**格子背包以 `inventory.ts` 为唯一权威**，两者不互通；合并/删除需先改测试并说明。

## 对外接口

`inventory.ts`：`BAG` / `STASH` / `CONTAINERS` / `ITEM_DEFS` / `EQUIP_SLOTS` / `WEAPON_SLOT_INDICES` /
`createInventoryState` / `itemDef` / `canPlace` / `findItem` / `placeItem` / `moveItem` /
`equipItem` / `unequipItem` / `setActiveWeapon` / `activeWeapon` / `coveredCells` /
`findFirstFit` / `addToBag` / `removeItem` /
`registerItemDefs` / `takeIntoRun` / `bringBack` / `runInventoryFrom` / `loadoutFromRun`
（+ `GridSpot` / `AuthoredItem` / `BorrowedLoadout` / `Settlement` / `SettlementReport` 类型）。
**没有 `loose` / `unplaceItem` / `ContainerId='loose'`**；`Settlement` 字段是
`{ outcome, lootItemIds, carriedUids }`。

`account.ts`：`SAVE_KEY` / `SCHEMA_VERSION` / `encodeSave` / `isValidInventoryState` /
`decodeSave` / `decodeProgress` / `readSave` / `createSaveQueue` / `writeSave`
（+ `SaveEnvelope` / `SaveAdapter` / `SaveQueue` 类型）。全部**同步**、零 import；
`isValidInventoryState()` 只校验 `bag` / `stash` 数组与 `equipped` 长度（**不校验 `loose`**）。

## 依赖方向

`inventory.ts` 与 `account.ts` 都 **零 import**（纯逻辑，可独立转译到浏览器）。禁止 import `combat/` / `battle/` 实现。
`account.ts` 不认识 `InventoryState`，存档用 `unknown` 承载，避免耦合与循环依赖。
`meta-ui/index.html` 只能调用 `window.MetaInventory` 的导出，不得复制业务规则。

## 独立验收

```bash
./node_modules/.bin/vitest run assets/meta/__tests__      # 127 条（inventory 20 + stack 16 + workshop 20 + affix 19 + account 14 + shop 10 + run-settlement 10 + insurance 8 + trade 11 + meta 3）
node scripts/build-meta-ui.mjs --check                     # 生成物（inventory / account / talent / affix / trade / shop / voxel）与源码同步
node scripts/verify-meta-ui.cjs                            # 独立页面 22 条（13 条真实拖放 + 像素断言 + 悬停信息卡 + 商店 2 条 + 工坊 2 条），并截 artifacts/verify/meta-ui-workshop.png
node scripts/inject-shell.mjs --check                      # dist 注入块与源同步
node scripts/verify-shell.cjs                              # 4174 单页 73 条（含一键卖出二次确认 / 单件出售 / 穿戴脱下 / 整理 / 批量挪 / 金币落盘 / 词条信息卡）
```

`scripts/build-meta-ui.mjs` 把 `inventory.ts` / `account.ts` / `game/voxel.ts` 用 `ts.transpileModule`
转成普通脚本写入 `meta-ui/inventory.js` / `meta-ui/account.js` / `meta-ui/voxel.js`
（已提交，保证双击 `file://` 可开，无 ESM / 无 CORS / 无打包器）。`voxel.ts` 因此必须保持**零 import**：
它一旦引入引擎依赖，独立页面与注入壳层就都编译不出来。
改了 `.ts` 必须重跑；`verify.sh meta` 会自动拦住漂移。

## 待办（用户后续决定，本轮未做）

- 局外**天赋**接入同一份存档（用户提到「装备天赋」，本轮只做装备 / 背包 / 掉落互通）。
- 旧容量式 `Inventory` 骨架的迁移或删除。
- `bytes` 导出（当前表转换产物是 TS 常量数组）。
- 平台云存档的**首次真实读写、跨设备恢复与多账号隔离**实测（用户明确：发布到造化平台后再验，本地不验；本地连存盘行为都不验）。
- 引擎启动失败（fatal path）时启动遮罩仍会拦截 top bar 的点击，需要时再决定是否把壳层加入白名单。
- ~~正式 Web ZIP 在壳层注入之前打包，不含单页流程（含身份与局内背包）~~ — **2026-11-11 晚已解决**：
  `scripts.package` 由 `package-with-shell.mjs` 接管，Builder 预览 / 上传的玩家产物已带壳层（见上节）。
  **`verify-all.sh` 的 `package` 步骤也已改走同一脚本**：`--json` 模式下 stdout 只输出一行
  `{"ok":true,...}`（`run_json` 契约）、引擎自身 JSON 转 stderr，并重算与重打包字节匹配的 `.zip.sha256`；
  验收包 `artifacts/verify/forgeax-game-web.zip` 含壳层，另有断言检查 marker + manifest。`release/` 不被验收改动。

已完成（2026-11-11）：Excel 表 → `generated/*.ts` → `registerItemDefs`；局外↔战斗 4174 单页连续流程与搜打撤结算；
**平台玩家身份 + 单 key KV 云存档（本地零存盘，上线后才验）** + 战局内不冻结且立即生效的背包换装。
（中间曾做过一版「本地多账号注册/登录」与一版「本地镜像存盘」，2026-11-11 晚按用户要求依次整体删除。）

已完成（2026-11-12）：**删除 `loose` 与「待分配物品」UI，收口为 `equipped` / `bag` / `stash` 三处**；
仓库默认空（2026-11-17 删掉起步的三把长剑，`createInventoryState()` 默认 `seedSwords = 0`）；
局内拾取改显式点击且经 `pickup` / `pickupAck` 占真实背包格；
`Settlement` 拆 `lootItemIds` + `carriedUids`，满仓只进 `overflow` 报告、不再静默转移。
