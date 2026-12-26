import { createPlatformStateSyncRuntime } from '@vibegame/state-sync-runtime/server'
import { decodeBase64, encodeBase64 } from '../../../assets/net/base64.ts'
import { createFrameLog, advanceFrame, sliceHistory, submitIntent, FRAME_HZ, FRAME_MS, type FrameLog } from '../../../assets/net/frame-log.ts'
import { decodePacket, encodeBatch, emptyInputFrame, PROTOCOL_RULESET, type InputFrame } from '../../../assets/net/input-frame.ts'

/**
 * 搜打撤的房间服务 —— **帧钟 + 输入归属**（v2，2026-11-22）。
 *
 * ## 它做什么，不做什么
 *
 * 做四件事：
 * 1. **推进帧号**：`start()` 起一个独立的 60 Hz 定时器，帧号到点就 +1，**绝不
 *    等待任何客户端**。宿主自己的 `tick()`（42 ms）只负责让快照「看起来变了」
 *    从而触发广播，与逻辑帧率完全解耦。
 * 2. **贴输入**：客户端上行的是**意图**（不带帧号），按到达顺序进每个人的 FIFO；
 *    每推进一帧，就从每个队列取队首那条贴到这一帧。队列空 = 这一帧他没输入。
 * 3. **留全量历史**：`history` 从第 0 帧留到当前帧，不裁窗口。补帧、断线重连、
 *    换设备走的都是同一条 `replay` 通道，**不区分原因**。
 * 4. **记分叉**：两端报的状态 hash 同帧比对，不一致就写进 `diverged`（只留证，
 *    不裁决）。
 *
 * 明确**不做**：不跑模拟、不算伤害、不判定谁打死了谁。服务器一旦开始裁决，
 * 客户端就不再是唯一真相，帧同步的确定性也就没意义了。
 *
 * ## 帧号为什么必须由服务器定
 *
 * v1 的做法是「各端自己数帧 + 服务器只转发」。后果是 A 的 tick 600 对应 B 的
 * tick 560，谁都不知道对方说的 600 是哪个瞬间；一次丢包就永久分叉，而且没有
 * 任何一方有权否决客户端的本地副本（见 `docs/net-sync-v2.md` §0）。
 * 现在帧号只有一个来源，客户端推进的帧号**天然不可能超过服务器广播过的帧号**。
 *
 * ## 为什么走 JSON + base64 而不是裸二进制
 *
 * 平台文档的二进制通道（`RoomConnection.sendBinary` / `useRoomService.onBinaryMessage`）
 * 在 `createPlatformStateSyncRuntime` 这一层**没有暴露** —— 2026-11-20 真宿主探针实测：
 * `createOnlineClient()` 返回的会话上既无 `sendBinary` 也无 `onBinaryMessage`。
 * 所以用 `sendAction` 搬运定长二进制帧：帧本身仍是 12 字节定长，只在外面套一层
 * base64。服务器不解析帧内容，只按帧号归档。
 */

/**
 * 规则集版本闸：数值表 / 技能 / 怪物表 / 输入协议一变就要递增，否则新旧客户端
 * 会被配进同一局。
 *
 * v1 → v2：输入帧第一个字段从「客户端帧号」改成「意图序号」，语义不兼容。
 * v2 → v3：输入帧 12 → 16 字节，坐标 i16×4 → i32×4（大地图不再截断）。
 */
const RULESET = PROTOCOL_RULESET

/**
 * 广播里保留最近多少帧的输入。
 *
 * 这不是历史窗口（历史在 `frameLog.history` 里是全量的），只是**每轮广播都
 * 重发一遍**的那一小段。
 *
 * 怎么算这个数：**广播频率跟着逻辑帧率走**（`tickIntervalMs = FRAME_MS`），
 * 60 Hz 下每轮正好新增 1 帧。4 帧 = 67 ms，覆盖「本轮 + 上三轮」——
 * 丢 3 轮广播都还能从下一轮补齐，不必触发 replay。
 * 更早的缺口由客户端发 `replay` 从全量历史里取，不靠广播碰运气。
 *
 * 12 → 6 → 4 的收紧过程：42 ms 广播时每轮 2.5 帧，现在 16.7 ms 每轮 1 帧，
 * 同样的「抗丢包」能力需要的帧数少得多。窗口越小，每轮载荷越小。
 */
const RECENT_FRAMES = 4

/** 一次 replay 最多回多少帧（120 帧 ≈ 2 秒）。剩下的下一次再要。 */
const REPLAY_CHUNK = 120

/**
 * 补帧回包的存活时间（宿主 tick 数）。宿主 16.67 ms 一轮、60 轮 = 1 秒。
 *
 * 3 秒足够客户端 ack 往返十几次；超过就说明这份回包没人要了 —— 必须清掉，
 * 否则它会跟着每轮广播重发，一块 120 帧 ≈ 1 KB × 60 轮/秒 = 60 KB/s 的纯浪费。
 */
const REPLAY_TTL_TICKS = 180

/** 单个 base64 包的上限，防畸形包把内存吃光。 */
const MAX_PACKET_CHARS = 4096

