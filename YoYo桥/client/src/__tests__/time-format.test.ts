// 时间显示格式（time-format.ts）的单元测试：只验分钟粒度
// 格式本身。断线稳态不抖靠服务端写侧去抖（recordSlotError），
// 不靠显示层截断/缓存，相关断言在服务端测试里。

import { describe, expect, test } from "bun:test";
import { formatMinuteTime } from "../time-format";

describe("formatMinuteTime", () => {
  test("精确到分钟、不带秒", () => {
    const text = formatMinuteTime("2026-12-13T08:23:47.123Z");
    expect(text).toMatch(/\d{1,2}:\d{2}$/);
    expect(text).not.toMatch(/:\d{2}:\d{2}/);
    // 同一分钟内不同秒显示相同。
    expect(formatMinuteTime("2026-12-13T08:23:05.000Z")).toBe(text);
  });

  test("null 与不可解析显示占位", () => {
    expect(formatMinuteTime(null)).toBe("—");
    expect(formatMinuteTime("不是时间")).toBe("—");
  });
});
