# 星座技能 → 音频对照表（30 个主动技能 × 1 个音频，另附 5 个动作音效）

> 生成日期：2026-12-08。口径：先看技能实际表现，再从造化插件｜素材库挑**已有**素材，一技能一音频，不生成新音频、不改游戏逻辑。  
> 技能归属依据 `assets/resource/generated/starmap.ts`（starmap.xlsx，6 条星座线各 5 个 `skill`/`ult` 节点）；  
> 判定与时序依据 `assets/combat/skills.ts`、数值与文案 `assets/resource/generated/skill.ts`（skill.xlsx）；  
> 视觉形状依据 `assets/game/skill-fx.ts::SKILL_FX_SPECS` 与 `docs/design/forgeax-技能特效规范.md`。  
> 音频来源：<https://zaohua.qq.com/library?engine=forgeax> （EA depot，类型 7「音效」），`game_builder_download_asset` 原样下载，  
> 原始包保留在 `.assetlib/archives` / `.assetlib/extracted`。本目录下 `<skill_id>.wav` 是从对应包里复制出的**同一个 WAV 文件**，未剪辑、未转码。

## 文件命名

`assets/library/sfx/<skill_id>.wav`，与 `skill.xlsx` 的 id 一一对应；另有既存的 `footstep_walk.wav`（脚步声，已接入 `meta-ui/shell-bridge.js`），不属于本表 30 条。  
2026-12-09 补充的 5 个**动作音效**用语义名（`<action>.wav`），见文末「动作音效」章节，不属于技能 id 命名体系。

## 兵燹 ares（火）

| 技能                    | 实际表现                         | 音频文件                 | 素材原名                 | 选音依据（素材库 description）                                                       |     时长 | 类型       |
| :-------------------- | :--------------------------- | :------------------- | :------------------- | :-------------------------------------------------------------------------- | -----: | :------- |
| `ember_bolt` 烬火弹      | 瞬发火团+7 段拖尾沿 448px 走廊         | `ember_bolt.wav`     | `WF20_fire_launch`   | fire spell cast, fireball launch, flame burst whoosh, short one shot        |  1.15s | one shot |
| `harvest_gift` 烬火环    | 瞬发自身 175 正圆火环炸开并击退           | `harvest_gift.wav`   | `WF20_fire_impact`   | fire spell impact, flaming explosion, incinerate flare, short one shot      |  1.16s | one shot |
| `forge_burst` 熔炉爆炎    | 0.4s 读条，92 半径火海 5s           | `forge_burst.wav`    | `EF18_furnace_fire`  | alchemy furnace fire, steady crackling flames, roaring burner, loopable     | 10.50s | loop     |
| `ult_ares` 不熄战神       | 1.2s 读条收缩预警环→8 层火柱+140 火海 6s | `ult_ares.wav`       | `EF19_forge_process` | forging fire flow, molten metal roar, steady forge flames, loopable         | 10.35s | loop     |
| `ult_hephaestus` 天火铸炉 | 1.4s 落点预警→陨石下落→砸地 1.8s 余韵    | `ult_hephaestus.wav` | `MW16_impact`        | heavy artillery shell impact, howitzer ground detonation, earth plume blast |  9.10s | 图集       |

## 沧溟 poseidon（水）

| 技能                   | 实际表现                      | 音频文件                | 素材原名                  | 选音依据                                                                                     |     时长 | 类型       |
| :------------------- | :------------------------ | :------------------ | :-------------------- | :--------------------------------------------------------------------------------------- | -----: | :------- |
| `tide_splash` 潮拍     | 瞬发 260 扇形水浪               | `tide_splash.wav`   | `MW15_debris_water`   | water plume explosion splashdown, water column crash, heavy splash fallout               | 23.02s | 图集       |
| `surge_wave` 怒涛      | 0.3s 读条，300 长浪走廊推开沿途      | `surge_wave.wav`    | `MW21_ship_water`     | warship hull wake and water loops, bow wave wash, 0-30 knot loops                        | 54.25s | 图集/loop  |
| `foam_bind` 海沫缚      | 1s 读条，160 泡沫池 5s 持续挂湿身    | `foam_bind.wav`     | `EF18_alchemy_bubble` | alchemy liquid bubbling, popping bubbles, simmering cauldron, loopable                   | 10.35s | loop     |
| `ult_poseidon` 怒海吞天  | 1.2s 充能，480 长方形大浪推进 2.4s  | `ult_poseidon.wav`  | `EF07_spring_fall`    | mountain spring waterfall, small cascade, water falling onto rocks, loopable             | 12.35s | loop     |
| `ult_aphrodite` 海沫囚笼 | 1.4s 读条，方框囚笼落地 84 伤，钳制 5s | `ult_aphrodite.wav` | `WF22_close`          | portal closing, magic energy implode, rift sealing, swirling vortex fade, short one shot |  1.80s | one shot |

