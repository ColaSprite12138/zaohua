/**
 * Transpile the authoritative meta logic files into classic browser scripts,
 * so meta-ui/index.html works by double-clicking (file://), with no server, no
 * bundler and no CORS-restricted ES modules.
 *
 *   node scripts/build-meta-ui.mjs          # regenerate all meta-ui/*.js
 *   node scripts/build-meta-ui.mjs --check  # fail if any generated JS is stale
 *
 * The generated files are committed on purpose: the standalone page must open
 * without running a build first. `--check` is wired into the meta module's
 * incremental gate so source and generated JS can never drift.
 *
 * `account.js` is NOT referenced by the standalone page (that page stays a
 * serverless demo). scripts/inject-shell.mjs injects it into the 4174 shell,
 * where the platform KV save envelope and write queue live. There is NO local
 * adapter: outside the platform host the shell persists nothing.
 */
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const ts = require('typescript');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const targets = [
  {
    source: 'assets/meta/inventory.ts',
    output: 'meta-ui/inventory.js',
    global: 'MetaInventory',
  },
  {
    source: 'assets/meta/account.ts',
    output: 'meta-ui/account.js',
    global: 'MetaAccount',
  },
  {
    // 账号客户端（登录 / 注册 / 会话）。零 import，所以单测和页面共用同一份；
    // 网络与 WebCrypto 全部通过 deps 注入，Node 里可以用假 fetch 跑全流程。
    source: 'assets/meta/auth-client.ts',
    output: 'meta-ui/auth-client.js',
    global: 'MetaAuth',
  },
  {
    // 云存档客户端（读 / 写 /api/v1/save）。零 import，单测用假 fetch 跑全流程。
    // 存在的理由：没有造化平台宿主时 platform-store 的 queue 恒为 null，
    // persist() 全是空操作 —— 这里就是补上那个 adapter。
    source: 'assets/meta/save-client.ts',
    output: 'meta-ui/save-client.js',
    global: 'MetaSave',
  },
  {
    // 星图规则（点数 / 路径约束 / 免费洗点 / 升级结算）。零 import，所以局外页面
    // 与 4174 注入壳层共用同一份逻辑；节点与等级数据由宿主注入（inject-shell）。
    source: 'assets/talent/index.ts',
    output: 'meta-ui/talent.js',
    global: 'MetaTalent',
  },
  {
    // 装备词条（设计 7.1 / 7.2）。零 import：词条池由宿主注入（`MetaShell.affix`），
    // 信息卡与重铸面板都调这一份，绝不复制「同 stat 不重复」这类规则。
    source: 'assets/meta/affix.ts',
    output: 'meta-ui/affix.js',
    global: 'MetaAffix',
  },
  {
    // 主词条 / 词条掷值的唯一规则库（零 import）：局内掉落与局外 GM 一键发装备
    // 共用同一份 makeRng / rollMainStatFrom / affixEquipKindOf，表行由宿主注入。
    source: 'assets/meta/main-stat.ts',
    output: 'meta-ui/main-stat.js',
    global: 'MetaMainStat',
  },
  {
    // 收藏品卖出（设计 5.1）：物品目录由宿主注入（`MetaShell.authoredItems`）。
    // 规则零 import，所以单测与页面用的是同一份。
    source: 'assets/meta/trade.ts',
    output: 'meta-ui/trade.js',
    global: 'MetaTrade',
  },
  {
    // 整理仓库的紧凑装箱（2026-12-11）。零 import：物品规格 / 品质顺序由页面
    // 传入，页面与单测共用这一份，不在 index.html 内复制装箱规则。
    source: 'assets/meta/stash-sort.ts',
    output: 'meta-ui/stash-sort.js',
    global: 'MetaStashSort',
  },
  {
    // 商店（设计 5.2 的金币出口）：价目表由宿主注入（`MetaShell.shop`）。
    // 起始金币 `STARTING_GOLD` 也在这里 —— 页面与平台存档都读它，没有第二份。
    source: 'assets/meta/shop.ts',
    output: 'meta-ui/shop.js',
    global: 'MetaShop',
  },
  {
    // 仓库解锁价目（第 2 / 3 页）：价格来自 tables/stash.xlsx 的注入行，
    // 这里只有「先价后钱再解锁」的规则，页面与单测共用同一份。
    source: 'assets/meta/stash.ts',
    output: 'meta-ui/stash.js',
    global: 'MetaStash',
  },
  {
    // 工坊（设计 5.2 的后两个金币出口）：重铸价与修理单价由宿主注入
    // （`MetaShell.workshop`）。掷词条是页面注入的，所以这里也不认识 affix.ts。
    source: 'assets/meta/workshop.ts',
    output: 'meta-ui/workshop.js',
    global: 'MetaWorkshop',
  },
  {
    // 撮合客户端（搜打撤 PVP）。零 import，单测用假 fetch 跑全流程；
    // `decideNext()` 是纯函数 —— 轮询循环里最容易写错的「host 建房 / guest 等房」
    // 那条分支，就是靠它单测覆盖的。
    source: 'assets/meta/match-client.ts',
    output: 'meta-ui/match-client.js',
    global: 'MetaMatch',
  },
  {
    // The voxel model library is import-free by design, so the standalone page
    // can draw the very same item models the game draws -- one art authority,
    // no duplicated shapes and no bitmaps to keep in sync.
    source: 'assets/game/voxel.ts',
    output: 'meta-ui/voxel.js',
    global: 'MetaVoxel',
  },
  {
    // 77 AI collectible icons: the baked atlas (base64 + rects) is shared with
    // the in-run Worker, so the standalone page and the game read one authority.
    source: 'assets/game/collectible-atlas.generated.ts',
    output: 'meta-ui/collectible-atlas.js',
    global: 'MetaCollectibleAtlas',
    atlas: true,
  },
];

