import { describe, expect, it, vi } from "vitest";
import {
  MAX_TIP_READS,
  type TipDateStore,
  type TipDates,
  kvTipDateStore,
  nativeTipDateReader,
  orderBranchesByRecency,
  sortByTipDate,
} from "../src/storage/branch-recency";
import type { ArtifactsNamespace } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

const REMOTE = "https://acct.artifacts.cloudflare.net/git/ns/proj-repo.git";

function memoryStore(initial: TipDates = {}) {
  let saved: TipDates = { ...initial };
  const puts: TipDates[] = [];
  const store: TipDateStore = {
    get: async () => ({ ...saved }),
    put: async (dates) => {
      puts.push(dates);
      saved = { ...dates };
    },
  };
  return { store, puts, saved: () => saved };
}

const b = (name: string, oid: string) => ({ name, oid });

describe("sortByTipDate", () => {
  it("puts the newest commit first and undated branches last, by name", () => {
    const branches = [b("alpha", "o1"), b("beta", "o2"), b("main", "o3"), b("zeta", "o4")];
    const sorted = sortByTipDate(branches, { o1: 100, o2: 300, o3: 200 });
    expect(sorted.map((x) => x.name)).toEqual(["beta", "main", "alpha", "zeta"]);
  });

  it("breaks ties by name so the menu is stable", () => {
    const sorted = sortByTipDate([b("b", "x"), b("a", "y")], { x: 5, y: 5 });
    expect(sorted.map((x) => x.name)).toEqual(["a", "b"]);
  });

  it("keeps name order when no dates are known", () => {
    const sorted = sortByTipDate([b("b", "x"), b("a", "y")], {});
    expect(sorted.map((x) => x.name)).toEqual(["a", "b"]);
  });
});

