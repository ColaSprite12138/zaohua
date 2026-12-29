# 造化 · 2.5D 搜打撤

> 基于 **ForgeAX Engine 0.4.19** 的 2.5D 俯视角、体素画风**搜打撤（Extraction Looter）**游戏工程。
> 本文件只做**项目介绍与指路**（2026-12-29 重写，替代此前堆积历史变更的长版本）。
> 功能契约以 `assets/<模块>/CONTEXT.md` 为正本，跨模块红线、保护清单与验收基线以
> [`HANDOFF.md`](HANDOFF.md) 为正本；动手改代码前先读这两处。

---

## 这是什么

战斗手感对标暗黑破坏神 / Grim Dawn，风险规则对标逃离塔科夫：带装备下场、打怪夺宝、
从传送门撤离，把战利品带回局外变成下一局的筹码。阵亡则带入的装备与本局战利品全丢
（保险格里的除外）——**装备是消耗品，不是奖杯**。

| 维度 | 选择 |
|:--|:--|
| 视角 / 画风 | 2.5D 俯视角；体素方块美术（`assets/game/voxel.ts`，规格见 [`docs/art-style.md`](docs/art-style.md)） |
| 战斗节奏 | 技能驱动、普攻为辅；无暴击、无部位判定，胜负来自技能释放、躲避、招架与地形 |
| 风险结构 | 全掉落（保险格除外） |
| 成长结构 | 等级 + **星图**（42 星座 / 168 节点、亲和门槛、免费洗点），横向铺开而非纵向堆数值 |
| 玩家关系 | 主线 / 副本单机；**搜打撤 PVPVE 支持联机**（最多 4 人同局） |

**一句话循环**：局外配装 → 出征 → 打怪 / 砸可破坏物 / 抢事件 → 攒货 → 传送门撤离 → 局外养成、交易、再下场。

三个设计支点（详见 [`docs/design/c00-overview.md`](docs/design/c00-overview.md)）：
给纯 PVE 玩家一条完整路径（产出有硬上限）；装备不做终极追求；靠机制而非数值碾压分胜负。

## 玩法与模式

| 模式 | 内容 | 死亡规则 |
|:--|:--|:--|
| 主线 `story` | 有剧情、可重复体验，给星图点与永久解锁 | 不掉装备 |
| PVE 副本 `dungeon` | 纯 PVE 刷装备，品质有硬上限 | 原地掉落，可回去捡回一次 |
| 搜打撤 `pvpve` | **带装备进场**、高价值产出、玩家互相抢；也是唯一联机模式 | 带入物品与战利品全丢（保险格保留） |

没有纯 PVP 模式：一切 PVP 都发生在有怪的地图里，且副本与 PVPVE **共用同一张地图**。
单局有倒计时与分批开启的传送门，撤离需要在门圈内完成一段引导；阵亡与超时都按该模式的
死亡规则结算。

**联机**：`pvpve` 走造化平台房间（项目 `maxPlayer: 4`），快速匹配由局外大厅发起；
模拟采用**确定性锁步帧同步**——服务器定序、客户端演算、只同步输入，服务器不跑模拟、
不裁决伤害。口径见 [`docs/net-sync-design.md`](docs/net-sync-design.md) §1.1，
协议与服务器职责见 [`docs/net-sync-v2.md`](docs/net-sync-v2.md)，
撮合与房间规则见 [`docs/pvp-matchmaking.md`](docs/pvp-matchmaking.md)。

## 现在能玩什么

按子系统列主要已落地内容；**逐项状态与「哪些还是纸面」以
[`docs/design/c15-implementation.md`](docs/design/c15-implementation.md) §15.0 和
`c00-overview.md` §0.1 为准**，别重复做已完成项。

| 子系统 | 已落地要点 | 落点 |
|:--|:--|:--|
| 战斗 | 点击移动 / 锁定普攻、7 格技能栏 + 法力 / 读条与打断、38 条技能、17 条状态与 5 条元素反应、指向性与非指向性弹道、怪物技能表驱动、装备词条与耐久 | `assets/combat/`、`assets/resource/tables/skill.xlsx` 等 |
| 单局 | 撤离 / 结算、可破坏物与声响惊醒、沉睡怪与撤离期守门、掉落飞行与显式拾取 | `assets/combat/extraction.ts` / `destructibles.ts` / `state.ts` |
| 地图 | LDtk 大地图 840×544 格（26880×17408 px，四区环形 + 正中宝库）、A* 寻路与分轴碰撞、战争迷雾、`M` 大地图与跟随式小地图 | `assets/combat/world.ts` / `zones.ts` / `sight.ts` |
| 局外 | 格子背包 / 仓库 / 10 装备槽 / 保险格、收藏品与金币、商店、工坊（重铸 / 修理）、星图与等级 | `assets/meta/`、`assets/talent/`、`meta-ui/` |
| 联机 | 帧钟 60 Hz、输入帧与补帧、状态 hash 分叉取证、两座位闭环验收、平台房间池匹配与断线恢复 | `assets/net/`、`game/server/source/index.ts`、`assets/meta/match-client.ts` |
| 账号与存档 | 自建账号 / 云存档（`rev` 乐观锁）、游客本地不落库；发布到平台后由宿主注入身份与 KV | `assets/meta/auth-client.ts` / `save-client.ts`、`server/trade-api/` |

