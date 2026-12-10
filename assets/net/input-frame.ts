/**
 * 输入帧：把一帧的操作意图压成定长 26 字节。
 *
 * 为什么必须是定长的二进制而不是 JSON：
 * - JSON 每帧 100+ 字节，20 帧/秒 × 16 人 = 32KB/s 光是括号和字段名；定长帧
 *   26 字节，同样的量级降到 8KB/s 以内，且解析不需要 `JSON.parse`（每帧都 parse
 *   会在低端机上肉眼可见地掉帧）。
 * - 字段顺序一旦写死，两端就不可能出现「A 发的是 mouseX、B 读成 mouseY」这类
 *   只能靠日志猜的错位。
 *
 * 布局（小端，共 26 字节）：
 * ```
 *   0  u32  seq               意图序号（客户端自增；**不是帧号**）
 *   4  u8   flags             见 FLAG_*
 *   5  u8   skill             技能槽 0..6；NO_SKILL=255 表示这一帧没按技能
 *   6  u8   switchWeapon      0/1；NO_SWITCH=255 表示没切枪
 *   7  u8   aux               见 AUX_*
 *   8  i32  mouseX * 4        世界坐标 × 4（1/4 像素精度，不是屏幕像素）
 *  12  i32  mouseY * 4
 *  16  i32  targetCode        指向性技能目标；0=无目标，>0 → 怪 sk:(code-1)，<0 → 玩家按 id 排序座位下标 p:(-code-1)
 *  20  u8   runAction         局内背包命令：见 RUN_ACTION_*（0 = 这一帧没有命令）
 *  21  u8   runItem           物品在该玩家背包里的确定性序号；255 = 无
 *  22  u8   runSlot           装备槽 / 武器槽下标
 *  23  u8   runContainer      0=背包，1=保险格
 *  24  u8   runCol            落格列
 *  25  u8   runRow            落格行
 * ```
 *
 * 为什么物品用「序号」而不是 uid 字符串：uid 是变长字符串，塞不进定长帧。
 * 两端背包逐位一致（runInventory 进 PLAYER_KEYS / hash），所以按同一份顺序
 * 反查 uid 必然得到同一个物品；命令随服务器贴定的帧广播，两端在同一逻辑帧
 * 执行，不再由客户端本地直接改背包。
 *
 * **为什么是世界坐标而不是屏幕坐标**：点击落点最终要参与「打到哪只怪」的判定，
 * 那是世界空间的判定。传屏幕像素的话，16:9 与 4:3、1x 与 2x 的窗口会把同一次
 * 点击解出不同的世界点，两端第一枪就打偏。
 *
 * **为什么第一个字段是 `seq` 而不是帧号**：帧号归服务器所有。客户端只能申报
 * 「我按了什么、这是第几次申报」，落在哪一帧由服务器决定（见
 * `docs/net-sync-v2.md` §1）。如果客户端自己带帧号，服务器就得信它 —— 那等于
 * 把帧号归属又还给了客户端，v1 的分叉/卡死会原样复现。
 *
 * **为什么 ×4 而不是直接取整**：1 像素误差会让 `hitTestEnemy` 在半径边界上
 * 给出不同结果（我砍到了 / 我没砍到）。1/4 像素的误差远小于任何判定半径。
 *
 * **为什么坐标是 i32 而不是 i16（2026-11-24 改）**：i16 在 ×4 精度下只能表示
 * ±8191.75 px，而 worldmap 大地图的路点就会到 `x = 8192`。联机一旦跑大地图，
 * 超界的本机帧会被 `clampCoord` 截断、远端帧却按未截断的值模拟 ⇒ 同一玩家
 * 两端坐标不同 ⇒ `players` 分项必然分叉。i32×4 的上限是 ±5.36 亿 px，
 * 这辈子用不到；代价每帧只多 4 字节 —— base64 后 5.3 个字符，16 人满房 ×
 * 24 Hz 约 +8KB/s，相对每轮广播的整份世界快照（数十 KB）可以忽略。
 * 这笔账 2026-11-24 算过：用 4 字节换掉「联机永远不能跑大地图」这条硬限制，
 * 值。
 */

