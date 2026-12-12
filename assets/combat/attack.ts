/**
 * 近战命中 / 受击 / 掉落 / 玩家掉血 —— 战斗的**两个伤害出口**都在这个文件里。
 *
 * 普攻与技能的「打怪」走 `damageSkeleton()`（唯一入口）；怪物出刀、弹道命中、
 * DOT 的「打人」走 `damagePlayer()`（唯一入口）。近战的出手判定本身在
 * `ranged.ts::resolveAttackOrder()` —— 那里按当前武器槽分派近战 / 远程。
 */

import { atan2, cos, sin } from '../net/trig.ts';
import { combat_rule } from '../resource/generated/combat_rule.ts';
import { affix } from '../resource/generated/affix.ts';
import { affix_slot } from '../resource/generated/affix_slot.ts';
import { rollAffixes } from '../meta/affix.ts';
import { affixEquipKindOf } from '../meta/main-stat.ts';
import { activeWeaponBroken, weaponUsable, wearArmor, wearWeapon } from './durability.ts';
import type { Player } from './state.ts';
import { burstEquipmentOnDeath } from './death-drop.ts';
import { burst, pushDamagePop, say, sayToKiller } from './effects.ts';
import { authoredItem, itemRow, monsterRow, monsterXp, monsterDropPlan, lootMode, rollDrop, rollMainStat } from './loot.ts';
import { sortedPlayers } from './players.ts';
import { weaponDamage } from './run-inventory.ts';
import { attackIntervalMul, onDirectHit, stackPower, noteCombat } from './passives.ts';
import type { CombatModifiers } from './modifiers.ts';
import { deriveFrom, gearReductionOf, mitigatedDamage } from './attributes.ts';
import { hurts, playerSource, type DamageSource } from './source.ts';
import { applyStatus, clearStatus, damageTakenMultiplier, lockedFlags, statusOf } from './status.ts';
import { nearestReachable, walkable, type World } from './world.ts';
import {
  activeWeapon, dropLabelRect, dropLanded, dropQualityRank, makeDropFlight, nextDropUid,
  PLAYER_ATTACK_CD, PLAYER_SWING_TIME, PVP_DEATH_SECONDS, type Drop, type GameState,
} from './state.ts';

/** Clickable body box of a living skeleton (art spans about [-21,21] x [-57,0]). */
export const ENEMY_BODY_HALF_WIDTH = 30;
export const ENEMY_BODY_TOP = -70;
export const ENEMY_BODY_BOTTOM = 12;
/** Vertical centre of the torso, used as the distance anchor for targeting. */
export const ENEMY_TORSO_Y = -30;
/**
 * Generous radius around the torso for a click that just misses the box. A
 * chasing skeleton moves between press and release, so a strict silhouette
 * makes it feel unselectable; an in-box hit always beats a near miss, and the
 * nearest torso wins among candidates.
 */
export const ENEMY_NEAR_MISS_PX = 46;

/**
 * Which living skeleton is under this point -- the ONE authority shared by the
 * click and the hover feedback (sword cursor / ring), so the two can never
 * disagree.
 */
export function hitTestEnemy(s: GameState, x: number, y: number): number | null {
  let boxHit: number | null = null;
  let boxBest = Infinity;
  let nearHit: number | null = null;
  let nearBest = Infinity;
  for (let i = 0; i < s.skeletons.length; i += 1) {
    const sk = s.skeletons[i];
    if (sk === undefined || !sk.alive) continue;
    const dx = x - sk.x;
    const d = Math.sqrt((dx) * (dx) + (y - (sk.y + ENEMY_TORSO_Y)) * (y - (sk.y + ENEMY_TORSO_Y)));
    if (Math.abs(dx) <= ENEMY_BODY_HALF_WIDTH
      && y >= sk.y + ENEMY_BODY_TOP
      && y <= sk.y + ENEMY_BODY_BOTTOM) {
      if (d < boxBest) {
        boxBest = d;
        boxHit = i;
      }
    } else if (d <= ENEMY_NEAR_MISS_PX && d < nearBest) {
      nearBest = d;
      nearHit = i;
    }
  }
  return boxHit ?? nearHit;
}

