// 注册用户名脏字校验自测：起内存库，样本词运行时从词库读取，仓库里不落任何词表内容。
// 跑法：VOCAB_PATH=/path/to/vocabulary.txt node test/word-filter.mjs

import assert from 'node:assert/strict'
import fs from 'node:fs'

const file = process.env.VOCAB_PATH
if (!file) throw new Error('需要 VOCAB_PATH 指向词库文件')

// 先设好路径再动态 import：模块顶层的启动加载就读到这份词库。
const { loadWordFilter, containsBlockedWord, normalizeForFilter } = await import('../src/word-filter.mjs')
const { accountRegister } = await import('../src/auth.mjs')
const db = await import('../src/db.mjs')

let pass = 0
const fails = []
function ok (cond, name) {
  if (cond) { pass++; console.log('  ✓', name); return }
  fails.push(name)
  console.log('  ✗', name)
}

const NAME_RE = /^[\p{L}\p{N}_-]+$/u
const cols = fs.readFileSync(file, 'utf8').split(/\r?\n/)
  .map(l => l.trim().split(/ {2,}/))
  .filter(c => c.length === 5)
const raw = cols.map(c => c[1])
const clean = [...new Set(raw.map(normalizeForFilter))]
  .filter(w => w.length >= 2 && w.length <= 20 && NAME_RE.test(w))
const latin = clean.find(w => /^[a-z0-9_-]+$/.test(w) && w.length >= 3 && w.length <= 10)
const short = clean.find(w => w.length <= 8)
const placeholder = [...new Set(raw.map(normalizeForFilter))]
  .find(w => w.includes('?') && w.length <= 20 && w.split('?').every(p => p === '' || NAME_RE.test(p)))

console.log('\n[1] 词库加载')
{
  const r = loadWordFilter(file)
  ok(r.ok === true, '词库加载成功')
  ok(r.count > 70000, `词条数 ${r.count} > 70000`)
  ok(r.patterns > 0, `占位符规则 ${r.patterns} 条已编译`)
}

console.log('\n[2] 命中口径（子串 / 小写 / NFKC 全角 / ? 占位）')
{
  ok(!!short && containsBlockedWord(short), '词库词本身命中')
  ok(!!short && containsBlockedWord('x' + short + 'y'), '嵌在其它字符中间也命中（子串）')
  ok(!!latin && containsBlockedWord(latin.toUpperCase()), '大写变体命中（小写折叠）')
  const fullwidth = latin && latin.replace(/[!-~]/g, ch => String.fromCharCode(ch.charCodeAt(0) + 0xFEE0))
  ok(!!fullwidth && containsBlockedWord(fullwidth), '全角变体命中（NFKC 归一化）')
  const filled = placeholder && placeholder.replace(/\?/g, 'ξ')
  ok(!!filled && containsBlockedWord(filled), '? 占位按任意单字符命中')
}

console.log('\n[3] 缺库 fail-open')
{
  const r = loadWordFilter(file + '.definitely-missing')
  ok(r.ok === false && r.count === 0, '读不到词库时返回 ok:false')
  ok(!!short && containsBlockedWord(short) === false, '读不到词库时放行')
  loadWordFilter(file)
}

console.log('\n[4] 注册链路')
{
  db.open(':memory:')
  let err = null
  try {
    await accountRegister({ username: short, password: 'test-pass-1234' })
  } catch (e) { err = e }
  ok(err?.status === 400 && err?.code === 'username_blocked', '脏字注册返回 400 username_blocked')
  ok(err?.message === '用户名含有不合规内容，请更换', '错误文案为通用提示，不含命中的词')

  // 正常名：从候选里挑第一个不命中的，避免词库更新后测试自己变成脏字名。
  const candidate = ['Player2026', 'Runner_2026', 'ZxqTest2026'].find(n => !containsBlockedWord(n))
  assert.ok(candidate, '需要一个不命中词库的正常用户名样本')
  const out = await accountRegister({ username: candidate, password: 'test-pass-1234' })
  ok(out.token && out.username === candidate, '正常用户名照常注册成功')
}

console.log(`\n通过 ${pass}，失败 ${fails.length}`)
if (fails.length) { console.error(fails.join('\n')); process.exit(1) }