/** 一帧的操作意图。字段与 `StepInput` 一一对应，唯独坐标是世界空间。 */
export type InputFrame = {
  /** 客户端自增的意图序号。服务器只用来去重与诊断，**不决定落在哪一帧**。 */
  readonly seq: number;
  readonly pointerDown: boolean;
  readonly pointerHeld: boolean;
  readonly pointerUp: boolean;
  readonly dodge: boolean;
  readonly potion: boolean;
  readonly healPotion: boolean;
  readonly extractChannel: boolean;
  /** 「放弃比赛」边沿：由服务器贴帧后两端同帧执行，见 `FLAG_GIVE_UP`。 */
  readonly giveUp: boolean;
  /** 0..6；`NO_SKILL` = 这一帧没按技能键。 */
  readonly skill: number;
  /** 0/1；`NO_SWITCH` = 这一帧没按切换键。 */
  readonly switchWeapon: number;
  /** 世界坐标；`null` = 这一帧没有指针位置（鼠标移出窗口 / 没有鼠标）。 */
  readonly mouse: { readonly x: number; readonly y: number } | null;
  /** 指针停在 HUD（小地图 / 大地图）上：不能穿透成移动或攻击。 */
  readonly pointerOnHud: boolean;
  /** 指向性技能的目标编码；0 = 这一帧没有目标（对着空气不放）。 */
  readonly targetCode: number;
  /**
   * 局内背包编辑命令（null = 这一帧没有）。**不是本地立即生效**：
   * 上行后由服务器贴帧广播，两端在同一逻辑帧执行。
   */
  readonly runCmd: RunCmdFrame | null;
};

/** 输入帧的字节数。改布局必须同时改 `PROTOCOL_RULESET`。 */
export const INPUT_FRAME_BYTES = 26;

/**
 * 局内背包命令（随输入帧上行、服务器贴帧广播、两端同帧执行）。
 *
 * `item` 是物品在 `[bag..., equipped(非 null)..., safe...]` 里的下标；
 * 255 = 这条命令不需要物品（unequip / active）或 uid 找不到。
 */
export type RunCmdFrame = {
  readonly action: 'place' | 'equip' | 'unequip' | 'active' | 'drop' | 'repair' | 'use';
  readonly item: number;
  readonly slot: number;
  readonly container: 'bag' | 'safe';
  readonly col: number;
  readonly row: number;
};

/** 帧里 `runAction` 的取值。0 必须表示「没有命令」，空帧全 0 才成立。 */
export const RUN_ACTION_NONE = 0;
export const RUN_ACTION_PLACE = 1;
export const RUN_ACTION_EQUIP = 2;
export const RUN_ACTION_UNEQUIP = 3;
export const RUN_ACTION_ACTIVE = 4;
/** 「拖出背包浮层丢弃」：服务器贴帧后两端同帧摘除物品并在玩家身边生成掉落物。 */
export const RUN_ACTION_DROP = 5;
/**
 * 「维修道具拖到装备槽」：`slot` = 目标装备槽，`item` = 那一叠维修道具的
 * 确定性序号。服务器贴帧后两端同帧起手 5 秒引导，完成才取走一件并补耐久。
 */
export const RUN_ACTION_REPAIR = 6;
/**
 * 「点局内背包/保险格里的红蓝药 → 使用」：`item` 是那一叠的确定性序号，
 * 两端同帧只从**这一叠**取走一瓶并起同一段回复。与 Z/X 的「按类型从背包
 * 找一叠」不同，它必须能精确到保险格里的那一格。
 */
export const RUN_ACTION_USE = 7;

const ACTION_TO_CODE: Record<RunCmdFrame['action'], number> = {
  place: RUN_ACTION_PLACE, equip: RUN_ACTION_EQUIP,
  unequip: RUN_ACTION_UNEQUIP, active: RUN_ACTION_ACTIVE, drop: RUN_ACTION_DROP,
  repair: RUN_ACTION_REPAIR, use: RUN_ACTION_USE,
};
const CODE_TO_ACTION: Record<number, RunCmdFrame['action']> = {
  [RUN_ACTION_PLACE]: 'place', [RUN_ACTION_EQUIP]: 'equip',
  [RUN_ACTION_UNEQUIP]: 'unequip', [RUN_ACTION_ACTIVE]: 'active',
  [RUN_ACTION_DROP]: 'drop', [RUN_ACTION_REPAIR]: 'repair',
  [RUN_ACTION_USE]: 'use',
};