## 天威 zeus（雷）

| 技能                  | 实际表现                      | 音频文件               | 素材原名                    | 选音依据                                                                                  |     时长 | 类型          |
| :------------------ | :------------------------ | :----------------- | :---------------------- | :------------------------------------------------------------------------------------ | -----: | :---------- |
| `spark_call` 引雷     | 瞬发给目标挂 3s 雷印，施法/闪避引爆      | `spark_call.wav`   | `EF21_seal_apply`       | sealing spell applied, stone lock closing, binding energy clamp, short one shot       |  1.09s | one shot    |
| `sky_bolt` 天雷贯落     | 0.5s 读条落雷+3s 雷场           | `sky_bolt.wav`     | `WF20_lightning_impact` | lightning spell impact, thunder burst, crackling bolt hit, short one shot             |  2.44s | one shot    |
| `divine_edict` 神权敕令 | 0.4s 读条，300 雷走廊+6s 敕令印    | `divine_edict.wav` | `WF20_lightning_launch` | lightning bolt cast, high voltage arc, electric zap, crackling discharge              |  1.28s | one shot    |
| `ult_zeus` 诸神雷狱     | 1.2s 读条，以自身为中心展开雷域雷幕      | `ult_zeus.wav`     | `MW08_thunder`          | battlefield thunderclap roll, crack and rolling thunder, wide stereo storm            | 44.15s | 图集          |
| `ult_hera` 天后威罚     | 1.4s 引导，范围内敌人拉到身前并禁锢 1.5s | `ult_hera.wav`     | `EF25_thunder`          | tribulation lightning strike, massive thunder crack, long rolling echo, long one shot | 11.98s | one shot(长) |

## 双曜 apollo（箭 / 毒）

| 技能                  | 实际表现                       | 音频文件               | 素材原名                 | 选音依据                                                                           |     时长 | 类型       |
| :------------------ | :------------------------- | :----------------- | :------------------- | :----------------------------------------------------------------------------- | -----: | :------- |
| `sun_arrow` 日矢      | 瞬发 520 飞行箭，命中叠毒            | `sun_arrow.wav`    | `WF16_crossbow`      | crossbow shot, string release, bolt firing, bow twang, short one shot          |  0.41s | one shot |
| `plague_arrow` 瘟疫银箭 | 0.4s 读条，毒箭落点铺 100 毒池 5s    | `plague_arrow.wav` | `EF07_spring_pool`   | spring pool ripples, calm pond water, soft lapping water, loopable             | 12.35s | loop     |
| `moon_piercer` 月华穿云 | 0.4s 读条，穿墙探测箭，80px 内显轮廓    | `moon_piercer.wav` | `MW23_radar_contact` | new radar contact ping, upward blip tone, target detected instrument cue       |  0.97s | 图集       |
| `ult_apollo` 日轮疫雨   | 1.2s 读条，箭雨+150 毒区 7s+引爆全毒层 | `ult_apollo.wav`   | `MW15_blast`         | close explosion core blast, detonation shockwave punch, fireball crackle blast | 17.30s | 图集       |
| `ult_artemis` 月狩穿云  | 瞬发 640 追踪箭，停留 4s 后落下 40 伤  | `ult_artemis.wav`  | `EF13_takeoff`       | sword flight takeoff, rising energy surge, upward whoosh, flying sword launch  |  1.40s | one shot |

## 霜序 demeter（冰 / 旋转）

