/**
 * Independent browser acceptance for the standalone meta UI.
 *
 *   node scripts/verify-meta-ui.cjs
 *
 * meta-ui/index.html must work when double-clicked (file://, no server, no
 * bundler). This script builds a temporary copy with an in-page drag/drop
 * self-test, renders it in headless Chrome, and asserts the RESULT — not just
 * that the DOM exists. Called by `scripts/verify.sh` when meta changed.
 *
 * The self-test fires real DragEvent/DataTransfer sequences, so placement,
 * collision rejection, cross-container moves, equipping, hotkey switching and
 * slot type checks are all exercised through the page's actual event handlers.
 */
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const pagePath = path.join(root, 'meta-ui/index.html');
const outDir = path.join(root, 'artifacts/verify');
fs.mkdirSync(outDir, { recursive: true });
const testPage = path.join(outDir, 'meta-ui-selftest.html');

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

const SELFTEST = `
<div id="selftest-result">PENDING</div>
<script>
(function () {
  const out = { steps: {} };
  document.title = 'SELFTEST_STARTED';
  window.addEventListener('error', (e) => {
    document.title = 'SELFTEST_ERROR:' + String(e.message);
    document.getElementById('selftest-result').textContent = JSON.stringify({ ok: false, error: String(e.message) });
  });
  try {
    const $ = (id) => document.getElementById(id);
    const status = () => $('status').textContent;
    const trayCount = () => document.querySelectorAll('.tray, .loose-item').length;
    const bagCount = () => document.querySelectorAll('#wrap-bag .grid-item').length;
    const stashCount = () => document.querySelectorAll('#wrap-stash .grid-item').length;
    const filled = () => document.querySelectorAll('.equip-slot.filled').length;
    const activeIdx = () => [...document.querySelectorAll('.equip-slot')]
      .findIndex((n) => n.classList.contains('active'));
    const cells = (c) => document.querySelectorAll('#grid-' + c + ' .cell').length;
    const fire = (node, type, x, y, data) => {
      if (!node) throw new Error('missing drag node for ' + type);
      node.dispatchEvent(new DragEvent(type, {
        bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: data,
      }));
    };
    const snap = (tag) => {
      out.steps[tag] = {
        tray: trayCount(), bag: bagCount(), stash: stashCount(),
        filled: filled(), active: activeIdx(), status: status(),
      };
    };
    const dragToGrid = (fromNode, container, col, row) => {
      const grid = $('grid-' + container), wrap = $('wrap-' + container);
      // 背包 / 仓库 / 保险格三种格子都是 46px（与页面 CELL 一致）。
      const size = 46;
      const r = grid.getBoundingClientRect();
      const x = r.left + col * size + size / 2;
      const y = r.top + row * size + size / 2;
      const d = new DataTransfer();
      // dragstart must carry a cursor position ON THE SOURCE ITEM: the page
      // derives grabCol/grabRow from it to offset the drop cell.
      const fr = fromNode.getBoundingClientRect();
      fire(fromNode, 'dragstart', fr.left + 2, fr.top + 2, d);
      fire(wrap, 'dragover', x, y, d);
      fire(wrap, 'drop', x, y, d);
      fire(fromNode, 'dragend', x, y, d);
    };
    const dragToSlot = (fromNode, slotIndex) => {
      const slot = document.querySelector('.equip-slot[data-slot="' + slotIndex + '"]');
      const r = slot.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      const d = new DataTransfer();
      fire(fromNode, 'dragstart', x, y, d);
      fire(slot, 'dragover', x, y, d);
      fire(slot, 'drop', x, y, d);
      fire(fromNode, 'dragend', x, y, d);
    };

    out.gridCells = { bag: cells('bag'), stash: cells('stash'), safe: cells('safe') };
    // 保险格是**独立容器**（设计 4）：它有自己的两格，且不占背包的 48 格。
    out.gridCells.safePanel = !!document.getElementById('safe-panel')
      && getComputedStyle(document.getElementById('safe-panel')).display !== 'none';
    out.gridCells.insuredInBag = document.querySelectorAll('#grid-bag .cell.insured').length;
    out.equipSlots = document.querySelectorAll('.equip-slot').length;
    // 新开局仓库**是空的**（用户 2026-11-17：「把仓库初始三把长剑删掉」）。
    // 先拍这张空快照，再自己造演示长剑 —— 后面的拖拽用例不能依赖页面的初始数据。
    snap('initial');
    {
      const lobby = window.MetaShell.getLobbyState();
      for (let i = 0; i < 3; i += 1) {
        lobby.stash.push({
          uid: 'demo-' + (i + 1), defId: 'longsword', container: 'stash',
          col: i * 2, row: 0,
        });
      }
      window.MetaShell.render();
    }
    // Items must be drawn as VOXEL MODELS, not as text: every item node has a
    // canvas, all of them actually painted pixels, and none fell back to glyphs.
    out.art = (() => {
      const canvases = [...document.querySelectorAll(
        '#wrap-stash canvas.art, #wrap-bag canvas.art, .equip-slot canvas.art',
      )];
      let painted = 0;
      for (const c of canvases) {
        const g = c.getContext('2d');
        if (!g || c.width < 8 || c.height < 8) continue;
        const data = g.getImageData(0, 0, c.width, c.height).data;
        let opaque = 0;
        for (let i = 3; i < data.length; i += 4) {
          if (data[i] > 0) { opaque += 1; if (opaque > 60) break; }
        }
        if (opaque > 60) painted += 1;
      }
      return {
        canvases: canvases.length,
        painted: painted,
        glyphs: document.querySelectorAll('.item .glyph, .equip-slot .glyph').length,
      };
    })();
    snap('seeded');

    // stash -> bag (0,0): a 2x3 longsword fits an 8x6 bag.
    dragToGrid(document.querySelector('#wrap-stash .grid-item'), 'bag', 0, 0);
    snap('dropIntoBag');
    // Same cells again: overlapping footprint must be rejected atomically.
    dragToGrid(document.querySelector('#wrap-stash .grid-item'), 'bag', 0, 0);
    snap('overlapRejected');
    // Free spot (3,3): 3+2<=8 and 3+3<=6, so it fits.
    dragToGrid(document.querySelector('#wrap-stash .grid-item'), 'bag', 3, 3);
    snap('secondBagSlot');
    // Out of bounds (7,5): 2026-12-10 自动旋转后，2×3 与 3×2 两个朝向、以及
    // 旋转候选落点 (5,5) 都越界（旧坐标 7,0 会被旋转成 3×2 落在 5,0，用例不再拒绝）。
    dragToGrid(document.querySelector('#wrap-stash .grid-item'), 'bag', 7, 5);
    snap('boundsRejected');
    // bag -> stash: cross-container move.
    dragToGrid(document.querySelector('#wrap-bag .grid-item'), 'stash', 0, 0);
    snap('movedToStash');
    // stash -> weapon slot 0: equip.
    dragToSlot(document.querySelector('#wrap-stash .grid-item'), 0);
    snap('equipped');
    // Hotkeys 1 / 2 switch the active weapon slot.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true }));
    snap('key2');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true }));
    snap('key1');
    // Wrong-type equip: a sword cannot go into a ring slot.
    dragToSlot(document.querySelector('#wrap-stash .grid-item'), 2);
    snap('wrongTypeRejected');
        // ---- 悬停信息卡：名字 / 属性 / 耐久（2026-11-15 用户要求） ----
    out.tip = {};
    (function () {
      const tip = document.getElementById('fx-item-tip');
      // 独立页没有注入物品目录（longsword 是代码里的演示物品，没有伤害/耐久），
      // 所以这里按表里的真实形状注册一件带属性的武器再悬停它。
      const MI = window.MetaInventory, HS = window.MetaShell;
      MI.registerItemDefs([{
        id: '10001', name: '阿提卡铁剑', item_type: '武器', quality: '白',
        damage_min: 10, damage_max: 15, weapon_subtype: '近战', durability: 160,
      }]);
      MI.addToBag(HS.getLobbyState(), 'tip-probe', '10001');
      HS.render();
      const target = document.querySelector('#wrap-bag [data-tip-def="10001"]');
      if (!tip || !target) { out.tip.missing = true; return; }
      const rect = target.getBoundingClientRect();
      // 派发在**物品节点**上（和真实鼠标一样，target 是格子里的那个 div）。
      target.dispatchEvent(new MouseEvent('mousemove', {
        bubbles: true, clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2,
      }));
      out.tip.visible = tip.hidden === false;
      out.tip.text = tip.textContent || '';
      out.tip.name = (tip.querySelector('.tip-name') || {}).textContent || '';
      out.tip.rows = [...tip.querySelectorAll('.tip-row')].map((n) => n.textContent);
      out.tip.bar = !!tip.querySelector('.tip-bar');
      out.tip.dmgLegacy = dmgRowText(tip);

      // 第二件：**带实例伤害**（掉落时掷定）。用户 2026-11-17：
      // 「面板还显示一个范围，没有显示随机后的值」—— 有实例值就必须只显示那一个数。
      MI.registerItemDefs([{
        id: '10006', name: '暗金阿提卡铁剑', item_type: '武器', quality: '暗金',
        damage_min: 250, damage_max: 400, weapon_subtype: '近战', durability: 160,
      }]);
      MI.addToBag(HS.getLobbyState(), 'tip-probe-2', '10006', undefined, undefined, 271);
      HS.render();
      const target2 = document.querySelector('#wrap-bag [data-tip-uid="tip-probe-2"]');
      if (target2) {
        const r2 = target2.getBoundingClientRect();
        target2.dispatchEvent(new MouseEvent('mousemove', {
          bubbles: true, clientX: r2.left + r2.width / 2, clientY: r2.top + r2.height / 2,
        }));
        out.tip.dmgRolled = dmgRowText(tip);
      }
      // 第三件：法杖的**主词条是法术强度**（2026-12-06 用户口径），
      // 信息卡不得再写「伤害 / 攻击伤害」，且要显示掷定的实例值。
      MI.registerItemDefs([{
        id: '60001', name: '橄榄木杖', item_type: '武器', quality: '白',
        damage_min: 0, damage_max: 0, spell_min: 10, spell_max: 15,
        weapon_subtype: '法术', durability: 110,
      }]);
      // spell 是第 8 个参数（count 之后），前 6 个用 undefined 占位。
      MI.addToBag(HS.getLobbyState(), 'tip-probe-staff', '60001',
        undefined, undefined, undefined, undefined, 13);
      HS.render();
      const target3 = document.querySelector('#wrap-bag [data-tip-uid="tip-probe-staff"]');
      if (target3) {
        const r3 = target3.getBoundingClientRect();
        target3.dispatchEvent(new MouseEvent('mousemove', {
          bubbles: true, clientX: r3.left + r3.width / 2, clientY: r3.top + r3.height / 2,
        }));
        out.tip.staffRows = [...tip.querySelectorAll('.tip-row')].map((n) => n.textContent.trim());
        out.tip.staffRow = out.tip.staffRows.find((t) => /法术强度/.test(t)) || '';
      }
      // 探针用完即撤：多占一件 2×3 会把后面的工坊夹具挤出背包。
      MI.removeItem(HS.getLobbyState(), 'tip-probe-staff');
      HS.render();
      // ---- 防具 / 首饰主词条（2026-12-07）：卡片按 kind 翻译实例值 ----
      const probes = [
        { id: '55005', uid: 'tip-probe-reduction', equip: 'chest',
          main: { kind: 'reduction', value: 4 } },
        { id: '57005', uid: 'tip-probe-speed', equip: 'boots',
          main: { kind: 'move_speed', value: 18 } },
        { id: '51005', uid: 'tip-probe-attr', equip: 'ring',
          main: { kind: 'random_attr', stat: 'strength', value: 7 } },
      ];
      out.tip.mainRows = [];
      for (const p of probes) {
        MI.registerItemDefs([{
          id: p.id, name: p.id, item_type: '护甲', quality: '橙',
          equip: p.equip, cols: 1, rows: 1,
        }]);
        MI.addToBag(HS.getLobbyState(), p.uid, p.id,
          undefined, undefined, undefined, undefined, undefined, p.main);
      }
      HS.render();
      for (const p of probes) {
        const target = document.querySelector('#wrap-bag [data-tip-uid="' + p.uid + '"]');
        if (!target) continue;
        const r = target.getBoundingClientRect();
        target.dispatchEvent(new MouseEvent('mousemove', {
          bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
        }));
        out.tip.mainRows.push([...tip.querySelectorAll('.tip-row')]
          .map((n) => n.textContent.trim()).join('|'));
      }
      for (const p of probes) MI.removeItem(HS.getLobbyState(), p.uid);
      HS.render();
      // ---- 装备详细面板重排（2026-12-08）：九段顺序 / 三档字号 / 体积格子图 ----
      MI.registerItemDefs([{
        id: '59999', name: '验收·埃癸斯胸甲', item_type: '护甲', quality: '暗金',
        equip: 'chest', cols: 2, rows: 3, durability: 160, sell_price: 1234,
        desc: '验收用介绍文案。', lore: '验收用独立介绍。',
      }]);
      MI.addToBag(HS.getLobbyState(), 'tip-probe-panel', '59999', undefined,
        [{ id: 'attr_strength_blue', stat: 'attr_strength', value: 4 }],
        undefined, undefined, undefined, { kind: 'reduction', value: 4.3 });
      HS.render();
      const panelNode = document.querySelector('#wrap-bag [data-tip-uid="tip-probe-panel"]');
      if (panelNode) {
        const pr = panelNode.getBoundingClientRect();
        panelNode.dispatchEvent(new MouseEvent('mousemove', {
          bubbles: true, clientX: pr.left + pr.width / 2, clientY: pr.top + pr.height / 2,
        }));
        const cs = function (sel) {
          const n = tip.querySelector(sel);
          return n ? getComputedStyle(n).fontSize : '';
        };
        out.tip.panel = {
          order: [...tip.children].map(function (n) { return n.className; }),
          text: tip.textContent || '',
          gridCells: tip.querySelectorAll('.tip-grid i').length,
          gridText: (tip.querySelector('.tip-grid') || {}).textContent || '',
          nameSize: cs('.tip-name'), mainSize: cs('.tip-main'),
          affixSize: cs('.tip-affix b'), metaSize: cs('.tip-meta'),
          loreSize: cs('.tip-lore'), duraSize: cs('.tip-dura .tip-row'),
        };
      }
      MI.removeItem(HS.getLobbyState(), 'tip-probe-panel');
      HS.render();
      // 移开必须收起，否则卡片会一直挂在屏幕上
      document.body.dispatchEvent(new MouseEvent('mousemove', {
        bubbles: true, clientX: 2, clientY: 2,
      }));
      out.tip.hiddenAfterLeave = tip.hidden === true;

      function dmgRowText(el) {
        const row = [...el.querySelectorAll('.tip-row')].find((n) => /伤害/.test(n.textContent));
        return row ? row.textContent.trim() : '';
      }
    })();
    // ---- 商店（设计 5.2）：金币买药 / 保险格付费扩容 ----
    // 价目表由宿注入（见文件末尾的预注入块），所以这里走的是真实规则与真实按钮。
    out.shop = (function () {
      const MI = window.MetaInventory, HS = window.MetaShell;
      const potionCells = () => [...document.querySelectorAll('#wrap-bag .grid-item')]
        .filter((n) => n.dataset.tipDef === '30002');
      // 面板默认展开；点一次应当收起、再点一次回来（按钮没有变成摆设）。
      const panel = document.getElementById('shop-panel');
      const openByDefault = !panel.hidden;
      document.getElementById('shop-toggle').click();
      const collapsed = panel.hidden;
      document.getElementById('shop-toggle').click();
      const reopened = !panel.hidden;
      const offers = document.querySelectorAll('.shop-offer').length;
      const gold0 = HS.wallet ? HS.wallet.gold : -1;
      const bagBefore = HS.getLobbyState().bag.length;
      // 没钱买不到：金币清零后点一下，背包不能多东西。
      HS.wallet.gold = 0;
      HS.render();
      const hp = document.querySelector('.shop-offer[data-offer="potion_hp"]');
      // 买不起时按钮必须是**禁用**的（点了也不会发购买命令），并且角标写着"金币不足"。
      const hpDisabled = hp.disabled;
      const hpLabel = (hp.querySelector('.so-state') || {}).textContent || '';
      hp.click();
      const refused = hpDisabled && /金币不足/.test(hpLabel)
        && HS.getLobbyState().bag.length === bagBefore;
      // 有钱：买两瓶红药，第二瓶必须并进同一格（堆叠走的是真实购买路径）。
      HS.wallet.gold = 20000;
      HS.render();
      document.querySelector('.shop-offer[data-offer="potion_hp"]').click();
      document.querySelector('.shop-offer[data-offer="potion_hp"]').click();
      const cellsUsed = potionCells().length;
      const badge = (potionCells()[0] && potionCells()[0].querySelector('.stack-count') || {}).textContent || '';
      // 保险格是**解锁 + 局外选择**两段：买 2x2 只加入已解锁清单，网格不变宽；
      // 再到保险格 panel 选中它，格子才真的变成 4 格。
      document.querySelector('.shop-offer[data-offer="safe_2x2"]').click();
      const safeCellsBeforePick = cells('safe');
      const unlocked = MI.unlockedSafesOf(HS.getLobbyState()).length;
      const pick = document.getElementById('safe-select');
      pick.value = '2x2';
      pick.dispatchEvent(new Event('change', { bubbles: true }));
      const spec = MI.safeSpecOf(HS.getLobbyState());
      // 背包档位买完立即生效（没有"选哪一档"这一步）。
      document.querySelector('.shop-offer[data-offer="bag_10x6"]').click();
      return {
        offers: offers,
        openByDefault: openByDefault,
        collapses: collapsed && reopened,
        gold0: gold0,
        refused: refused,
        cells: cellsUsed,
        badge: badge,
        safeCellsBeforePick: safeCellsBeforePick,
        safeCells: cells('safe'),
        safeCols: spec.cols,
        safeRows: spec.rows,
        unlocked: unlocked,
        picked: pick.value,
        bagCells: cells('bag'),
        gold: HS.wallet.gold,
      };
    })();
    // ---- 修理整合进背包仓库（2026-12-10）：工坊页签 / 面板已下线 ----
    // 夹具是一件真武器（阿喀琉斯青铜剑 10004，紫、上限 160）：白装没有耐久上限，验不了修理。
    out.repair = (function () {
      const MI = window.MetaInventory, HS = window.MetaShell;
      const goldBefore = HS.wallet.gold;
      const lobby = HS.getLobbyState();
      const equippedBefore = [lobby.equipped[0], lobby.equipped[1]];
      HS.wallet.gold = 5000;
      MI.addToBag(lobby, 'ws-purple', '10004', 60, [{ id: 'keen', stat: 'dmg_pct', value: 0.06 }]);
      HS.render();
      const labels = () => [...document.querySelectorAll('#item-actions-list button')]
        .map((b) => b.textContent);
      const btn = (re) => [...document.querySelectorAll('#item-actions-list button')]
        .find((b) => re.test(b.textContent));
      const of = () => lobby.bag.find((i) => i.uid === 'ws-purple');
      const r = {
        noToggle: document.getElementById('workshop-toggle') === null,
        noPanel: document.getElementById('workshop-panel') === null,
        noClose: document.getElementById('item-actions-close') === null,
      };
      // 单件修理：点背包里那件 60/160 的紫剑，菜单应给出「出售 / 修理 1000 金 / 穿戴」。
      document.querySelector('.item[data-uid="ws-purple"]').click();
      r.menuOpen = !document.getElementById('item-actions').hidden;
      r.labels = labels();
      r.repairLabel = btn(/^修理/) ? btn(/^修理/).textContent : null;
      r.repairDisabled = btn(/^修理/) ? btn(/^修理/).disabled : null;
      btn(/^修理/).click();
      const after = of();
      r.single = {
        durability: after.durability,
        durabilityMax: after.durabilityMax,
        repairs: after.repairs,
        gold: HS.wallet.gold,
      };
      // 修满后再点：菜单里不再有修理项（按钮不是写死的静态 HTML）。
      document.querySelector('.item[data-uid="ws-purple"]').click();
      r.repairGone = btn(/^修理/) === undefined;

      // 已激活的武器槽（0）再点一次不该有「设为当前武器」，未激活的槽 1 要有。
      lobby.equipped[0] = { uid: 'ws-worn-0', defId: '10004', durability: 60 };
      lobby.equipped[1] = { uid: 'ws-worn-1', defId: '10004', durability: 110 };
      HS.render();
      document.querySelector('.equip-slot[data-slot="0"]').click();
      r.activeSlotLabels = labels();
      document.querySelector('.equip-slot[data-slot="1"]').click();
      r.inactiveSlotLabels = labels();

      // 一件修复装备：两件共 1000 + 500 = 1500 金，取消不动钱，确认后两件全修满。
      const allBtn = document.getElementById('equip-repair-all');
      r.allDisabled = allBtn.disabled;
      allBtn.click();
      r.confirmOpen = !document.getElementById('repair-confirm').hidden;
      r.confirmLead = document.getElementById('repair-confirm-lead').textContent;
      document.getElementById('repair-confirm-cancel').click();
      r.cancelClosed = document.getElementById('repair-confirm').hidden;
      r.goldAfterCancel = HS.wallet.gold;
      allBtn.click();
      document.getElementById('repair-confirm-ok').click();
      r.all = {
        d0: lobby.equipped[0].durability,
        d1: lobby.equipped[1].durability,
        repairs0: lobby.equipped[0].repairs,
        repairs1: lobby.equipped[1].repairs,
        gold: HS.wallet.gold,
        confirmClosed: document.getElementById('repair-confirm').hidden,
      };
      // 夹具收工：装备栏与金币恢复，ws-purple 留在背包（后面的 GM 夹具按 defId 跳过已有）。
      lobby.equipped[0] = equippedBefore[0];
      lobby.equipped[1] = equippedBefore[1];
      HS.wallet.gold = goldBefore;
      HS.render();
      return r;
    })();
    // 给截图留一件**耐久不满**的装备（阿喀琉斯青铜剑、70/160、带词条）：
    // 点开它的菜单，截图上要看得见「修理 … 金」，而不是一个已经下线的工坊面板。
    (function () {
      const HS = window.MetaShell;
      const lobby = HS.getLobbyState ? HS.getLobbyState() : HS.state;
      // 放**仓库**（空位多、也不占背包的拖拽用例留下的空间）。
      lobby.stash.push({
        uid: 'ws-shot', defId: '10004', container: 'stash', col: 0, row: 4,
        durability: 70, affixes: [{ id: 'brutal', stat: 'dmg_pct', value: 0.11 }],
      });
      HS.render();
      const node = document.querySelector('.item[data-uid="ws-shot"]');
      if (node) node.click();
    })();
    // ---- GM 一键发装备：每次新种子 + 与局内掉落同源的掷值（2026-12-08） ----
    out.gmEquip = (function () {
      const HS = window.MetaShell, M = window.MetaInventory, MAIN = window.MetaMainStat;
      const btn = document.getElementById('gm-all-equipment');
      if (!btn || !MAIN) return { missing: true };
      function snap() {
        const o = {};
        M.stashPagesOf(HS.getLobbyState()).forEach(function (page) {
          page.forEach(function (it) {
            if (String(it.uid).indexOf('gm-equipment-') !== 0) return;
            o[it.defId] = {
              affixes: (it.affixes || []).map(function (a) { return a.id + ':' + a.value; }).join(','),
              damage: it.damage === undefined ? null : it.damage,
              spell: it.spell === undefined ? null : it.spell,
              main: it.main ? it.main.kind + ':' + (it.main.stat || '') + ':' + it.main.value : '',
            };
          });
        });
        return o;
      }
      function dropGm() {
        M.stashPagesOf(HS.getLobbyState()).forEach(function (page) {
          for (let i = page.length - 1; i >= 0; i -= 1) {
            if (String(page[i].uid).indexOf('gm-equipment-') === 0) page.splice(i, 1);
          }
        });
        HS.render();
      }
      dropGm();
      btn.click();
      const first = snap();
      dropGm();
      btn.click();
      const second = snap();
      dropGm(); // 恢复仓库，别污染最后的截图
      return {
        first: first, second: second,
        countFirst: Object.keys(first).length, countSecond: Object.keys(second).length,
        diff: JSON.stringify(first) !== JSON.stringify(second),
        attrIds: (HS.attributes || []).map(function (r) { return String(r.id); }),
      };
    })();
    // ---- 丢弃最后一件：合法空快照必须落地，后续命令不带旧 uid（2026-12-12）----
    // 现象：物品已落到地上，背包格子还画着旧物品，再拖也没反应。
    // 根因：host.updateRun 把「背包 + 装备同时为空」当成 2026-11-15 的双写者
    // 事故忽略，面板留着旧 uid，Worker 的 encodeRunCmd 查不到 uid 就整条丢命令。
    // 独立页走完整链路：点「丢弃」→ 收空快照 → 再捡一件 → 再点「丢弃」。
    out.lastItemDrop = (function () {
      const HS = window.MetaShell, M = window.MetaInventory;
      const cmds = [];
      const hadRunCommand = Object.prototype.hasOwnProperty.call(HS, 'runCommand');
      const oldRunCommand = HS.runCommand;
      const lobby = HS.getLobbyState();
      const savedSafe = (lobby.safe || []).map((i) => Object.assign({}, i));
      const grid = M.runGridFrom(lobby);
      HS.runCommand = function (c) { cmds.push(c); };
      const loadout = (bag) => ({
        bag: bag, equipped: Array(10).fill(null), activeWeaponSlot: 0,
        safe: savedSafe.map((i) => Object.assign({}, i)), grid: grid,
      });
      const one = (uid) => ({ uid: uid, defId: '10004', container: 'bag', col: 0, row: 0 });
      const domItems = () => document.querySelectorAll('#wrap-bag .grid-item').length;
      const clickDrop = (uid) => {
        const node = document.querySelector('.item[data-uid="' + uid + '"]');
        if (!node) return false;
        node.click();
        const btn = [...document.querySelectorAll('#item-actions-list button')]
          .find((b) => /^丢弃/.test(b.textContent));
        if (!btn) return false;
        btn.click();
        return true;
      };
      const r = {};
      try {
        HS.enterRun(loadout([one('last-one')]));
        r.before = domItems();
        r.firstClicked = clickDrop('last-one');
        r.firstCmd = cmds[0] || null;
        // Worker 的权威状态此刻已空，回传一份空 runState。
        HS.updateRun(loadout([]));
        r.cleared = HS.getState().bag.length === 0
          && HS.getState().equipped.every((i) => i === null);
        r.afterEmpty = domItems();
        r.skips = HS.emptySnapshotSkips || 0;
        // 旧兜底还活着时，这里残留的是 last-one 节点，再点就会发出失效 uid。
        r.staleNode = !!document.querySelector('.item[data-uid="last-one"]');
        // 又捡到一件：面板必须刷新成新物品，丢弃命令才带得上真值 uid。
        HS.updateRun(loadout([one('next-one')]));
        r.nextShown = !!document.querySelector('.item[data-uid="next-one"]');
        r.secondClicked = clickDrop('next-one');
        r.secondCmd = cmds[1] || null;
        r.staleUid = cmds.some((c, i) => i > 0 && c.uid === 'last-one');
      } finally {
        HS.leaveRun();
        // updateRun 会把局内保险格覆盖到局外存档，恢复现场给最后的截图。
        lobby.safe = savedSafe;
        if (hadRunCommand) HS.runCommand = oldRunCommand;
        else delete HS.runCommand;
        HS.render();
        r.restored = HS.isRun() === false;
      }
      return r;
    })();
    out.ok = true;
  } catch (e) {
    out.ok = false;
    out.error = String((e && e.stack) || e);
  }
  document.getElementById('selftest-result').textContent = JSON.stringify(out);
  document.title = out.ok ? 'SELFTEST_DONE' : 'SELFTEST_FAILED';
})();
</script>
`;

