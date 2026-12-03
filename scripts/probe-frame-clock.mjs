#!/usr/bin/env node
/**
 * 服务器帧钟探针 —— 直接跑 `game/server/dist/index.js` 的真实产物，验证七条原理里
 * 最关键的几条**在产物上**成立，而不只是纯逻辑单测成立：
 *
 * 1. 帧号按墙钟自己推进，**不等任何客户端**（只让 A 交意图，B 一条都不交）。
 * 2. 客户端交的是意图、不带帧号；落在哪一帧由服务器决定。
 * 3. 缺席者的那些帧里没有他（读不到 = 空输入），不影响帧号推进。
 * 4. replay 能从全量历史里取回任意区间，且按 120 帧分块。
 *
 * 不需要平台宿主：mock 掉 `PlatformServer.stateSync.createRuntime` 拿到
 * `createGame`，然后自己像 runtime 那样调 start / applyAction / getState。
 *
 * 跑法：node scripts/probe-frame-clock.mjs
 */
import { pathToFileURL } from 'node:url'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')

/* ---------------------------- 手工构造输入帧 ---------------------------- */

// v24：输入帧 20 → 26 字节（末尾 6 字节局内背包命令块）。
// 必须与 assets/net/input-frame.ts::INPUT_FRAME_BYTES 一致，否则探针发出的
// 帧会被房间服务按新布局解错，测出来的帧钟结论全是假的。
const INPUT_FRAME_BYTES = 26

/** 26 字节定长帧，命令块留空（action=0 / item=255）。 */
function encodeFrame(seq, flags = 0) {
  const buf = new Uint8Array(INPUT_FRAME_BYTES)
  const view = new DataView(buf.buffer)
  view.setUint32(0, seq >>> 0, true)
  view.setUint8(4, flags)
  view.setUint8(5, 255) // NO_SKILL
  view.setUint8(6, 255) // NO_SWITCH
  view.setUint8(7, 0)   // 没有鼠标
  view.setUint8(20, 0)  // RUN_ACTION_NONE
  view.setUint8(21, 255) // 没有物品
  return buf
}

/** PACKET_BATCH 批量包：`[0x02][u16 count][26B × count]`。 */
function encodeBatchBytes(frames) {
  const out = new Uint8Array(3 + frames.length * INPUT_FRAME_BYTES)
  out[0] = 0x02
  new DataView(out.buffer).setUint16(1, frames.length, true)
  frames.forEach((frame, i) => out.set(frame, 3 + i * INPUT_FRAME_BYTES))
  return out
}

function b64(bytes) {
  return Buffer.from(bytes).toString('base64')
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/* ------------------------------- 探针主体 ------------------------------- */

let captured = null
globalThis.PlatformServer = {
  stateSync: {
    createRuntime(options) {
      captured = options
    },
  },
}

await import(pathToFileURL(path.join(ROOT, 'game/server/dist/index.js')).href)
if (!captured) {
  console.error('FAIL: dist/index.js 没有调用 createRuntime')
  process.exit(1)
}

/** 与 assets/net/step-clock.ts::FIXED_HZ 保持一致。 */
const HZ = 24
/** 一帧多少毫秒。 */
const FRAME_MS = 1000 / HZ
/** 与 game/server/source/index.ts::RECENT_FRAMES 保持一致。 */
const RECENT = 4

const players = [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }]
const game = captured.createGame(players)
const results = []
function check(name, pass, detail) {
  results.push({ name, pass, detail })
  console.log(`${pass ? 'OK  ' : 'FAIL'} ${name}${detail === undefined ? '' : `  ${detail}`}`)
}

game.start()

// ---- 1) 只让 A 交意图，B 完全不交，帧号必须照样走 ----
// 先给 A 五条意图（模拟客户端每 3 帧发一批）。
game.applyAction('a', { s: 0, b: b64(encodeBatchBytes([0, 1, 2, 3, 4].map((seq) => encodeFrame(seq, 1)))) })

// 先趁意图还在窗口里（窗口 4 帧 ≈ 167ms @24Hz）看它们有没有被贴上。
await sleep(100)
const sEarly = game.getState()
const earlyTicks = Object.keys(sEarly.inputs).map(Number).sort((x, y) => x - y)
const earlyA = earlyTicks.filter((t) => sEarly.inputs[String(t)].a)
check('A 的意图确实被贴进广播窗口', earlyA.length > 0, `A 命中 ${earlyA.length} 帧`)

