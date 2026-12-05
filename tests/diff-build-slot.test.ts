import { describe, expect, it, vi } from "vitest";
import { withDiffBuildSlot } from "../src/storage/git-ops";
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
    await Promise.resolve();
    await Promise.resolve();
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
});