const source = fs.readFileSync(pagePath, 'utf8');
// Every classic <script src> the page needs must resolve from the TEMPORARY
// copy in artifacts/verify/, so pin both generated scripts to absolute paths.
const absOf = (f) => 'file:///' + path.join(root, 'meta-ui', f).replace(/\\/g, '/');

// 价目表与两个可堆叠物品的 def 在**页面脚本之前**注入（页面的 `SHOP_ROWS` 是
// 初始化时读一次的快照，`registerItemDefs` 也只会在启动时跑）。数据来自生成物，
// 所以这里没有第二份价格。
const readGenerated = (file) => {
  const body = fs.readFileSync(path.join(root, 'assets/resource/generated', file), 'utf8')
    .replace(/^[\s\S]*?export const \w+ = /, '')
    .replace(/\n\] as const;[\s\S]*$/, '\n]');
  return JSON.parse(body.replace(/([a-z_]+):/g, '"$1":').replace(/,\s*\]$/, ']'));
};
const shopRows = readGenerated('shop.ts');
const workshopRows = readGenerated('workshop.ts');
const affixRows = readGenerated('affix.ts');
// GM 一键发装备要走与局内掉落同源的掷值：条数表、主词条区间表、属性 id 表都在这里注入。
const affixSlotRows = readGenerated('affix_slot.ts');
const equipMainRows = readGenerated('equip_main.ts');
const attributeRows = readGenerated('attribute.ts');
const preset = JSON.stringify({
  shop: shopRows,
  workshop: workshopRows,
  affix: affixRows,
  affixSlot: affixSlotRows,
  equipMain: equipMainRows,
  attributes: attributeRows,
  authoredItems: [
    { id: '30002', name: '红药', item_type: '消耗品', stack_size: 5 },
    { id: '30003', name: '蓝药', item_type: '消耗品', stack_size: 5 },
    // 工坊夹具要一件**有词条、有耐久上限**的真武器：白装两样都没有。
    {
      id: '10004', name: '阿喀琉斯青铜剑', item_type: '武器', stack_size: 1,
      quality: '紫', durability: 160, damage_min: 100, damage_max: 120,
      weapon_subtype: '近战',
    },
    // GM 一键发装备的夹具：武器 / 法杖 / 三种主词条各一件，都要能掷出实例值。
    // 近战剑：工坊 / 拖拽夹具已占用 10004 / 10006，GM 会按 defId 跳过已拥有的，
    // 所以这里另给一件未占用的橙剑来验 attack 分流。
    { id: '10005', name: '雅典娜神赐剑', item_type: '武器', stack_size: 1,
      quality: '橙', durability: 160, damage_min: 200, damage_max: 250,
      weapon_subtype: '近战' },
    {
      id: '60001', name: '橄榄木杖', item_type: '武器', stack_size: 1,
      quality: '白', durability: 110, damage_min: 0, damage_max: 0,
      spell_min: 10, spell_max: 15, weapon_subtype: '法术',
    },
    { id: '55005', name: '宙斯埃癸斯胸甲', item_type: '护甲', stack_size: 1,
      quality: '橙', equip: 'chest', cols: 2, rows: 3 },
    { id: '57005', name: '阿瑞斯战场靴', item_type: '护甲', stack_size: 1,
      quality: '橙', equip: 'boots', cols: 2, rows: 2 },
    { id: '51005', name: '阿瑞斯战誓戒', item_type: '护甲', stack_size: 1,
      quality: '橙', equip: 'ring', cols: 1, rows: 1 },
  ],
});
let html = source;
for (const [tag, file] of [
  ['./voxel.js', 'voxel.js'],
  ['./collectible-atlas.js', 'collectible-atlas.js'],
  ['./inventory.js', 'inventory.js'],
  ['./talent.js', 'talent.js'],
  ['./affix.js', 'affix.js'],
  ['./main-stat.js', 'main-stat.js'],
  ['./trade.js', 'trade.js'],
  ['./shop.js', 'shop.js'],
  ['./workshop.js', 'workshop.js'],
]) {
  const next = html.replace('<script src="' + tag + '"></script>',
    '<script src="' + absOf(file) + '"></script>');
  if (next === html) throw new Error('meta-ui/index.html no longer references ' + tag);
  html = next;
}
// `window.MetaShell` 必须在页面自己的 <script> 里被读到，所以放在最前面。
html = html.replace('<script src="' + absOf('voxel.js') + '"></script>',
  '<script>window.MetaShell = ' + preset + ';</script>\n<script src="' + absOf('voxel.js') + '"></script>');
