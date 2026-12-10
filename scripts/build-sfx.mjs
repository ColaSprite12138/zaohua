/**
 * 运行时音效注册表（由 scripts/inject-shell.mjs 直接 import，不落生成物）。
 *
 * `assets/library/sfx/*.wav` 是素材库原 WAV 的副本（权威源，共 54.5MB），
 * 不能整段内联进 17.8MB 的 dist/index.html。这里按
 * `assets/library/sfx/SKILL_SFX_MAP.md` 记录的素材性质派生一份**运行时音频**：
 *
 *  - 7 个 MW* 图集：按包内 README 段表取第 1 段（起点/长度均为采样数）。
 *    段表口径见对照表「接入前必须知道的事」第 1 条，README 原文要求
 *    「运行时需按段位切取，不要把整张图集当作单次音效直接播放」。
 *  - 6 个 EF* 循环层：截前 1.5s（它们是持续段，不是起手音）。
 *  - 其余 one-shot：上限 2.0s（兑现音不需要更长）。
 *  - 统一 32kHz / 16bit / mono，线性插值重采样，峰值归一到 -1dBFS 防削波。
 *  - `footstep_walk.wav` 不在此列：它是 1.648s 六步无缝循环声源，
 *    继续由 shell-bridge.js 的 FOOTSTEP_WAV 常量提供，裁段会破坏循环点。
 *
 * 纯 V 层资源，不进 GameState、不进 hash、不碰判定层。
 */
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SFX_DIR = 'assets/library/sfx';
const RATE = 32000;
const PEAK = 0.89;

/** MW 图集首段（采样数），来自各包 README 段表，抄录自 SKILL_SFX_MAP.md。 */
const ATLAS_FIRST = Object.freeze({
  ult_hephaestus: [0, 144000],      // MW16_impact, 48k
  tide_splash: [0, 182156],         // MW15_debris_water, 48k
  surge_wave: [0, 576000],          // MW21_ship_water kn00, 48k
  ult_zeus: [0, 528000],            // MW08_thunder, 48k
  moon_piercer: [0, 10073],         // MW23_radar_contact, 48k
  ult_apollo: [0, 136404],          // MW15_blast, 48k
  tactical_wall: [0, 168000],       // MW08_wind_gust, 48k
});
/** EF 循环层（截 1.5s），来自包内 README「内容说明」。 */
const LOOP_BEDS = new Set([
  'forge_burst', 'ult_ares', 'foam_bind', 'ult_poseidon',
  'plague_arrow', 'ult_demeter',
]);
const ONE_SHOT_MAX_SEC = 2.0;
const LOOP_MAX_SEC = 1.5;
/**
 * 砸箱音与挥砍间隔对齐：`state.ts::SMASH_SWING_SECONDS = 0.45`，
 * `destructibles.ts` 每 0.45s 补一次挥砍动作。若保留 WF15_wood 的 2s 木材
 * 尾音，站桩 2–4s 期间会叠 4 层糊成一片；截到 0.45s 后归一化，瞬态也更明显。
 */
const SWING_ALIGNED = Object.freeze({ smash: 0.45 });
/**
 * 闪避音单独收一下（不改 dodge.wav 原素材）：EF12_sword_whoosh_v02 归一化后
 * RMS -14.5dB、过零率 3723/s，是 35 条里最响最尖的一条，真机反馈「刺耳」。
 * 一阶低通削高频，再在归一化之后降增益，让它回落到其它动作音的量级。
 */
const DODGE_TAME = Object.freeze({ lowpass: 0.05, gain: 0.55, pitch: 0.75 });
/**
 * 不熄战神（ult_ares）起手/读条那一下的派生音是 1.5s 熔炉轰鸣，
 * 归一化后 RMS -15.0dB，真机反馈「施法阶段声音太大」。只压这一条派生音，
 * 不碰 fire_bed（火海持续底噪，本来就是 -26.7dB 的底噪量级）。
 */