describe("orderBranchesByRecency", () => {
  it("reads only tips it has not seen, then stores them through waitUntil", async () => {
    const { store, puts } = memoryStore({ o1: 100 });
    const read = vi.fn(async (oids: string[]) =>
      Object.fromEntries(oids.map((oid) => [oid, oid === "o2" ? 500 : 50])),
    );
    const waited: Promise<unknown>[] = [];
    const ordered = await orderBranchesByRecency(
      [b("a", "o1"), b("b", "o2"), b("c", "o3")],
      store,
      read,
      (p) => waited.push(p),
    );
    expect(read).toHaveBeenCalledWith(["o2", "o3"]);
    expect(ordered.map((x) => x.name)).toEqual(["b", "a", "c"]);
    expect(waited).toHaveLength(1);
    await Promise.all(waited);
    expect(puts).toEqual([{ o1: 100, o2: 500, o3: 50 }]);
  });

  it("costs no reads and no write when every tip is already dated", async () => {
    const { store, puts } = memoryStore({ o1: 1, o2: 2 });
    const read = vi.fn(async () => ({}));
    const ordered = await orderBranchesByRecency([b("a", "o1"), b("b", "o2")], store, read);
    expect(read).toHaveBeenCalledWith([]);
    expect(puts).toHaveLength(0);
    expect(ordered.map((x) => x.name)).toEqual(["b", "a"]);
  });

  it("drops dates for tips no longer advertised", async () => {
    const { store, puts } = memoryStore({ o1: 1, gone: 9 });
    await orderBranchesByRecency([b("a", "o1"), b("b", "o1")], store, async () => ({}));
    expect(puts).toEqual([{ o1: 1 }]);
  });

  it(`reads more than ${MAX_TIP_READS} unseen tips after the response, keeping name order until then`, async () => {
    const { store, puts } = memoryStore();
    // Name order puts the newest branch last: a partial read would leave it out.
    const branches = Array.from({ length: 50 }, (_, i) =>
      b(`br-${String(i).padStart(2, "0")}`, `oid-${i}`),
    );
    const read = vi.fn(async (oids: string[]) =>
      Object.fromEntries(oids.map((o) => [o, Number(o.slice(4))])),
    );
    const waited: Promise<unknown>[] = [];
    const first = await orderBranchesByRecency(branches, store, read, (p) => waited.push(p));
    expect(first).toBe(branches);
    await Promise.all(waited);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.[0]).toHaveLength(50);
    expect(Object.keys(puts[0] ?? {})).toHaveLength(50);

    // The next view is fully dated: the newest branch leads.
    const second = await orderBranchesByRecency(branches, store, read);
    expect(second[0]?.name).toBe("br-49");
    expect(read).toHaveBeenLastCalledWith([]);
  });

  it(`reads nothing past ${MAX_TIP_READS} unseen tips when there is no waitUntil`, async () => {
    const { store } = memoryStore();
    const branches = Array.from({ length: 30 }, (_, i) => b(`br-${i}`, `oid-${i}`));
    const read = vi.fn(async () => ({}));
    expect(await orderBranchesByRecency(branches, store, read)).toBe(branches);
    expect(read).not.toHaveBeenCalled();
  });

  it("keeps name order when a tip could not be read, and stores what was", async () => {
    const { store, puts } = memoryStore({ o1: 100 });
    const branches = [b("a", "o1"), b("b", "o2"), b("c", "o3")];
    const read = vi.fn(async () => ({ o3: 900 }));
    const ordered = await orderBranchesByRecency(branches, store, read);
    expect(ordered).toBe(branches);
    expect(puts).toEqual([{ o1: 100, o3: 900 }]);
  });

  it("keeps name order, reading nothing, when the stored dates cannot be read", async () => {
    const read = vi.fn(async () => ({}));
    const put = vi.fn(async () => {});
    const branches = [b("b", "o2"), b("a", "o1")];
    const ordered = await orderBranchesByRecency(branches, { get: async () => null, put }, read);
    expect(ordered).toBe(branches);
    expect(read).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it("leaves a single branch alone without touching the store", async () => {
    const get = vi.fn(async () => ({}));
    const one = [b("main", "o1")];
    const ordered = await orderBranchesByRecency(one, { get, put: vi.fn() }, vi.fn());
    expect(ordered).toBe(one);
    expect(get).not.toHaveBeenCalled();
  });
});

describe("kvTipDateStore", () => {
  it("round-trips dates and ignores values that are not numbers", async () => {
    const kv = makeFakeKV();
    const store = kvTipDateStore(kv, "proj-1", logger);
    expect(await store.get()).toEqual({});
    await store.put({ abc: 123 });
    expect(await store.get()).toEqual({ abc: 123 });
    const [key] = [...kv.store.keys()];
    expect(key).toBe("branch_tip_dates:v1:proj-1");
    kv.store.set(key as string, JSON.stringify({ abc: "nope", def: 7 }));
    expect(await store.get()).toEqual({ def: 7 });
  });

  it("reads a corrupt entry as a miss, so the next write replaces it", async () => {
    const kv = makeFakeKV();
    kv.store.set("branch_tip_dates:v1:proj-1", "{not json");
    expect(await kvTipDateStore(kv, "proj-1", logger).get()).toEqual({});
  });

  it("reads a KV failure as unreadable", async () => {
    const kv = makeFakeKV();
    kv.get = vi.fn(async () => {
      throw new Error("kv down");
    }) as never;
    expect(await kvTipDateStore(kv, "proj-1", logger).get()).toBeNull();
  });

  it("keeps projects apart", async () => {
    const kv = makeFakeKV();
    await kvTipDateStore(kv, "proj-1", logger).put({ abc: 1 });
    expect(await kvTipDateStore(kv, "proj-2", logger).get()).toEqual({});
  });
});

describe("nativeTipDateReader", () => {
  function fakeArtifacts(dates: Record<string, number>, opts: { failGet?: boolean } = {}) {
    const reads: string[] = [];
    const artifacts = {
      get: vi.fn(async () => {
        if (opts.failGet) throw new Error("binding down");
        return {
          info: async () => ({ name: "proj-repo", remote: REMOTE, defaultBranch: "main" }),
          readCommit: async (hash: string) => {
            reads.push(hash);
            if (hash === "boom") throw new Error("read failed");
            const at = dates[hash];
            return at === undefined ? null : { hash, committedAt: at };
          },
        };
      }),
    } as unknown as ArtifactsNamespace;
    return { artifacts, reads };
  }

  it("returns each readable tip's commit time and skips the rest", async () => {
    const { artifacts, reads } = fakeArtifacts({ a: 10, b: 20 });
    const read = nativeTipDateReader(artifacts, REMOTE, logger);
    expect(await read(["a", "b", "missing", "boom"])).toEqual({ a: 10, b: 20 });
    expect(reads.sort()).toEqual(["a", "b", "boom", "missing"]);
  });

  it("returns nothing when the binding fails", async () => {
    const { artifacts } = fakeArtifacts({ a: 10 }, { failGet: true });
    expect(await nativeTipDateReader(artifacts, REMOTE, logger)(["a"])).toEqual({});
  });

  it("does not open the repo for an empty list", async () => {
    const { artifacts } = fakeArtifacts({});
    expect(await nativeTipDateReader(artifacts, REMOTE, logger)([])).toEqual({});
    expect(artifacts.get).not.toHaveBeenCalled();
  });
});