html = html.replace('</body>', SELFTEST + '</body>');
fs.writeFileSync(testPage, html, 'utf8');

const domPath = path.join(outDir, 'meta-ui-selftest-dom.html');
// An isolated profile is MANDATORY on Windows: without it chrome.exe hands the
// URL to an already-running Chrome process and --dump-dom returns a stale /
// half-executed DOM (the self-test div stays "PENDING"). See feedback #10.
const profile = path.join(outDir, 'meta-ui-chrome-' + process.pid);
const run = spawnSync(chrome, [
  '--headless=new', '--disable-gpu', '--no-sandbox',
  '--allow-file-access-from-files', '--virtual-time-budget=4000',
  '--user-data-dir=' + profile,
  '--dump-dom', 'file:///' + testPage.replace(/\\/g, '/'),
], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, timeout: 90000 });

if (run.error) throw run.error;
fs.writeFileSync(domPath, run.stdout || '', 'utf8');

// 同一张测试页再跑一次截图（自测结束后的状态：背包里有 2 瓶红药叠成一格、
// 保险格已扩到 3 格、商店面板开着）。这条是**堆叠与商店的视觉证据**：
// `--dump-dom` 只能证明 DOM 里的角标文字，截图能证明它真的画在格子上。
const shotPath = path.join(outDir, 'meta-ui-workshop.png');
spawnSync(chrome, [
  '--headless=new', '--disable-gpu', '--no-sandbox',
  '--allow-file-access-from-files', '--virtual-time-budget=4000',
  '--user-data-dir=' + profile + '-shot',
  '--window-size=1400,1000',
  '--screenshot=' + shotPath,
  'file:///' + testPage.replace(/\\/g, '/'),
], { encoding: 'utf8', timeout: 90000 });

