/**
 * 落点技能「两步下达」——**纯客户端 V 层输入编排**，零引擎依赖。
 *
 * 用户 2026-11-30 拍板：鼠标落点超出施法距离时，不能就地朝光标方向放技能，
 * 也不能在 S 层挂一个「待发技能」意图（那会进 hash、要递增 RULESET、要两座位闭环）。
 * 改成把一次按键拆成两条**标准输入帧**：
 *
 *   ① 本地判断 `dist(player, aim) > reach - slack` → 这一帧只广播一条移动指令
 *      （pointerDown + pointerUp + mouse = 进场点），把 `skill` 换成 NO_SKILL。
 *      两端 `F` 各自跑 `classifyPointer → setTarget → walk`，逐位一致。
 *   ② 之后的渲染帧本地只读 `state.player` 判断有没有走进施法距离。
 *      **中间帧不广播任何东西**（没操作不发包是工程既有口径），移动靠
 *      `moveMode='point' + path` 在两端自己走完。
 *   ③ 到位那一帧才广播技能指令：`skill = 原槽位`，`mouse = 原始落点`
 *      （不是当前鼠标位置），于是 `beginSkill` 拿到的落点已在 `reach` 内，
 *      三处 resolver 的钳位自然不触发 —— 技能真正落在玩家点的那个点。
 *
 * 这里的状态是 `view` 里的**本机变量**：不写 GameState、不进 hash、
 * 不进输入帧本体，只决定「这一帧广播什么」。两端收到的是服务器贴定的
 * 同一张帧表，所以 `assembleInputs → stepAll` 仍是同一份 `F`。
 *
 * 时间一律用 `ctx.now`（= `state.t`，帧钟逻辑秒），不碰 Date.now / performance.now。
 */
/**
 * 与 `net/input-latch.ts::RawInput` 结构完全一致（TS 结构化类型，赋值兼容）。
 * 这里刻意不 import —— 模块保持零依赖，才能单独离线编译 / 断言，也不把
 * `.ts` 后缀带进产物。`RawInput` 有任何字段变动，编译期会在接线处报错。
 */
type RawInput = {
  readonly mouse: { readonly x: number; readonly y: number } | null;
  readonly pointerDown: boolean;
  readonly pointerHeld: boolean;
  readonly pointerUp: boolean;
  readonly dodge: boolean;
  readonly potion: boolean;
  readonly healPotion: boolean;
  readonly extractChannel: boolean;
  /** 放弃比赛边沿；两步下达改写输入时必须原样透传，否则玩家点了没反应。 */
  readonly giveUp: boolean;
  readonly skill: number;
  readonly switchWeapon: number;
  readonly pointerOnHud: boolean;
  /** 指向性技能目标编码；targeted 技能由 S 层接管，这里只透传。 */
  readonly targetCode: number;
  /** 局内背包命令；两步下达改写输入时必须原样透传，不能吞掉。
   *  动作联合与 `net/input-frame.ts::RunCmdFrame`、`combat/state.ts::StepInput` 同步。 */
  readonly runCmd: {
    readonly action: 'place' | 'equip' | 'unequip' | 'active' | 'drop' | 'repair' | 'use';
    readonly item: number;
    readonly slot: number;
    readonly container: 'bag' | 'safe';
    readonly col: number;
    readonly row: number;
  } | null;
};

/** 与 `ranged.ts::RANGE_SLACK` 同口径：进到 reach-8 才算「够得着」。 */
const CAST_SLACK = 8;
/** 走位目标再往里留 24px，吸收 `nearestWalkable` 吸附与 6px 停步误差。 */
const CAST_MARGIN = 32;
/** 总超时与「距离不再缩短」的卡住阈值（逻辑秒）。 */
const CAST_TIMEOUT = 12;
const CAST_STUCK = 1.2;

/**
 * 是否「先走过去再放」由 `skill.xlsx::approach` 决定（数据驱动）。
 * 不再按 SkillKind 硬编码 —— 新增落点形态（如 cage）只改表，不改这里。
 */