/**
 * Which OTHER PLAYER is under this point (PVP 互砍的点击命中权威)。
 *
 * 只认精确身体盒，不带 `ENEMY_NEAR_MISS_PX` 容错：容错会把「点空地」也读成
 * 打人，而玩家角色是会走位的，点得准才有资格锁定。`selfId` 是**当前迭代的
 * 施法者**（`withPlayer()` 上下文），不是本机座位 —— 两端算出的集合完全一致。
 * 排序按 `sortedPlayers` + 距离破平，不依赖远端插入顺序。
 */
export function hitTestPlayer(
  s: GameState, x: number, y: number, selfId: string,
): Player | null {
  let hit: Player | null = null;
  let best = Infinity;
  for (const p of sortedPlayers(s)) {
    if (p.id === selfId || p.hp <= 0) continue;
    const dx = x - p.x;
    if (Math.abs(dx) > ENEMY_BODY_HALF_WIDTH
      || y < p.y + ENEMY_BODY_TOP || y > p.y + ENEMY_BODY_BOTTOM) continue;
    const dy = y - (p.y + ENEMY_TORSO_Y);
    const d = Math.sqrt(dx * dx + dy * dy);
    if (d < best) {
      best = d;
      hit = p;
    }
  }
  return hit;
}

/**
 * Which drop is under this point: its NAME PLATE box is the ONLY click target.
 *
 * Loot used to win inside a 26px circle around the item, which meant that a
 * monster standing on a drop could not be attacked at all -- every click near
 * its feet walked over to loot instead. Later the 12px tiny model remained
 * clickable as a fallback; 用户 2026-12-12 定案：**必须点物品名字的悬浮窗才
 * 能拾取，点地上的小模型不再触发拾取**。名牌是玩家主动瞄准的显式目标，
 * 小模型只是展示（照样画在所有身体之后的是名牌，模型可能被怪挡住）。
 *
 * Shared by the click and the hover feedback, like `hitTestEnemy`.
 */
export function dropAtPoint(s: GameState, x: number, y: number): Drop | null {
  let plateHit: Drop | null = null;
  let plateBest = Infinity;
  for (const drop of s.drops) {
    // 还在空中：点不到。用户 2026-11-17「要掉到地上才能拾取」——
    // 名字牌本来就不画了（`dropLabelRect` 返回 null），模型也不是隐形靶子。
    if (!dropLanded(drop)) continue;
    const rect = dropLabelRect(drop);
    if (rect !== null
      && x >= rect.x && x <= rect.x + rect.w
      && y >= rect.y && y <= rect.y + rect.h) {
      // 万一两张牌重叠：离牌面中心最近的赢。牌可能被往旁边开列，
      // 所以要按牌心算，不能按散落物本身的 x 算。
      const dx = x - (rect.x + rect.w / 2);
      const dy = y - (rect.y + rect.h / 2);
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d < plateBest) {
        plateBest = d;
        plateHit = drop;
      }
    }
  }
  return plateHit;
}

export function hitTestDrop(s: GameState, x: number, y: number): boolean {
  return dropAtPoint(s, x, y) !== null;
}

/* ---------------------------------------------- 撞墙（设计 8.5 物理反应） */

/**
 * 只有「强击退」才可能撞墙眩晕：普攻的 1.0 倍击退只在原地推一下，
 * 每一刀贴墙就晕会让近战变成无限控。
 */
export const WALL_BOUNCE_KNOCKBACK = combat_rule[0].wall_bounce_knockback;
/** 撞墙的额外伤害（约等于普攻的四分之一）；数值在 `tables/combat_rule.xlsx`。 */
export const WALL_BOUNCE_DAMAGE = combat_rule[0].wall_bounce_damage;

