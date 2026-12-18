import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { ACTIVITY_SOURCE_ID, PANEL_REFRESH_MS, gateActivitySource } from "../src/activity.js";
import type { QualityGateReader, QualityGateState } from "../src/remote.js";

const SESSION = "session-1" as SessionId;

const readerOf = (state: (sessionId: string) => Promise<QualityGateState>): QualityGateReader => ({
  latest: () => Promise.resolve(undefined),
  state,
  run: () => Promise.resolve("done"),
});

const stateOf = (running: boolean): QualityGateState => ({
  sessionId: "session-1",
  rows: [],
  running,
});

describe("会话岛活动源", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("首次订阅前先读一次，运行态变化才通知；取消订阅后定时器归零", async () => {
    vi.useFakeTimers();
    let running = true;
    const source = gateActivitySource(
      readerOf(() => Promise.resolve(stateOf(running))),
      () => "门禁",
    );

    expect(source.id).toBe(ACTIVITY_SOURCE_ID);
    expect(source.title()).toBe("门禁");

    const observed = source.observe(SESSION);
    const listener = vi.fn<() => void>(() => {
      void 0;
    });
    const unsubscribe = observed.subscribe(listener);
    await vi.advanceTimersByTimeAsync(0);

    expect(observed.getSnapshot()).toStrictEqual([
      { id: ACTIVITY_SOURCE_ID, status: "running", text: "门禁" },
    ]);
    expect(listener).toHaveBeenCalledOnce();

    // 仍是运行中：快照长度不变，不重复通知。
    await vi.advanceTimersByTimeAsync(PANEL_REFRESH_MS);

    expect(listener).toHaveBeenCalledOnce();

    running = false;
    await vi.advanceTimersByTimeAsync(PANEL_REFRESH_MS);

    expect(observed.getSnapshot()).toStrictEqual([]);
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();

    expect(vi.getTimerCount()).toBe(0);
  });

  it("读取失败按「没在跑」处理，不抛出也不制造条目", async () => {
    vi.useFakeTimers();
    const source = gateActivitySource(
      readerOf(() => Promise.reject(new Error("boom"))),
      () => "门禁",
    );
    const observed = source.observe(SESSION);
    const unsubscribe = observed.subscribe(() => {
      void 0;
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(observed.getSnapshot()).toStrictEqual([]);

    unsubscribe();

    expect(vi.getTimerCount()).toBe(0);
  });

  it("同一会话复用同一份快照与定时器；最后一个订阅者离开才停表", async () => {
    vi.useFakeTimers();
    const source = gateActivitySource(
      readerOf(() => Promise.resolve(stateOf(true))),
      () => "门禁",
    );
    const first = source.observe(SESSION);
    const second = source.observe(SESSION);

    expect(first.getSnapshot()).toBe(second.getSnapshot());

    const stopFirst = first.subscribe(() => {
      void 0;
    });
    const stopSecond = second.subscribe(() => {
      void 0;
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(first.getSnapshot()).toStrictEqual([
      { id: ACTIVITY_SOURCE_ID, status: "running", text: "门禁" },
    ]);

    stopFirst();

    expect(vi.getTimerCount()).toBe(1);

    stopSecond();

    expect(vi.getTimerCount()).toBe(0);
  });
});