/** Standalone-page twin of assets/game/collectible-atlas.ts (global, zero import). */
function generatedForAtlas(target) {
  const source = readFileSync(path.join(root, target.source), 'utf8');
  const b64 = source.match(/COLLECTIBLE_ATLAS_PNG_BASE64 = '([^']+)'/)?.[1];
  const body = source.match(/Object\.freeze\(\{([\s\S]*?)\}\);/)?.[1];
  if (!b64 || !body) throw new Error(`cannot read baked atlas from ${target.source}`);
  const digest = createHash('sha256').update(source).digest('hex');
  const banner = `/* GENERATED FILE — DO NOT EDIT.
 * Source of truth: ${target.source} (bake: python scripts/bake_collectible_atlas.py)
 * Regenerate: node scripts/build-meta-ui.mjs
 * Source SHA-256: ${digest}
 */\n`;
  return `${banner}(function (root) {
"use strict";
var B64 = '${b64}';
var RECTS = Object.freeze({${body}});
var bitmap = null;
var started = false;
var onReady = null;
root.${target.global} = {
  ready: function () { return bitmap !== null; },
  /* onReady 只登记一次：paintArt 会被几十个格子各调一次，但解码完成后
     只需触发一次重画，否则每个格子都会引发一整轮 render。 */
  load: function (cb) {
    if (bitmap === null && !onReady && typeof cb === 'function') onReady = cb;
    if (started) return;
    started = true;
    try {
      var bin = atob(B64);
      var bytes = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      var blob = new Blob([bytes], { type: 'image/png' });
      createImageBitmap(blob).then(function (d) {
        bitmap = d;
        if (onReady) { var fn = onReady; onReady = null; try { fn(); } catch (e) {} }
      }, function () { bitmap = null; });
    } catch (e) { bitmap = null; }
  },
  draw: function (g, id, x, y, w, h) {
    var r = RECTS[id];
    if (bitmap === null || r === undefined) return false;
    var s = Math.min(w / r.w, h / r.h);
    var dw = Math.max(1, Math.round(r.w * s));
    var dh = Math.max(1, Math.round(r.h * s));
    g.imageSmoothingEnabled = false;
    g.drawImage(bitmap, r.x, r.y, r.w, r.h,
      Math.round(x + (w - dw) / 2), Math.round(y + (h - dh) / 2), dw, dh);
    return true;
  }
};
})(typeof window !== 'undefined' ? window : globalThis);
`;
}

function generatedFor(target) {
  const source = readFileSync(path.join(root, target.source), 'utf8');
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      strict: true,
      removeComments: false,
    },
    fileName: path.basename(target.source),
    reportDiagnostics: true,
  });
  const fatal = (transpiled.diagnostics ?? [])
    .filter((d) => d.category === ts.DiagnosticCategory.Error);
  if (fatal.length > 0) {
    for (const d of fatal) {
      console.error(ts.flattenDiagnosticMessageText(d.messageText, '\n'));
    }
    process.exit(1);
  }
  const digest = createHash('sha256').update(source).digest('hex');
  const banner = `/* GENERATED FILE — DO NOT EDIT.
 * Source of truth: ${target.source}
 * Regenerate: node scripts/build-meta-ui.mjs
 * Source SHA-256: ${digest}
 */\n`;
  return `${banner}(function (root) {
"use strict";
var module = { exports: {} };
var exports = module.exports;
${transpiled.outputText}
root.${target.global} = module.exports;
})(typeof window !== 'undefined' ? window : globalThis);
`;
}

const check = process.argv.includes('--check');
let failed = false;
for (const target of targets) {
  const outputPath = path.join(root, target.output);
  const generated = target.atlas ? generatedForAtlas(target) : generatedFor(target);
  if (check) {
    if (!existsSync(outputPath) || readFileSync(outputPath, 'utf8') !== generated) {
      console.error(`[FAIL] ${target.output} is missing or stale vs ${target.source}; regenerate it.`);
      failed = true;
    } else {
      console.log(`[ OK ] ${target.output} matches ${target.source}`);
    }
  } else {
    writeFileSync(outputPath, generated, 'utf8');
    console.log(`[ OK ] wrote ${target.output} (${generated.length} bytes)`);
  }
}
process.exitCode = failed ? 1 : 0;