/**
 * 开局快照是**帧 0 的前置数据**（2026-12-14 用户口径）。
 *
 * 收齐全员快照之前帧钟不推进；收齐当轮由 `snapshot()` 把全名单快照随广播
 * **带一次**，随后帧钟从 0 起跑，之后每轮广播都不再带快照。客户端必须在
 * 收到那一轮时把 `players[].snapshot` 抽出来自己存住（平台是 last-value
 * 缓存，下一轮 `game_update` 会覆盖它），见 `meta-ui/net-bridge.js`。
 *
 * 丢包的客户端自己一对一补（`snapshotReply[playerId]`，照 `reply` 口径），
 * 严禁因为一个人少数据就让全房重开窗口 / 重发全名单快照。
 */
/** 开局事件流随广播下发的帧数上限（与快照窗口无关，纯诊断带宽）。 */
const RELAY_TRACE_FRAMES = 480

/**
 * 开局全量快照的房内权威内存（2026-12-12 剥离 CVM）。
 *
 * `createGame` 由平台 runtime 在 `startGame()` 后的 `runPreparation` 里回调，
 * `applyAction` 与它同在这个 `game/server` 进程，所以模块级 Map 是两端同源的
 * 唯一来源：准备期每个客户端把快照上报一次，按平台名单 id 存这里，
 * `start()` 等收齐再 `game_init`。房间进程销毁即消失，不持久化。
 */
const snapshotByPlayer = new Map<string, unknown>()
/** 一房只生成一次：种子与关卡类型都进 SHARED_KEYS hash，只能有服务端一个来源。 */
let roomSeed: number | null = null
/**
 * 本局的掉落 uid key（2026-12-26）：进 `SHARED_KEYS` hash，和 seed 一样只能由
 * relay 生成一次、广播给全房，客户端不许用本机时间 / 随机数自己算。
 * 取值带毫秒时间戳与随机段，跨局不撞号（上一局的掉落 uid 会留在玩家仓库里）。
 */
let roomKey: string | null = null
function nextRoomKey(): string {
  return 'p' + Date.now().toString(36) + '-' + Math.floor(Math.random() * 0x100000000).toString(36)
}
const LOADOUT_WAIT_MS = 10_000
const LOADOUT_WAIT_STEP_MS = 50

/** 一次上行最多带多少条意图。客户端每 3 帧发一批，给突发留余量。 */
const MAX_INTENTS_PER_PACKET = 24

type InputPacket = {
  /** 这个包对应的帧号（广播侧）/ 第一条意图的序号（上行侧已解包，仅诊断）。 */
  readonly t: number
  /** 帧数。v2 每帧一包，恒为 1。 */
  readonly n: number
  /** base64 的单帧 12 字节。 */
  readonly b: string
}

/** 分项状态指纹，用来定位第一次分叉出在哪项共享状态上。 */
export type HashParts = {
  readonly skeletons: number
  readonly drops: number
  readonly players: number
  readonly destructibles: number
  /** 其余共享世界（区域 / 弹道 / 事件 / 局内时钟）的全状态指纹。 */
  readonly shared: number
}

type HashReport = {
  readonly tick: number
  readonly hash: number
  readonly parts?: HashParts
}

/** 一段补帧回包：`data` 是 `[tick, [[playerId, base64(12B)], ...]]` 的紧凑列表。 */
type ReplayReply = {
  readonly seq: number
  /** 生成时的 serverTick。TTL 用 —— 客户端 ack 丢了也不能让它一直重发。 */
  readonly at: number
  /** 客户端请求的区间（原样回带，便于客户端确认这是不是它要的那段）。 */
  readonly from: number
  readonly to: number
  /** 这一次实际覆盖到的最后一帧；`more === true` 时从这里继续请求。 */
  readonly done: number
  readonly more: boolean
  readonly data: [number, [string, string][]][]
}

type RelayPlayer = {
  id: string
  name: string
  snapshot?: unknown
}

/** 一对一快照回包：只给请求的那个玩家，装全名单快照，拿到即 ack / TTL 删。 */
type SnapshotReply = {
  readonly seq: number
  /** 生成时的 serverTick，TTL 用。 */
  readonly at: number
  readonly players: { id: string; name: string; snapshot: unknown }[]
}

