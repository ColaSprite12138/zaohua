#!/usr/bin/env node
/**
 * 表改动 → 常驻宿主 的一条龙（2026-11-30）。
 *
 * 为什么需要它：游戏运行时读的是 `assets/resource/generated/skill.ts`，
 * **不是 skill.xlsx**；而 `pvp-host.mjs::rebuild()` 只打包 / 解压 / 编译房间服务 /
 * 注入壳层，**不跑 export_tables.py**。所以「改完 xlsx 直接重启宿主」永远看不到新数值。
 * 另外 Excel 另存常把数值格写成 sharedStrings 文本，直接导出会得到 `cast_time: "1.0"`
 * 这种字符串，读条会错乱 —— 本脚本先把数值列里所有「数字文本」统一转回数值格。
 *
 * 用法（在仓库根目录，任意 PATH 环境）：
 *   node scripts/apply-table-and-host.mjs
 *
 * 步骤：修数值单元格 → export_tables.py → --check（不过就停）→ pvp-host rebuild
 *       → stop → start。可重复执行；不会硬编码任何技能的具体数值。
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function pickPython() {
  for (const [cmd, prefix] of [['python', []], ['py', ['-3']]]) {
    const probe = spawnSync(cmd, [...prefix, '--version'], { cwd: root, encoding: 'utf8' });
    if (probe.status === 0) return { cmd, prefix };
  }
  throw new Error('找不到 python（试过 python / py -3）');
}
const PY = pickPython();

function run(label, cmd, args, { allowFail = false } = {}) {
  console.log(`\n=== ${label} ===`);
  const r = spawnSync(cmd, args, { cwd: root, encoding: 'utf8' });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (!allowFail && r.status !== 0) {
    console.error(`[FAIL] ${label} 退出码 ${r.status}，后续步骤已中止`);
    process.exit(1);
  }
  return r;
}

/** 把 skill.xlsx 数值列里被 Excel 存成文本的单元格转回 <c t="n"><v>数字</v></c>。 */
const PY_FIX = `
import sys, zipfile, xml.etree.ElementTree as ET, os
p = sys.argv[1]
NS = '{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'
ET.register_namespace('', NS[1:-1])
ET.register_namespace('r', 'http://schemas.openxmlformats.org/officeDocument/2006/relationships')
ET.register_namespace('mc', 'http://schemas.openxmlformats.org/markup-compatibility/2006')
ET.register_namespace('x14ac', 'http://schemas.microsoft.com/office/spreadsheetml/2009/9/ac')
z = zipfile.ZipFile(p)
data = {n: z.read(n) for n in z.namelist()}
z.close()
root = ET.fromstring(data['xl/worksheets/sheet1.xml'])
NUM_COLS = {'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'M'}
shared = []
if 'xl/sharedStrings.xml' in data:
    sr = ET.fromstring(data['xl/sharedStrings.xml'])
    for si in sr.iter(NS + 'si'):
        shared.append(''.join(t.text or '' for t in si.iter(NS + 't')))
changed = []
for row in root.iter(NS + 'row'):
    if row.get('r') == '1':
        continue
    for c in list(row):
        col = ''.join(ch for ch in c.get('r', '') if ch.isalpha())
        if col not in NUM_COLS:
            continue
        t = c.get('t')
        val = None
        if t == 's':
            v = c.find(NS + 'v')
            if v is not None and v.text is not None:
                idx = int(v.text)
                val = shared[idx] if idx < len(shared) else None
        elif t == 'inlineStr':
            it = c.find(NS + 'is/' + NS + 't')
            val = it.text if it is not None else None
        if val is None:
            continue
        try:
            num = float(val)
        except ValueError:
            continue
        text = str(int(num)) if num.is_integer() else str(num)
        for ch in list(c):
            c.remove(ch)
        c.set('t', 'n')
        ET.SubElement(c, NS + 'v').text = text
        changed.append(c.get('r'))
if changed:
    tmp = p + '.tmp'
    with zipfile.ZipFile(tmp, 'w', zipfile.ZIP_DEFLATED) as out:
        for n, blob in data.items():
            out.writestr(n, ET.tostring(root, encoding='utf-8', xml_declaration=True)
                         if n == 'xl/worksheets/sheet1.xml' else blob)
    os.replace(tmp, p)
print('数值文本单元格已修正:', ', '.join(changed) if changed else '(无需修正)')
`;

const table = 'assets/resource/tables/skill.xlsx';
run('① 修正表里被存成文本的数值单元格', PY.cmd, [...PY.prefix, '-c', PY_FIX, table]);
run('② 重导出 generated/', PY.cmd, [...PY.prefix, 'scripts/export_tables.py']);
run('③ 导出物一致性（不过就停）', PY.cmd, [...PY.prefix, 'scripts/export_tables.py', '--check']);

// 自证：把生成物里 foam_bind 的那一行打出来，避免「看似跑完其实还是旧值」。
const gen = readFileSync(path.join(root, 'assets/resource/generated/skill.ts'), 'utf8');
const line = gen.split('\n').find((l) => l.includes('"foam_bind"'));
console.log('\n=== ④ 生成物自证 ===');
console.log(line ? line.trim().slice(0, 220) : '[FAIL] 生成物里找不到 foam_bind');
if (!line || !/cast_time:\s*\d+(?:\.\d+)?\s*,/.test(line)) {
  console.error('[FAIL] foam_bind 的 cast_time 不是数值（可能仍是文本），终止（不重建宿主）');
  process.exit(1);
}

const NODE = process.execPath;
run('⑤ 重建常驻宿主产物（rebuild 不含表导出，必须排在 ②③ 之后）',
  NODE, ['scripts/pvp-host.mjs', 'rebuild']);
run('⑥ 停掉旧宿主', NODE, ['scripts/pvp-host.mjs', 'stop'], { allowFail: true });
run('⑦ 拉起新宿主', NODE, ['scripts/pvp-host.mjs', 'start']);

console.log('\n[ OK ] 一条龙完成：表 → 生成物 → check → 产物 → 宿主 全部刷新');