/**
 * 协议版本标识：**同一条链路上两端必须完全一致**，否则帧会按错误的字节布局解码。
 *
 * 为什么它必须和 `INPUT_FRAME_BYTES` 住在同一个文件：改布局忘了改版本号，
 * 新旧客户端就会配到同一局，relay 拿 16 字节的布局去解 12 字节的帧 ——
 * 不报错、只是每个玩家的输入都错位成别人的，看起来像"操作延迟"。
 *
 * 它同时被三处使用：
 *   - relay 广播（`state.ruleset`，客户端据此校验）；
 *   - 撮合服务的排队键（不同版本不进同一局）；
 *   - 客户端进局前的自检（不匹配就拒绝开局，而不是静默错位）。
 *
 * 规则：**只增不减**，每次改帧布局 / 改共享规则表都必须递增。
 */
/**
 * v25（2026-12-04）：flags 的 bit7 启用为「放弃比赛」意图，并新增「超时 /
 * 主动放弃时全体爆装」的共享规则。字节数仍是 26，但旧包会把 bit7 忽略、
 * 只有新包会爆装 ⇒ 同一帧两端 `drops` 不同，必须让新旧包进不同撮合队列。
 *
 * v24：输入帧加局内背包命令块（20→26 字节）、星图节点进玩家实体。
 * v28：口径 B —— 星图改给属性点数、技能按三系数加算、所有百分比乘区废弃。
 * v29：所有伤害 / 派生值只保留整数位、不四舍五入，结算结果再次变化。
 * 帧布局不变但结算规则变了，旧客户端不能与新客户端同局。
 * v52（2026-12-08）：`classifyPointer` 只在 `pointerHeld` 帧做拖拽判定，
 * 松手帧不再把短点击改判成拖拽（真机 38% 点击被静默吞掉的根因）。
 * 帧布局不变但结算规则变了，旧客户端不能与新客户端同局。
 * v53（2026-12-09）：命令块新增 `drop`（把物品拖出局内背包浮层即丢弃，
 * 两端同帧摘除并在玩家身边生成 `s.drops`）。字节布局仍是 26，但旧包会把
 * 这个动作码当未知命令丢弃 ⇒ 一端有掉落物、一端没有，必须进不同撮合队列。
 * v56（2026-12-09）：命令块新增 `repair`（维修道具拖到装备槽，起手 5 秒
 * 引导，完成才扣一件并补耐久）。字节布局仍是 26，但 `Player.repair` 进了
 * PLAYER_KEYS、旧包没有这个字段 ⇒ 两端背包与玩家分项当场分叉，必须换队列。
 * v57（2026-12-09）：维修道具分六档品质，`repair` 命令新增「工具品质 ≥ 装备品质」
 * 门禁、`RepairState.toolQuality` 进 hash。字节布局仍是 26，但旧包不拒绝
 * 低品质工具修高品质装备 ⇒ 一端修了一端没修，必须换队列。
 * v58（2026-12-10）：默认保险格 1×2 + 非正方形物品自动旋转。字节布局仍是 26，
 * 但 `placeItem()` 会按同一份 S 推朝向并写 `rotated` 进 `runInventory` / hash；
 * 旧包不认朝向、还会把新档的 1×2 清洗成 2×2 ⇒ 两端第一帧就分叉，必须换队列。
 * v59（2026-12-10）：命令块新增 `use`（点击局内背包 / 保险格里的红蓝药「使用」，
 * 精确消耗那一叠一瓶并起回复）。字节布局仍是 26，但旧包会把这个动作码当未知
 * 命令丢弃 ⇒ 一端喝了药、一端没喝，`hpSurge` / `manaSurge` 与背包当场分叉。
 */
export const PROTOCOL_RULESET = 'extract-v59';

export const NO_SKILL = 255;
export const NO_SWITCH = 255;
export const MOUSE_SCALE = 4;

export const FLAG_POINTER_DOWN = 1 << 0;
export const FLAG_POINTER_HELD = 1 << 1;
export const FLAG_POINTER_UP = 1 << 2;
export const FLAG_DODGE = 1 << 3;
export const FLAG_POTION = 1 << 4;
export const FLAG_HEAL_POTION = 1 << 5;
export const FLAG_EXTRACT = 1 << 6;
/**
 * 「放弃比赛」：一次性边沿，服务器贴帧广播后两端在同一逻辑帧让该玩家
 * 立刻爆装并离场。它是一次自裁意图，不是本机私自切大厅 —— 否则只有
 * 这一端看得见掉落，`drops` 进 hash 会立刻分叉。
 */