/**
 * 掉落物会用哪个部位的词条池（设计 7.2 的锁部位）。
 * `affix_slot.xlsx` 按「品质 × 部位」配随机范围，所以要传 `item.xlsx::equip`
 * 的具体部位；药 / 箭 / 收藏品没有 equip → null，查不到 slot 行 = 0 条词条。
 */
function affixEquipKind(itemId: string) {
  return affixEquipKindOf(authoredItem(itemId)?.item_type, itemRow(itemId)?.equip);
}

/** 怪物能站在这里吗（和 `enemies.ts` 同一套 8px 探针；这里独立实现避免方向反向）。 */
function monsterCanStand(w: World, x: number, y: number): boolean {
  return walkable(w, x, y)
    && walkable(w, x - 8, y)
    && walkable(w, x + 8, y);
}

export function clearAttackOrder(s: GameState): void {
  s.attackOrder = false;
  s.targetEnemy = null;
  s.targetPlayerId = null;
}

/**
 * THE single place a monster loses HP.
 *
 * Both a sword swing and every skill funnel through here, so "how damage lands"
 * (hit flash, knockback, death, kill counter, weighted loot roll) can never
 * drift between the two. A skill that kills must drop loot exactly like a
 * swing does -- otherwise the skill system silently becomes the worst way to
 * farm, and `lootLog` stops matching the kills.
 *
 * `dir` is the knockback direction in world units (defaults to "away from the
 * player", which is what a click-attack has always used).
 *
 * 伤害还要乘「易伤」（`damageTakenMultiplier`）：这是状态系统对伤害的唯一挂点，
 * 和 DOT / 引爆 / 撞墙共用同一条路径。
 */
/** 「打怪」这一路的可选项。`source` 必填于新代码：没有来源就判不了阵营。 */
export interface SkeletonDamageOptions {
  dirX?: number; dirY?: number; knockback?: number; color?: string;
  /**
   * 谁造成的（技能 / 武器 / 怪物 / 弹道 / 区域 / DOT）。
   * 省略 = 环境伤害（伤所有阵营）；同阵营一律打不到 —— 见 `source.ts::hurts()`。
   */
  source?: DamageSource;
  /** 主动起手的直接命中（叠潮 / 醉眼注入）；DOT / 区域 / 反应引爆不传。 */
  direct?: { attacker: Player; basic: boolean };
}