export interface ApproachSkillInfo {
  readonly kind: string;
  readonly reach: number;
  readonly name: string;
  readonly approach: boolean;
  /** 指向性技能：S 层接管「朝目标走 / 到位放技能」，V 层两步下达必须放行。 */
  readonly targeted: boolean;
}

/** 本机保存的待发技能。字段全部是数值/字符串，便于只读投影诊断。 */
export interface ApproachState {
  readonly slot: number;
  readonly name: string;
  /** 原始鼠标落点（世界像素）—— 到位帧把它原样交给 beginSkill。 */
  readonly aimX: number;
  readonly aimY: number;
  /** 第一步下达的移动指令落点（进场点），等待帧持续复用它。 */
  readonly standX: number;
  readonly standY: number;
  readonly reach: number;
  readonly startedAt: number;
  readonly lastT: number;
  readonly lastDist: number;
  readonly stuckFor: number;
}

export interface ApproachContext {
  /** 帧钟逻辑时间 `state.t`。 */
  readonly now: number;
  /** view-only: 本机实体的只读位置 / 血量，只用于本地判断，不写回、不进帧。 */
  readonly px: number;
  readonly py: number;
  readonly hp: number;
  readonly over: boolean;
  readonly locked: boolean;
  readonly pointerOnHud: boolean;
  readonly noSkill: number;
  readonly skillOf: (slot: number) => ApproachSkillInfo | null;
}

export interface ApproachResult {
  /** 改写后的输入（其余字段从原帧原样保留）。 */
  readonly raw: RawInput;
  /** 新的本机待发状态；null = 没有待发。 */
  readonly next: ApproachState | null;
  /** 需要给本机玩家的一句话提示；null = 不提示。toast 不进 hash、不参与判定。 */
  readonly notice: string | null;
}

function distance(ax: number, ay: number, bx: number, by: number): number {
  const dx = ax - bx;
  const dy = ay - by;
  return Math.sqrt(dx * dx + dy * dy);
}

/**
 * 每个渲染帧调一次，位于 `captureInput()` 之前。
 * 纯函数：同样的 (prev, raw, ctx) 必得同样的结果，方便离线断言。
 */
