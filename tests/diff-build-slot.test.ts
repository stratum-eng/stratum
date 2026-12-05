import { describe, expect, it, vi } from "vitest";
import { DIFF_BUILD_ABANDONED_AFTER_MS, withDiffBuildSlot } from "../src/storage/git-ops";
import type { Logger } from "../src/utils/logger";

const logger: Logger = {
  trace: vi.fn(),
  fatal: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: () => logger,
};

// Two diff builds at once (two in-memory clones each) exceeded an isolate's
// memory, which kills it outright. They run one after another instead.
describe("withDiffBuildSlot", () => {
  it("runs builds in one isolate one at a time, in the order they asked", async () => {
    const events: string[] = [];
    let releaseFirst: () => void = () => {};
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const first = withDiffBuildSlot(logger, async () => {
      events.push("first:start");
      await firstHeld;
      events.push("first:end");
      return 1;
    });
    const second = withDiffBuildSlot(logger, async () => {
      events.push("second:start");
      return 2;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events).toEqual(["first:start"]);

    releaseFirst();
    expect(await Promise.all([first, second])).toEqual([1, 2]);
    expect(events).toEqual(["first:start", "first:end", "second:start"]);
  });

  it("lets the next build run after one throws", async () => {
    const failed = withDiffBuildSlot(logger, async () => {
      throw new Error("clone failed");
    });
    const next = withDiffBuildSlot(logger, async () => "ran");

    await expect(failed).rejects.toThrow("clone failed");
    expect(await next).toBe("ran");
  });

  it("keeps a backlog of healthy builds one at a time, however long the queue", async () => {
    // Each build runs well under the abandonment limit, but the queue as a
    // whole lasts longer: a timer counted from queueing would overlap them.
    vi.useFakeTimers();
    try {
      let running = 0;
      let most = 0;
      const step = Math.floor(DIFF_BUILD_ABANDONED_AFTER_MS * 0.6);
      const builds = [1, 2, 3, 4].map((n) =>
        withDiffBuildSlot(logger, async () => {
          running++;
          most = Math.max(most, running);
          await new Promise((resolve) => setTimeout(resolve, step));
          running--;
          return n;
        }),
      );

      await vi.advanceTimersByTimeAsync(step * 4 + 10);

      expect(await Promise.all(builds)).toEqual([1, 2, 3, 4]);
      expect(most).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes over a slot whose holder never releases it, counted from when it started", async () => {
    // A request cancelled mid-build can have its continuations dropped, so its
    // slot is never released; later builds must not wait on it for good.
    vi.useFakeTimers();
    try {
      void withDiffBuildSlot(logger, () => new Promise<never>(() => {}));
      await vi.advanceTimersByTimeAsync(DIFF_BUILD_ABANDONED_AFTER_MS / 2);
      let ran = false;
      const next = withDiffBuildSlot(logger, async () => {
        ran = true;
        return "ran";
      });

      await vi.advanceTimersByTimeAsync(DIFF_BUILD_ABANDONED_AFTER_MS / 2 - 1);
      expect(ran).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await next).toBe("ran");

      // The queue moves on from there.
      expect(await withDiffBuildSlot(logger, async () => "after")).toBe("after");
    } finally {
      vi.useRealTimers();
    }
  });
});
