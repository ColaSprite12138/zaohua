# ForgeaX Game Project Guide

> **验证通道铁律（用户 2026-11-22 要求写死，硬性，每次新会话必读）**：
> **本地预览没有平台能力，它不是验证入口。** 打开 `http://127.0.0.1:58080/index.html` 会报
> `PlatformClient was not ready before Tian Gong Engine initialize`，**引擎世界根本起不来** ——
> 这不是环境故障，也不是待排查的 bug，是通道选错了。
> - **PVP / 联机** → 只能**造化宿主**（`preview_start(validate:true)` 或 `package` 产物）+ 两个真账号
>   + `scripts/verify-two-player-net.mjs <previewUrl>`（`MATCH_USER_A/B`、`HOLD_MS=180000`）。
> - **单机玩法 / 帧率 / 手感 / playthrough** → `forgeax project play scripts/xxx.mjs --json`（自带 PlatformClient stub）。
> - **58080** → 只用于「交付给用户自己打开的地址」与「壳层静态截图」，**不许拿它判「能不能跑 / 卡不卡」**。
>
> 看到那条报错就**换通道**，不要停下来报障，更不要为了它去改游戏代码。细节见 `HANDOFF.md`「已知陷阱速查」与 `.workbuddy/memory/MEMORY.md` §3。

> **对局内逻辑铁律（用户 2026-11-22 要求写死，硬性，改 `assets/combat` / `assets/game` / `assets/net` 前必读）**：
> 帧同步下 **`step()` 每帧必须模拟 `s.players` 全体，缺席者按空输入推进，本机不享有任何特权** ——
> 包括「本机没输入垫空帧、远端没输入跳过」这种**写在输入装配层**的隐性分流。
> 它曾造成 PVP：A 砸开箱 / 砍掉血，B 永远砸不开 / 不掉血。这类分叉只在
> 「两个不同本机身份 + 玩家安静帧 + 长局后期」出现，单机 playthrough 与同进程单测天然测不到。
> **权威正文：[`docs/net-sync-design.md`](docs/net-sync-design.md) §1.2**（八个已踩坑 / 十条自查清单 / 三件套验证）。
> 新增引导 / 冷却 / DOT 等「安静帧才结算」的逻辑，必须补 `assets/net/__tests__/two-seat-parity.test.ts`
> 式两座位闭环用例，断言两端全状态 hash 相同；单测绿 ≠ 真机不分叉。

> **弹道与伤害同源铁律（用户 2026-12-05 要求写死，硬性，新增 / 修改任何角色技能或怪物技能前必读）**：
> **只要 V 层画出了会「动过去」的东西（飞行体 / 推进浪头 / 剑气轨迹 / 冰锋前缘 / 任何沿路径推进的形状），伤害就必须由同一份推进量逐帧结算，禁止在起手那一帧对整个 `reach` / 落点范围一次性 `hit()`。**
> 玩家读到的规则是「弹没到 = 不掉血，弹到了 = 才掉血」；起手瞬间全范围掉血既没有走位空间，也让预警与特效变成纯装饰。此错误已反复出现（霜刃等 `bolt` 类技能），不许再犯。
> - **判据（动手前必须自答）**：这次的形状会不会随时间移动？会 → 必须有对应的逐帧推进状态，且**判定与绘制共用同一份数学**（先例：`assets/combat/surge-math.ts` 的 `surgeFront()`，`updateWaves()` 与 `drawSurge()` 同源）。
> - **正例**：`missile()` 走 `projectile-runtime.ts` 真飞行；`surge()` → `updateWaves()` 按 `front` 只打 `(上一帧 front, 当前 front]`；`updateDemeter()` 的冰锋同理。
> - **反例（现状，改动时要按本铁律收口）**：`bolt()` 起手用 `inCorridor()` 一次结算整条走廊、`sweep()` 起手横扫一圈、`strike()` 起手落点一次结算 —— 若这些形态的 V 层画出了飞行 / 推进轨迹，就必须改成逐帧推进，不许把旧几何直接套上新特效。
> - **适用范围**：角色技能 `assets/combat/skills.ts`（`SkillKind` / `resolveSkill()`）、怪物技能 `assets/combat/monster-skills.ts` 与 `assets/combat/projectile-runtime.ts`，以及 `assets/game/paint.ts` / `skill-fx.ts` 的对应 V 层。角色与怪物一视同仁。
> - **帧同步**：推进状态必须进 `S` / `SHARED_KEYS` 与 hash，按 tick 计数（禁 `Date.now` / `Math.random`），共享系统循环外全局跑一次，并补 `assets/net/__tests__/two-seat-parity.test.ts` 式两座位闭环用例断言两端全状态 hash 一致。
> - **验收**：真机里「特效还没到、目标先掉血」或「特效扫过了、目标没掉血」都判失败；视觉边界 == 判定边界，见 `docs/design/forgeax-技能特效规范.md` §7。