export function planCastApproach(
  prev: ApproachState | null,
  raw: RawInput,
  ctx: ApproachContext,
): ApproachResult {
  const pass = (next: ApproachState | null, notice: string | null = null): ApproachResult => (
    { raw, next, notice }
  );

  // ---------------------------------------------------------------- A. 已有待发
  // 取消后不直接吞掉本帧：若这一帧是「再按技能」，要让它 fall through 到 B
  // 重新走一遍两步判断，否则第二发会退回到「就地钳位放技能」的老毛病。
  let pending = prev;
  let cancelled: string | null = null;
  if (pending !== null) {
    // 「其它操作即撤」：手动移动 / 点怪 / 再按技能 / 闪避 / 阵亡 / 被控。
    // 全程未起手，beginSkill 从未被调用 ⇒ 蓝耗、冷却、姿态一律没动。
    const manual = raw.pointerDown || raw.pointerUp || raw.pointerHeld
      || raw.dodge || raw.skill !== ctx.noSkill;
    const dead = ctx.over || ctx.hp <= 0 || ctx.locked;
    const elapsed = ctx.now - pending.startedAt;
    const name = pending.name;
    // `state.t` 回退 = 重开一局 / 夹具复位：闭包里的本机意图必须一起作废，
    // 否则新局第一帧会拿上一局的落点误判「已到位」而凭空放一次技能。
    if (ctx.now < pending.startedAt) {
      pending = null;
    } else if (dead || manual || elapsed > CAST_TIMEOUT) {
      pending = null;
      cancelled = `「${name}」已取消 · 改为当前指令`;
    } else {
      const d = distance(ctx.px, ctx.py, pending.aimX, pending.aimY);
      const dt = Math.max(0, ctx.now - pending.lastT);
      const stuckFor = d < pending.lastDist - 1 ? 0 : pending.stuckFor + dt;
      const walking: ApproachState = {
        ...pending, lastT: ctx.now, lastDist: d, stuckFor,
      };
      if (stuckFor > CAST_STUCK || elapsed > CAST_TIMEOUT) {
        pending = null;
        cancelled = `「${name}」走不到施法距离 · 已取消`;
      } else if (d <= pending.reach - CAST_SLACK) {
        // ③ 到位：下达技能指令。mouse 必须是原始落点，不能是当前鼠标位置。
        return {
          raw: {
            ...raw,
            skill: pending.slot,
            mouse: { x: pending.aimX, y: pending.aimY },
            pointerDown: false,
            pointerUp: false,
            pointerHeld: false,
          },
          next: null,
          notice: null,
        };
      } else {
        // ② 还在走：本帧不广播任何新指令，让两端把已下达的走位自己演算完。
        // mouse 也固定成第一步的进场点 —— 这样 `hasActivity` 的 sameMouse
        // 比较通过，等待帧是彻底的空帧，不会因玩家晃鼠标而额外发包。
        return {
          raw: {
            ...raw,
            skill: ctx.noSkill,
            mouse: { x: pending.standX, y: pending.standY },
            pointerDown: false,
            pointerUp: false,
            pointerHeld: false,
          },
          next: walking,
          notice: null,
        };
      }
    }
  }

  // ------------------------------------------------- B. 新按键：要不要「先走过去」
  // 键盘无光标 / 指针在 HUD / 这一帧还夹着别的手动操作 → 保持既有行为，不介入。
  if (raw.skill === ctx.noSkill || ctx.pointerOnHud || raw.mouse === null) {
    return pass(null, cancelled);
  }
  if (raw.pointerDown || raw.pointerUp || raw.pointerHeld || raw.dodge) {
    return pass(null, cancelled);
  }

  const info = ctx.skillOf(raw.skill);
  if (info === null || !info.approach || info.targeted) return pass(null, cancelled);

  const aim = raw.mouse;
  const d = distance(ctx.px, ctx.py, aim.x, aim.y);
  // 已在射程内：原样即时释放（若刚刚撤销过上一发，提示仍要带出去）。
  if (d <= info.reach - CAST_SLACK) return pass(null, cancelled);

  // 进场点 = 沿玩家→落点方向，走到距离落点 `reach - CAST_MARGIN` 的位置。
  // 走到那儿时 `dist(player, aim) ≈ reach - 32`，稳稳落在 `reach - 8` 之内。
  const travel = Math.max(1, d - (info.reach - CAST_MARGIN));
  const ux = d > 0 ? (aim.x - ctx.px) / d : 0;
  const uy = d > 0 ? (aim.y - ctx.py) / d : 0;
  const stand = { x: ctx.px + ux * travel, y: ctx.py + uy * travel };

  // ① 只广播一条标准点击移动指令；skill 被吞掉，两端都不扣蓝、不进 CD。
  // 注意：S 层 `classifyPointer` 会用既有命中测试解释这次点击；若进场点恰好
  // 压在敌人/箱子上会附带攻击/破坏意图，但位移目标同向，到位判定仍生效。
  return {
    raw: {
      ...raw,
      skill: ctx.noSkill,
      mouse: stand,
      pointerDown: true,
      pointerUp: true,
      pointerHeld: false,
      pointerOnHud: false,
    },
    next: {
      slot: raw.skill,
      name: info.name,
      aimX: aim.x,
      aimY: aim.y,
      standX: stand.x,
      standY: stand.y,
      reach: info.reach,
      startedAt: ctx.now,
      lastT: ctx.now,
      lastDist: d,
      stuckFor: 0,
    },
    notice: cancelled ?? `「${info.name}」超出施法距离 · 先走过去再释放`,
  };
}
