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
    // 法杖的法术强度主词条同样是实例值：死一次 / 读一次档都不能把它弄丢。
    if (it.spell !== undefined) out.spell = it.spell;
    // 防具 / 首饰的主词条同样是实例值：死一次 / 读一次档都不能把它弄丢。
    if (it.main !== undefined) out.main = it.main;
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

  /**
   * 2026-12-04：顶部那条长条**整体去掉**。
   *
   * 但这些 id 一个都不能删：`#fx-match` / `#fx-kind` 是双账号验收脚本的
   * 找帧入口，阶段 / 装备数 / 等级 / 遗物 / 云存档也全按 id 同步。所以按
   * 新布局把它们分别挂到 ① 关卡页（行动按钮 + 状态行）② 战斗内浮层
   * （右上角放弃、技能栏右端背包）③ 页签栏（账号标记）④ 隐藏的 select 载体。
   */
  var carrier = document.createElement('div');
  carrier.className = 'fx-state-carrier';
  carrier.hidden = true;
  // 关卡选择已升级成主界面的三张卡片；这个 select 仍是唯一的权威状态载体，
  // 同时是 match-flow / 各验收脚本改关卡的入口，不能删、不能换 id。
  carrier.innerHTML =
    '<span class="fx-kind-hidden"><label for="fx-kind">关卡</label>' +
    '<select id="fx-kind" title="三条死亡规则不同：主线不掉、副本可捡回一次、搜打撤全丢">' +
    '  <option value="pvpve">搜打撤</option>' +
    '  <option value="dungeon">副本</option>' +
    '  <option value="story">主线</option>' +
    '</select></span>';
  root.insertBefore(carrier, root.firstChild);

  // ① 关卡页：选完关卡就地出征 / 匹配，状态与结算日志也在这一页。
  var lobbyBox = document.createElement('div');
  lobbyBox.className = 'fx-lobby-box';
  lobbyBox.innerHTML =
    '<div class="fx-lobby-meta">' +
    '  <span id="fx-phase">阶段：局外配装</span>' +
    '  <span id="fx-armed" class="fx-armed"></span>' +
    '  <span id="fx-level" class="fx-level"></span>' +
    '  <span id="fx-leftovers" class="fx-leftovers"></span>' +
    '</div>' +
    '<div class="fx-controls fx-lobby-actions">' +
    '  <button id="fx-deploy" type="button">出征 →</button>' +
    '</div>' +
    '<div id="fx-log" class="fx-log">配好装备后开始本局；撤离带回全部物品，保险格里的东西阵亡也不会丢。</div>';
  var mainPanel = document.getElementById('fx-main-panel');
  if (mainPanel) mainPanel.appendChild(lobbyBox);
  else root.appendChild(lobbyBox);

  // ② 战斗内浮层：右上角「放弃比赛」（就是原来的返回局外），
  //    技能栏右端「背包」。两者只在 inRun 时可见，见 shell.css。
  var battleTop = document.createElement('div');
  // 复用 .fx-controls 的按钮皮肤（图标 / hover / disabled），但不是关卡页
  // 的行动区 —— match-flow 只认 .fx-lobby-actions，不会把按钮插到这里。
  battleTop.className = 'fx-battle-top fx-controls';
  battleTop.innerHTML = '<button id="fx-back" type="button" disabled>放弃比赛</button>';
  // 局内 GM（开发调试）：选 monster.xlsx 里的一只怪，召唤到本机角色面前。
  // 挂在战斗浮层里，随 positionBattleHud() 一起按 canvas 逻辑坐标缩放。
  var gmRun = document.createElement('div');
  gmRun.className = 'fx-battle-gm';
  gmRun.innerHTML =
    '<button id="fx-gm-run-toggle" type="button" disabled>GM</button>' +
    '<div id="fx-gm-run-panel" class="fx-gm-run-panel" hidden>' +
    '  <b>局内 GM · 召唤怪物</b>' +
    '  <label for="fx-gm-run-monster">怪物</label>' +
    '  <select id="fx-gm-run-monster"></select>' +
    '  <button id="fx-gm-run-spawn" type="button">召唤到面前</button>' +
    '  <small>仅单机副本可用 · 落在朝向前方约 2 格</small>' +
    '</div>';
  battleTop.appendChild(gmRun);
  // 下拉不写死第二份怪物清单：由 inject-shell.mjs 从 monster.xlsx 生成物注入。
  // 这段 DOM 早于 `$()` 的定义，一律用 gmRun.querySelector。
  var gmSelect = gmRun.querySelector('#fx-gm-run-monster');
  var gmToggle = gmRun.querySelector('#fx-gm-run-toggle');
  var gmPanel = gmRun.querySelector('#fx-gm-run-panel');
  var gmSpawnBtn = gmRun.querySelector('#fx-gm-run-spawn');
  var monsterRows = (window.MetaShell && window.MetaShell.monsters) || [];
  monsterRows.forEach(function (row) {
    var opt = document.createElement('option');
    opt.value = String(row.id);
    opt.textContent = row.name;
    opt.title = String(row.id);
    gmSelect.appendChild(opt);
  });
  gmToggle.addEventListener('click', function () {
    gmPanel.hidden = !gmPanel.hidden;
  });
  gmSpawnBtn.addEventListener('click', function () {
    if (!inRun || !channel || !gmSelect.value) return;
    // 按钮的 disabled 就是门禁（局外 / 联机都禁）；Worker 另有拒绝兜底。
    if (gmToggle.disabled) return;
    channel.postMessage({ type: 'gmSpawn', monsterId: gmSelect.value });
  });
  root.appendChild(battleTop);

  var battleBag = document.createElement('div');
  battleBag.className = 'fx-battle-bag fx-controls';
  battleBag.innerHTML = '<button id="fx-bag" type="button" disabled>背包 B/I</button>';
  root.appendChild(battleBag);

  // 局内背包面板右上角的关闭叉。显隐完全由 CSS（.fx-in-battle.fx-run-bag-open）
  // 管，这里只建元素；点击和 ESC / B / I 共用同一个 setRunBag(false)。
  // 不带 .fx-controls：那套是局外按钮皮肤，局内叉要跟 HUD 冷色系。
  var bagClose = document.createElement('button');
  bagClose.type = 'button';
  bagClose.id = 'fx-bag-close';
  bagClose.className = 'fx-bag-close';
  bagClose.setAttribute('aria-label', '关闭背包');
  bagClose.title = '关闭背包 (ESC / B / I)';
  root.appendChild(bagClose);

  /**
   * 战斗内两个按钮和技能栏共用 canvas 的 1280×720 逻辑坐标系（2026-12-04）。
   *
   * `#app` canvas 是 100%×100% 铺满 `#app-shell`，HUD 的逻辑点 (x, y) 落到
   * 屏幕 `rect.left + x * rect.width / 1280` / `rect.top + y * rect.height / 720`
   * —— 和 Worker 里指针换算 `pointer.x / canvasW * VIEW_W` 是同一套线性映射。
   *
   * 旧写法错在两处：① 用 `min(宽/1280, 高/720)` + 窗口中心换算，那是
   * contain（等比留黑边）的公式，画布实际是拉伸铺满，窗口比例一变按钮就
   * 与技能栏错位；② 按钮自身尺寸 / 字号是固定 px，不随画面缩放。
   * 「放弃比赛」更彻底，CSS 里写死 right/top，缩放后整个漂移。
   *
   * 现在两个按钮连尺寸一起按 (sx, sy) 缩放，锚点走同一套线性映射。
   * CSS 里的 left/top/right 只是 JS 未执行时的兜底。
   */
  function positionBattleHud() {
    var stage = document.getElementById('app-shell') || document.documentElement;
    var rect = stage.getBoundingClientRect();
    var w = rect.width || window.innerWidth;
    var h = rect.height || window.innerHeight;
    var sx = w / 1280;
    var sy = h / 720;
    // 技能栏占 x=504..900、y=622..668（paint.ts::hud）：背包贴右端外侧 8 逻辑 px。
    battleBag.style.left = Math.round(908 * sx) + 'px';
    battleBag.style.top = Math.round(622 * sy) + 'px';
    battleBag.style.right = 'auto';
    battleBag.style.bottom = 'auto';
    battleBag.style.transformOrigin = '0 0';
    battleBag.style.transform = 'scale(' + sx + ', ' + sy + ')';
    // 放弃比赛留在右上角：逻辑 (1280 - 18, 14)。缩放原点取右上角，
    // 缩小窗口时按钮往内收，不会被推出屏幕。
    battleTop.style.left = 'auto';
    battleTop.style.right = Math.round(18 * sx) + 'px';
    battleTop.style.top = Math.round(14 * sy) + 'px';
    battleTop.style.bottom = 'auto';
    battleTop.style.transformOrigin = '100% 0';
    battleTop.style.transform = 'scale(' + sx + ', ' + sy + ')';
  }
  window.addEventListener('resize', positionBattleHud);
  // 浏览器缩放（Ctrl +/-）改的是 visualViewport 的 CSS 像素尺寸，
  // 有些情况只发 visualViewport.resize；两个事件都接。
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', positionBattleHud);
  }
  // 宿主 iframe / 分屏导致画布尺寸变化而不冒泡成 window.resize 的兜底：
  // 直接观察 canvas 父容器（它在引擎起来之前就存在）。
  var stageEl = document.getElementById('app-shell');
  if (stageEl && typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(positionBattleHud).observe(stageEl);
  }
  positionBattleHud();

  // ③ 账号 / 云存档标记放进关卡页的状态行。
  // 不能塞进底部 .toolbar：那一排已经有 10 个按钮 + 金币/徽标/状态，
  // 再加一截 flex 会把最右的 GM 和账号徽标挤出屏幕（可视自审实测）。
  var acct = document.createElement('span');
  acct.className = 'fx-account';
  acct.innerHTML = '玩家 <b id="fx-account-name">—</b>' +
    ' <span id="fx-save-mode" class="fx-save-mode" style="display:none">平台云存档</span>';
  var meta = lobbyBox.querySelector('.fx-lobby-meta');
  if (meta) meta.appendChild(acct);
  else root.appendChild(acct);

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

  /**
   * 关卡页行动按钮只显示当前模式那一个（用户 2026-12-04）：
   * 副本 / 主线 = 单机「出征」，搜打撤 = 联机「快速匹配」。
   * 用 hidden 而不是 disabled：不该出现的按钮就不该占位。
   */
  function syncModeButtons() {
    var kind = $('fx-kind') ? $('fx-kind').value : 'pvpve';
    // 只有**真的挂了快速匹配按钮**的宿主（造化联机壳层）才把出征藏起来：
    // 单机 playthrough / 最小壳层页没有 match-flow，藏了就再也进不了局。
    var online = kind === 'pvpve' && !!$('fx-match');
    var deploy = $('fx-deploy');
    var match = $('fx-match');
    var status = $('fx-match-status');
    var keep = $('fx-match-keep');
    if (deploy) deploy.hidden = online;
    if (match) match.hidden = !online;
    if (status) status.hidden = !online;
    // 「继续等 / 取消」只在搜打撤排队时出现；切成别的模式先收起来。
    // 切回搜打撤时**不要动它**：显隐由 match-flow.js 按排队状态管，
    // 这里抢着设 false 会把「还没开始排队」的按钮提前放出来。
    if (keep && !online) keep.hidden = true;
  }
  host.syncModeButtons = syncModeButtons;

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
    // 局内 GM 只在单机副本开放：`host.onlineRun` 由 match-flow 在起局前设置，
    // deploy 消息发完才清掉，所以 showBattle(true) 时读到的就是这一局的类型。
    $('fx-gm-run-toggle').disabled = !on || !!host.onlineRun;
    $('fx-gm-run-panel').hidden = true;
    // 快速匹配按钮由 match-flow.js 插入，可能还没到（脚本顺序），所以可选。
    var matchBtn = $('fx-match');
    if (matchBtn) matchBtn.disabled = on;
    // 关卡类型只能在出征前选：局内换类型等于中途改死亡规则。
    $('fx-kind').disabled = on;
    $('fx-phase').textContent = on ? '阶段：战斗' : '阶段：局外配装';
    // 回大厅一律回到关卡主界面：上一局前开着仓库 / 星图不该把选关页藏住。
    if (!on && host.setView) host.setView('main');
    // 关卡页按钮按「当前选的模式」刷新一次（局内不该还露出征 / 匹配）。
    syncModeButtons();
    if (on) positionBattleHud();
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
  /**
   * 「放弃比赛」= 返回局外。这里**不本地切大厅、也不本地删装备**：
   * 只把一条放弃意图交给 Worker，由服务器贴帧广播后两端同帧爆装，
   * 局末 result 再走统一的 leaveBattle() 结算 + 退房间。
   */
  host.giveUpRun = function () {
    if (inRun && channel) channel.postMessage({ type: 'giveUp' });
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
        // 顶栏删掉后按钮在关卡页：搜打撤只有「快速匹配」，别再提示点出征。
        log('引擎已就绪 · ' + (currentKind === 'pvpve'
          ? '点「快速匹配」进入对局' : '配装后点「出征」'));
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
    syncModeButtons();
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
  syncModeButtons();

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
    /**
     * 「放弃比赛」= 返回局外（用户 2026-12-04）。**不再本地 abort**：
     * 主动退出和死亡 / 超时一样必须让两端看见爆装，所以只发一条放弃意图，
     * 由服务器贴帧广播 → `retirePlayer()` → 局末 result → `leaveBattle()`
     * 统一结算物品、回大厅、退房间、清匹配阶段。
     *
     * 单机同样走这条（`advanceSolo` 当帧执行）：副本会在死亡地点留下
     * 「下次进本可捡回一次」的遗物，主线整份带回 —— 不再是旧的「丢弃且
     * 不形成遗物」链路。
     */
    var btn = $('fx-back');
    if (btn) btn.disabled = true;   // 等服务器回帧期间防重复点
    host.giveUpRun();
    log('正在放弃比赛 · 装备会散落在原地', true);
    // 帧没回来（断线 / 房间已散）时把按钮放回来，让玩家至少能再点一次，
    // 不在这里本地结算 —— 本地偷偷改物品会让两端背包分叉。
    setTimeout(function () {
      if (inRun && btn) btn.disabled = false;
    }, 2000);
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
  // 面板右上角小叉：无条件 setRunBag(false)，幂等且不开第二套状态；
  // CSS 已保证它只在局内 + 背包打开时可见。文案会同步回「背包 B/I」。
  bagClose.addEventListener('click', function () { setRunBag(false); });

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

  /** 超时和阵亡共用同一个确认面板，只是标题 / 文案按失败原因换。 */
  function syncDefeatText(result, panel) {
    var title = panel ? panel.querySelector('.gate-brand b') : null;
    var lead = $('pvp-defeat-lead');
    var timedOut = result.reason === 'timedOut';
    if (title) title.textContent = timedOut ? '超时未撤离' : '撤离失败';
    if (lead) lead.textContent = timedOut
      ? '本局已超时 · 带入的物品与战利品已散落在原地，其他玩家仍在局内。'
      : '你被击倒了 · 带入的物品与战利品已散落在原地，其他玩家仍在局内。';
  }

  /**
   * **离开战斗的唯一出口**（用户 2026-12-04）：只要玩家回到大厅，就算他
   * 离开了这一场对局 —— 存档结算之外，必须同时把联机会话与撮合阶段收干净。
   *
   * 上一轮实测的缺口就在这里：超时 / 撤离 / 阵亡 / 中途退出只切了 UI，
   * `net.detach()` 与 `rooms.leave()` 都没调，于是大厅里服务器还在 24Hz
   * 推帧、角标 `srv` 一直涨、房间永远不空（也就永远不销毁）。
   */
  function leaveBattle(result) {
    if (result) finishSettle(result);
    // 顺序不能反：leaveRoom() 要先读 `S.roomId` / `S.roomSession` 才能调
    // rooms.leave(roomId)；它在函数体开头同步取完值，之后才 await，所以
    // 这里紧接着 reset() 不会把房间号弄丢。
    // 1) 断开 relay + rooms.leave()：最后一个离开的人让房间变空，relay
    //    借 removePlayer 在人数归零时停帧，平台随后按空置回收。
    if (host.matchFlow && typeof host.matchFlow.leave === 'function') {
      try {
        Promise.resolve(host.matchFlow.leave()).catch(function (err) {
          console.warn('[run] 离开房间失败', err);
        });
      } catch (err) {
        console.warn('[run] 离开房间抛错', err);
      }
    }
    // 2) 清 match-flow 的 phase / reportedSeated / started：否则「快速匹配」
    //    按钮恒显「对局中」，状态条还挂着上一局的「开局 · 2 人 · seed …」。
    if (host.matchFlow && typeof host.matchFlow.reset === 'function') {
      try { host.matchFlow.reset(); } catch (err) {
        console.warn('[run] 重置匹配阶段失败', err);
      }
    }
  }

  function settle(result) {
    if (!inRun || !result) return;
    // 主动点「放弃比赛」= 直接返回局外，不再弹第二次确认。
    if (result.giveUp) {
      leaveBattle(result);
      return;
    }
    // 联机 PVP 的失败结算（阵亡 / 超时）保留面板：点「返回大厅」才离开。
    if (result.pvpDeath) {
      pendingPvpResult = result;
      var panel = $('pvp-defeat');
      if (panel) {
        syncDefeatText(result, panel);
        panel.hidden = false;
      }
      log(result.reason === 'timedOut'
        ? '超时未撤离 · 装备已散落在原地（其他玩家仍在局内）'
        : '撤离失败 · 装备已散落在原地（其他玩家仍在局内）', true);
      return;
    }
    // 撤离成功 / 单机结算：回大厅即算离开战斗。
    leaveBattle(result);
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
      var why = result.reason === 'timedOut' ? '超时未撤离'
        : result.reason === 'giveUp' ? '主动退出' : '阵亡';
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

  // 「返回大厅」= 真正离开战斗：结算 + 断 relay + 退房间 + 清匹配阶段，
  // 统一走 leaveBattle()。`leaveRoom()` 是 async，这里不阻塞 UI。
  var defeatBack = $('pvp-defeat-back');
  if (defeatBack) {
    defeatBack.addEventListener('click', function () {
      var result = pendingPvpResult;
      pendingPvpResult = null;
      var panel = $('pvp-defeat');
      if (panel) panel.hidden = true;
      if (result) leaveBattle(result);
      else leaveBattle(null);   // 面板丢了 result 也不能把房间留在场上
    });
  }

  // 平台存档读完遗物槽之后要刷新顶栏提示（platform-store.js 调用）。
  host.syncLeftovers = function () {
    syncLeftovers();
    if (host.onRender) host.onRender();
  };

  /**
   * 登录后拿着一张 playing 票、却接不回座位（平台宽限到期判离席）。
   * 保险格已在局内每次变化时覆盖进局外存档，门禁的 attachCloudSave 已经读回
   * lobby —— 这里**不做任何发放动作**，所以不存在重复发放；只刷界面与日志。
   */
  host.onResumeFailed = function () {
    if (host.render) host.render();
    log('上一场对局已结束 · 保险格物品已带回', false);
  };

  // The engine may already be running when this script is injected.
  if (channel) channel.postMessage({ type: 'hello' });
  syncBadge();
  syncLeftovers();
})();
