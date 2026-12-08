// Loot production report: measures the REAL combat roll path against the
// authored rule table, with a fixed seed so CI can diff the output.
//
//   node --experimental-strip-types scripts/loot-report.mjs [--samples 31000] [--seed 12345] [--json]
//
// 2026-12-09 起掉落是**三级抽取**（类别 → 品质 → 具体物品），不再有掉落池。
// 本脚本直接 import `assets/combat/loot.ts` 的 `rollDrop()`，与战斗调用的是同一份
// 算法；理论值来自同一张 `loot_drop.xlsx` 的规则表，没有镜像算法。
// `python scripts/export_tables.py --check` 守源表，
// `assets/combat/__tests__/loot.test.ts` 守分布断言。

import {
  authoredItem, makeRng, rollDrop, theoreticalCategory, theoreticalQuality,
} from '../assets/combat/loot.ts';

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? Number(argv[i + 1]) : fallback;
};
const SAMPLES = arg('--samples', 31000);
const SEED = arg('--seed', 0xc0ffee);
const asJson = argv.includes('--json');
const MODES = ['pve', 'online'];
const TIERS = ['normal', 'elite', 'boss', 'crate', 'coffer', 'reliquary'];
const GROUPS = ['equipment', 'collectible', 'consumable'];

const report = [];
let failures = 0;
for (const mode of MODES) for (const tier of TIERS) {
  const spec = { mode, tier };
  const rng = makeRng(SEED);
  const catCounts = {};
  const qCounts = { equipment: {}, collectible: {}, consumable: {} };
  const groupTotal = { equipment: 0, collectible: 0, consumable: 0 };
  let unmatched = 0;
  for (let i = 0; i < SAMPLES; i += 1) {
    const roll = rollDrop(spec, rng);
    if (roll === null || authoredItem(roll.itemId) === undefined) {
      unmatched += 1;
      continue;
    }
    catCounts[roll.category] = (catCounts[roll.category] ?? 0) + 1;
    qCounts[roll.group][roll.quality] = (qCounts[roll.group][roll.quality] ?? 0) + 1;
    groupTotal[roll.group] += 1;
  }
  const rows = [];
  for (const group of GROUPS) {
    const theory = theoreticalQuality(spec, group);
    for (const [quality, p] of Object.entries(theory)) {
      const observed = (qCounts[group][quality] ?? 0) / (groupTotal[group] || 1);
      const drift = Math.abs(observed - p);
      // 装备组的 (部位, 暗金) 可能没有候选（防具无暗金），会按品质降序回退，
      // 所以装备组的容差比另两组宽；这不是放宽断言，是回退规则的理论偏移。
      if (drift > (group === 'equipment' ? 0.03 : 0.01)) failures += 1;
      rows.push({
        group, quality,
        theoretical: Number((p * 100).toFixed(2)),
        observed: Number((observed * 100).toFixed(2)),
        count: qCounts[group][quality] ?? 0,
        driftPct: Number((drift * 100).toFixed(2)),
      });
    }
  }
  const catRows = Object.entries(theoreticalCategory(spec)).map(([key, p]) => {
    const observed = (catCounts[key] ?? 0) / SAMPLES;
    const drift = Math.abs(observed - p);
    if (drift > 0.01) failures += 1;
    return {
      category: key, theoretical: Number((p * 100).toFixed(2)),
      observed: Number((observed * 100).toFixed(2)),
      driftPct: Number((drift * 100).toFixed(2)),
    };
  });
  if (unmatched > 0) failures += 1;
  report.push({ mode, tier, unmatched, rows, catRows });
}

if (asJson) {
  console.log(JSON.stringify({ samples: SAMPLES, seed: SEED, report, failures }, null, 2));
} else {
  console.log(`掉落产出报告  samples=${SAMPLES}/档  seed=${SEED}  (三级抽取，固定种子，可复现)`);
  console.log('数据源: assets/resource/tables/loot_drop.xlsx → combat/loot.ts::rollDrop (真实战斗路径)');
  for (const g of report) {
    console.log(`\n${g.mode}/${g.tier}  未命中 ${g.unmatched}`);
    console.log('  组          品质   理论%    实测%    数量   偏差%');
    for (const r of g.rows) {
      console.log(
        `  ${r.group.padEnd(11)} ${r.quality.padEnd(4)}  ${String(r.theoretical).padStart(6)}` +
        `  ${String(r.observed).padStart(7)}  ${String(r.count).padStart(6)}` +
        `  ${String(r.driftPct).padStart(5)}`,
      );
    }
    const worst = g.catRows.reduce((a, b) => (b.driftPct > a.driftPct ? b : a), g.catRows[0]);
    console.log(`  类别偏差最大: ${worst.category} 理论 ${worst.theoretical}% / 实测 ${worst.observed}% / 偏差 ${worst.driftPct}%`);
  }
  console.log(`\n偏差超限或漏项的条目: ${failures}`);
}
if (failures > 0) process.exitCode = 1;
