/**
 * 快速匹配（搜打撤 PVP）—— 把「我们的撮合票」和「造化的房间」缝起来。
 *
 * 分工是刻意分开的，别合并：
 *   MetaMatch（assets/meta/match-client.ts）  → 我们自己的撮合服务：谁建房、谁加入、何时开
 *   PlatformClient.stateSync.createOnlineClient() → 造化房间：建房 / 进房 / 座位 / 断线恢复
 *
 * **为什么用 stateSync.createOnlineClient 而不是手搓 rooms.create/connect/join**：
 * 它是平台自带的房间生命周期封装，占座冲突、座位恢复、JWT 时序都由平台处理；
 * 手搓那三条调用的顺序错一步，表现就是「房间建好了但人没坐下」，而且不好查。
 * 我们只借它的房间能力，不碰它的 state sync（`sendAction` 一次都不调）——
 * 同步走帧同步（P2 的二进制 relay），不是状态同步。
 *
 * P1 的边界（诚实记在这里）：
 *   两人会进**同一个造化房间**、拿**同一个 seed**、各自起局。
 *   但还看不见对方 —— 输入 relay 是 P2。所以这一版验证的是
 *   「撮合 → 建房 → 入座 → 同时开局」这条链路，不是"能互砍"。
 */
(function () {
  'use strict';

  var host = window.MetaShell;
  var MM = window.MetaMatch;
  var AUTH = window.MetaAuth;
  /** 黑匣子（shell-bridge 先加载，正常一定存在）。 */
  var TRACE = window.MetaTrace ? window.MetaTrace.push : function () {};
  if (!host || !MM) {
    console.error('[match] MetaShell / MetaMatch 缺失，快速匹配不可用');
    return;
  }

  var POLL_MS = 1000;
  /** 建房/进房的重试上限。超过就 abort 回队，别把一张票耗在坏网络上。 */
  var MAX_TRIES = 3;

  var S = {
    /** idle | queueing | pairing | room | seated | playing | stopped */
    phase: 'idle',
    ticket: null,
    client: null,
    session: null,
    roomSession: null,
    roomId: null,
    reportedSeated: false,
    timer: null,
    busy: false,
    tries: 0,
    started: false,
    keepWaitOffered: false,
    /** 连续多少次没从服务器拿到票状态。≥3 就不再显示「排队中」，改为失联提示。 */
    pollFails: 0,
    /** 房间池：倒计时基准（平台 createdAt / 本地建房时刻）、名单人数、是否房主、解散中标记。 */
    roomCreatedAt: 0,
    roomPlayers: 0,
    isHost: false,
    disbanding: false,
    /** 准备期快照幂等重发定时器。 */
    snapshotTimer: null,
    /** 输入 relay 是否已接回（恢复座位与 game_init 都可能触发，只接一次）。 */
    relayAttached: false,
    /** 本次是通过座位恢复接回已有对局（门禁超时不散房）。 */
    resumed: false,
  };

  /* ------------------------------- DOM -------------------------------- */
  // 顶栏是 shell-bridge.js 用 className 建的（`.fx-controls` 没有 id），
  // 而且它是 `#fx-shell > .fx-bar > .fx-controls` —— 按 id 查会拿到 null。
  // 2026-12-04：顶部长条已删除，按钮改挂关卡页的行动区。
  var controls = document.querySelector('#fx-shell .fx-lobby-actions');
  if (!controls) {
    console.warn('[match] 找不到关卡页 .fx-lobby-actions，快速匹配按钮没挂上');
    return;
  }

  var btn = document.createElement('button');
  btn.id = 'fx-match';
  btn.type = 'button';
  btn.textContent = '快速匹配';
  btn.title = '搜打撤联机：满 4 队立即开局，不足 4 队等 60 秒';
  var deployBtn = document.getElementById('fx-deploy');
  controls.insertBefore(btn, deployBtn || null);

  var statusEl = document.createElement('span');
  statusEl.id = 'fx-match-status';
  statusEl.className = 'fx-match-status';
  controls.appendChild(statusEl);

  // 「继续等 / 取消」：独狼等满 60s 才出现，平时隐藏。
  var keepWrap = document.createElement('span');
  keepWrap.id = 'fx-match-keep';
  keepWrap.className = 'fx-match-keep';
  keepWrap.hidden = true;
  keepWrap.innerHTML =
    '<button id="fx-match-keep-go" type="button">继续等</button>' +
    '<button id="fx-match-keep-no" type="button">取消</button>';
  controls.appendChild(keepWrap);
  // 按钮现在挂在关卡页：只显示当前模式那一个（副本/主线=出征、搜打撤=快速匹配）。
  // 脚本顺序两种都可能，shell-bridge 初始化时也会调一次，这里补后加载的情况。
  if (host.syncModeButtons) host.syncModeButtons();

  var $ = function (id) { return document.getElementById(id); };

  function setStatus(text, kind) {
    statusEl.textContent = text || '';
    statusEl.className = 'fx-match-status' + (kind ? ' ' + kind : '');
  }

  /**
   * 匹配中点了不该点的入口时给一句**看得见**的提示。
   * 右下角 #status 只有 12px 小字，真机上等于没提示；这里借快速匹配按钮旁的
   * 排队状态条闪示 1.5 秒（加粗 + 红色），再恢复它本来的文案。
   * poll 每秒会刷新「排队中 · 已等 N 秒」，所以恢复只在文案仍是提示时做，
   * 绝不把状态条倒退回旧倒计时；也不碰 S.phase / 按钮态，纯表现层。
   */
  var busyTipTimer = null;
  var busyTipPrev = null;
  function busyTip() {
    // 连点时只顺延闪示时长，别把「提示本身」记成要恢复的原文案。
    if (!busyTipTimer) {
      busyTipPrev = { text: statusEl.textContent, cls: statusEl.className };
    }
    var corner = $('status');
    if (corner) {
      corner.textContent = '正在匹配中';
      corner.className = 'status bad';
    }
    statusEl.hidden = false;
    setStatus('正在匹配中', 'bad');
    statusEl.style.fontWeight = '700';
    if (busyTipTimer) clearTimeout(busyTipTimer);
    busyTipTimer = setTimeout(function () {
      busyTipTimer = null;
      statusEl.style.fontWeight = '';
      // 这期间 poll 已经写过新文案（或进入下一阶段），就别把它倒回去。
      if (busyTipPrev && statusEl.textContent === '正在匹配中') {
        statusEl.textContent = busyTipPrev.text;
        statusEl.className = busyTipPrev.cls;
      }
      busyTipPrev = null;
    }, 1500);
  }

  function setBusy(on) {
    S.busy = on;
    renderPhase();
  }

  /**
   * 按钮长什么样，只由「阶段」决定，不由"上一次请求有没有发完"决定。
   * 之前 beginMatch() 结尾无条件 setBusy(false)，结果进了队列、状态条写着"排队中"，
   * 按钮却退回「快速匹配」并且可点 —— 点了又被守卫静默吞掉，正是最难受的那种"看起来能用"。
   */
  function renderPhase() {
    if (S.reportedSeated || S.started) {
      btn.disabled = true;
      btn.textContent = '对局中';
      return;
    }
    if (S.phase === 'queueing' || S.phase === 'room') {
      // 排队中点它 = 取消，所以要保持可点，只是换个文案。
      btn.disabled = false;
      btn.textContent = '取消匹配';
      return;
    }
    btn.disabled = !!S.busy;
    btn.textContent = S.busy ? '匹配中…' : '快速匹配';
  }

  /* ----------------------------- 依赖探测 ------------------------------ */

  /** 造化宿主注入的 SDK。它同时带 rooms 与 stateSync 两套；本机静态预览没有它。 */
  function platform() {
    var p = window.PlatformClient;
    if (!p || !p.stateSync || typeof p.stateSync.createOnlineClient !== 'function') return null;
    return p;
  }

  /** 我们自己的账号会话。游客没有 token，匹配需要先登录。 */
  function session() {
    if (S.session) return S.session;
    if (!AUTH || typeof AUTH.createAuthClient !== 'function') return null;
    try {
      S.session = AUTH.createAuthClient().session();
    } catch (err) {
      console.warn('[match] 读会话失败', err);
      S.session = null;
    }
    return S.session;
  }

  function displayName() {
    var s = session();
    return (s && (s.display || s.username)) || '玩家';
  }

  /**
   * 联机诊断的一句话摘要，跟在失败文案后面。
   *
   * 只放**能区分原因**的三个数：CVM 拉取结果、房间名单人数、已收到的快照数。
   * `CVM ok:1/2` + `名单 2` + `已收 1` = 映射只对上一个人；
   * `CVM fail:timeout` = relay 根本连不上我们后端。两种都表现为同一句
   * 「队友没同步装备」，但修法完全不同。
   */
  function netDiagText() {
    try {
      var st = host && host.net && typeof host.net.status === 'function' ? host.net.status() : null;
      if (!st) return '';
      var parts = [];
      if (st.cvmLoadouts) parts.push('CVM ' + st.cvmLoadouts);
      if (st.peers && typeof st.peers.length === 'number') parts.push('名单 ' + st.peers.length);
      if (typeof st.snapshotCount === 'number') parts.push('已收 ' + st.snapshotCount);
      return parts.length > 0 ? ' · ' + parts.join(' / ') : '';
    } catch (err) {
      return '';
    }
  }

  /* ------------------------------ 轮询 -------------------------------- */

  function stopSnapshotTimer() {
    if (S.snapshotTimer) {
      clearInterval(S.snapshotTimer);
      S.snapshotTimer = null;
    }
  }

  function stopTimer() {
    if (S.timer) {
      clearInterval(S.timer);
      S.timer = null;
    }
    stopSnapshotTimer();
  }

  function finish(text, bad) {
    TRACE('match', 'finish', { text: text || '', bad: !!bad, phase: S.phase });
    /*
     * 开局失败 / 匹配作废时，**如果已经点过出征**，必须先把这一局扔掉再回大厅。
     *
     * 以前只 `leaveRoom()`：房间退了，但主窗口的 `inRun` 还是 true、Worker 里
     * 的世界还在跑 —— 玩家看到的就是「报错之后还站在一张地图上」。
     * 走 `abortRun()` 而不是「返回大厅」按钮：那不是阵亡，不能按死亡结算
     * （否则保险格 / 遗物 / 战利品全按失败路径处理）。
     */
    host.onlineRun = false;
    try {
      var ch = host && typeof host.channelState === 'function' ? host.channelState() : null;
      if (ch && ch.inRun && typeof host.abortRun === 'function') host.abortRun();
    } catch (err) {
      console.warn('[match] 开局失败后退局出错', err);
    }
    /*
     * 没进局就退出（取消 / 本局作废 / 断线）：作废点匹配时锁定的那份快照。
     * `lockDeployment` 现在只取快照、不动局外，所以这里是清内存记账，
     * 不是把装备还回界面（没成局时局外一直都有，再还就翻倍）。
     * 进过局的话 `lockedDeployment` 已被 deploy 清空，这里什么都不做。
     */
    try {
      if (host && typeof host.releaseLockedDeployment === 'function') host.releaseLockedDeployment();
    } catch (err) {
      console.warn('[match] 归还锁定装备失败', err);
    }
    stopTimer();
    leaveRoom();
    S.phase = 'stopped';
    S.ticket = null;
    S.roomId = null;
    S.reportedSeated = false;
    S.tries = 0;
    S.started = false;
    S.relayAttached = false;
    S.keepWaitOffered = false;
    S.resumed = false;
    setBusy(false);
    keepWrap.hidden = true;
    setStatus(text || '已退出匹配', bad ? 'bad' : '');
  }

  /**
   * relay 报「有人没交开局装备快照」：按用户 2026-11-24 拍板**拒绝开局**，
   * 把这局作废回大厅（不是空快照硬开）。
   *
   * 为什么宁可作废：空快照会让缺快照那人从 tick 0 起属性就与别人不同 ——
   * 两端 hash 必然分叉，而这类分叉只在"有人掉线"的局里出现，事后极难定位。
   * 局没了还能重排，世界分叉了每一份日志都是噪声。
   */
  host.onLoadoutsMissing = function (missing, info) {
    // 把「为什么缺」一起说出来：`CVM ok:1/2` = 有人映射不上，
    // `CVM fail:timeout` = relay 出网/接口问题；座位没到则是另一类
    // （房间名单为空 / netSeat 丢失）。三种的处理方式完全不同。
    var seatMissing = !!(info && info.seatMissing);
    var why = info && info.why ? info.why : '';
    /*
     * Worker 现在会把**真因**一起报上来（座位没到 / 自己快照没到 / seed 没到 /
     * 出征配置被清 / 世界没建 / 确实缺人）。以前六种情况全写成「缺 1 人快照」，
     * 截图里 `CVM ok:2/2 / 已收 2` 却报缺人就是这么来的。
     */
    var head = why
      ? '开局未完成：' + why
      : seatMissing
        ? '没收到队友的座位信息（房间名单为空或网络异常）'
        : '有队友未同步装备快照（' + (missing || 1) + ' 人）';
    // 失败那一刻就把黑匣子打印出来：这句文案区分不了「CVM 接口没部署」
    // 「局号查不到」「名单没到」，事件流能。用户只需复制控制台输出。
    try {
      console.warn('[match] 开局失败 · 完整事件流（也可执行 MetaShell.net.dumpTrace() 取纯文本）：\n'
        + (window.MetaTrace ? window.MetaTrace.text() : '(无日志)'));
    } catch (err) { /* 控制台不可用 */ }
    TRACE('match', 'gate.timeout', { missing: missing, why: why });
    void disbandForMissingLoadouts();
  };

  /**
   * 协议版本不一致：拒绝开局、把这局作废。
   *
   * 为什么不能"先打着看"：帧是定长二进制，版本不同就是字节布局不同。解出来的
   * 输入会张冠李戴，画面上表现为"延迟/漂移"而不是报错 —— 这类分叉最难查。
   * 正确做法是让玩家刷新页面（新构建），或重排一局。
   */
  host.onRulesetMismatch = function (local, remote) {
    finish('双方客户端版本不一致（本机 ' + local + ' / 房间 ' + remote
      + '），请刷新页面后重新匹配', true);
  };

  /**
   * 房间时钟：房主与非房主都跑，但**只有平台认定的房主**能调 startGame()。
   *
   * 2026-12-12：以前叫 hostClock，只在 createRoom() 里启动。房主刷新后走
   * joinRoom() 回同一个房间（平台宽限内恢复原座位），或房主转移到 B，两端
   * 都没有时钟 ⇒ 名单 2 人却永远没人 startGame。现在两条进房路径都起时钟，
   * 倒计时基准取平台目录的 createdAt（rooms.list() 归一化时保留，毫秒 epoch，
   * 所有客户端同源），非房主因此也显示与房主一致的秒数，刷新回来不会重新计时。
   */
  var HOST_MAX_PLAYERS = 4;
  var HOST_FALLBACK_MS = 60_000;
  function startRoomClock(baseTime) {
    stopTimer();
    S.roomCreatedAt = typeof baseTime === 'number' && baseTime > 0 ? baseTime : Date.now();
    S.timer = setInterval(function () { void roomClock(); }, POLL_MS);
    void roomClock();
  }

  async function roomClock() {
    if (S.phase !== 'room') return;
    var count = S.roomPlayers || 0;
    var elapsed = Date.now() - (S.roomCreatedAt || Date.now());
    var full = count >= HOST_MAX_PLAYERS;
    var fallback = elapsed >= HOST_FALLBACK_MS && count >= 2;
    setStatus('房间 ' + count + '/' + HOST_MAX_PLAYERS + ' 人 · '
      + (S.started || full || fallback
        ? '正在开局…'
        : '等待玩家（' + Math.max(0, Math.ceil((HOST_FALLBACK_MS - elapsed) / 1000)) + 's 后满 2 人自动开）'));
    if (S.started || (!full && !fallback) || !S.isHost || !S.roomSession) return;
    S.started = true;
    TRACE('match', 'startGame', { players: count, elapsedMs: elapsed, full: full });
    try { S.roomSession.startGame(); }
    catch (err) {
      S.started = false;
      S.relayAttached = false;
      setStatus('开局失败：' + errText(err), 'bad');
    }
  }

  function roomEvents() {
    return {
      onRoomUpdate: function (room) {
        var players = room && Array.isArray(room.players) ? room.players : [];
        S.roomPlayers = players.length;
        S.isHost = !!(room && room.isHost) || !!(S.roomSession && typeof S.roomSession.isRoomOwner === 'function' && S.roomSession.isRoomOwner());
        // 名单 / 房主标记一变就刷新倒计时与开局判定，别等下一秒的轮询；
        // 也不能只写「房间 N/4 人」——那会把非房主的等待倒计时盖掉。
        if (S.phase === 'room') void roomClock();
      },
      onDisconnected: function (info) {
        console.warn('[match] 房间连接断开', info);
        setStatus('房间连接断开，正在恢复…', 'bad');
      },
      onReconnected: function () { setStatus('房间连接已恢复'); },
      onError: function (err) { console.warn('[match] 房间错误', err); },
      onGameLoading: function () {
        setStatus('房间正在准备对局…');
        /*
         * 准备期（game_loading 已发、game_init 未发）就把锁定那份快照交给
         * 服务端 applyAction 存进房内 Map。不能等 net.attach()：那条路要等
         * game_init，而 game_init 又要等快照收齐，会死锁。
         * game_loading 与 createGame 回调的先后不定，所以每秒幂等重发到开局。
         */
        var send = function () {
          var locked = host && host.lockedDeployment;
          if (!locked || !S.roomSession || typeof S.roomSession.sendAction !== 'function') return;
          try {
            S.roomSession.sendAction({ snapshot: { loadout: locked.loadout, stars: locked.stars } });
          } catch (err) { console.warn('[match] 准备期上报快照失败', err); }
        };
        send();
        stopSnapshotTimer();
        var tries = 0;
        S.snapshotTimer = setInterval(function () {
          tries += 1;
          if (tries > 12 || S.phase === 'playing' || S.phase === 'stopped') { stopSnapshotTimer(); return; }
          send();
        }, 1000);
      },
      // game_init = 准备期已结束、快照已收齐：这时才接输入 relay 并出征。
      onGameInit: function (state) {
        if (host.net && typeof host.net.onGameUpdate === 'function') host.net.onGameUpdate(state);
        void startMatch(state);
      },
      onGameUpdate: function (state) {
        if (host.net && typeof host.net.onGameUpdate === 'function') host.net.onGameUpdate(state);
        // 座位恢复接回已有对局：用真实 state 接回输入 relay 并出征。
        if (S.phase === 'playing' && !S.relayAttached && state && Array.isArray(state.players)
          && state.players.length > 0) void startMatch(state);
        // 服务端准备期超时仍缺快照：房主解散房间，全员回大厅。
        if (state && state.stats && state.stats.loadoutsMissing) void disbandForMissingLoadouts();
      },
    };
  }

  function bindRoomEvents(rs) {
    if (!rs) return;
    try {
      if (typeof rs.setEvents === 'function') rs.setEvents(roomEvents());
      else if (typeof rs.subscribeEvents === 'function') rs.subscribeEvents(roomEvents());
    } catch (err) {
      console.warn('[match] 订阅房间事件失败', err);
    }
  }

  function roomSession() {
    if (S.roomSession) return S.roomSession;
    var p = platform();
    if (!p) return null;
    var rs = p.stateSync.createOnlineClient({ minPlayersToStart: 2 });
    bindRoomEvents(rs);
    S.roomSession = rs;
    return rs;
  }

  /**
   * 退房：先让平台把**座位**退掉，再断 websocket。
   *
   * 2026-11-20 正式环境实测：只调 `disconnect()` 不够 —— 那只是断开连接，
   * 平台侧的成员关系还在，下一次 `createRoom` 必然抛 `ROOM_ALREADY_EXISTS`，
   * 而且重试多少次都撞同一个码（表现就是「建房失败，重试中（1/3）」→
   * 「建房失败：ROOM_ALREADY_EXISTS」）。官方 LobbyFlow 的 vacateSeat 走的是
   * `PlatformClient.rooms.leave(roomId)`，这里对齐。
   */
  async function leaveRoom(preferredRoomId) {
    var rs = S.roomSession;
    var target = preferredRoomId || S.roomId || (rs && rs.roomId) || '';
    S.roomSession = null;
    S.roomId = null;
    S.reportedSeated = false;
    // 先断 relay：离开房间之后还往会话里 sendAction 只会攒一堆失败计数。
    if (host.net && typeof host.net.detach === 'function') host.net.detach();
    var p = platform();
    if (target && p && p.rooms && typeof p.rooms.leave === 'function') {
      try {
        await p.rooms.leave(target);
      } catch (err) {
        // 空置 60s 已被回收、或本来就不是成员：都不影响下一步建房。
        console.warn('[match] rooms.leave 未成功（房间可能已回收）', err);
      }
    }
    if (rs && typeof rs.disconnect === 'function') {
      try { rs.disconnect(); } catch (err) { console.warn('[match] 离开房间失败', err); }
    }
    if (rs) { try { rs.roomId = ''; } catch (err) { /* 只读实现，忽略 */ } }
  }

  /**
   * 只重试「把 roomId 报给撮合服务」这一步。
   *
   * 房间已经建好之后报座失败时，**绝不能回头重建房间** —— 那必然撞
   * `ROOM_ALREADY_EXISTS`，把真正的原因（报座这一步的错误）盖成一句
   * 「建房失败」。这也正是本轮回合最开始那个报错的另一半成因。
   */
  async function createRoom() {
    var rs = roomSession();
    if (!rs) { finish('平台联机不可用（需要造化宿主）', true); return; }
    // busy 由 beginMatch() 统一管理（它先锁装备再建房）；这里不能再挡一次，
    // 否则 setBusy(true) 后调进来会直接 return，房间永远建不起来。
    setBusy(true);
    setStatus('正在建房…');
    try {
      if (rs.roomId) { await leaveRoom(rs.roomId); rs = roomSession(); }
      var opts = { name: '搜打撤 · ' + displayName(), maxPlayers: HOST_MAX_PLAYERS, playerName: displayName() };
      var out;
      try {
        out = await rs.createRoom(opts);
      } catch (err) {
        if (!isSeatOccupied(err)) throw err;
        await leaveRoom((err && err.roomId) || '');
        rs = roomSession();
        out = await rs.createRoom(opts);
      }
      S.roomId = (out && out.roomId) || rs.roomId || '';
      if (!S.roomId) throw new Error('建房成功但没拿到房间号');
      bindRoomEvents(rs);
      S.isHost = ownerFlag(rs);
      S.phase = 'room';
      TRACE('match', 'room.create', { roomId: S.roomId });
      startRoomClock();
    } catch (err) {
      S.phase = 'idle';
      finish('建房失败：' + fatalCreateText(err), true);
    } finally { setBusy(false); }
  }

  /**
   * 房主标记只认平台会话口径。`isRoomOwner()` 读的是底层名单里 isMe 那位的
   * isHost（SDK 的 syncRoster 同步），硬写 true / false 都会盖掉刷新恢复后的身份。
   */
  function ownerFlag(rs) {
    if (rs && typeof rs.isRoomOwner === 'function' && rs.isRoomOwner()) return true;
    return !!(rs && rs.isHost === true);
  }

  /**
   * baseTime = 平台目录里这个房间的 createdAt；memberCount 用来在名单事件到达前
   * 先拿到人数。两者都由 beginMatch() 的 listRooms() 结果给，不另发请求。
   */
  async function joinRoom(roomId, baseTime, memberCount) {
    var rs = roomSession();
    if (!rs) return;
    setStatus('正在加入房间…');
    try {
      await rs.joinRoom(roomId, { playerName: displayName() });
      S.roomId = roomId;
      bindRoomEvents(rs);
      // 房主刷新回来走的也是这条：平台宽限内恢复的仍是房主座位，不能置 false。
      S.isHost = ownerFlag(rs);
      if (typeof memberCount === 'number') S.roomPlayers = memberCount;
      S.phase = 'room';
      TRACE('match', 'room.join', { roomId: roomId, isHost: S.isHost });
      startRoomClock(baseTime);
    } catch (err) {
      finish('加入房间失败：' + errText(err), true);
    }
  }

  function errText(err) {
    if (!err) return '未知错误';
    if (err.message) return String(err.message);
    return String(err);
  }

  /**
   * 「重试也没用」的建房错误：平台侧状态问题，不是网络抖动。
   *
   * `ACTIVATION_REQUIRED` 是平台房间服务拒绝建房时给的错误码（2026-11-24 上传
   * version 5 后在正式环境实测）。当时只完成了「上传」，没做工作台的最终发布 /
   * 激活 —— 上传产物 ready 不等于游戏已发布。这个码究竟指「版本没发布」还是
   * 「联机能力没激活」由平台侧决定，客户端不要猜死：只负责不重试、留全诊断
   * 字段，并把人话提示指向「去工作台发布」这一个可执行的动作。
   */
  function platformErrorText(err) {
    if (!err) return '';
    // 平台 SDK 契约：房子/令牌错误只认 `error_code`（SCREAMING_SNAKE）；
    // `code` 是传输数字（token -1 / worker 10012），不能当字符串错误码解析。
    // RoomRpcError 会把 message 设成 error_code，但不同宿主/不同层的落点不一致，
    // 所以把所有可能的字段拼起来一起判断 —— 别让 `code || errorCode` 短路吞掉真码。
    return [
      err.code, err.errorCode, err.message, err.hint, err.detail,
      err.reasonCode, err.reason_code,
    ].map(function (v) { return v == null ? '' : String(v); }).join(' ');
  }

  function isFatalCreateError(err) {
    return /ACTIVATION_REQUIRED|NOT_ACTIVATED|FORBIDDEN|QUOTA|UNAVAILABLE/i
      .test(platformErrorText(err));
  }

  /** 把平台错误码翻成人话；认不出来的照原样透传（别把真信息吞掉）。 */
  function fatalCreateText(err) {
    var text = platformErrorText(err);
    if (/ACTIVATION_REQUIRED|NOT_ACTIVATED/i.test(text)) {
      return '这个版本还没在造化工作台完成发布 / 联机未激活。'
        + '去工作台发布当前上传的版本后再重新匹配 —— 上传成功 ≠ 已发布。';
    }
    if (/FORBIDDEN/i.test(text)) return '当前账号没有建房权限（' + errText(err) + '）';
    if (/QUOTA|UNAVAILABLE/i.test(text)) return '平台房间资源暂不可用（' + errText(err) + '），稍后重试';
    return errText(err);
  }

  /**
   * 「这个身份已经占着一个座位」类错误。
   *
   * 不能只信 `stateSync.isOccupancyError`：hostless 构建里它恒为 false，宿主版本
   * 之间实现也不一致，直接依赖它会让兜底分支永远走不到（这正是第一次修没生效的原因）。
   * 先看错误码 —— `ROOM_ALREADY_EXISTS` / `ROOM_CREATING` 就是 contracts.ts 里的
   * `ROOM_OCCUPANCY_CODES` —— 再退回宿主判定，最后才用文案兜底。
   */
  function isSeatOccupied(err) {
    if (!err) return false;
    var code = err.code || (err.cause && err.cause.code) || '';
    if (code === 'ROOM_ALREADY_EXISTS' || code === 'ROOM_CREATING') return true;
    if (err.name === 'OccupiedSeatError') return true;
    var p = platform();
    try {
      if (p && p.stateSync && typeof p.stateSync.isOccupancyError === 'function'
        && p.stateSync.isOccupancyError(err) === true) return true;
    } catch (e) { /* 宿主没实现，走下面的文本兜底 */ }
    return /ROOM_ALREADY_EXISTS|ROOM_CREATING/.test(errText(err));
  }

  /* ------------------------------ 开局 -------------------------------- */

  async function startMatch(state) {
    if (S.relayAttached) return;
    S.relayAttached = true;
    S.started = true;
    S.phase = 'playing';
    // 种子只用于显示与验收；世界参数（runSeed / runKind）由房间进程广播。
    var seed = state && typeof state.seed === 'number' ? state.seed : 0;
    host.netSeed = seed;
    var players = state && Array.isArray(state.players) ? state.players : [];
    var total = players.length;
    var kind = $('fx-kind');
    if (kind && kind.value !== 'pvpve') {
      kind.value = 'pvpve';
      kind.dispatchEvent(new Event('change'));
    }
    // 输入 relay 接线：attach() 末尾会触发准备期快照上报（幂等重发兜底）。
    var relayOn = false;
    if (host.net && typeof host.net.attach === 'function') {
      relayOn = host.net.attach(S.roomSession, { match: { members: players } });
    }
    if (!relayOn && total > 1) {
      finish('房间已建立但输入通道没接通（看不到对方），本局已取消；请刷新后重试', true);
      return;
    }
    if (!relayOn && total <= 1) setStatus('开局 · 1 人 · 输入未接通（单人局）', 'bad');
    else setStatus('开局 · ' + total + ' 人 · seed ' + seed + ' · 输入已接通');
    host.onlineRun = relayOn;
    TRACE('match', 'start.run', { seed: seed, total: total, relayOn: relayOn, onlineRun: relayOn });
    var deploy = $('fx-deploy');
    if (!deploy) { finish('找不到出征按钮，无法起局', true); return; }
    /*
     * 真正确定成局（game_init 且输入通道已接通）才清局外的装备栏 / 背包：
     * 点匹配、进房、等人齐期间刷新页面，局外原样保留、云档也不写空态。
     * 保险格刻意不清：局内变化由 `host.updateRun` 实时覆盖云档，局内没动过
     * 就掉线时云档那份仍与出征快照同源，重登不丢也不复制。
     * 载荷仍是点匹配时锁定的那份，与 `onGameLoading` 已上报的房内快照同源。
     * 拿不到快照或壳层没这个能力就拒绝出征 —— 带着没清空的局外进局会复制物品。
     */
    /*
     * **清空局外装备的时点后移**（2026-12-14 用户口径）：`game_init` 之后还要
     * 等全员上传快照，超时就作废本局、装备原样带出。所以不能在 `game_init`
     * 这一刻清 bag / equipped；只有引擎真正进局（`inRun`，即帧 0 前置快照
     * 已到、世界建好）才提交一次。作废路径走 finish() → abortRun() 时局外
     * 一直没动过，天然「原样带出」。
     * 座位恢复接回的不是新局，局外装备在点匹配时已清过并落盘，跳过提交。
     */
    var committed = false;
    var commitIfNeeded = function () {
      if (committed || S.resumed) return;
      committed = true;
      if (typeof host.commitLockedDeployment === 'function') host.commitLockedDeployment();
    };
    /*
     * 恢复端的第一次 click 可能落在壳层还没就绪的窗口里（实测 0.18s 那次
     * 没进战斗，手动补点一次立刻进）。用 channelState().inRun 做判据幂等重试：
     * 正常开局第一次就成功，不会重复 deploy。
     */
    var enterBattle = function (tries) {
      var ch = host && typeof host.channelState === 'function' ? host.channelState() : null;
      if (ch && ch.inRun) { commitIfNeeded(); return; }
      if (tries <= 0) return;
      TRACE('match', 'deploy.retry', { tries: tries, inRun: ch && ch.inRun });
      try { deploy.click(); } catch (err) { /* 下一轮再试 */ }
      setTimeout(function () { enterBattle(tries - 1); }, 500);
    };
    enterBattle(30);
  }

  /**
   * 开机座位恢复（铁律：刷新只断连接，不退房、不判死亡、不丢装备）。
   * CVM 票服务已下线，改由平台自己的座位入口裁决：
   *   peekCurrentRoom() 只读探座 → gameStatus==='start' 才 restoreCurrentRoom()
   *   接回同一个座位（不占第二个容量槽、不发 rooms.leave）。
   * restore 后平台 runtime 会补发 game_init / game_update，
   * roomEvents.onGameInit 会接回输入 relay 并出征。
   */
  async function resume() {
    if (S.phase !== 'idle' && S.phase !== 'stopped') return;
    var rs = roomSession();
    var seat = null;
    try {
      seat = rs && typeof rs.peekCurrentRoom === 'function'
        ? await rs.peekCurrentRoom() : null;
    } catch (err) {
      console.warn('[match] 探座失败', err);
    }
    // waiting 房不自动回房（房间池由 beginMatch 统一管），只接「对局进行中」。
    if (!seat || !seat.roomId || seat.gameStatus !== 'start') {
      await settleUnsettled();
      return;
    }
    setStatus('检测到上一场对局还在进行 · 正在回房…');
    try {
      if (typeof rs.restoreCurrentRoom !== 'function') throw new Error('平台不支持座位恢复');
      await rs.restoreCurrentRoom({ playerName: displayName() });
      S.roomId = String(seat.roomId);
      S.phase = 'playing';
      S.started = true;
      S.isHost = typeof rs.isRoomOwner === 'function' ? !!rs.isRoomOwner() : false;
      S.resumed = true;
      bindRoomEvents(rs);
      TRACE('match', 'resume.restored', { roomId: S.roomId });
      // 同一身份重连时 runtime 只补 game_update，不补 game_init；
      // 且 restore 刚完成时会话 state 还是空的，等 onGameUpdate 拿真实名单/seed
      // 再接回输入 relay（那里有 relayAttached 防重）。
    } catch (err) {
      console.warn('[match] 座位恢复失败，留在大厅', err);
      S.phase = 'stopped';
      S.started = false;
      S.relayAttached = false;
      await settleUnsettled();
    }
  }

  /** 确认座位已不在：按「没参与结算」口径收尾并清掉开机自检标记。 */
  async function settleUnsettled() {
    try {
      if (host && typeof host.onResumeFailed === 'function') host.onResumeFailed();
      if (host && typeof host.clearUnsettled === 'function') host.clearUnsettled();
    } catch (err) { /* 尽力而为，不挡开机 */ }
  }

  async function beginMatch() {
    if (S.phase === 'playing') { S.phase = 'stopped'; S.started = false; S.relayAttached = false; }
    if (S.phase !== 'idle' && S.phase !== 'stopped') {
      setStatus('已经在匹配中，先点「取消」再重新匹配', 'bad');
      return;
    }
    var kind = $('fx-kind');
    if (kind && kind.value !== 'pvpve') {
      setStatus('只有搜打撤能联机；主线与副本是本地单机', 'bad');
      return;
    }
    if (!platform()) {
      setStatus('本地预览没有平台联机能力，需要造化宿主', 'bad');
      return;
    }
    setBusy(true);
    setStatus('正在寻找房间…');
    S.started = false;
    S.relayAttached = false;
    S.roomId = null;
    S.isHost = false;
    S.roomPlayers = 0;
    S.disbanding = false;
    S.phase = 'queueing';
    try {
      // 只锁定装备快照、不动局外：准备期上报用同一份，本机带的与
      // 别人眼里的我必须逐件相同（见 shell-bridge）。局外装备栏 / 背包在
      // `startMatch()` 确认 game_init 时才清，排队 / 等人齐刷新不丢东西。
      try {
        if (host && typeof host.lockDeployment === 'function') host.lockDeployment();
      } catch (err) {
        finish('无法锁定本局装备，请重试', true);
        return;
      }
      var rs = roomSession();
      var list = await rs.listRooms();
      var rooms = Array.isArray(list) ? list : (list && Array.isArray(list.rooms) ? list.rooms : []);
      var free = null;
      for (var i = 0; i < rooms.length; i += 1) {
        var r = rooms[i];
        if (!r) continue;
        var count = typeof r.memberCount === 'number' ? r.memberCount
          : (Array.isArray(r.players) ? r.players.length : 0);
        var waiting = r.status === 'waiting' || r.gameStatus === 'waiting';
        if (waiting && count >= 1 && count < HOST_MAX_PLAYERS) { free = r; break; }
      }
      if (free) await joinRoom(free.id || free.roomId, free.createdAt, free.memberCount);
      else await createRoom();
    } catch (err) {
      S.phase = 'idle';
      setStatus('匹配失败：' + errText(err), 'bad');
      finish('匹配失败：' + errText(err), true);
    } finally { setBusy(false); }
  }

  async function cancelMatch() {
    await disbandRoom();
    finish('已取消匹配');
  }

  async function disbandRoom() {
    var p = platform();
    if (S.isHost && p && p.rooms && typeof p.rooms.destroy === 'function' && S.roomId) {
      try { await p.rooms.destroy(S.roomId); }
      catch (err) { console.warn('[match] 解散房间失败', err); }
    }
  }

  /** 服务端准备期 10s 未收齐快照：房主解散房间，全员回大厅。 */
  async function disbandForMissingLoadouts() {
    if (S.disbanding || S.phase === 'stopped') return;
    S.disbanding = true;
    TRACE('match', 'disband.loadoutsMissing', { roomId: S.roomId, players: S.roomPlayers, resumed: S.resumed });
    // 恢复中的门禁超时不是「准备期没收齐」：房内快照齐全，只是这个客户端没补到。
    // 绝不能 destroy 房间，否则把还在局里的其他人一起踢掉。
    if (!S.resumed) await disbandRoom();
    finish(S.resumed
      ? '接回对局失败（开局快照没补到），已返回大厅；房间里的其他人不受影响'
      : '开局快照未收齐（10 秒），本局已解散；重新匹配即可', true);
    S.disbanding = false;
  }

  async function keepWaiting() { keepWrap.hidden = true; }

  btn.addEventListener('click', function () {
    if (S.phase === 'idle' || S.phase === 'stopped') {
      // 出发前「没有武器」确认（2026-12-10）：与「出征」共用一个弹框、一份判据。
      // 有武器时 askNoWeapon 直接调 beginMatch；没武器时等玩家在弹框里选。
      if (host && typeof host.askNoWeapon === 'function') {
        host.askNoWeapon(function () { void beginMatch(); });
      } else void beginMatch();
      return;
    }
    void cancelMatch();
  });
  $('fx-match-keep-go').addEventListener('click', function () { void keepWaiting(); });
  $('fx-match-keep-no').addEventListener('click', function () { void cancelMatch(); });

  /* --------------------------- 页面离开 ------------------------------- */

  // 关页面 / 刷新时主动退房：平台只回收"空置"的房间，座位上有人它就一直活着，
  // 而这个身份下次建房会被 409 挡回来（一身份一房）。
  window.addEventListener('pagehide', function () {
    stopTimer();
    // 铁律：对局中的刷新只断连接，不退房、不撤票、不删实体；
    // 座位与人物实例留在世界里，缺席帧按空输入推进，重连靠补帧追上。
    if (S.phase === 'playing') {
      TRACE('match', 'pagehide.disconnect', { roomId: S.roomId, phase: S.phase });
      if (S.roomSession && typeof S.roomSession.disconnect === 'function') {
        try { S.roomSession.disconnect(); } catch (err) { /* 页面已在卸载 */ }
      }
      return;
    }
    leaveRoom();
  });

  // 起局后 shell-bridge 的 showBattle(true) 会把这个按钮禁掉（那里有 `fx-match` 的可选分支），
  // 所以这里**不**再挂一个 watchdog —— 两份代码同时改 disabled 只会互相打架。
  /**
   * 一局结束（撤离 / 超时 / 阵亡 / 放弃）后把撮合阶段清干净。
   *
   * 以前只有 `finish()` 会清，而对局结束没有任何回调通知到这里（见
   * beginMatch 里的注释），于是玩家已经回大厅，按钮却恒显「对局中」、
   * 状态条还挂着「开局 · 2 人 · seed …」，下一次点匹配才被顺手清掉。
   * `leaveBattle()` 现在在每条回大厅路径上显式调它。
   */
  function reset() {
    stopTimer();
    S.phase = 'stopped';
    S.ticket = null;
    S.roomId = null;
    S.reportedSeated = false;
    S.started = false;
    S.relayAttached = false;
    S.busy = false;
    S.tries = 0;
    S.keepWaitOffered = false;
    S.resumed = false;
    keepWrap.hidden = true;
    setStatus('');
    renderPhase();
  }

  host.matchFlow = {
    begin: beginMatch,
    /** 登录后自动恢复：只读查活票，命中才回房。门禁放行后调用。 */
    resume: resume,
    cancel: cancelMatch,
    reset: reset,
    /**
     * 联机 PVP 个人阵亡后点「返回大厅」要走这个：只撒自己这个座位，
     * 不 abort 整局、不撤销别人的票。少调一步服务端就会一直等死者输入帧。
     */
    leave: leaveRoom,
    phase: function () { return S.phase; },
    /**
     * 「正在匹配中」的唯一判据，给局外界面挡「仓库 / 商店 / 星图 / 副本卡片」用。
     * idle / stopped 之外（queueing / pairing / room / seated / playing）都算
     * 这一局还在：从点匹配到本局结束，中途不允许换到别的界面去改装备 / 加点。
     * 别在调用方重抄 phase 枚举 —— 阶段加了这里一处改就行。
     */
    matching: function () {
      return S.phase !== 'idle' && S.phase !== 'stopped';
    },
    /** 拦住入口时统一走这句提示（排队状态条闪示 + 右下角状态栏）。 */
    busyTip: busyTip,
    view: function () { return null; },
    seed: function () { return host.netSeed; },
    /** 联机会话本体。验收脚本用它读 getPlayerId / 房间号，只用不写。 */
    session: function () { return S.roomSession; },
    roomId: function () { return S.roomId; },
  };

  setStatus('');
})();