type RelayState = {
  readonly ruleset: string
  /**
   * 本局的全局种子与关卡类型，**从 CVM 拉来之后由 relay 广播**。
   *
   * 为什么不能让客户端通过 deployment 带：`runSeed` / `runKind` 都在
   * `state-hash.ts::SHARED_KEYS` 里。种子不同 ⇒ 掉落序列与刷怪全不同；
   * kind 不同 ⇒ 结束条件不同。两者都是「世界参数」，只能有服务端一个来源。
   * `null` = 还没拉到，客户端不许开局（门禁会等）。
   */
  seed: number | null
  kind: string | null
  /** 本局掉落 uid 的 key（`runKey` 进 hash）；和 seed 同源，null = 还没生成。 */
  runKey: string | null
  players: RelayPlayer[]
  /** 广播窗口：tick -> playerId -> 单帧包。只保留最近 RECENT_FRAMES 帧。 */
  inputs: Record<string, Record<string, InputPacket>>
  /** playerId -> 最近一次 hash 上报。 */
  hashes: Record<string, HashReport>
  /** 服务端观察到的第一处分叉（后续只计数）。 */
  diverged: {
    tick: number; a: string; b: string; hashA: number; hashB: number;
    partsA: HashParts | null; partsB: HashParts | null
  } | null
  /** playerId -> 从哪个帧起不在场（只用于诊断与名单解释）。 */
  departed: Record<string, number>
  /** 宿主 tick 计数（42 ms 一格，只用于诊断）。**不是**逻辑帧号。 */
  serverTick: number
  /** 逻辑帧号：由 60 Hz 帧钟推进，客户端只能跟随。 */
  frame: number
  /** playerId -> 待取的补帧回包。取走并 ack 后清空。 */
  reply: Record<string, ReplayReply>
  /** playerId -> 待取的一对一开局快照回包。逻辑同 reply，互不影响别人的窗口。 */
  snapshotReply: Record<string, SnapshotReply>
  stats: {
    packets: number
    intents: number
    badPackets: number
    hashReports: number
    mismatches: number
    retired: number
    replays: number
    /** 帧钟被事件循环阻塞、一次性补多帧的次数。 */
    catchup: number
    /** 因为停摆超过半秒而**放弃补算**的帧数（逻辑时间比墙钟短了这么多）。 */
    skipped: number
    /** 客户端请求一对一开局快照回包的次数（正常应为 0）。 */
    snapshotResends: number
    /**
     * CVM（我们自己后端）出网探测结果（2026-11-24）。
     *
     * 房间进程跑在造化云端，**它的日志我们看不到** —— 所以把答案写进 stats，
     * 随每轮广播带回客户端角标。取值：
     *   `pending`        还在探测
     *   `ok:200:1234ms`  通了
     *   `bad:503`        通了但响应异常
     *   `fail:TimeoutError` / `fail:TypeError`  没通（DNS / 出网被拦 / 证书）
     *   `no-fetch`       这个 Node 没有 global fetch（太老）
     *
     * 它是「loadout 由 CVM 下发给 relay」这条路的前置条件：不 ok 就不能走。
     */
    /** 兼容旧角标读取；CVM 出网探测已删除，恒为 skipped。 */
    cvmProbe: string
    /** 房内准备期收齐结果：`ok:x/y`（按平台名单 id 对齐的权威内存）。 */
    cvmLoadouts: string
    /** 准备期 `{snapshot}` 上行次数，供排障。 */
    clientSnapshots: number
    /** 准备期超时仍缺快照：客户端据此解散房间。 */
    loadoutsMissing: boolean
    /**
     * relay 侧开局事件流（2026-11-24）。房间进程跑在造化云端，它的 stdout
     * 我们在开发中**看不到** —— 只能随 `state` 广播带回主窗口的黑匣子。
     * 每行 `f<frame> <ev> <json>`；最多 12 行 / 2KB，且只在开局窗口下发
     * （见 `snapshot()`），稳定期是空串，不占带宽。
     */
    relayTrace: string
  }
}

function emptyState(players: RelayPlayer[]): RelayState {
  return {
    ruleset: RULESET,
    /** 还没从 CVM 拉到就是 null；客户端据此继续等（不许用本地 seed 开局）。 */
    seed: null,
    kind: null,
    runKey: null,
    players: players.map((player) => ({ id: player.id, name: player.name })),
    inputs: {},
    hashes: {},
    diverged: null,
    departed: {},
    serverTick: 0,
    frame: 0,
    reply: {},
    snapshotReply: {},
    stats: {
      packets: 0, intents: 0, badPackets: 0, hashReports: 0,
      mismatches: 0, retired: 0, replays: 0, catchup: 0, skipped: 0,
      snapshotResends: 0,
      cvmProbe: 'skipped',
      cvmLoadouts: 'skipped',
      clientSnapshots: 0,
      loadoutsMissing: false,
      relayTrace: '',
    },
  }
}

/** 广播窗口只留最近 RECENT_FRAMES 帧 —— 历史在 frameLog 里，这里不裁历史。 */
function pruneWindow(state: RelayState): void {
  const ticks = Object.keys(state.inputs).map(Number).sort((a, b) => a - b)
  while (ticks.length > RECENT_FRAMES) {
    const oldest = ticks.shift()
    if (oldest === undefined) break
    delete state.inputs[String(oldest)]
  }
}

/** 开局装备快照上行：客户端在 deploy 时发 `{ snapshot: {...} }`，relay 只转发。 */
function readPeerSnapshot(input: unknown): unknown | null {
  if (!input || typeof input !== 'object') return null
  const snap = (input as Record<string, unknown>).snapshot
  if (!snap || typeof snap !== 'object') return null
  return snap
}

/**
 * 一对一快照补包请求：`{ needSnapshot: true }`。
 *
 * 由**引擎**在缺自己那份 / 缺队友星图时发起，主窗口只转发（500 ms 节流）。
 * relay 按 playerId 回一份全名单快照，绝不重开广播窗口、绝不重发全名单快照。
 */
function readNeedSnapshot(input: unknown): boolean {
  if (!input || typeof input !== 'object') return false
  return (input as Record<string, unknown>).needSnapshot === true
}

