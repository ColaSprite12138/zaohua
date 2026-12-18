/**
 * Inject the meta (out-of-run) UI into the ForgeAX build output, turning the
 * 4174 preview into ONE continuous page: prep -> battle -> settlement.
 *
 *   node scripts/inject-shell.mjs            # inject into dist/index.html (idempotent)
 *   node scripts/inject-shell.mjs --check   # fail if dist is stale / missing
 *
 * Also exports injectInto(html) / hasShellBlock(html) for
 * `scripts/package-with-shell.mjs`, which patches the packaged Web ZIP.
 * Importing this module never touches dist/.
 *
 * `dist/index.html` is a generated artifact and is wiped on every build, so
 * this script MUST run after `forgeax project build` (wired into verify.sh /
 * verify-all.sh). It never touches source files.
 *
 * The injected layer reuses the SAME authored sources as the standalone page:
 *   meta-ui/index.html      -> DOM + interaction script (MetaShell hook)
 *   meta-ui/voxel.js        -> generated voxel art (item models for every cell)
 *   meta-ui/inventory.js    -> generated rules (single source of truth)
 *   meta-ui/account.js      -> generated platform KV save logic
 *   meta-ui/platform-store.js -> platform identity + save bridge (shell only)
 *   meta-ui/shell.css       -> scoped shell chrome
 *   meta-ui/shell-bridge.js -> deploy / settlement / in-run bag over BroadcastChannel
 *   resource/generated/{item,weapon}.ts -> joined item catalog as JSON
 *
 * account.js / platform-store.js are intentionally NOT referenced by the
 * standalone file:// page: that page stays a double-clickable, serverless demo
 * with no login and no save. Only the injected shell has platform identity.
 */
import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { sfxWavScript } from './build-sfx.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(path.join(root, p), 'utf8');
const distHtml = path.join(root, 'dist/index.html');
const BEGIN = '<!-- FORGEAX_META_SHELL_BEGIN -->';
const END = '<!-- FORGEAX_META_SHELL_END -->';

/** Parse the plain `export const item = [...] as const;` literal into JSON. */
function generatedRows(file, name) {
  const text = read(`assets/resource/generated/${file}`);
  const start = text.indexOf(`export const ${name} = [`);
  if (start < 0) throw new Error(`${file}: missing ${name}`);
  const open = text.indexOf('[', start);
  const close = text.indexOf('] as const', open);
  const json = `[${text.slice(open + 1, close)}]`
    .replace(/([{,]\s*)([a-z_][a-z0-9_]*)\s*:/g, '$1"$2":')
    .replace(/,\s*([}\]])/g, '$1');
  return JSON.parse(json);
}

/**
 * Scope the standalone page's global CSS under #fx-shell. Without this,
 * `body { background }`, `*` and bare `button` / `h1` rules would restyle the
 * ForgeAX canvas page. The authored CSS has no nested at-rules, so a flat
 * rule split is sufficient (and is asserted below).
 */
function scopeCss(css) {
  if (/@media|@supports|@keyframes|@container/i.test(css)) {
    throw new Error('meta-ui/index.html CSS gained an at-rule; update scopeCss()');
  }
  // Strip comments FIRST. Otherwise the rule right after a `/* ... */` comment
  // is parsed with the comment glued to its selector list and silently dropped
  // (2026-11-15: that ate `#star-panel` and `.star-map { position: relative }`,
  // which made every constellation position against #fx-shell instead of the map).
  const source = css.replace(/\/\*[\s\S]*?\*\//g, ' ');
  return source.replace(/([^{}]+)\{([^{}]*)\}/g, (_all, rawSelectors, body) => {
    const selectors = rawSelectors.trim();
    if (!selectors) return '';
    const scoped = selectors.split(',').map((raw) => {
      const sel = raw.trim();
      if (sel === ':root' || sel === 'body' || sel === 'html') return '#fx-shell';
      if (sel === '*') return '#fx-shell *';
      return `#fx-shell ${sel}`;
    }).join(', ');
    return `${scoped} {${body}}`;
  });
}

/** Extract <style> blocks and the <body> inner markup from meta-ui/index.html. */
function extractMetaPage() {
  const html = read('meta-ui/index.html');
  const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n');
  const bodyMatch = html.match(/<body>([\s\S]*?)<\/body>/);
  if (!bodyMatch) throw new Error('meta-ui/index.html: no <body>');
  // The standalone page loads ./inventory.js and has one inline <script>.
  const scripts = [...bodyMatch[1].matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)]
    .map((m) => m[1]);
  const markup = bodyMatch[1].replace(/<script[\s\S]*?<\/script>/g, '').trim();
  if (scripts.length !== 1) throw new Error(`meta-ui/index.html: expected 1 inline script, got ${scripts.length}`);
  return { styles, markup, script: scripts[0] };
}

