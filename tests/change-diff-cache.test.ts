import { describe, expect, it, vi } from "vitest";
import {
  CHANGE_DIFF_CACHE_MAX_BYTES,
  type ChangeDiffEntry,
  claimChangeDiffRefresh,
  claimChangeDiffRefreshFor,
  readChangeDiffCache,
  releaseChangeDiffRefresh,
  writeChangeDiffCache,
} from "../src/storage/change-diff-cache";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";

// The change page's diff, cached by workspace tip (Stratum issue #19).

const logger: Logger = {
  trace: vi.fn(),
  fatal: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: () => logger,
};

const ENTRY: ChangeDiffEntry = {
  diff: "diff --git a/x b/x\n",
  workspaceOid: "ws1",
  baseOid: "main1",
  mergeBaseOid: "fork1",
  behindBy: 2,
  commits: [{ oid: "ws1", subject: "Fix", authorName: "A", authoredAt: "2026-01-01T00:00:00Z" }],
};

describe("change diff cache", () => {
  it("reads back what was written, by project, branch and workspace tip", async () => {
    const kv = makeFakeKV();
    expect(await writeChangeDiffCache(kv, "prj_1", "main", ENTRY, logger)).toBe(true);

    expect(await readChangeDiffCache(kv, "prj_1", "main", "ws1", logger)).toEqual(ENTRY);
    expect(await readChangeDiffCache(kv, "prj_1", "main", "ws2", logger)).toBeNull();
    expect(await readChangeDiffCache(kv, "prj_2", "main", "ws1", logger)).toBeNull();
    expect(await readChangeDiffCache(kv, "prj_1", "trunk", "ws1", logger)).toBeNull();
  });

  it("does not serve an entry stored under another tip's key", async () => {
    const kv = makeFakeKV();
    await writeChangeDiffCache(kv, "prj_1", "main", ENTRY, logger);
    const [key] = [...kv.store.keys()];
    if (key === undefined) throw new Error("nothing stored");
    kv.store.set(key.replace(/ws1$/, "ws9"), kv.store.get(key) ?? "");

    expect(await readChangeDiffCache(kv, "prj_1", "main", "ws9", logger)).toBeNull();
  });

  it("treats corrupt, malformed and other-version entries as misses", async () => {
    const kv = makeFakeKV();
    await writeChangeDiffCache(kv, "prj_1", "main", ENTRY, logger);
    const [key] = [...kv.store.keys()];
    if (key === undefined) throw new Error("nothing stored");

    kv.store.set(key, "{not json");
    expect(await readChangeDiffCache(kv, "prj_1", "main", "ws1", logger)).toBeNull();
    kv.store.set(key, JSON.stringify({ ...ENTRY, v: 1, behindBy: "2" }));
    expect(await readChangeDiffCache(kv, "prj_1", "main", "ws1", logger)).toBeNull();
    kv.store.set(key, JSON.stringify({ ...ENTRY, v: 99 }));
    expect(await readChangeDiffCache(kv, "prj_1", "main", "ws1", logger)).toBeNull();
    kv.store.set(key, JSON.stringify({ ...ENTRY, v: 1, commits: [{ oid: "x" }] }));
    expect(await readChangeDiffCache(kv, "prj_1", "main", "ws1", logger)).toBeNull();
  });

  it("skips an entry over the size cap", async () => {
    const kv = makeFakeKV();
    const huge = { ...ENTRY, diff: "x".repeat(CHANGE_DIFF_CACHE_MAX_BYTES) };
    expect(await writeChangeDiffCache(kv, "prj_1", "main", huge, logger)).toBe(false);
    expect(kv.store.size).toBe(0);
  });

  it("rejects a diff over the cap without serializing it", async () => {
    const kv = makeFakeKV();
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      const huge = { ...ENTRY, diff: "x".repeat(CHANGE_DIFF_CACHE_MAX_BYTES + 1) };
      expect(await writeChangeDiffCache(kv, "prj_1", "main", huge, logger)).toBe(false);
      expect(stringify).not.toHaveBeenCalled();
    } finally {
      stringify.mockRestore();
    }
  });

  it("measures multi-byte text by its encoded size near the cap", async () => {
    const kv = makeFakeKV();
    // Under the cap in UTF-16 units, over it in UTF-8 bytes.
    const wide = { ...ENTRY, diff: "é".repeat(Math.ceil(CHANGE_DIFF_CACHE_MAX_BYTES * 0.6)) };
    expect(await writeChangeDiffCache(kv, "prj_1", "main", wide, logger)).toBe(false);
    const fits = { ...ENTRY, diff: "é".repeat(Math.floor(CHANGE_DIFF_CACHE_MAX_BYTES * 0.4)) };
    expect(await writeChangeDiffCache(kv, "prj_1", "main", fits, logger)).toBe(true);
  });

  it("removes the tip's older entry when its replacement is over the cap", async () => {
    // A force-push can move the fork point and grow the diff past the cap; the
    // older entry would otherwise be served as stale until it expired.
    const kv = makeFakeKV();
    await writeChangeDiffCache(kv, "prj_1", "main", ENTRY, logger);
    const huge = { ...ENTRY, baseOid: "main9", diff: "x".repeat(CHANGE_DIFF_CACHE_MAX_BYTES) };

    expect(await writeChangeDiffCache(kv, "prj_1", "main", huge, logger)).toBe(false);

    expect(await readChangeDiffCache(kv, "prj_1", "main", ENTRY.workspaceOid, logger)).toBeNull();
  });

  it("turns KV failures into a miss and a failed write, never a throw", async () => {
    const kv = makeFakeKV();
    kv.get = vi.fn(async () => {
      throw new Error("kv down");
    }) as unknown as typeof kv.get;
    kv.put = vi.fn(async () => {
      throw new Error("kv down");
    }) as unknown as typeof kv.put;

    expect(await readChangeDiffCache(kv, "prj_1", "main", "ws1", logger)).toBeNull();
    expect(await writeChangeDiffCache(kv, "prj_1", "main", ENTRY, logger)).toBe(false);
    expect(await claimChangeDiffRefresh(kv, "prj_1", "main", "ws-kv-down", logger)).toBe(false);
  });

  it("hands out one refresh claim per tip at a time", async () => {
    const kv = makeFakeKV();
    expect(await claimChangeDiffRefresh(kv, "prj_1", "main", "ws1", logger)).toBe(true);
    expect(await claimChangeDiffRefresh(kv, "prj_1", "main", "ws1", logger)).toBe(false);
    expect(await claimChangeDiffRefresh(kv, "prj_1", "main", "ws2", logger)).toBe(true);
  });

  it("gives a claim back, so the next request can claim at once (SI-152)", async () => {
    const kv = makeFakeKV();
    const claim = await claimChangeDiffRefreshFor(kv, "prj_1", "main", "ws1", logger);
    expect(claim).not.toBeNull();
    if (claim) await releaseChangeDiffRefresh(kv, claim, logger);
    expect(await claimChangeDiffRefresh(kv, "prj_1", "main", "ws1", logger)).toBe(true);
  });

  it("leaves another request's claim when it gives its own back late (SI-152)", async () => {
    const kv = makeFakeKV();
    const other = makeFakeKV();
    const claim = await claimChangeDiffRefreshFor(kv, "prj_1", "main", "ws1", logger);
    if (!claim) throw new Error("expected a claim");
    // This claim lapsed and another isolate claimed the same tip.
    kv.store.delete(claim.key);
    expect(await claimChangeDiffRefresh(other, "prj_1", "main", "ws1", logger)).toBe(true);
    for (const [k, v] of other.store) kv.store.set(k, v);
    await releaseChangeDiffRefresh(kv, claim, logger);
    expect(kv.store.has(claim.key)).toBe(true);
    expect(kv.store.get(claim.key)).not.toBe(claim.token);
  });

  it("respects a claim another isolate holds in KV", async () => {
    const kv = makeFakeKV();
    const other = makeFakeKV();
    expect(await claimChangeDiffRefresh(other, "prj_1", "main", "ws1", logger)).toBe(true);
    // Same store, different binding object: no local claim, only the KV one.
    for (const [k, v] of other.store) kv.store.set(k, v);
    expect(await claimChangeDiffRefresh(kv, "prj_1", "main", "ws1", logger)).toBe(false);
  });

  it("leaves a newer claim alone when a slow failed attempt gives its own back", async () => {
    // A KV call can outlive the 60-second local claim; a later attempt then
    // claims, and the slow one's cleanup must not remove that claim.
    vi.useFakeTimers();
    try {
      let failFirst: (error: Error) => void = () => {};
      const kv = makeFakeKV();
      let calls = 0;
      kv.get = vi.fn(async () => {
        calls++;
        if (calls === 1) {
          return new Promise<null>((_resolve, reject) => {
            failFirst = reject;
          });
        }
        return null;
      }) as unknown as typeof kv.get;
      kv.put = vi.fn(async () => {}) as unknown as typeof kv.put;

      const slow = claimChangeDiffRefresh(kv, "prj_1", "main", "ws-slow", logger);
      await vi.advanceTimersByTimeAsync(61_000);
      expect(await claimChangeDiffRefresh(kv, "prj_1", "main", "ws-slow", logger)).toBe(true);
      failFirst(new Error("kv timed out"));
      expect(await slow).toBe(false);

      expect(await claimChangeDiffRefresh(kv, "prj_1", "main", "ws-slow", logger)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("claims as soon as another isolate's claim lapses", async () => {
    // A failed KV claim must not leave a local one behind for a minute.
    const kv = makeFakeKV();
    const other = makeFakeKV();
    await claimChangeDiffRefresh(other, "prj_1", "main", "ws1", logger);
    for (const [k, v] of other.store) kv.store.set(k, v);
    expect(await claimChangeDiffRefresh(kv, "prj_1", "main", "ws1", logger)).toBe(false);

    for (const k of other.store.keys()) kv.store.delete(k);

    expect(await claimChangeDiffRefresh(kv, "prj_1", "main", "ws1", logger)).toBe(true);
  });
});
