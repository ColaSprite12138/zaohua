// 注册用户名脏字校验：词库不进仓库、不进前端、不进 HTTP 响应。
//
// 词库由运维放在服务本机，默认 ./data/vocabulary.txt
// （systemd WorkingDirectory=/opt/colasprite-api，即 /opt/colasprite-api/data/vocabulary.txt），
// 可用 VOCAB_PATH 覆盖。deploy/push.sh 只推 src/*.mjs，不会带走词库文件。
// 源文件格式：每行 5 列、2 个以上空格分隔 —— 类别码 / 词 / 属性位 ×3。
//
// 加载失败按已确认口径 fail-open：放行注册并留启动日志，不让交易/存档服务跟着挂。
//
// 判定口径（已确认）：子串包含 + 小写折叠 + Unicode NFKC 归一化。
// 用户名规则仍是 2–20 位、仅中英文数字 _ -，所以超长词 / 带符号词在加载时直接丢掉：
// 它们永远不可能出现在合法用户名里。含 '*' 的条目按口径丢弃；含 '?' 的条目按
// 「每个 ? 匹配任意单字符」编译成正则。

import fs from 'node:fs'

const DEFAULT_PATH = './data/vocabulary.txt'
const NAME_RE = /^[\p{L}\p{N}_-]+$/u
const MAX_LEN = 20

let words = new Set()
let patterns = []
let loaded = 0

export function normalizeForFilter (s) {
  return String(s || '').normalize('NFKC').toLowerCase()
}

function escapeRe (s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 幂等：服务启动时自动调一次；测试可以指定路径重载。 */
export function loadWordFilter (file = process.env.VOCAB_PATH || DEFAULT_PATH) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    words = new Set()
    patterns = []
    loaded = 0
    console.error(`[word-filter] 词库不可读 (${file}): ${e.message}；注册校验按放行处理`)
    return { ok: false, count: 0 }
  }

  const next = new Set()
  const nextPatterns = []
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue
    const cols = line.trim().split(/ {2,}/)
    if (cols.length !== 5) continue
    const w = normalizeForFilter(cols[1])
    if (!w || w.length > MAX_LEN) continue
    if (w.includes('*')) continue
    if (w.includes('?')) {
      const parts = w.split('?')
      if (!parts.every(p => p === '' || NAME_RE.test(p))) continue
      nextPatterns.push(new RegExp(parts.map(escapeRe).join('.')))
      continue
    }
    if (!NAME_RE.test(w)) continue
    next.add(w)
  }
  words = next
  patterns = nextPatterns
  loaded = next.size
  console.log(`[word-filter] loaded ${loaded} words / ${patterns.length} patterns from ${file}`)
  return { ok: true, count: loaded, patterns: patterns.length }
}

/** 只回布尔：命中的具体词不落日志、不回给客户端。 */
export function containsBlockedWord (name) {
  if (!loaded && !patterns.length) return false
  const s = normalizeForFilter(name)
  if (!s) return false
  if (loaded) {
    // 用户名 ≤20 字 ⇒ 最多 210 次 Set 查找，比逐条 includes 7 万次便宜得多。
    for (let i = 0; i < s.length; i++) {
      for (let j = i + 1; j <= Math.min(s.length, i + MAX_LEN); j++) {
        if (words.has(s.slice(i, j))) return true
      }
    }
  }
  for (const re of patterns) if (re.test(s)) return true
  return false
}

loadWordFilter()