/**
 * 壳层脚本全部外置到与 index.html 同目录的 assets/，由引导脚本动态注入。
 * 相对路径（不带前导 /）在 file:// 最小骨架页、58080 静态页、造化预览宿主、
 * 发布包 play 域都指向各自 index.html 所在的 assets/，不需要绝对路径。
 * 文件名带内容 sha256 ⇒ 内容变了 URL 就变，浏览器不会拿旧版本。
 * 动态 script 不 delay window.load ⇒ 平台 play 页的 8 秒 iframe 超时只等主文档；
 * 链式 onload 保证 22+ 依赖顺序与内联时代完全一致。早期同步脚本仍内联，
 * 因为它必须在 #fx-shell 解析之前挂 data-fx-boot 防闪属性与 UI 缩放。
 */
const EXTERNAL_DIR = 'assets';
let cachedBundle = null;

function buildBundle() {
  if (cachedBundle) return cachedBundle;
  const { styles, markup, script } = extractMetaPage();
  // item.xlsx owns identity (name / item_type / stack_size); weapon.xlsx owns
  // combat attributes (quality / damage / weapon_subtype). Join by id before
  // handing rows to registerItemDefs(), so quality-based colours and damage
  // numbers do not silently disappear after the table split.
  const itemRows = generatedRows('item.ts', 'item');
  const weaponRows = generatedRows('weapon.ts', 'weapon');
  const weaponsById = new Map(weaponRows.map((r) => [String(r.id), r]));
  // 防具耐久上限（部位 × 品质）：与 `run-inventory.ts::ensureItemCatalog` 同一份 join 键。
  const armorRows = generatedRows('equip_durability.ts', 'equip_durability');
  const armorMax = new Map(armorRows.map((r) => [`${r.equip}:${r.quality}`, r.durability]));
  // `item.xlsx` 现在拥有全部公共属性（品质 / 卖价 / 体积 / 描述 / lore）；
  // `weapon.xlsx` 只补战斗属性，按 id join 后一次性交给 registerItemDefs()。
  const rows = itemRows.map((r) => {
    const w = weaponsById.get(String(r.id));
    return {
      ...r,
      damage_min: w ? w.damage_min : 0,
      damage_max: w ? w.damage_max : 0,
      spell_min: w ? w.spell_min : 0,
      spell_max: w ? w.spell_max : 0,
      weapon_subtype: w ? w.weapon_subtype : null,
      // 耐久上限：武器读 weapon.xlsx，防具读 equip_durability.xlsx（部位 × 品质）。
      // 局外装备槽细条 / 信息卡 / 工坊修理都认这一个字段，当前值在物品实例上。
      durability: w ? w.durability
        : (r.equip && r.equip !== 'weapon' && r.quality
          ? armorMax.get(`${r.equip}:${r.quality}`) : undefined),
    };
  });
  // 星图 / 等级：节点坐标、前置、花费、经验曲线全部来自 Excel 生成物，
  // 由壳层注入给局外页面，`meta-ui/index.html` 里没有第二份数值副本。
  const levelRows = generatedRows('level.ts', 'level');
  const starRows = generatedRows('starmap.ts', 'starmap');
  const constellationRows = generatedRows('constellation.ts', 'constellation');
  const affixRows = generatedRows('affix.ts', 'affix');
  // 词条条数 / 防具首饰主词条区间：局外 GM 一键发装备要走与局内掉落同一份掷值
  // 规则（`meta-ui/main-stat.js`），所以这两张表也必须注入给页面，不能在页面里再写一份数值。
  const affixSlotRows = generatedRows('affix_slot.ts', 'affix_slot');
  const equipMainRows = generatedRows('equip_main.ts', 'equip_main');
  // 技能 / 被动描述 / 人物属性：星图悬浮卡按 skill_id 读 skill.xlsx 的 hint、
  // 按 passive_id 读 passive.xlsx 的 hint（单一数据源，不在 starmap.xlsx 里复制
  // 第二份文案）；仓库页的属性面板读 attribute / combat_rule。
  const skillRows = generatedRows('skill.ts', 'skill');
  const passiveRows = generatedRows('passive.ts', 'passive');
  const attributeRows = generatedRows('attribute.ts', 'attribute');
  // 商店价目表（设计 5.2）：补给与保险格扩容的价格 / 件数 / 档位全在这里，
  // 页面只显示，不写数字。
  const shopRows = generatedRows('shop.ts', 'shop');
  // 仓库解锁价目（第 2 / 3 页）：与 shop 分开一张表，解锁入口只在三个仓库图标上，
  // 商店面板不会把它渲染成商品卡。
  const stashRows = generatedRows('stash.ts', 'stash');
  // 工坊价目（设计 5.2）：重铸价 / 次数上限 / 修单价 / 涨价系数 / 上限损耗比例。
  // 页面的工坊面板只显示这些数，自己一个数字都不写。
  const workshopRows = generatedRows('workshop.ts', 'workshop');
  // 消耗品效果（2026-12-09）：三档局内维修锉刀的 repair_amount / repair_seconds
  // 从这里进壳层，页面据此判断「拖到装备槽 = 起手维修」而不是尝试穿戴。
  const consumableRows = generatedRows('consumable.ts', 'consumable');
  // 局内 GM 召唤的怪物清单：只从 monster.xlsx 的生成物读，页面不写第二份 id/名称。
  const monsterRows = generatedRows('monster.ts', 'monster');
  const ruleRow = generatedRows('combat_rule.ts', 'combat_rule')[0];
  const starRule = {
    mainline_star_points: ruleRow.mainline_star_points,
    explore_star_points: ruleRow.explore_star_points,
  };
  const sources = [
    'meta-ui/index.html', 'meta-ui/voxel.js', 'meta-ui/collectible-atlas.js', 'meta-ui/inventory.js',
    'meta-ui/account.js', 'meta-ui/talent.js', 'meta-ui/affix.js', 'meta-ui/main-stat.js', 'meta-ui/trade.js',
    'meta-ui/shop.js', 'meta-ui/stash.js', 'meta-ui/stash-sort.js', 'meta-ui/workshop.js',
    'meta-ui/auth-client.js',
    'meta-ui/save-client.js',
    'meta-ui/platform-store.js',
    'meta-ui/shell.css', 'meta-ui/shell-bridge.js', 'meta-ui/net-bridge.js',
    'assets/resource/generated/item.ts',
    'assets/resource/generated/weapon.ts',
    'assets/resource/generated/shop.ts',
    'assets/resource/generated/stash.ts',
    'assets/resource/generated/workshop.ts',
    'assets/resource/generated/consumable.ts',
    'assets/resource/generated/affix.ts',
    'assets/resource/generated/affix_slot.ts',
    'assets/resource/generated/equip_main.ts',
    'assets/resource/generated/level.ts',
    'assets/resource/generated/starmap.ts',
    'assets/resource/generated/constellation.ts',
    'assets/resource/generated/combat_rule.ts',
    'assets/resource/generated/skill.ts',
    'assets/resource/generated/passive.ts',
    'assets/resource/generated/attribute.ts',
    'assets/resource/generated/monster.ts',
    'scripts/build-sfx.mjs',
  ];
  // 运行时音效由 build-sfx.mjs 从 wav 派生，wav 变了壳层必须过期重注。
  // 二进制不能用 utf8 read() 参与 hash，这里按文件名顺序喂原始字节。
  const sfxDir = path.join(root, 'assets/library/sfx');
  const sfxFiles = readdirSync(sfxDir).filter((f) => f.endsWith('.wav')).sort();
  const hash = createHash('sha256').update(sources.map((f) => read(f)).join('\n---\n'));
  for (const f of sfxFiles) hash.update(`\n---sfx:${f}---\n`).update(readFileSync(path.join(sfxDir, f)));
  const digest = hash.digest('hex');
  const sfx = sfxWavScript(root);
  // 壳层全部脚本按内联时代的**原顺序**外置；引导脚本用链式 onload 动态注入，
  // 动态 script 不 delay window.load ⇒ 平台 play 页 8 秒自动失败判定不再被壳层拖住。
  // 顺序由 onload 链保证，与 parser-inserted 同步脚本语义一致。
  const scriptSources = [
    { label: 'metashell', content: `window.MetaShell = {
  authoredItems: ${JSON.stringify(rows)},
  affix: ${JSON.stringify(affixRows)},
  affixSlot: ${JSON.stringify(affixSlotRows)},
  equipMain: ${JSON.stringify(equipMainRows)},
  shop: ${JSON.stringify(shopRows)},
  stash: ${JSON.stringify(stashRows)},
  workshop: ${JSON.stringify(workshopRows)},
  consumable: ${JSON.stringify(consumableRows)},
  levels: ${JSON.stringify(levelRows)},
  starmap: ${JSON.stringify(starRows)},
  constellations: ${JSON.stringify(constellationRows)},
  starRule: ${JSON.stringify(starRule)},
  skills: ${JSON.stringify(skillRows)},
  passives: ${JSON.stringify(passiveRows)},
  attributes: ${JSON.stringify(attributeRows)},
  monsters: ${JSON.stringify(monsterRows)},
  combatRule: ${JSON.stringify(ruleRow)}
};` },
    { label: 'voxel', content: read('meta-ui/voxel.js') },
    { label: 'atlas', content: read('meta-ui/collectible-atlas.js') },
    { label: 'inventory', content: read('meta-ui/inventory.js') },
    { label: 'account', content: read('meta-ui/account.js') },
    { label: 'talent', content: read('meta-ui/talent.js') },
    { label: 'affix', content: read('meta-ui/affix.js') },
    { label: 'main-stat', content: read('meta-ui/main-stat.js') },
    { label: 'trade', content: read('meta-ui/trade.js') },
    { label: 'shop', content: read('meta-ui/shop.js') },
    { label: 'stash', content: read('meta-ui/stash.js') },
    { label: 'stash-sort', content: read('meta-ui/stash-sort.js') },
    { label: 'workshop', content: read('meta-ui/workshop.js') },
    { label: 'auth-client', content: read('meta-ui/auth-client.js') },
    { label: 'save-client', content: read('meta-ui/save-client.js') },
    { label: 'match-client', content: read('meta-ui/match-client.js') },
    { label: 'meta', content: script },
    { label: 'platform-store', content: read('meta-ui/platform-store.js') },
    { label: 'sfx', content: sfx.script },
    { label: 'shell-bridge', content: read('meta-ui/shell-bridge.js') },
    { label: 'net-bridge', content: read('meta-ui/net-bridge.js') },
    { label: 'match-flow', content: read('meta-ui/match-flow.js') },
  ];
  const assets = scriptSources.map((entry) => ({
    label: entry.label,
    path: `${EXTERNAL_DIR}/fx-${entry.label}-${createHash('sha256').update(entry.content).digest('hex').slice(0, 12)}.js`,
    content: entry.content,
  }));
  const loader = `<script>(function () {
  // 动态注入：这些 script 不参与 delay-the-load-event，iframe onLoad 只等主文档与
  // 早期同步脚本。链式 onload 保持 22+ 依赖的原有顺序；单个失败只记错误不中断链，
  // 与内联时代 <script src> 404 后后续脚本照常执行的语义一致。
  var files = ${JSON.stringify(assets.map((a) => a.path))};
  var i = 0;
  function next() {
    if (i >= files.length) {
      // bootScreen() 在 meta 大脚本末尾；若引擎已第一帧 ready 它会直接 return，
      // 不会移除首帧防闪属性。这里补偿一次，避免 #fx-shell 永久隐身。
      var r = document.documentElement;
      if (r.getAttribute('data-forgeax-input') === 'open' && r.getAttribute('data-fx-boot') === 'pending') {
        r.removeAttribute('data-fx-boot');
      }
      // 链完成 = 22 个壳层脚本全部就绪（含 platform-store.js 的 mountPlatformStore）。
      // 外置版 DOMContentLoaded 早已过去，meta 大脚本里的 bootIdentity() 若立刻
      // 进游客会拿不到挂载点 ⇒ 存档桥挂不上、刷新即空仓库。用这个事件补挂一次。
      try { window.dispatchEvent(new Event('fx-shell-ready')); } catch (e) {}
      return;
    }
    var src = files[i++];
    var el = document.createElement('script');
    el.src = src;
    el.onload = next;
    el.onerror = function () {
      try { console.error('[shell] external script failed: ' + src); } catch (e) {}
      next();
    };
    (document.body || document.head).appendChild(el);
  }
  // 实测（Chrome）：在 load 之前插入的动态 script 仍会被计入文档的 load 等待，
  // 所以必须等 window.load 触发后再开始链式注入 —— iframe onLoad 才是真正的分界。
  if (document.readyState === 'complete') next();
  else window.addEventListener('load', next, { once: true });
})();</script>`;

  const block = `${BEGIN}
<!-- GENERATED by scripts/inject-shell.mjs - DO NOT EDIT.
     sources sha256: ${digest}
     Rebuild with: forgeax project build && node scripts/inject-shell.mjs -->
<style id="fx-meta-styles">
${scopeCss(styles)}
${read('meta-ui/shell.css')}
</style>
<script>(function () {
  // 启动加载页必须在 #fx-shell 解析之前就把它隐身：门禁 HTML 默认可见，
  // 而 bootScreen() 在大内联脚本里才跑，浏览器会先画出一帧登录界面
  // （"闪一下登录界面才进加载页"）。判据与 bootScreen() 同源，
  // 属性由 bootScreen() 在引擎第一帧 ready 时移除，CSS 见 shell.css。
  var docRoot = document.documentElement;
  if (document.getElementById('forgeax-loading')
      && docRoot.hasAttribute('data-forgeax-input')
      && docRoot.getAttribute('data-forgeax-input') !== 'open') {
    docRoot.setAttribute('data-fx-boot', 'pending');
    // 启动失败诊断：趁引擎加载阶段尽早收集错误证据（去重 + 计数），
    // 失败页只读取与归因，不改任何业务 / 引擎代码。上限 40 类，避免疯刷日志拖慢页面。
    window.__fxBootErrors = [];
    var fxErrLimit = 40;
    function fxErrText(a) {
      if (a instanceof Error) return (a.message || String(a)).slice(0, 240);
      if (a && typeof a === 'object') {
        try { return JSON.stringify(a).slice(0, 240); } catch (e) { return String(a).slice(0, 240); }
      }
      return String(a == null ? '' : a).slice(0, 240);
    }
    function fxErrPush(parts) {
      // 这段在模板字符串里：必须写 \\s，否则生成到 HTML 会变成 /s+/ 把原文里的 s 全吃掉。
      var text = parts.map(fxErrText).join(' ').replace(/\\s+/g, ' ').trim().slice(0, 240);
      if (!text) return;
      var key = text.slice(0, 160), list = window.__fxBootErrors;
      for (var i = 0; i < list.length; i++) {
        if (list[i].key === key) { list[i].count++; return; }
      }
      if (list.length < fxErrLimit) list.push({ key: key, text: text, count: 1 });
      else list[fxErrLimit - 1].count++; // 桶满了记在最后一类上，不丢总数
    }
    window.addEventListener('error', function (e) {
      var t = e && e.target;
      fxErrPush([e && (e.message || e.error) ? (e.message || e.error)
        : (t && (t.src || t.href) ? 'resource error: ' + (t.src || t.href) : 'error event')]);
    }, true);
    window.addEventListener('unhandledrejection', function (e) {
      fxErrPush(['unhandledrejection', e && e.reason]);
    });
    var fxOrigError = console.error;
    console.error = function () {
      try { fxErrPush(Array.prototype.slice.call(arguments)); } catch (e) { /* 收集器不能影响日志 */ }
      try { fxOrigError.apply(console, arguments); } catch (e) { /* 同理 */ }
    };
  }
  var raw = Math.min(window.innerWidth / 1280, window.innerHeight / 720);
  var s = 1 + 0.30 * Math.log2(Math.max(raw, 0.01));
  // 仓库页三区固定 930 逻辑高 + 上下 padding 160 = 1090；壳层逻辑视口高 = vh/s，
  // 所以必须 s <= vh/1090，否则内容撑高 #fx-shell 出滚动条、第三行的保险格
  // 被推到屏幕外（1080p 最明显）。2K/4K 的对数值本就低于该上限，不受影响。
  s = Math.min(s, window.innerHeight / 1090);
  document.documentElement.style.setProperty('--ui-root-scale', String(Math.max(0.75, Math.min(1.5, s))));
})();</script>
<div id="fx-shell">
${markup}
</div>
${loader}
${END}`;
  cachedBundle = { block, assets };
  return cachedBundle;
}

