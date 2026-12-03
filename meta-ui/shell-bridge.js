/**
 * Single-page shell bridge (main window / presentation realm).
 *
 * The LOBBY InventoryState lives here (`window.MetaShell.state`) and is the
 * only object the platform KV save ever sees. The RUN InventoryState lives in
 * the Engine Worker's separate JS heap; this window can only receive copies
 * of it as structured-cloned snapshots over a same-origin BroadcastChannel.
 *
 *   deploy  takeIntoRun(): copy lobby bag + equipped into the run, EMPTY lobby
 *   cleared bringBack():   the WHOLE run state comes home
 *   gameOver:              kept (保险格 / 主线整份) comes home, the rest is LOST;
 *                          dungeon 把它写进死亡掉落槽，下次进本捡回一次
 *   abort:                 discard the run; the lobby is already empty
 *   stash:                 never enters a run, never touched
 *
 * The in-run character panel is a READ-ONLY view of the Worker snapshot. Its
 * drags are commands; the Worker validates them and answers with `runState`.
 * No local save: without a platform host MetaStore.persist() is a no-op.
 */
(function () {
  'use strict';

  /*
   * 联机开局「黑匣子」：谁在什么时刻看到了什么。
   *
   * 为什么需要它：开局是两条异步链路（撮合 HTTP + 平台房间广播）在四个
   * 进程（主窗口 / Engine Worker / relay / CVM）里并行推进。任何一处时序
   * 不同，玩家看到的都是同一句「队友没同步装备」—— 只靠读代码只能得出
   * 「可能 A 也可能 B」，日志才能直接回答「那一刻 netActive 是不是 false」
   * 「CVM 到底回了几份、对上了几个」。
   *
   * 规矩：
   *  - 只记**状态变化**与**失败原因**，绝不按帧记（一局几万条没人看）；
   *  - 环形缓冲 300 条，内存固定；
   *  - 控制台 `MetaTrace.text()` 给一段可直接复制的纯文本。
   *
   * 定义在这里（而不是新文件）是因为它必须比 net-bridge / match-flow 先存在，
   * 而 shell-bridge 是注入顺序里的第一个业务脚本。
   */
  if (!window.MetaTrace) {
    var traceItems = [];
    var traceT0 = Date.now();
    window.MetaTrace = {
      push: function (src, ev, data) {
        var at = Date.now() - traceT0;
        traceItems.push({ at: at, src: src, ev: ev, data: data === undefined ? null : data });
        if (traceItems.length > 300) traceItems.shift();
        try {
          console.info('[trace] ' + (at / 1000).toFixed(3) + 's ' + src + '.' + ev,
            data === undefined ? '' : data);
        } catch (err) { /* 控制台被关掉也不影响缓冲 */ }
      },
      items: function () { return traceItems.slice(); },
      text: function () {
        return traceItems.map(function (it) {
          var d = '';
          try {
            d = it.data === null ? '' : ' ' + JSON.stringify(it.data);
          } catch (err) { d = ' [unserializable]'; }
          return (it.at / 1000).toFixed(3) + 's ' + it.src + '.' + it.ev + d;
        }).join('\n');
      },
      clear: function () { traceItems.length = 0; traceT0 = Date.now(); },
      /**
       * 一键复制：`MetaTrace.copy()`。拿不到剪贴板权限时返回纯文本，
       * 控制台里照样能选中复制 —— 用户把这段发回来就能直接定位。
       */
      copy: function () {
        var text = window.MetaTrace.text();
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text);
            return 'copied';
          }
        } catch (err) { /* 退回返回文本 */ }
        return text;
      },
    };
  }
  /** 内部简写：任何脚本都可以 `TRACE('net', 'seat.out', {...})`。 */
  var TRACE = window.MetaTrace.push;

  var CHANNEL = 'forgeax-arena-run';
  var host = window.MetaShell;
  var M = window.MetaInventory;
  var Store = window.MetaStore;
  var T = window.MetaTalent;
  if (!host || !M) {
    console.error('[shell] MetaShell / MetaInventory missing; bridge not started');
    return;
  }

  /**
   * 遗物写进存档时的形态：**除格子坐标外的字段全部跟着走**。
   * 这里以前是白名单（只留 defId / durability），耐久已经因此漏过一次；
   * 词条（affixes）再走白名单，死一次词条就没了 —— 而词条正是这件装备的价值。
   */
  function relicOf(it) {
    var out = { defId: it.defId };
    if (it.durability !== undefined) out.durability = it.durability;
    if (it.affixes !== undefined) out.affixes = it.affixes;
    if (it.damage !== undefined) out.damage = it.damage;
    return out;
  }

  var SEED = 0x5eed1234;
  var inRun = false;
  var bagOpen = false;
  var channel = null;
  /**
   * 本次出征带进局的装备副本（`deploy` 那一刻已经 `takeIntoRun` / 从锁定槽取走）。
   *
   * 只有一个用途：**开局失败退局**（匹配作废 / 缺快照）时原样还回大厅。
   * 那条路径不是阵亡，不能按死亡规则扣装备；而世界已经被 `abort` 扔掉，
   * 不还就等于「排个队，装备没了」。正常结算 / 主动退出都会清掉它，
   * 避免重复归还导致物品翻倍。
   */
  var pendingAbortLoadout = null;
  /**
   * 本局关卡类型（设计 2 / 4）。三条死亡规则完全不同，所以出征前必须选定：
   *   story  主线 —— 身上 + 背包全不掉
   *   dungeon 副本 —— 死亡掉落，下次进本捡回一次（第二次死亡永久消失）
   *   pvpve  搜打撤 —— 无二次机会，全部丢失
   * 以前这里写死 'pvpve'，所以「副本回收」在正式链路里根本走不到。
   */
  var KIND_TEXT = {
    story: '主线 · 阵亡不掉落（身上 + 背包全带回）',
    dungeon: '副本 · 阵亡掉在死亡地点，下次进本可捡回一次（再死就永久消失）',
    pvpve: '搜打撤 · 阵亡全部丢失，没有第二次机会',
  };
  var currentKind = 'pvpve';

  /* ------------------------------- DOM -------------------------------- */
  var root = document.getElementById('fx-shell');
  if (!root) return;

  var bar = document.createElement('div');
  bar.className = 'fx-bar';
  bar.innerHTML =
    '<div class="fx-brand"><b>局外 · 备战</b><span id="fx-phase">阶段：局外配装</span>' +
    '<span id="fx-armed" class="fx-armed"></span>' +
    '<span id="fx-level" class="fx-level"></span>' +
    '<span class="fx-account">玩家 <b id="fx-account-name">—</b>' +
    '  <span id="fx-save-mode" class="fx-save-mode" style="display:none">平台云存档</span></span></div>' +
    '<div class="fx-controls">' +
    // 关卡选择已升级成主界面的三张卡片；保留这个 select 作为唯一的权威状态载体，
    // 它同时是 match-flow / 各验收脚本改关卡的入口，不能删、不能换 id。
    '  <span class="fx-kind-hidden"><label for="fx-kind">关卡</label>' +
    '  <select id="fx-kind" title="三条死亡规则不同：主线不掉、副本可捡回一次、搜打撤全丢">' +
    '    <option value="pvpve">搜打撤</option>' +
    '    <option value="dungeon">副本</option>' +
    '    <option value="story">主线</option>' +
    '  </select></span>' +
    '  <button id="fx-deploy" type="button">出征 →</button>' +
    '  <button id="fx-back" type="button" disabled>← 返回局外</button>' +
    '  <button id="fx-bag" type="button" disabled>背包 B/I</button>' +
    '  <span id="fx-leftovers" class="fx-leftovers"></span>' +
    '</div>' +
    '<div id="fx-log" class="fx-log">配好装备后点「出征」；撤离带回全部物品，保险格里的东西阵亡也不会丢。</div>';
  root.insertBefore(bar, root.firstChild);

  var $ = function (id) { return document.getElementById(id); };
  var log = function (text, bad) {
    var el = $('fx-log');
    el.textContent = text;
    el.className = 'fx-log' + (bad ? ' bad' : '');
  };
  /**
   * 星图（设计 6.3 / 6.4）：局外唯一权威在 `host.progress`（meta-ui/index.html 持有）。
   * 出征时只把「点亮了什么」快照给 Worker —— 局内没有改 build 的接口。
   */
  var starMap = null;
  if (T && host.starmap && host.constellations) {
    try {
      starMap = T.createStarMap(host.starmap, host.constellations);
    } catch (err) {
      console.error('[shell] 星图数据接线错误', err);
    }
  }
  var progress = function () {
    return host.getProgress ? host.getProgress() : null;
  };
  var starDeployment = function () {
    var p = progress();
    if (!T || !starMap || !p) return { skills: [], nodes: [] };
    return { skills: T.unlockedSkills(p, starMap), nodes: T.effectsOf(p) };
  };

  /**
   * 锁定本局的装备快照（2026-11-24，联机专用）：点「快速匹配」时调用。
   *
   * **是真正取走（`takeIntoRun`），不是预览。** 因为定下了「开局装备以 CVM
   * 为准」这一条：上传到 CVM 的那份必须与本机实际带进局的那份逐件相同。
   * 如果只预览、deploy 时再按当时的 lobby 取，玩家排队期间改一件装备，本机
   * 与别人眼里的我就不是一个东西了。
   *
   * 代价是排队期间背包不在界面上 —— 所以任何「没进局就退出」的路径都必须调
   * `host.releaseLockedDeployment()` 还回去（匹配取消、本局作废、断线回大厅）。
   */
  host.lockDeployment = function () {
    var lobby = host.getLobbyState();
    var loadout = M.takeIntoRun(lobby);
    // 先记账再刷界面：`takeIntoRun` 已经把装备从 lobby 取走了，万一后面
    // `setState` 抛错，没有 `lockedDeployment` 的话这份装备就悬空了（还不了）。
    var locked = { loadout: loadout, stars: starDeployment(), at: Date.now() };
    host.lockedDeployment = locked;
    host.setState(lobby);
    return locked;
  };

  /**
   * 把锁定那份还回界面（没进局就退出时调用）。
   *
   * 不还与「排个队装备就没了」等价 —— 锁定已经把 lobby 取空了。
   * 返回是否真的还了（进局后 `lockedDeployment` 已被清空，不会重复还）。
   */
  host.releaseLockedDeployment = function () {
    if (!host.lockedDeployment) return false;
    var lobby = host.getLobbyState();
    M.bringBack(lobby, host.lockedDeployment.loadout);
    host.setState(lobby);
    host.lockedDeployment = null;
    return true;
  };

  var countItems = function (loadout) {
    if (!loadout) return 0;
    // 保险格里的东西也算「带下去的/带回来的」（它是独立容器，不在 bag 里）。
    return loadout.bag.length
      + (loadout.safe ? loadout.safe.length : 0)
      + loadout.equipped.filter(Boolean).length;
  };

  /**
   * 副本死亡掉落槽（设计 4）：`{ stage, x, y, items }`。
   * 只挂在 `host` 上、随存档 v3 的 `extra` 一起落盘 —— 局内 Worker 拿不到它，
   * 也不该拿：遗物是**跨局**的东西，属于主窗口。
   */
  if (host.deathDrop === undefined) host.deathDrop = null;

  /** 顶栏「副本遗物 N 件」提示：只提示，不提供任何传送按钮。 */
  function syncLeftovers() {
    var el = $('fx-leftovers');
    if (!el) return;
    var drop = host.deathDrop;
    var n = drop && drop.items ? drop.items.length : 0;
    el.textContent = n > 0 ? '副本遗物 ' + n + ' 件待捡回' : '';
    el.title = n > 0 ? '在「副本」模式下出征，遗物会掉在死亡地点，点名字牌捡回' : '';
  }

  /* --------------------------- phase control --------------------------- */
  function setRunBag(open) {
    if (!inRun) open = false;
    bagOpen = open;
    root.classList.toggle('fx-run-bag-open', open);
    $('fx-bag').textContent = open ? '关闭背包 ESC' : '背包 B/I';
  }

  function showBattle(on) {
    // Battle mode hides ALL meta panels and makes #fx-shell transparent +
    // pointer-transparent, so clicks reach the ForgeAX canvas underneath.
    // Only the top bar and (when opened) the in-run bag get events.
    setRunBag(false);
    root.classList.toggle('fx-in-battle', on);
    document.body.classList.toggle('fx-arena-cursor', on);
    // The arena owns the pointer style only while it is being played. Reset on
    // BOTH transitions: a sword left over from the last run must not greet the
    // next one, and leaving battle must clear the inline override.
    applyCursor(false);
    $('fx-deploy').disabled = on;
    $('fx-back').disabled = !on;
    $('fx-bag').disabled = !on;
    // 快速匹配按钮由 match-flow.js 插入，可能还没到（脚本顺序），所以可选。
    var matchBtn = $('fx-match');
    if (matchBtn) matchBtn.disabled = on;
    // 关卡类型只能在出征前选：局内换类型等于中途改死亡规则。
    $('fx-kind').disabled = on;
    $('fx-phase').textContent = on ? '阶段：战斗' : '阶段：局外配装';
    // 回大厅一律回到关卡主界面：上一局前开着仓库 / 星图不该把选关页藏住。
    if (!on && host.setView) host.setView('main');
  }

  /**
   * The badge renders whatever the UI currently shows (lobby or run copy),
   * but ONLY the lobby object is ever persisted. Writing a run snapshot into
   * the KV blob would resurrect items that are supposed to be lost on death.
   */
  function syncBadge() {
    var s = host.getState();
    var armed = [s.equipped[0], s.equipped[1]].filter(Boolean).length;
    $('fx-armed').textContent = '已装备武器 ' + armed + '/2';
    var p = progress();
    if (T && p) {
      var need = T.xpToNext(host.levels || [], p.level);
      $('fx-level').textContent = 'Lv.' + p.level + (need > 0 ? ' · ' + p.xp + '/' + need : ' · 满级');
    }
    var platform = !!(Store && Store.mode() === 'platform');
    $('fx-account-name').textContent = Store ? Store.displayName() : '—';
    var modeEl = $('fx-save-mode');
    if (modeEl) modeEl.style.display = platform ? '' : 'none';
    if (!inRun && Store) Store.persist();
  }
  host.onRender = syncBadge;

  /** The in-run UI never edits its snapshot; it asks the Worker to do it. */
  host.runCommand = function (command) {
    if (inRun && channel) channel.postMessage({ type: 'runCommand', command: command });
  };
  // 只读诊断（验收脚本用）：命令通道是否处于「可发送」状态。
  host.channelState = function () { return { inRun: inRun, hasChannel: !!channel }; };

  /* --------------------- platform lifecycle adapter --------------------- */
  // Game Builder's non-Pack runtime entry (assets/runtime/zaohua-platform-init.js)
  // registers this adapter with the platform SDK. The host sends real pause /
  // resume requests during publishing validation, and getState() must flip
  // while the arena actually stops -- so forward the state over the SAME run
  // channel instead of only keeping a local flag.
  var platformPaused = false;
  host.platformAdapter = {
    pause: function () {
      platformPaused = true;
      if (channel) channel.postMessage({ type: 'pause' });
    },
    resume: function () {
      platformPaused = false;
      if (channel) channel.postMessage({ type: 'resume' });
    },
    getState: function () { return { paused: platformPaused }; },
  };

  /* -------------------------- pointer feedback -------------------------- */
  // The arena runs in an Engine Worker: that realm has no `document`, so it
  // cannot style the page cursor. It broadcasts whether the LOCAL free cursor
  // is over something a click would attack, and THIS window owns the CSS.
  //
  // 局内默认光标不再用系统白箭头：骨白箭头（深墨描边 + 金色箭尖）与攻击态的
  // 金柄利剑共用一套配色，取自壳层的 #f2f8ff / #d2a333 / #08131c。
  // 掉落物名牌优先：Worker 在那里报 attack:false，光标必须读作「拾取」。
  var ARROW_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">' +
    '<path d="M3 2L3 23L9 17L13 27L18 24.5L14 15.5L23 15.5Z" fill="#f2f8ff" stroke="#08131c" stroke-width="2.6" stroke-linejoin="miter"/>' +
    '<path d="M3 2L3 10L14.8 10Z" fill="#d2a333" stroke="#08131c" stroke-width="1.2" stroke-linejoin="miter"/>' +
    '<path d="M5 6L5 20" stroke="#08131c" stroke-width="1.2" opacity="0.25"/>' +
    '</svg>';
  var SWORD_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">' +
    '<path d="M4 4L19.5 19.5" stroke="#08131c" stroke-width="6.5" stroke-linecap="round"/>' +
    '<path d="M4 4L19.5 19.5" stroke="#f2f8ff" stroke-width="3" stroke-linecap="round"/>' +
    '<path d="M4 4L10.5 6.5L6.5 10.5z" fill="#f2f8ff" stroke="#08131c" stroke-width="1.4"/>' +
    '<path d="M12.8 18.7L18.7 12.8" stroke="#d2a333" stroke-width="3.6" stroke-linecap="round"/>' +
    '<path d="M20 20L25.5 25.5" stroke="#8a5a2b" stroke-width="3.6" stroke-linecap="round"/>' +
    '<circle cx="26.5" cy="26.5" r="2.4" fill="#ffd166" stroke="#08131c" stroke-width="1"/>' +
    '</svg>';
  // 落点：箭头尖端 / 剑尖就是点击点。默认光标的回落用 crosshair 而不是系统
  // 白箭头，SVG 万一被浏览器拒收也不会退化成「没换」。剑光标仍回落 default：
  // scripts/verify-shell.cjs 按 '") 3 3, default' 钉住热点，别动那个字面量。
  function svgCursor(svg, hx, hy, fallback) {
    return 'url("data:image/svg+xml;utf8,' + encodeURIComponent(svg) + '") '
      + hx + ' ' + hy + ', ' + fallback;
  }
  var DEFAULT_CURSOR = svgCursor(ARROW_SVG, 2, 2, 'crosshair');
  var SWORD_CURSOR = svgCursor(SWORD_SVG, 3, 3, 'default');

  // #app 是引擎稍后才创建的 <canvas>。用样式表规则（不是内联样式）覆盖它：
  // 第一条 hover 消息到来之前也不会露出系统白箭头；body 类把主题光标限定在
  // 局内，大厅仍用系统指针。
  var cursorStyle = document.createElement('style');
  cursorStyle.id = 'fx-arena-cursor-style';
  cursorStyle.textContent = 'body.fx-arena-cursor #app{cursor:' + DEFAULT_CURSOR + '}';
  document.head.appendChild(cursorStyle);

  function applyCursor(attack) {
    // 故意不做「状态没变就跳过」的短路：Worker 只在 hover 变化时发消息，一旦
    // 某条消息和页面重建（#app 被换掉）错位，缓存会让光标永远停在错误状态。
    // 这条消息频率极低（只在变化时发），每次直接写 style 更可靠。
    var canvas = document.getElementById('app');
    if (!canvas) return;
    // '' = 回落到样式表里的骨白箭头；剑只以内联样式存在，离开目标绝不会残留。
    canvas.style.cursor = attack ? SWORD_CURSOR : '';
  }

  /* ------------------------------ channel ------------------------------ */
  try {
    channel = new BroadcastChannel(CHANNEL);
  } catch (err) {
    log('BroadcastChannel 不可用：单页联动已禁用（' + String(err) + '）', true);
  }

  if (channel) {
    channel.onmessage = function (event) {
      var msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ready') {
        log('引擎已就绪 · 配装后点「出征」');
        // The Worker boots AFTER the platform bootstrap. BroadcastChannel has
        // no backlog, so re-assert a pause that arrived before it existed.
        if (platformPaused) channel.postMessage({ type: 'pause' });
      } else if (msg.type === 'deployed') {
        if (inRun && msg.loadout) host.updateRun(msg.loadout);
        log('出征中 · 清场或阵亡后自动结算');
      } else if (msg.type === 'runState') {
        // Pickups and equipment changes happen inside the Worker. Refresh the
        // read-only character panel from its fresh snapshot.
        if (inRun && msg.loadout) host.updateRun(msg.loadout);
      } else if (msg.type === 'result') {
        settle(msg.result);
      } else if (msg.type === 'hoverEnemy') {
        // 新 Worker 明确给 attack（怪 / 可破坏物 / 对方玩家都算）；旧包只有
        // index，就沿用「有怪 = 剑」的语义，避免壳层和 Worker 版本错配时光标失效。
        var attack = typeof msg.attack === 'boolean'
          ? msg.attack
          : typeof msg.index === 'number';
        applyCursor(inRun && attack);
      }
    };
  }

  /* ------------------------------ deploy ------------------------------- */
  /** 主界面三张卡片只是 select 的操作入口；权威状态始终是 #fx-kind.value。 */
  function syncKindCards() {
    [].forEach.call(document.querySelectorAll('.kind-card[data-kind]'), function (card) {
      card.classList.toggle('selected', card.dataset.kind === currentKind);
    });
    var desc = $('fx-kind-desc');
    if (desc) desc.textContent = KIND_TEXT[currentKind] || '';
  }
  $('fx-kind').addEventListener('change', function () {
    if (inRun) return;
    currentKind = $('fx-kind').value;
    log(KIND_TEXT[currentKind] || '');
    syncKindCards();
  });
  // 走 select + change 而不是直接写 currentKind：match-flow 强制 pvpve、验收脚本
  // 切副本都从那条路径进，卡片必须与它们共用同一处状态更新。
  [].forEach.call(document.querySelectorAll('.kind-card[data-kind]'), function (card) {
    card.addEventListener('click', function () {
      if (inRun) return;
      var kind = card.dataset.kind;
      if (!kind || kind === $('fx-kind').value) return;
      $('fx-kind').value = kind;
      $('fx-kind').dispatchEvent(new Event('change', { bubbles: true }));
    });
  });
  syncKindCards();

  $('fx-deploy').addEventListener('click', function () {
    if (inRun) return;
    var lobby = host.getLobbyState();
    // takeIntoRun() returns a copy and EMPTIES the lobby's bag + equipment.
    // Losing the run therefore loses everything carried except the insured
    // cells. The stash stays in the lobby and never crosses the heap boundary.
    //
    // 联机（pvpve）：装备在**点匹配那一刻**就已经取走了（`host.lockDeployment`），
    // 这里必须复用那一份 —— 上传到 CVM 的就是它，换一份就意味着「别人眼里的我」
    // 不是「真实的我」。
    //
    // ⚠️ 但联机时 Worker **不会用这份 loadout 建世界**：装备是帧同步数据
    // （`runInventory` 进 hash），本机必须由 relay 下发的自己那份快照构造。
    // 这份只用于①单机、②局外界面显示。见 `game.pack.ts::tryDeployFromSeat`。
    var locked = currentKind === 'pvpve' && host.lockedDeployment ? host.lockedDeployment : null;
    var loadout = locked ? locked.loadout : M.takeIntoRun(lobby);
    host.setState(lobby);
    host.lockedDeployment = null;
    inRun = true;
    // 开新局必须收掉上一局可能残留的个人阵亡面板。
    pendingPvpResult = null;
    var newRunPanel = $('pvp-defeat');
    if (newRunPanel) newRunPanel.hidden = true;
    host.enterRun(loadout);
    showBattle(true);
    /*
     * `seed` / `kind` 在**联机时会被 Worker 忽略** —— 它们进 hash
     * （`SHARED_KEYS` 里的 `runSeed` / `runKind`），只能由 relay 从 CVM 拉取后
     * 下发（见 `game.pack.ts::tryDeployFromSeat`）。这里给的值只对单机生效；
     * 联机给一份只是为了让 `Deployment` 结构完整，不是数据来源。
     *
     * 以前这里是 `Number.isFinite(host.netSeed) ? host.netSeed : SEED` ——
     * 那等于「客户端自己算全局种子」，拿不到就回落固定值。
     */
    var seed = SEED;
    var deployment = {
      seed: seed, loadout: loadout, kind: currentKind,
      // 星图同理：联机以 relay 下发的快照为准，这里只是单机的来源。
      stars: locked ? locked.stars : starDeployment(),
    };
    // 副本遗物（设计 4）：只有「副本」把上一局掉落的东西摆回地图。
    // 只有一张地图，所以不按 stage 过滤；多了分区之后这里要加 stage gate。
    var drop = host.deathDrop;
    if (currentKind === 'dungeon' && drop && drop.items && drop.items.length > 0) {
      deployment.deathDrop = {
        x: drop.x,
        y: drop.y,
        items: drop.items.map(relicOf),
      };
    }
    // 联机标记：由 match-flow 在起局前设置。Worker 不能靠 `netSeat` 是否已到
    // 来推断 —— 那条消息晚到一次，这一局就会被当成单机 PVE 起在世界里。
    var online = !!host.onlineRun;
    if (channel) channel.postMessage({ type: 'deploy', deployment: deployment, online: online });
    host.onlineRun = false;
    pendingAbortLoadout = loadout;
    TRACE('shell', 'deploy.post', {
      online: online,
      kind: currentKind,
      seed: seed,
      items: countItems(loadout),
      hasLocked: !!locked,
    });
    var corpse = deployment.deathDrop ? '；上一局遗物 ' + deployment.deathDrop.items.length + ' 件掉在原地' : '';
    log('出征 · 带入 ' + countItems(loadout) + ' 件物品；' + KIND_TEXT[currentKind] + corpse);
  });

  $('fx-back').addEventListener('click', function () {
    if (!inRun) return;
    // A mid-run return is a LOSS: the Worker throws the run away (no result
    // message), so the phase is cleared here instead of in settle().
    // 保险格（设计 4）仍然救回它那几件 —— 否则「主动退出比战死更亏」会逼玩家去送死。
    // 规则与死亡共用 `meta/inventory.ts::splitOnDeath()`，只是**不形成遗物**。
    var lobby = host.getLobbyState();
    var keptNote = '';
    var runState = host.isRun && host.isRun() ? host.getState() : null;
    if (runState) {
      var kept = currentKind === 'story'
        ? M.loadoutFromRun(runState)
        : M.splitOnDeath(runState).kept;
      var keptCount = countItems(kept);
      if (keptCount > 0) {
        M.bringBack(lobby, kept);
        keptNote = ' · 保险格带回 ' + keptCount + ' 件';
      }
    }
    if (channel) channel.postMessage({ type: 'abort' });
    pendingPvpResult = null;
    var abortPanel = $('pvp-defeat');
    if (abortPanel) abortPanel.hidden = true;
    host.leaveRun();
    inRun = false;
    showBattle(false);
    host.setState(lobby);
    pendingAbortLoadout = null;
    log('中途退出 · 本局战利品全部丢失' + keptNote + '（不形成遗物）', true);
  });

  /**
   * **开局失败退局**（撮合被作废 / 队友快照缺失 / 座位没到）。
   *
   * 与 `fx-back` 的区别只有一条：这不是玩家的损失，所以**装备原样还回大厅**、
   * 不写遗物、不扣保险格。世界由 Worker 的 `abort` 消息丢弃。
   *
   * 为什么需要它：`match-flow.finish()` 以前只退房间，主窗口还停在战斗中 ——
   * 用户看到「报错之后两个人都站在一张地图上」，而那张地图其实是一局
   * 已经作废的单机世界。
   */
  host.abortRun = function () {
    if (!inRun) return;
    TRACE('shell', 'abortRun', { repaid: !!pendingAbortLoadout, hasChannel: !!channel });
    if (pendingAbortLoadout) {
      try {
        var lobby = host.getLobbyState();
        M.bringBack(lobby, pendingAbortLoadout);
        host.setState(lobby);
      } catch (err) {
        console.warn('[shell] 开局失败归还装备出错', err);
      }
      pendingAbortLoadout = null;
    }
    if (channel) channel.postMessage({ type: 'abort' });
    pendingPvpResult = null;
    var panel = $('pvp-defeat');
    if (panel) panel.hidden = true;
    setRunBag(false);
    host.leaveRun();
    inRun = false;
    showBattle(false);
    syncLeftovers();
    log('开局未完成 · 已回到大厅（装备未损失）', true);
  };

  $('fx-bag').addEventListener('click', function () {
    if (inRun) setRunBag(!bagOpen);
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && bagOpen) {
      setRunBag(false);
      return;
    }
    var k = String(e.key || '').toLowerCase();
    if ((k === 'b' || k === 'i') && inRun && !e.repeat) setRunBag(!bagOpen);
  });

  /**
   * 把一局的成果折算成跨局进度：经验 -> 等级 -> 星图点，外加主线首通的一次性点数。
   * 返回一段追加到日志里的说明（空字符串＝这局什么都没涨）。
   */
  function grantRunProgress(result, cleared) {
    var p = progress();
    if (!T || !p) return '';
    var notes = [];
    var xp = typeof result.xp === 'number' ? result.xp : 0;
    if (xp > 0) {
      var res = T.grantXp(p, xp, host.levels || []);
      notes.push('经验 +' + xp);
      if (res.levelUps > 0) notes.push('升到 Lv.' + res.level);
    }
    if (cleared && result.stage && T.awardClear(p, result.stage)) {
      var bonus = (host.starRule && host.starRule.mainline_star_points) || 0;
      notes.push('主线首通 · 星图点 +' + bonus);
    }
    if (host.renderStar) host.renderStar();
    return notes.length > 0 ? ' · ' + notes.join(' · ') : '';
  }

  /* ----------------------------- settlement ---------------------------- */
  /**
   * 联机 PVP 阵亡是**按玩家独立结算**（用户 2026-11-21 拍板）：当场爆装 →
   * 5 秒 → 提示「撤离失败」→ 死者点「返回大厅」；本局没结束，其他人照常玩。
   * 所以这类 result 只先弹面板，把存档结算 / 离开房间推迟到按钮点击那一刻。
   */
  var pendingPvpResult = null;

  function settle(result) {
    if (!inRun || !result) return;
    if (result.pvpDeath) {
      pendingPvpResult = result;
      var panel = $('pvp-defeat');
      if (panel) panel.hidden = false;
      log('撤离失败 · 装备已散落在原地（其他玩家仍在局内）', true);
      return;
    }
    finishSettle(result);
  }

  function finishSettle(result) {
    if (!inRun || !result) return;
    var lobby = host.getLobbyState();
    var cleared = result.outcome !== 'gameOver';
    var kind = currentKind;
    // 经验与首通在**局外**结算：任务失败照样给经验（死在半路不该连成长都没），
    // 星图点只能来自升级 + 主线首通 + 探索事件（设计 6.3）。
    var progressNote = grantRunProgress(result, cleared);
    var brought = 0;
    if (cleared && result.loadout) {
      // The WHOLE Worker state comes home: no per-uid reconciliation, no
      // findFirstFit banking, no overflow, no duplicate instance creation.
      M.bringBack(lobby, result.loadout);
      brought = countItems(result.loadout);
    } else if (!cleared && result.kept) {
      // 保险格（设计 4）：阵亡也把这块区域里的背包物品带回家；主线是整份。
      // 分割规则在 Worker 侧（`meta/inventory.ts::splitOnDeath`），这里只搬。
      M.bringBack(lobby, result.kept);
      brought = countItems(result.kept);
    }
    // 遗物槽（设计 4）：只有副本有「捡回一次」。搜打撤 / 主线阵亡会把旧遗物一起清掉 ——
      // 一人一具尸体，新的死覆盖旧的，这就是「第二次死亡永久消失」的落点。
    var left = result.deathDropLeft || [];
    if (cleared) {
      host.deathDrop = kind === 'dungeon' && left.length > 0
        ? {
          stage: result.stage || '',
          x: left[0].x,
          y: left[0].y,
          items: left.map(relicOf),
        }
        : null;
    } else if (kind === 'dungeon' && result.deathAt && (result.lost || []).length > 0) {
      host.deathDrop = {
        stage: result.stage || '',
        x: result.deathAt.x,
        y: result.deathAt.y,
        items: result.lost.map(relicOf),
      };
    } else {
      host.deathDrop = null;
    }
    host.leaveRun();
    inRun = false;
    setRunBag(false);
    host.setState(lobby);
    showBattle(false);
    syncLeftovers();
    // 正常结算已经把战利品 / 保险格搬回大厅了，这份「失败退局」用的副本
    // 必须立刻失效 —— 否则下一局开局失败会把它再还一遍（物品翻倍）。
    pendingAbortLoadout = null;

    var lootNames = (result.lootLog || []).map(function (r) {
      return r.name + '(' + r.quality + ')';
    });
    if (!cleared) {
      var why = result.reason === 'timedOut' ? '超时未撤离' : '阵亡';
      var lostCount = (result.lost || []).length;
      var lostText;
      if (kind === 'story') {
        lostText = why + ' · 主线不掉落：' + brought + ' 件全部带回（击杀 ' + result.kills + '）';
      } else if (kind === 'dungeon') {
        lostText = why + ' · 保险格保住 ' + brought + ' 件，其余 ' + lostCount
          + ' 件遗落在副本（下次进本可捡回一次，再死就永久消失）（击杀 ' + result.kills + '）';
      } else {
        lostText = why + ' · 本局带入物品与战利品全部丢失'
          + (brought > 0 ? '（保险格保住 ' + brought + ' 件）' : '')
          + '（击杀 ' + result.kills + '）';
      }
      log(lostText + progressNote, true);
      return;
    }
    var head = result.outcome === 'extracted' ? '撤离成功 · 带回 ' : '通关 · 带回 ';
    var text = head + brought + ' 件物品（击杀 ' + result.kills + '）';
    if (host.deathDrop && host.deathDrop.items) {
      text += ' · 副本里还剩 ' + host.deathDrop.items.length + ' 件遗物没捡';
    }
    if (lootNames.length) text += ' · 掉落：' + lootNames.join('、');
    log(text + progressNote);
  }

  // 「返回大厅」：先真正退出房间，再做存档结算。顺序不能反 —— 房间不撒，
  // 服务端还会等这个座位的输入帧，其余玩家会被锁步卡死（其他玩家正常进行
  // 游戏这一条就落空了）。`leaveRoom()` 是 async，这里不阻塞 UI。
  var defeatBack = $('pvp-defeat-back');
  if (defeatBack) {
    defeatBack.addEventListener('click', function () {
      var result = pendingPvpResult;
      pendingPvpResult = null;
      var panel = $('pvp-defeat');
      if (panel) panel.hidden = true;
      if (host.matchFlow && typeof host.matchFlow.leave === 'function') {
        try {
          Promise.resolve(host.matchFlow.leave()).catch(function (err) {
            console.warn('[pvp] 离开房间失败', err);
          });
        } catch (err) {
          console.warn('[pvp] 离开房间抛错', err);
        }
      }
      if (result) finishSettle(result);
    });
  }

  // 平台存档读完遗物槽之后要刷新顶栏提示（platform-store.js 调用）。
  host.syncLeftovers = function () {
    syncLeftovers();
    if (host.onRender) host.onRender();
  };

  // The engine may already be running when this script is injected.
  if (channel) channel.postMessage({ type: 'hello' });
  syncBadge();
  syncLeftovers();
})();