| 技能                   | 实际表现                           | 音频文件                 | 素材原名                    | 选音依据                                                                      |    时长 | 类型       |
| :------------------- | :----------------------------- | :------------------- | :---------------------- | :------------------------------------------------------------------------ | ----: | :------- |
| `frost_dust` 霜刃      | 瞬发巨剑挥出 500 直线霜刃剑气，0.85s 推进     | `frost_dust.wav`     | `WF20_ice_launch`       | ice spike launch, frost spell cast, crystalline whoosh, ice shard shot    | 1.28s | one shot |
| `frost_field` 霜封大地   | 0.4s 读条，220 长霜墙 4s+墙脚减速域       | `frost_field.wav`    | `WF20_ice_impact`       | ice spell impact, freezing shatter, crystal ice break, glassy shards      | 3.50s | one shot |
| `rend_formation` 裂阵斩 | 瞬发 3s 旋转，每 0.5s 一段共 6 段圆范围     | `rend_formation.wav` | `EF12_sword_whoosh_v01` | sword swing whoosh, blade cutting air, quick slash swish                  | 0.32s | one shot |
| `ult_demeter` 万物霜寂   | 1.2s 读条，220 宽冰锋沿 300 走廊推进 4s   | `ult_demeter.wav`    | `EF13_flight_air`       | sword flight airflow, rushing wind stream, high speed air layer, loopable | 8.50s | loop     |
| `ult_dionysus` 霜锋秘仪  | 1s 跃起，0.5s 砸落，半径 100 内 90 伤+石化 | `ult_dionysus.wav`   | `EF12_hit_stone_v01`    | sword hitting stone, blade on rock, hard chipping strike, gritty impact   | 0.32s | one shot |

## 神行 athena（位移 / 风）

| 技能                 | 实际表现                            | 音频文件                | 素材原名             | 选音依据                                                                            |    时长 | 类型       |
| :----------------- | :------------------------------ | :------------------ | :--------------- | :------------------------------------------------------------------------------ | ----: | :------- |
| `quick_step` 疾行    | 瞬发 170 冲刺+3s 回声锚点，再按回程          | `quick_step.wav`    | `WF22_pass`      | teleport blink, quick magic dash, short whoosh, instant warp                    | 1.81s | one shot |
| `tactical_wall` 风隙 | 0.4s 读条，175 整圈震开+击退，3s 提速       | `tactical_wall.wav` | `MW08_wind_gust` | sudden wind gust swell, rising wind rush, gust overlay oneshot                  | 7.05s | 图集       |
| `winged_step` 信使疾影 | 0.3s 读条，320 冲刺带 1 个目标后放下        | `winged_step.wav`   | `WF13_wing`      | dragon wing flap, heavy wingbeat, air whoosh, powerful downstroke               | 4.24s | one shot |
| `ult_athena` 神锋裁决  | 1.2s 读条，240 整圈扫 72 伤+推到圈边+易伤 3s | `ult_athena.wav`    | `WF14_sword`     | sword swing, blade whoosh, quick melee swipe, air cutting swish                 | 0.30s | one shot |
| `ult_hermes` 双蛇疾影  | 0.6s 读条，与选中单位交换位置               | `ult_hermes.wav`    | `WF22_open`      | portal opening, magic energy burst, rift tearing open, teleport gate activation | 2.54s | one shot |

## 接入前必须知道的事（不猜、如实标注）

1. **7 个 `MW*` 是「图集 WAV」**：一个 WAV 拼了多个变体/分段，段间 50ms 静音。包内 README 原文：  
   「运行时需按段位切取，不要把整张图集当作单次音效直接播放」。第一段（起点 / 长度，采样）如下，均由 README 段表给出：


   | 音频                                           | 第一段       | 起点 |     长度 | 折算时长 @48kHz |
   | :------------------------------------------- | :-------- | -: | -----: | ----------: |
   | `ult_hephaestus.wav` (MW16_impact, 3 段)      | 变体 1 main |  0 | 144000 |       3.00s |
   | `tide_splash.wav` (MW15_debris_water, 6 段)   | 变体 1 main |  0 | 182156 |       3.79s |
   | `surge_wave.wav` (MW21_ship_water, 6 段)      | kn00 停泊水拍 |  0 | 576000 |      12.00s |
   | `ult_zeus.wav` (MW08_thunder, 4 段)           | 变体 1 main |  0 | 528000 |      11.00s |
   | `moon_piercer.wav` (MW23_radar_contact, 4 段) | 变体 1 main |  0 |  10073 |       0.21s |
   | `ult_apollo.wav` (MW15_blast, 6 段)           | 变体 1 main |  0 | 136404 |       2.84s |
   | `tactical_wall.wav` (MW08_wind_gust, 2 段)    | 变体 1 main |  0 | 168000 |       3.50s |