/** 全部外置资源的相对路径 + 内容，供打包 / 预览 / 验收目录复用。 */
export function externalAssets() {
  return buildBundle().assets.map(({ label, path, content }) => ({ label, path, content }));
}

/** 把外置资源写进以 index.html 所在目录为根的目标目录，返回写入的相对路径。 */
export function writeExternalAssets(targetDir) {
  const assets = externalAssets();
  const dir = path.join(targetDir, EXTERNAL_DIR);
  mkdirSync(dir, { recursive: true });
  // 只清理本脚本自己生成的 fx-*.js 旧版本，避免旧 hash 文件被 zip pack 带进发布包
  // 却不在 forgeax-dist.json 里；不碰引擎的其它 assets。
  const keep = new Set(assets.map((a) => path.basename(a.path)));
  for (const name of readdirSync(dir)) {
    if (/^fx-[a-z0-9-]+-[a-f0-9]{12}\.js$/.test(name) && !keep.has(name)) {
      unlinkSync(path.join(dir, name));
    }
  }
  for (const a of assets) writeFileSync(path.join(targetDir, a.path), a.content, 'utf8');
  return assets.map((a) => a.path);
}

/** --check 用：外置文件缺失或内容与当前源不一致都算壳层过期。 */
export function checkExternalAssets(targetDir) {
  const problems = [];
  for (const a of externalAssets()) {
    const file = path.join(targetDir, a.path);
    if (!existsSync(file)) { problems.push(`missing ${a.path}`); continue; }
    if (readFileSync(file, 'utf8') !== a.content) problems.push(`stale ${a.path}`);
  }
  return problems;
}

