// 页面时间显示格式：精确到分钟，不带秒。
//
// 这只是显示格式，不是掩盖层：槽位错误时间在服务端写侧已去抖
// （同一条错误连着失败多少轮都只记首次出现的时刻，见
// server/src/bridge-store.ts recordSlotError），断线稳态下
// bridgeStatus 数据本身不抖，页面不需要归一化/缓存来假装
// 稳定。分钟粒度只是让「最后在线 / 最近错误 / 任务更新 /
// 备份时间」这类时刻读起来干净。

/** ISO 时间显示为分钟粒度；null 或不可解析显示占位。 */
export function formatMinuteTime(iso: string | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("zh-CN", {
    hour12: false,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}
