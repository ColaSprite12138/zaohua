# 指向性技能与「每逻辑帧全体队伍视野」（2026-12-02 定稿）

> 适用范围：`spark_call` 等 `skill.xlsx::targeted = 1` 的技能，以及所有未来
> 「视野会影响世界状态」的玩法。权威顺序：`docs/net-sync-design.md` > 本文 >
> `forgeax-天威线技能美术规格.md`。
> 实现：`assets/combat/visibility.ts`（派生视图）、`assets/combat/simulation.ts::updateTargetedSkills()`。

---

## 1. 结论与场景

**视野在本工程里不再只是「本机怎么画迷雾」，它是一条参与 `F` 的确定性派生事实。**

用户给的场景（必须原样理解）：

> A / B / C / D 四个客户端。C 向 D 下达指向性技能指令并广播给全体；因为没到射程，
> C 在追 D。此时 D 躲起来，**C 失去了对 D 的视野**。C 必须知道「视野丢失」这个事件，
> 从而停下移动并取消技能；同时 A 和 B 也必须知道「C 此时看不到 D」，否则 A 会以为
> C 还在追，而 C 已经停下了 —— 两端世界分叉。

所以：**每个逻辑帧，每个客户端都要按 `S` 里每个玩家实体各算一份视野**，
A 客户端要同时算出 A / B / C / D 四份；但在**画面上只显示 A 自己的那一份**，
其余三份只参与逻辑运算。判定取**施法者那一份**（上例是 C 的视野）看目标是否还在里面。

## 2. 三条硬约定

| # | 约定 | 为什么 |
|:--|:--|:--|
| ① | 视野是**从当前帧 `S` 确定性派生**的量：玩家坐标 + `visionRadiusOf(s)`（`state.visionRadius` 在 `SHARED_KEYS` 进 hash）+ `s.world` 视线遮挡 | 两端跑同一份 `F` 必然得到同一份结论，才敢拿来决定「取消不取消」 |
| ② | 视野**不写 `GameState`、不单独进 hash** | 它是纯函数派生量，写进去只会多一份状态 / 带宽；真正进 hash 的是它触发的 S 变化（`Player.castTarget` 被清，已在 `PLAYER_KEYS`） |
| ③ | **显示层只画本机那份**；迷雾渐显 / 探索记忆 / 相机 / `s.me` 一律不进判定 | 那几样各随本机，一旦参与判定就会分叉。`paint.ts` 的迷雾渲染保持原样，不改 |

一句话：**逻辑上算 N 份，画面上画 1 份，判定取施法者那 1 份。**

## 3. 判据：只判那一帧的几何可见性

`inSight(s.world, viewer.x, viewer.y, targetX, targetY, radius)` —— 先判
`d² ≤ radius²`，再沿视线步进查 `blocks(w, …)` 墙体遮挡，判**目标中心点**。

- 用 `visionRadiusOf(s)` 夹紧后的 `state.visionRadius`，不读任何本机值。
- **只用当前逻辑帧的瞬时几何**：不读「曾经探索过」、不读迷雾渐变、不读相机。
  「D 躲起来」= 这一帧这一刻看不见，不是「没探索过那块地」。
- 判定放在 `stepAll()` 里**所有玩家移动之后**（`resolveBodyOverlap(s)` 之后），
  用当前帧最终位置算，才对得上「每个逻辑帧里算一遍」。

## 4. 接口与扩展点（用户要求留好）

`assets/combat/visibility.ts`：

| 接口 | 现在做什么 | 将来怎么扩 |
|:--|:--|:--|
| `VisibilityViewer { id, x, y, radius }` | 一个视野主体 = 一个玩家实体 | 有组队时一个队伍可含多个 viewer，可见性取并集 |
| `visibilityViewers(s)` | 按 id 排序生成当前帧全体视野主体（N 份） | 队伍化 / 增加怪、建筑等视野主体 |
| `canSee(s, viewer, x, y)` | 单个主体的瞬时几何可见性 | 复用给队友共享信息标记、怪索敌、小地图暴露 |
| `canCasterSeeTarget(s, casterId, x, y)` | **当前唯一业务场景**：施法者是否看得见它的指向性目标 | 更多场景在这里加函数，不用改 `stepAll` / `F` 的其它部分 |

当前只处理「施法者 → 目标」这一对，不做 N×N 全图格集合（16 人 × 24Hz 太重）；
但 `visibilityViewers(s)` 已经把 N 份视野主体算出来，四端拿到的是同一份，
未来任何场景加进来都不会破坏一致性。**这是用户明确要求「先只处理这一种场景，
未来更多场景再加」的落法。**

## 5. 指向性技能的取消规则（用户 12-02 定稿）

| 事件 | 结果 | 落点 |
|:--|:--|:--|
| 目标死亡 / 消失 | 取消 | `targetPosOf()` 读 `sk.alive` / `p.hp > 0` 返回 null |
| 目标出**施法者**视野 | 取消 | `canCasterSeeTarget()`，用当前帧几何可见性 |
| 被控制 | **不取消** | 代码不检查 `lockedFlags`；被控不是玩家主动行为 |
| 超时 | **不设** | `CastTarget` 无 `elapsed` 字段、无超时分支；可一直追到条件变化 |
| 玩家手动移动 / 闪避 | 取消 | `updatePlayer()` 检测输入帧 `pointerDown/Up/Held/dodge` |
| 进射程（`reach - 8`） | 放技能并清指令 | `withPlayer → beginSkill()`，正常扣蓝 / CD / 读条 |

注意：S 层自动追击的 `setTarget()` **不产生输入帧**，所以不会自己把自己取消；
被控由规则施加、不是玩家主动输入，也不触发取消。

V 层 `cast-approach.ts` 里那 17 个落点技能的 12s 超时**保留不动**（防走不到卡死），
与上表「不设超时」互不冲突 —— 那是另一条链路。

## 6. 帧同步约束与验收

- `updateTargetedSkills()` 在 `stepAll()` 的共享系统区**全局只跑一次**，按
  `sortedPlayers(s)` 遍历，不读 `s.me` / `isMe` / `s.camera`。
- `Player.castTarget` 进 `PLAYER_KEYS` / hash；取消事件本身因此可被两端指纹看见。
- 起手那一帧上行一条带 `targetCode` 的指令后，**之后不再上行任何包**，安静帧靠
  S 层持久意图推演（输入帧 20 字节、RULESET `extract-v23`）。
- 验收：`two-seat-parity.test.ts` 两条闭环（全空帧 300 tick / 出视野），
  两端 `hashGameState` 逐位一致；离线自证覆盖目标死亡、出视野、被控不取消、
  无超时、手动移动、闪避六条。

## 7. 关系

- 帧同步总口径：`docs/net-sync-design.md` §1.2（`S`/`V` 分层、全体模拟、本机无特权）。
- 指向性技能协议与接线：`forgeax-天威线技能美术规格.md` 顶部「落地状态 v2.3」。
- 本文只定义**视野如何参与逻辑**；迷雾怎么画仍以 `art-style.md` /《技能特效规范》为准。