2. **6 个 `EF*` 是「循环音效」**（包内 README 的「内容说明」明写循环音效）：`forge_burst`、`ult_ares`、`foam_bind`、`ult_poseidon`、`plague_arrow`、`ult_demeter`；时长 8.50–12.35s。它们对应的是技能的**持续段**，接入时按技能持续时长裁/循环，而不是整段一次性播放。其余 5 个 `EF*` 为单次音效（`spark_call`、`ult_hera`、`ult_artemis`、`rend_formation`、`ult_dionysus`），其中 `ult_hera` 是 11.98s 的长 one shot。`ult_aphrodite` 原用的 `EF21_seal_hold` 是 -26.5dB 低频嗡鸣层、试听几乎听不见，已换成 `WF22_close`（1.80s / 峰值 -0.1dB / RMS -24.3dB）。
3. **其余 `WF*` 与短 `EF*` 是一次性短音效**，可直接播放；最长 4.24s（`winged_step`）。
4. 采样率/位深不统一：48kHz/16bit/2ch、96kHz/24bit、48kHz/24bit/mono 都有，接入前若宿主有格式要求需另行处理。
5. 本轮**未做**：音频剪辑/转码、接入播放、改 `meta-ui/shell-bridge.js` 或任何游戏逻辑、验收。30 个文件是素材库原始 WAV 的副本。


## 原始包与资产 ID（可追溯）

| 音频               | 下载目录（`.assetlib/extracted/` 下）                 | 素材 asset_id                |
| :--------------- | :--------------------------------------------- | :------------------------- |
| `ember_bolt`     | `library-7c703538-b72b-4835-a730-3159ed7e9576` | `6ae36fa133dfe81a8e3aa23d` |
| `harvest_gift`   | `library-355be89b-e9a5-43ee-bac3-bd977d7c1c0f` | `6ae36fa15cf988e22912a7ee` |
| `forge_burst`    | `library-1e408dde-62c9-4dd9-bbad-2a5c99f6b466` | `6b03ac443669178870dcfc8e` |
| `ult_ares`       | `library-337660a1-8cb5-4a5d-8713-c3a9d4707c8c` | `6b03ac443669178870dcfc8f` |
| `ult_hephaestus` | `library-1367e6ed-093c-4bcc-8ed3-dd8d8a2769af` | `6b081be53669178870dcfdda` |
| `tide_splash`    | `library-9c95a2b6-8bd4-4655-a8c5-f41581c0956c` | `6b081be53669178870dcfdd6` |
| `surge_wave`     | `library-4fc31f24-ff0a-4389-9029-e636077859d4` | `6b081be63669178870dcfdf7` |
| `foam_bind`      | `library-34db89a1-9870-4cf9-a919-f8551f40123a` | `6b03ac433669178870dcfc85` |
| `ult_poseidon`   | `library-9264e68e-a6e3-45e0-a36d-e0bd34bc0ad6` | `6b03ac403669178870dcfc5d` |
| `ult_aphrodite`  | `library-3bf09d83-bec5-4212-92e2-da41c1a6465d` | `6ae36fa15cf988e22912a7f2` |
| `spark_call`     | `library-c5db0735-5575-4c6b-acae-eb70702a17d4` | `6b03ac43e5968a91228dc6c2` |
| `sky_bolt`       | `library-7d70ab56-e960-4c0c-a906-58d7d2e82036` | `6ae36fa15cf988e22912a7f0` |
| `divine_edict`   | `library-44a3f5a3-9c17-4c60-9b97-5aa2c413a9ff` | `6ae36fa15cf988e22912a7ef` |
| `ult_zeus`       | `library-c0bc461a-b805-4aaa-9c48-01f5d23d1c33` | `6b081be33669178870dcfd9f` |
| `ult_hera`       | `library-6777bfdb-61dc-4ec8-984a-079d1d98854a` | `6b03ac443669178870dcfc8b` |
| `sun_arrow`      | `library-5c28cb81-3ce9-4355-81a9-deb0d876010d` | `6ae36fa033dfe81a8e3aa237` |
| `plague_arrow`   | `library-b3332fb1-5448-4b5c-b8f9-583fb5918faf` | `6b03ac42e5968a91228dc68e` |
| `moon_piercer`   | `library-00e6796b-9cc1-4046-a9c3-5a7cdbfae440` | `6b081be63669178870dcfe08` |
| `ult_apollo`     | `library-0cc2f823-a52e-4f73-8e8b-eae8c0fcbef7` | `6b081be53669178870dcfdd1` |
| `ult_artemis`    | `library-78322f4d-80bb-422f-9d1f-00ddac59e7e7` | `6b03ac43e5968a91228dc6ad` |
| `frost_dust`     | `library-42edffe4-83d9-4a16-93a1-6d2906b951bd` | `6ae36fa133dfe81a8e3aa23e` |
| `frost_field`    | `library-6bee5570-cf12-4f1c-9123-3698b74b4194` | `6ae36fa15cf988e22912a7ed` |
| `rend_formation` | `library-e9730d03-e479-4297-a018-5b4c5fcd9e31` | `6b03ac43e5968a91228dc6a9` |
| `ult_demeter`    | `library-b2e6a278-c2c6-47a1-9ed9-597d917d4d89` | `6b03ac433669178870dcfc80` |
| `ult_dionysus`   | `library-f15154c7-4b9c-40d4-978a-aaf492a98f3a` | `6b03ac42e5968a91228dc6a0` |
| `quick_step`     | `library-2125831d-6340-43cb-b23a-1ab822536bd8` | `6ae36fa15cf988e22912a7f4` |
| `tactical_wall`  | `library-b00f6410-fe9b-457f-8df5-f5068a850d03` | `6b081be33669178870dcfd9e` |
| `winged_step`    | `library-b554152f-c5b6-4622-b2ca-553e91990914` | `6ae36fa033dfe81a8e3aa233` |
| `ult_athena`     | `library-9ac6b02d-6768-47f2-8e59-99a325e0a82b` | `6ae36fa033dfe81a8e3aa234` |
| `ult_hermes`     | `library-a55f2ecb-2cdb-46cf-8bbd-b127937247e8` | `6ae36fa15cf988e22912a7f3` |

