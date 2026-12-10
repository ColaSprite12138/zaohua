/**
 * COMBAT / in-run inventory — OWNED BY THE ENGINE WORKER.
 *
 * The lobby (main window) and the run (Engine Worker) are two different JS
 * heaps with two different InventoryState objects. This module is the Worker's
 * side of that boundary: it registers the authored catalog into THIS heap,
 * applies in-run bag/equipment commands, and resolves equipped weapons into
 * combat numbers. `assets/meta/inventory.ts` is imported ONLY as a stateless
 * rules library (zero imports, pure functions); no state object crosses heaps.
 *
 * A run owns bag + all ten equipment slots. It owns NO stash: every grid
 * command is forced to 'bag', so a displaced item can never vanish into an
 * invisible container.
 */

import { item } from '../resource/generated/item.ts';
import { weapon } from '../resource/generated/weapon.ts';
import { equip_durability } from '../resource/generated/equip_durability.ts';
import { type AffixGear } from '../meta/affix.ts';
import {
  addToBag, createInventoryState, equipItem, itemDef, itemFields, loadoutFromRun, placeItem,
  registerItemDefs, runInventoryFrom, setActiveWeapon, unequipItem,
  type AffixOnItem, type InventoryState, type ItemFields, type ItemInstance,
  type MainStatInstance, type RunLoadout,
} from '../meta/inventory.ts';

let catalogReady = false;

/**
 * The authored catalog is a per-heap global. The Worker must register it too,
 * or a weighted loot roll with id "10006" would throw in `itemDef()` here even
 * though the main window knows that id. Idempotent.
 */
export function ensureItemCatalog(): void {
  if (catalogReady) return;
  catalogReady = true;
  // `item.xlsx` 是全部公共属性的唯一来源（`weapon.xlsx` 只管战斗属性）。
  // 两个 heap 各注册一份目录，漏掉任何字段都会让局内与局外对不上。
  // 防具耐久上限在 `equip_durability.xlsx`（部位 × 品质），与局外壳层
  // `inject-shell.mjs` 用同一份 join 键，两个 heap 的目录不会漂移。
  const armorDurability = new Map(
    equip_durability.map((r) => [`${r.equip}:${r.quality}`, r.durability]),
  );
  registerItemDefs(item.map((r) => {
    const armorMax = r.equip && r.quality && r.equip !== 'weapon'
      ? armorDurability.get(`${r.equip}:${r.quality}`) : undefined;
    return {
      id: String(r.id),
      name: String(r.name),
      // item_type 决定「能不能装备」；占格由 cols/rows 明确给出。
      item_type: String(r.item_type),
      // 护具靠 `equip` 落到对应装备槽；不 join 就会全部退成武器槽。
      ...(r.equip ? { equip: r.equip } : {}),
      stack_size: r.stack_size,
      quality: String(r.quality),
      ...(armorMax === undefined ? {} : { durability: armorMax }),
      sell_price: r.sell_price,
      cols: r.cols,
      rows: r.rows,
      desc: String(r.desc),
      ...(r.lore ? { lore: String(r.lore) } : {}),
    };
  }));
}

/** Build the run's own state from the lobby's deploy payload. */
export function makeRunInventory(loadout: RunLoadout): InventoryState {
  ensureItemCatalog();
  return runInventoryFrom(loadout);
}

/**
 * 自动验收夹具（playthrough / 单测）的背包：几瓶蓝药 + 几瓶红药。
 *
 * **只给夹具用**。正式出征的药来自局外背包（搜刮 / 带药下场），所以这里不读任何
 * "每局免费发几瓶"的配置 —— 数量由调用方（`state.ts` 的夹具常量）传进来。
 */
export function seedFixturePotions(
  run: InventoryState, blue: number, red: number,
): InventoryState {
  ensureItemCatalog();
  for (let i = 0; i < blue; i += 1) addToBag(run, `potion-mp-${i + 1}`, '30003');
  for (let i = 0; i < red; i += 1) addToBag(run, `potion-hp-${i + 1}`, '30002');
  return run;
}

/** Serialise the whole run state for the clear settlement / panel snapshot. */
export function snapshotRun(run: InventoryState): RunLoadout {
  return loadoutFromRun(run);
}

