/**
 * 消耗品（设计文档 8.3 / 5.2）。
 *
 * **红药 / 蓝药是背包物品，不是「每局免费发的瓶数」**。这一条是 5.2 抗通胀的第二个出口：
 * 带多少用多少，死了连药一起丢。以前 `GameState.potions` 那个计数器就是它之前的临时形态，
 * 现在删掉了 —— 计数改成「背包里有几瓶」（`countConsumable`），状态只有一份。
 *
 * 两条拒绝必须免费（不消耗）：满蓝不喝蓝药、满血不喝红药；正在回蓝时不叠加。
 */

import type { InventoryState } from '../meta/inventory.ts';
import { countOf, findItem, qualityRank, takeFromStack, takeOneFromBag } from '../meta/inventory.ts';
import { consumable } from '../resource/generated/consumable.ts';
import { item as itemRows } from '../resource/generated/item.ts';
import { durabilityMaxOf, durabilityOf, repairEquipment } from './durability.ts';
import { burst, say } from './effects.ts';
import { repairTimeMul } from './passives.ts';
import type { GameState, Player, RepairState, StepInput } from './state.ts';

/** `item.xlsx` 的两个消耗品 id（与战利品池 / 局外目录同一份来源）。 */
export const POTION_HP_ID = '30002';
export const POTION_MP_ID = '30003';

const BY_ID = new Map(consumable.map((row) => [String(row.id), row]));

/**
 * 每瓶药的效果**来自 `tables/consumable.xlsx`（每瓶一行）**，不是全局手感常量 ——
 * 加第三种药只要在表里加一行，代码不用动。缺行时按"没有效果"处理并拒绝使用：
 * 宁可提示"未配置"，也别喝下去什么都不发生。
 */
export interface ConsumableEffect {
  readonly hpRestore: number;
  /** 红药缓慢回复秒数；由 `consumable.xlsx::hp_seconds` 提供。 */
  readonly hpSeconds: number;
  readonly manaRestore: number;
  readonly manaSeconds: number;
  /** `consumable.xlsx::repair_amount`：局内维修道具一次补多少点耐久（非维修道具为 0）。 */
  readonly repairAmount: number;
  /** `consumable.xlsx::repair_seconds`：局内维修引导秒数（三档同为 5）。 */
  readonly repairSeconds: number;
  readonly hint: string;
}

export function consumableEffect(id: string): ConsumableEffect | null {
  const row = BY_ID.get(id);
  if (row === undefined) return null;
  return {
    hpRestore: row.hp_restore,
    hpSeconds: row.hp_seconds,
    manaRestore: row.mana_restore,
    manaSeconds: row.mana_seconds,
    repairAmount: row.repair_amount,
    repairSeconds: row.repair_seconds,
    hint: row.hint,
  };
}

/** 蓝药：总量与速率（8.3：缓慢回复，不是一口回满）。 */
export const POTION_MANA = consumableEffect(POTION_MP_ID)?.manaRestore ?? 0;
export const POTION_SECONDS = consumableEffect(POTION_MP_ID)?.manaSeconds ?? 0;
/** 红药：总共回多少生命、分几秒回完（都来自 `consumable.xlsx`）。 */
export const POTION_HP_HEAL = consumableEffect(POTION_HP_ID)?.hpRestore ?? 0;
export const POTION_HP_SECONDS = consumableEffect(POTION_HP_ID)?.hpSeconds ?? 0;

/** 背包里有几瓶（不统计仓库：仓库永不进战局）。**按件数算，不是格子数**。 */
export function countConsumable(run: InventoryState, defId: string): number {
  // 堆叠（设计 5.1）：一格 5 瓶就是 5 瓶。以前数格子，叠起来以后会显示"只有 1 瓶"。
  return countOf(run.bag, defId);
}

/** 从背包取走一瓶（一叠里扣 1，扣空才删格）。没有就返回 false，状态不变。 */
function takeConsumable(run: InventoryState, defId: string): boolean {
  return takeOneFromBag(run, defId);
}

function runOver(s: GameState): boolean {
  return s.gameOver || s.extracted || s.timedOut || s.cleared;
}

/**
 * 喝药的**唯一结算入口**（门禁 / 效果 / 提示 / 特效同源）。
 * `take` 决定「从哪一叠取一瓶」：Z/X 走 `takeOneFromBag`（按类型从背包挑一叠），
 * 局内点击「使用」走 `takeFromStack(run, uid, 1)`（精确消耗被点的那一格）。
 * 拒绝必须先于 take，且全部免费 —— 任何门禁不过都不许扣物品。
 */
