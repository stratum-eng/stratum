import { describe, expect, it, vi } from "vitest";
import {
  DIFF_BUILD_HEARTBEAT_MS,
  DIFF_BUILD_QUIET_LOOKS,
  DIFF_BUILD_SILENT_AFTER_MS,
  DIFF_BUILD_WAIT_LIMIT_MS,
  withDiffBuildSlot,
} from "../src/storage/git-ops";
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
/** The slot with a recognisable answer for "gave up waiting". */
function slot<T>(build: () => Promise<T>): Promise<T | "busy"> {
  return withDiffBuildSlot<T | "busy">(logger, build, () => "busy");
}

describe("withDiffBuildSlot", () => {
  it("runs builds in one isolate one at a time, in the order they asked", async () => {
    const events: string[] = [];
    let releaseFirst: () => void = () => {};
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const first = slot(async () => {
      events.push("first:start");
      await firstHeld;
      events.push("first:end");
      return 1;
    });
    const second = slot(async () => {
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
    const failed = slot(async () => {
      throw new Error("clone failed");
    });
    const next = slot(async () => "ran");

    await expect(failed).rejects.toThrow("clone failed");
    expect(await next).toBe("ran");
  });

  it("keeps a backlog of healthy builds one at a time, however long the queue", async () => {
    vi.useFakeTimers();
    try {
      let running = 0;
      let most = 0;
      const step = 20_000;
      const builds = [1, 2, 3, 4].map((n) =>
        slot(async () => {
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

  it("fails a waiting build rather than run it beside one still building", async () => {
    // How long a live build runs is not tightly bounded, so no timer can prove
    // the holder has stopped: a build that runs long makes the waiter give up.
    vi.useFakeTimers();
    try {
      let releaseLong: () => void = () => {};
      const long = slot(
        () =>
          new Promise<string>((resolve) => {
            releaseLong = () => resolve("long");
          }),
      );
      let ran = false;
      const waiting = slot(async () => {
        ran = true;
        return "ran";
      });

      await vi.advanceTimersByTimeAsync(DIFF_BUILD_WAIT_LIMIT_MS);

      expect(await waiting).toBe("busy");
      expect(ran).toBe(false);
      releaseLong();
      expect(await long).toBe("long");
      expect(await slot(async () => "next")).toBe("next");
    } finally {
      vi.useRealTimers();
    }
  });

  it("never takes over from a holder that is still running, however long it runs", async () => {
    // A page request has no wall-clock limit, so a build's age proves nothing:
    // only its heartbeat stopping does.
    vi.useFakeTimers();
    try {
      let releaseLong: () => void = () => {};
      const long = slot(
        () =>
          new Promise<string>((resolve) => {
            releaseLong = () => resolve("long");
          }),
      );
      let ran = 0;
      const waits: Promise<string>[] = [];
      for (let minute = 0; minute < 20; minute++) {
        waits.push(
          slot(async () => {
            ran++;
            return "ran";
          }),
        );
        await vi.advanceTimersByTimeAsync(60_000);
      }
      await vi.advanceTimersByTimeAsync(DIFF_BUILD_WAIT_LIMIT_MS);

      expect(await Promise.all(waits)).toEqual(Array(20).fill("busy"));
      expect(ran).toBe(0);
      releaseLong();
      expect(await long).toBe("long");
      expect(await slot(async () => "next")).toBe("next");
    } finally {
      vi.useRealTimers();
    }
  });

  it("never takes over on one look, however long the heartbeat was quiet before it", async () => {
    // A synchronous stretch blocks every timer in the isolate. When it ends,
    // workerd can run a waiter's overdue timer before the holder's overdue
    // heartbeat (seen in workerd 1.20261208, SI-32), so the waiter's first look
    // after it finds the heartbeat quiet for the whole stretch, the same as a
    // waiter that arrives just then. One such look must not be enough.
    vi.useFakeTimers();
    try {
      let beat: () => void = () => {};
      const interval = vi.spyOn(globalThis, "setInterval").mockImplementationOnce(((
        callback: () => void,
      ) => {
        beat = callback;
        return 0;
      }) as unknown as typeof setInterval);
      let releaseLong: () => void = () => {};
      const long = slot(
        () =>
          new Promise<string>((resolve) => {
            releaseLong = () => resolve("long");
          }),
      );
      await Promise.resolve();
      await Promise.resolve();
      interval.mockRestore();
      // The holder's heartbeat has not run for twice the quiet limit.
      await vi.advanceTimersByTimeAsync(DIFF_BUILD_SILENT_AFTER_MS * 2);

      let ran = false;
      const next = slot(async () => {
        ran = true;
        return "ran";
      });
      await Promise.resolve();
      expect(ran).toBe(false);
      // The heartbeat catches up after the waiter's look, and keeps going.
      for (let look = 0; look < 10; look++) {
        beat();
        await vi.advanceTimersByTimeAsync(DIFF_BUILD_HEARTBEAT_MS);
      }
      expect(ran).toBe(false);

      releaseLong();
      expect(await long).toBe("long");
      expect(await next).toBe("ran");
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes over only after six quiet looks, when the heartbeat stays stopped", async () => {
    vi.useFakeTimers();
    try {
      const interval = vi
        .spyOn(globalThis, "setInterval")
        .mockImplementationOnce((() => 0) as unknown as typeof setInterval);
      void slot(() => new Promise<never>(() => {}));
      await Promise.resolve();
      await Promise.resolve();
      interval.mockRestore();
      await vi.advanceTimersByTimeAsync(DIFF_BUILD_SILENT_AFTER_MS * 2);

      let ran = false;
      const next = slot(async () => {
        ran = true;
        return "ran";
      });
      await vi.advanceTimersByTimeAsync(DIFF_BUILD_HEARTBEAT_MS * DIFF_BUILD_QUIET_LOOKS - 1);
      expect(ran).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await next).toBe("ran");
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes over from a holder whose heartbeat has stopped", async () => {
    // A request cancelled mid-build has its continuations and timers dropped
    // together: its slot is never released and its heartbeat goes quiet.
    vi.useFakeTimers();
    try {
      const interval = vi
        .spyOn(globalThis, "setInterval")
        .mockImplementationOnce((() => 0) as unknown as typeof setInterval);
      void slot(() => new Promise<never>(() => {}));
      await Promise.resolve();
      await Promise.resolve();
      interval.mockRestore();
      let ran = false;
      const next = slot(async () => {
        ran = true;
        return "ran";
      });

      await vi.advanceTimersByTimeAsync(DIFF_BUILD_SILENT_AFTER_MS - 1);
      expect(ran).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await next).toBe("ran");
      expect(await slot(async () => "after")).toBe("after");
    } finally {
      vi.useRealTimers();
    }
  });
});
