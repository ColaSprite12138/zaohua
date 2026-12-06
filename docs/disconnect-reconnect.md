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
| 3 | **平台侧删人回调 → 客户端改成「爆装 + 原地死亡」**，不走保留实例；玩家重登后**只保留退出前保险格的道具** | 客户端侧（见 §5 剩余问题） |
| 4 | CVM「读到即删 / 冻结后删暂存 / 作废不回队」与 relay `MAX=1` 不回退、不改 | — |

业务侧唯一出口保持不变：`settle()` 三分支（`result.giveUp` / `result.pvpDeath` 点返回大厅 /
撤离·阵亡·超时）汇到 `leaveBattle()` → `finishSettle()` 爆装或带回 → `matchFlow.leave()` 退房 + `reset()`。

**"平台宽限到期"按铁律映射为一次死亡退出**（等同主动退出立刻死亡）：局内爆装、原地死亡，
随后人物消失属于合法出口，不算凭空消失。

## 4. 改完会怎样 / 解决哪些问题

- 刷新与重连：座位、`snapshot`、人物实例全程留在世界里，缺席帧按空输入推进，回来靠补帧追上。
  A 视角 B 不再消失；B 不再报「自己的装备快照一直没到」；`m6319ee63b` 那类 `loadouts_missing`
  作废不再由刷新触发；relay 的 `needSnapshot` 补发自然生效。
- 已 seated 未 start 时刷新：不撤票、不退房，不会出现「局照开少一个人」。
- 平台宽限到期删人：按第 3 条爆装 + 原地死亡，人物不再凭空消失，装备不再静默丢失；
  重登后按保险格口径只拿回 `kept`。
- 三条业务出口仍是唯一合法消失路径；CVM / relay 的新逻辑照常生效。

## 5. 剩余问题（实施前必须先解决）

### 5.1 帧同步一致性（最大约束）

「客户端收到平台删人通知时改成爆装」若由各端在**自己收到通知的那一帧**本地执行，两端 tick 不同 ⇒
`runInventory` / `s.drops` / `SHARED_KEYS` 立即分叉，正是帧同步铁律禁止的。当前
`state.departed[pid] = state.frame` 只是**诊断帧号**，不参与 `frame-log.ts` 的 history 写入
（`net-sync-v2.md` §2.4 明写「不参与历史写入，也不是宣布缺席」）。

因此爆装必须锚定到**服务器贴定的同一个 tick**：要么把 `departed` 升级为进 hash 的确定性事件，
要么由 relay 把删人转成一条随广播与补帧回放的系统意图。改动会跨
`game/server/source/index.ts` / `assets/net/frame-log.ts` / `input-frame.ts` /
`assemble-inputs.ts` / `game.pack.ts` / `state-hash.ts`，需补两座位闭环用例并递增 `RULESET`。
**"贴系统帧"本身不是平台限制**（relay 是我们自己的进程），但用户已选定客户端侧方案，
实施时仍需解决"同一 tick"这个前提。

### 5.2 保险格 `kept` 由谁算 / 存 / 交付

`kept` 来自 `assets/combat/death-drop.ts::settleOnDeath()` → `meta/inventory.ts::splitOnDeath()`
（`InventoryState.safe` 独立容器跟着回家），是**客户端本地演算产物**；离线期间 Worker 不跑，
`result.kept` 从未产生，`finishSettle()` 也不会执行。而云档里局外背包在点匹配时已被
`takeIntoRun` 取空并落盘，服务端 / relay 都不持有物品。

要「重登后只保留退出前保险格的道具」，必须指定：谁算这份 `kept`、存在哪里（云档 / CVM / relay）、
重登怎么领取、如何幂等防重复发放（参考 `pendingAbortLoadout` 那种"物品翻倍"坑）。
**当前没有任何权威来源与交付路径**，这是离线结算缺口的剩余部分。

### 5.3 "原地死亡"的实体口径

不走保留实例，但要写清：爆装执行完即走死亡出口移除实体，还是留一具尸体 / 掉落点；
掉落 `s.drops` 进 hash，两端必须一致。否则容易与铁律第 3 条的"保留实例"混淆。

### 5.4 业务口径同步

把"平台宽限到期"等价为"主动退出立刻死亡"要写进业务退出口径，并处理与既有
「服务器不模拟玩法、不做服务端裁决」口径的张力。

### 5.5 验收

两真账号 + 常驻宿主实测「刷新重连」与「离线超宽限」两条路径
（`scripts/verify-two-player-net.mjs`，`HOLD_MS=180000`）；改动若触及 S/hash 结构，
补 `assets/net/__tests__/two-seat-parity.test.ts` 式两座位闭环用例、`RULESET` 递增。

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