> **联机房间内玩家存在性铁律（用户 2026-12-06 要求写死，硬性，改匹配 / 房间 / 结算链路前必读）**：
> 1. **只要房间开启，参与匹配的玩家一个都不能少。**
> 2. **房间里的玩家人物，任何情况下都不能凭空消失，任何情况下都不能凭空消失，任何情况下都不能凭空消失。** 玩家只有**死亡后退出、主动退出、撤离退出**三条路径，这是业务侧的退出口径：必须先经 `settle()` → `leaveBattle()` → `finishSettle()` 完成爆装 / 带回，才允许退房与人物消失。
> 3. **平台侧任何删玩家操作**（`rooms.leave`、座位宽限到期等回调到 relay `removePlayer()`）：要么贴一条进 hash 的系统帧让**局内爆装备**（走死亡规则），要么**保留局内玩家人物实例**，**严禁直接摘名单 / 删实体**。
> 4. **刷新页面不属于任何业务退出口径**：只断连接（`disconnect`），不退房、不 `net.detach()`、不判死亡、不丢装备；座位与人物实例留在世界里，缺席帧按空输入推进，重连靠补帧追上。
> 5. **判据**：凡出现 `removePlayer` / `departed` / `syncRemotes` 删实体 / `netSeat active:false`，必须能追溯到三条业务出口之一，或已按第 3 条爆装 / 保留实例；追溯不到即违反本铁律。
>
> 平台侧能力边界（宽限、销毁、恢复入口）见 [`docs/pvp-matchmaking.md`](docs/pvp-matchmaking.md) §7；帧同步权威正文见 [`docs/net-sync-design.md`](docs/net-sync-design.md) §1.2。

> **本工程交接先读 [`HANDOFF.md`](HANDOFF.md)**：当前已实现的功能契约、保护清单、改完必跑的验收、可回滚基线都在那里。本文其余部分是 ForgeAX 引擎模板自带的通用 SDK 规范，不含本工程特性。

> **Git 提交纪律（用户 2026-11-10 明确要求，硬性）**：远端 `origin` = `git@github.com:ColaSprite12138/zaohua.git`（`main`）。
> **后面的所有改动，做完后都先向 git 提交一份** —— `git add -A` → `git commit -m "..."` → `git push origin main`；
> 不留未提交改动、不攒批。推送失败必须显式报告，禁止 `push --force`。完整版见 `HANDOFF.md` 与工作区根 `AGENTS.md`。

> **工程结构（2026-11-10 模块化重构）**：玩法代码按 `assets/combat|battle|meta|talent|resource/` 分模块，
> 每模块有 `CONTEXT.md`（契约 / 不变量 / 依赖方向 / 独立验收）、`EXPERIENCE.md`（独立经验库）与
> `__tests__/`（独立单测）。**改哪个模块先读哪个模块的 `CONTEXT.md`**；权威顺序是
> `HANDOFF.md` > 模块 `CONTEXT.md` > README / `docs/feedback.md`。
> 日常改动跑 `bash scripts/verify.sh`（增量）；发版 / 跨模块改动才跑 `bash scripts/verify-all.sh`。
> 目录图与依赖方向见 `README.md`「工程结构」。

