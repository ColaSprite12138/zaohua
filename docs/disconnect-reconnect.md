# 断线重连：铁律、现状、方案与剩余问题

> 2026-12-06 定稿。权威约束见 `AGENTS.md`「联机房间内玩家存在性铁律」，
> 平台能力边界见 `docs/pvp-matchmaking.md` §7，帧同步正本见 `docs/net-sync-design.md` §1.2 /
> `docs/net-sync-v2.md` §2.3。本文只收口断线重连这一条链路。

## 1. 铁律（不可协商）

1. **只要房间开启，参与匹配的玩家一个都不能少。**
2. **房间里的玩家人物，任何情况下都不能凭空消失。** 玩家只有**死亡后退出、主动退出、撤离退出**三条业务退出口径：必须先经 `settle()` → `leaveBattle()` → `finishSettle()` 完成爆装 / 带回，才允许退房与人物消失。
3. **平台侧任何删玩家操作**（`rooms.leave`、座位宽限到期等回调到 relay `removePlayer()`）：要么**局内爆装备**（走死亡规则），要么**保留局内玩家人物实例**，严禁直接摘名单 / 删实体。
4. **刷新页面不属于任何业务退出口径**：只断连接（`disconnect`），不退房、不 `net.detach()`、不判死亡、不丢装备；座位与人物实例留在世界里，缺席帧按空输入推进，重连靠补帧追上。
5. 判据：凡 `removePlayer` / `departed` / `syncRemotes` 删实体 / `netSeat active:false`，必须能追溯到三条业务出口之一，或已按第 3 条爆装 / 保留实例。

## 2. 现状问题与线上证据

A/B 匹配进局后 B 刷新重登，A 视角 B 人物消失；B 报「开局未完成：自己的装备快照一直没到 ·
CVM ok:2/2 / 名单 1 / 已收 1」，整局作废。

线上证据（`api.colasprite.net` 的 `app.db`，2026-12-06 13:03–13:07 北京时间）：

```
m6319ee63b  closed  room=room-1  reason=loadouts_missing
  13:03:34 创建，13:07:14 作废；两张票 done（全员出队）
pending_loadouts = 0；match_loadouts 存量 34 行不变（本局那 2 行已「读到即删」）
```

即 2026-12-06 部署的「CVM 读到即删 / 冻结后删 pending / `loadouts_missing` 不回队」全部按设计生效，
不是回归。

**根因链**：`meta-ui/match-flow.js::pagehide` 无条件 `leaveRoom()` → `rooms.leave` → 平台回调
relay `removePlayer(B)`（删名单条目含 `snapshot`、记 `departed`）→ A 端 `syncRemotes()` 删实体，
B 端 `net.detach()` 又发 `netSeat active:false` 把本地名单裁到只剩自己 → B 回来后 CVM 已删、
`MAX_LOADOUT_ATTEMPTS=1` 禁止再拉、缓存行消耗标记 `cvmRosterUsed` 不释放 ⇒ relay 补不上自己那份
⇒ 300 帧门禁 `netLoadoutsMissing` 作废整局。

**补发快照本来就是 relay 的职责**（`needSnapshot` 重开 `players[].snapshot` 广播窗口），CVM 只在开局
交付一次。所以修法不是改 relay / CVM，而是堵住退房与"把平台删人直接当删实体"。

## 3. 定案方案（用户 2026-12-06 拍板）