const CAST_TAME = Object.freeze({ ult_ares: 0.5 });
/**
 * 局内锉刀维修的持续声源：`repair_loop.wav` 来自 MW24_med_stages 段表的
 * `bandage` 变体 2（0.64s 布料缠绕摩擦；真机反馈上一版 power_tool 工具声
 * 像手机震动 / 吹喇叭，改成「缠纱布」）。它走 sfxApply 的 src.loop=true，
 * 所以做首尾交叉淡化消接缝；素材本身偏轻（RMS -32.4dB），峰值补到 -3dBFS
 * 让敌对玩家在距离衰减内仍听得见。
 */
const REPAIR_LOOP = Object.freeze({ peak: 0.7, crossfadeSec: 0.01 });
/**
 * 传送门引导（8 秒可打断）：素材库 `WF19_sustain`，包内 README 明确是
 * 「可中断的持续蓄力层」（蓄力开始淡入循环，释放/取消/死亡/离场淡出停止，
 * world 空间挂实际发声实体）。原 2.45s / RMS -37.6dB 偏轻且循环点天然连续
 * （接缝 0.0099），所以保留完整长度不截段、也不做首尾淡化（实测加 0.01s
 * crossfade 反而把接缝推到 0.47），只把峰值补到 -3dBFS 让敌对玩家
 * 在距离衰减内听得见。
 */
const PORTAL_CHANNEL = Object.freeze({ peak: 0.7, seamSec: 0.01 });
/**
 * 裂阵斩 3 秒旋转：`spin_loop.wav` 来自 MW08_wind_bed 段表 heavy 段前 3s
 * （steady wind bed，不是与闪避同系列的 EF12_sword_whoosh）。3s 循环声源
 * 与旋转等长，seam 对齐循环点，峰值 -3dBFS。
 */
const SPIN_LOOP = Object.freeze({ peak: 0.7, seamSec: 0.01 });
/**
 * 霜锋秘仪起手音：原 `ult_dionysus.wav`（EF12_hit_stone_v01，RMS -29.1dB）
 * 真机反馈「太小、像水滴落水面」，改用 `ult_hephaestus.wav`（MW16_impact，
 * heavy artillery shell impact / howitzer ground detonation）前 0.6s 的厚重
 * 低频砸地起势。原 wav 被播放器独占时不强写，运行时派生层换源即可。
 */
const CAST_SLAM = Object.freeze({ source: 'ult_hephaestus.wav', maxSec: 0.6 });
/**
 * 持续燃烧底噪：与 `forge_burst.wav` 同源（EF18_furnace_fire，原 10.5s
 * loopable ambience bed），但**不截段**——截短的循环点会有周期性咔哒。
 * 派生后做首尾交叉淡化，峰值压到 -12dBFS：底噪不该盖过技能音。
 * 只作为 sfxApply 的持续声源（src.loop=true），不参与一次性音。
 */
const FIRE_BED = Object.freeze({ source: 'forge_burst.wav', peak: 0.25, crossfadeSec: 0.1 });

/** 解析 PCM WAV（16/24-bit、任意采样率、mono/stereo），返回各声道 float 数组。 */
function readWav(file) {
  const b = readFileSync(file);
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error(`${file}: not a RIFF/WAVE`);
  }
  let off = 12, fmt = null, data = null;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4);
    const size = b.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') {
      fmt = {
        format: b.readUInt16LE(body),
        channels: b.readUInt16LE(body + 2),
        rate: b.readUInt32LE(body + 4),
        bits: b.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      data = b.subarray(body, body + size);
      break;
    }
    off = body + size + (size % 2);
  }
  if (!fmt || !data) throw new Error(`${file}: missing fmt/data`);
  // 0xFFFE = WAVE_FORMAT_EXTENSIBLE；这批 96k/24bit 的 WF 包用它包 PCM，
  // SubFormat 仍是 PCM，按普通 PCM 读即可（Python wave 也是这么解析的）。
  if ((fmt.format !== 1 && fmt.format !== 0xfffe) || (fmt.bits !== 16 && fmt.bits !== 24)) {
    throw new Error(`${file}: unsupported PCM ${fmt.format}/${fmt.bits}bit`);
  }
  const bytes = fmt.bits / 8;
  const frames = Math.floor(data.length / (bytes * fmt.channels));
  const ch = [];
  for (let c = 0; c < fmt.channels; c += 1) ch.push(new Float32Array(frames));
  const full = 1 << (fmt.bits - 1);
  for (let i = 0; i < frames; i += 1) {
    for (let c = 0; c < fmt.channels; c += 1) {
      const p = (i * fmt.channels + c) * bytes;
      let v;
      if (bytes === 2) v = data.readInt16LE(p);
      else {
        v = data[p] | (data[p + 1] << 8) | (data[p + 2] << 16);
        if (v >= 1 << 23) v -= 1 << 24;
      }
      ch[c][i] = v / full;
    }
  }
  return { rate: fmt.rate, ch };
}