AI-first TypeScript game on `@forgeax/engine`. Hard rules and routing here;
open a reference only when its task applies. Never read whole large `SKILL.md` files;
stop after their short start section unless the task needs more.

## Start here

1. Imports and signatures: [the API index](skills/forgeax-engine-sdk/references/api-index.md) before searching `node_modules`.
2. Effects in an `empty` project: [the effects cookbook](https://github.com/ForgeaXGame/forgeax-engine-harness/blob/main/docs/engine/skills/forgeax-engine-sdk/references/effects-cookbook.md)
   indexes topics; open ONLY one.
3. Commands: the Quick contract atop [`forgeax-engine-cli`](skills/forgeax-engine-cli/SKILL.md);
   exact inputs come from `pnpm exec forgeax help <path> --json`, never guesses.
4. Pick the route in [Run, test, build, and release](#run-test-build-and-release), then edit.
5. Rendering has native equivalents for most Three.js core features: look an effect up in
   [the Three.js equivalence guide](https://github.com/ForgeaXGame/forgeax-engine-harness/blob/main/docs/engine/skills/forgeax-engine-sdk/references/three-equivalents.md) (with gaps) before simplifying it.

## Hard rules

- `forge.json` owns project configuration and `forge.json#roots` is the sole plugin
  assembly authority; stable GUIDs own asset identity. Never add parallel manifests,
  lifecycles or runtime entrypoints.
- Assets: author source → importer/cooker → DDC → catalog → `assets.load(guid, kind)`.
  Author in `assets/` (`*.pack.ts`, `*.pack.json`, `<file>.meta.json`); never edit `dist/`,
  `pack-index.json`, DDC or `.forgeax/`, or fetch assets manually.
- Content made during play skips Packs: bind `ctx.assets.create(...)` output, release it
  from the effect ([`forgeax-engine-assets`](skills/forgeax-engine-assets/SKILL.md#runtime-identity-and-content)).
- Each Pack `build()` key is a `sourceKey`: lowercase segments matching
  `^[a-z0-9][a-z0-9._-]*(/[a-z0-9][a-z0-9._-]*)*$` (`mesh/crate`). GUID =
  `UUIDv5(packageId, sourceKey)`. ScriptablePack files end in `.pack.ts`.
- Import only `@forgeax/engine` or `@forgeax/engine/<package-directory>`, never
  `@forgeax/engine-*`.
- Add dependencies with `pnpm add <name>`, not by editing `package.json`. If a frozen
  lockfile rejects an edit or `packageManager` change, run `pnpm install --no-frozen-lockfile`.
- Game logic is a native Cordis `Plugin`; cleanup belongs to `ctx.effect()`. DOM, Web
  Audio and browser SDKs belong to the frontend root, never Engine Workers.
- Expected failures return `Result`: branch on `.code`, keep `.expected`/`.hint`/`.detail`.
- Run `pnpm exec forgeax <path> --json`; add `--detail` only for `omitted.fields` you need.
- `game-3d` content is a reference, not the game: record its
  [Template Disposition](https://github.com/ForgeaXGame/forgeax-engine-harness/blob/main/docs/engine/skills/forgeax-engine-sdk/references/game-project-guide.md#game-3d-template-disposition) first.
- Before delivery, list each requested requirement; the playthrough asserts each through
  the read projection and saves one named screenshot per requirement (every ending, each
  object type, multi-enemy states, the core input's visible effect; failure and debug
  frames belong in `.forgeax/diag/`, not `artifacts/`). Never bend game code
  for the test (enemies spawned ahead, exposed aim targets). See
  [Requirement coverage](https://github.com/ForgeaXGame/forgeax-engine-harness/blob/main/docs/engine/skills/forgeax-engine-sdk/references/game-delivery.md#requirement-coverage).
- Append confirmed Engine/SDK issues to `docs/feedback.md` at once (no secrets);
  `project package` ships it.
- Edit this project directly. A ForgeaX closed loop needs explicit user agreement.
- Capture with [`forgeax-engine-rhi-debug`](skills/forgeax-engine-rhi-debug/SKILL.md) only for
  unexplained black frames, missing objects, wrong lighting or flicker, before editing
  shaders; never to deliver.

## Run, test, build, and release

| User intent | Route |
|:--|:--|
| Create, change or locally play (default) | [Local playable delivery](https://github.com/ForgeaXGame/forgeax-engine-harness/blob/main/docs/engine/skills/forgeax-engine-sdk/references/game-delivery.md#local-playable-delivery) |
| Publish, deploy or distribute | [Game release](https://github.com/ForgeaXGame/forgeax-engine-harness/blob/main/docs/engine/skills/forgeax-engine-sdk/references/game-delivery.md#game-release) |
| Engine/SDK change, SDK publication, performance | Owning package, [SDK production](https://github.com/ForgeaXGame/forgeax-engine-harness/blob/main/docs/engine/skills/forgeax-engine-sdk/references/sdk-production.md), performance skill |

```bash
pnpm exec forgeax project check --json
pnpm test && pnpm typecheck
pnpm exec forgeax project play scripts/playthrough.mjs --json
```

Accept local delivery only on the final code: `project play` (or `dev verify`) passes; you opened the PNG, see the requested scene/UI and passed the
[visual self-review](skills/forgeax-engine-sdk/SKILL.md#visual-self-review); you drove
the core input and saw its result; both survive a reload. A build, URL, HTTP 200 or unit
test alone accepts nothing. A blocked check stays unverified: report it, never a pass.

Evidence comes only from these commands' owner browser. Hand over the `dev status` URL;
never open or drive another tab for acceptance (it may be backgrounded; its
`live-bridge-not-owner` warning is expected). Run `project play` and `dev verify` blocking
in one call with a large exec yield (21+ min at default budgets: ~14 per play, +7 when queued),
or lower `--timeout-ms`; never background or poll them. Each prints one JSON result and at
most one stderr progress line per 30 s. The live owner is optional: `dev` observations start
it on demand; upkeep is only `dev start`/`dev stop`. For timers or long waits, call
`play.advance(seconds)`, not `play.wait`/long `waitFor` timeouts. Fix its `layout` warnings (HUD text overlapping
or clipped at 1280x720/1280x600) before committing.

On an unchanged `empty` template, `play-runtime-failed` with reason `flat-canvas` is the
expected start, not an environment failure.

## Task routing

| To | Read |
|:--|:--|
| Layout, SDK setup, skill links, Engine model, View | [project guide](https://github.com/ForgeaXGame/forgeax-engine-harness/blob/main/docs/engine/skills/forgeax-engine-sdk/references/game-project-guide.md) |
| Asset forms, import, verify | [Asset authority](https://github.com/ForgeaXGame/forgeax-engine-harness/blob/main/docs/engine/skills/forgeax-engine-sdk/references/game-project-guide.md#asset-authority-and-formats), then `forgeax-engine-assets` |
| Roots, plugins, third-party SDK startup | [Game code](https://github.com/ForgeaXGame/forgeax-engine-harness/blob/main/docs/engine/skills/forgeax-engine-sdk/references/game-project-guide.md#game-code-and-plugins), `forgeax-engine-app` |
| Pick Engine capabilities | [SDK skill](skills/forgeax-engine-sdk/SKILL.md) table; feature catalog on demand |
| Camera, lights, shadows, post | Quick contract of `forgeax-engine-render-pipeline` |
| Materials, textures, WGSL | `forgeax-engine-material`, `forgeax-engine-shader` |
| Input, frame loop, HUD, pointer lock | `forgeax-engine-app`; cursor games call `gameHost.setPointerLockAllowed(false)` once |
| Physics, character motion | `forgeax-engine-physics` |
| Blocked checks, Linux headless, release | [delivery guide](https://github.com/ForgeaXGame/forgeax-engine-harness/blob/main/docs/engine/skills/forgeax-engine-sdk/references/game-delivery.md) |
| Scripted playthrough and acceptance | `forgeax project play` in the CLI skill quick contract; edit `scripts/playthrough.mjs` |