| # | 改动 | 落点 |
|:--|:--|:--|
| 1 | `pagehide` 按"票有无 matchId"分流：有配对局号时只停轮询 + `disconnect()`，不撤票、不 `leaveRoom()`、不 `net.detach()`；只有排队中（票无 match）才撤票出队 | `meta-ui/match-flow.js` |
| 2 | 重连走平台恢复入口 `peekCurrentRoom()` → `restoreCurrentRoom()`；去掉 `joinRoom` 撞占座时的 `leaveRoom()` 释放（`ROOM_ALREADY_EXISTS` / `ROOM_CREATING` 其实是 `rooms.create()` 的 409） | 同上 |
| 3 | **平台侧删人 → 由服务器的帧同步触发爆装**，所有玩家在同一帧看到离线玩家死亡爆装、**留尸体**；不走保留（活人）实例；玩家重登后**只保留退出前保险格的道具** | relay 贴确定性事件 + 客户端演算（见 §5 定案） |
| 4 | **局内保险格有变化就保存一次到 CVM 的 db**，由 CVM 存这份交付数据 | CVM 新表 / 接口 + 上报方 |
| 5 | CVM「读到即删 / 冻结后删暂存 / 作废不回队」与 relay `MAX=1` 不回退、不改 | — |

业务侧唯一出口保持不变：`settle()` 三分支（`result.giveUp` / `result.pvpDeath` 点返回大厅 /
撤离·阵亡·超时）汇到 `leaveBattle()` → `finishSettle()` 爆装或带回 → `matchFlow.leave()` 退房 + `reset()`。

**"平台宽限到期"按铁律映射为一次死亡退出**（等同主动退出立刻死亡）：局内爆装、原地死亡、留尸体，
随后人物消失属于合法出口，不算凭空消失。

**服务器 / 平台分工（用户 2026-12-06 拍板）**：把两者分成两部分看 —— **让玩家死亡是平台侧做的**，
我们自己能决定的服务器部分**仍然不做裁决、只做同步**，relay 只负责把这一个事件通知下去。
这与"服务器不模拟玩法、不做服务端裁决"不矛盾。

## 4. 改完会怎样 / 解决哪些问题

- 刷新与重连：座位、`snapshot`、人物实例全程留在世界里，缺席帧按空输入推进，回来靠补帧追上。
  A 视角 B 不再消失；B 不再报「自己的装备快照一直没到」；`m6319ee63b` 那类 `loadouts_missing`
  作废不再由刷新触发；relay 的 `needSnapshot` 补发自然生效。
- 已 seated 未 start 时刷新：不撤票、不退房，不会出现「局照开少一个人」。
- 平台宽限到期删人：按第 3 条爆装 + 原地死亡，人物不再凭空消失，装备不再静默丢失；
  重登后按保险格口径只拿回 `kept`。
- 三条业务出口仍是唯一合法消失路径；CVM / relay 的新逻辑照常生效。

## 5. 定案（用户 2026-12-06 14:07 逐条拍板）与剩余问题

| # | 定案 | 解决了什么 |
|:--|:--|:--|
| 1 | 平台删人，**爆装由服务器的帧同步触发**，所有玩家看到离线玩家死亡爆装是同一帧 | 原 §5.1「同一 tick」一致性前提 |
| 2 | **局内保险格有变化就保存一次到 CVM 的 db**，由 CVM 存 | 原 §5.2「存在哪」，交付数据的权威存放方 |
| 3 | **留尸体** | 原 §5.3 实体口径 |
| 4 | 服务器与平台侧分开看：平台判死亡，我方服务器**仍不做裁决、只做同步**，relay 只通知这一个事件 | 原 §5.4 口径张力 |
| 5 | 同意两真账号 + 两座位闭环 + RULESET 的验收安排 | 原 §5.5 |

### 5.1 保险格写 CVM 的落地细节（主要剩余问题）

- **谁上报、以哪一端为准**：`runInventory.safe` 进 `PLAYER_KEYS`/hash，由各端 `step()` 演算；
  若让客户端上报"保险格变化"，要定覆盖顺序与防伪造（服务端本来就验不了玩家真有物品）。
  之前"客户端 deploy 上报的 snapshot 只接收不采用"就是为了不出现第二个数据源，这里同样要单一来源。
- **何时写**：保险格变化是 `step()` 内的状态变化，别每帧打公网 CVM；要在容器变更 / `runFinished`
  之类的**边界**上报一次，节流与去重规则要定。