export const FLAG_GIVE_UP = 1 << 7;

export const AUX_HAS_MOUSE = 1 << 0;
export const AUX_POINTER_ON_HUD = 1 << 1;
/* bit2 预留：M 大地图是纯本地视图状态，不进帧。 */

/** 把 6 字节命令块写进帧尾；空命令全 0（255 表示「没有物品」）。 */
function writeRunCmd(view: DataView, at: number, cmd: RunCmdFrame | null): void {
  const action = cmd === null ? RUN_ACTION_NONE : (ACTION_TO_CODE[cmd.action] ?? RUN_ACTION_NONE);
  view.setUint8(at, action);
  view.setUint8(at + 1, cmd === null ? 255 : Math.min(255, Math.max(0, Math.round(cmd.item))));
  view.setUint8(at + 2, cmd === null ? 0 : cmd.slot & 0xff);
  view.setUint8(at + 3, cmd === null ? 0 : (cmd.container === 'safe' ? 1 : 0));
  view.setUint8(at + 4, cmd === null ? 0 : cmd.col & 0xff);
  view.setUint8(at + 5, cmd === null ? 0 : cmd.row & 0xff);
}

function readRunCmd(view: DataView, at: number): RunCmdFrame | null {
  const action = CODE_TO_ACTION[view.getUint8(at)];
  if (action === undefined) return null;
  return {
    action,
    item: view.getUint8(at + 1),
    slot: view.getUint8(at + 2),
    container: view.getUint8(at + 3) === 1 ? 'safe' : 'bag',
    col: view.getUint8(at + 4),
    row: view.getUint8(at + 5),
  };
}

/** 一帧「什么都没按」的输入。远端玩家这一帧没有意图时用它。 */
export function emptyInputFrame(seq: number): InputFrame {
  return {
    seq,
    pointerDown: false,
    pointerHeld: false,
    pointerUp: false,
    dodge: false,
    potion: false,
    healPotion: false,
    extractChannel: false,
    giveUp: false,
    skill: NO_SKILL,
    switchWeapon: NO_SWITCH,
    mouse: null,
    pointerOnHud: false,
    targetCode: 0,
    runCmd: null,
  };
}

/** i32 的表示范围（×4 之后）。超界只可能来自坏数据，不是地图变大。 */
const COORD_MAX = 2147483647;
const COORD_MIN = -2147483648;

/** 把坐标夹进 i32 的表示范围（×4 之后）。非有限值归 0 —— NaN 进帧会毁掉整局。 */
function clampCoord(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const scaled = Math.round(value * MOUSE_SCALE);
  if (scaled > COORD_MAX) return COORD_MAX;
  if (scaled < COORD_MIN) return COORD_MIN;
  return scaled;
}

/**
 * 编一帧**裸帧数据**（无包 tag，首字节是 `seq` 低 8 位）。
 *
 * ⚠️ **不要把这个输出直接交给 `decodePacket`**：它靠首字节判断
 * `PACKET_FRAME` / `PACKET_BATCH`，裸帧会被判成 `unknown` 而静默返回 null。
 * 走网络的单帧请用 `encodeBatch([frame])`（服务器 `encodeOne` 就是这么做的，
 * 2026-11-22 因为这里裸编码导致下行帧全部解不出来、双人一动不动）。
 * 这个函数只给 `encodeBatch` / 单测的字节级 roundtrip 用。
 */
export function encodeInputFrame(frame: InputFrame, out?: DataView): DataView {
  const view = out ?? new DataView(new ArrayBuffer(INPUT_FRAME_BYTES));
  let flags = 0;
  if (frame.pointerDown) flags |= FLAG_POINTER_DOWN;
  if (frame.pointerHeld) flags |= FLAG_POINTER_HELD;
  if (frame.pointerUp) flags |= FLAG_POINTER_UP;
  if (frame.dodge) flags |= FLAG_DODGE;
  if (frame.potion) flags |= FLAG_POTION;
  if (frame.healPotion) flags |= FLAG_HEAL_POTION;
  if (frame.extractChannel) flags |= FLAG_EXTRACT;
  if (frame.giveUp) flags |= FLAG_GIVE_UP;

  let aux = 0;
  if (frame.mouse) aux |= AUX_HAS_MOUSE;
  if (frame.pointerOnHud) aux |= AUX_POINTER_ON_HUD;

  view.setUint32(0, frame.seq >>> 0, true);
  view.setUint8(4, flags);
  view.setUint8(5, frame.skill & 0xff);
  view.setUint8(6, frame.switchWeapon & 0xff);
  view.setUint8(7, aux);
  view.setInt32(8, frame.mouse ? clampCoord(frame.mouse.x) : 0, true);
  view.setInt32(12, frame.mouse ? clampCoord(frame.mouse.y) : 0, true);
  view.setInt32(16, frame.targetCode | 0, true);
  writeRunCmd(view, 20, frame.runCmd);
  return view;
}

