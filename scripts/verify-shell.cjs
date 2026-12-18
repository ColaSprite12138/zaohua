/**
 * Browser acceptance for the 4174 SINGLE-PAGE shell (meta <-> run bridge).
 *
 *   node scripts/verify-shell.cjs
 *
 * Serves a MINIMAL page containing just the injected shell block, with a
 * SIMULATED Engine Worker on the other end of the same BroadcastChannel, so
 * the shell's deploy / settlement logic is exercised end-to-end without
 * needing WebGPU.
 *
 * Why a minimal page instead of a copy of dist/index.html: the ForgeAX player
 * installs a window-level capture-phase `click` blocker while its startup
 * overlay owns the page (inputEnabled=false until the first ready frame). In a
 * WebGPU-free harness that blocker never lifts and swallows every synthetic
 * click, including events aimed at the shell's own top bar. The real engine
 * lifts it on the first ready frame, so this harness deliberately tests the
 * shell in isolation.
 *
 * Two heaps, two states:
 *   deploy        -> takeIntoRun(): copy lobby bag+equipped into the Worker,
 *                    EMPTY the lobby; stash never moves
 *   runCommand    -> the in-run panel is a read-only view; the Worker owns
 *                    the state and answers with a fresh `runState` snapshot
 *   cleared       -> bringBack(): the WHOLE run state returns
 *   gameOver/abort-> discard the run; the lobby stays empty
 *
 * It also checks that NO local save happens without a platform host, that
 * in-run snapshots are never written to the platform KV blob, and drives the
 * platform lifecycle adapter (pause/resume forwarded to the Engine Worker).
 * Real account isolation is only verifiable on the published platform.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const distHtml = path.join(root, 'dist/index.html');
const outDir = path.join(root, 'artifacts/verify');
fs.mkdirSync(outDir, { recursive: true });

const CHROME_CANDIDATES = [
  process.env.CHROME_PATH,
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
].filter(Boolean);
const chrome = CHROME_CANDIDATES.find((p) => fs.existsSync(p));
if (!chrome) {
  console.error('[FAIL] Chrome not found. Set CHROME_PATH to chrome.exe.');
  process.exit(1);
}
if (!fs.existsSync(distHtml)) {
  console.error('[FAIL] dist/index.html missing; run forgeax project build && node scripts/inject-shell.mjs');
  process.exit(1);
}

const source = fs.readFileSync(distHtml, 'utf8');
const BEGIN = '<!-- FORGEAX_META_SHELL_BEGIN -->';
const END = '<!-- FORGEAX_META_SHELL_END -->';
const a = source.indexOf(BEGIN);
const b = source.indexOf(END);
if (a < 0 || b < 0) {
  console.error('[FAIL] dist/index.html has no meta shell; run node scripts/inject-shell.mjs');
  process.exit(1);
}
const shellBlock = source.slice(a, b + END.length);

const EARLY = `
<script>
window.__earlyErrors = [];
window.addEventListener('error', function (e) {
  window.__earlyErrors.push(String(e.message) + ' @' + String(e.filename || '') + ':' + e.lineno);
});
</script>
`;

// Simulated Engine Worker: it keeps its OWN InventoryState, applies commands
// with the same pure rules the real Worker uses, and only ever sends copies.
const SELFTEST = `
<div id="selftest-result">PENDING</div>
<script>
(function () {
  var out = {
    steps: {}, ok: false, error: null,
    store: {}, bag: {}, run: {}, deployment: null,
    commands: [], abortMessages: [], giveUpMessages: [], lockMessages: [], platformMessages: [],
  };
  var resultEl = document.getElementById('selftest-result');
  var publish = function () { resultEl.textContent = JSON.stringify(out); };
  window.addEventListener('error', function (e) {
    out.error = 'window.onerror: ' + String(e.message);
    publish();
  });

  out.earlyErrors = window.__earlyErrors || [];
  var M = window.MetaInventory, H = window.MetaShell;
  var A = window.MetaAccount, Store = window.MetaStore;
  var chan = new BroadcastChannel('forgeax-arena-run');
  var seenDeploy = null;
  var workerState = null;

  chan.onmessage = function (ev) {
    var msg = ev.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'hello') chan.postMessage({ type: 'ready' });
    if (msg.type === 'deploy') {
      seenDeploy = msg.deployment;
      workerState = M.runInventoryFrom(msg.deployment.loadout);
      chan.postMessage({ type: 'deployed', loadout: M.loadoutFromRun(workerState) });
    }
    if (msg.type === 'runCommand') {
      out.commands.push(msg.command);
      var c = msg.command;
      if (workerState) {
        var box = c.container === 'safe' ? 'safe' : 'bag';
        if (c.action === 'place') M.placeItem(workerState, c.uid, box, c.col, c.row);
        else if (c.action === 'equip') M.equipItem(workerState, c.uid, c.slot, ['bag']);
        else if (c.action === 'unequip') M.unequipItem(workerState, c.slot, box, c.col, c.row);
        else if (c.action === 'active') M.setActiveWeapon(workerState, c.slot);
        chan.postMessage({ type: 'runState', loadout: M.loadoutFromRun(workerState) });
      }
    }
    if (msg.type === 'abort') { out.abortMessages.push(msg.type); workerState = null; }
    /**
     * 2026-12-04：「放弃比赛」不再本地 abort，而是一条要由服务器贴帧的
     * giveUp 输入。真实链路是 Worker 同帧 retirePlayer() → 爆装 → 局末
     * result；这个模拟 Worker 没有引擎，就在这里把同一份结算送回壳层，
     * 让「点放弃 = 回大厅 + 保险格回家」这条契约照样被验收。
     */
    if (msg.type === 'giveUp') {
      out.giveUpMessages.push(msg.type);
      var split = workerState ? M.splitOnDeath(workerState) : { kept: null, lost: [] };
      chan.postMessage({
        type: 'result',
        result: {
          outcome: 'gameOver', reason: 'giveUp', giveUp: true,
          loadout: null, kept: split.kept,
          lost: split.lost.map(function (i) { return { defId: i.defId }; }),
          deathAt: { x: 320, y: 210 }, deathDropLeft: [],
          lootLog: [], kills: 0, xp: 0, stage: '',
        },
      });
      workerState = null;
    }
    if (msg.type === 'lock' || msg.type === 'unlock') out.lockMessages.push(msg.type);
    if (msg.type === 'pause' || msg.type === 'resume') out.platformMessages.push(msg.type);
  };

  var snap = function (tag) {
    var s = H.getState();
    var lobby = H.getLobbyState();
    out.steps[tag] = {
      noLoose: !('loose' in s), bag: s.bag.length, stash: s.stash.length,
      worn: s.equipped.filter(Boolean).length,
      weapon0: s.equipped[0] ? s.equipped[0].defId : null,
      weapon1: s.equipped[1] ? s.equipped[1].defId : null,
      bagDefs: s.bag.map(function (i) { return i.defId; }),
      // 堆叠（设计 5.1）：bag.length 是格子数，bagTotal 是件数。别再拿格子数当件数。
      bagTotal: s.bag.reduce(function (n, i) {
        return n + (Number.isFinite(i.count) && i.count > 0 ? i.count : 1);
      }, 0),
      safe: (s.safe || []).length,
      safeDefs: (s.safe || []).map(function (i) { return i.defId; }),
      lobbyBag: lobby.bag.length, lobbyStash: lobby.stash.length,
      lobbyWorn: lobby.equipped.filter(Boolean).length,
      isRun: H.isRun(),
      inBattle: document.getElementById('fx-shell').classList.contains('fx-in-battle'),
      phase: document.getElementById('fx-phase').textContent,
      log: document.getElementById('fx-log').textContent,
    };
  };
  var addProbe = function (s, uid, col) {
    s.stash.push({ uid: uid, defId: 'longsword', container: 'stash', col: col, row: 0 });
  };
  var equipFromStash = function (slot) {
    var s = H.getState();
    var uid = s.stash[0].uid;
    var ok = M.equipItem(s, uid, slot);
    H.render();
    return ok;
  };
  var sendResult = function (result) {
    chan.postMessage({ type: 'result', result: result });
  };
  // 对局结束统一先弹结算面板（成功「撤离成功」/ 失败「撤离失败」），
  // 点「返回大厅」才真正结算；假 Worker 在这里模拟玩家点按钮。
  var returnFromResult = async function () {
    await waitFor(function () {
      var panel = document.getElementById('pvp-defeat');
      return !!panel && !panel.hidden;
    });
    document.getElementById('pvp-defeat-back').click();
  };
  // BroadcastChannel delivery is a queued task, not a timer. Under Chrome's
  // virtual time a fixed setTimeout can fire BEFORE the message arrives, so
  // wait on the observable state transition instead of a hard-coded delay.
  var waitFor = function (pred) {
    return new Promise(function (resolve) {
      var n = 0;
      var tick = function () {
        if (pred()) return resolve(true);
        if (++n > 250) return resolve(false);
        setTimeout(tick, 20);
      };
      tick();
    });
  };
  // Same idea, small bound: a missed optional predicate must not eat the whole
  // virtual-time budget (a full waitFor miss costs 5 s of simulated clock).
  var waitShort = function (pred) {
    return new Promise(function (resolve) {
      var n = 0;
      var tick = function () {
        if (pred()) return resolve(true);
        // Generous bound: under virtual time the 10 ms ticks are fast-forwarded,
        // so a BroadcastChannel task can still be in flight after 40 turns.
        if (++n > 400) return resolve(false);
        setTimeout(tick, 10);
      };
      tick();
    });
  };
  var inBattle = function () { return document.getElementById('fx-shell').classList.contains('fx-in-battle'); };
  var logText = function () { return document.getElementById('fx-log').textContent; };
  // 没带武器时点出征会先弹「没有武器」确认；壳层验收要的是结算链路，选「仍然进去」。
  var deploy = function () {
    document.getElementById('fx-deploy').click();
    var c = document.getElementById('no-weapon-confirm');
    if (c && !c.hidden) document.getElementById('no-weapon-go').click();
  };

  (async function () {
    try {
      // ---- NO local save; platform KV contract over a mocked bridge ----
      var slots = M.EQUIP_SLOTS.length;
      // 新开局仓库是空的（用户 2026-11-17 删掉初始三把长剑），fallback 也是空仓库。
      var fallback = function () { return M.createInventoryState(0); };

      out.store.noLoginOverlay = !document.getElementById('fx-auth');
      out.store.deployNeedsNoLogin = !document.getElementById('fx-deploy').disabled
        && !/请先登录/.test(logText());
      var noLocalSave = Store.mode() !== 'platform'
        && Store.writeCount() === 0
        && H.getState().stash.length === 0;

      addProbe(H.getState(), 'save-probe', 6);
      H.render();
      out.store.noLocalSave = noLocalSave
        && Store.writeCount() === 0
        && Store.lastSaved() === null;

      out.store.corruptFallback =
        A.decodeSave({ schemaVersion: 99, state: { bag: null } }, fallback, slots).stash.length === 0
        && A.decodeSave(null, fallback, slots).stash.length === 0;

      var platformWrites = [];
      var mounted = Store.mountPlatform({
        userId: 'alice', displayName: 'Alice',
        initial: A.encodeSave(H.getState()),
        write: function (env) { platformWrites.push(env); },
        read: function () { return null; },
      });
      out.store.mountPlatform = mounted === true && Store.mode() === 'platform'
        && Store.currentUser() === 'alice' && H.getState().stash.length === 1;
      addProbe(H.getState(), 'platform-probe', 8);
      H.render();
      await waitFor(function () { return platformWrites.length >= 1; });
      var written = platformWrites[0] || null;
      out.store.kvEnvelope = !!written && written.schemaVersion === A.SCHEMA_VERSION
        && A.isValidInventoryState(written.state, slots)
        && written.state.stash.length === 2;
      out.store.platformKvWrite = platformWrites.length === 1
        && !!written
        && written.schemaVersion === A.SCHEMA_VERSION
        && JSON.stringify(written.state) === JSON.stringify(H.getState())
        && JSON.stringify(written.progress) === JSON.stringify(H.getProgress());

      // Restore the known 4-item lobby state for the deploy flow below.
      platformWrites.length = 0;
      var restored = M.createInventoryState(3);
      addProbe(restored, 'save-probe', 6);
      H.setState(restored);

      out.authoredRegistered = (function () {
        try { return M.itemDef('10006').name === '提丰之牙'; } catch (e) { return false; }
      })();

      // ---- 视图切换（用户 2026-11-25）：第一屏只有关卡卡片，其余面板点按钮才展开 ----
      out.view = {
        mainVisible: !document.getElementById('fx-main-panel').hidden,
        stashHidden: document.getElementById('fx-bag-content').hidden,
        starHidden: document.getElementById('star-panel').hidden,
        shopHidden: document.getElementById('shop-panel').hidden,
        kindSelectHidden: getComputedStyle(document.querySelector('.fx-kind-hidden')).display === 'none',
        cards: document.querySelectorAll('.kind-card[data-kind]').length,
      };
      // 卡片改关卡走隐藏的 select + change，和验收脚本 / match-flow 同一条路径。
      document.querySelector('.kind-card[data-kind="dungeon"]').click();
      out.view.cardPick = document.getElementById('fx-kind').value;
      out.view.cardDesc = /副本/.test(document.getElementById('fx-kind-desc').textContent || '');
      document.querySelector('.kind-card[data-kind="pvpve"]').click();
      document.getElementById('view-stash').click();
      out.view.stashOpen = !document.getElementById('fx-bag-content').hidden
        && document.getElementById('fx-main-panel').hidden;

      out.gridCells = {
        bag: document.querySelectorAll('#grid-bag .cell').length,
        stash: document.querySelectorAll('#grid-stash .cell').length,
        // 保险格（设计 4）是**独立容器**：自己的面板 + 2 格，背包里没有"保险标记"
        safe: document.querySelectorAll('#grid-safe .cell').length,
        safePanel: !!document.getElementById('safe-panel')
          && getComputedStyle(document.getElementById('safe-panel')).display !== 'none',
        note: !!document.getElementById('safe-note'),
        insuredInBag: document.querySelectorAll('#grid-bag .cell.insured').length,
      };
      out.equipSlots = document.querySelectorAll('.equip-slot').length;

      // ---- 星图（设计 6.3 / 6.4）：点「星图」才展开，能点、能洗、出征带走 ----
      var T = window.MetaTalent;
      out.star = { defaultLevel: H.getProgress().level };
      var starPanel = document.getElementById('star-panel');
      var SM = H.starTree; // 只读诊断：星图对象本身
      document.getElementById('view-star').click();
      out.star.openedByButton = !starPanel.hidden && document.getElementById('fx-bag-content').hidden;
      out.star.panelVisible = !!starPanel && starPanel.hidden === false;
      out.star.nodes = starPanel ? starPanel.querySelectorAll('.star-chip').length : 0;
      out.star.constellations = starPanel ? starPanel.querySelectorAll('.constellation').length : 0;
      // GD 式星图：星座内的连线画在 canvas 上，DOM 里不该再出现 svg/line（旧版连线）。
      out.star.noLines = starPanel ? starPanel.querySelectorAll('svg, line').length : -1;
      out.star.canvas = starPanel ? starPanel.querySelectorAll('canvas.star-canvas').length : 0;
      var starMapEl = document.getElementById('star-map');
      out.star.mapPosition = starMapEl ? getComputedStyle(starMapEl).position : 'missing';

      // 1 级只有 1 点：点基础星座第 1 点，第 2 点因点数不足点不动。
      document.querySelector('.star-chip[data-node="ares_base_n1"]').click();
      out.star.picked = H.getProgress().picks.indexOf('ares_base_n1') >= 0;
      document.querySelector('.star-chip[data-node="ares_base_n2"]').click();
      out.star.budgetBlocked = H.getProgress().picks.indexOf('ares_base_n2') < 0;

      // 亲和只由「点满的星座」产出：满级点满 ares_base（4 点）→ 兵燹亲和 3。
      H.setProgress(T.createStarState(18));
      ['ares_base_n1','ares_base_n2','ares_base_n3','ares_base_n4'].forEach(function (id) {
        document.querySelector('.star-chip[data-node="' + id + '"]').click();
      });
      out.star.affinityAres = T.affinityOf(H.getProgress(), SM).ares;
      // 终极要 8 点兵燹，此时只有 3 → 点不动（亲和是门槛，不是点数）。
      document.querySelector('.star-chip[data-node="ares_seat_a_n1"]').click();
      out.star.blockedByAffinity = H.getProgress().picks.indexOf('ares_seat_a_n1') < 0;
      // 星座内必须顺序：跳过 n1 直接点 n3 也不行。
      document.querySelector('.star-chip[data-node="ares_mid_a_n3"]').click();
      out.star.orderBlocked = H.getProgress().picks.indexOf('ares_mid_a_n3') < 0;

      // 免费洗点：点数退回、亲和归零（亲和是算出来的）。
      document.getElementById('star-respec').click();
      out.star.respec = H.getProgress().picks.length === 0;
      out.star.affinityAfterRespec = T.affinityOf(H.getProgress(), SM).ares;

      // 换成一个 4 级角色（4 点）：点满基础星座，最后一点的主动技能进技能栏。
      H.setProgress(T.createStarState(4));
      ['ares_base_n1','ares_base_n2','ares_base_n3','ares_base_n4'].forEach(function (id) {
        document.querySelector('.star-chip[data-node="' + id + '"]').click();
      });
      out.star.deployPicks = H.getProgress().picks.slice();

      // ---- 商店（设计 5.2）：金币买补给 / 保险格扩容，买了才进背包 ----
      // 金币来自卖收藏品（下面那段），但探针要先有钱买东西 —— 直接给钱包充值，
      // 和"往仓库里塞两件收藏品"是同一类夹具手段，不是绕过规则。
      var bagPots = function () {
        return H.getState().bag.filter(function (i) {
          return i.defId === '30002' || i.defId === '30003';
        });
      };
      var potionUnits = function (defId) {
        return bagPots().filter(function (i) { return i.defId === defId; })
          .reduce(function (n, i) {
            return n + (Number.isFinite(i.count) && i.count > 0 ? i.count : 1);
          }, 0);
      };
      var shopBtn = document.getElementById('shop-toggle');
      shopBtn.click(); // 主界面默认只有关卡卡片，点按钮才展开商店
      out.shop = {
        // 点按钮展开；再点一次要能收起（按钮不能是摆设）。
        panelOpen: !document.getElementById('shop-panel').hidden,
        toggleBack: (function () {
          shopBtn.click();
          var closed = document.getElementById('shop-panel').hidden;
          shopBtn.click();
          return closed && !document.getElementById('shop-panel').hidden;
        })(),
        offers: document.querySelectorAll('.shop-offer').length,
        initialGold: H.wallet ? H.wallet.gold : -1,
        before: bagPots().length,
      };
      // 没钱买不到：金币清零点一下，药不能凭空出现。
      if (H.wallet) H.wallet.gold = 0;
      H.render();
      var poorBtn = document.querySelector('.shop-offer[data-offer="potion_hp"]');
      // 买不起 = 按钮禁用 + 角标写「金币不足」；点它不应该发生任何事。
      var poorLabel = (poorBtn.querySelector('.so-state') || {}).textContent || '';
      poorBtn.click();
      out.shop.poorRefused = poorBtn.disabled === true
        && /金币不足/.test(poorLabel)
        && bagPots().length === 0
        && H.wallet.gold === 0;
      // 有钱：买 2 瓶红 + 3 瓶蓝（一叠，逐瓶点击 —— 检验合堆走的是真实购买路径）
      H.wallet.gold = 20000;
      H.render();
      // 买两瓶红药：第二瓶应该并进同一格，而不是占第二格。
      document.querySelector('.shop-offer[data-offer="potion_hp"]').click();
      document.querySelector('.shop-offer[data-offer="potion_hp"]').click();
      out.shop.redCells = bagPots().filter(function (i) { return i.defId === '30002'; }).length;
      for (var bi = 0; bi < 3; bi += 1) {
        document.querySelector('.shop-offer[data-offer="potion_mp"]').click();
      }
      out.shop.goldAfterBuy = H.wallet.gold;
      out.shop.after = bagPots().length;
      out.shop.red = potionUnits('30002');
      out.shop.blue = potionUnits('30003');
      // 保险格：买下 2×2 只是「解锁」，网格不变宽；到保险格 panel 选中才变成 4 格。
      var safeCellsBefore = document.querySelectorAll('#grid-safe .cell').length;
      document.querySelector('.shop-offer[data-offer="safe_2x2"]').click();
      out.shop.safeBefore = safeCellsBefore;
      out.shop.safeCellsAfterBuy = document.querySelectorAll('#grid-safe .cell').length;
      out.shop.unlocked = H.M.unlockedSafesOf(H.getLobbyState()).length;
      var pick = document.getElementById('safe-select');
      pick.value = '2x2';
      pick.dispatchEvent(new Event('change', { bubbles: true }));
      out.shop.safeCells = document.querySelectorAll('#grid-safe .cell').length;
      var spec = H.M.safeSpecOf(H.getLobbyState());
      out.shop.safeCols = spec.cols;
      out.shop.safeRows = spec.rows;
      // 背包档位买完立即生效（没有"选哪一档"这一步）。
      document.querySelector('.shop-offer[data-offer="bag_10x6"]').click();
      out.shop.bagCells = document.querySelectorAll('#grid-bag .cell').length;
      out.shop.safeGold = H.wallet.gold;
      // 3×3 那一档钱不够（6860 < 100000）：必须存在且禁用 —— "买不起时点不动"。
      var safe33 = document.querySelector('.shop-offer[data-offer="safe_3x3"]');
      out.shop.safe33Enabled = safe33 ? !safe33.disabled : null;
      out.shop.safe33Label = safe33
        ? (safe33.querySelector('.so-state') || {}).textContent || '' : '';

      // ---- 修理整合进背包仓库（2026-12-10）：工坊页签 / 面板已下线 ----
      (function () {
        var lobby = H.getLobbyState();
        var goldBefore = H.wallet.gold;
        var equippedBefore = [lobby.equipped[0], lobby.equipped[1]];
        // 夹具放**仓库**（仓库不进战局），用完立刻拿掉：后面的出征断言数的是
        // 真实背包 —— 往背包里塞一件武器会把「cleared 带回 6 件」那几条一起搞红。
        lobby.stash.push({
          uid: 'ws-purple', defId: '10004', container: 'stash', col: 8, row: 0,
          durability: 60, affixes: [{ id: 'attr_strength_blue', stat: 'attr_strength', value: 4 }],
        });
        H.wallet.gold = 5000;
        H.render();
        var itemOf = function () {
          return H.getLobbyState().stash.filter(function (i) { return i.uid === 'ws-purple'; })[0];
        };
        var labels = function () {
          return [].slice.call(document.querySelectorAll('#item-actions-list button'))
            .map(function (b) { return b.textContent; });
        };
        var btn = function (re) {
          return [].slice.call(document.querySelectorAll('#item-actions-list button'))
            .filter(function (b) { return re.test(b.textContent); })[0];
        };
        out.workshop = {
          noToggle: document.getElementById('workshop-toggle') === null,
          noPanel: document.getElementById('workshop-panel') === null,
          noClose: document.getElementById('item-actions-close') === null,
        };
        // 单件修理：点仓库里那件 60/160 的紫剑，菜单应给出「出售 / 修理 1000 金 / 穿戴」。
        document.querySelector('.item[data-uid="ws-purple"]').click();
        out.workshop.menuOpen = !document.getElementById('item-actions').hidden;
        out.workshop.labels = labels();
        out.workshop.repairLabel = btn(/^修理/) ? btn(/^修理/).textContent : null;
        btn(/^修理/).click();
        var afterP = itemOf();
        out.workshop.repaired = {
          durability: afterP.durability,
          durabilityMax: afterP.durabilityMax,
          repairs: afterP.repairs,
          gold: H.wallet.gold,
          col: afterP.col, row: afterP.row,
        };
        // 修满后再点：菜单里不再有修理项。
        document.querySelector('.item[data-uid="ws-purple"]').click();
        out.workshop.repairGone = btn(/^修理/) === undefined;

        // 已激活的武器槽（0）再点一次不该有「设为当前武器」，未激活的槽 1 要有。
        lobby.equipped[0] = { uid: 'ws-worn-0', defId: '10004', durability: 60 };
        lobby.equipped[1] = { uid: 'ws-worn-1', defId: '10004', durability: 110 };
        H.render();
        document.querySelector('.equip-slot[data-slot="0"]').click();
        out.workshop.activeSlotLabels = labels();
        document.querySelector('.equip-slot[data-slot="1"]').click();
        out.workshop.inactiveSlotLabels = labels();

        // 一件修复装备：两件共 1000 + 500 = 1500 金，取消不动钱，确认后两件全修满。
        var allBtn = document.getElementById('equip-repair-all');
        out.workshop.allDisabled = allBtn.disabled;
        allBtn.click();
        out.workshop.confirmOpen = !document.getElementById('repair-confirm').hidden;
        out.workshop.confirmLead = document.getElementById('repair-confirm-lead').textContent;
        document.getElementById('repair-confirm-cancel').click();
        out.workshop.cancelClosed = document.getElementById('repair-confirm').hidden;
        out.workshop.goldAfterCancel = H.wallet.gold;
        allBtn.click();
        document.getElementById('repair-confirm-ok').click();
        out.workshop.all = {
          d0: lobby.equipped[0].durability,
          d1: lobby.equipped[1].durability,
          repairs0: lobby.equipped[0].repairs,
          repairs1: lobby.equipped[1].repairs,
          gold: H.wallet.gold,
          confirmClosed: document.getElementById('repair-confirm').hidden,
        };
        // 夹具收工：仓库恢复原样（snap('initial') 就记在下一行），装备栏与金币还原。
        var stash = H.getLobbyState().stash;
        for (var i = stash.length - 1; i >= 0; i -= 1) {
          if (stash[i].uid === 'ws-purple') stash.splice(i, 1);
        }
        lobby.equipped[0] = equippedBefore[0];
        lobby.equipped[1] = equippedBefore[1];
        H.wallet.gold = goldBefore;
        H.render();
      })();

      out.sharedState = H.state === H.getState() && H.getLobbyState() === H.state;
      snap('initial');

      out.equipped = equipFromStash(0);
      out.noMonsterInput = !document.getElementById('fx-monsters');
      snap('beforeDeploy');
      var writesBeforeDeploy = platformWrites.length;
      deploy();
      // Wait for the simulated Worker's deployed ack too: if a result arrived
      // first, that ack would overwrite the settlement log.
      await waitFor(function () { return seenDeploy !== null && inBattle() && /出征中/.test(logText()); });
      out.deployment = seenDeploy;
      out.star.hiddenInBattle = getComputedStyle(document.getElementById('star-panel')).display === 'none';
      out.star.levelBeforeRun = H.getProgress().level;
      snap('deployed');
      var writesAfterDeploy = platformWrites.length;
      out.deployWrites = writesAfterDeploy - writesBeforeDeploy;
      out.differentStates = H.getState() !== H.state && H.getLobbyState() === H.state;
      var lobby = H.getLobbyState();
      out.lobbyCleared = lobby.bag.length === 0
        && lobby.equipped.every(function (i) { return i === null; })
        && lobby.stash.length === 3;
      out.deployLoadout = !!seenDeploy && !!seenDeploy.loadout
        && seenDeploy.loadout.equipped.length === 10
        && !!seenDeploy.loadout.equipped[0]
        && seenDeploy.loadout.equipped[0].defId === 'longsword';

      // ---- in-run bag: B opens it, the arena keeps running, the stash is
      //      hidden, and the UI sends COMMANDS instead of editing state ----
      out.bag.locksBefore = out.lockMessages.filter(function (x) { return x === 'lock'; }).length;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', bubbles: true }));
      out.bag.openedByKey = document.getElementById('fx-shell').classList.contains('fx-run-bag-open');
      out.bag.panelVisible = getComputedStyle(document.getElementById('fx-bag-content')).display !== 'none';
      out.bag.stillInBattle = inBattle();
      out.bag.stashHidden = getComputedStyle(document.getElementById('stash-panel')).display === 'none';
      out.bag.noNewLock = out.lockMessages.filter(function (x) { return x === 'lock'; }).length
        === out.bag.locksBefore;

      // ---- 局内背包开着时连按 1/2：面板不能"空一下"（2026-11-15 用户报的 bug）----
      out.switchSpam = [];
      for (var sp = 0; sp < 8; sp += 1) {
        document.dispatchEvent(new KeyboardEvent('keydown', {
          key: sp % 2 === 0 ? '2' : '1', bubbles: true,
        }));
        var want = sp % 2 === 0 ? 1 : 0;
        await waitShort(function () { return H.getState().activeWeaponSlot === want; });
        out.switchSpam.push({
          key: sp % 2 === 0 ? '2' : '1',
          bag: H.getState().bag.length,
          worn: H.getState().equipped.filter(Boolean).length,
          domBag: document.querySelectorAll('#wrap-bag .grid-item').length,
          domWorn: document.querySelectorAll('.equip-slot.filled').length,
          active: H.getState().activeWeaponSlot,
        });
      }

      // Clicking a weapon slot goes through commit() -> host.runCommand().
      //
      // The click is retried, not the assertion relaxed: render() rebuilds
      // #equip wholesale, so under load a click can land before the fresh slot
      // has its handler, and a real player would simply click again. Each
      // attempt polls with waitShort -- the whole page only owns 15 s of
      // VIRTUAL time, and one 5 s miss would starve every later step.
      //
      // Wait for the shell to still consider itself in a run first: if a stray
      // settle() already flipped inRun, runCommand drops the message silently
      // and the click would fail with no visible cause.
      await waitShort(function () {
        return typeof H.channelState !== 'function' || H.channelState().inRun;
      });
      var activated = false;
      for (var attempt = 0; attempt < 8 && !activated; attempt += 1) {
        // Re-render so the node we click is the one currently on screen.
        if (typeof H.render === 'function') H.render();
        var slotNode = document.querySelectorAll('.equip-slot')[1];
        if (slotNode) slotNode.click();
        activated = await waitShort(function () {
          return out.commands.length >= 1 && H.getState().activeWeaponSlot === 1;
        });
      }
      out.run.diag = {
        hasRunCommand: typeof H.runCommand,
        isRun: H.isRun(),
        slots: document.querySelectorAll('.equip-slot').length,
        commands: out.commands.length,
        attempts: attempt,
        err: out.error,
        early: (out.earlyErrors || []).join(' | '),
      };
      // Diagnostics only (never asserted): is the runCommand channel itself
      // alive? Distinguishes "click handler never ran" from "message lost".
      if (!activated && typeof H.runCommand === 'function') {
        H.runCommand({ action: 'active', slot: 1 });
        await waitShort(function () { return out.commands.length >= 1; });
        out.run.diag.probe = out.commands.length;
        out.run.diag.slotClass = (document.querySelectorAll('.equip-slot')[1] || {}).className || '';
        out.run.diag.equipChildren = (document.getElementById('equip') || {}).children
          ? document.getElementById('equip').children.length : -1;
        out.run.diag.channel = typeof H.channelState === 'function' ? H.channelState() : null;
      }
      out.run.uiCommand = out.commands[0] || null;
      out.run.snapshotAfterCommand = H.getState().activeWeaponSlot === 1;
      out.run.panelIsReadOnlyCopy = H.getState() !== H.state;

      // A Worker-side pickup (weapon slot + bag) must appear in the panel.
      workerState.equipped[1] = { uid: 'run-loot-slot', defId: '10006' };
      chan.postMessage({ type: 'runState', loadout: M.loadoutFromRun(workerState) });
      await waitFor(function () {
        return H.getState().equipped[1] !== null && H.getState().equipped[1].defId === '10006';
      });
      out.run.lootShown = H.getState().equipped[1] !== null
        && H.getState().equipped[1].defId === '10006';
      out.run.filledSlots = document.querySelectorAll('.equip-slot.filled').length;
      M.addToBag(workerState, 'run-bag-loot', '20006');
      chan.postMessage({ type: 'runState', loadout: M.loadoutFromRun(workerState) });
      // 等「那件战利品」出现，而不是等「背包非空」——背包里本来就有药（消耗品是物品），
      // 用长度判断会在 runState 到达之前就提前返回。
      await waitFor(function () {
        return H.getState().bag.some(function (i) { return i.uid === 'run-bag-loot'; });
      });
      out.run.bagLootShown = H.getState().bag.some(function (i) { return i.uid === 'run-bag-loot'; });
      // Snapshots must NEVER be persisted: the KV holds the lobby only.
      out.run.noKvWrites = platformWrites.length === writesAfterDeploy;

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      out.bag.closedByEsc = !document.getElementById('fx-shell').classList.contains('fx-run-bag-open');

      // ---- pointer feedback: the Worker names the hovered enemy, the shell
      //      owns the CSS cursor (a Worker has no document / canvas) ----
      var appEl = function () { return document.getElementById('app'); };
      // Clear first so the flip is unambiguous, then hover with a small bounded
      // retry: a status message can land before the page has settled, and the
      // shell must still end up with the sword cursor (assertion unchanged).
      chan.postMessage({ type: 'hoverEnemy', index: null });
      await waitShort(function () { var el = appEl(); return !el || el.style.cursor === ''; });
      for (var hoverTry = 0; hoverTry < 4; hoverTry += 1) {
        chan.postMessage({ type: 'hoverEnemy', index: 0 });
        var lit = await waitShort(function () {
          var el = appEl();
          return !!el && /svg/.test(el.style.cursor);
        });
        if (lit) break;
      }
      var cursorCss = (appEl() && appEl().style.cursor) || '';
      out.cursor = {
        // No regex here: this whole block is a template literal, and escaping
        // parens through two layers is a trap. Plain substring checks are exact.
        sword: cursorCss.indexOf('url("data:image/svg+xml') === 0
          && cursorCss.indexOf('%3Csvg') > 0,
        hotspot: cursorCss.indexOf('") 3 3, default') > 0,
        css: cursorCss.slice(0, 48),
      };
      chan.postMessage({ type: 'hoverEnemy', index: null });
      await waitShort(function () { var el = appEl(); return !!el && el.style.cursor === ''; });
      out.cursor.reset = ((appEl() && appEl().style.cursor) || '') === '';

      // Cleared: the WHOLE Worker state (brought-in + loot) comes home whole.
      sendResult({
        outcome: 'cleared',
        loadout: M.loadoutFromRun(workerState),
        lootLog: [{ name: '提丰之牙', quality: '暗金' }, { name: '摩伊拉断弦弓', quality: '暗金' }],
        kills: 8,
        xp: 200,
        stage: 'arena',
      });
      await returnFromResult();
      await waitFor(function () { return !inBattle() && /通关/.test(logText()); });
      // 结算把本局经验折算成等级 / 星图点，并把主线首通记一次。
      out.star.levelAfterRun = H.getProgress().level;
      out.star.xpAfterRun = H.getProgress().xp;
      out.star.clearedOnce = H.getProgress().cleared.indexOf('arena') >= 0;
      snap('cleared');

      // Second run: gameOver discards EVERYTHING; the stash survives.
      deploy();
      await waitFor(function () { return inBattle() && /出征中/.test(logText()); });
      snap('secondDeploy');
      // 真 Worker 在阵亡时会一并给出 kept / lost / deathAt（设计 4）；
      // 假 Worker 用同一份 M.splitOnDeath() 算，才是在测壳层而不是测假数据。
      var lostSplit = M.splitOnDeath(workerState);
      sendResult({
        outcome: 'gameOver', loadout: null,
        kept: lostSplit.kept,
        lost: lostSplit.lost.map(function (i) { return { defId: i.defId }; }),
        deathAt: { x: 300, y: 200 }, deathDropLeft: [],
        lootLog: [{ name: '阿提卡铁剑', quality: '白' }], kills: 2, xp: 70,
      });
      await returnFromResult();
      await waitFor(function () { return !inBattle() && /阵亡/.test(logText()); });
      snap('gameOver');

      // 保险格是独立容器：**真的把背包里的药拖进保险格面板**（不是直接改状态）。
      // 后面几局用它证明「玩家自己保的东西才会回家」，也证明它不占背包格。
      M.addToBag(H.getLobbyState(), 'insured-probe', '30002');
      H.render();
      (function () {
        var node = document.querySelector('#wrap-bag .item[data-uid="insured-probe"]');
        var wrap = document.getElementById('wrap-safe');
        var grid = document.getElementById('grid-safe');
        if (!node || !wrap || !grid) { out.safeDrag = { missing: true }; return; }
        var dt = new DataTransfer();
        var fire = function (target, type, x, y) {
          target.dispatchEvent(new DragEvent(type, {
            bubbles: true, cancelable: true, dataTransfer: dt, clientX: x, clientY: y,
          }));
        };
        var fr = node.getBoundingClientRect();
        var gr = grid.getBoundingClientRect();
        fire(node, 'dragstart', fr.left + 4, fr.top + 4);
        fire(wrap, 'dragover', gr.left + 20, gr.top + 20);
        fire(wrap, 'drop', gr.left + 20, gr.top + 20);
        fire(node, 'dragend', gr.left + 20, gr.top + 20);
        out.safeDrag = {
          safe: H.getLobbyState().safe.length,
          bag: H.getLobbyState().bag.length,
          def: H.getLobbyState().safe[0] ? H.getLobbyState().safe[0].defId : null,
        };
      })();
      H.render();
      snap('insuredReady');

      // Third run: 「放弃比赛」= 返回局外。发的是 giveUp 输入帧，
      // 由模拟 Worker 送回局末 result，壳层统一结算 + 离开战斗。
      deploy();
      await waitFor(function () { return inBattle() && /出征中/.test(logText()); });
      document.getElementById('fx-back').click();
      await waitFor(function () {
        return !inBattle() && /主动退出|放弃比赛/.test(logText())
          && out.giveUpMessages.length >= 1;
      });
      // 记下这一跑的放弃次数：后面副本那次「返回局外」还会再发一条，
      // 断言必须钉在「点一次放弃 = 一条 giveUp」上，而不是最终总数。
      out.abortAfterReturn = out.giveUpMessages.length;
      snap('aborted');

      // Fourth run: the 900 s clock ran out without an extraction. Same loss
      // rule as death, but the log must say WHY (超时), not "阵亡".
      deploy();
      await waitFor(function () { return inBattle() && /出征中/.test(logText()); });
      var timeoutSplit = M.splitOnDeath(workerState);
      sendResult({
        outcome: 'gameOver', reason: 'timedOut', loadout: null,
        kept: timeoutSplit.kept,
        lost: timeoutSplit.lost.map(function (i) { return { defId: i.defId }; }),
        deathAt: { x: 320, y: 210 }, deathDropLeft: [],
        lootLog: [{ name: '长剑', quality: '白' }], kills: 1,
      });
      await returnFromResult();
      await waitFor(function () { return !inBattle() && /超时未撤离/.test(logText()); });
      snap('timedOut');

      // ---- 副本死亡掉落槽（设计 4）：战死留下遗物，下次进本摆回地图 ----
      var kindSel = document.getElementById('fx-kind');
      out.kind = {
        exists: !!kindSel,
        initial: kindSel ? kindSel.value : null,
        options: kindSel
          ? Array.prototype.map.call(kindSel.options, function (o) { return o.value; })
          : [],
      };
      // 局外现在只剩保险格里那一瓶药（上一局带回来的），再装一把剑下去。
      out.equipForDungeon = equipFromStash(0);
      kindSel.value = 'dungeon';
      kindSel.dispatchEvent(new Event('change', { bubbles: true }));
      deploy();
      await waitFor(function () { return inBattle() && /出征中/.test(logText()); });
      out.deployKind = seenDeploy ? seenDeploy.kind : null;
      out.firstDungeonHasNoCorpse = !!seenDeploy && !seenDeploy.deathDrop;

      // 假 Worker 按真 Worker 的口径结算：只有保险格里的背包物品回家。
      var corpseSplit = M.splitOnDeath(workerState);
      sendResult({
        outcome: 'gameOver', loadout: null, kept: corpseSplit.kept,
        lost: corpseSplit.lost.map(function (i) { return { defId: i.defId }; }),
        deathAt: { x: 420, y: 260 },
        deathDropLeft: [],
        lootLog: [], kills: 1, xp: 10, stage: 'arena',
      });
      await returnFromResult();
      await waitFor(function () { return !inBattle() && /遗落/.test(logText()); });
      snap('dungeonDeath');
      var savedEnvelope = Store.lastSaved ? Store.lastSaved() : null;
      out.corpse = {
        keptInsured: (H.getLobbyState().safe || []).length,
        keptBag: H.getLobbyState().bag.length,
        worn: H.getLobbyState().equipped.filter(Boolean).length,
        saved: H.deathDrop && H.deathDrop.items ? H.deathDrop.items.length : 0,
        savedDef: H.deathDrop && H.deathDrop.items[0] ? H.deathDrop.items[0].defId : null,
        kv: savedEnvelope && savedEnvelope.extra && savedEnvelope.extra.deathDrop
          ? savedEnvelope.extra.deathDrop.items.length : 0,
        badge: (document.getElementById('fx-leftovers') || {}).textContent || '',
        log: logText(),
      };
      // 下次进本：遗物跟着 deployment 摆回地图
      deploy();
      await waitFor(function () { return inBattle() && /出征中/.test(logText()); });
      out.corpse.deployed = !!seenDeploy && !!seenDeploy.deathDrop
        && seenDeploy.deathDrop.items.length === 1
        && seenDeploy.deathDrop.items[0].defId === 'longsword'
        && seenDeploy.deathDrop.x === 420 && seenDeploy.deathDrop.y === 260;
      document.getElementById('fx-back').click();
      await waitFor(function () { return !inBattle() && /主动退出|放弃比赛/.test(logText()); });

      // ---- platform lifecycle: real pause/resume over the run channel ----
      var adapter = H.platformAdapter;
      out.platform = { hasAdapter: !!adapter, before: adapter ? adapter.getState().paused : null };
      if (adapter) {
        adapter.pause();
        out.platform.afterPause = adapter.getState().paused;
        await waitFor(function () { return out.platformMessages.indexOf('pause') >= 0; });
        adapter.resume();
        out.platform.afterResume = adapter.getState().paused;
        await waitFor(function () { return out.platformMessages.indexOf('resume') >= 0; });
        out.platform.messages = out.platformMessages.slice();
      }

      // ---- 收藏品卖出（设计 5.1）：金币的唯一来源 ----
      // 塞两件收藏品进仓库（4xxxx 是从 item 表注册过的真实 id）。
      var sellLobby = H.getLobbyState();
      sellLobby.stash.push({ uid: 'coin-probe', defId: '41101', container: 'stash', col: 8, row: 7 });
      sellLobby.stash.push({ uid: 'jade-probe', defId: '41301', container: 'stash', col: 9, row: 7 });
      H.render();
      var goldBefore = H.wallet && Number.isFinite(H.wallet.gold) ? H.wallet.gold : 0;
      var swordsBefore = sellLobby.stash.filter(function (i) { return i.defId === 'longsword'; }).length;
      document.getElementById('sell-quality').value = '暗金';
      document.getElementById('sell-below').click();
      var confirmVisible = document.getElementById('sell-confirm').hidden === false;
      var confirmLead = document.getElementById('sell-confirm-lead').textContent;
      document.getElementById('sell-confirm-ok').click();
      var afterSell = H.getLobbyState();
      out.trade = {
        confirmVisible: confirmVisible,
        confirmLead: confirmLead,
        goldBefore: goldBefore,
        // 价格只由 item.xlsx 定，探针不在脚本里复制第二份数字。
        expectedGold: (H.authoredItems || []).filter(function (t) {
          return t.id === '41101' || t.id === '41301';
        }).reduce(function (n, t) { return n + t.sell_price; }, 0),
        gold: H.wallet ? H.wallet.gold : -1,
        treasuresLeft: afterSell.stash.filter(function (i) { return /^4/.test(i.defId); }).length,
        swordsBefore: swordsBefore,
        swordsKept: afterSell.stash.filter(function (i) { return i.defId === 'longsword'; }).length,
        // 页面级的 say() 写 #status（#fx-log 是壳层的出征日志），别读错元素。
        log: document.getElementById('status').textContent,
      };
      // 等一下存盘跟上：商店买药那几次已经写过钱包（110），只看"有没有字段"
      // 会立刻拿到旧值。等余额与内存一致，才是"这次卖出真的落盘了"。
      await waitFor(function () {
        var env = Store.lastSaved();
        return !!(env && env.extra && env.extra.wallet
          && env.extra.wallet.gold === H.wallet.gold);
      });
      var walletEnv = Store.lastSaved();
      out.trade.kvGold = walletEnv && walletEnv.extra && walletEnv.extra.wallet
        ? walletEnv.extra.wallet.gold : -1;

      // ---- 单件出售 / 穿戴 / 脱下 / 整理 / 批量挪（2026-12-09） ----
      var ex = {};
      var menu = document.getElementById('item-actions');
      var clickAction = function (word) {
        var btns = [].slice.call(menu.querySelectorAll('button'));
        var hit = btns.filter(function (b) { return b.textContent.indexOf(word) >= 0; })[0];
        if (hit) hit.click();
        return !!hit;
      };
      var exLobby = H.getLobbyState();
      exLobby.stash.push({ uid: 'unit-sword', defId: '10001', container: 'stash', col: 0, row: 10 });
      exLobby.stash.push({ uid: 'unit-coin', defId: '41102', container: 'stash', col: 3, row: 10 });
      H.render();
      var goldUnit = H.wallet.gold;
      document.querySelector('#wrap-stash [data-uid="unit-sword"]').click();
      // 10001 是 0 价白武器：仍要弹「出售 0 金」，点了东西消失、金币不变（清仓出口）。
      ex.swordMenu = menu.hidden === false && /出售 0 金/.test(menu.textContent) && /穿戴/.test(menu.textContent);
      ex.swordLabel = menu.textContent;
      clickAction('出售');
      ex.soldSword = H.wallet.gold === goldUnit
        && !H.getLobbyState().stash.some(function (i) { return i.uid === 'unit-sword'; });
      document.querySelector('#wrap-stash [data-uid="unit-coin"]').click();
      ex.collectibleMenu = menu.hidden === false && /出售/.test(menu.textContent)
        && !/穿戴/.test(menu.textContent);
      // 关闭按钮已下线（2026-12-10）：点菜单外的地方收起，夹具走同一条路径。
      document.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      ex.menuClosedByOutside = menu.hidden === true;

      var wearLobby = H.getLobbyState();
      wearLobby.stash.push({ uid: 'wear-ring', defId: '51001', container: 'stash', col: 0, row: 14 });
      H.render();
      document.querySelector('#wrap-stash [data-uid="wear-ring"]').click();
      clickAction('穿戴');
      var worn = H.getLobbyState().equipped;
      ex.equipped = worn.some(function (i) { return i && i.uid === 'wear-ring'; });
      if (ex.equipped) {
        var slotIdx = worn.findIndex(function (i) { return i && i.uid === 'wear-ring'; });
        document.querySelector('.equip-slot[data-slot="' + slotIdx + '"]').click();
        ex.unequipMenu = menu.hidden === false && /脱下/.test(menu.textContent);
        clickAction('脱下');
        ex.unequippedToStash = !H.getLobbyState().equipped[slotIdx]
          && H.getLobbyState().stash.some(function (i) { return i.uid === 'wear-ring'; });
      }

      var beforeSort = H.getLobbyState().stash.length;
      document.getElementById('stash-sort').click();
      var afterSort = H.getLobbyState().stash;
      var cells = {}; var overlap = false;
      afterSort.forEach(function (it) {
        M.coveredCells(it).forEach(function (c) {
          var k = c.col + ',' + c.row;
          if (cells[k]) overlap = true;
          cells[k] = true;
        });
      });
      ex.sortKept = afterSort.length === beforeSort && !overlap;

      var bagLobby = H.getLobbyState();
      bagLobby.bag.push({ uid: 'bag-probe', defId: '41103', container: 'bag', col: 0, row: 0 });
      H.render();
      document.getElementById('bag-to-stash').click();
      ex.bagMoved = H.getLobbyState().stash.some(function (i) { return i.uid === 'bag-probe'; })
        && !H.getLobbyState().bag.some(function (i) { return i.uid === 'bag-probe'; });

      // ---- 补给也能单件出售（2026-12-10）：弓箭（弹药）/ 红药 / 维修锉刀 ----
      // 背包放一叠弓箭（按件数结算），仓库放红药与锉刀；两个容器都要弹「出售」。
      ex.supply = [];
      [
        { uid: 'supply-arrow', defId: '30001', container: 'bag', count: 5 },
        { uid: 'supply-potion', defId: '30002', container: 'stash' },
        { uid: 'supply-file', defId: '30012', container: 'stash' },
      ].forEach(function (s) {
        var lobby = H.getLobbyState();
        var spot = M.findFirstFit(lobby, s.defId, undefined, [s.container]);
        var entry = { uid: s.uid, placed: !!spot, menu: false, noWear: false,
          clicked: false, gold: 0, want: 0, removed: false };
        if (spot) {
          var placed = { uid: s.uid, defId: s.defId, container: s.container,
            col: spot.col, row: spot.row };
          if (s.count) placed.count = s.count;
          lobby[s.container].push(placed);
          H.render();
          var node = document.querySelector('#wrap-' + s.container + ' [data-uid="' + s.uid + '"]');
          if (node) node.click();
          entry.menu = menu.hidden === false && /出售/.test(menu.textContent);
          entry.noWear = !/穿戴/.test(menu.textContent);
          entry.label = menu.textContent;
          var goldBefore = H.wallet.gold;
          entry.want = window.MetaTrade.unitPriceOf(H.authoredItems, s.defId) * (s.count || 1);
          entry.clicked = clickAction('出售');
          entry.gold = H.wallet.gold - goldBefore;
          entry.removed = !H.getLobbyState()[s.container]
            .some(function (i) { return i.uid === s.uid; });
          document.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        }
        ex.supply.push(entry);
      });
      out.tradeExtra = ex;

      // ---- 词条信息卡（设计 7.1）：词条在实例上，格子上悬停就能读到 ----
      var tipLobby = H.getLobbyState();
      var tipSword = tipLobby.stash.filter(function (i) { return i.defId === 'longsword'; })[0];
      out.affixTip = { found: !!tipSword };
      if (tipSword) {
        tipSword.affixes = [{ id: 'attr_strength_blue', stat: 'attr_strength', value: 4 }];
        H.render();
        var tipNode = document.querySelector('[data-tip-uid="' + tipSword.uid + '"]');
        var tipBox = document.getElementById('fx-item-tip');
        if (tipNode && tipBox) {
          var box = tipNode.getBoundingClientRect();
          tipNode.dispatchEvent(new MouseEvent('mousemove', {
            bubbles: true,
            clientX: box.left + box.width / 2,
            clientY: box.top + box.height / 2,
          }));
          var affixEl = tipBox.querySelector('.tip-affix');
          out.affixTip.visible = tipBox.hidden === false;
          out.affixTip.text = affixEl ? affixEl.textContent : '';
          document.body.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 2, clientY: 2 }));
          out.affixTip.hiddenAfterLeave = tipBox.hidden === true;
        }
      }

      // ---- 护甲与法杖：equip 落到对应装备槽、暗金法杖带独立介绍 ----
      var ringDef = M.itemDef('51001');
      var neckDef = M.itemDef('52001');
      var staffDef = M.itemDef('60006');
      out.gearDef = {
        ringEquip: ringDef.equip, ringArt: ringDef.art,
        neckEquip: neckDef.equip, staffEquip: staffDef.equip,
        staffLore: staffDef.lore || '',
      };

      // ---- 收藏品：公共属性来自 item.xlsx，暗金另有独立介绍 ----
      var bigDef = M.itemDef('47601');
      out.treasureDef = {
        cols: bigDef.cols, rows: bigDef.rows,
        desc: bigDef.desc || '', lore: bigDef.lore || '',
      };
      var loreLobby = H.getLobbyState();
      var spot = M.findFirstFit(loreLobby, '41601', undefined, ['stash']);
      out.treasureTip = { found: !!spot };
      if (spot) {
        loreLobby.stash.push({
          uid: 'lore-probe', defId: '41601', container: 'stash', col: spot.col, row: spot.row,
        });
        H.render();
        var loreNode = document.querySelector('[data-tip-uid="lore-probe"]');
        var loreBox = document.getElementById('fx-item-tip');
        if (loreNode && loreBox) {
          var lb = loreNode.getBoundingClientRect();
          loreNode.dispatchEvent(new MouseEvent('mousemove', {
            bubbles: true, clientX: lb.left + lb.width / 2, clientY: lb.top + lb.height / 2,
          }));
          out.treasureTip.visible = loreBox.hidden === false;
          out.treasureTip.desc = (loreBox.querySelector('.tip-desc') || {}).textContent || '';
          out.treasureTip.lore = (loreBox.querySelector('.tip-lore') || {}).textContent || '';
          document.body.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 2, clientY: 2 }));
        }
      }

      // ---- 多仓库（2026-12-06）：默认 1 号、弹框付费解锁、切页、跨页卖出 ----
      // 放在最后一段，避免动到前面那些依赖金币 / 仓库格子的探针。
      var sp = H.getLobbyState();
      var tabs = document.querySelectorAll('.stash-tab');
      var ST = window.MetaStash;
      out.stashPages = {
        count: tabs.length,
        firstActive: tabs[0].classList.contains('active'),
        restLocked: tabs[1].classList.contains('locked') && tabs[2].classList.contains('locked'),
        unlocked: M.unlockedStashesOf(sp), active: M.activeStashOf(sp),
        pages: (sp.stashes || []).length,
        alias: sp.stash === sp.stashes[M.activeStashOf(sp)],
        price2: ST.unlockPrice(H.stash, 2), price3: ST.unlockPrice(H.stash, 3),
      };
      var goldBefore = H.wallet.gold;
      tabs[1].click();
      out.stashPages.dialogShown = !document.getElementById('stash-unlock').hidden;
      out.stashPages.okDisabled = document.getElementById('stash-unlock-ok').disabled;
      out.stashPages.dialogText = document.getElementById('stash-unlock-lead').textContent;
      document.getElementById('stash-unlock-cancel').click();
      out.stashPages.cancelled = document.getElementById('stash-unlock').hidden
        && M.unlockedStashesOf(sp) === 1 && H.wallet.gold === goldBefore;
      // 3 号不能跳级：钱够也不能越过 2 号，且不扣钱。
      H.wallet.gold = 1000000;
      tabs[2].click();
      document.getElementById('stash-unlock-ok').click();
      out.stashPages.noSkip = M.unlockedStashesOf(sp) === 1 && H.wallet.gold === 1000000
        && document.getElementById('stash-unlock').hidden;
      // 2 号正常解锁并自动切过去。
      tabs[1].click();
      document.getElementById('stash-unlock-ok').click();
      out.stashPages.unlocked2 = M.unlockedStashesOf(sp) === 2 && M.activeStashOf(sp) === 1
        && H.wallet.gold === 1000000 - out.stashPages.price2
        && tabs[1].classList.contains('active')
        && document.getElementById('stash-title').textContent === '2 号仓库';
      sp.stash.push({ uid: 'stash-page-probe', defId: '41101', container: 'stash', col: 0, row: 0 });
      H.render();
      var probe = function () {
        return document.querySelectorAll('#wrap-stash [data-uid="stash-page-probe"]').length;
      };
      out.stashPages.onPage2 = probe() === 1;
      tabs[0].click();
      out.stashPages.page1Empty = probe() === 0 && M.activeStashOf(sp) === 0
        && sp.stash === sp.stashes[0] && sp.stashes[1].length === 1;
      // 一键卖出只作用于当前页：站在 1 号仓库时，2 号仓库的探针必须还在。
      var goldPreSell = H.wallet.gold;
      document.getElementById('sell-quality').value = '暗金';
      document.getElementById('sell-below').click();
      document.getElementById('sell-confirm-ok').click();
      out.stashPages.currentPageOnly = sp.stashes[1].filter(function (i) {
        return i.uid === 'stash-page-probe';
      }).length === 1 && H.wallet.gold >= goldPreSell;
      // 存档往返：深拷贝会断开别名，读档 normalize 后必须重新绑到当前页。
      var env = A.encodeSave(sp);
      var restored = A.decodeSave(env, function () { return M.createInventoryState(0); }, M.EQUIP_SLOTS.length);
      M.normalizeContainers(restored);
      out.stashPages.saveRoundTrip = restored.stash === restored.stashes[M.activeStashOf(restored)]
        && M.unlockedStashesOf(restored) === 2 && M.activeStashOf(restored) === 0;

      // ---- 自动旋转（2026-12-10）：4×2 孙子兵法真的拖进 2×4 保险格 ----
      // 放在最后一段：解锁规格 / 加探针物品都会动到状态，不能插在前面的探针之间。
      var rl = H.getLobbyState();
      rl.safe.length = 0; // 前面「药拖进保险格」的探针还占着 (0,0)，先清干净
      M.unlockSafe(rl, { cols: 4, rows: 2 });
      M.selectSafe(rl, { cols: 4, rows: 2 });
      M.addToBag(rl, 'rot-probe', '46602'); // 孙子兵法 = 2 列 4 行
      H.render();
      var rotNode = document.querySelector('#wrap-bag [data-uid="rot-probe"]');
      var rotWrap = document.getElementById('wrap-safe');
      var rotGrid = document.getElementById('grid-safe');
      var rotPreview = document.getElementById('preview-safe');
      out.rotation = { found: !!rotNode };
      if (rotNode && rotWrap && rotGrid && rotPreview) {
        var rdt = new DataTransfer();
        var rfire = function (target, type, x, y) {
          target.dispatchEvent(new DragEvent(type, {
            bubbles: true, cancelable: true, dataTransfer: rdt, clientX: x, clientY: y,
          }));
        };
        var rr = rotNode.getBoundingClientRect();
        var rg = rotGrid.getBoundingClientRect();
        rfire(rotNode, 'dragstart', rr.left + 4, rr.top + 4);
        // 起拖时悬浮图标还是物品自己的竖版 2 列 4 行。
        var ghostAtStart = document.querySelector('.fx-drag-ghost');
        out.rotation.ghostStart = ghostAtStart ? {
          rotated: ghostAtStart.dataset.rotated, cols: ghostAtStart.dataset.cols,
          rows: ghostAtStart.dataset.rows,
        } : null;
        // 保险格只有 2 行，壳层缩放后一格可能不到 20px：必须落在 (0,0) 格，
        // 20px 偏移会掉到第 2 行，让两个朝向都越界。
        rfire(rotWrap, 'dragover', rg.left + 5, rg.top + 5);
        var ghost = document.querySelector('.fx-drag-ghost');
        var ghostArt = ghost && ghost.querySelector('canvas.art');
        out.rotation.ghost = ghost ? {
          rotated: ghost.dataset.rotated, cols: ghost.dataset.cols, rows: ghost.dataset.rows,
          artW: ghostArt ? parseFloat(ghostArt.style.width) : 0,
          artH: ghostArt ? parseFloat(ghostArt.style.height) : 0,
          // 图标边界要压在落点预览上，且层级压住 #fx-shell（否则整张图被壳层盖住）。
          aligned: (function () {
            var b = ghost.getBoundingClientRect();
            return Math.abs(b.left - rg.left) < 1.5 && Math.abs(b.top - rg.top) < 1.5;
          })(),
          aboveShell: Number(getComputedStyle(ghost).zIndex)
            > Number(getComputedStyle(document.getElementById('fx-shell')).zIndex),
        } : null;
        out.rotation.previewW = parseFloat(rotPreview.style.width);
        out.rotation.previewH = parseFloat(rotPreview.style.height);
        out.rotation.previewBad = rotPreview.classList.contains('bad');
        rfire(rotWrap, 'drop', rg.left + 5, rg.top + 5);
        rfire(rotNode, 'dragend', rg.left + 5, rg.top + 5);
        H.render();
        var kept = rl.safe.filter(function (i) { return i.uid === 'rot-probe'; })[0];
        var drawn = document.querySelector('#wrap-safe [data-uid="rot-probe"]');
        var art = drawn && drawn.querySelector('canvas.art');
        out.rotation.rotated = !!kept && kept.rotated === true;
        out.rotation.footprint = kept ? M.footprintOf(kept) : null;
        out.rotation.covered = kept ? M.coveredCells(kept).length : 0;
        out.rotation.cells = document.querySelectorAll('#grid-safe .cell').length;
        out.rotation.bagEmpty = !rl.bag.some(function (i) { return i.uid === 'rot-probe'; });
        out.rotation.nodeW = drawn ? drawn.offsetWidth : 0;
        out.rotation.nodeH = drawn ? drawn.offsetHeight : 0;
        out.rotation.artW = art ? parseFloat(art.style.width) : 0;
        out.rotation.artH = art ? parseFloat(art.style.height) : 0;
        out.rotation.tipRotated = drawn ? drawn.dataset.tipRotated : '';
        out.rotation.ghostGone = !document.querySelector('.fx-drag-ghost');
        // 信息卡的体积图也按旋转后的 4 列 2 行画。
        if (drawn) {
          var dr = drawn.getBoundingClientRect();
          drawn.dispatchEvent(new MouseEvent('mousemove', {
            bubbles: true, clientX: dr.left + dr.width / 2, clientY: dr.top + dr.height / 2,
          }));
          var tipBox = document.getElementById('fx-item-tip');
          out.rotation.tipCells = tipBox ? tipBox.querySelectorAll('.tip-grid i').length : 0;
          document.body.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 2, clientY: 2 }));
        }
        // 从 4 行高的书**底端**那一格起拖：抓取格要跟着 90° 旋转一起映射，
        // 否则光标落在保险格第 1 行时两个朝向的锚点都会跑到网格外面。
        rl.safe.length = 0;
        M.addToBag(rl, 'rot-probe2', '46602');
        H.render();
        var bottomNode = document.querySelector('#wrap-bag [data-uid="rot-probe2"]');
        if (bottomNode) {
          var br = bottomNode.getBoundingClientRect();
          var bdt = new DataTransfer();
          var bfire = function (target, type, x, y) {
            target.dispatchEvent(new DragEvent(type, {
              bubbles: true, cancelable: true, dataTransfer: bdt, clientX: x, clientY: y,
            }));
          };
          bfire(bottomNode, 'dragstart', br.left + 4, br.bottom - 5);
          bfire(rotWrap, 'dragover', rg.left + 5, rg.top + 5);
          var bottomPreview = {
            w: parseFloat(rotPreview.style.width), h: parseFloat(rotPreview.style.height),
            bad: rotPreview.classList.contains('bad'),
          };
          bfire(rotWrap, 'drop', rg.left + 5, rg.top + 5);
          bfire(bottomNode, 'dragend', rg.left + 5, rg.top + 5);
          var bottomKept = rl.safe.filter(function (i) { return i.uid === 'rot-probe2'; })[0];
          out.rotation.bottomGrab = {
            rotated: !!bottomKept && bottomKept.rotated === true,
            preview: bottomPreview,
          };
        }
      }

      out.ok = true;
    } catch (err) {
      out.error = String(err && err.stack || err);
    }
    // Let in-flight BroadcastChannel messages land before publishing.
    // --dump-dom snapshots the page as soon as it goes idle, so a message that
    // was posted but not yet delivered would be missing from the report --
    // which showed up as random one-assertion failures (abort / runCommand).
    for (var settleTurn = 0; settleTurn < 20; settleTurn += 1) {
      await new Promise(function (resolve) { setTimeout(resolve, 10); });
    }
    publish();
  })();
})();
</script>
`;

// 最小骨架页在 artifacts/verify/ 下用 file:// 打开；壳层全部外置脚本是相对
// assets/ 路径，必须在该目录各放一份，否则浏览器取不到（--allow-file-access-from-files 已开）。
const emit = spawnSync(process.execPath, [
  path.join(root, 'scripts/inject-shell.mjs'), '--emit-assets', outDir,
], { encoding: 'utf8' });
if (emit.status !== 0) {
  console.error('[FAIL] external shell assets emit failed:', emit.stderr || emit.stdout);
  process.exit(1);
}

// 夹具适配：产物用「load 后动态链式注入」，而这个最小骨架页的 SELFTEST 是紧跟
// shellBlock 的同步脚本。把引导脚本里的 files 清单按原顺序还原成同步内联 <script>，
// 让 SELFTEST 仍在壳层就绪之后执行；断言、判据、步骤数一律不变。
// 动态注入本身由真实浏览器探针与造化 17 项自动校验覆盖，不在这个夹具里验。
const loaderAt = shellBlock.indexOf('<script>(function () {\n  // 动态注入');
let shellBlockForTest = shellBlock;
if (loaderAt >= 0) {
  const loaderEnd = shellBlock.indexOf('</script>', loaderAt) + '</script>'.length;
  const loader = shellBlock.slice(loaderAt, loaderEnd);
  const files = JSON.parse(loader.match(/var files = (\[[^\]]+\]);/)[1]);
  const inline = files.map(function (rel) {
    return '<script>' + fs.readFileSync(path.join(outDir, rel), 'utf8') + '</script>';
  }).join('\n');
  shellBlockForTest = shellBlock.slice(0, loaderAt) + inline + shellBlock.slice(loaderEnd);
}

const testPage = path.join(outDir, 'shell-selftest.html');
fs.writeFileSync(testPage, `<!doctype html>
<html><head><meta charset="utf-8"><title>ForgeAX shell self-test</title></head>
<body>
<canvas id="app" width="64" height="64"></canvas>
${EARLY}
${shellBlockForTest}
${SELFTEST}
</body></html>
`, 'utf8');

const profile = path.join(outDir, 'shell-chrome-' + process.pid);
const run = spawnSync(chrome, [
  '--headless=new', '--disable-gpu', '--no-sandbox',
  // 40 s of virtual time: the page now runs SIX deploys (cleared / gameOver /
  // abort / timedOut / dungeon death / dungeon corpse) plus the bag, star-map
  // and cursor checks. 25 s started racing the budget again (the run reported
  // `PENDING`, i.e. the page never published), which reads as a random failure.
  '--allow-file-access-from-files', '--virtual-time-budget=40000',
  '--user-data-dir=' + profile,
  '--dump-dom', 'file:///' + testPage.replace(/\\/g, '/'),
], { encoding: 'utf8', maxBuffer: 24 * 1024 * 1024, timeout: 90000 });
if (run.error) throw run.error;
fs.writeFileSync(path.join(outDir, 'shell-selftest-dom.html'), run.stdout || '', 'utf8');

const decode = (s) => s
  .replace(/&quot;/g, '"').replace(/&amp;/g, '&')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'");
const match = (run.stdout || '').match(/<div id="selftest-result">([^<]*)<\/div>/);
if (!match) {
  console.error('[FAIL] shell self-test did not run (no #selftest-result)');
  process.exit(1);
}
let result;
try { result = JSON.parse(decode(match[1])); }
catch (e) {
  console.error('[FAIL] cannot parse result:', match[1].slice(0, 400));
  process.exit(1);
}
if (result.earlyErrors && result.earlyErrors.length) {
  console.error('[FAIL] early page errors:', JSON.stringify(result.earlyErrors));
}
if (!result.ok) {
  console.error('[FAIL] self-test threw:', result.error);
  console.error('steps:', JSON.stringify(result.steps, null, 2));
  process.exit(1);
}

const S = result.steps;
const d = result.deployment || {};
const checks = [
  ['the local login/registration overlay is gone',
    result.store.noLoginOverlay === true, result.store],
  ['deploy no longer requires a local login',
    result.store.deployNeedsNoLogin === true, result.store],
  ['without a platform host there is no local save and no writes',
    result.store.noLocalSave === true, result.store],
  ['every render writes one versioned KV envelope',
    result.store.kvEnvelope === true, result.store],
  ['a corrupt or future-version save falls back without throwing',
    result.store.corruptFallback === true, result.store],
  ['mountPlatform switches to the platform identity and loads its blob',
    result.store.mountPlatform === true, result.store],
  ['platform saves go through one key as a pure-JSON blob',
    result.store.platformKvWrite === true, result.store],
  ['B opens the in-run bag overlay during battle',
    result.bag.openedByKey === true && result.bag.panelVisible === true, result.bag],
  ['the bag does not leave or freeze the battle',
    result.bag.stillInBattle === true && result.bag.noNewLock === true, result.bag],
  ['the stash is hidden during a run',
    result.bag.stashHidden === true, result.bag],
  ['ESC closes the in-run bag', result.bag.closedByEsc === true, result.bag],
  ['the in-run UI sends an active-slot command instead of editing state',
    !!result.run.uiCommand && result.run.uiCommand.action === 'active'
      && result.run.uiCommand.slot === 1, result.run],
  ['a Worker snapshot refreshes the read-only character panel',
    result.run.snapshotAfterCommand === true && result.run.panelIsReadOnlyCopy === true,
    result.run],
  ['in-run loot is mirrored into the character panel weapon slot',
    result.run.lootShown === true && result.run.filledSlots === 2, result.run],
  ['Worker-side bag loot shows up in the in-run bag',
    result.run.bagLootShown === true, result.run],
  ['in-run snapshots are NEVER written to the platform KV',
    result.run.noKvWrites === true && result.deployWrites >= 1,
    { noKvWrites: result.run.noKvWrites, deployWrites: result.deployWrites }],
  ['authored item catalog registered in the shell',
    result.authoredRegistered === true, result.authoredRegistered],
  ['bag 8x6 = 48 cells, stash 16x30 = 480 cells',
    result.gridCells.bag === 48 && result.gridCells.stash === 480, result.gridCells],
  ['三个仓库图标：默认只解锁并选中 1 号，三页状态与价格都由表注入',
    result.stashPages.count === 3 && result.stashPages.firstActive === true
      && result.stashPages.restLocked === true && result.stashPages.unlocked === 1
      && result.stashPages.active === 0 && result.stashPages.pages === 3
      && result.stashPages.alias === true
      && result.stashPages.price2 === 100000 && result.stashPages.price3 === 500000,
    result.stashPages],
  ['未解锁图标弹框、金币不足禁用确认，取消不留痕',
    result.stashPages.dialogShown === true && result.stashPages.okDisabled === true
      && /100000/.test(result.stashPages.dialogText) && result.stashPages.cancelled === true,
    result.stashPages],
  ['3 号仓库不能跳级解锁，钱够也不扣',
    result.stashPages.noSkip === true, result.stashPages],
  ['解锁 2 号按表价 100000 扣钱并自动切页；两页互不串货，切页重绑引用',
    result.stashPages.unlocked2 === true && result.stashPages.onPage2 === true
      && result.stashPages.page1Empty === true, result.stashPages],
  ['一键卖出只作用于当前仓库页，存档往返后别名与解锁数都对',
    result.stashPages.currentPageOnly === true && result.stashPages.saveRoundTrip === true,
    result.stashPages],
  ['保险格是独立面板（2 格 + 说明），背包里没有"保险标记"',
    result.gridCells.safe === 2 && result.gridCells.safePanel === true
      && result.gridCells.note === true && result.gridCells.insuredInBag === 0, result.gridCells],
  ['把背包里的药拖进保险格面板：物品从 bag 移到 safe，不占背包格',
    !!result.safeDrag && result.safeDrag.safe === 1 && result.safeDrag.bag === 0
      && result.safeDrag.def === '30002', result.safeDrag],
  ['关卡类型可选（主线 / 副本 / 搜打撤），出征按选中的类型发',
    result.kind.exists === true && result.kind.initial === 'pvpve'
      && result.kind.options.join(',') === 'pvpve,dungeon,story'
      && result.deployKind === 'dungeon', result.kind],
  ['ten equipment slots', result.equipSlots === 10, result.equipSlots],
  ['shell and meta UI share ONE LOBBY state object',
    result.sharedState === true, result.sharedState],
  ['a weapon can be equipped before deploy',
    result.equipped === true && S.beforeDeploy.weapon0 === 'longsword', S.beforeDeploy],
  ['deploy sends seed + kind + the whole loadout; the monster-count UI is gone',
    result.noMonsterInput === true
      && Object.keys(d).sort().join(',') === 'kind,loadout,seed,stars'
      && typeof d.seed === 'number'
      && d.kind === 'pvpve', d],
  ['the loadout carries the brought-in weapon and all ten slots',
    result.deployLoadout === true, result.deployLoadout],
  ['deploy EMPTIES the lobby bag + equipment, stash untouched',
    result.lobbyCleared === true && S.deployed.lobbyBag === 0
      && S.deployed.lobbyWorn === 0 && S.deployed.lobbyStash === 3, S.deployed],
  ['the run holds a DIFFERENT state object from the lobby',
    result.differentStates === true && S.deployed.isRun === true, result.differentStates],
  ['主界面只有关卡卡片：仓库/星图/商店默认收起，select 藏起来但仍在',
    result.view.mainVisible === true && result.view.stashHidden === true
      && result.view.starHidden === true && result.view.shopHidden === true
      && result.view.kindSelectHidden === true && result.view.cards === 3,
    result.view],
  ['卡片切关卡走隐藏 select + change，死亡规则说明跟着变',
    result.view.cardPick === 'dungeon' && result.view.cardDesc === true, result.view],
  ['点「仓库」只展开配装面板，点「星图」只展开星图',
    result.view.stashOpen === true && result.star.openedByButton === true,
    { view: result.view, star: result.star }],
  ['GD 式画布星图：42 星座 / 168 节点 / canvas 画线（DOM 无 svg line）',
    result.star.panelVisible === true && result.star.nodes >= 168
      && result.star.constellations >= 42 && result.star.noLines === 0
      && result.star.canvas === 1 && result.star.mapPosition === 'relative', result.star],
  ['点满星座才给亲和：亲和不足点不动、星座内要顺序、点数不足也点不动',
    result.star.picked === true && result.star.affinityAres === 3
      && result.star.blockedByAffinity === true && result.star.orderBlocked === true
      && result.star.budgetBlocked === true, result.star],
  ['免费洗点：点数退回，亲和归零',
    result.star.respec === true && result.star.affinityAfterRespec === 0, result.star],
  ['局内背包开着连按 1/2，面板不会「空一下」（每步背包与槽位都还在）',
    // 切槽本身由 Engine Worker 处理（页面不再重复发命令），假 Worker 这里不模拟键盘；
    // 这条只守「快照/重绘不会把道具清空」，真实的切槽由 playthrough 的 1/2 步骤覆盖。
    Array.isArray(result.switchSpam) && result.switchSpam.length === 8
      && result.switchSpam.every(function (s) {
        return s.bag > 0 && s.domBag > 0 && s.worn > 0 && s.domWorn > 0
          && s.domBag === s.bag && s.domWorn === s.worn;
      }),
    result.switchSpam],
  ['商店：点按钮展开 / 再点收起，金币够才买得到，药按瓶合堆（2 红 = 1 格、3 蓝 = 1 格）',
    result.shop.panelOpen === true && result.shop.toggleBack === true && result.shop.offers >= 5
      && result.shop.initialGold === 500
      && result.shop.poorRefused === true && result.shop.before === 0
      && result.shop.redCells === 1 && result.shop.after === 2
      && result.shop.red === 2 && result.shop.blue === 3
      && result.shop.goldAfterBuy === 19860, result.shop],
  ['商店：解锁 2×2 后到保险格面板选中，网格变 4 格；背包扩到 10×6；3×3 买不起时禁用',
    result.shop.safeBefore === 2 && result.shop.safeCellsAfterBuy === 2
      && result.shop.safeCells === 4 && result.shop.safeCols === 2
      && result.shop.safeRows === 2 && result.shop.unlocked === 2
      && result.shop.bagCells === 60 && result.shop.safeGold === 6860
      && result.shop.safe33Enabled === false
      && /金币不足/.test(result.shop.safe33Label || ''), result.shop],
  ['工坊页签 / 面板已下线，点击物品菜单不再有「关闭」按钮',
    result.workshop.noToggle === true && result.workshop.noPanel === true
      && result.workshop.noClose === true, result.workshop],
  ['仓库点击耐久不满装备：菜单显示「修理 1000 金」，成交补满到 160 且不扣上限',
    result.workshop.menuOpen === true
      && result.workshop.labels.some(function (t) { return /^出售/.test(t); })
      && result.workshop.repairLabel === '修理 1000 金'
      && result.workshop.repaired.durability === 160
      && result.workshop.repaired.durabilityMax === undefined
      && result.workshop.repaired.repairs === 1
      && result.workshop.repaired.gold === 4000
      && result.workshop.repaired.col === 8 && result.workshop.repaired.row === 0
      && result.workshop.repairGone === true, result.workshop],
  ['当前武器槽再点一次不给「设为当前武器」，另一武器槽仍可切换',
    result.workshop.activeSlotLabels.indexOf('设为当前武器') < 0
      && result.workshop.inactiveSlotLabels.indexOf('设为当前武器') >= 0, result.workshop],
  ['一件修复装备：二次确认 1500 金，取消不动钱，确认后两件已穿戴全修满',
    result.workshop.allDisabled === false
      && result.workshop.confirmOpen === true
      && /需要花费 1500 金币修复已穿戴道具/.test(result.workshop.confirmLead || '')
      && result.workshop.cancelClosed === true
      && result.workshop.goldAfterCancel === 4000
      && result.workshop.all.d0 === 160 && result.workshop.all.d1 === 160
      && result.workshop.all.repairs0 === 1 && result.workshop.all.repairs1 === 1
      && result.workshop.all.gold === 2500
      && result.workshop.all.confirmClosed === true, result.workshop],
  ['出征把星图技能与乘区快照给 Worker，局内星图面板隐藏',
    !!d.stars && d.stars.skills.indexOf('ember_bolt') >= 0
      && d.stars.nodes.indexOf('ares_base_n4') >= 0
      && result.star.hiddenInBattle === true, result.star],
  ['结算把本局经验换成等级，并记下主线首通',
    result.star.levelAfterRun > result.star.levelBeforeRun
      && result.star.clearedOnce === true, result.star],
  ['deploy keeps the brought-in weapon visible in the run panel',
    S.deployed.weapon0 === 'longsword' && S.deployed.stash === 0, S.deployed],
  ['deploy switches the page into battle mode',
    S.deployed.inBattle === true && /战斗/.test(S.deployed.phase), S.deployed],
  ['cleared brings the WHOLE run state home (worn + bag loot + potions)',
    // 堆叠之后：2 瓶红 + 3 瓶蓝 = 2 格；再加 1 件战利品 = 3 格 / 6 件。
    S.cleared.weapon0 === 'longsword' && S.cleared.weapon1 === '10006'
      && S.cleared.bagDefs.indexOf('20006') >= 0
      && S.cleared.bagDefs.filter(function (d) { return d === '30003'; }).length === 1
      && S.cleared.bagDefs.length === 3 && S.cleared.bagTotal === 6
      && S.cleared.lobbyBag === 3 && S.cleared.lobbyWorn === 2, S.cleared],
  ['cleared leaves the stash intact and exits the run view',
    S.cleared.stash === 3 && S.cleared.lobbyStash === 3
      && S.cleared.isRun === false, S.cleared],
  ['cleared leaves battle mode and reports the outcome',
    S.cleared.inBattle === false && /通关/.test(S.cleared.log), S.cleared.log],
  ['a second deploy empties the lobby again',
    S.secondDeploy.lobbyBag === 0 && S.secondDeploy.lobbyWorn === 0
      && S.secondDeploy.lobbyStash === 3, S.secondDeploy],
  ['阵亡时自动拾取的药不会被保险格救走（2026-11-15 用户实测的问题）',
    // 补给 / 拾取的药落在保险格以外，所以整份都该丢；日志里也不能出现「保险格保住」。
    S.gameOver.bag === 0 && S.gameOver.worn === 0 && S.gameOver.weapon0 === null
      && S.gameOver.isRun === false && !/保险格保住/.test(S.gameOver.log),
    S.gameOver],
  ['阵亡保住了仓库，并如实说明这一局什么都没保住',
    S.gameOver.lobbyStash === 3 && /阵亡/.test(S.gameOver.log), S.gameOver.log],
  ['拖进保险格的物品是阵亡后唯一被保住的东西',
    S.insuredReady.lobbyBag === 0 && S.insuredReady.safe === 1
      && S.insuredReady.safeDefs[0] === '30002', S.insuredReady],
  ['副本阵亡：保险格回家，遗物进存档并提示待捡回',
    result.corpse.keptInsured === 1 && result.corpse.keptBag === 0 && result.corpse.worn === 0
      && result.corpse.saved === 1 && result.corpse.savedDef === 'longsword'
      && result.corpse.kv === 1 && /遗物 1 件/.test(result.corpse.badge)
      && /遗落在副本/.test(result.corpse.log), result.corpse],
  ['第一次进副本时遗物槽是空的，下一次才把遗物摆回死亡地点',
    result.firstDungeonHasNoCorpse === true && result.corpse.deployed === true, result.corpse],
  ['running out of time without extracting loses the run and says so',
    // 那 1 件在**保险格容器**里（不是背包）：超时与战死同罚，保险格照旧生效。
    S.timedOut.isRun === false && S.timedOut.bag === 0 && S.timedOut.safe === 1
      && S.timedOut.worn === 0 && /超时未撤离/.test(S.timedOut.log), S.timedOut],
  ['放弃比赛只发一条 giveUp 输入，并立刻结算离开战斗',
    result.abortAfterReturn === 1 && S.aborted.lobbyBag === 0
      && S.aborted.lobbyWorn === 0 && S.aborted.lobbyStash === 3
      && /主动退出|放弃比赛/.test(S.aborted.log), S.aborted],
  ['returning to meta keeps the inventory usable',
    S.aborted.inBattle === false && S.aborted.isRun === false, S.aborted],
  ['platform lifecycle adapter flips paused and stays registered',
    result.platform.hasAdapter === true && result.platform.before === false
      && result.platform.afterPause === true && result.platform.afterResume === false,
    result.platform],
  ['pause/resume are forwarded to the Engine Worker over the run channel',
    !!result.platform.messages && result.platform.messages.indexOf('pause') >= 0
      && result.platform.messages.indexOf('resume') >= 0,
    result.platform.messages],
  ['a hovered enemy turns the page cursor into a sword (hotspot on the tip)',
    result.cursor.sword === true && result.cursor.hotspot === true, result.cursor],
  ['the cursor goes back to the platform default when nothing is hovered',
    result.cursor.reset === true, result.cursor],
  ['一键卖出低于暗金品质的收藏品：先二次确认，收藏品消失、武器一件不动、日志报数',
    // 金币起点不再是 0（起始金币 + 商店花掉一部分），所以按增量断言。
    result.trade.confirmVisible === true
      && /一键卖出低于暗金品质的收藏品/.test(result.trade.confirmLead)
      && /是否确认/.test(result.trade.confirmLead)
      && result.trade.goldBefore >= 0 && result.trade.expectedGold > 0
      && result.trade.gold === result.trade.goldBefore + result.trade.expectedGold
      && result.trade.treasuresLeft === 0
      && result.trade.swordsKept === result.trade.swordsBefore
      && /卖出 2 件收藏品/.test(result.trade.log), result.trade],
  ['金币随存档落盘（extra.wallet），不只是内存里的数字',
    result.trade.kvGold === result.trade.gold, result.trade],
  ['点击 0 价白武器弹出售 0 金/穿戴、0 金成交清掉物品，收藏品只弹出售',
    !!result.tradeExtra && result.tradeExtra.swordMenu === true
      && result.tradeExtra.collectibleMenu === true && result.tradeExtra.soldSword === true
      && result.tradeExtra.menuClosedByOutside === true,
    result.tradeExtra],
  ['点击弓箭/药水/锉刀弹出售，按叠内件数换钱且物品消失',
    !!result.tradeExtra && Array.isArray(result.tradeExtra.supply)
      && result.tradeExtra.supply.length === 3
      && result.tradeExtra.supply.every(function (s) {
        return s.placed === true && s.menu === true && s.noWear === true
          && s.clicked === true && s.want > 0 && s.gold === s.want && s.removed === true;
      }),
    result.tradeExtra && result.tradeExtra.supply],
  ['点击已穿戴物品弹脱下，默认脱进当前仓库',
    !!result.tradeExtra && result.tradeExtra.equipped === true
      && result.tradeExtra.unequipMenu === true && result.tradeExtra.unequippedToStash === true,
    result.tradeExtra],
  ['整理仓库不丢件不重叠，背包全部挪到仓库真的搬走',
    !!result.tradeExtra && result.tradeExtra.sortKept === true && result.tradeExtra.bagMoved === true,
    result.tradeExtra],
  ['信息卡列出实例上的词条（词条属于实例，不属于 defId）',
    result.affixTip.found === true && result.affixTip.visible === true
      && /\+4 力量/.test(result.affixTip.text) && !/力量·蓝/.test(result.affixTip.text)
      && result.affixTip.hiddenAfterLeave === true, result.affixTip],
  ['收藏品的占格与介绍由 item.xlsx 注入，大件不再是 1x1',
    result.treasureDef.cols === 3 && result.treasureDef.rows === 4
      && /万物之前那枚卵/.test(result.treasureDef.desc)
      && result.treasureDef.lore.length > 0, result.treasureDef],
  ['暗金收藏品的介绍与独立介绍都出现在信息卡上',
    result.treasureTip.found === true && result.treasureTip.visible === true
      && /夜女神/.test(result.treasureTip.desc)
      && /黑夜与白昼同源/.test(result.treasureTip.lore), result.treasureTip],
  ['4×2 孙子兵法拖进 2×4 保险格：自动旋转、预览与图标都按 4 列 2 行画',
    !!result.rotation && result.rotation.found === true
      && result.rotation.rotated === true && result.rotation.bagEmpty === true
      && result.rotation.footprint && result.rotation.footprint.cols === 4
      && result.rotation.footprint.rows === 2 && result.rotation.covered === 8
      && result.rotation.cells === 8 && result.rotation.previewW === 184
      && result.rotation.previewH === 92 && result.rotation.previewBad === false
      && result.rotation.nodeW === 182 && result.rotation.nodeH === 90
      && result.rotation.artW === 176 && result.rotation.artH === 84
      && result.rotation.tipRotated === '1' && result.rotation.tipCells === 8
      && result.rotation.ghostGone === true
      && result.rotation.ghostStart && result.rotation.ghostStart.rotated === '0'
      && result.rotation.ghostStart.cols === '2' && result.rotation.ghostStart.rows === '4'
      && result.rotation.ghost && result.rotation.ghost.rotated === '1'
      && result.rotation.ghost.cols === '4' && result.rotation.ghost.rows === '2'
      && result.rotation.ghost.artW === 176 && result.rotation.ghost.artH === 84
      && result.rotation.ghost.aligned === true && result.rotation.ghost.aboveShell === true
      && result.rotation.bottomGrab && result.rotation.bottomGrab.rotated === true
      && result.rotation.bottomGrab.preview.w === 184
      && result.rotation.bottomGrab.preview.h === 92
      && result.rotation.bottomGrab.preview.bad === false,
    result.rotation],
  ['护甲按 equip 落到装备槽、法杖进武器槽且暗金带独立介绍',
    // 只验「戒指拿到了可用的戒指族 art」，不钉死具体型号 / 材质命名
    // （以前写死 /^ring:/，四系戒指改成 ring_signet:steel 就挂了）。
    result.gearDef.ringEquip === 'ring' && typeof result.gearDef.ringArt === 'string'
      && result.gearDef.ringArt.length > 0 && /ring/.test(result.gearDef.ringArt)
      && result.gearDef.neckEquip === 'necklace' && result.gearDef.staffEquip === 'weapon'
      && result.gearDef.staffLore.length > 0, result.gearDef],
];
let failed = 0;
for (const [name, ok, detail] of checks) {
  console.log(`${ok ? '  OK  ' : ' FAIL '} ${name}`);
  if (!ok) { failed += 1; console.log('        got:', JSON.stringify(detail)); }
}
console.log(`\n${checks.length - failed}/${checks.length} shell assertions passed`);
if (failed > 0) process.exit(1);