局外与局内是**两个独立 JS 堆**：主窗口 `MetaShell` 持局外 `InventoryState`，Engine Worker
持局内状态，经同源 `BroadcastChannel` 传 `deploy` / `result` / `runCommand` / 快照。
完整单页（局外配装 → 出征 → 战斗 → 结算）由 `scripts/inject-shell.mjs` 注入 `dist/index.html`；
独立演示页 `meta-ui/index.html` 可双击打开。

## 工程结构（五模块 + 两层）

| 目录 | 职责 |
|:--|:--|
| `assets/combat/` | **最重**：技能、怪物、弹道、掉落、状态反应、数值运行时与天赋效果执行 |
| `assets/battle/` | 单局内关卡：触发器、关卡事件、单局目标、机关 |
| `assets/meta/` | 跨局系统：格子背包 / 仓库 / 装备栏、经济与商店、账号与存档、匹配客户端 |
| `assets/talent/` | 星图与等级，只输出 `effectIds`，不算效果数值 |
| `assets/resource/` | 人工 Excel 数值表（`tables/*.xlsx`，唯一数值入口）→ `generated/*.ts`；地图 LDtk 源与产物 |
| `assets/shared/` | 常量与纯类型，所有模块单向 import |
| `assets/net/` | 帧同步：输入帧、帧钟、帧日志、状态 hash、同步驱动（**无 `CONTEXT.md`**，契约以 `net-sync-v2.md` 为准） |
| `assets/game/` | 引擎装配与绘制：`game.pack.ts` 输入 / 系统 / 纹理，`paint.ts` / `voxel.ts` 体素渲染 |
| `meta-ui/` | 局外独立可视化页面 + 单页壳层的 CSS / JS 桥 |
| `game/server/` | 房内帧钟与输入 relay（平台 state-sync runtime 的服务端插件） |
| `server/trade-api/` | 自建服务：账号、云存档、交易 / 商店、撮合票 |
| `scripts/` | 构建、注入、地图与数值表生成、浏览器验收与 playthrough 脚本 |
| `docs/` | 设计分册、帧同步 / 撮合契约、美术规格、跨模块踩坑记录 |
| `release/` | 发布用 Web ZIP 与源码基线归档 |

依赖方向单向：`shared/` ← 各模块；`talent/` 以 `effectIds` → `combat/modifiers.ts`。
`battle/` `meta/` `talent/` **不得 import `combat/` 内部文件**。
> 命名红线：`battle/` ＝单局内关卡，`meta/` ＝跨局系统，两者都叫「关卡」，先分清再动手。

文档权威顺序：**`HANDOFF.md`**（跨模块红线 / 验收基线 / 回滚）>
**`assets/<模块>/CONTEXT.md`**（功能契约，配套 `EXPERIENCE.md` 经验库）>
本 README（结构介绍与指路）> `docs/feedback.md`（跨模块踩坑与决策）>
`AGENTS.md`（ForgeAX 模板通用 SDK 规范 + 本工程 Git 提交纪律）。

## 工程边界

| 路径 | 职责 |
|:--|:--|
| `forge.json` | 工程身份与插件组合的唯一权威配置，`roots.engine` 指向游戏插件 |
| `assets/game/game.pack.ts` | engine root 的原生 Cordis Plugin：输入、系统、纹理与相机 |
| `assets/game/paint.ts` / `voxel.ts` | Canvas 2D 体素绘制层 / 方块模型烘焙内核，经 `CanvasTexture` 送进全屏 quad |
| `assets/runtime/zaohua-platform-init.js` | 非 Pack runtime entry，平台 SDK 初始化 |
| `meta-ui/shell-bridge.js` / `net-bridge.js` | 局外 ↔ Worker、局内 ↔ 房内服务的跨堆桥 |
| `scripts/inject-shell.mjs` | 把单页壳层注入 `dist/index.html`（全流程最后一步） |
| `.platform/game.json` | 平台侧 multiplayer 配置（双 dist、房内服务入口、4 人上限） |

几条硬边界：

- **资产链**：author source（`assets/` 内 `*.pack.ts` / `*.meta.json`）→ importer / cooker → DDC → catalog → `assets.load()`。
  `dist/`、`pack-index.json`、DDC、`.forgeax/` 由构建流程重建，**禁止手改**。