## 动作音效（非技能，2026-12-09 补）

> 口径：**剑砍怪物 / 玩家不拆**（共用 1 个），**攻击可破坏物单独做**（1 个独立音），闪避 / 射箭 / 法杖攻击各 1 个，共 5 个。  
> 先看实际表现再选素材：近战命中走 `attack.ts::damageSkeleton()`（打怪）/ `damagePlayer()`（打人），出手分派在 `ranged.ts::resolveAttackOrder()`；弓走 `fireProjectile()` 扣箭，法杖走 `staff-energy.ts` 消耗能量、伤害按法术强度算（两条独立口径）；可破坏物 `destructibles.ts` 是 2–4s 站桩引导，起手与砸开各一次 `wakeNoise()`；闪避 `movement.ts::applyDodge()`，空格触发、无敌帧 + 残影。  
> 补音效当时的口径：素材库已有素材、原 WAV 副本未剪辑/转码、不改判定层、不动已有 31 个 wav（此后接入播放见下方取舍说明）。

| 动作 | 音频文件 | 素材原名 | 选音依据（素材库 description） | 时长 | 峰值 | RMS |
|:--|:--|:--|:--|--:|--:|--:|
| 剑砍怪物 / 玩家（共用） | `sword_hit.wav` | `EF12_hit_metal_v01` | sword hitting metal, steel clang, blade on armor, ringing metallic strike, weapon clash, short one shot | 0.37s | -12.5dB | -28.0dB |
| 攻击可破坏物（独立） | `smash.wav` | `WF15_wood` | sword hitting wood, blade into timber, chopping impact, **crate or door strike**, melee wood impact | 3.02s | -0.5dB | -24.9dB |
| 闪避 | `dodge.wav` | `EF12_sword_whoosh_v02` | sword swing whoosh, blade cutting air, quick slash swish, weapon movement sound, short one shot | 0.39s | -8.5dB | -22.0dB |
| 射箭（普攻） | `arrow_shot.wav` | `WF16_crossbow` | crossbow shot, string release, bolt firing, bow twang, projectile launch, short one shot | 0.41s | -0.9dB | -19.1dB |
| 法杖攻击 | `staff_attack.wav` | `WF21_summon` | summoning burst, magic materialize, energy pop, conjuration spell, arcane arrival, short one shot | 2.58s | -4.7dB | -23.6dB |

