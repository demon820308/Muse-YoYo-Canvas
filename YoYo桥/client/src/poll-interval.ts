// 设置页轮询间隔的判定逻辑（纯函数，无副作用，可单测）。
//
// 「页面要不要马上重拉」只有一个事实源：服务端失效通知
// （actions.ts 的 displaySnapshot 比对——本轮真的改变了显示
// 状态才 invalidateQueries）。任务变化、连接恢复、错误变化
// 都由服务端在变化发生的那一轮通知页面，页面不需要再自己
// 维护唤醒窗口/任务指纹去猜「是不是有新东西」——那是第二套
// 决策来源，历史上正是它和服务端通知叠加造成整页闪烁。
//
// 本文件只决定页面自己的兜底轮询节奏（分钟级时间显示、租约
// 状态靠它更新）：
// - 正常情况 5 秒一拉：只要任一已配对槽位已连接，就一直是
//   5 秒；没有任何已配对槽位时也是 5 秒（未配对不算断开）。
// - 放慢条件：全部已配对槽位都处于已断开，且各自最后在线
//   时间（lastOnlineAt）距今已满 5 分钟——页面放慢到 1 分钟
//   一拉。打开页面时若已断超过 5 分钟，首次判定即为 1 分钟，
//   不用等。断开不足 5 分钟（隧道重启通常 1–3 分钟）保持
//   5 秒。lastOnlineAt 缺失/不可解析的槽位不满足放慢条件
//   （无法证明已断满 5 分钟），保持 5 秒。
// - 放慢期间真有变化（连接恢复、新任务、错误变化），服务端
//   失效通知会立即让页面重拉，不必等满 1 分钟；用户点「立即
//   刷新」或保存/清除配对成功也是一次性立即拉取。两者都不
//   改变轮询节奏本身——节奏只由连接状态决定。

/** 正常轮询间隔：5 秒。 */
export const FAST_POLL_MS = 5_000;
/** 全部已配对槽位长时间断开时的轮询间隔：1 分钟。 */
export const SLOW_POLL_MS = 60_000;
/** 持续断开满多久才放慢：5 分钟。 */
export const SLOW_AFTER_MS = 5 * 60_000;

/** 判定所需的单个槽位状态（bridgeStatus pairings 的子集）。 */
export interface PollPairingState {
  connection: "connected" | "disconnected" | "unpaired";
  /** 最后在线时间（ISO 字符串），从未在线为 null。 */
  lastOnlineAt: string | null;
}

export interface PollIntervalInput {
  pairings: readonly PollPairingState[];
  /** 当前时刻（毫秒时间戳），由调用方传入以便测试。 */
  now: number;
}

/** 某个已断开槽位是否已断满放慢阈值（最后在线距今满 5 分钟）。 */
function disconnectedLongEnough(
  pairing: PollPairingState,
  now: number,
): boolean {
  if (pairing.connection !== "disconnected") return false;
  if (!pairing.lastOnlineAt) return false;
  const lastOnline = Date.parse(pairing.lastOnlineAt);
  if (Number.isNaN(lastOnline)) return false;
  return now - lastOnline >= SLOW_AFTER_MS;
}

/**
 * 算出当前应使用的页面兜底轮询间隔（毫秒）：FAST_POLL_MS 或
 * SLOW_POLL_MS。放慢只在「至少一个已配对槽位、全部已配对
 * 槽位持续断开满 5 分钟」时发生，其余一律 5 秒。真变化的
 * 即时刷新由服务端失效通知负责，不在此判定。
 */
export function resolvePollIntervalMs(input: PollIntervalInput): number {
  const { pairings, now } = input;
  // 任一已配对槽位已连接：正常情况，永远 5 秒。
  if (pairings.some((p) => p.connection === "connected")) {
    return FAST_POLL_MS;
  }
  const paired = pairings.filter((p) => p.connection !== "unpaired");
  // 没有已配对槽位（都未配对）：不算断开，保持 5 秒。
  if (paired.length === 0) return FAST_POLL_MS;
  // 只要还有一个已配对槽位没断满 5 分钟，就保持 5 秒。
  return paired.every((p) => disconnectedLongEnough(p, now))
    ? SLOW_POLL_MS
    : FAST_POLL_MS;
}
