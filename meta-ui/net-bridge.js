/**
 * 联机 relay 桥 —— 主窗口这一侧。
 *
 * 职责边界很清楚：**它不认识输入帧的格式**。
 * 帧的编码/解码都在 Engine Worker 里（`assets/net/input-frame.ts`），
 * 这里只负责把 Worker 交出来的 base64 包转发给平台，以及把平台广播下来的
 * 包原样交回 Worker。
 *
 * 为什么这么切：
 * 1. 主窗口是唯一同时能拿到 `PlatformClient` 和 `BroadcastChannel` 的地方，
 *    但它没有模拟层、也不该有一份帧格式的副本（两份格式早晚会漂）。
 * 2. Worker 没有网络能力，但它持有唯一一份定长格式。
 *
 * 通道选择的原因写在 `game/server/source/index.ts` 文件头：state-sync 会话上
 * 没有暴露二进制收发，所以用 `sendAction` 搬运 base64 的定长帧。
 *
 * 这个文件必须晚于 shell-bridge、早于 match-flow 加载；它对 `host.matchFlow`
 * 只做 late-bind，不假设对方已经存在。
 */
(function () {
  'use strict';

  var host = window.MetaShell ?? (window.MetaShell = {});
  var CHANNEL = 'forgeax-arena-run';
  /** 黑匣子（定义在 shell-bridge，注入顺序保证它先存在）。 */
  var TRACE = window.MetaTrace ? window.MetaTrace.push : function () {};

  var S = {
    channel: null,
    session: null,
    playerId: '',
    active: false,
    peers: [],
    /** 上一次发给 Worker 的座位签名（含装备快照，快照变了也要重发）。 */
    seatSig: '',
    /**
     * 本局已存下的开局快照（id -> 快照）。
     *
     * 快照是**帧 0 的前置数据**：relay 只在收齐且帧钟未起跑那一轮广播一次，
     * 或按 playerId 一对一回包（`state.snapshotReply`）。平台是 last-value
     * 缓存，下一轮 `game_update` 就会覆盖那份 state —— 所以必须在收到时抽出来
     * 存这里，之后每轮 `sendSeat` 都从这份缓存补齐，绝不依赖本轮广播带不带。
     */
    snapshotCache: {},
    /** 上一次投递给 Worker 的一对一快照回包 seq（同一份不重复投）。 */
    snapshotReplySeq: -1,
    /** 已经存下开局快照的 peer id（纯诊断，不再当请求判据）。 */
    seenSnapshots: {},
    /** 准备期要上报的本机快照（锁定装备那份），收到自己快照前每轮幂等重发。 */
    snapshotPayload: null,
    /** 上一次请求一对一快照回包的时间（500 ms 节流）。 */
    snapshotAskedAt: 0,
    /** 已经交付给 Worker 的最大服务器帧号（去重用）。 */
    delivered: -1,
    /**
     * 上一次**处理过**的服务器逻辑帧号。
     *
     * 平台对同一帧会回调很多次（2026-11-22 实测 `upd 113/s`，而服务器只有 24 Hz）。
     * 每次回调都要 `JSON.stringify(peers)` + 遍历 `inputs` + `postMessage`，
     * 而且全落在**主线程** —— PVE 没有这条链路，这就是 PVP 比 PVE 顿的那部分。
     * 同一帧重复到达时没有任何新信息，直接跳过。
     */
    lastFrameApplied: -1,
    /** 第一次收到服务器帧的帧号（-1 = 还没收到）。开局卡住时用它区分「没包」与「包到了没执行」。 */
    firstFrameAt: -1,
    /** 上一次写进黑匣子的名单/快照签名（只在变化时记，避免每帧刷）。 */
    traceSig: '',
    /** 上一次把 `srv` 发给 Worker 时的帧号（否则重复回调会重复 post 空 netIn）。 */
    srvSent: -1,
    /** 上一次投递给 Worker 的补帧回包 seq（同一份不重复投）。 */
    replaySeq: -1,
    /** 服务端观测到的分叉 tick（只提示一次）。 */
    divergedTick: -1,
    /**
     * relay 的 CVM 出网探测结果（`ok:200:1234ms` / `fail:timeout` / …）。
     *
     * relay 跑在云端，它的日志我们看不到 —— 这个值是唯一能证明「房间里那个
     * Node 进程能不能访问我们自己后端」的证据，所以要从 `state.stats` 带出来
     * 并在角标上露一眼。
     */
    cvmProbe: '',
    /**
     * relay 从 CVM 拉开局快照的结果（`ok:2/2` / `ok:1/2` / `bad:404` / …）。
     *
     * `ok:1/2` 是「映射不上」的直接证据：CVM 有 2 个人的快照，但只有 1 个人
     * 能和房间名单对上（platformId / 显示名）。这时门禁会超时作废本局 ——
     * 所以它必须和 `cvmProbe` 一样进角标，否则玩家只看到「队友没同步装备」，
     * 看不到是映射问题还是出网问题。
     */
    cvmLoadouts: '',
    /** relay 自己记录的开局事件流（开局窗口内随 stats 下发，去重用）。 */
    relayTrace: '',
    /**
     * 本局的撮合 matchId。
     *
     * 由 match-flow 在 `attach` 之后告诉这里，再上行给 relay —— relay 拿它去
     * CVM 拉「全员开局装备快照」。**只要有一个还活着的客户端报过就够**，
     * 这正是「当事人可以不在线」的关键：需要的是局号，不是那个人的连接。
     */
    matchId: '',
    /**
     * 本构建的协议版本（由 Worker 在 `ready` 里报上来）。
     *
     * relay 广播的 `state.ruleset` 必须与它一致 —— 帧是定长二进制，版本不同
     * 意味着字节布局不同：拿新布局去解旧帧**不会报错**，只会把 A 的输入错位成
     * B 的，表现得像"操作延迟/漂移"。所以这里一旦不符就拒收所有帧。
     */
    protocolRuleset: '',
    /** 已经报过的版本不一致（只报一次，别刷屏）。 */
    rulesetMismatch: '',
    /** Worker 每秒推一次的诊断（执行帧号 / 领先多少 / 补了几次）。 */
    lastStat: null,
    /** 兜底轮询的上一次 state 签名（不变就跳过）。 */
    lastSignature: '',
    pollTimer: null,
    /** 开局握手看门狗：平台只认房主那一次 startGame，晚了/早了都得补。 */
    startTimer: null,
    startRetries: 0,
    /** 会话底层事件的退订函数（detach 时不能留着往死会话里灌包）。 */
    rawUnsubs: [],
    /** 会话底层 room 最近收到的事件（只看事件名，不存内容，纯诊断）。 */
    roomEvents: [],
    /** 诊断：会话自带 state 的字段名，验收脚本据此判断轮询是不是有效。 */
    sessionStateKeys: [],
    /**
     * 状态广播的到达节奏（毫秒）。只按**服务器帧号前进**记一次，重复投递不算。
     *
     * 为什么要它：延迟帧 D 必须按抖动定，不能拍脑袋；而抖动的唯一来源是
     * 「同一份广播，两次到达之间的间隔偏了多少」。这里直接量服务器帧号的变化
     * 间隔，就是 D 公式里那个 J 的原料。
     */
    timing: { lastTick: -1, lastAt: 0, gaps: [] },
    stats: { sends: 0, packetsIn: 0, errors: 0, updates: 0, seats: 0, dupUpdates: 0 },
  };

  try {
    S.channel = new BroadcastChannel(CHANNEL);
  } catch (err) {
    console.warn('[net] BroadcastChannel 不可用，联机输入无法进入引擎', err);
  }

  /* ---------------------------- 实时带宽 ------------------------------ */

  /**
   * 上下行流量的实时统计（用户 2026-11-24 要求「实时看带宽」）。
   *
   * ## 口径（别拿它跟 NetLimiter 的数字对，差在这两处）
   *
   * - **上行**：每一次 `sendAction(payload)` 的 payload 序列化字节数。
   *   平台自己还会套一层 JSON-RPC / WS 帧头，那部分我们看不到，所以这里是**下界**。
   * - **下行**：只在**服务器帧号前进**时统计一次 `game_update` 的字节数。
   *   平台会把同一轮广播回调 4~5 遍（`upd 113/s` vs 24 Hz，2026-11-22 实测），
   *   那些重复投递在网络上同样占带宽，但在这里**不重复计** —— 否则每次回调都
   *   要跑一遍 `JSON.stringify(整份快照)`，主线程白白多花几毫秒。
   *   所以「下行」= 服务器这一秒真的产出了多少字节，不是链路层的字节。
   * - 开局窗口内（装备快照还在广播里）下行会到几百 KB/s，10 秒后掉到十几 KB/s ——
   *   这正是 `SNAPSHOT_GRACE_FRAMES` 的效果，角标上能直接看见它消失。
   *
   * 字节数按 UTF-8 编码算（玩家名 / 中文品质会占 3 字节），不用 `length`。
   */
  var traffic = {
    /** 当前结算窗口内累计的字节。 */
    up: 0, down: 0,
    /** 上一个窗口的时间戳；0 = 还没开始第一个窗口。 */
    at: 0,
    /** 平滑后的每秒字节数。 */
    upBps: 0, downBps: 0,
    /** 累计字节（验收脚本 / 长跑对照用）。 */
    upTotal: 0, downTotal: 0,
  };
  var utf8 = typeof TextEncoder === 'function' ? new TextEncoder() : null;

  function byteLen(text) {
    if (!text) return 0;
    if (utf8) {
      try { return utf8.encode(text).length; } catch (err) { /* 退回 length */ }
    }
    return text.length;
  }

  /** 收一个上行 payload 的账。**发送前**调用，发送失败也照计（它确实尝试上链路）。 */
  function countUp(payload) {
    var n = byteLen(JSON.stringify(payload));
    traffic.up += n;
    traffic.upTotal += n;
  }

  /**
   * 一秒窗口结算 + 指数平滑。
   *
   * 窗口不能太短：24 Hz 下一帧只有 41 ms，按帧算出来的瞬时值会在 0 和几千之间跳。
   * 也不能太长：用户要「实时」，3 秒以上的窗口会盖掉开局快照消失的那一刻。
   * 1 秒 + 0.6/0.4 平滑，和角标上的帧率同一种手感。
   */
  function tickTraffic(now) {
    if (traffic.at === 0) { traffic.at = now; return; }
    var elapsed = now - traffic.at;
    if (elapsed < 1000) return;
    var up = traffic.up * 1000 / elapsed;
    var down = traffic.down * 1000 / elapsed;
    traffic.upBps = traffic.upBps === 0 ? up : traffic.upBps * 0.6 + up * 0.4;
    traffic.downBps = traffic.downBps === 0 ? down : traffic.downBps * 0.6 + down * 0.4;
    traffic.up = 0;
    traffic.down = 0;
    traffic.at = now;
  }

  function resetTraffic() {
    traffic.up = 0;
    traffic.down = 0;
    traffic.at = 0;
    traffic.upBps = 0;
    traffic.downBps = 0;
    traffic.upTotal = 0;
    traffic.downTotal = 0;
  }

  /** 紧凑格式：`0.4KB/s` / `12B/s` / `2.3MB/s`。 */
  function bpsText(value) {
    if (!value || value < 0) return '0B/s';
    if (value < 1024) return Math.round(value) + 'B/s';
    if (value < 1024 * 1024) return (value / 1024).toFixed(1) + 'KB/s';
    return (value / (1024 * 1024)).toFixed(1) + 'MB/s';
  }

  /**
   * 所有上行的唯一出口：计量 + 发送。
   *
   * 为什么不各自 `try/catch S.session.sendAction(...)`：上行有 6 个调用点
   * （意图 / hash / 快照 / replay / ack / needSnapshot），漏一个统计就少一路
   * 流量。收成一个函数之后，新增消息类型也不会漏账。
   */
  function sendUp(payload) {
    if (!S.active || !S.session) return false;
    countUp(payload);
    try {
      S.session.sendAction(payload);
      return true;
    } catch (err) {
      S.stats.errors += 1;
      return false;
    }
  }

  function post(msg) {
    if (!S.channel) return;
    try {
      S.channel.postMessage(msg);
    } catch (err) {
      S.stats.errors += 1;
      console.warn('[net] 发给引擎失败', err);
    }
  }

  /*
   * **最近一次发给 Worker 的座位消息，原样缓存。**
   *
   * Worker 是后启动的：attach() 发出的 netSeat 常常没人接，而旧代码的回补
   * 方向是反的 —— 主窗口收到 `ready` 后发 `netSeatRequest`，让**没有座位信息
   * 的 Worker** 自己回一条空 netSeat。于是 Worker 永远 `netPeers.size===0`，
   * 门禁 301 帧后报「没收到队友的座位信息」（2026-11-24 双开实测）。
   *
   * 座位信息只在主窗口手里，丢了只能由主窗口重发。缓存完整消息（含 self /
   * seed / kind / peers[].snapshot），握手时原样再发一次即可，不依赖时序。
   */
  var lastSeatMsg = null;
  function sendSeat(msg) {
    lastSeatMsg = msg;
    post(msg);
  }
  function resendSeat() {
    if (!lastSeatMsg) return;
    TRACE('net', 'seat.resend', {
      peers: (lastSeatMsg.peers || []).length,
      self: !!lastSeatMsg.self,
      seed: lastSeatMsg.seed,
      kind: lastSeatMsg.kind,
      key: lastSeatMsg.key,
    });
    post(lastSeatMsg);
  }

  /* ---------------------------- 诊断角标 ------------------------------ */

  // 为什么挂在 DOM 而不是画进 canvas：netStat 本来就每秒只推一次，改个文本
  // 几乎零成本；画进 canvas 则要每帧排一次文字。
  //
  // 为什么要有它：排查「两人同局卡顿」时，判断依据是 tick 增速 / 等待时长 /
  // 丢帧次数，这些只有引擎知道。以前只能在 DevTools 里切 frame 敲命令，
  // 这不该让用户承担。
  var diagEl = null;
  /**
   * 上一拍的两个累计计数与已平滑的帧率。
   *
   * 帧率必须由**累计量之差**算，不能拿执行帧号（`tick`）凑：执行帧号受播放
   * 缓冲和补帧影响，会滞后于服务器，而用户要看的是「服务器这一秒出了多少帧」。
   * 累计量归零（`armTimeline`）时差值为负，这一拍作废。
   */
  var diagLast = {
    tick: 0, at: 0, framesIn: 0, renderFrames: 0, execTicks: 0, updates: 0,
    serverFps: null, renderFps: null, execFps: null,
    /** 上一次看到的服务器 tick 与「连续几拍没涨」。静默检测用。 */
    srv: -1, silentTicks: 0,
  };

  /** 指数平滑：每秒只推一次，裸差分会在 23/25 之间跳得很难看。 */
  function smoothFps(prev, cur) {
    if (cur === null || cur < 0) return prev;
    return prev === null ? cur : prev * 0.6 + cur * 0.4;
  }

  /**
   * **主线程** rAF 计数。
   *
   * 角标上的「渲染」数是引擎 Worker 里 `paint()` 的调用次数 —— 它说明引擎算得
   * 多快，但用户眼睛看到的是**浏览器把画面合到屏幕上**的速度，那在主线程。
   * PVP 比 PVE 多出来的全部负担（平台回调、`postMessage`、WS、序列化）都压在
   * 主线程上，所以这两个数会分叉：`渲染 142/s` 而 `主线程 55/s` = 主线程被抢，
   * 与引擎无关。没有这个数就只能看着引擎自报的高帧率干瞪眼。
   */
  var mainThread = { frames: 0, lastFrames: 0, at: 0, fps: null };
  if (typeof requestAnimationFrame === 'function') {
    (function rafLoop() {
      var tick = function () {
        mainThread.frames += 1;
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    })();
  }

  function fpsText(value) {
    return value === null ? '--' : value.toFixed(1) + '/s';
  }

  /** 毫秒数：没有值给 `--`，其余一位小数。 */
  function msText(value) {
    return typeof value === 'number' && value > 0 ? value.toFixed(1) + 'ms' : '--';
  }

  /**
   * 服务端的**逻辑帧号**。
   *
   * `state.frame` 是 `frame-log.advanceFrame` 推进的那个号（24 Hz），
   * `state.serverTick` 是宿主 42 ms 的 tick 计数 —— 两者不是一回事，
   * 拿后者当帧号会让「落后多少」算错一个数量级。
   */
  function serverFrameOf(state) {
    if (!state || typeof state !== 'object') return -1;
    if (typeof state.frame === 'number') return state.frame;
    if (typeof state.serverTick === 'number') return state.serverTick;
    return -1;
  }

  function ensureDiag() {
    if (diagEl) return diagEl;
    try {
      var el = document.createElement('div');
      el.id = 'fx-net-diag';
      el.style.cssText = [
        'position:fixed', 'right:8px', 'bottom:8px', 'z-index:2147483000',
        'font:11px/1.45 ui-monospace,Consolas,monospace',
        'color:#9fe1cb', 'background:rgba(6,10,18,.74)',
        'padding:3px 7px', 'border-radius:6px',
        'pointer-events:none', 'white-space:nowrap',
      ].join(';');
      (document.body || document.documentElement).appendChild(el);
      diagEl = el;
      return el;
    } catch (err) {
      return null;
    }
  }

  function renderDiag(stat) {
    if (!stat || !S.active) return;
    var now = Date.now();
    var elapsed = diagLast.at > 0 ? now - diagLast.at : 0;
    var serverFps = diagLast.serverFps;
    var renderFps = diagLast.renderFps;
    var execFps = diagLast.execFps;
    var updatesPerSec = null;
    if (elapsed > 0) {
      // 服务器帧率 = 这一拍新收到的服务器帧数 / 实际间隔。这就是逻辑帧率：
      // 一局里客户端每秒能拿到多少个可执行的服务器帧。
      var dIn = typeof stat.framesIn === 'number' ? stat.framesIn - diagLast.framesIn : -1;
      var dOut = typeof stat.renderFrames === 'number'
        ? stat.renderFrames - diagLast.renderFrames
        : -1;
      // 执行帧率 = 引擎每秒真的算了几步。它长期低于服务器帧率，就是积压在
      // 增长（`领先` 会跟着涨）—— 这是判断「收得比算得快」的唯一直接证据。
      var dExec = typeof stat.ticks === 'number' ? stat.ticks - diagLast.execTicks : -1;
      // 平台回调帧率 = 宿主每秒真的把 game_update 递给我们几次。它和「服务器」
      // 的差别是排查断线的分水岭：回调 0 次 = 平台层静默（和引擎无关）。
      var dUpd = S.stats.updates - diagLast.updates;
      serverFps = smoothFps(serverFps, dIn < 0 ? null : dIn * 1000 / elapsed);
      renderFps = smoothFps(renderFps, dOut < 0 ? null : dOut * 1000 / elapsed);
      execFps = smoothFps(execFps, dExec < 0 ? null : dExec * 1000 / elapsed);
      updatesPerSec = dUpd < 0 ? null : dUpd * 1000 / elapsed;
    }
    if (typeof stat.framesIn === 'number') diagLast.framesIn = stat.framesIn;
    if (typeof stat.renderFrames === 'number') diagLast.renderFrames = stat.renderFrames;
    if (typeof stat.ticks === 'number') diagLast.execTicks = stat.ticks;
    diagLast.updates = S.stats.updates;
    // 服务器**逻辑**帧号（`state.frame`）到底还在不在涨 —— 这是「连接是否静默」
    // 的唯一判据。别用 `serverTick`：那是宿主 42ms 的 tick 计数，和逻辑帧号无关。
    var srvTick = serverFrameOf(S.session && S.session.state);
    // 主线程帧率：两个渲染帧之间主线程真的跑了几次 rAF。
    if (mainThread.at > 0) {
      var dtRaf = now - mainThread.at;
      if (dtRaf > 0) {
        mainThread.fps = smoothFps(
          mainThread.fps,
          (mainThread.frames - mainThread.lastFrames) * 1000 / dtRaf,
        );
      }
    }
    mainThread.at = now;
    mainThread.lastFrames = mainThread.frames;
    if (srvTick >= 0 && srvTick === diagLast.srv) diagLast.silentTicks += 1;
    else diagLast.silentTicks = 0;
    diagLast.srv = srvTick;
    // tick 增速到这里不再用于显示，但仍记下来：它和「服务器帧率」的差就是
    // 执行落后量，排查「包在到、但没在执行」时是唯一线索。
    diagLast.tick = stat.tick;
    diagLast.at = now;
    diagLast.serverFps = serverFps;
    diagLast.renderFps = renderFps;
    diagLast.execFps = execFps;
    var el = ensureDiag();
    if (!el) return;
    // 同伴 = 座位名单里的其他人；影子 = 真正建出来的远端角色。
    // 两者不等就说明卡在 syncRemotes（名单有、影子没建）。
    var mateCount = (stat.peers && stat.peers.length) || 0;
    var shadowCount = typeof stat.remotes === 'number' ? stat.remotes : '?';
    // v2 三个关键数：
    //   领先 = 服务器帧号 - 执行帧号（正常等于播放缓冲 + 网络延迟，突变说明在补帧）
    //   补   = 发过多少次补帧请求（持续增长 = 这条链路一直在丢包）
    //   缺   = 已经看到更高帧号但手里还缺几帧（> 0 就是在等 replay）
    // 静默 = 服务器的 tick 连续几拍没涨。它和「渲染慢」「逻辑慢」都不同：
    // 那两个至少还有数据在流，静默是**什么都没有**，只能等连接恢复或重进。
    var silent = diagLast.silentTicks >= 3;
    // 门禁判定：有人没交装备快照 → relay 已经**拒绝开局**（不再是空快照硬开）。
    var voided = stat.loadoutVoided
      ? '⚠ 快照缺 ' + stat.loadoutVoided + ' 人·本局作废  ' : '';
    // relay → CVM 的出网探测：通了只给一个对钩，没通把原因摊开。
    // 这是「房间里的 Node 进程到底能不能访问我们后端」的唯一可见证据。
    var cvm = '';
    if (S.cvmProbe) {
      cvm += S.cvmProbe.indexOf('ok:') === 0 ? 'cvm✓' : '⚠ cvm ' + S.cvmProbe;
    }
    // 开局快照的匹配结果。`ok:1/2` 不是「少拉了一份」，而是「CVM 有 2 份、
    // 只有 1 份能和房间名单对上」—— 缺的那份会让本局在 301 帧后作废，
    // 所以必须显式标红，别让它伪装成正常的等待。
    var lo = S.cvmLoadouts;
    if (lo && lo !== 'skipped' && lo !== 'pending') {
      // 形如 `ok:2/2` / `ok:1/2 miss:ab12cd34`。后缀是诊断，不该干扰比例解析。
      var m = /^ok:(\d+)\/(\d+)(.*)$/.exec(lo);
      if (m) {
        var short = Number(m[1]) < Number(m[2]);
        cvm += (cvm ? ' ' : '') + (short ? '⚠ 快照 ' : '快照 ') + m[1] + '/' + m[2] + (m[3] || '');
      } else {
        cvm += (cvm ? ' ' : '') + '⚠ 快照 ' + lo;
      }
    }
    cvm = cvm ? cvm + '  ' : '';
    // 实时带宽：↑ 上行 ↓ 下行。口径见 `traffic` 的注释 —— 下行只算新帧，
    // 所以开局窗口关掉的那一刻会看到它从几百 KB/s 掉到十几 KB/s。
    tickTraffic(now);
    el.textContent = voided
      + cvm
      + (silent ? '⚠ 静默 ' + diagLast.silentTicks + 's  ' : '')
      + '↑' + bpsText(traffic.upBps) + ' ↓' + bpsText(traffic.downBps)
      + '  tick ' + stat.tick
      + '  服务器 ' + fpsText(serverFps)
      + '  执行 ' + fpsText(execFps)
      + '  渲染 ' + fpsText(renderFps)
      + '  领先 ' + (stat.lead || 0)
      + '  补 ' + (stat.replays || 0)
      + '  缺 ' + (stat.gap || 0)
      + '  同伴 ' + mateCount
      + ' · 影子 ' + shadowCount
      // 帧间隔 vs 绘制耗时：渲染帧率低的时候，这两个数直接分清责任
      //   「间隔大、绘小」= 引擎根本没给帧（rAF 被节流 / 页面被遮挡）
      //   「间隔小、绘大」= 绘制吃满了这一帧（该优化 paint）
      + '  [间隔 ' + msText(stat.frameGapMs) + ' 绘 ' + msText(stat.paintMs)
      + ' 主线程 ' + fpsText(mainThread.fps)
      // 渲染密度：2x = 2560×1440，每帧 4 倍纹理上传。它是「画面动了但上不了屏」
      // 的头号嫌疑，必须能在角标上直接确认生效没有。
      + ' ×' + (typeof stat.surfaceScale === 'number' ? stat.surfaceScale : '?')
      // 插值进度：恒 0 = 一直在画上一步，画面会退化成 24Hz 逐帧跳，
      // 而渲染/执行帧率全都正常 —— 这是「数字都好看但就是卡」的元凶。
      + ' α' + (typeof stat.alpha === 'number' ? stat.alpha.toFixed(2) : '?') + ']'
      // upd = 宿主每秒递来几次 game_update（平台层活没活）
      // del = 已经投递给引擎的帧号水位；srv = 服务器当前帧号
      // 「upd 0、srv 不动」= 平台静默；「upd 有、srv 涨、del 也涨但服务器为 0」
      // = 投递被水位挡住 —— 这两种的修法完全不同，所以必须分开展示。
      + '  [upd ' + (updatesPerSec === null ? '--' : updatesPerSec.toFixed(0)) + '/s'
      + ' del ' + S.delivered + ' srv ' + srvTick + ']';
    // 长时间 `缺 > 0` 说明补帧通道没通，不只是卡一下。
    if ((stat.gap || 0) > 0 && (stat.replays || 0) > 3) el.style.color = '#f09595';
    // 服务器帧率的判据是**逻辑帧率**（`NET_HZ` = 24），不是 60 了。低于 19
    // 节奏已经开始丢帧，低于 14 是明显掉拍。
    if (serverFps !== null) {
      el.style.color = serverFps < 14 ? '#f09595' : (serverFps < 19 ? '#f0b429' : '#9fe1cb');
    }
    // 执行帧率明显低于服务器 = 在积压，`领先` 会跟着涨。这一条比看领先更早
    // 暴露问题：领先还没涨起来，差额已经能看出来了。
    if (serverFps !== null && execFps !== null && execFps < serverFps * 0.9) {
      el.style.color = '#f0b429';
    }
    // 「没拿到帧」与「画得慢」分色：间隔 > 33ms（< 30fps）但绘制不到一半，
    // 就是引擎没在给帧（页面被遮挡 / rAF 被节流），优化 paint 一点用都没有。
    if (typeof stat.frameGapMs === 'number' && stat.frameGapMs > 33
      && typeof stat.paintMs === 'number' && stat.paintMs < stat.frameGapMs * 0.5) {
      el.style.color = '#f0b429';
    }
    // 主线程跟不上引擎 = 负担压在主线程（平台回调 / postMessage / 序列化），
    // 引擎自己画得再快也没用。这是「PVP 比 PVE 顿」最直接的一个判据。
    if (mainThread.fps !== null && renderFps !== null && mainThread.fps < renderFps * 0.8) {
      el.style.color = '#f0b429';
    }
    // 静默优先级最高：此时其它数字（渲染/绘制）全都正常，只有「没有数据」这一条
    // 是真的。不给红色就会被读成「一切正常」，正是 2026-11-22 用户报的那个坑。
    if (silent) el.style.color = '#f09595';
  }

  function hideDiag() {
    if (diagEl && diagEl.parentNode) diagEl.parentNode.removeChild(diagEl);
    diagEl = null;
    // 累计量一起清：下一局是从 `armTimeline` 归零的新时间轴，留着旧值会让
    // 第一拍照样算出负增量（本次作废），白白丢一秒读数。
    diagLast.tick = 0;
    diagLast.at = 0;
    diagLast.framesIn = 0;
    diagLast.renderFrames = 0;
    diagLast.execTicks = 0;
    diagLast.serverFps = null;
    diagLast.renderFps = null;
    diagLast.execFps = null;
  }

  /* --------------------------- Worker → 平台 --------------------------- */

  if (S.channel) {
    S.channel.onmessage = function (event) {
      var msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'netStat') {
        S.lastStat = msg.stat || null;
        renderDiag(S.lastStat);
        return;
      }
      if (msg.type === 'trace') {
        // Worker 里的开局事件（deploy 判定 / 座位 / 门禁 / 建世界）。
        // 这些发生在另一个 JS 堆里，主窗口只能靠这条消息把它们并进同一个黑匣子。
        TRACE('worker', msg.ev, msg.data);
        return;
      }
      if (msg.type === 'ready') {
        // 本构建的协议版本：用于校验 relay 广播（见 `protocolRuleset`）。
        if (typeof msg.ruleset === 'string' && msg.ruleset) S.protocolRuleset = msg.ruleset;
        // Worker 是后启动的（它起来之前发的消息没人收）。握手时**由主窗口**
        // 重发缓存的完整座位消息，否则 Worker 不知道自己已经在联机局里。
        resendSeat();
        return;
      }
      if (msg.type === 'seatNeed') {
        // Worker 中途重载 / 丢了座位：主动要，主窗口就补。
        resendSeat();
        return;
      }
      if (msg.type === 'snapshotNeed') {
        /*
         * 引擎就绪后发现帧 0 前置数据不全（自己那份 / 队友星图缺失）。
         * 主窗口只做转发 + 500 ms 节流，判据不在自己手里；relay 按 playerId
         * 一对一回包，不会因为一个人少数据让全房重发。
         */
        var askAt = Date.now();
        if (askAt - S.snapshotAskedAt > 500) {
          S.snapshotAskedAt = askAt;
          sendUp({ needSnapshot: true });
          TRACE('net', 'snapshot.need', { player: S.playerId.slice(0, 8) });
        }
        return;
      }
      if (msg.type === 'netHash') {
        // 状态指纹：服务端只做比对，不裁决。分叉时它会把两边都记下来。
        sendUp({ tick: msg.tick, hash: msg.hash, parts: msg.parts });
        return;
      }
      if (msg.type === 'netLoadoutsMissing') {
        // relay 判定「有人没交开局装备快照」：**不空快照硬开**，由主窗口把这局作废。
        // 空快照会让两端属性从 tick 0 起就不同，那是最难查的一类分叉。
        TRACE('worker', 'gate.timeout', {
          missing: msg.missing || 0,
          seatMissing: msg.seatMissing === true,
          why: msg.why || '',
          cvm: S.cvmLoadouts,
          peers: S.peers.length,
        });
        if (typeof host.onLoadoutsMissing === 'function') {
          try {
            host.onLoadoutsMissing(msg.missing || 0, {
              seatMissing: msg.seatMissing === true,
              why: typeof msg.why === 'string' ? msg.why : '',
            });
          } catch (err) {
            console.warn('[net] 处理「快照未齐」失败', err);
          }
        }
        return;
      }
      if (msg.type === 'netResync') {        // 引擎重建了执行指针（新一局）：这边也必须把「已投递水位」清掉，
        // 否则窗口里还留着的旧帧会被当成「已经给过了」而永远不再投递。
        S.delivered = -1;
        S.replaySeq = -1;
        S.stats.resyncs = (S.stats.resyncs || 0) + 1;
        return;
      }
      if (msg.type === 'netReplay') {
        // 缺口立刻补：客户端只描述区间，不解释原因（抖动 / 断线 / 重连同一条通道）。
        if (sendUp({ replay: { from: msg.from, to: msg.to } })) {
          S.stats.replays = (S.stats.replays || 0) + 1;
        }
        return;
      }
      if (msg.type === 'netReplayAck') {
        // 取走了就让服务端删掉，不然每轮广播都会重带一份。
        sendUp({ replayAck: msg.seq });
        return;
      }
      if (msg.type !== 'netOut') return;
      if (!S.active || !S.session) return;
      if (typeof msg.b !== 'string' || !msg.b) return;
      // 平台这条通道只收 JSON；帧本身是定长二进制，外面套 base64。
      // **`s` 是意图序号，不是帧号** —— 落在哪一帧由服务器决定。
      // 发送失败不是致命错误：下一批还会再发，服务器那边那几帧就是空输入。
      if (sendUp({ s: msg.s, b: msg.b })) S.stats.sends += 1;
    };
  }

  /* --------------------------- 平台 → Worker --------------------------- */

  /**
   * 平台的状态广播。服务端把每个人的输入包按 tick 收在 `state.inputs` 里，
   * 这里挑出「不是自己的、还没交付过的」交给 Worker。
   *
   * 去重是必须的：服务端保留最近 6 个 tick 的包，同一批会被广播好几次。
   * 不过滤的话 Worker 侧会把它们全当迟到帧计数，真问题就被埋在噪声里了。
   */
  function onGameUpdate(raw) {
    if (!S.active || !raw || typeof raw !== 'object') return;
    // 不同宿主对 game_update 的包装不一致：有的直接给 game state，有的包一层
    // `{ type, seq, state }`。两种都认，诊断里能看出解了哪一层。
    var state = raw;
    var wrapped = raw.state && typeof raw.state === 'object'
      && !raw.inputs && !Array.isArray(raw.players);
    if (wrapped) state = raw.state;
    S.stats.updates += 1;
    /*
     * 协议自检：relay 广播的 ruleset 必须与本构建一致。
     *
     * 帧是定长二进制（16 字节、坐标 i32）。版本不同 ⇒ 字节布局不同 ⇒ 解码不报错
     * 但字段错位 ⇒ 每个玩家的输入都变成别人的。这比"卡"更危险，因为它看起来
     * 只是延迟。所以不一致时**一帧都不投递**。
     */
    if (S.protocolRuleset && typeof state.ruleset === 'string'
      && state.ruleset !== S.protocolRuleset) {
      if (S.rulesetMismatch !== state.ruleset) {
        S.rulesetMismatch = state.ruleset;
        console.error('[net] 协议版本不一致：relay=' + state.ruleset
          + ' 本地=' + S.protocolRuleset + '（拒绝接收帧）');
        if (typeof host.onRulesetMismatch === 'function') {
          try {
            host.onRulesetMismatch(S.protocolRuleset, state.ruleset);
          } catch (err) { /* 收尾失败也不该让帧流继续 */ }
        }
      }
      return;
    }
    // relay 的 CVM 出网探测结果。它是「loadout 由 CVM 下发」这条路的前置条件，
    // 而 relay 的日志在云端看不到 —— 只有这个字段能把它带回我们眼前。
    if (state.stats && typeof state.stats.cvmProbe === 'string') {
      S.cvmProbe = state.stats.cvmProbe;
    }
    // 快照拉取结果（`ok:2/2` = 两名成员都对上了）。同样只在终态更新，
    // `pending` 不该一直挂在角标上。
    if (state.stats && typeof state.stats.cvmLoadouts === 'string'
      && state.stats.cvmLoadouts !== S.cvmLoadouts) {
      var prevCvm = S.cvmLoadouts;
      S.cvmLoadouts = state.stats.cvmLoadouts;
      TRACE('relay', 'cvm.loadouts', { from: prevCvm, to: S.cvmLoadouts });
    }
    // relay 自己的开局事件流（只在开局窗口内下发，见 `stats.relayTrace`）。
    // 它是云端进程唯一能把内部时序带出来的通道 —— pvp-host.log 里通常只有
    // 宿主启动行，房间服务的 stdout 不一定被转发。
    if (state.stats && typeof state.stats.relayTrace === 'string'
      && state.stats.relayTrace !== S.relayTrace) {
      var prev = S.relayTrace || '';
      S.relayTrace = state.stats.relayTrace;
      // 广播里带的是**全量**日志，整块记会每帧重复一整段。按公共前缀
      // 只把新增的行并进黑匣子，输出才是一条按时间排好的事件流。
      var lines = S.relayTrace.split('\n');
      var old = prev.split('\n');
      var start = 0;
      while (start < lines.length && start < old.length && lines[start] === old[start]) start += 1;
      for (var i = start; i < lines.length; i += 1) {
        if (lines[i]) TRACE('relay', 'log', { text: lines[i] });
      }
    }

    /*
     * **同一帧只处理一次。**
     *
     * 2026-11-22 真机实测：`upd` 是 113 次/秒，而服务器逻辑帧率只有 24 Hz ——
     * 平台把同一次广播回调了四五遍（事件通道 + 兜底轮询 + 可能的重复事件名）。
     * 每一遍都要跑下面这一整套：`JSON.stringify(peers)`、遍历 `inputs` 组批次、
     * `postMessage` 给 Worker。这些全在**主线程**上，而 PVE 根本没有这条链路 ——
     * 所以「PVP 比 PVE 顿」有很大一部分是这里，不是引擎。
     *
     * 同一帧重复到达时状态没有任何变化，跳过是安全的：补帧回包最多延后一帧
     * （41 ms）才被看到，而它在服务端有 3 秒 TTL，不影响正确性。
     */
    var frameNow = serverFrameOf(state);
    var seatOnly = false;
    if (frameNow >= 0) {
      if (S.firstFrameAt < 0) {
        S.firstFrameAt = frameNow;
        TRACE('net', 'frame.first', { frame: frameNow, players: (state.players || []).length });
      }
      if (frameNow === S.lastFrameApplied) {
        S.stats.dupUpdates += 1;
        /*
         * **只跳过帧投递，不跳过座位检查**。名单 / 快照 / seed 可能在同一个
         * 服务器帧内变化（relay 每轮给新对象），而 netSeat 是 Worker 建世界
         * 的唯一输入。以前这里直接 return：服务器还没出帧时，后进房的人
         * 永远拿不到名单 ⇒ 门禁超时报「没收到队友的座位信息」。
         */
        seatOnly = true;
      }
      if (!seatOnly) S.lastFrameApplied = frameNow;
    }

    /*
     * 下行计量：**只算真正的新帧**。
     *
     * 重复投递（同一轮广播被回调 4~5 次）在链路上同样占带宽，但每算一次都要
     * `JSON.stringify(整份快照)` —— 开局窗口内那是 12 KB，113 次/秒会把主线程
     * 吃掉。所以这里量的是「服务器这一秒产出了多少字节」，与 `probe-bandwidth`
     * 的口径一致；要链路层真实字节得看 NetLimiter / DevTools，两者会差 4~5 倍。
     */
    // 重复帧不再算下行字节：开局窗口内整份快照约 12KB，广播被平台回调
    // 4~5 次/帧，每轮都 stringify 会把主线程吃掉（这正是原去重的理由）。
    if (!seatOnly) {
      try {
        var downBytes = byteLen(JSON.stringify(state));
        traffic.down += downBytes;
        traffic.downTotal += downBytes;
      } catch (err) {
        // 序列化失败不影响玩法 —— 流量的数字少一份，别把整帧丢掉。
        S.stats.errors += 1;
      }
    }
    S.sessionStateKeys = (wrapped ? ['(wrapped)'] : [])
      .concat(Object.keys(raw)).concat(wrapped ? Object.keys(state) : []).slice(0, 24);

    // 广播节奏：只在服务器帧号真的前进时记一次（同一帧被重复投递不算）。
    if (typeof state.serverTick === 'number' && state.serverTick !== S.timing.lastTick) {
      var nowMs = (typeof performance !== 'undefined' ? performance.now() : Date.now());
      if (S.timing.lastAt > 0) {
        S.timing.gaps.push(nowMs - S.timing.lastAt);
        if (S.timing.gaps.length > 300) S.timing.gaps.shift();
      }
      S.timing.lastTick = state.serverTick;
      S.timing.lastAt = nowMs;
    }

    /*
     * 一对一快照回包：只取自己那一份（别人请求的与自己无关）。
     * 合并进持久缓存后立刻 ack，relay 下一轮就把它从广播字段里摘掉。
     */
    var srep = state.snapshotReply;
    if (srep && typeof srep === 'object' && S.playerId) {
      var mineSnap = srep[S.playerId];
      if (mineSnap && typeof mineSnap.seq === 'number' && mineSnap.seq !== S.snapshotReplySeq
        && Array.isArray(mineSnap.players)) {
        S.snapshotReplySeq = mineSnap.seq;
        for (var si = 0; si < mineSnap.players.length; si += 1) {
          var sp = mineSnap.players[si];
          if (sp && sp.id && sp.snapshot) {
            S.snapshotCache[sp.id] = sp.snapshot;
            S.seenSnapshots[sp.id] = true;
          }
        }
        sendUp({ snapshotAck: mineSnap.seq });
        TRACE('net', 'snapshot.reply', { seq: mineSnap.seq, n: mineSnap.players.length });
      }
    }

    var players = Array.isArray(state.players) ? state.players : [];
    /*
     * 帧 0 前置广播：relay 只在收齐且帧钟未起跑那一轮带 `players[].snapshot`。
     * 平台是 last-value 缓存，下一轮 `game_update` 就覆盖了 —— 所以这一刻
     * 必须抽出来存进 `S.snapshotCache`，之后每轮都从缓存读，不再看本轮带不带。
     */
    for (var ci = 0; ci < players.length; ci += 1) {
      var ce = players[ci];
      if (ce && ce.id && ce.snapshot) {
        S.snapshotCache[ce.id] = ce.snapshot;
        S.seenSnapshots[ce.id] = true;
      }
    }
    var peers = [];
    // **本机自己那份快照**：PVP 铁律是本机不能用自己的东西影响世界，
    // 所以 runInventory / 星图也只能来自 relay 下发的这一份（Worker 靠它建自己）。
    var selfSnapshot = S.snapshotCache[S.playerId] || null;
    var i;
    for (i = 0; i < players.length; i += 1) {
      var entry = players[i];
      if (!entry || !entry.id) continue;
      if (entry.id === S.playerId) continue;
      peers.push({ id: entry.id, name: entry.name || '',
        snapshot: S.snapshotCache[entry.id] || null });
    }
    // 签名必须包含 snapshot：名单没变但对方装备到齐了，也要重发一次 netSeat，
    // 否则 Worker 永远等不到「装备齐」这个信号，会一直停在门禁上。
    // （玩家自己不再上报快照 —— 单一数据源，权威数据在 CVM。）

    /*
     * 黑匣子：名单 / 快照 / 世界参数**变化时**记一条。
     * 「缺 1 人」在这条里是一眼可见的：peers 里 `snap:none` 的那个 id
     * 就是门禁不放行的人；`self:none` 则是本机自己没拿到，世界建不出来。
     */
    var traceSig = (state.seed === undefined ? 'null' : state.seed) + '|'
      + (state.kind === undefined ? 'null' : state.kind) + '|'
      + (state.runKey === undefined ? 'null' : state.runKey) + '|'
      + (selfSnapshot ? 1 : 0) + '|'
      + peers.map(function (p) { return p.id + ':' + (p.snapshot ? 1 : 0); }).join(',');
    if (traceSig !== S.traceSig) {
      S.traceSig = traceSig;
      TRACE('net', 'state', {
        frame: state.frame,
        self: selfSnapshot ? 'snap' : 'none',
        peers: peers.map(function (p) {
          return (p.id || '').slice(0, 8) + ':' + (p.snapshot ? 'snap' : 'none');
        }),
        seed: state.seed === undefined ? null : state.seed,
        kind: state.kind === undefined ? null : state.kind,
        key: state.runKey === undefined ? null : state.runKey,
        cvm: state.stats ? state.stats.cvmLoadouts : null,
      });
    }

    /*
     * 这里**不再请求补发**。以前用主窗口的 `seenSnapshots` 自判「有人没见过」
     * 就重开全房广播窗口 —— 主窗口比引擎早十几秒加载完，它一见到快照就停发，
     * 晚就绪的 Worker 反而永远拿不到。现在由引擎在缺自己 / 缺队友星图时发
     * `snapshotNeed`，主窗口只转发（500 ms 节流），relay 一对一回包。
     */

    // 世界参数（种子 / 关卡类型）也只认服务端：两者都进 hash（SHARED_KEYS），
    // 客户端自己带一份就等于"每台机器算自己的世界"。还没拉到就是 null。
    var roundSeed = typeof state.seed === 'number' ? state.seed : null;
    var roundKind = typeof state.kind === 'string' ? state.kind : null;
    // 本局掉落 uid 的 key（2026-12-26）：和 seed / kind 一样只认 relay 下发的值。
    var roundKey = typeof state.runKey === 'string' && state.runKey ? state.runKey : null;

    // 自己的快照只按「有没有」进签名：一局一份，内容不会变，没必要每帧
    // stringify 那 5–6KB。
    var seatSig = JSON.stringify(peers) + '|self:' + (selfSnapshot ? 1 : 0)
      + '|s:' + roundSeed + ':' + roundKind + '|k:' + roundKey;
    if (seatSig !== S.seatSig) {
      S.seatSig = seatSig;
      S.peers = peers;
      S.stats.seats += 1;
      sendSeat({
        type: 'netSeat', active: true, playerId: S.playerId, peers: peers,
        self: selfSnapshot, seed: roundSeed, kind: roundKind, key: roundKey,
      });
    }

    // 同一帧的重复回调：座位检查已跑完（可能刚补发了一条 netSeat），
    // 但帧投递不能重复 —— 重复投递会让 Worker 把同一 tick 执行两次。
    if (seatOnly) return;

    /*
     * 帧投递：**一个 tick 一个批次，包含所有人的意图（含自己）**。
     *
     * 为什么要含自己：v2 里本机输入也要等服务器贴帧、广播回来才生效（不做
     * 预表现）。以前这里把 `pid === S.playerId` 过滤掉，是因为 v1 的客户端
     * 自己留着一份本地副本 —— 那份副本正是分叉的源头。
     */
    var batches = [];
    var inputs = state.inputs;
    if (inputs && typeof inputs === 'object') {
      var highest = S.delivered;
      for (var key in inputs) {
        if (!Object.prototype.hasOwnProperty.call(inputs, key)) continue;
        var tick = Number(key);
        if (!Number.isFinite(tick)) continue;
        if (tick <= S.delivered) continue;
        var bucket = inputs[key];
        if (!bucket || typeof bucket !== 'object') continue;
        var frames = [];
        for (var pid in bucket) {
          if (!Object.prototype.hasOwnProperty.call(bucket, pid)) continue;
          var packet = bucket[pid];
          if (!packet || typeof packet.b !== 'string') continue;
          frames.push({ from: pid, b: packet.b });
        }
        // **空帧也要投递**：服务器每帧都写窗口，全员没输入的帧是空对象。
        // 跳过它，Worker 的执行指针就推不动 —— 画面停住，还会误报缺口去补帧。
        batches.push({ tick: tick, frames: frames });
        if (tick > highest) highest = tick;
      }
      // 水位只推进到「这一轮见到的最大帧号」。中间若真有洞，客户端会发 replay
      // 从服务端的全量历史里取 —— 不靠广播碰运气。
      S.delivered = highest;
    }
    // 服务器逻辑帧号（见 `serverFrameOf`）。**每轮都要带给 Worker**，哪怕这一轮
    // 一个可投递的帧都没有：
    //   - 广播窗口只有最近 4 帧，后台 / 断线一会儿回来时窗口早跳过去了；
    //   - 若 `S.delivered` 恰好停在那 4 帧之后，Worker 会一帧都收不到，也就
    //     **完全不知道服务器已经跑到几千帧**，于是既不补帧也不追，永久卡死。
    // 有了 srv，Worker 至少能算出「落后多少」并向服务器要 replay 补。
    var srvFrame = serverFrameOf(state);
    if (batches.length > 0) {
      S.stats.packetsIn += batches.length;
      post({ type: 'netIn', batches: batches, srv: srvFrame });
      S.srvSent = srvFrame;
    } else if (srvFrame >= 0 && srvFrame !== S.srvSent) {
      // 只在服务器帧号**变了**才发这条空投递：它是「落后多少」的唯一外部来源，
      // 但同一帧重复回调时发它只会白白占用主线程（实测被放大到 113 次/秒）。
      post({ type: 'netIn', batches: [], srv: srvFrame });
      S.srvSent = srvFrame;
    }

    // 补帧回包：只取自己那一份（别人请求的块与自己无关）。
    var reply = state.reply;
    if (reply && typeof reply === 'object' && S.playerId) {
      var mine = reply[S.playerId];
      if (mine && typeof mine.seq === 'number' && mine.seq !== S.replaySeq
        && Array.isArray(mine.data)) {
        S.replaySeq = mine.seq;
        post({ type: 'netReplayData', replay: { seq: mine.seq, data: mine.data } });
      }
    }

    // 分叉：服务器只记录不裁决，这里只提示一次，避免每秒刷屏。
    var diverged = state.diverged;
    if (diverged && typeof diverged.tick === 'number' && diverged.tick !== S.divergedTick) {
      S.divergedTick = diverged.tick;
      // 服务端第一次分叉时留下的分项指纹：定位「哪一项先不同」的唯一硬证据。
      S.divergedParts = {
        a: diverged.partsA || null,
        b: diverged.partsB || null,
      };
      post({
        type: 'netDiverged',
        tick: diverged.tick,
        a: diverged.a,
        b: diverged.b,
        hashA: diverged.hashA,
        hashB: diverged.hashB,
      });
      console.error('[net] 两端状态分叉 @tick', diverged.tick,
        diverged.hashA, diverged.hashB, JSON.stringify(S.divergedParts));
    }
  }

  /* ------------------------------ 生命周期 ----------------------------- */

  /* ---------------------------- 开局握手 ------------------------------- */

  /** 从会话现算参战名单，不依赖事件推送的时机。 */
  function peersFromSession() {
    var list = [];
    if (!S.session) return list;
    var st = S.session.state;
    var players = (st && Array.isArray(st.players)) ? st.players
      : (Array.isArray(S.session.players) ? S.session.players : []);
    for (var i = 0; i < players.length; i += 1) {
      var p = players[i];
      var id = p && (p.id || p.playerId);
      if (!id || id === S.playerId) continue;
      list.push({ id: id, name: p.name || p.displayName || '' });
    }
    return list;
  }

  /** 服务端 state 的只读摘要：验收时用来回答「输入到底上去了没有」。 */
  function sessionSnapshot() {
    var st = S.active && S.session ? S.session.state : null;
    if (!st || typeof st !== 'object') return null;
    var ticks = Object.keys(st.inputs || {}).sort(function (a, b) { return Number(a) - Number(b); });
    var recent = [];
    for (var i = Math.max(0, ticks.length - 3); i < ticks.length; i += 1) {
      recent.push({ t: ticks[i], pids: Object.keys(st.inputs[ticks[i]]) });
    }
    return {
      serverTick: st.serverTick,
      stats: st.stats || null,
      inputTicks: ticks.length,
      recent: recent,
    };
  }

  /**
   * 平台 runtime 只有在**房主**调用 `startGame()` 之后才会 `createGame`、
   * 进入 `playing`、开始 50ms 的 `tick()` 并广播 `game_init` / `game_update`。
   * P1 只做了 createRoom/joinRoom/reportSeated，从没调过它 —— 于是服务端
   * 一直停在 `waiting`，`sendAction` 上去了却没有 game 实例接收，两边
   * `updates === 0`。这是 P2 第一次双人验收失败的真正原因。
   *
   * 非房主调用会被平台忽略；判断一次能少一堆无意义的 game_loading。
   */
  function isRoomOwner() {
    if (!S.session) return false;
    if (typeof S.session.isRoomOwner === 'function') {
      try { if (S.session.isRoomOwner()) return true; } catch (err) { /* 落到 isHost */ }
    }
    return S.session.isHost === true;
  }

  /**
   * 告诉 relay 本局的 matchId（它据此向 CVM 拉全员开局快照）。
   *
   * 为什么由一个客户端上报、而不是 relay 自己查：`createGame(players, match?)`
   * 只给了 `reportLoading`，relay 拿不到自己的 roomId / matchId。而局号是
   * **谁都可以报**的东西 —— 不需要那个人的连接还活着，只要还有一个客户端在。
   */
  /**
   * 准备期上报本房权威快照（2026-12-12 剥离 CVM）。
   *
   * 形状与原先上传 CVM 的 loadout 一致：`{ loadout, stars }`。服务端
   * `applyAction` 按平台名单 id 存进房内 Map，`start()` 收齐才 `game_init`，
   * 再由 `snapshot()` 逐字段广播给两端 —— 本机不许拿这份建世界。
   */
  function reportSnapshot() {
    // 首报时把锁定那份缓存下来：deploy 会清掉 lockedDeployment，
    // 而准备期可能需要在 createGame 回调之后重发（按 id 覆盖，幂等）。
    if (!S.snapshotPayload) {
      var host = window.MetaShell;
      var locked = host && host.lockedDeployment;
      if (!locked) return;
      S.snapshotPayload = { loadout: locked.loadout, stars: locked.stars };
    }
    sendUp({ snapshot: S.snapshotPayload });
  }

  function declareMatch(matchId) {
    if (typeof matchId !== 'string' || !matchId) return;
    S.matchId = matchId;
    // 这一条上行是 relay 去 CVM 拉快照的唯一触发点。它没发出去，
    // 后面就必然「全员缺快照」—— 所以必须留下发送记录。
    TRACE('net', 'declare.match', { matchId: matchId.slice(0, 8) });
    sendUp({ matchId: matchId });
  }

  function tryStartGame() {    if (!S.session || typeof S.session.startGame !== 'function') return;
    if (!isRoomOwner()) return;
    try {
      S.session.startGame();
    } catch (err) {
      // 已经开过、或人数还没到 minPlayersToStart：都不是致命错误，
      // 看门狗（`maybeStartGame`）会在下一轮再试。
      console.warn('[net] startGame 未被接受', err);
    }
  }

  /**
   * 看门狗上限。`pollSession` 是 **60ms 一轮**（见 `setInterval`），所以
   * 300 轮 ≈ 18 秒；50 轮 ≈ 3 秒。写成「轮」而不是毫秒，是为了不受轮询
   * 节奏变化的影响 —— 但改轮询间隔时这两个数要跟着算一遍。
   */
  var GAME_START_MAX_TRIES = 300;
  /** 前 3 秒只在确认自己是房主时调用（避免两个客户端抢着 startGame）。 */
  var GAME_START_TRUST_HOST_TRIES = 50;

  /**
   * 服务器是不是已经在出帧了。
   *
   * 判据是「收到过任何一帧或一 tick 输入」，不是 `startGame()` 有没有抛错 ——
   * `startGame()` 成功是静默的，抛错也不代表失败（可能已经开过了）。
   */
  function gameRunning(state) {
    if (!state || typeof state !== 'object') return false;
    if (typeof state.serverTick === 'number' && state.serverTick > 0) return true;
    var inputs = state.inputs;
    return Boolean(inputs && typeof inputs === 'object' && Object.keys(inputs).length > 0);
  }

  /**
   * 开局看门狗：**这是唯一保证服务器会启动的地方**。
   *
   * 为什么不能只靠 `attach()` 里那一次 `tryStartGame()`：走快速匹配时房主由
   * 撮合服务指派（`create_room` 的那一方），但 `session.isHost` 这个标记在
   * `attach()` 那一刻经常还没落到会话上。2026-11-22 双人实测：两边名单到了
   * （同伴 1 / 影子 1）、输入通道也通了，但 `服务器 0.0/s`、`tick 0` 卡死 ——
   * 就是没人调成 `startGame`，服务器停在 waiting。
   *
   * 两级策略：前 3 秒只信 `isRoomOwner()`（防止两个客户端抢着启动）；之后
   * 不再等 host 标记同步，直接调 —— 平台对非房主的调用是**忽略**（不抛错），
   * 多调一次没有副作用，比永久卡死强。
   */
  function maybeStartGame(state) {
    if (!S.session || typeof S.session.startGame !== 'function') return;
    if (S.startRetries >= GAME_START_MAX_TRIES) return;
    if (gameRunning(state)) return;
    S.startRetries += 1;
    if (S.startRetries === GAME_START_MAX_TRIES) {
      // 说清楚「放弃」这件事：再重试也不会变好，玩家需要的是知道该退了重开，
      // 而不是盯着 tick 0 等一个永远不会来的帧。
      console.warn('[net] startGame 连试 ' + GAME_START_MAX_TRIES
        + ' 次服务器仍未出帧，放弃自动启动。请退出房间重新匹配。');
      return;
    }
    if (!isRoomOwner() && S.startRetries <= GAME_START_TRUST_HOST_TRIES) return;
    try {
      S.session.startGame();
    } catch (err) {
      console.warn('[net] startGame 未被接受（第 ' + S.startRetries + ' 次）', err);
    }
  }

  /**
   * 兜底轮询：`session.state` 是会话自己维护的那份服务端快照
   * （真宿主探针确认它就在 client 的 own properties 里）。
   *
   * 为什么要它：平台事件（`onGameUpdate`）在真宿主里不一定推送。轮询同一份
   * `session.state` 不依赖事件，只是多花 300ms 一次的比较；事件通了的时候
   * 它什么都不会多做（签名没变就跳过）。
   */
  function pollSession() {
    if (!S.active || !S.session) return;
    // 准备期上报兜底：直到服务端广播回自己的快照，每轮重发（幂等）。
    // 覆盖「首次上报早于 createGame 回调、上行还没有 applyAction 接收方」的时序。
    if (!S.seenSnapshots[S.playerId]) reportSnapshot();
    var state = S.session.state;
    // 看门狗放在**最前面**，两个 return 之前都轮得到它：
    //   1. `state` 缺失本身就是「服务器没跑」的强信号，更要重试；
    //   2. 签名不变正是「一帧没出」的典型状态，恰恰这时候最需要重试。
    maybeStartGame(state);
    if (!state || typeof state !== 'object') return;
    var inputs = state.inputs || {};
    var players = Array.isArray(state.players) ? state.players.length : 0;
    var keys = Object.keys(inputs);
    var lastTick = keys.length > 0 ? keys[keys.length - 1] : 0;
    var signature = players + ':' + keys.length + ':' + lastTick + ':'
      + (state.serverTick || 0) + ':' + (state.stats ? state.stats.packets : 0);
    if (signature === S.lastSignature) {
      /*
       * 签名不变（服务器还没出帧 / 一帧都没动）时，名单与快照仍可能已经
       * 变了 —— relay 的 getState() 每轮都给新对象。座位检查必须照跑：
       * onGameUpdate 里的 seatOnly 会挡掉帧投递，只留 netSeat 判断。
       * 否则先进房的那个人永远等不到后进房者的名单（B 端 seatMissing）。
       */
      onGameUpdate(state);
      return;
    }
    S.lastSignature = signature;
    onGameUpdate(state);
  }

  /**
   * 开局时由 match-flow 调用。`session` 是 platform 的在线房间会话。
   * 返回 false 表示这套环境拿不到联机会话（本地静态预览）—— 调用方据此
   * 回落成单机，而不是假装联机。
   */
  function attach(session, view) {
    if (!session) {
      S.active = false;
      TRACE('net', 'attach.fail', { reason: 'no-session' });
      return false;
    }
    S.session = session;
    S.playerId = typeof session.getPlayerId === 'function' ? (session.getPlayerId() || '') : '';
    S.active = true;
    // 第一条 netSeat 就得带名单：Worker 只有看到 peers 才认为「入座完成」并
    // 开始推进。发一条空的、之后再补，会让 Worker 在空名单下把联机当单机狂跑，
    // 另一个人永远等不到它的 tick 0（2026-11-20 双人验收实测：B 跑到 732、
    // A 卡在 0）。
    S.peers = peersFromSession();
    S.delivered = -1;
    S.replaySeq = -1;
    S.divergedTick = -1;
    // 新房间 = 新名单：上一次房间存下的快照不算数。
    S.snapshotCache = {};
    S.snapshotReplySeq = -1;
    S.seenSnapshots = {};
    S.snapshotPayload = null;
    S.snapshotAskedAt = 0;
    // 流量从 0 起算：上一局的累计数会让「这局上行多少」看不出来。
    resetTraffic();
    S.lastSignature = '';
    S.sessionStateKeys = [];
    S.roomEvents = [];
    S.startRetries = 0;
    for (var u = 0; u < S.rawUnsubs.length; u += 1) {
      try { S.rawUnsubs[u](); } catch (err) { /* 已失效 */ }
    }
    S.rawUnsubs = [];
    if (S.startTimer) {
      clearTimeout(S.startTimer);
      S.startTimer = null;
    }
    // 顺序不能反：必须先进 `playing`，引擎才开始发输入。否则第一批
    // sendAction 落在还没有 game 实例的房间上，会被静默丢掉。
    tryStartGame();
    // 第三层保险：直接听会话的底层信号。`subscribeEvents` 的 handlers 在
    // createRoom/joinRoom 重建连接后可能失效，而 `session.state` 若只是快照
    // 也不会自己更新。底层 `on()` 不依赖这两者。事件名在不同构建里有
    // game_update / game_updated 两种，都挂上，靠 S.delivered 水位挡重复投递。
    if (typeof session.on === 'function') {
      ['game_init', 'game_initialized', 'game_update', 'game_updated'].forEach(function (type) {
        try {
          var off = session.on(type, function (payload) { onGameUpdate(payload); });
          if (typeof off === 'function') S.rawUnsubs.push(off);
        } catch (err) { /* 这个构建没这个事件名 */ }
      });
    }
    // 记录平台底层 room 到底下发了哪些事件。上面几层都过滤过一遍，
    // 只有这一层能看到「服务端其实什么都没发」这种根因。
    if (session.room && typeof session.room.on === 'function') {
      ['welcome', 'room_update', 'game_loading', 'game_init', 'game_update',
        'game_over', 'error', 'disconnected'].forEach(function (type) {
        try {
          var off2 = session.room.on(type, function (payload) {
            S.roomEvents.push({
              t: type,
              keys: payload && typeof payload === 'object' ? Object.keys(payload).slice(0, 8) : [],
            });
            if (S.roomEvents.length > 40) S.roomEvents.shift();
          });
          if (typeof off2 === 'function') S.rawUnsubs.push(off2);
        } catch (err) { /* 忽略 */ }
      });
    }
    // 座位消息必须先发、且必须带完整名单，再开始轮询。反过来（先轮询后发）
    // 会让轮询里那条带名单的 netSeat 被这条空的覆盖掉。
    // 也走 sendSeat：Worker 若恰好在这条之后才 ready，至少要有一条可重发。
    // 随后 onGameUpdate 发出的完整版（带 self / seed / kind / snapshot）会覆盖缓存。
    sendSeat({
      type: 'netSeat',
      active: true,
      playerId: S.playerId,
      peers: S.peers,
      members: view && view.match && view.match.members ? view.match.members.length : 0,
    });
    TRACE('net', 'attach.ok', {
      playerId: S.playerId,
      peers: S.peers.map(function (p) { return (p.id || '').slice(0, 8) + ':' + (p.name || '?'); }),
      members: view && view.match && view.match.members ? view.match.members.length : 0,
      matchId: view && view.match && view.match.id ? String(view.match.id).slice(0, 8) : null,
    });
    // 会话接上 = 进入开局准备期：立刻上报本房权威快照（不再报 CVM 局号）。
    // 不再在这里请求快照：请求必须由**引擎就绪后**发起（见 snapshotNeed），
    // 主窗口先起来就发，引擎拿不到数据，等于白开一次窗口。
    reportSnapshot();
    if (S.pollTimer) clearInterval(S.pollTimer);
    // 60ms 而不是 120ms：这段轮询是「对方输入从会话里到达引擎」的唯一通道之一，
    // 它的间隔直接叠加在链路延迟上。锁步的本地提前量只有 5 tick（约 83ms），
    // 轮询一档 120ms 就把它吃光了 —— 那必然导致每 tick 都在等对方。
    S.pollTimer = setInterval(pollSession, 60);
    pollSession();
    // 不再重试 startGame：每次调用都会让服务端重跑一次 createGame / game_init，
    // 把刚建立的时间轴打散。房主在双方 seated 之后只调一次就够了。
    return true;
  }

  function detach() {
    S.active = false;
    S.session = null;
    S.peers = [];
    S.delivered = -1;
    S.replaySeq = -1;
    S.lastFrameApplied = -1;
    S.srvSent = -1;
    S.lastSignature = '';
    S.sessionStateKeys = [];
    hideDiag();
    for (var u = 0; u < S.rawUnsubs.length; u += 1) {
      try { S.rawUnsubs[u](); } catch (err) { /* 已失效 */ }
    }
    S.rawUnsubs = [];
    if (S.pollTimer) {
      clearInterval(S.pollTimer);
      S.pollTimer = null;
    }
    if (S.startTimer) {
      clearTimeout(S.startTimer);
      S.startTimer = null;
    }
    S.seatSig = '';
    S.peers = [];
    // 新一局 = 新名单：上一局存下的快照不能再拿来建世界。
    S.snapshotCache = {};
    S.snapshotReplySeq = -1;
    S.seenSnapshots = {};
    S.snapshotPayload = null;
    S.snapshotAskedAt = 0;
    resetTraffic();
    post({ type: 'netSeat', active: false, playerId: '', peers: [] });
  }

  /**
   * 从后台回来时的恢复动作。**这是「切后台一会儿回来两边卡死」的正面修复。**
   *
   * 病根：浏览器对**隐藏页面**的 `setInterval` 会节流到秒级甚至分钟级，而
   * `pollSession` 正是 60 ms 一轮 —— 页面一进后台它就停摆。服务器照常 24 Hz
   * 出帧，客户端却一帧都不取；回来时广播窗口（`RECENT_FRAMES = 4`）早就跳过去
   * 几百帧了，`S.delivered` 若停在那之后，窗口里每一帧都会被 `tick <= delivered`
   * 挡掉，于是**一帧都收不到、也永远不知道该补哪一段** —— 角标上就是
   * 「服务器 0.0/s、执行 0.0/s、渲染 143/s」，看着像游戏在跑，其实数据早断了。
   *
   * 三件事缺一不可：
   * 1. 清水位 `S.delivered`，让窗口里的帧重新可投递；
   * 2. 立刻轮询一次，不等下一轮定时器（后台里那一轮可能还没到）；
   * 3. 把「服务器到哪了」重新带给 Worker —— 这一步靠 `pollSession → netIn.srv`
   *    完成，Worker 侧不需要额外状态（它只有 `nextTick` 和 buffer，没有水位）。
   *
   * 它救不回「连接本身已断」的情况 —— 那种只能靠角标的「⚠ 静默」提示玩家重进。
   */
  function resumeFromHidden() {
    if (!S.active || !S.session) return;
    S.delivered = -1;
    S.replaySeq = -1;
    S.lastFrameApplied = -1;
    S.srvSent = -1;
    S.lastSignature = '';
    diagLast.silentTicks = 0;
    diagLast.srv = -1;
    pollSession();
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') resumeFromHidden();
    });
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    // bfcache 恢复：页面被整体冻结过，定时器与连接都可能是旧的那一份。
    window.addEventListener('pageshow', function (ev) {
      if (ev && ev.persisted) resumeFromHidden();
    });
  }

  /** 只读诊断。UI 与验收脚本都读这一份，不各自维护计数器。 */
  /** 分位数：抖动用 p90，延迟帧 D 就是按它算的。 */
  function quantile(sorted, q) {
    if (sorted.length === 0) return 0;
    var i = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * q)));
    return sorted[i];
  }

  function timingSnapshot() {
    var gaps = S.timing.gaps.slice().sort(function (a, b) { return a - b; });
    var sum = 0;
    for (var i = 0; i < gaps.length; i += 1) sum += gaps[i];
    return {
      n: gaps.length,
      mean: gaps.length ? Math.round((sum / gaps.length) * 10) / 10 : 0,
      p50: Math.round(quantile(gaps, 0.5) * 10) / 10,
      p90: Math.round(quantile(gaps, 0.9) * 10) / 10,
      p99: Math.round(quantile(gaps, 0.99) * 10) / 10,
      max: gaps.length ? Math.round(gaps[gaps.length - 1] * 10) / 10 : 0,
      /** 偏离均值的绝对值 p90 = 抖动的直接度量（毫秒）。 */
      jitterP90: (function () {
        if (gaps.length === 0) return 0;
        var mean = sum / gaps.length;
        var dev = gaps.map(function (g) { return Math.abs(g - mean); })
          .sort(function (a, b) { return a - b; });
        return Math.round(quantile(dev, 0.9) * 10) / 10;
      })(),
    };
  }

  function status() {
    return {
      active: S.active,
      playerId: S.playerId,
      peers: S.peers.slice(),
      sends: S.stats.sends,
      packetsIn: S.stats.packetsIn,
      errors: S.stats.errors,
      updates: S.stats.updates,
      seats: S.stats.seats,
      divergedTick: S.divergedTick,
      /**
       * relay 的 CVM 出网探测结果（`ok:200:1234ms` / `fail:timeout` / `no-fetch`）。
       * 空字符串 = 还没收到任何一帧。
       */
      cvmProbe: S.cvmProbe,
      /** CVM 开局快照的匹配结果（`ok:2/2`）。`ok:1/2` 就是映射掉了人。 */
      cvmLoadouts: S.cvmLoadouts,
      /** 已收到过开局快照的远端人数（诊断「缺谁」用）。 */
      snapshotCount: Object.keys(S.seenSnapshots || {}).length,
      /** 第一次分叉时两端的分项 hash（怪 / 掉落 / 玩家 / 破坏物）。 */
      divergedParts: S.divergedParts || null,
      engine: S.lastStat,
      /** 状态广播的到达节奏：D 公式里的抖动量在这里。 */
      timing: timingSnapshot(),
      /**
       * 实时带宽（字节/秒）。`up` = 上行 payload，`down` = 服务器新帧的快照。
       * 口径见 `traffic` 注释：下行不含平台重复投递，所以它是**下界**。
       */
      traffic: {
        upBps: Math.round(traffic.upBps),
        downBps: Math.round(traffic.downBps),
        upTotal: traffic.upTotal,
        downTotal: traffic.downTotal,
      },
      /** 诊断：开局握手补了几次、会话 state 里到底有没有 inputs。 */
      startRetries: S.startRetries,
      sessionStateKeys: S.sessionStateKeys.slice(),
      isRoomOwner: isRoomOwner(),
      /** 服务端 state 摘要：看得到 inputs 里到底是谁的、哪些 tick 的包。 */
      session: sessionSnapshot(),
      /** 底层连接是否真的存在、平台实际下发过哪些事件。 */
      room: (function () {
        var s = S.session;
        if (!s) return null;
        var r = s.room;
        return {
          hasRoom: Boolean(r),
          roomKeys: r ? Object.keys(r).slice(0, 16) : [],
          roomId: s.roomId || '',
          isReady: Boolean(s.isReady),
          isHost: Boolean(s.isHost),
          players: (s.players || []).map(function (p) {
            return { id: p.id, isMe: Boolean(p.isMe), isHost: Boolean(p.isHost) };
          }),
          sendActionSrc: r && typeof r.sendAction === 'function'
            ? String(r.sendAction).slice(0, 300) : null,
          events: S.roomEvents.slice(-12),
        };
      })(),
    };
  }

  host.net = {
    attach: attach,
    detach: detach,
    status: status,
    onGameUpdate: onGameUpdate,
    declareMatch: declareMatch,
    reportSnapshot: reportSnapshot,
    /**
     * 开局黑匣子。控制台里 `MetaShell.net.trace()` 看数组，
     * `MetaShell.net.dumpTrace()` 打印并可复制一段纯文本。
     *
     * 为什么必须有：开局链路跨四个进程、两条异步通道，任何一处时序不同都
     * 表现为同一句「队友没同步装备」。日志能直接给答案（那一刻 peers 里谁
     * 没有 snap、relay 拉到几份、Worker 有没有收到座位），不用再靠读代码猜。
     */
    trace: function () { return window.MetaTrace ? window.MetaTrace.items() : []; },
    dumpTrace: function () {
      var text = window.MetaTrace ? window.MetaTrace.text() : '';
      try { console.log('[trace]\n' + text); } catch (err) { /* 控制台不可用 */ }
      return text;
    },
  };
})();
