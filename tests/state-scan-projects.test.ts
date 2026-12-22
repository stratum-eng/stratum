/**
 * SI-353: scanProjectsByNamespace reads a namespace's projects a page of key
 * names at a time and stops reading entries once it has as many as it wants.
 */
import { describe, expect, it } from "vitest";
import { scanProjectsByNamespace } from "../src/storage/state";
import type { ProjectEntry } from "../src/types";
import { createLogger } from "../src/utils/logger";

const logger = createLogger({ level: "error" });

function entry(i: number, ownerId = "usr_a"): ProjectEntry {
  return {
    id: `prj_${i}`,
    name: `p${i}`,
    slug: `p${String(i).padStart(2, "0")}`,
    namespace: "@a",
    ownerId,
    ownerType: "user",
    remote: "https://internal/x.git",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

/** A KV whose list returns `pageSize` keys a page, in key order, and counts gets. */
function pagedKV(entries: Record<string, string>, pageSize: number) {
  const names = Object.keys(entries).sort();
  const gets: string[] = [];
  const lists: (string | undefined)[] = [];
  const kv = {
    get: async (key: string) => {
      gets.push(key);
      return entries[key] ?? null;
    },
    list: async (opts: { prefix: string; cursor?: string }) => {
      lists.push(opts.cursor);
      const matching = names.filter((name) => name.startsWith(opts.prefix));
      const start = opts.cursor ? Number(opts.cursor) : 0;
      const keys = matching.slice(start, start + pageSize).map((name) => ({ name }));
      const end = start + pageSize >= matching.length;
      return { keys, list_complete: end, cursor: end ? undefined : String(start + pageSize) };
    },
  } as unknown as KVNamespace;
  return { kv, gets, lists };
}

function store(projects: ProjectEntry[]): Record<string, string> {
  return Object.fromEntries(
    projects.map((p) => [`project:${p.namespace}:${p.slug}`, JSON.stringify(p)]),
  );
}

describe("scanProjectsByNamespace", () => {
  it("stops reading once it has what it wants, across pages", async () => {
    const { kv, gets, lists } = pagedKV(store(Array.from({ length: 12 }, (_, i) => entry(i))), 4);
    const result = await scanProjectsByNamespace(kv, "@a", logger, { want: 6 });
    if (!result.success) throw result.error;
    expect(result.data.projects.map((p) => p.id)).toEqual(
      [0, 1, 2, 3, 4, 5].map((i) => `prj_${i}`),
    );
    expect(result.data.complete).toBe(false);
    expect(gets).toHaveLength(6);
    expect(lists).toEqual([undefined, "4"]);
  });

  it("reads past projects it doesn't keep, and is complete when the namespace runs out", async () => {
    const projects = [entry(0), entry(1, "usr_b"), entry(2), entry(3, "usr_b"), entry(4)];
    const { kv, gets } = pagedKV(store(projects), 2);
    const result = await scanProjectsByNamespace(kv, "@a", logger, {
      want: 10,
      keep: (p) => p.ownerId === "usr_a",
    });
    if (!result.success) throw result.error;
    expect(result.data.projects.map((p) => p.id)).toEqual(["prj_0", "prj_2", "prj_4"]);
    expect(result.data.complete).toBe(true);
    expect(gets).toHaveLength(5);
  });

  it("is not complete when it has exactly what it wants and more keys are left", async () => {
    const { kv } = pagedKV(store(Array.from({ length: 4 }, (_, i) => entry(i))), 2);
    const result = await scanProjectsByNamespace(kv, "@a", logger, { want: 2 });
    if (!result.success) throw result.error;
    expect(result.data).toMatchObject({ complete: false });
    expect(result.data.projects).toHaveLength(2);
  });

  it("skips entries that are gone or don't parse, and wants nothing for zero", async () => {
    const entries = store([entry(0)]);
    entries["project:@a:broken"] = "{not json";
    const { kv, gets } = pagedKV(entries, 10);
    const none = await scanProjectsByNamespace(kv, "@a", logger, { want: 0 });
    if (!none.success) throw none.error;
    expect(none.data.projects).toEqual([]);
    expect(gets).toHaveLength(0);
    const some = await scanProjectsByNamespace(kv, "@a", logger, { want: 5 });
    if (!some.success) throw some.error;
    expect(some.data.projects.map((p) => p.id)).toEqual(["prj_0"]);
  });

  it("returns a storage error when listing fails", async () => {
    const kv = {
      list: async () => {
        throw new Error("KV down");
      },
    } as unknown as KVNamespace;
    const result = await scanProjectsByNamespace(kv, "@a", logger, { want: 1 });
    expect(result.success).toBe(false);
  });
});