export function damageSkeleton(
  s: GameState,
  index: number,
  amount: number,
  options: SkeletonDamageOptions = {},
): boolean {
  const sk = s.skeletons[index];
  if (sk === undefined || !sk.alive || amount <= 0) return false;
  // **阵营判定在扣血之前**：打不到就什么都不该发生 —— 不给击退、不惊醒、
  // 不撞墙、不计击杀、不滚掉落。放在后面判会留下「自伤把怪推走」这种鬼故事。
  if (!hurts(options.source, 'monster')) return false;
  // 铭刻注入：只认主动起手的直接命中，追加伤害合并进同一次结算（击杀 / 掉落 / 耐久不重复）。
  if (options.direct !== undefined) {
    amount += onDirectHit(s, options.direct.attacker, `sk:${index}`, options.direct.basic);
  }
  const p = s.player;
  let dx = options.dirX ?? sk.x - p.x;
  let dy = options.dirY ?? sk.y - p.y;
  const d = Math.sqrt((dx) * (dx) + (dy) * (dy)) || 1;
  dx /= d;
  dy /= d;
  const push = options.knockback ?? 1;

  let scale = damageTakenMultiplier(sk);
  // 睡眠（设计 8.4）：受击即醒，且睡眠中的首次受伤 +50%。
  if (statusOf(sk, 'sleep') !== null) {
    clearStatus(sk, 'sleep');
    scale *= 1.5;
  }
  // 石化被击碎（设计 8.5）：高额伤害并终结石化。
  if (statusOf(sk, 'petrify') !== null) {
    clearStatus(sk, 'petrify');
    scale *= 1.8;
  }
  const hitX = sk.x;
  const hitY = sk.y;
  // 口径：所有伤害结果只保留整数位，不四舍五入。
  // 局内 GM「一击必杀」（仅单机副本）：不新开伤害出口、不改命中判定，只把
  // 这一下的结算量抬到这只怪当前血量，后面的击退 / 撞墙 / 击杀计数 / 经验 /
  // 掉落全部照旧走同一条路。联机恒不生效（见 state.ts 字段注释）。
  const rolled = Math.trunc(amount * scale);
  const direct = s.gmOneHitKill && !s.online ? Math.max(rolled, Math.ceil(sk.hp)) : rolled;
  sk.hp -= direct;
  sk.hit = 0.24;
  // 挨打即醒（设计 10.5 的另一半）：沉睡的怪被远程 / AOE 蹭到不会继续站着发呆。
  sk.awake = true;
  // 击退本身也是一条物理反应（设计 8.5）：撞上墙就换成「额外伤害 + 短暂眩晕」，
  // 不再把人推进墙里。撞墙伤害在**同一个函数里**结算，所以死亡 / 击杀 / 掉落
  // 仍然只有一套，不会出现「撞死了却不掉东西」。
  let bounced = false;
  if (push > 0) {
    const nx = sk.x + dx * 16 * push;
    const ny = sk.y + dy * 12 * push;
    if (push >= WALL_BOUNCE_KNOCKBACK && !monsterCanStand(s.world, nx, ny)) {
      applyStatus(sk, 'stun', { duration: 0.6 });
      sk.hp -= WALL_BOUNCE_DAMAGE;
      bounced = true;
    } else {
      sk.x = nx;
      sk.y = ny;
    }
  }
  burst(s, sk.x, sk.y - 26, options.color ?? '#ffd166', 9, 165);
  if (bounced) {
    burst(s, sk.x, sk.y - 18, '#cfdcea', 12, 150);
    say(s, '撞墙 · 眩晕');
  }
  // 跳字记在受击那一刻的位置（击退会挪动怪）；撞墙的额外伤害并进同一段数字。
  pushDamagePop(s, {
    x: hitX,
    y: hitY - 78,
    amount: direct + (bounced ? WALL_BOUNCE_DAMAGE : 0),
    target: 'monster',
    fromPlayerId: options.source?.fromPlayerId,
    sourceOwner: options.source?.owner,
  });
  if (sk.hp > 0) return false;

  sk.alive = false;
  // 击杀提示只报「谁被击杀」，不报掉了什么 / 掉了几件（2026-12-12）。
  // 联机 PVP 只给击杀者本人（2026-12-13）：共享系统里 toastActorId 恒 null，
  // 走 say() 会当成公共事件全图播报。来源是共享状态里的施法者 id，两端一致。
  const killedName = monsterRow(sk.monsterId)?.name ?? '骷髅';
  const killerId = options.source?.fromPlayerId;
  // 尸体不能带着点燃继续烧：死亡即清空状态（DOT 不再结算）。
  sk.statuses.length = 0;
  s.kills += 1;
  // 击杀是经验的唯一来源（设计 6.1）。数值在 monster.xlsx 的 `xp` 列，
  // 结算时整份交给主窗口，由 `talent/` 结算升级 —— Worker 不认识等级。
  s.xp += monsterXp(sk.monsterId);
  /*
   * 三级抽取（2026-12-09）：类别 → 品质 → 具体物品，每件恒定 3 次 draw。
   * 档位 / 件数 / 保底品质全在 `monster.xlsx`，模式只由 `s.online` 决定。
   * 抽完再按品质升序排序：稀有度越高，`makeDropFlight` 的 index 越大、越后飞出。
   */
  const plan = monsterDropPlan(sk.monsterId, lootMode(s.online));
  if (plan === null) {
    sayToKiller(s, `${killedName}被击杀`, killerId);
    return true;
  }
  const rolls: NonNullable<ReturnType<typeof rollDrop>>[] = [];
  for (let i = 0; i < plan.count; i += 1) {
    // 保底件是第 0 件，品质被钉住但仍消耗一次 draw（与附加件消耗次数一致）。
    const loot = rollDrop(plan.spec, s.rng, i === 0 ? plan.guarantee : undefined);
    if (loot !== null) rolls.push(loot);
  }
  rolls.sort((a, b) => dropQualityRank(a.quality) - dropQualityRank(b.quality));
  // 击退（push < 1.2 时不查 canStand）可能把怪推过薄墙死在墙外孤立地面，
  // 直接拿死亡点当落点就会掉出可到达区。爆点仍是死亡点（喷射表现），
  // 落点统一过主区解析：`drops` 进 hash，两端同一份 S 必得同一坐标。
  const spot = nearestReachable(s.world, sk.x, sk.y);
  for (let i = 0; i < rolls.length; i += 1) {
    const loot = rolls[i]!;
    // 恒定伤害与词条都在掉落这一刻掷一次，用 `s.rng`，同 seed 可复现。
    const affixes = rollAffixes(
      affix, affix_slot, loot.quality, affixEquipKind(loot.itemId), s.rng,
    );
    const stat = rollMainStat(loot.itemId, s.rng);
    s.lootLog.push({
      monsterId: sk.monsterId,
      itemId: loot.itemId,
      name: loot.name,
      quality: loot.quality,
      damageMin: loot.damageMin,
      damageMax: loot.damageMax,
      category: loot.category,
      tier: loot.tier,
    });
    s.drops.push({
      uid: nextDropUid(s),
      x: spot.x, y: spot.y, kind: 'longsword', t: 0,
      itemId: loot.itemId, name: loot.name, quality: loot.quality,
      monsterId: sk.monsterId,
      ...(affixes.length === 0 ? {} : { affixes }),
      ...(stat !== null && stat.target === 'attack' ? { damage: stat.value } : {}),
      ...(stat !== null && stat.target === 'spell' ? { spell: stat.value } : {}),
      ...(stat !== null && stat.main !== undefined ? { main: stat.main } : {}),
      flight: makeDropFlight(sk.x, sk.y, i),
    });
  }
  burst(s, sk.x, sk.y - 24, '#e8e4d8', 22, 210);
  sayToKiller(s, `${killedName}被击杀`, killerId);
  return true;
}