await sleep(300)
const s1 = game.getState()
// 400ms @24Hz ≈ 9.6 帧；给抖动留 ±40% 的余量。
check(`帧号按墙钟自行推进（400ms 应 ≈ ${Math.round(0.4 * HZ)} 帧）`,
  s1.frame >= Math.round(0.4 * HZ * 0.6) && s1.frame <= Math.round(0.4 * HZ * 1.4), `frame=${s1.frame}`)

// ---- 2) A 的意图被贴到了具体帧上，B 一帧都没有 ----
const ticks = Object.keys(s1.inputs).map(Number).sort((x, y) => x - y)
const aTicks = ticks.filter((t) => s1.inputs[String(t)].a)
const bTicks = ticks.filter((t) => s1.inputs[String(t)].b)
check('B 没有意图就不出现在那些帧里（= 空输入）', bTicks.length === 0, `B 命中 ${bTicks.length} 帧`)
check('窗口覆盖每一帧（含全员空帧），客户端才推得动',
  ticks.length === Math.min(RECENT, s1.frame + 1), `窗口 ${ticks.length} 帧 / frame=${s1.frame}`)
check('广播窗口只保留最近一段（<= RECENT_FRAMES）', ticks.length <= RECENT, `窗口 ${ticks.length} 帧`)
check('广播里有当前帧号字段且与窗口一致', typeof s1.frame === 'number' && s1.frame >= Math.max(...ticks),
  `frame=${s1.frame} maxTick=${Math.max(...ticks)}`)

// ---- 3) 顺序：A 的 5 条意图按 seq 递增贴在连续帧上 ----
const seqOrder = earlyA.map((t) => {
  const packet = sEarly.inputs[String(t)].a
  const bytes = Buffer.from(packet.b, 'base64')
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true)
})
const monotonic = seqOrder.every((value, i) => i === 0 || value > seqOrder[i - 1])
check('同一玩家的意图按到达顺序贴帧（seq 单调递增）', monotonic, JSON.stringify(seqOrder))

// ---- 4) replay：从全量历史取任意区间，分块 120 帧 ----
game.applyAction('a', { replay: { from: 0, to: 9999 } })
const s2 = game.getState()
const reply = s2.reply && s2.reply.a
check('replay 请求得到回包', Boolean(reply), reply ? `seq=${reply.seq}` : 'no reply')
if (reply) {
  // 当前帧号远小于 120，所以这一块被「历史还没到」截断，more 必须是 false，
  // done 必须等于当前帧号 —— 报大了客户端会以为补齐而不重试。
  check('回包按 120 帧分块，done 不超过当前帧号', reply.data.length <= 120 && reply.done <= s2.frame,
    `data=${reply.data.length} more=${reply.more} done=${reply.done} frame=${s2.frame}`)
  check('历史还没走到请求终点时 more=false（客户端据此等广播而不是死循环重试）',
    reply.more === false, `more=${reply.more}`)
  // 第二块从 120 起。
  game.applyAction('a', { replayAck: reply.seq })
  const s3 = game.getState()
  check('ack 之后回包被删掉（不然每轮广播都重带）', !s3.reply.a)
  // 分块语义：先攒够历史，再请求一个跨块的区间。
  await sleep(Math.ceil((120 / HZ) * 1000) + 400)
  const grown = game.getState().frame
  game.applyAction('a', { replay: { from: 0, to: grown } })
  const s4 = game.getState()
  const second = s4.reply && s4.reply.a
  check('一块最多 120 帧（每帧都有一条，空帧也算），超出用 more=true 续取',
    Boolean(second) && second.data.length === 120 && second.more === true && second.done === 119,
    second ? `data=${second.data.length} more=${second.more} done=${second.done} frame=${grown}` : 'no chunk')
}

// ---- 5) 不认的载荷只计数，不炸 ----
game.applyAction('a', { nonsense: true })
const s5 = game.getState()
check('畸形载荷只记 badPackets，不抛异常', s5.stats.badPackets >= 1, `badPackets=${s5.stats.badPackets}`)