/**
 * Insert or refresh the meta shell block in ANY ForgeAX-generated HTML.
 * The 4174 dist injector below and scripts/package-with-shell.mjs (which patches
 * the packaged Web ZIP) share this single implementation, so the two entry
 * points can never drift apart.
 */
export function injectInto(html) {
  const { block } = buildBundle();
  const start = html.indexOf(BEGIN);
  const end = html.indexOf(END);
  const hasBlock = start >= 0 && end > start;
  if (!hasBlock && !html.includes('</body>')) {
    throw new Error('meta shell: HTML has neither an existing block nor a </body> anchor');
  }
  return hasBlock
    ? html.slice(0, start) + block + html.slice(end + END.length)
    : html.replace('</body>', `${block}\n</body>`);
}

export function hasShellBlock(html) {
  const start = html.indexOf(BEGIN);
  const end = html.indexOf(END);
  return start >= 0 && end > start;
}

function main() {
  const check = process.argv.includes('--check');
  // 供 CommonJS 验收脚本复用：把全部外置资源写进指定目录（其 index.html 同级）。
  const emitAt = process.argv.indexOf('--emit-assets');
  if (emitAt >= 0) {
    const dir = process.argv[emitAt + 1];
    if (!dir) { console.error('[FAIL] --emit-assets needs a target directory'); return 1; }
    const written = writeExternalAssets(path.resolve(dir));
    console.log(`[ OK ] ${written.length} external shell assets -> ${dir}`);
    return 0;
  }
  if (!existsSync(distHtml)) {
    console.error(`[FAIL] ${distHtml} missing; run forgeax project build first`);
    return 1;
  }
  const current = readFileSync(distHtml, 'utf8');
  const injected = injectInto(current);
  const hasBlock = hasShellBlock(current);

  if (check) {
    if (!hasBlock || current !== injected) {
      console.error('[FAIL] dist/index.html meta shell missing or stale; run node scripts/inject-shell.mjs');
      return 1;
    }
    const assetProblems = checkExternalAssets(path.dirname(distHtml));
    if (assetProblems.length) {
      console.error(`[FAIL] external shell assets: ${assetProblems.join(', ')}; run node scripts/inject-shell.mjs`);
      return 1;
    }
    console.log(`[ OK ] dist/index.html meta shell + ${externalAssets().length} external assets are up to date`);
    return 0;
  }

  // 外置资源每次都重写：内容与源文件同源，build 抹掉 dist 后也能自动补齐。
  const written = writeExternalAssets(path.dirname(distHtml));
  if (hasBlock && current === injected) {
    console.log(`[ OK ] already injected, no change (${written.length} external assets refreshed)`);
    return 0;
  }
  writeFileSync(distHtml, injected, 'utf8');
  console.log(`[ OK ] injected meta shell into dist/index.html (${injected.length} bytes) + ${written.length} external assets`);
  return 0;
}

// Only mutate dist/ when invoked directly. Importing this module must be side-effect
// free: package-with-shell.mjs imports injectInto() to patch a ZIP, not dist/.
const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) process.exitCode = main();