const decode = (s) => s
  .replace(/&quot;/g, '"').replace(/&amp;/g, '&')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'");
const match = (run.stdout || '').match(/<div id="selftest-result">([^<]*)<\/div>/);
if (!match) {
  console.error('[FAIL] self-test did not run (no #selftest-result in DOM)');
  process.exit(1);
}
let result;
try { result = JSON.parse(decode(match[1])); }
catch (e) {
  console.error('[FAIL] cannot parse self-test result:', match[1].slice(0, 300));
  process.exit(1);
}
if (!result.ok) {
  console.error('[FAIL] page threw:', result.error);
  process.exit(1);
}

const S = result.steps;
const checks = [
  ['bag renders 8x6 = 48 cells', result.gridCells.bag === 48, result.gridCells.bag],
  ['stash renders 16x30 = 480 cells', result.gridCells.stash === 480, result.gridCells.stash],
  ['保险格是独立容器：自己 2 格、有独立面板，背包里不再有「保险格」标记',
    result.gridCells.safe === 2 && result.gridCells.safePanel === true
      && result.gridCells.insuredInBag === 0, result.gridCells],
  ['ten equipment slots', result.equipSlots === 10, result.equipSlots],
  ['every stash item is drawn as a painted voxel model, not a glyph',
    result.art.canvases >= 3 && result.art.painted === result.art.canvases
      && result.art.glyphs === 0, result.art],
  // 用户 2026-11-17：「把仓库初始三把长剑删掉」—— 新开局仓库必须是空的。
  ['新开局仓库是空的（不再有初始三把长剑）', S.initial.stash === 0 && S.initial.bag === 0 && S.initial.tray === 0, S.initial],
  ['验收自造的 3 把演示长剑落在仓库里（后续拖拽用例的前提）', S.seeded.stash === 3 && S.seeded.bag === 0, S.seeded],
  ['drag stash -> bag places one 2x3 item', S.dropIntoBag.bag === 1 && S.dropIntoBag.stash === 2, S.dropIntoBag],
  ['overlapping drop rejected without state change', S.overlapRejected.bag === 1 && S.overlapRejected.stash === 2 && /放不下/.test(S.overlapRejected.status), S.overlapRejected],
  ['a second sword fits a free 2x3 spot', S.secondBagSlot.bag === 2 && S.secondBagSlot.stash === 1, S.secondBagSlot],
  ['out-of-bounds drop rejected', S.boundsRejected.bag === 2 && S.boundsRejected.stash === 1, S.boundsRejected],
  ['bag -> stash cross-container drag', S.movedToStash.bag === 1 && S.movedToStash.stash === 2, S.movedToStash],
  ['stash -> weapon slot equips and frees the cell', S.equipped.filled === 1 && S.equipped.stash === 1, S.equipped],
  ['key 2 activates weapon slot 2', S.key2.active === 1, S.key2],
  ['key 1 activates weapon slot 1', S.key1.active === 0, S.key1],
  ['wrong-type equip into a ring slot rejected', S.wrongTypeRejected.filled === 1 && /不能穿戴/.test(S.wrongTypeRejected.status), S.wrongTypeRejected],
  ['悬停物品显示名字 / 属性 / 耐久（移开即收起）',
    result.tip.visible === true
      && result.tip.name === '阿提卡铁剑'
      && result.tip.rows.some((t) => /伤害/.test(t))
      && result.tip.rows.some((t) => /耐久/.test(t))
      && result.tip.bar === true
      && result.tip.hiddenAfterLeave === true, result.tip],
  // 用户 2026-11-17：卡片必须显示**掷定后的那一个数**，不再是表里的区间。
  ['商店：金币够才买得到；两瓶红药并成一格（×2 角标）',
    result.shop.offers >= 5 && result.shop.gold0 === 120
      && result.shop.openByDefault === true && result.shop.collapses === true
      && result.shop.refused === true
      && result.shop.cells === 1 && result.shop.badge === '×2', result.shop],
  ['商店：解锁 2×2 保险格 → 面板选中 → 网格 4 格；背包扩到 10×6',
    result.shop.safeCellsBeforePick === 2 && result.shop.safeCells === 4
      && result.shop.safeCols === 2 && result.shop.safeRows === 2
      && result.shop.unlocked === 2 && result.shop.picked === '2x2'
      && result.shop.bagCells === 60
      && result.shop.gold === 20000 - 50 - 3000 - 10000, result.shop],
  ['工坊页签 / 面板已下线，点击物品菜单不再有「关闭」按钮',
    result.repair.noToggle === true && result.repair.noPanel === true
      && result.repair.noClose === true, result.repair],
  ['背包点击耐久不满装备：菜单显示「修理 1000 金」，成交补满到 160 且不扣上限',
    result.repair.menuOpen === true
      && result.repair.labels.some((t) => /^穿戴/.test(t))
      && result.repair.repairLabel === '修理 1000 金'
      && result.repair.repairDisabled === false
      && result.repair.single.durability === 160
      && result.repair.single.durabilityMax === undefined
      && result.repair.single.repairs === 1
      && result.repair.single.gold === 4000
      && result.repair.repairGone === true, result.repair],
  ['当前武器槽再点一次不给「设为当前武器」，另一武器槽仍可切换',
    result.repair.activeSlotLabels.indexOf('设为当前武器') < 0
      && result.repair.inactiveSlotLabels.indexOf('设为当前武器') >= 0, result.repair],
  ['一件修复装备：二次确认 1500 金，取消不动钱，确认后两件已穿戴全修满',
    result.repair.allDisabled === false
      && result.repair.confirmOpen === true
      && /需要花费 1500 金币修复已穿戴道具/.test(result.repair.confirmLead || '')
      && result.repair.cancelClosed === true
      && result.repair.goldAfterCancel === 4000
      && result.repair.all.d0 === 160 && result.repair.all.d1 === 160
      && result.repair.all.repairs0 === 1 && result.repair.all.repairs1 === 1
      && result.repair.all.gold === 2500
      && result.repair.all.confirmClosed === true, result.repair],
  ['信息卡显示掷定主词条：剑写「攻击伤害」，实例值优先 / 无实例值取中值',
    /^攻击伤害\d+$/.test(result.tip.dmgRolled || '')
      && result.tip.dmgRolled === '攻击伤害271'
      && /^攻击伤害\d+$/.test(result.tip.dmgLegacy || '')
      && result.tip.dmgLegacy === '攻击伤害13', result.tip],
  ['法杖主词条写「法术强度」且显示实例值，不出现攻击伤害那一档',
    result.tip.staffRow === '法术强度13'
      && !(result.tip.staffRows || []).some((t) => /攻击伤害/.test(t)), result.tip],
  ['防具/首饰主词条在信息卡按 kind 显示实例值',
    (result.tip.mainRows || []).length === 3
      && /伤害减免\+4\.0%/.test(result.tip.mainRows[0] || '')
      && /移动速度\+18 px\/s/.test(result.tip.mainRows[1] || '')
      && /(力量|strength)\+7/.test(result.tip.mainRows[2] || ''), result.tip.mainRows],
  ['GM 一键发装备走同源随机：武器/法杖/护甲/首饰都掷出实例词条与主词条，两次不同',
    (function () {
      const g = result.gmEquip || {}, f = g.first || {}, ids = g.attrIds || [];
      const mainOf = (id) => String((f[id] || {}).main || '').split(':');
      return g.countFirst === 5 && g.countSecond === 5 && g.diff === true
        && f['10005'] && f['10005'].damage >= 200 && f['10005'].damage <= 250
        && f['10005'].affixes.length > 0
        && f['60001'] && f['60001'].spell >= 10 && f['60001'].spell <= 15
        && mainOf('55005')[0] === 'reduction' && +mainOf('55005')[2] >= 15 && +mainOf('55005')[2] <= 17.5
        && mainOf('57005')[0] === 'move_speed' && +mainOf('57005')[2] >= 18 && +mainOf('57005')[2] <= 26
        && mainOf('51005')[0] === 'random_attr' && ids.indexOf(mainOf('51005')[1]) >= 0
        && +mainOf('51005')[2] >= 7 && +mainOf('51005')[2] <= 9;
    })(), (result.gmEquip || {}).first],
  ['装备详细面板九段顺序、三档字号与体积格子图；防具不显示攻击伤害、减伤带一位小数',
    (function () {
      const p = result.tip.panel || {}, o = p.order || [];
      return o.length === 9
        && /tip-name/.test(o[0]) && /tip-meta/.test(o[1]) && /tip-main/.test(o[2])
        && /tip-affix/.test(o[3]) && /tip-desc/.test(o[4]) && /tip-lore/.test(o[5])
        && /tip-dura/.test(o[6]) && /tip-row/.test(o[7]) && /tip-grid/.test(o[8])
        && /伤害减免\+4\.3%/.test(p.text) && !/攻击伤害/.test(p.text)
        && /\+4 力量/.test(p.text) && !/力量·蓝/.test(p.text)
        && p.gridCells === 6 && p.gridText === '' && !/占 \d/.test(p.text)
        && p.nameSize === '15px' && p.mainSize === '15px' && p.affixSize === '12px'
        && p.metaSize === '10px' && p.loreSize === '12px' && p.duraSize === '10px';
    })(), result.tip.panel],
  // 2026-12-12：丢弃最后一件后的空快照是合法状态，不能再被兜底吞掉。
  // 面板若冻在旧状态，后续命令会带旧 uid 被 encodeRunCmd 整条丢弃。
  ['丢弃最后一件：空快照刷新面板，后续命令带真值 uid（不被 uid 校验丢弃）',
    (function () {
      const d = result.lastItemDrop || {};
      return d.before === 1 && d.firstClicked === true
        && d.firstCmd && d.firstCmd.action === 'drop' && d.firstCmd.uid === 'last-one'
        && d.cleared === true && d.afterEmpty === 0 && d.skips === 0
        && d.staleNode === false && d.nextShown === true
        && d.secondClicked === true && d.secondCmd
        && d.secondCmd.action === 'drop' && d.secondCmd.uid === 'next-one'
        && d.staleUid === false && d.restored === true;
    })(), result.lastItemDrop],
];

let failed = 0;
for (const [name, ok, actual] of checks) {
  console.log((ok ? '[ OK ] ' : '[FAIL] ') + name);
  if (!ok) { console.log('       actual: ' + JSON.stringify(actual)); failed += 1; }
}
console.log(`meta-ui browser acceptance: ${checks.length - failed}/${checks.length} passed`);
if (failed > 0) process.exit(1);