// ---- 6) 帧钟频率：去掉 400ms 那段的误差，再量 600ms ----
const before = game.getState().frame
await sleep(600)
const after = game.getState().frame
const hz = (after - before) / 0.6
check(`帧钟约 ${HZ} Hz（误差 ±15%）`,
  hz > HZ * 0.85 && hz < HZ * 1.15, `${hz.toFixed(1)} Hz`)

// ---- 7) 最纯粹的一条：**零输入**下也必须严格按时推进、帧号连续 ----
// 这一组刻意不调任何 applyAction —— 一个客户端都没交东西，甚至一个都没连上。
// 只要它还在这里按固定节拍推进，「绝不等待客户端」就成了结构事实而不是口号。
const solo = captured.createGame([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }])
solo.start()
await sleep(300)
const zeroFrom = solo.getState().frame
const zeroAt = Date.now()
await sleep(3000)
const zeroTo = solo.getState().frame
const zeroElapsed = (Date.now() - zeroAt) / 1000
const zeroHz = (zeroTo - zeroFrom) / zeroElapsed
check(`零输入 3 秒仍严格 ~${HZ} Hz（没有任何客户端在喂它）`,
  zeroHz >= HZ * 0.9 && zeroHz <= HZ * 1.1, `${zeroHz.toFixed(1)} Hz, frame ${zeroFrom}→${zeroTo}`)

const zeroTicks = Object.keys(solo.getState().inputs).map(Number).sort((x, y) => x - y)
const gapless = zeroTicks.every((t, i) => i === 0 || t === zeroTicks[i - 1] + 1)
check('帧号连续无空洞（帧号是自增整数，不按墙钟算）', gapless, `窗口 ${zeroTicks.length} 帧`)
check('广播窗口仍覆盖满 RECENT_FRAMES 帧（空帧也算条目）', zeroTicks.length === RECENT, `窗口 ${zeroTicks.length} 帧`)
check('窗口最大值 = 当前帧号', Math.max(...zeroTicks) === solo.getState().frame,
  `max=${Math.max(...zeroTicks)} frame=${solo.getState().frame}`)
// 全员空帧：每条 bucket 都必须是空对象，而不是缺 key。
const allEmpty = zeroTicks.every((t) => Object.keys(solo.getState().inputs[String(t)]).length === 0)
check('全员空帧时条目在、但里面没有玩家（= 空输入，不是「缺帧」）', allEmpty)
solo.stop()

// ---- 8) 反向证明：客户端**多交**意图也不能让帧钟变快 ----
// 帧号只由服务器的时间决定。堆输入既不能插队也不能加速 —— 它们只在后续帧里
// 一帧一条地被贴出去，多出来的就排队等着。
const spam = captured.createGame([{ id: 'a', name: 'A' }])
spam.start()
await sleep(120)
const spamFrom = spam.getState().frame
const spamAt = Date.now()
// 36 条，低于 MAX_PENDING_PER_PLAYER(40)，所以一条都不会被丢。
for (let sent = 0; sent < 36; sent += 12) {
  const frames = []
  for (let j = 0; j < 12; j += 1) frames.push(encodeFrame(sent + j, 0))
  spam.applyAction('a', { s: sent, b: b64(encodeBatchBytes(frames)) })
}
await sleep(200)
const spamMid = spam.getState()
check('灌 36 条意图不能让帧钟变快（帧号只由时间决定）',
  spamMid.frame - spamFrom <= Math.round(0.2 * HZ * 2), `200ms 只走了 ${spamMid.frame - spamFrom} 帧`)
check('多余的意图排队等后续帧，不插队也不丢',
  spamMid.stats.submitted === 36 && spamMid.stats.dropped === 0 && spamMid.stats.applied < 36,
  `submitted=${spamMid.stats.submitted} applied=${spamMid.stats.applied} dropped=${spamMid.stats.dropped}`)
// 36 条 @24Hz 要 1.5 秒才消化完，留足时间。
await sleep(Math.ceil((36 / HZ) * 1000) + 600)
const spamDone = spam.getState()
const spamHz = (spamDone.frame - spamFrom) / ((Date.now() - spamAt) / 1000)
check(`灌包之后整体速率仍回到 ~${HZ} Hz`,
  spamHz >= HZ * 0.88 && spamHz <= HZ * 1.12, `${spamHz.toFixed(1)} Hz`)