/**
 * 局内面板发来的编辑指令。**`container` 必须带上**：保险格是独立容器（设计 4），
 * 以前这里把落点写死成 `'bag'`，局内把药拖进保险格会静默落进背包。
 * 一局没有仓库（`stash` 恒空），所以只接受 `bag` / `safe`。
 */
export type RunContainer = 'bag' | 'safe';

function runContainer(value: unknown): RunContainer {
  return value === 'safe' ? 'safe' : 'bag';
}

export type RunCommand =
  | {
    readonly action: 'place'; readonly uid: string;
    readonly container?: RunContainer; readonly col: number; readonly row: number;
  }
  | { readonly action: 'equip'; readonly uid: string; readonly slot: number }
  | {
    readonly action: 'unequip'; readonly slot: number;
    readonly container?: RunContainer; readonly col: number; readonly row: number;
  }
  | { readonly action: 'active'; readonly slot: 0 | 1 }
  /** 拖出局内背包浮层丢弃：由帧同步判定层执行，见下面 takeRunItem。 */
  | { readonly action: 'drop'; readonly uid: string }
  /** 维修道具拖到装备槽：`slot` 是目标装备槽；由帧同步判定层起手 5 秒引导。 */
  | { readonly action: 'repair'; readonly uid: string; readonly slot: number }
  /** 点击红 / 蓝药「使用」：精确消耗这一叠一瓶；由帧同步判定层结算效果。 */
  | { readonly action: 'use'; readonly uid: string };

/**
 * 按 uid 从「背包 / 10 个穿戴槽 / 保险格」摘掉一件，返回原实例。
 * 丢弃不是纯背包编辑：除了摘除，还要在玩家身边生成 `s.drops`（进 hash），
 * 所以只有帧同步判定层 `applyFrameRunCmd()` 能调它，两端在同一逻辑帧对
 * 同一个玩家实体执行；这里不做世界坐标、不读本机身份。
 */
export function takeRunItem(run: InventoryState, uid: string): ItemInstance | null {
  const bagAt = run.bag.findIndex((it) => it.uid === uid);
  if (bagAt >= 0) return run.bag.splice(bagAt, 1)[0];
  const slot = run.equipped.findIndex((it) => it !== null && it.uid === uid);
  if (slot >= 0) {
    const item = run.equipped[slot];
    run.equipped[slot] = null;
    return item;
  }
  const safe = run.safe ?? [];
  const safeAt = safe.findIndex((it) => it.uid === uid);
  if (safeAt >= 0) return safe.splice(safeAt, 1)[0];
  return null;
}

/** A rejected command leaves the run state untouched. */
export function applyRunCommand(run: InventoryState, cmd: RunCommand): boolean {
  ensureItemCatalog();
  switch (cmd.action) {
    case 'place':
      return placeItem(run, cmd.uid, runContainer(cmd.container), cmd.col, cmd.row);
    case 'equip':
      return equipItem(run, cmd.uid, cmd.slot, ['bag']);
    case 'unequip':
      return unequipItem(run, cmd.slot, runContainer(cmd.container), cmd.col, cmd.row);
    case 'active':
      setActiveWeapon(run, cmd.slot);
      return true;
    case 'drop':
    case 'use':
      // 丢弃要同时生成地面掉落物，使用要按这一叠起回复计时，两者都改 `S` 层，
      // 只有帧同步判定层 `applyFrameRunCmd()` 能执行，不是单堆背包编辑能完成的事。
      return false;
    default:
      return false;
  }
}

export interface PickupResult {
  readonly where: 'weapon' | 'bag' | 'full';
  readonly slot?: 0 | 1;
}

/**
 * Collect an explicitly clicked drop INSIDE this heap. An empty weapon slot
 * wins; otherwise the item takes a real 2x3 footprint in the run bag. When
 * the bag is full the drop stays on the ground (the caller decides).
 */