function applyPotion(s: GameState, defId: string, take: () => boolean): boolean {
  const effect = consumableEffect(defId);
  const wantsHp = effect !== null && effect.hpRestore > 0 && effect.hpSeconds > 0;
  const wantsMp = effect !== null && effect.manaRestore > 0 && effect.manaSeconds > 0;
  if (effect === null || (!wantsHp && !wantsMp)) return false;  // 锉刀不是喝的
  if (wantsHp && s.hp >= s.maxHp) { say(s, '生命已满 · 先留着红药'); return false; }
  if (wantsMp && s.mana >= s.maxMana) { say(s, '法力已满 · 先留着蓝药'); return false; }
  // 药效不叠加：正在回复时再喝只是把计时重置，等于白扔一瓶。按各自计时独立判，
  // 别让「回血中」顺带把蓝药也挡掉（与 Z/X 原有口径一致）。
  if ((wantsHp && s.hpSurge > 0) || (wantsMp && s.manaSurge > 0)) {
    say(s, '上一瓶还在回复中');
    return false;
  }
  if (!take()) return false;
  if (wantsHp) {
    s.hpSurge = effect.hpSeconds;
    say(s, `喝下红药 · ${effect.hpSeconds} 秒内回复 ${effect.hpRestore} 点生命`);
    burst(s, s.player.x, s.player.y - 30, '#e2564f', 12, 90);
  }
  if (wantsMp) {
    s.manaSurge = effect.manaSeconds;
    say(s, `喝下蓝药 · ${effect.manaSeconds} 秒内回复 ${effect.manaRestore} 点法力`);
    burst(s, s.player.x, s.player.y - 30, '#60a5fa', 12, 90);
  }
  return true;
}

/**
 * 局内点击「使用」（2026-12-10）：按 uid 精确消耗**那一叠**里的一瓶。
 * 背包格与保险格都算（保险格里的药此前 Z/X 喝不到），其余容器 / 非药水一律拒绝。
 * 由 `simulation.ts::applyFrameRunCmd` 在服务器贴定的那一帧、withPlayer 上下文里调用。
 */
export function usePotionStack(s: GameState, run: InventoryState, uid: string): boolean {
  if (runOver(s)) return false;
  const loc = findItem(run, uid);
  if (loc === null || loc.where !== 'grid') return false;
  if (loc.container !== 'bag' && loc.container !== 'safe') return false;
  return applyPotion(s, loc.item.defId, () => takeFromStack(run, uid, 1) === 1);
}

/**
 * 喝蓝药：背包里必须真的有一瓶。
 * 拒绝顺序是刻意的 —— 先说「没有药」，再说「用不上」，玩家才知道该去补货还是该留着。
 */
export function drinkPotion(s: GameState): boolean {
  if (runOver(s)) return false;
  if (countConsumable(s.runInventory, POTION_MP_ID) <= 0) {
    say(s, '背包里没有蓝药了 · 局内搜刮或带药下场');
    return false;
  }
  return applyPotion(s, POTION_MP_ID, () => takeConsumable(s.runInventory, POTION_MP_ID));
}

/** 喝红药：按表里配的总量与秒数缓慢回血，满血不喝（不能当水喝）。 */
export function healPotion(s: GameState): boolean {
  if (runOver(s)) return false;
  if (countConsumable(s.runInventory, POTION_HP_ID) <= 0) {
    say(s, '背包里没有红药了');
    return false;
  }
  return applyPotion(s, POTION_HP_ID, () => takeConsumable(s.runInventory, POTION_HP_ID));
}

/* ------------------------------ 局内维修道具 ------------------------------ */

/** 品质只来自 `item.xlsx::quality`（`ItemInstance` 上没有品质字段）。 */
const ITEM_QUALITY = new Map(itemRows.map((r) => [String(r.id), r.quality]));
function qualityOf(defId: string | undefined): string | null {
  return defId === undefined ? null : (ITEM_QUALITY.get(defId) ?? null);
}

export interface RepairToolSpec {
  readonly amount: number;
  readonly seconds: number;
  readonly quality: string;
}

/**
 * 某一件物品是不是维修道具（`consumable.xlsx` 里 `repair_amount > 0` 的行），
 * 以及它的品质（`item.xlsx::quality`）。18 个道具共用这条判据，
 * 主窗口壳层与判定层都读同一份表，没有硬编码 id 名单。
 */
export function repairToolOf(defId: string): RepairToolSpec | null {
  const effect = consumableEffect(defId);
  if (effect === null || !(effect.repairAmount > 0) || !(effect.repairSeconds > 0)) return null;
  const quality = qualityOf(defId);
  if (quality === null || qualityRank(quality) < 0) return null;
  return { amount: effect.repairAmount, seconds: effect.repairSeconds, quality };
}