check('积压按帧消化完（applied 追上 submitted）', spamDone.stats.applied === 36,
  `applied=${spamDone.stats.applied}`)
spam.stop()

// ---- 8.5) 补帧回包的 TTL：客户端不 ack 也不能无限重发 ----
// 上一组留了一份没 ack 的回包（120 帧 ≈ 1 KB）。它必须自己过期，否则会跟着
// 每轮广播重发 —— 60 Hz 下就是 60 KB/s 的纯浪费。
check('未 ack 的补帧回包仍在（还没到 TTL）', Boolean(game.getState().reply.a))
// 模拟宿主调 200 轮 tick（60 轮 = 1 秒，TTL = 180 轮）。
for (let i = 0; i < 200; i += 1) game.tick()
check('超过 TTL 后回包自动清掉（ack 丢了也不会无限重发）', !game.getState().reply.a)

// ---- 9) 带宽实测：一次广播的 JSON 有多大 ----
// 这决定了「降帧率」到底省多少。注意大头往往不是帧数，而是每个 playerId
// 在每一帧里都要重复一遍（UUID 36 字符 × 人数 × 帧数）。
const snap = game.getState()
const size = (o) => JSON.stringify(o).length
const perBroadcast = size(snap)
const broadcastHz = 1000 / Number(captured.roomPolicy.tickIntervalMs)
const kb = (chars) => (chars * broadcastHz / 1024).toFixed(1)
console.log(`\n[带宽] 广播间隔 = ${captured.roomPolicy.tickIntervalMs.toFixed(2)} ms（${broadcastHz.toFixed(1)} 次/秒）`)
const inputChars = size(snap.inputs)
console.log(`[带宽] 一次广播 JSON = ${perBroadcast} 字符 → 2 人空载 ≈ ${kb(perBroadcast)} KB/s`)
// 满载估算：固定开销不动，每人每帧多一条输入。真实 playerId 是 UUID（36 字符），
// 而探针里用的是 'a'/'b'，所以这里按「每条 74 字符」单独算，不拿实测值乘人数。
const perEntry = 74
const loaded16 = (perBroadcast - inputChars) + 16 * 4 * perEntry
console.log(`[带宽] 16 人满载（每人每帧都在动）≈ ${(loaded16 * broadcastHz / 1024).toFixed(0)} KB/s`)
console.log(`        其中固定开销 ${perBroadcast - inputChars} 字符/轮、输入 ${inputChars} 字符/轮（2 人空载）`)
// 各部分的贡献：降带宽要先知道钱花在哪。
console.log('[带宽] 字段贡献（越靠前越值得削）：')
console.log(`  stats      ${size({ ...snap, stats: {} })} → 省 ${perBroadcast - size({ ...snap, stats: {} })}`)
// `hashes` 2026-11-24 起不进广播（服务器内部对账用），这里只在真出现时才量。
if (snap.hashes !== undefined) {
  console.log(`  hashes     ${size({ ...snap, hashes: {} })} → 省 ${perBroadcast - size({ ...snap, hashes: {} })}`)
} else {
  console.log('  hashes     —（已移出广播，只服务器内部对账）')
}
console.log(`  tickMs     → 省 ${perBroadcast - size({ ...snap, stats: { ...snap.stats, tickMs: {} } })}`)
console.log(`  players    → 省 ${perBroadcast - size({ ...snap, players: [] })}`
  + (snap.players.some((p) => p.snapshot !== undefined)
    ? '（含开局装备快照：只在开局 10 s 窗口内下发）'
    : '（快照窗口已关，稳态）'))
const tickKeys = Object.keys(snap.inputs)
console.log(`  inputs     → ${size(snap.inputs)} 字符 / ${tickKeys.length} 帧 [${tickKeys.join(',')}]`)

game.stop()
const failed = results.filter((r) => !r.pass)
console.log(`\n${failed.length === 0 ? '全部通过' : `${failed.length} 项失败`}（${results.length} 项）`)
process.exit(failed.length === 0 ? 0 : 1)