**如实标注的取舍**
- `arrow_shot.wav` 与技能 `sun_arrow.wav` 是**同一个素材**（`WF16_crossbow`）的两份副本：素材库里唯一明确描述为弓弩发射的只有它，而「日矢」与射箭普攻都是射箭，语义一致，故有意复用；若以后要求全部互不相同，需另换射箭普攻的素材。
- `dodge.wav` 用的是 `EF12_sword_whoosh_v02`，同系列 `v01` 已给技能 `rend_formation`；它描述的是 blade cutting air 的短破空，用来配闪避残影属同系列不同变体的近似，不是专门的「闪避」素材（库里最贴闪避的 `WF22_pass` 已给技能 `quick_step`）。真机反馈「刺耳 / 音调太高」后，`build-sfx.mjs` 的 `DODGE_TAME` 只对这条派生音做：0.75× 降速重采样（音高下移，2kHz 主峰移到约 1.5kHz、时长 0.39→0.52s）+ 一阶低通 alpha 0.05 + 归一化后降增益 0.55。峰值 -1.0 → -6.2dB、RMS -14.5 → -20.1dB、过零率 3723 → 2490/s，2kHz 频段能量比 0.043 → 0.000，原 wav 不动。骷髅近战挥砍曾复用 `rend_formation`（v01）与闪避听着一样且尖，已改复用 `sword_hit`（低频金属撞击）。
- `staff_attack.wav` 用 `WF21_summon`（energy pop / conjuration spell / arcane arrival）配「消耗法杖能量后法术弹成形出手」；语义更直白的 `EF17_release_v02`（spell cast sound）实测 RMS -32.1dB 偏轻，为避免重演 `EF21_seal_hold` 那种「听不见」而弃用。
- `sword_hit.wav` 原用 `EF12_hit_body_v03`（0.21s dull melee hit），真机反馈「打击音效太弱」，2026-12-09 换成 `EF12_hit_metal_v01`（sword hitting metal / steel clang / blade on armor）：0.37s、前 0.1s 即到峰值、归一化后 RMS -16.4dB（原来 -18.8dB），金属余响补足厚度。
- 5 个均为短促 one-shot，峰值 -0.5~-12.5dB、RMS -19.1~-28.0dB（运行时由 `build-sfx.mjs` 归一到 -1dBFS），与 30 个技能音同量级；`smash.wav` 3.02s 最长（含木材尾音）。采样率/声道仍不统一（48k/96k、mono/stereo、24bit）。
- 运行时派生（`build-sfx.mjs`）把 `smash.wav` 截到 0.45s：站桩砸箱每 `SMASH_SWING_SECONDS=0.45s` 一次挥砍沿，保留 2s 木材尾音会叠 4 层糊成一片；截断后归一化也让原本偏轻的开头瞬态更明显。
- 补音效当时未做接入播放；此后已接入（`meta-ui/shell-bridge.js` 的 `SFX_WAV` 合并 `window.SFX_WAV_EXTRA`、`game.pack.ts` 发 `sfxOnce`，提交 `da2fedc`）。站桩砸箱期间每 0.45s 的挥砍沿现在发 `smash` 而不是 `sword_hit`，砸开时再发一次 `smash`。
- **局内锉刀维修持续声 `repair_loop.wav`**：素材库 `MW24_med_stages`（field medical treatment stages / … **bandage**，28 段图集），按包内 README 段表取 `bandage` 变体 2（起点 245435 / 长度 30899 采样 @48k = 0.64s）——起伏 1.5x 最平稳、过零率 3079/s 是布料缠绕的细碎摩擦。第一版用 `MW24_repair_stages` 的 `power_tool` 变体 1，真机反馈「像手机震动 / 吹喇叭」而非修装备，故换成缠纱布方向。`build-sfx.mjs` 的 `REPAIR_LOOP` 做 0.01s 首尾淡化 + 峰值 -3.1dBFS（素材原 RMS -32.4dB 偏轻，需补到能暴露位置），派生 0.64s / RMS -18.1dB / 过零 3116/s / 接缝 0.009，作为 `sfxApply` 的 `src.loop=true` 循环声源。`game.pack.ts` 把 `p.repair !== null` 的**全体玩家**报成 `{id:'repair-'+p.id, kind:'repair_loop', x, y}`（该字段进 PLAYER_KEYS/hash，两端一致），带坐标空间化 + 距离衰减，边修边移动时 panner 跟着更新，打断/完成时差集停 voice，敌对玩家可据此听到并定位。
- **裂阵斩改 3 秒持续风声 `spin_loop.wav`**：原 `rend_formation.wav`（EF12_sword_whoosh_v01）与闪避的 v02 同系列，且只在起手响一下，与「瞬发 3 秒旋转、每 0.5s 一段共 6 段」不符。素材库 `MW08_wind_bed` 的 heavy 段前 3s（steady wind bed / loop），派生 3.00s / 峰值 -3.1dB / RMS -16.8dB / seam 接缝 0。`game.pack.ts` 在 `p.spin !== null`（72 tick / 6 段，进 PLAYER_KEYS/hash）时挂跟随玩家的循环声源、结束/打断停 voice，并在技能 CD 起手沿跳过 `rend_formation` 不再发旧 whoosh。
- **霜锋秘仪起手 + 砸落两声**：原 `ult_dionysus.wav`（EF12_hit_stone_v01，RMS -29.1dB）真机反馈「太小、像水滴落水面，没有砸到地上的感觉」。`build-sfx.mjs` 的 `CAST_SLAM` 在派生层把 `ult_dionysus` kind 换源为 `ult_hephaestus.wav`（MW16_impact / howitzer ground detonation）前 0.6s：0.60s / RMS -14.5dB / 过零 1668/s 的低频厚重起势（原 wav 被播放器独占，未写盘）。砸落新增 `frost_verdict.wav`（同源前 1.5s，1.50s / RMS -18.3dB / 过零 2047/s），由 `strike()` 的 shock fx 重映射 `frostVerdict` 新增沿触发，与 90 伤 / 石化同帧、带落点坐标。
- **传送门引导持续声 `portal_channel.wav`**：素材库 `WF19_sustain`（spell charge sustain / **interruptible casting loop** / channeling spell layer / loopable charge bed），包内 README 明写「可中断的持续蓄力层」：蓄力开始淡入循环、取消/死亡/离场淡出停止、world 空间挂实际发声实体、同一发声体上限 1。原 2.45s / RMS -37.6dB 偏轻且起伏仅 1.1x，`build-sfx.mjs` 的 `PORTAL_CHANNEL` 保留完整长度、峰值补到 -3.1dBFS、用 `seamSec` 直流对齐循环点（原重采样后接缝 0.15，普通 crossfade 反而更差，对齐后 0.0000），派生 RMS -16.9dB。`game.pack.ts` 把 `p.channel !== null` 的**全体玩家**报成 `{id:'channel-'+p.id, kind:'portal_channel', x,y}`，坐标取被引导的门（门不动），8 秒引导期间循环，打断/完成时差集停 voice；`p.channel` 进 PLAYER_KEYS/hash，敌对玩家可据此听到并定位。
- **不熄战神施法音**：`ult_ares.wav` 派生后原本峰值 -1.0dB / RMS -15.0dB（35 条里最响的一档），真机反馈「施法阶段声音太大」。`build-sfx.mjs` 的 `CAST_TAME.ult_ares = 0.5` 只压这一条：峰值 -7.0dB / RMS -21.0dB（降 6dB），时长与其它音不变；`fire_bed` 火海底噪不动。
- **火区持续底噪 `fire_bed`**（运行时派生 kind，无独立 wav）：与 `forge_burst.wav` 同源，但保留 `EF18_furnace_fire` 完整 10.5s 循环层、首尾交叉淡化、峰值压到 -12dBFS（RMS -26.7dB），只作 `sfxApply` 的循环声源。`game.pack.ts` 把 `element==='ares' && life>0` 的每个 zone 报成 `{id:'zone-'+uid, kind:'fire_bed', x, y}`，覆盖落烬火墙与不熄战神火海（续期不换 uid），zone 消失时差集停 voice；`forge_burst` 自身仍是 1.5s 一次性起手音。

**动作音效原始包与资产 ID**

| 音频 | 下载目录（`.assetlib/extracted/` 下） | 素材 asset_id |
|:--|:--|:--|
| `sword_hit` | `library-f670ebd1-03a2-4003-a91d-77ad74a51f66` | `6b03ac42e5968a91228dc69b` |
| `smash` | `library-712b2a21-e41b-4fd2-b034-fe22ddf9023b` | `6ae36fa05cf988e22912a7eb` |
| `dodge` | `library-b5ec6486-f186-4032-8b8a-9e5f4cbd2de6` | `6b03ac443669178870dcfc8d` |
| `arrow_shot` | `library-5c28cb81-3ce9-4355-81a9-deb0d876010d` | `6ae36fa033dfe81a8e3aa237` |
| `staff_attack` | `library-663d629b-8362-48cb-a9ea-03f71552940c` | `6ae36fa15cf988e22912a7f1` |