/** 转 mono + 按段截取 + 线性重采样到 RATE。 */
function derive(file, name, opts = {}) {
  const { rate, ch } = readWav(file);
  let start = 0, length = ch[0].length;
  if (opts.full) {
    // 完整循环层：不截段，保留原素材自己的循环点。
  } else if (ATLAS_FIRST[name]) {
    // 段表采样数基于该包自己的采样率（这 7 个均为 48k）。首段本身可能是
    // 12s 的循环段（MW21 kn00 / MW08 thunder），再按一次性音上限取段内前 2s。
    [start, length] = ATLAS_FIRST[name];
    length = Math.min(length, ch[0].length - start, Math.round(rate * ONE_SHOT_MAX_SEC));
  } else {
    const maxSec = opts.maxSec ?? SWING_ALIGNED[name] ?? (LOOP_BEDS.has(name) ? LOOP_MAX_SEC : ONE_SHOT_MAX_SEC);
    length = Math.min(length, Math.round(rate * maxSec));
  }
  if (length <= 0) throw new Error(`${name}: empty segment`);
  // pitch < 1 = 降速重采样：音高按 pitch 下移、时长按 1/pitch 拉长，
  // 不需要改壳层 playbackRate，也不改原 wav。
  const pitch = opts.pitch ?? 1;
  const outLen = Math.max(1, Math.round((length * RATE) / (rate * pitch)));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i += 1) {
    const pos = start + (i * rate * pitch) / RATE;
    const i0 = Math.floor(pos);
    const frac = pos - i0;
    const i1 = Math.min(i0 + 1, start + length - 1);
    let sum = 0;
    for (let c = 0; c < ch.length; c += 1) {
      const a = ch[c][i0] ?? 0;
      sum += a + ((ch[c][i1] ?? a) - a) * frac;
    }
    out[i] = sum / ch.length;
  }
  // 只对 dodge 做一阶低通：削掉 sword_whoosh 的高频破空，保留身法掠过的形状。
  if (name === 'dodge') {
    let y = 0;
    for (let i = 0; i < out.length; i += 1) {
      y += DODGE_TAME.lowpass * (out[i] - y);
      out[i] = y;
    }
  }
  // 循环底噪：把末尾一段渐变到开头一段，让 src.loop=true 的接缝连续。
  if (opts.crossfadeSec) {
    const fade = Math.min(Math.round(RATE * opts.crossfadeSec), Math.floor(out.length / 4));
    for (let i = 0; i < fade; i += 1) {
      const k = (i + 1) / fade;
      out[out.length - fade + i] = out[out.length - fade + i] * (1 - k) + out[i] * k;
    }
  }
  // 直流对齐接缝：把末尾一小段渐变到开头第一帧的值，使循环点波形连续。
  // 对噪声型持续层比「尾部渐变到头部形状」的 crossfade 更有效。
  if (opts.seamSec) {
    const fade = Math.min(Math.round(RATE * opts.seamSec), Math.floor(out.length / 4));
    const target = out[0];
    for (let i = 0; i < fade; i += 1) {
      const k = (i + 1) / fade;
      const j = out.length - fade + i;
      out[j] = out[j] * (1 - k) + target * k;
    }
  }
  let peak = 0;
  for (const v of out) peak = Math.max(peak, Math.abs(v));
  const tamed = name === 'dodge' ? DODGE_TAME.gain : (CAST_TAME[name] ?? 1);
  const gain = (peak > 0 ? (opts.peak ?? PEAK) / peak : 1) * tamed;
  const wav = Buffer.alloc(44 + outLen * 2);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36 + outLen * 2, 4);
  wav.write('WAVE', 8, 'ascii');
  wav.write('fmt ', 12, 'ascii');
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);                 // PCM
  wav.writeUInt16LE(1, 22);                 // mono
  wav.writeUInt32LE(RATE, 24);
  wav.writeUInt32LE(RATE * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36, 'ascii');
  wav.writeUInt32LE(outLen * 2, 40);
  for (let i = 0; i < outLen; i += 1) {
    wav.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(out[i] * gain * 32767))), 44 + i * 2);
  }
  return { uri: `data:audio/wav;base64,${wav.toString('base64')}`, sec: +(outLen / RATE).toFixed(2), bytes: wav.length };
}

