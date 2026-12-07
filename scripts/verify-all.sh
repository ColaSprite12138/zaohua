#!/usr/bin/env bash
# One-command regression gate for the 2.5D arena.
#
# Why this exists: a fresh AI session can rewrite game logic without ever
# reading HANDOFF.md. This script makes the committed contract executable —
# deleting assertions, lowering step counts, or breaking the mouse mapping
# fails here instead of silently shipping.
#
# Usage (from the project root, in Git Bash):
#   bash scripts/verify-all.sh          # full gate: before release / cross-module change
#   bash scripts/verify.sh              # incremental gate for everyday changes
# Output: artifacts/verify/summary.txt plus per-command .json / .stderr.log
#
# NOTE: pnpm is NOT on this machine's PATH. Always use ./node_modules/.bin/*.
set -uo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

FX=./node_modules/.bin/forgeax
TSC=./node_modules/.bin/tsc
OUT=artifacts/verify
mkdir -p "$OUT"
SUMMARY="$OUT/summary.txt"

# Two AI sessions running this gate at once overwrite the same summary and the
# same play reports, so the evidence would belong to neither run. Refuse a
# second instance; a stale lock is cleared only when its PID is gone.
LOCK="$OUT/.verify-all.lock"
if [ -f "$LOCK" ]; then
  lock_pid=$(cat "$LOCK" 2>/dev/null || true)
  if [ -n "$lock_pid" ] && kill -0 "$lock_pid" 2>/dev/null; then
    echo "[BUSY] another verify-all is running (PID $lock_pid); refusing to overwrite its evidence." >&2
    exit 2
  fi
  rm -f "$LOCK"
fi
printf '%s\n' "$$" > "$LOCK"
trap 'rm -f "$LOCK"' EXIT INT TERM

: > "$SUMMARY"

# Vite's safe-delete hook blocks build/package in this environment.
export CODEBUDDY_SAFE_DELETE_ENABLED=0

log() { printf '%s\n' "$*" | tee -a "$SUMMARY"; }
die() {
  log "[FAIL] $*"
  log "完整输出见 $SUMMARY 与 $OUT/"
  exit 1
}

run_json() {
  local name="$1"; shift
  local o="$OUT/$name.json" e="$OUT/$name.stderr.log"
  log "[RUN ] $name"
  if ! "$@" > "$o" 2> "$e"; then
    tail -n 20 "$o" "$e" 2>/dev/null
    die "$name：命令非零退出"
  fi
  local ok
  ok=$(node -e 'const fs=require("fs");const t=fs.readFileSync(process.argv[1],"utf8");const i=t.indexOf("{");process.stdout.write(String(JSON.parse(t.slice(i)).ok))' "$o" 2>/dev/null || echo "?")
  [ "$ok" = "true" ] || die "$name：JSON ok=$ok"
  log "[ OK ] $name"
}