export function swingAtTarget(s: GameState, index: number, mods: CombatModifiers): void {
  const sk = s.skeletons[index];
  if (sk === undefined || !sk.alive) return;
  const p = s.player;
  // 霜序旋转技期间不可普攻（设计稿 v2）；不新增 s.player 读取以守住静态守卫预算。
  if (lockedFlags(p).noAttack || p.spin !== null) return;
  const ddx = sk.x - p.x;
  const ddy = sk.y - p.y;
  const d = Math.sqrt((ddx) * (ddx) + (ddy) * (ddy)) || 1;
  const weaponId = activeWeapon(s);
  // 损坏的武器按空手算（设计 5.2：耐久归零 = 这件装备没了），所以 `armed` 也要看它。
  const broken = activeWeaponBroken(s);
  const armed = weaponId !== null && !broken;
  // `weapon.xlsx` owns the number. Unknown / demo ids fall back to the legacy
  // baseline rather than inventing a value; 空手无基础攻击力（`combat_rule.xlsx` 现在为 0）。
  const baseline = !armed ? combat_rule[0].bare_hands_damage
    : (weaponDamage(weaponId, s.runInventory) ?? 46);
  const aim = atan2(ddy, ddx);

  noteCombat(p);
  // 起手这一瞬扣武器耐久（按次数，打空也扣）。放在结算之前，命中与否无关。
  if (armed) wearWeapon(s, 1, p);
  p.attackCd = PLAYER_ATTACK_CD * attackIntervalMul(p);
  p.attackFx = PLAYER_SWING_TIME;
  p.face = aim;
  s.attacks += 1;

  // 口径 B：普攻伤害 = 武器白值 + 力量派生值，不再过任何乘法乘区。
  const dealt = Math.trunc(baseline
    + deriveFrom(s.runInventory, p.starNodes, stackPower(p, p.passiveState.stacks)).physicalDamage);
  damageSkeleton(s, index, dealt, {
    direct: { attacker: p, basic: true },
    // 玩家普通攻击不再推怪（用户 2026-12-03）。技能 / 弹道技能仍走各自
    // 显式传入的 knockback，撞墙眩晕（push>=1.2）也不受影响。
    knockback: 0,
    color: armed ? '#ffd166' : '#ffb454',
    // 普攻打怪也标出施法者：跳字靠 `fromPlayerId` 认出「这一下是我打的」。
    // `hurts(player → monster)` 与原来不传 source 的答案相同，判定语义不变。
    source: playerSource(weaponId ?? 'melee', '普攻', p.id),
  });
  // 耐久已在起手那一刻扣过，这里不再按伤害扣。
  burst(s, p.x + cos(aim) * 52, p.y + sin(aim) * 52 - 22, '#cfe8ff', 5, 90);
}