- **数值**：改数值只改 `assets/resource/tables/*.xlsx`，再跑 `python scripts/export_tables.py`
  生成 `generated/*.ts`（文件头记源 SHA-256，禁止手改）；`--check` 防漂移。
- **地图**：`arena_layout.py`（唯一手写布局）→ `gen_arena_map.py` → `arena.ldtk` → `import_map.py`
  → `arena.generated.ts`；产物都提交，验收逐字节校验是否过期。
- **注入顺序**：`build` / `play` / `package` 都会重建 `dist/`，所以 `inject-shell.mjs`
  必须是全流程最后一步。
- `forgeax project package` 会把根 `README.md` 与 `docs/feedback.md` 原样放入归档，
  两者都不得写入敏感信息。

## 运行与验收

**验证通道铁律**：本地静态预览没有平台能力，**不是验证入口**。
打开 `http://127.0.0.1:58080/index.html` 报
`PlatformClient was not ready before Tian Gong Engine initialize` 是通道选错，不是故障。

| 要验什么 | 只能走哪条通道 |
|:--|:--|
| PVP / 联机 | 造化宿主（`preview_start(validate:true)` 或 `package` 产物）+ 两个真账号 + `scripts/verify-two-player-net.mjs <previewUrl>` |
| 单机玩法 / 帧率 / 手感 / playthrough | `forgeax project play scripts/xxx.mjs --json`（自带 PlatformClient stub） |
| 58080 静态页 | 只用于「交付给用户自己打开的地址」与壳层静态截图 |

常用命令（本机 `pnpm` 不在 PATH，一律用 `./node_modules/.bin/*`；`build` / `package`
需 `CODEBUDDY_SAFE_DELETE_ENABLED=0`）：

```bash
bash scripts/verify.sh              # 日常增量验收：按 git 改动推断受影响模块 + 全局 tsc
bash scripts/verify-all.sh           # 发版 / 跨模块改动：全量单测 + playthrough + 浏览器验收
python scripts/export_tables.py --check
node scripts/build-meta-ui.mjs --check
node scripts/inject-shell.mjs --check
./node_modules/.bin/forgeax project play --script scripts/playthrough.mjs --viewports "1600x900,1280x600" --json
./node_modules/.bin/forgeax project package --output release/forgeax-game-web.zip --json
node scripts/inject-shell.mjs        # build/play/package 之后重新注入
```

`verify.sh` 从 git 改动推断受影响模块，只跑该模块单测；命中 `shared/` / 引擎层 /
构建配置或显式 `--all` 时自动转全量。`verify-all.sh` 对单测数、playthrough 步数与
浏览器断言条数设下限，**删断言让测试变绿会直接失败**。各脚本逐条断言说明与坐标映射
原理见 `HANDOFF.md`「改完必跑」、`docs/feedback.md` 与脚本自身注释。

**Git 提交纪律**：远端 `origin` = `git@github.com:ColaSprite12138/zaohua.git`（`main`）。
改完即 `git add -A` → `git commit -m "..."` → `git push origin main`，不留未提交改动、不攒批；
推送失败必须显式报告，禁止 `push --force`。

## 文档导航

| 想找什么 | 去哪 |
|:--|:--|
| 新会话接手 / 现在能跑什么 / 保护清单 / 回滚 | [`HANDOFF.md`](HANDOFF.md) |
| 设计正本索引与「按任务找文档」 | [`docs/design/game-design.md`](docs/design/game-design.md)（正文按原章号拆到 `cNN-*.md`） |
| 一页速览、定位与模式、实现状态表 | [`docs/design/c00-overview.md`](docs/design/c00-overview.md) |
| 联机口径 / 协议实现 / 撮合契约 | [`docs/net-sync-design.md`](docs/net-sync-design.md) / [`net-sync-v2.md`](docs/net-sync-v2.md) / [`pvp-matchmaking.md`](docs/pvp-matchmaking.md) |
| 美术规格 | [`docs/art-style.md`](docs/art-style.md) + `docs/design/forgeax-*` |
| 模块功能契约 / 踩坑经验 | `assets/<模块>/CONTEXT.md` / `EXPERIENCE.md` |
| 文档分层规矩与「欠的账」 | [`docs/README.md`](docs/README.md) |
| 引擎 / SDK / 构建 / 浏览器踩坑 | [`docs/feedback.md`](docs/feedback.md) |

**断代提醒**：星图 v3、奥林匹斯六权能（ares / poseidon / zeus / apollo / demeter / athena）、
`agora`/`stoa`/`tartarus`/`aegean`/`olympus` 分区与 `forgeax.save.v2` 存档是当前正本，
设计依据见 `docs/design/starmap-v3.md`。旧文档里「8 星座 / 24 节点 / 火冰水毒雷风 /
卡片式星图 / 院落东廊石窟水榭」等描述已作废；按 `docs/README.md` 规矩 2，
旧正文留在原地不搬家，靠指针止住误导。