function readReplay(input: unknown): { from: number; to: number } | null {
  if (!input || typeof input !== 'object') return null
  const raw = (input as Record<string, unknown>).replay
  if (!raw || typeof raw !== 'object') return null
  const req = raw as { from?: unknown; to?: unknown }
  const from = Number(req.from)
  const to = Number(req.to)
  if (!Number.isInteger(from) || from < 0) return null
  if (!Number.isInteger(to) || to < from) return null
  return { from, to }
}

function readReplayAck(input: unknown): number | null {
  if (!input || typeof input !== 'object') return null
  const seq = Number((input as Record<string, unknown>).replayAck)
  if (!Number.isInteger(seq) || seq <= 0) return null
  return seq
}

/** 一对一快照回包的确认：`{ snapshotAck: seq }`。 */
function readSnapshotAck(input: unknown): number | null {
  if (!input || typeof input !== 'object') return null
  const seq = Number((input as Record<string, unknown>).snapshotAck)
  if (!Number.isInteger(seq) || seq <= 0) return null
  return seq
}

/** 上行意图包：`{ s: 第一条意图的序号, b: base64(PACKET_BATCH) }`。 */
function readIntentPacket(input: unknown): { s: number; b: string } | null {
  if (!input || typeof input !== 'object') return null
  const packet = input as { s?: unknown; b?: unknown }
  if (typeof packet.b !== 'string' || packet.b.length === 0) return null
  if (packet.b.length > MAX_PACKET_CHARS) return null
  const s = Number(packet.s)
  if (!Number.isFinite(s) || s < 0) return null
  return { s, b: packet.b }
}

function readParts(value: unknown): HashParts | undefined {
  if (!value || typeof value !== 'object') return undefined
  const p = value as Partial<Record<keyof HashParts, unknown>>
  const s = Number(p.skeletons)
  const d = Number(p.drops)
  const pl = Number(p.players)
  const de = Number(p.destructibles)
  const sh = p.shared === undefined ? 0 : Number(p.shared)
  if (![s, d, pl, de, sh].every((n) => Number.isFinite(n))) return undefined
  return {
    skeletons: s >>> 0, drops: d >>> 0,
    players: pl >>> 0, destructibles: de >>> 0, shared: sh >>> 0,
  }
}

function readHash(input: unknown): HashReport | null {
  if (!input || typeof input !== 'object') return null
  const report = input as Partial<HashReport>
  const tick = Number(report.tick)
  const hash = Number(report.hash)
  if (!Number.isInteger(tick) || tick < 0) return null
  if (!Number.isFinite(hash)) return null
  return { tick, hash: hash >>> 0, parts: readParts(report.parts) }
}

/**
 * 单帧下行编码。
 *
 * **必须带包 tag**：客户端统一用 `decodePacket` 解，它靠首字节区分
 * `PACKET_FRAME` / `PACKET_BATCH`。以前这里直接 `encodeInputFrame().buffer`，
 * 那是**裸帧**（首字节是 `seq` 的低 8 位），客户端一律判成 `unknown` →
 * `decodeOneFrame` 返回 null → 广播里每一帧的意图表都是空的。
 *
 * 后果极具迷惑性（2026-11-22 双人实测）：服务器照常 tick、`submitted/applied`
 * 都有数、客户端 `framesIn` 也在涨、`scores` 全绿，但**两个玩家一动不动**，
 * 自己的点击也永远不生效 —— 因为本机输入同样要经服务器贴帧广播回来。
 */
function encodeOne(intent: InputFrame): string {
  return encodeBase64(encodeBatch([intent]))
}

