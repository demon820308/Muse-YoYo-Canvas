// 兜底轮询判定（poll-interval.ts）的单元测试。
// 节奏只由连接状态决定：已连接 5 秒；断开不足 5 分钟 5 秒；
// 全部已配对槽位断开满 5 分钟 60 秒；打开时已断超 5 分钟
// 直接 60 秒。真变化（任务/连接恢复/错误）的即时重拉由
// 服务端失效通知负责，页面没有唤醒窗口/任务指纹第二决策源。

import { describe, expect, test } from "bun:test";
import {
  FAST_POLL_MS,
  SLOW_POLL_MS,
  SLOW_AFTER_MS,
  resolvePollIntervalMs,
  type PollPairingState,
} from "../poll-interval";

const NOW = Date.parse("2026-12-14T01:00:00+08:00");
const MIN = 60_000;

function iso(msAgo: number): string {
  return new Date(NOW - msAgo).toISOString();
}

const connected: PollPairingState = {
  connection: "connected",
  lastOnlineAt: iso(5_000),
};
const unpaired: PollPairingState = {
  connection: "unpaired",
  lastOnlineAt: null,
};
function disconnected(msAgo: number): PollPairingState {
  return { connection: "disconnected", lastOnlineAt: iso(msAgo) };
}

function interval(pairings: PollPairingState[]): number {
  return resolvePollIntervalMs({ pairings, now: NOW });
}

describe("resolvePollIntervalMs", () => {
  test("任一已配对槽位已连接时 5 秒（另一槽位断开再久也不放慢）", () => {
    expect(interval([connected, disconnected(3 * 24 * 60 * MIN)])).toBe(
      FAST_POLL_MS,
    );
    expect(interval([connected, connected])).toBe(FAST_POLL_MS);
    expect(interval([connected, unpaired])).toBe(FAST_POLL_MS);
  });

  test("都没有已配对槽位时 5 秒（未配对不算断开）", () => {
    expect(interval([unpaired, unpaired])).toBe(FAST_POLL_MS);
    expect(interval([])).toBe(FAST_POLL_MS);
  });

  test("断开不足 5 分钟时 5 秒（隧道重启恢复期内保持快轮询）", () => {
    expect(interval([disconnected(1 * MIN), disconnected(4 * MIN)])).toBe(
      FAST_POLL_MS,
    );
    expect(interval([disconnected(60 * MIN), disconnected(2 * MIN)])).toBe(
      FAST_POLL_MS,
    );
    expect(interval([disconnected(SLOW_AFTER_MS), unpaired])).toBe(
      SLOW_POLL_MS,
    );
    expect(interval([disconnected(SLOW_AFTER_MS - 1), unpaired])).toBe(
      FAST_POLL_MS,
    );
  });

  test("全部已配对槽位断开满 5 分钟时 60 秒", () => {
    expect(interval([disconnected(6 * MIN), disconnected(30 * MIN)])).toBe(
      SLOW_POLL_MS,
    );
    expect(interval([disconnected(6 * MIN), unpaired])).toBe(SLOW_POLL_MS);
  });

  test("打开页面时已断超过 5 分钟（断了几天）直接 60 秒，不用等", () => {
    expect(
      interval([
        disconnected(3 * 24 * 60 * MIN),
        disconnected(17 * 24 * 60 * MIN),
      ]),
    ).toBe(SLOW_POLL_MS);
  });

  test("恢复连接后回 5 秒", () => {
    expect(interval([connected, disconnected(60 * MIN)])).toBe(FAST_POLL_MS);
  });

  test("lastOnlineAt 缺失或不可解析时不放慢（无法证明已断满 5 分钟）", () => {
    expect(
      interval([{ connection: "disconnected", lastOnlineAt: null }, unpaired]),
    ).toBe(FAST_POLL_MS);
    expect(
      interval([
        { connection: "disconnected", lastOnlineAt: "不是时间" },
        disconnected(60 * MIN),
      ]),
    ).toBe(FAST_POLL_MS);
  });
});