/**
 * 普攻**打另一个玩家**（PVP 互砍的近战出口）。
 *
 * 与 `swingAtTarget` 共用同一份伤害白值 / 星图乘区 / 耐久规则，只把结算出口
 * 从 `damageSkeleton` 换成 `damagePlayer(..., target)`。`attacker` 由调用方显式
 * 传入（`withPlayer()` 正在迭代的那个人），不读「本机」；伤害来源带上
 * `fromPlayerId`，`hurts()` 才能区分「别人打我」和「我自己打自己」。
 */
export function swingAtPlayer(
  s: GameState, attacker: Player, target: Player, mods: CombatModifiers,
): void {
  if (lockedFlags(attacker).noAttack || attacker.spin !== null || target.hp <= 0) return;
  const ddx = target.x - attacker.x;
  const ddy = target.y - attacker.y;
  const d = Math.sqrt(ddx * ddx + ddy * ddy) || 1;
  const weaponId = activeWeapon(s);
  const broken = activeWeaponBroken(s);
  const armed = weaponId !== null && !broken;
  const baseline = !armed ? combat_rule[0].bare_hands_damage
    : (weaponDamage(weaponId, s.runInventory) ?? 46);
  const aim = atan2(ddy, ddx);

  noteCombat(attacker);
  if (armed) wearWeapon(s, 1, attacker);
  attacker.attackCd = PLAYER_ATTACK_CD * attackIntervalMul(attacker);
  attacker.attackFx = PLAYER_SWING_TIME;
  attacker.face = aim;
  s.attacks += 1;

  const dealt = Math.trunc(baseline
    + deriveFrom(s.runInventory, attacker.starNodes,
      stackPower(attacker, attacker.passiveState.stacks)).physicalDamage);
  damagePlayer(s, dealt, {
    direct: { attacker, basic: true },
    color: armed ? '#ffd166' : '#ffb454',
    source: playerSource(weaponId ?? 'melee', '普攻', attacker.id),
  }, target);
  burst(s, attacker.x + cos(aim) * 52, attacker.y + sin(aim) * 52 - 22, '#cfe8ff', 5, 90);
}

/* ------------------------------------------------- 玩家掉血（唯一入口） */

export interface PlayerDamageOptions {
  readonly color?: string;
  /**
   * 谁造成的。**自己打不到自己**（`hurts()`）：自己火墙的 DOT、自己铺的毒池、
   * 自己技能的溅射都不会扣自己的血；**别人造成的会**（PVP 互砍）。
   * 省略 = 环境，照常生效。
   */
  readonly source?: DamageSource;
  /**
   * 是否吃无敌帧。**攻击类伤害吃**（闪避 / 技能无敌期间不再掉血），
   * **DOT / 区域伤害不吃** —— 站在火里翻滚不该免疫灼烧。
   */
  readonly invuln?: boolean;
  /** 是否算「承受伤害」扣耐久（设计 7.4 的 7:3）。DOT 也算。 */
  readonly wear?: boolean;
  /** 阵亡文案。 */
  readonly deathText?: string;
  /** 主动起手的直接命中（叠潮 / 醉眼注入）；DOT / 区域 / 反应引爆不传。 */
  readonly direct?: { attacker: Player; basic: boolean };
  /**
   * 这一下能否打断被打玩家的引导类技能（`skill.xlsx::interrupt`）。
   * 只有技能直接命中时才传 true；普攻、弹道、DOT / 区域、怪物伤害一律不带。
   */
  readonly breaksCast?: boolean;
}