export function decodeInputFrame(bytes: Uint8Array, offset = 0): InputFrame {
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset, INPUT_FRAME_BYTES);
  const flags = view.getUint8(4);
  const aux = view.getUint8(7);
  const skill = view.getUint8(5);
  const switchWeapon = view.getUint8(6);
  const hasMouse = (aux & AUX_HAS_MOUSE) !== 0;
  return {
    seq: view.getUint32(0, true),
    pointerDown: (flags & FLAG_POINTER_DOWN) !== 0,
    pointerHeld: (flags & FLAG_POINTER_HELD) !== 0,
    pointerUp: (flags & FLAG_POINTER_UP) !== 0,
    dodge: (flags & FLAG_DODGE) !== 0,
    potion: (flags & FLAG_POTION) !== 0,
    healPotion: (flags & FLAG_HEAL_POTION) !== 0,
    extractChannel: (flags & FLAG_EXTRACT) !== 0,
    giveUp: (flags & FLAG_GIVE_UP) !== 0,
    skill: skill === NO_SKILL ? NO_SKILL : skill,
    switchWeapon: switchWeapon === NO_SWITCH ? NO_SWITCH : switchWeapon,
    mouse: hasMouse
      ? { x: view.getInt32(8, true) / MOUSE_SCALE, y: view.getInt32(12, true) / MOUSE_SCALE }
      : null,
    pointerOnHud: (aux & AUX_POINTER_ON_HUD) !== 0,
    targetCode: view.getInt32(16, true),
    runCmd: readRunCmd(view, 20),
  };
}

/** 单帧包：`[0x01][26B frame]`。只在「一帧一个包」的稀疏输入下用（技能/切枪）。 */
export const PACKET_FRAME = 0x01;
/**
 * 批量包：`[0x02][u16 count][26B × count]`。常态走这个 —— 网络栈按包收
 * 50 个小包的开销远大于 1 个 600 字节的大包，尤其在有丢包重传的链路上。
 */
export const PACKET_BATCH = 0x02;

/** 把一组帧打成批量包。`frames` 必须按 tick 升序，接收端靠这一点做去重。 */
export function encodeBatch(frames: readonly InputFrame[]): Uint8Array {
  const count = frames.length;
  const out = new Uint8Array(3 + count * INPUT_FRAME_BYTES);
  out[0] = PACKET_BATCH;
  new DataView(out.buffer).setUint16(1, count, true);
  const view = new DataView(out.buffer);
  for (let i = 0; i < count; i += 1) {
    const frame = frames[i]!;
    encodeInto(frame, view, 3 + i * INPUT_FRAME_BYTES);
  }
  return out;
}

function encodeInto(frame: InputFrame, view: DataView, offset: number): void {
  let flags = 0;
  if (frame.pointerDown) flags |= FLAG_POINTER_DOWN;
  if (frame.pointerHeld) flags |= FLAG_POINTER_HELD;
  if (frame.pointerUp) flags |= FLAG_POINTER_UP;
  if (frame.dodge) flags |= FLAG_DODGE;
  if (frame.potion) flags |= FLAG_POTION;
  if (frame.healPotion) flags |= FLAG_HEAL_POTION;
  if (frame.extractChannel) flags |= FLAG_EXTRACT;
  if (frame.giveUp) flags |= FLAG_GIVE_UP;
  let aux = 0;
  if (frame.mouse) aux |= AUX_HAS_MOUSE;
  if (frame.pointerOnHud) aux |= AUX_POINTER_ON_HUD;
  view.setUint32(offset, frame.seq >>> 0, true);
  view.setUint8(offset + 4, flags);
  view.setUint8(offset + 5, frame.skill & 0xff);
  view.setUint8(offset + 6, frame.switchWeapon & 0xff);
  view.setUint8(offset + 7, aux);
  view.setInt32(offset + 8, frame.mouse ? clampCoord(frame.mouse.x) : 0, true);
  view.setInt32(offset + 12, frame.mouse ? clampCoord(frame.mouse.y) : 0, true);
  view.setInt32(offset + 16, frame.targetCode | 0, true);
  writeRunCmd(view, offset + 20, frame.runCmd);
}