/**
 * 品质门禁（用户 2026-12-09）：**维修道具只能修品质 ≤ 自己的装备**。
 * 品质阶来自 `meta/inventory.ts::qualityRank`，两端同一份表 + 同一份 F ⇒ 结论逐位一致。
 * 未知品质一律拒绝，不能当成最低档放行。
 */
export function repairQualityOk(toolQuality: string, targetDefId: string | undefined): boolean {
  const tool = qualityRank(toolQuality);
  const target = qualityRank(qualityOf(targetDefId));
  return tool >= 0 && target >= 0 && tool >= target;
}

/**
 * 起手 5 秒维修引导（由 `simulation.ts::applyFrameRunCmd` 在服务器贴定的那一帧、
 * `withPlayer(s, p)` 上下文里调用）。
 *
 * 拒绝必须免费：没道具 / 不是维修道具 / 目标槽没装备 / 无耐久概念 / 耐久已满 /
 * 品质不够 / 已有引导，都返回 null，**不取走道具、不写 S**。`toolUid`、档位点数
 * 与工具品质存进 `RepairState`（进 hash），完成时不再依赖本机背包以外的任何东西。
 */
export function beginRepair(s: GameState, p: Player, toolUid: string, slot: number): RepairState | null {
  if (p.repair !== null) return null;
  const tool = p.runInventory.bag.find((it) => it.uid === toolUid);
  if (tool === undefined) return null;
  const spec = repairToolOf(tool.defId);
  if (spec === null) return null;
  const target = p.runInventory.equipped[slot] ?? null;
  const cap = durabilityMaxOf(target);
  if (cap <= 0 || durabilityOf(target) >= cap) return null;
  if (!repairQualityOk(spec.quality, target?.defId)) {
    say(s, `锉刀品质不够 · ${spec.quality} 品质只能修同级及以下的装备`);
    return null;
  }
  // 冬藏（repair_time_mul=0.6）：起手时长按铭刻倍率压到 3 秒，5 秒是表值基准。
  // 倍率只读 `p.starNodes`（PLAYER_KEYS / hash），两端在同一份 S 上必然算出同一个
  // `seconds`；V 层读条与移速计时的 total 同源乘倍率，不会从半截进度起跳。
  return {
    toolUid, slot, amount: spec.amount,
    seconds: spec.seconds * repairTimeMul(p), toolQuality: spec.quality,
  };
}

/**
 * 完成结算：先确认「那一叠道具还在、档位与品质没变、目标槽仍然缺耐久、
 * 品质门禁仍成立」，再按 uid 取走**一件**（`takeFromStack` 处理堆叠），最后补耐久。
 * 任一条件不满足就是免费拒绝 —— 引导中途丢掉锉刀 / 换装备不会白扣。
 */
function finishRepair(s: GameState, p: Player, r: RepairState): void {
  const tool = p.runInventory.bag.find((it) => it.uid === r.toolUid);
  const spec = tool === undefined ? null : repairToolOf(tool.defId);
  if (spec === null || spec.amount !== r.amount || spec.quality !== r.toolQuality) return;
  const target = p.runInventory.equipped[r.slot] ?? null;
  const cap = durabilityMaxOf(target);
  if (cap <= 0 || durabilityOf(target) >= cap) return;
  if (!repairQualityOk(r.toolQuality, target?.defId)) return;
  if (takeFromStack(p.runInventory, r.toolUid, 1) !== 1) return;
  const restored = repairEquipment(p, r.slot, r.amount);
  if (restored > 0) say(s, `维修完成 · 耐久 +${restored}`);
}

/**
 * 逐帧推进维修引导（在 `updatePlayer()` 的 `classifyPointer` 之后调用）。
 *
 * 口径（用户 2026-12-09）：可自由移动、移速 -70%、受击不打断；
 * **主动攻击 / 放技能 / 闪避**打断，打断不扣道具。秒数按 `dt` 衰减，
 * 与 `hpSurge` 同一份 F 的口径，两端逐位一致；`seconds` 进 PLAYER_KEYS / hash。
 */
export function advanceRepair(s: GameState, p: Player, input: StepInput, dt: number): void {
  const r = p.repair;
  if (r === null) return;
  const interrupted = input.dodge === true
    || (input.skill !== undefined && input.skill !== null)
    || p.intent.attackOrder;
  if (interrupted) {
    p.repair = null;
    say(s, '维修中断 · 锉刀还在背包里');
    return;
  }
  const left = r.seconds - dt;
  if (left > 0) {
    p.repair = { ...r, seconds: left };
    return;
  }
  p.repair = null;
  finishRepair(s, p, r);
}