/**
 * 玩家掉血的**唯一出口**：怪物出刀、弹道命中、DOT / 地面区域三条路都走这里。
 *
 * 为什么必须收成一个入口：无敌帧、受伤闪红、掉耐久、阵亡结算这四件事各自散在
 * 三处时，「翻滚到底有没有用」会变成三个不同的答案。收口之后只需要读一个函数。
 */
export function damagePlayer(
  s: GameState,
  amount: number,
  options: PlayerDamageOptions = {},
  /**
   * 打的是谁。缺省 = 我。
   *
   * 多玩家之后这条不能省：怪物按 `nearestPlayer` 选目标，伤害若仍落在
   * `s.player`，就会出现「怪在打 B、掉血的是 A」—— 两端都会看到这件错事，
   * 而且和谁挨打无关。
   */
  target?: Player,
): boolean {
  if (s.gameOver || s.extracted || s.timedOut || s.cleared) return false;
  if (amount <= 0) return false;
  const p = target ?? s.player;
  // **自己的东西打不到自己、别人的东西能打到自己**：在无敌帧、耐久、闪红之前
  // 就返回。第三个参数必须是「被打的那个身体」的 id，不能是本机座位 id ——
  // 区域 / DOT / 弹道会对每个玩家各结算一次，两端必须问出同一个答案。
  if (!hurts(options.source, 'player', p.id)) return false;
  if (p.hp <= 0) return false;
  if ((options.invuln ?? true) && p.invuln > 0) return false;
  if (options.direct !== undefined) {
    amount += onDirectHit(s, options.direct.attacker, `p:${p.id}`, options.direct.basic);
  }
  // 挨打也是战斗事件：润泽的脱战窗口从这里重新计时。
  noteCombat(p);
  // 口径 B：意志减伤、护甲主词条减伤与状态减伤三者**乘算**
  // （设计正本 §3 / 决策 c13 #49）—— 相加会堆出 100% 免伤。
  // 都按被打者自己的装备 / 星图现算，两端同源。
  const beforeHp = p.hp;
  const reduction = deriveFrom(p.runInventory, p.starNodes).damageReduction;
  const gearReduction = gearReductionOf(p.runInventory);
  const taken = mitigatedDamage(amount, reduction, damageTakenMultiplier(p), gearReduction);
  p.hp = Math.max(0, p.hp - taken);
  // 防具磨损按**减伤前的原始伤害**算总扣量，再均摊给所有未破损防具；
  // 护甲不能靠自己的减伤省自己的耐久。`wear:false` 的火海续期那一跳跳过。
  if (options.wear ?? true) wearArmor(s, amount, p);
  p.hurt = Math.max(p.hurt, options.invuln === false ? 0.18 : 0.35);
  // 本帧的「可打断命中」标记。只有显式带 breaksCast 的技能命中才置位，
  // 所以普攻 / 弹道 / DOT / 区域 / 怪物伤害照常扣血与闪红，却不会打断读条。
  if (options.breaksCast === true) p.castBreak = true;
  // **受击不再产生无敌帧**（2026-12-12）：此前每次掉血都给被打者挂 0.7s 全局
  // 无敌，怪物攻击间隔 1.15~1.6s 时两只怪的出手相位被永久锁死，后出手的那只
  // 每一刀都落在无敌窗口里 —— 表现为「只有先打中的怪能造成伤害」。
  // `p.invuln` 现在只由闪避产生（见 `movement.ts::applyDodge()`）；将来技能若
  // 提供无敌也写同一字段，上面的入口判定照旧保留：翻滚躲开攻击仍是设计允许的答案。
  burst(s, p.x, p.y - 26, options.color ?? '#ff6b6b', 8, 120);
  pushDamagePop(s, {
    x: p.x,
    y: p.y - 78,
    amount: beforeHp - p.hp,
    target: 'player',
    targetPlayerId: p.id,
    fromPlayerId: options.source?.fromPlayerId,
    sourceOwner: options.source?.owner,
  });
  if (p.hp > 0) return false;
  // 击杀者 id 来自共享状态的伤害来源（不是本机身份），给阵亡播报定归属。
  return finishPlayerDeath(s, p, options.deathText, false, options.source?.fromPlayerId);
}