function createGame(players: RelayPlayer[], match?: { reportLoading?: () => void }) {
  const state = emptyState(players)
  // 房内权威内存：世界参数一房只生成一次，快照按平台名单 id 先补已有缓存。
  if (roomSeed === null) roomSeed = Math.floor(Math.random() * (2 ** 31 - 1)) + 1
  if (roomKey === null) roomKey = nextRoomKey()
  state.seed = roomSeed
  state.runKey = roomKey
  state.kind = 'pvpve'
  fillSnapshots()

  /**
   * 把 relay 这边发生的事写进 `state.stats.relayTrace`，随广播带回主窗口。
   *
   * 为什么必须做：房间进程跑在造化云端，它的 stdout 我们看不到；开局链路
   * 跨四个进程，只靠读代码永远只能列「可能是 A 也可能是 B」。尤其 CVM 返回
   * 404 时，**响应 body 才是答案** —— `code:not_found`（路由没部署）和
   * `code:match_not_found`（局号查不到）是两种完全不同的故障。
   *
   * 只记状态变化与失败原因，绝不按帧记。
   */
  function relayLog(ev: string, data?: unknown): void {
    let text = ''
    try {
      text = data === undefined ? '' : ` ${JSON.stringify(data)}`
    } catch { text = ' [unserializable]' }
    const lines = (state.stats.relayTrace ? state.stats.relayTrace.split('\n') : [])
      .concat(`f${state.frame} ${ev}${text}`)
    while (lines.length > 12) lines.shift()
    let out = lines.join('\n')
    if (out.length > 2048) out = out.slice(-2048)
    state.stats.relayTrace = out
    try { console.info(`[relay] ${ev}${text}`) } catch { /* stdout 可能不可用 */ }
  }

  let log: FrameLog = createFrameLog()
  let replySeq = 0
  /** 帧钟定时器（`start()` 起，`stop()` 清）。 */
  let timer: ReturnType<typeof setInterval> | null = null

  /**
   * 服务器 tick 的真实周期（毫秒）。只在这里记，不进 `state`：
   * 240 个数字每个快照都带一遍是浪费，对外只给分位数。
   *
   * 为什么需要它：客户端看到的「广播间隔」里混了投递延迟，回答不了
   * 「42ms 配出来为什么是 46.7ms」这种问题 —— 那是服务器侧的周期问题。
   */
  let tickAt = 0
  const tickGaps: number[] = []

  function tickQuantiles() {
    if (tickGaps.length === 0) return { n: 0, p50: 0, p90: 0, p99: 0, max: 0 };
    const sorted = tickGaps.slice().sort((a, b) => a - b);
    const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.round((sorted.length - 1) * q))]!;
    return {
      n: sorted.length,
      p50: at(0.5),
      p90: at(0.9),
      p99: at(0.99),
      max: sorted[sorted.length - 1]!,
    };
  }

  /**
   * 推一帧：帧号 +1，把这一帧的意图塞进广播窗口。
   *
   * 这里**没有**「还差谁的输入」这种判断 —— 差谁就不贴谁，那一帧他就是空输入。
   * 让最慢的客户端决定全场帧率正是 v1 卡死的根因。
   *
   * 全员都没输入的帧也**必须**写进窗口（哪怕是空对象）：客户端是靠「收到第 N
   * 帧」来推进执行指针的，跳过空帧它就以为那些 tick 还缺，于是画面停住、
   * 然后去补帧 —— 明明只是没人按键。
   */
  /**
   * 平台已判离席的玩家 id（2026-12-06 用户口径）。
   *
   * **尸体一直保留到对局结束 / 平台销毁房间**：名单不摘、snapshot 不删、
   * hashes / reply 不清。relay 只记「这个人不再算还在战斗」，
   * 用于停帧判定，绝不用它去摘名单或删实体。
   */
  const retiredPlayers = new Set<string>()

  function onFrame(): void {
    // 收齐全员快照之前帧钟不推进：快照是帧 0 的前置数据，时间轴不能先跑。
    // `prepared` 由 tick() 里的 fillSnapshots() 判定，不阻塞 runtime 的 start()。
    if (!prepared) return
    const tick = advanceFrame(log)
    state.frame = tick
    const row = log.history.get(tick)
    const bucket: Record<string, InputPacket> = {}
    if (row) {
      for (const [playerId, intent] of row) {
        bucket[playerId] = { t: tick, n: 1, b: encodeOne(intent) }
      }
    }
    state.inputs[String(tick)] = bucket
    pruneWindow(state)
  }

  /** 准备期：名单收齐标志与超时截止（由 tick() 判定，不阻塞 runtime）。 */
  let prepared = false
  let prepareDeadline = 0

  /**
   * 把房内权威内存里的快照按名单 id 补填到 state.players，返回仍缺的人数。
   *
   * 与旧 `fillFromCvmRoster()` 同一个职责，但对齐键只有平台名单 id 一条，
   * 不再做 platformId / 显示名映射；缓存补填让 addPlayer() 的时序不再影响正确性。
   */
  function fillSnapshots(): number {
    let missing = 0
    for (const player of state.players) {
      const snap = snapshotByPlayer.get(player.id)
      if (snap !== undefined) {
        if (player.snapshot === undefined) player.snapshot = snap
      } else if (player.snapshot === undefined) {
        missing += 1
      }
    }
    // 沿用角标能读的字段，语义改成「房内收齐 x/y」；附带已存/缺的 id 便于排障。
    const missIds = state.players
      .filter((p) => p.snapshot === undefined)
      .map((p) => p.id.slice(0, 8))
    const stored = [...snapshotByPlayer.keys()].map((id) => id.slice(0, 8))
    state.stats.cvmLoadouts = `ok:${state.players.length - missing}/${state.players.length}`
      + ` stored:${stored.join(',') || '-'} miss:${missIds.join(',') || '-'}`
    return missing
  }

  /**
   * 每次都给一份**新对象**。返回同一个可变 `state` 引用时，runtime 若按
   * 引用/序列化结果判断「这轮有没有变化」，会永远认为没变、一次都不广播
   * （实测客户端只收到 game_init，之后静默）。serverTick 每轮递增，
   * 快照天然是新的。
   */
  function snapshot() {
    /*
     * 字段**逐个列出，不用 `...state`**。两个理由：
     * 1. 内部调度字段不该跟着广播出门；
     * 2. 以后往 `RelayState` 里加字段时，默认是「不广播」，而不是悄悄泄漏。
     */
    return {
      ruleset: state.ruleset,
      /**
       * 全局种子与关卡类型由 relay 下发（来源：CVM 的 `matches.seed` / `mode`）。
       * 客户端**不许**用本地 deployment 里的 seed —— `runSeed` 进 hash。
       */
      seed: state.seed,
      kind: state.kind,
      /** 本局掉落 uid 的 key，随 seed 一起下发（客户端不许自己算）。 */
      runKey: state.runKey,
      /*
       * `players[]` 必须**显式**逐字段列出。快照只在「收齐 + 帧钟还没起跑」
       * 那一轮带一次（帧 0 前置数据），之后一律不带；`undefined` 会被
       * JSON.stringify 省掉。客户端自己在那一轮抽出来存住，丢了走一对一补包。
       */
      players: state.players.map((player) => ({
        id: player.id,
        name: player.name,
        snapshot: prepared && state.frame === 0 ? player.snapshot : undefined,
      })),
      /** 一对一快照回包字典，逻辑与 reply 完全一致（主窗口只挑自己那份）。 */
      snapshotReply: { ...state.snapshotReply },
      inputs: { ...state.inputs },
      /*
       * **`hashes` 不进广播**：它是服务器自己用来对账的（同 tick 比两端指纹），
       * 客户端一个字段都不读。每轮带着 N 份 `parts` 等于白花带宽；分叉证据
       * 只经 `diverged` 下发一次即可。
       */
      diverged: state.diverged,
      departed: { ...state.departed },
      serverTick: state.serverTick,
      frame: state.frame,
      reply: { ...state.reply },
      stats: {
        ...state.stats,
        /*
         * 开局事件流只在开局窗口内下发（门禁 300 帧 + 余量）。稳定期置空，
         * 免得每帧广播都白扛最多 2KB 的日志文本。
         */
        relayTrace: state.frame <= RELAY_TRACE_FRAMES
          ? state.stats.relayTrace : '',
        tickMs: tickQuantiles(),
        /** 还有积压的玩家数（队列里攒着没贴的意图）。 */
        pending: [...log.pending.entries()].filter(([, q]) => q.length > 0).length,
        /** 收到 / 贴出 / 丢弃的意图条数。`submitted - applied` 就是还没贴的。 */
        submitted: log.stats.submitted,
        applied: log.stats.applied,
        dropped: log.stats.dropped,
      },
    };
  }

  return {
    start() {
      match?.reportLoading?.()
      /*
       * 不能在这里 await 收齐：宿主预检会建空房并调 start()，阻塞会让
       * preview reload 的 runtime 阶段超时。收齐判定放到 tick() 的服务端帧钟上，
       * 快照一到就由 fillSnapshots() 写进名单并随下一轮广播下发；
       * 10 秒没齐则 stats.loadoutsMissing 让客户端解散房间。
       */
      prepareDeadline = Date.now() + LOADOUT_WAIT_MS
      // 帧钟：**独立**于宿主 42 ms 的 tick()。半周期轮询 + 累加补偿比
      // setInterval(16.67) 稳（后者在 Node 上会慢慢漂到 17~18 ms）。
      const period = FRAME_MS
      let nextAt = Date.now() + period
      timer = setInterval(() => {
        const now = Date.now()
        let guard = 0
        while (now >= nextAt && guard < 5) {
          onFrame()
          nextAt += period
          guard += 1
        }
        if (guard > 1) state.stats.catchup += 1
        // 落后超过半秒（进程被挂起 / 长 GC）：不再补，直接对齐到现在。
        //
        // 这里丢掉的是**帧数**，不是帧号连续性 —— 帧号是自增整数，永远 +1，
        // 客户端不会看到空洞。代价只是「这一局的逻辑时间比墙钟短了半秒」。
        // 反过来硬补几百帧，会让所有人都跟着卡更久，而且那些帧本来就没输入。
        // 计数放出来是为了让面板能解释「游戏内时间比真实时间慢」。
        if (now - nextAt > 500) {
          state.stats.skipped += Math.round((now - nextAt) / period)
          nextAt = now + period
        }
      }, Math.max(1, Math.floor(period / 2)))
      if (typeof timer === 'object' && timer && 'unref' in timer) {
        // 宿主进程常驻，但别让一个空房间的定时器拖住进程退出。
        ;(timer as { unref?: () => void }).unref?.()
      }
    },
    stop() {
      if (timer) clearInterval(timer)
      timer = null
    },
    /**
     * 宿主每 42 ms 调一次。**返回 true = 本局结束**（runtime 会立刻广播
     * `game_over` 并停掉 tick 循环），不是「这轮有变化要广播」。
     * 2026-11-20 真宿主实测：把它改成恒 true 之后，事件序列变成
     * `game_init → game_update → game_over`，之后服务端不再推任何状态。
     * relay 永远不会判定对局结束（结算在客户端），所以恒 false。
     */
    tick() {
      const now = Date.now()
      if (tickAt > 0) {
        tickGaps.push(now - tickAt)
        if (tickGaps.length > 240) tickGaps.shift()
      }
      tickAt = now
      state.serverTick += 1
      // 准备期收齐判定：名单上每人的快照一到就随下一轮广播下发；
      // 超时把缺人写进 stats，客户端据此解散房间（不阻塞 runtime）。
      if (!prepared) {
        const missing = fillSnapshots()
        if (missing === 0) prepared = true
        else if (now >= prepareDeadline && !state.stats.loadoutsMissing) {
          state.stats.loadoutsMissing = true
          relayLog('loadouts.missing', { missing, players: state.players.length })
        }
      }
      // 补帧回包有 TTL：客户端 ack 丢了、或者它根本没实现 ack，都不能让这一块
      // 每轮广播都重发一遍（一块 120 帧 ≈ 1 KB，60 Hz 下发就是 60 KB/s 的纯浪费）。
      // 主路径仍是 ack 立即删；这里只兜底。
      for (const pid of Object.keys(state.reply)) {
        const reply = state.reply[pid]
        if (reply && state.serverTick - reply.at > REPLAY_TTL_TICKS) delete state.reply[pid]
      }
      // 一对一快照回包同样靠 ack 立即删，TTL 只兜底「ack 丢了」。
      for (const pid of Object.keys(state.snapshotReply)) {
        const snap = state.snapshotReply[pid]
        if (snap && state.serverTick - snap.at > REPLAY_TTL_TICKS) delete state.snapshotReply[pid]
      }
      /**
       * 房间内所有人都已离场 ⇒ 房间结束，不再空转（2026-12-04 修过）。
       *
       * 2026-12-06 口径修正：**判据不是「名单归零」**（尸体要一直留到平台
       * 销毁房间，名单永不摘），而是「名单里每个人都在 retiredPlayers 里」。
       * 这样帧钟不会空转，尸体与掉落又全程留在世界里。
       * 顺手清掉自己的帧钟定时器：宿主万一漏停也不再推帧。
       */
      if (state.players.length > 0 && state.players.every((p) => retiredPlayers.has(p.id))) {
        relayLog('room.empty', { at: state.frame, retired: state.stats.retired })
        if (timer) {
          clearInterval(timer)
          timer = null
        }
        return true
      }
      return false
    },
    /**
     * 客户端上行入口（`session.sendAction(payload)`）。
     *
     * 四种消息，靠字段形状区分（不用 kind 字段，少一层解析）：
     * - 意图包：`{ s, b }`（b = base64 的批量帧）
     * - 补帧请求：`{ replay: { from, to } }`
     * - 补帧确认：`{ replayAck: seq }`
     * - hash 上报：`{ tick, hash, parts }`
     * 其余一律忽略并计数 —— 不认识的载荷不是错误，可能是别的版本发来的。
     */
    applyAction(playerId: string, input: unknown) {
      const packet = readIntentPacket(input)
      if (packet) {
        const decoded = decodePacket(decodeBase64(packet.b))
        const frames = decoded.kind === 'batch' ? decoded.frames
          : decoded.kind === 'frame' ? [decoded.frame] : []
        if (frames.length === 0) {
          state.stats.badPackets += 1
          return
        }
        const accepted = frames.slice(0, MAX_INTENTS_PER_PACKET)
        for (const intent of accepted) submitIntent(log, playerId, intent)
        state.stats.packets += 1
        state.stats.intents += accepted.length
        return
      }

      const replayRequest = readReplay(input)
      if (replayRequest) {
        // `done` 必须是**实际覆盖到的最后一帧**，不能是「理论上这一块的末尾」：
        // 客户端请求的 `to` 可能超过当前帧号（刚连上就报了个大数），报大了它
        // 会以为那段已经补齐，于是既不重试也不等待，永久停在那里。
        const chunkEnd = Math.min(replayRequest.to, replayRequest.from + REPLAY_CHUNK - 1)
        const done = Math.min(chunkEnd, log.frame)
        const frames = sliceHistory(log, replayRequest.from, done)
        const data: [number, [string, string][]][] = frames.map((entry) => [
          entry.tick,
          [...entry.players].map(([pid, intent]) => [pid, encodeOne(intent)] as [string, string]),
        ])
        replySeq += 1
        state.reply[playerId] = {
          seq: replySeq,
          at: state.serverTick,
          from: replayRequest.from,
          to: replayRequest.to,
          done,
          // 还有下一块 = 「被 120 帧上限截断」，不是「历史还没走到那里」。
          more: done === chunkEnd && chunkEnd < replayRequest.to,
          data,
        }
        state.stats.replays += 1
        return
      }

      const ack = readReplayAck(input)
      if (ack !== null) {
        const current = state.reply[playerId]
        if (current && current.seq <= ack) delete state.reply[playerId]
        return
      }

      const snapAck = readSnapshotAck(input)
      if (snapAck !== null) {
        const current = state.snapshotReply[playerId]
        if (current && current.seq <= snapAck) delete state.snapshotReply[playerId]
        return
      }

      const hash = readHash(input)
      if (hash) {
        state.hashes[playerId] = hash
        state.stats.hashReports += 1
        // 分叉判定：同一 tick 上两个人都报了，hash 不同就是分叉。
        for (const [otherId, other] of Object.entries(state.hashes)) {
          if (otherId === playerId) continue
          if (other.tick !== hash.tick) continue
          if (other.hash === hash.hash) continue
          state.stats.mismatches += 1
          if (!state.diverged) {
            state.diverged = {
              tick: hash.tick,
              a: otherId,
              b: playerId,
              hashA: other.hash,
              hashB: hash.hash,
              partsA: other.parts ?? null,
              partsB: hash.parts ?? null,
            }
          }
        }
        return
      }

      /*
       * 客户端报 matchId：relay 据此向 CVM 拉全员开局快照。
       *
       * 为什么让客户端报、而不是 relay 自己查：`createGame(players, match?)`
       * 只给了 `reportLoading`，拿不到自己的 roomId / matchId。只要还有**一个**
       * 活着的客户端报一次就行 —— 这正是「当事人可以不在线」的关键：
       * 需要的是局号，不是那个人的连接。
       */
      // 旧客户端还会报 matchId（CVM 局号）；现在没有 CVM，忽略即可。
      if (input && typeof input === 'object'
        && typeof (input as Record<string, unknown>).matchId === 'string') return

      const snap = readPeerSnapshot(input)
      if (snap !== null) {
        /*
         * 准备期上报：**按平台名单 id 存进房内权威内存**，再由 fillSnapshots()
         * 统一下发。同一 id 后到覆盖先到，两端读的都是同一份 Map 的结果。
         */
        snapshotByPlayer.set(playerId, snap)
        state.stats.clientSnapshots += 1
        fillSnapshots()
        return
      }

      /*
       * 引擎说「我缺快照」：只给请求者回一份全名单快照，随 `snapshotReply`
       * 字典按 playerId 投递（与 replay 同一口径）。**不动任何其他人的状态**、
       * 不重开广播窗口、不重发全名单快照到每轮广播。
       */
      if (readNeedSnapshot(input)) {
        replySeq += 1
        state.snapshotReply[playerId] = {
          seq: replySeq,
          at: state.serverTick,
          players: state.players
            .filter((entry) => entry.snapshot !== undefined)
            .map((entry) => ({ id: entry.id, name: entry.name, snapshot: entry.snapshot })),
        }
        state.stats.snapshotResends += 1
        relayLog('snapshot.reply', { id: playerId.slice(0, 8), n: state.snapshotReply[playerId].players.length })
        return
      }

      if (input !== null && input !== undefined) state.stats.badPackets += 1
    },
    removePlayer(playerId: string) {
      if (!state.players.some((player) => player.id === playerId)) return
      if (retiredPlayers.has(playerId)) return
      /*
       * 平台侧删人（座位宽限到期 / Leave）属于「平台判死亡」：
       * relay **不裁决、不模拟**，只把这一个事件贴成服务器帧钟上的确定性
       * giveUp 意图。两端 step() 在同一 tick 执行 retirePlayer() →
       * finishPlayerDeath() → 按帧同步的 runInventory 爆装备栏与背包，
       * 保险格不爆；实体变尸体（V 层纯派生）。
       *
       * **尸体一直保留到平台销毁房间**：名单不摘、snapshot 不删、
       * hashes / reply 不清，只把 id 记进 retiredPlayers 供停帧判定。
       *
       * 复用既有 giveUp 帧（FLAG_GIVE_UP，已有两座位闭环用例），
       * 不改输入布局、不改 RULESET、不动 S/hash 结构。
       * 事件进 frame-log 的 history，补帧 / 重连回放同样拿得到。
       */
      const death: InputFrame = { ...emptyInputFrame(state.frame), giveUp: true }
      submitIntent(log, playerId, death)
      retiredPlayers.add(playerId)
      state.departed[playerId] = state.frame
      state.stats.retired += 1
      relayLog('platform.removed', { id: playerId.slice(0, 8), at: state.frame })
    },
    addPlayer(player: RelayPlayer) {
      if (state.players.some((entry) => entry.id === player.id)) return
      state.players.push({ id: player.id, name: player.name })
      delete state.departed[player.id]
      // 名单是「到底几个人进了同一个房」的唯一事实。截图里「名单 1」
      // 只可能是这里只有一个人 —— 日志能区分「第二个人没进房」和
      // 「他进了但 relay 没登记」。
      relayLog('add', {
        id: player.id.slice(0, 8), name: player.name,
        players: state.players.length, stored: snapshotByPlayer.size,
      })
      // 后进房的人直接吃已经缓存在房内 Map 里的那份，不依赖上报时序。
      const missing = fillSnapshots()
      relayLog('roster.fill', { missing, players: state.players.length, stored: snapshotByPlayer.size })
    },
    getPlayerCount() {
      return state.players.length
    },
    /**
     * 每轮递增的 serverTick 让快照天然是「新的」，runtime 无论按引用还是按
     * 序列化结果比较，都会认为有变化并广播 game_update。
     */
    getState() {
      return snapshot();
    },
    getDelta() {
      return snapshot();
    },
    getResult() {
      return {
        players: state.players,
        stats: state.stats,
        diverged: state.diverged,
        frame: state.frame,
      }
    },
  }
}

const platform = globalThis.PlatformServer
if (!platform) throw new Error('PlatformServer was not injected by the platform host')

createPlatformStateSyncRuntime({
  platform,
  // **广播频率跟着逻辑帧率走**（用户 2026-11-22 定）：60 Hz 逻辑 → 16.67 ms 一轮。
  // 以前写死 42 ms，导致每轮攒 2.5 帧、窗口要 12 帧才够抗丢包。
  // 与房间池口径一致：满 4 人开局，createRoom({maxPlayers:4}) 也按这个值来。
  roomPolicy: { maxPlayers: 4, minPlayersToStart: 2, tickIntervalMs: FRAME_MS },
  createGame,
})