export type DecodedPacket =
  | { kind: 'frame'; frame: InputFrame }
  | { kind: 'batch'; frames: InputFrame[] }
  | { kind: 'unknown'; tag: number };

/** 解包。坏包不抛异常 —— 网络层不该因为一个畸形包把整局打断。 */
export function decodePacket(bytes: Uint8Array): DecodedPacket {
  if (bytes.length < 1) return { kind: 'unknown', tag: -1 };
  const tag = bytes[0]!;
  if (tag === PACKET_FRAME) {
    if (bytes.length < 1 + INPUT_FRAME_BYTES) return { kind: 'unknown', tag };
    return { kind: 'frame', frame: decodeInputFrame(bytes, 1) };
  }
  if (tag === PACKET_BATCH) {
    if (bytes.length < 3) return { kind: 'unknown', tag };
    const count = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(1, true);
    const available = Math.floor((bytes.length - 3) / INPUT_FRAME_BYTES);
    const n = Math.min(count, available);
    const frames: InputFrame[] = [];
    for (let i = 0; i < n; i += 1) frames.push(decodeInputFrame(bytes, 3 + i * INPUT_FRAME_BYTES));
    return { kind: 'batch', frames };
  }
  return { kind: 'unknown', tag };
}

/** 把输入帧还原成模拟层吃的 `StepInput`（坐标已经是世界空间）。 */
export function toStepInput(frame: InputFrame): {
  mouse: { x: number; y: number } | undefined;
  pointerDown: boolean;
  pointerHeld: boolean;
  pointerUp: boolean;
  dodge: boolean;
  switchWeapon: 0 | 1 | null;
  skill: number | null;
  potion: boolean;
  healPotion: boolean;
  extractChannel: boolean;
  /** 「放弃比赛」边沿；两端同帧执行爆装 / 离场。 */
  giveUp: boolean;
  pointerOnHud: boolean;
  /** 指向性技能目标编码（0 = 无）。 */
  targetCode: number;
  /** 局内背包命令（null = 无），由 `stepAll` 按帧执行。 */
  runCmd: RunCmdFrame | null;
} {
  return {
    targetCode: frame.targetCode,
    // **本机帧也必须走网络帧的 1/4 像素量化**：帧同步里「我」的帧留在本地、
    // 不经过 encode/decode，而对方的帧是解码出来的。直接透传原始浮点会让
    // A 用 1234.567 的落点走位、B 用 1234.5 去模拟 A —— 同一个玩家的
    // 轨迹两端差出 1e-5~0.1px，hash 里只有 players 分项分叉（2026-11-21
    // 真机 divergedTick=600 的分项指纹实测）。统一精度后两端逐位一致。
    //
    // 只做量化，**不做 clampCoord 的 i32 截断**：那是编码层的坏数据保护。
    // 2026-11-24 之前坐标是 i16×4（上限 8191.75 px），worldmap 的路点会到
    // x=8192 —— 在转换层截断会把它挪到相邻格、直接打断寻路（verify-all 的
    // worldmap 实测）。现在编码层是 i32×4（上限 5.36 亿 px），大地图不再撞界，
    // 这条「只量化不截断」的规矩仍然保留：截断属于编码层，不属于转换层。
    mouse: frame.mouse
      ? {
          x: Math.round(frame.mouse.x * MOUSE_SCALE) / MOUSE_SCALE,
          y: Math.round(frame.mouse.y * MOUSE_SCALE) / MOUSE_SCALE,
        }
      : undefined,
    pointerDown: frame.pointerDown,
    pointerHeld: frame.pointerHeld,
    pointerUp: frame.pointerUp,
    dodge: frame.dodge,
    switchWeapon: frame.switchWeapon === NO_SWITCH ? null : (frame.switchWeapon as 0 | 1),
    skill: frame.skill === NO_SKILL ? null : frame.skill,
    potion: frame.potion,
    healPotion: frame.healPotion,
    extractChannel: frame.extractChannel,
    giveUp: frame.giveUp,
    pointerOnHud: frame.pointerOnHud,
    runCmd: frame.runCmd,
  };
}