- **存什么、存多久、何时删**：新表/字段（`matchId` + `userId` + `kept`）要有清理策略
  （局 `closed` + TTL 或领取后删），且与今天"读到即删"的 `match_loadouts` 区分开 ——
  一个是开局快照交付、一个是局内结算交付，用途与生命周期不同。
- **重登怎么领、防重复发放**：登录后从 CVM 拉这份 `kept` → `M.bringBack(lobby, kept)` →
  `host.setState(lobby)` 落云档；领完要标记/删除，防 `pendingAbortLoadout` 那种物品翻倍。
- **与爆装 `kept` 同源**：爆装时 `splitOnDeath()` 推出的 `kept` 与 CVM 存的"最后一次保险格快照"
  必须来自同一份数据，否则本机存档与局内演算对"该拿回什么"认知不同。

### 5.2 帧层与协议改动

- **系统事件要能回放**：`departed` 现在只是诊断帧号、不进 history；新的死亡/爆装事件须写进
  `state.inputs[tick]` 与 `frame-log.ts` 的 history，保证广播窗口与 `sliceHistory` 补帧都能拿到，
  晚到/重连的客户端不会漏看这一帧。
- **回调与贴帧顺序**：`removePlayer` 一摘名单，客户端 `syncRemotes()` 就删实体；必须先贴事件帧
  （或保留名单到爆装帧执行完），否则没实体可爆、也没位置留尸体。最后一人宽限到期时房间会被
  平台立即销毁、可能无人收到该帧，但 CVM 的保险格快照必须已存好。
- **尸体的口径**：尸体不参与输入/演算（缺席即空输入），只是视觉与掉落容器；若尸体可被攻击/搜刮，
  其状态必须进 `S` / `SHARED_KEYS` 与 hash。与"不走保留（活人）实例"不冲突，但要写死。
- **协议版本**：新增系统事件会触及 `input-frame.ts` 布局 / `assemble-inputs.ts` / `state-hash.ts`，
  `RULESET` 必须递增，并同步 `assets/meta/match-client.ts`、`game/server/source/index.ts`、
  `scripts/probe-frame-clock.mjs`；补 `two-seat-parity.test.ts` 式两座位闭环用例。

### 5.3 验收可观测性

两真账号 + 常驻宿主实测「刷新重连」与「离线超宽限」两条路径
（`scripts/verify-two-player-net.mjs`，`HOLD_MS=180000`）。宽限实际值 30s / 300s 由平台部署决定、
游戏侧查不到，"超宽限"路径复现不稳定，需要在黑匣子 / 角标里能看到"平台删人事件 → 贴帧 → 爆装 →
CVM 保险格写入 → 重登领取"这条链，否则真机失败时无法定位。CVM 新表/接口还要补撮合服务单测并走
`server/trade-api/deploy/push.sh` 部署。

## 6. 平台侧解决不了的（完整版见 `docs/pvp-matchmaking.md` §7）

- `ZAOHUA_RECONNECT_TIMEOUT_MS` / `ZAOHUA_WAITING_RECONNECT_TIMEOUT_MS` 是平台宿主环境变量，
  游戏侧改不了也无查询接口（正文 30s、默认 300s，实际值由部署决定）。
- 平台仍会在宽限到期释放座位；最后一个宽限 / 入会到期立即销毁房间。`onCheckJoin` 只读、
  占座心跳 in-match only，都拦不住。
- 恢复需 server-issued seat resume token；过期座位与被替换的 runtime 实例一律拒绝恢复，
  不回落到新入会 ⇒ **超宽限回不到原来那个座位 / 那一局**，只能把后果做成一致的爆装。
- 预览热重载销毁旧房、"建了房从没人坐 60s 回收"属开发 / 匹配阶段，与对局中无关。

**结论**：游戏侧能控制「什么算离开」和「删人时走什么业务后果」，不能控制「平台什么时候释放座位 /
销毁房间」。铁律靠"宽限内必恢复 + 宽限外必爆装"两段闭环，而不是靠改平台。