# A step-count FLOOR is deliberate: a fresh session that deletes assertions
# to make the suite green must fail here, not be rewarded.
check_report() {
  local name="$1" path="$2" min_steps="$3"
  [ -f "$path" ] || die "$name：找不到报告 $path"
  local line
  line=$(node -e '
    const fs=require("fs");
    const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
    const steps=(r.steps||[]).length;
    const bad=(r.steps||[]).filter(s=>!s.ok).length;
    const errs=(r.errors||[]).length;
    console.log(`passed=${r.passed} steps=${steps} failedSteps=${bad} errors=${errs} viewports=${(r.viewports||[]).join(",")}`);
    if(!r.passed || bad || errs || steps < Number(process.argv[2])) process.exit(1);
  ' "$path" "$min_steps") || die "$name：报告不达标（含断言数量下限 $min_steps）"
  log "[ OK ] $name :: $line"
}

log "=== verify-all 开始 $(date '+%Y-%m-%d %H:%M:%S') ==="
log "工程：$(pwd)"

run_json check "$FX" project check --json

run_json test "$FX" project test --json
# vitest writes its summary to stderr with ANSI colour codes between "Tests"
# and the number, so a plain grep misses it. Strip escapes before matching.
tests=$(node -e '
  const fs=require("fs");
  const t=fs.readFileSync(process.argv[1],"utf8").replace(/\x1b\[[0-9;]*[mK]/g,"");
  const m=t.match(/Tests\s+(\d+)\s+passed/);
  process.stdout.write(m ? m[1] : "");
' "$OUT/test.stderr.log" 2>/dev/null || true)
# A FLOOR, not an exact count: modules keep adding their own tests. Deleting
# assertions to make the suite green still falls below the 83-test baseline
# (2026-11-10: +14 grid/equipment, +7 dual weapon slots;
#  2026-11-11: +13 weighted loot, +7 run settlement, +2 table integrity,
#              +15 platform KV save tests; then -4 LOCAL-save-only tests
#              removed when local persistence was deleted on user instruction.
#              The 11 remaining platform KV tests stay as green as before.
#  2026-11-12: +6 LDtk map, +19 attack-spec/projectiles, +2 table-split/subtype,
#              +1 OOXML package guard -> 111 total. The floor stays at 83 on purpose: it is a guard
#              against deleting assertions, not a target to keep raising.)
[ "${tests:-0}" -ge 83 ] || die "单测数量应 ≥ 83（基线，防止删断言），实际 ${tests:-未读到}"
log "[ OK ] test :: $tests passed（下限 83）"

log "[RUN ] meta-ui :: generated script + standalone page acceptance"
node scripts/build-meta-ui.mjs --check >> "$SUMMARY" 2>&1 \
  || die "meta-ui/inventory.js 与 assets/meta/inventory.ts 不同步"
node scripts/verify-meta-ui.cjs >> "$SUMMARY" 2>&1 \
  || { tail -n 25 "$SUMMARY"; die "meta-ui 独立页面浏览器验收失败"; }
python scripts/export_tables.py --check >> "$SUMMARY" 2>&1 \
  || die "generated/*.ts 与 tables/*.xlsx 不同步，运行 python scripts/export_tables.py"
node --experimental-strip-types scripts/loot-report.mjs --samples 31000 >> "$SUMMARY" 2>&1 \
  || die "掉落跑批偏差超 1% 或漏项"
log "[ OK ] meta-ui / tables / loot :: 页面与数据表验收通过"

# 2026-11-14 素材库管线：图集（PNG + 内嵌 TS）与 LDtk 地图都是生成物，
# 必须与生成器逐字节一致，否则"编辑器里看到的"和"游戏里跑到的"会分叉。
log "[RUN ] art :: voxel atlas + passive icons + LDtk arena are in sync with their generators"
node scripts/bake-voxel-atlas.mjs --check >> "$SUMMARY" 2>&1 \
  || die "图集产物过期：node scripts/bake-voxel-atlas.mjs"
python scripts/bake_passive_icons.py --check >> "$SUMMARY" 2>&1 \
  || die "被动图标图集过期：python scripts/bake_passive_icons.py"
python scripts/bake_skill_icons.py --check >> "$SUMMARY" 2>&1 \
  || die "技能图标图集过期：python scripts/bake_skill_icons.py"
python scripts/bake_status_icons.py --check >> "$SUMMARY" 2>&1 \
  || die "状态图标图集过期：python scripts/bake_status_icons.py"
python scripts/bake_collectible_atlas.py --check >> "$SUMMARY" 2>&1 \
  || die "收藏品图集过期：python scripts/bake_collectible_atlas.py"
python scripts/gen_arena_map.py --check >> "$SUMMARY" 2>&1 \
  || die "arena.ldtk 与 gen_arena_map.py 不一致：python scripts/gen_arena_map.py"
python scripts/import_map.py --check >> "$SUMMARY" 2>&1 \
  || die "maps/arena.generated.ts 与 arena.ldtk 不同步：python scripts/import_map.py"
log "[ OK ] art :: atlas / arena.ldtk / arena.generated.ts 同步"

log "[RUN ] typecheck"
if ! "$TSC" --noEmit > "$OUT/tsc.out" 2> "$OUT/tsc.err"; then
  tail -n 20 "$OUT/tsc.out" "$OUT/tsc.err" 2>/dev/null
  die "typecheck：tsc 非零退出"
fi
[ ! -s "$OUT/tsc.out" ] || die "typecheck：tsc 有诊断输出"
log "[ OK ] typecheck :: 0 error"

# 帧同步两条静态纪律：确定性守卫管浮点/墙钟，本机上下文守卫管「我 / 别人」。
# 分叉不会当场报错，只能在 hash 对账里看见，所以规矩必须写进验收脚本。
log "[RUN ] determinism :: 禁用函数与超越函数预算"
node scripts/check-determinism.mjs > "$OUT/determinism.out" 2>&1 \
  || { cat "$OUT/determinism.out"; die "确定性守卫未通过（见 docs/net-sync-design.md §6）"; }
log "[ OK ] determinism :: $(tail -n 1 "$OUT/determinism.out")"

log "[RUN ] local-context :: 判定层不得区分本机 / 远端"
node scripts/check-local-context.mjs > "$OUT/local-context.out" 2>&1 \
  || { cat "$OUT/local-context.out"; die "本机上下文守卫未通过（见 docs/net-sync-design.md §1.1）"; }
log "[ OK ] local-context :: $(tail -n 1 "$OUT/local-context.out")"

run_json build "$FX" project build --json

run_json playthrough "$FX" project play \
  --script scripts/playthrough.mjs \
  --viewports "1600x900,1280x600" --json
check_report playthrough artifacts/play/scripts/playthrough/play.json 35

run_json resize "$FX" project play \
  --script scripts/playthrough-resize.mjs --json
check_report resize artifacts/play/scripts/playthrough-resize/play.json 4

# 副本死亡掉落回收（设计 4）：主 playthrough 走的是夹具、没有 deploy，
# 遗物只可能出现在「带 deathDrop 的出征」里，所以单独一支（含截图 corpse-loot）。
run_json death-drop "$FX" project play \
  --script scripts/playthrough-death-drop.mjs --json
check_report death-drop artifacts/play/scripts/playthrough-death-drop/play.json 2

# 可破坏物 + 单局事件（设计 10.2 / 10.5）：夹具验守卫门槛 / 站桩砸开 / 掉落，
# 真地图验第 7 分钟的高价值事件与撤离阶段的「怪向门聚集」（快进 430 秒不用真实时间）。
# 预算 480s：地图 7.9× 之后「快进 430 秒」这一步要 2–3 分钟墙钟（60 只怪跑在图里）。
run_json destructible "$FX" project play \
  --script scripts/playthrough-destructible.mjs --json --timeout-ms 480000
check_report destructible artifacts/play/scripts/playthrough-destructible/play.json 6

# 分区 / 大地图（设计 11）：五区（四角 + 正中宝库）+ M 开关 + 从院落走到东廊。
# 真地图（26880x17408），夹具验不了分区 —— 所以这一支必须跑真图，并且**必须走腿**。
# 走法见脚本头：路线由 arena.ldtk 自己算（拉直后 21 段），点屏幕内的路点前进。
run_json worldmap "$FX" project play \
  --script scripts/playthrough-worldmap.mjs --json --timeout-ms 300000
check_report worldmap artifacts/play/scripts/playthrough-worldmap/play.json 6

# 视野 / 迷雾 / 小地图（2026-11-18，设计 11 的第二轮）：视野半径可配置、
# 迷雾限制"看得见什么"而不是"能走去哪"、小地图只给局部、大地图才给全图。
run_json fog "$FX" project play \
  --script scripts/playthrough-fog.mjs --json --timeout-ms 420000
check_report fog artifacts/play/scripts/playthrough-fog/play.json 5

# 弹道（2026-11-16，设计 7.4 / 8.7 的远程部分）：一支箭必须是**看得见的飞行体**，
# 指向性（锁定）与非指向性（日矢）都要有，箭矢按件消耗（打空了要拒绝并说话），
# 骷髅弓手的箭也要真的打到人。真地图，所以必须走到弓手射程内 —— 夹具没有弓手。
run_json projectile "$FX" project play \
  --script scripts/playthrough-projectile.mjs --json
check_report projectile artifacts/play/scripts/playthrough-projectile/play.json 6

# 怪物技能（2026-11-18，设计 10.2 / 8.4）：法师真的会丢火球、地上真的留火、
# 禁魔弹真的让玩家沉默。这三条是「四条无来源状态终于有施加者」的可视证明，
# 而且必须走真地图 —— 夹具里没有法师，也就没有「走位能躲」这回事。
#
# 2026-12-07 停用：普通怪一律无技能（1 / 2 前缀 skills 清空，技能只属精英与 Boss）。
# 本脚本锁定 100002 骷髅法师等火球 / 禁魔弹 / 状态栏，前提已不成立，留着必红。
# 脚本本体保留，等改挂 300002 回廊祭司（禁魔 / 石化）后再启用这两行。
# run_json monster-skill "$FX" project play \
#   --script scripts/playthrough-monster-skill.mjs --json
# check_report monster-skill artifacts/play/scripts/playthrough-monster-skill/play.json 4

# 伤害来源 / 自伤免疫（2026-11-16，用户报「踩自己的火墙掉血」）：自己铺的火墙站进去
# 不掉血也不挂点燃，同一套元素砸在怪身上照样烧 —— 两条合起来才证明判定是**按阵营**。
run_json source "$FX" project play \
  --script scripts/playthrough-source.mjs --json
check_report source artifacts/play/scripts/playthrough-source/play.json 2

# 朝向（2026-11-16）：人物 / 怪物按真实移动方向画，16 个朝向而不是四个动作。
# 八方向各走一遍并截图，「朝左偏下 5°」与「朝下偏左 5°」必须落在不同档。
run_json facing "$FX" project play \
  --script scripts/playthrough-facing.mjs --json
check_report facing artifacts/play/scripts/playthrough-facing/play.json 8

run_json package node scripts/package-with-shell.mjs --format web-zip --output "$OUT/forgeax-game-web.zip" --json
( cd "$OUT" && sha256sum -c forgeax-game-web.zip.sha256 ) >> "$SUMMARY" 2>&1 \
  || die "package：sha256 校验失败"
python -c "
import hashlib, json, sys, zipfile
z = zipfile.ZipFile(sys.argv[1])
h = z.read('index.html')
m = json.loads(z.read('forgeax-dist.json'))
e = next(x for x in m['artifacts'] if x['path'] == 'index.html')
assert b'FORGEAX_META_SHELL_BEGIN' in h, 'shell block missing'
assert len(h) == e['bytes'], 'manifest bytes mismatch'
assert hashlib.sha256(h).hexdigest() == e['sha256'], 'manifest sha256 mismatch'
print('shell + manifest OK, index.html %d bytes' % len(h))
" "$OUT/forgeax-game-web.zip" >> "$SUMMARY" 2>&1 \
  || die "package：验收 ZIP 缺少单页壳层或 manifest 不一致"
log "[ OK ] package :: sha256 + 单页壳层校验通过（验收包在 $OUT/，不动 release/）"

# `project build`, `project play` AND `project package` ALL regenerate dist/.
# The package step now runs scripts/package-with-shell.mjs, which patches the
# ZIP itself (see that script for why dist/ cannot be patched beforehand).
# The 4174 preview serves dist/, so the injection + its acceptance MUST still
# be the LAST step of the gate.
log "[RUN ] single-page shell :: inject into final dist + browser acceptance"
node scripts/inject-shell.mjs >> "$SUMMARY" 2>&1 || die "注入单页壳层失败"
node scripts/inject-shell.mjs --check >> "$SUMMARY" 2>&1 || die "单页壳层注入块过期"
node scripts/verify-shell.cjs >> "$SUMMARY" 2>&1 \
  || { tail -n 25 "$SUMMARY"; die "4174 单页壳层浏览器验收失败"; }
log "[ OK ] single-page shell :: dist/ 已注入，4174 单页可用"

log "=== ALL GREEN $(date '+%Y-%m-%d %H:%M:%S') ==="
log "如步骤数高于基线，说明新增了断言：请同步更新 HANDOFF.md 的验收基线数字。"