/**
 * 玩家倒下后的**唯一**结算出口：`damagePlayer()`（被打死）与
 * `retirePlayer()`（主动放弃）都走这里，保证「爆装 / 结算时钟 / 提示」三条
 * 规则不会在两处各写一遍。它按当前迭代的玩家实体工作，不认「本机」。
 */
function finishPlayerDeath(
  s: GameState,
  p: Player,
  deathText: string | undefined,
  giveUp: boolean,
  killerId?: string,
): boolean {
  // 联机 PVP 阵亡：当场爆装，别人可以捡。**PVE 一行都不动** —— 那边是局末
  // settleOnDeath 写存档、下一局摆回地图，两条链路混起来会改坏「二次机会」。
  if (s.online && s.runKind === 'pvpve') {
    burstEquipmentOnDeath(s, p);
    // 独立结算时钟从这一帧起按帧递减：5 秒后本机的 V 层才提示「撤离失败」。
    // 主动放弃不等这 5 秒 —— 玩家点的是「放弃比赛」，应当立刻回大厅。
    // 它挂在玩家实体上并进 hash，A、B 两端算出的归零帧号完全相同。
    p.deathTimer = giveUp ? 0 : PVP_DEATH_SECONDS;
    // 「谁倒下了」是每个玩家实体上的 `hp`，不是全局结局：死者会在 step 的
    // `if (p.hp <= 0) continue` 里停止行动，其余人继续抢装备。若这里只在
    // 本机死亡时置 `s.gameOver`，A 端冻结全场、B 端继续跑，同一帧立刻分叉。
    // 联机 PVP 只给击杀者本人播；主动放弃没有击杀者，谁都不弹（2026-12-13）。
    sayToKiller(s, deathText ?? (giveUp
      ? `${p.name ?? '玩家'} 放弃比赛 · 装备散落一地`
      : `${p.name ?? '玩家'} 被击倒了 · 装备散落一地`), killerId);
    return true;
  }
  // 单机 / PVE：本机倒下才结束这一局。用实体 id 比较而不是 `s.me`，
  // 判定层不需要知道「我」是谁。R 重开功能已按产品决定删除，别再提示。
  if (p.id === s.player.id) {
    s.gameOver = true;
    say(s, deathText ?? (giveUp ? '已放弃比赛' : '你被击倒了'));
  }
  // 远端玩家倒下：不结束本局，尸体留在原地由绘制层表现。
  return true;
}

/**
 * 「放弃比赛」输入帧的执行入口（2026-12-04）。
 *
 * 它不是本机私自切大厅：这条输入由服务器贴帧广播，两端在同一逻辑帧对同一个
 * 玩家实体执行，爆出的 `drops` 才会两端一致、别人也才捡得到。局末的存档
 * 结算仍由 `settleOnDeath()` 处理（副本留遗物、主线整份带回、搜打撤只回保险格）。
 */
export function retirePlayer(s: GameState, p: Player): void {
  if (p.hp <= 0 || s.gameOver || s.extracted || s.timedOut || s.cleared) return;
  p.hp = 0;
  p.giveUp = true;
  finishPlayerDeath(s, p, undefined, true);
}