/** 返回注入用的 <script> 内容：window.SFX_WAV_EXTRA = { kind -> data URI }。 */
export function sfxWavScript(root) {
  const dir = path.join(root, SFX_DIR);
  const names = readdirSync(dir).filter((f) => f.endsWith('.wav') && f !== 'footstep_walk.wav').sort();
  const table = {};
  const detail = [];
  for (const file of names) {
    const kind = file.slice(0, -4);
    const opts = kind === 'dodge' ? { pitch: DODGE_TAME.pitch }
      : kind === 'repair_loop'
        ? { full: true, peak: REPAIR_LOOP.peak, crossfadeSec: REPAIR_LOOP.crossfadeSec }
          : kind === 'portal_channel'
            ? { full: true, peak: PORTAL_CHANNEL.peak, seamSec: PORTAL_CHANNEL.seamSec }
            : kind === 'spin_loop'
              ? { full: true, peak: SPIN_LOOP.peak, seamSec: SPIN_LOOP.seamSec }
              : {};
    const d = derive(path.join(dir, file), kind, opts);
    table[kind] = d.uri;
    detail.push({ kind, sec: d.sec, bytes: d.bytes });
  }
  // 火区持续底噪是运行时派生 kind，没有独立的 wav 文件（与 forge_burst 同源）。
  const bed = derive(path.join(dir, FIRE_BED.source), 'fire_bed', {
    full: true, peak: FIRE_BED.peak, crossfadeSec: FIRE_BED.crossfadeSec,
  });
  table.fire_bed = bed.uri;
  detail.push({ kind: 'fire_bed', sec: bed.sec, bytes: bed.bytes });
  // 霜锋秘仪起手音在派生层换源（原 wav 被播放器占用时也无需写盘）。
  const slam = derive(path.join(dir, CAST_SLAM.source), 'ult_dionysus_slam', { maxSec: CAST_SLAM.maxSec });
  table.ult_dionysus = slam.uri;
  detail.push({ kind: 'ult_dionysus(派生换源)', sec: slam.sec, bytes: slam.bytes });
  const script = `window.SFX_WAV_EXTRA = ${JSON.stringify(table)};`;
  return { script, detail, bytes: Buffer.byteLength(script, 'utf8'), count: names.length };
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === self) {
  const root = path.resolve(path.dirname(self), '..');
  const r = sfxWavScript(root);
  console.log(`[ OK ] ${r.count} sfx, ${(r.bytes / 1048576).toFixed(2)} MB script`);
  for (const d of r.detail) console.log(`  ${d.kind.padEnd(16)} ${String(d.sec).padStart(5)}s ${(d.bytes / 1024).toFixed(0)} KB`);
}