export function collectDrop(
  run: InventoryState,
  uid: string,
  defId: string,
  /** 尸体遗物带着它原来的耐久；普通掉落为 undefined（捡起来就是新的）。 */
  durability?: number,
  /** 掉落时掷好的词条（`affix.ts::rollAffixes`）；药 / 箭没有。 */
  affixes?: readonly AffixOnItem[],
  /** 生成时掷好的恒定伤害（`loot.ts::rollWeaponStat`）；非剑弓没有。 */
  damage?: number,
  /** 生成时掷好的法术强度主词条（`loot.ts::rollMainStat`）；非法杖没有。 */
  spell?: number,
  /** 防具 / 首饰的主词条实例值（`loot.ts::rollMainStat`）；武器 / 消耗品没有。 */
  main?: MainStatInstance,
  /**
   * 遗物 / 当场爆装平铺在 `Drop` 上的**整份实例字段**（`itemFields(drop)`）。
   * 有它就以它为准：耐久上限、重铸 / 修理次数、堆叠数量、展示字段全都跟着走；
   * 普通掉落不带（缺省走上面几个位置参数，行为不变）。
   */
  fields?: ItemFields,
): PickupResult {
  ensureItemCatalog();
  const f = fields === undefined || fields.defId === undefined ? undefined : itemFields(fields);
  // 位置参数仍要落位：`addToBag()` 的合堆判断读它们，避免一叠药被拆成别的语义。
  const worn = durability ?? f?.durability;
  const rolled = affixes ?? f?.affixes;
  const hit = damage ?? f?.damage;
  const power = spell ?? f?.spell;
  const primary = main ?? f?.main;
  const count = f?.count ?? 1;
  // **只有武器能进武器槽**（设计 7.4）。掉落池里现在有药，以前这里无条件塞空槽，
  // 结果捡到一瓶药就被"装备"到主手上了 —— 既违反装备规则，也让耐久 / 伤害无从算起。
  const equippable = itemDef(defId).equip === 'weapon';
  const empty = !equippable ? -1
    : run.equipped[0] === null ? 0 : (run.equipped[1] === null ? 1 : -1);
  if (empty >= 0) {
    run.equipped[empty] = f !== undefined ? { uid, ...f } : {
      uid,
      defId,
      ...(worn === undefined ? {} : { durability: worn }),
      ...(rolled === undefined ? {} : { affixes: rolled.map((a) => ({ ...a })) }),
      ...(hit === undefined ? {} : { damage: hit }),
      ...(power === undefined ? {} : { spell: power }),
      ...(primary === undefined ? {} : { main: { ...primary } }),
    };
    return { where: 'weapon', slot: empty as 0 | 1 };
  }
  return addToBag(run, uid, defId, worn, rolled, hit, count, power, primary, f) !== null
    ? { where: 'bag' }
    : { where: 'full' };
}

/**
 * Melee damage from `weapon.xlsx` for an authored id (口径 B：白值不再被
 * 装备词条放大，力量的加成由 `attributes.ts` 单独加算). The demo `longsword` (and any unknown id)
 * has no table row and returns null, so `attack.ts` falls back to the legacy
 * baseline instead of inventing a number.
 * The midpoint is deterministic: consuming `GameState.rng` here would shift
 * the loot roll sequence and break reproducible playthroughs.
 *
 * `gear` 传 `runInventory` 即可（它满足 `AffixGear`）：**双武器槽只算激活那把**，
 * 副手的词条不生效（设计 7.2）。不传 = 纯基础伤害（耐久 / 报告等只读场景用）。
 *
 * 基础值优先取**激活槽实例生成时掷好的恒定伤害**（2026-11-17）；没有这个字段
 * （老存档 / 演示剑 / 不传 gear）才回落到 `weapon.xlsx` 的中值。这样同一把剑的
 * 每一下伤害相同，而不同实例各有各的固定值。
 */
export function weaponDamage(defId: string, gear?: AffixGear): number | null {
  const row = weapon.find((w) => String(w.id) === defId);
  if (row === undefined) return null;
  const active = gear?.equipped[gear.activeWeaponSlot];
  const base = active !== null && active !== undefined && typeof active.damage === 'number'
    ? active.damage
    : (row.damage_min + row.damage_max) / 2;
  // 口径 B：白值不再被装备乘区放大；力量的加成由 `attributes.ts` 派生后单独加算。
  // 中值可能是 .5，按口径只保留整数位，不四舍五入。
  return Math.trunc(base);
}
