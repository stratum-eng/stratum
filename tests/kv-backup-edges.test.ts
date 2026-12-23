/**
 * SI-431: the KV identity dump and restore at their edges. Keys that change or
 * go while a backup lists them, a project whose workspaces can't be listed, a
 * value KV refuses as too large, malformed dumps, and restoring keys that
 * have since gone missing.
 */
import { describe, expect, it, vi } from "vitest";
import { exportKvIdentity, restoreKvIdentity } from "../src/storage/kv-backup";
import { getProjectById, getWorkspace, setProject, setWorkspace } from "../src/storage/state";
import type { ProjectEntry, WorkspaceEntry } from "../src/types";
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

type FakeKV = ReturnType<typeof makeFakeKV>;

const project = (id: string, slug: string, extra: Partial<ProjectEntry> = {}): ProjectEntry => ({
  id,
  name: slug,
  slug,
  namespace: "@owner",
  ownerId: "u1",
  ownerType: "user",
  remote: `https://acct.artifacts.cloudflare.net/git/@owner/${slug}.git`,
  createdAt: "2026-01-01T00:00:00.000Z",
  ...extra,
});

const workspace = (name: string, parent: string, branchName = name): WorkspaceEntry => ({
  name,
  remote: `https://acct.artifacts.cloudflare.net/git/@owner/${name}.git`,
  parent,
  branchName,
  createdAt: "2026-01-01T00:00:00.000Z",
});

function decode<T>(bytes: Uint8Array): T {
  return JSON.parse(new TextDecoder().decode(bytes)) as T;
}

/** A fake KV that runs `onList(prefix)` each time a prefix is listed, before answering. */
function withListHook(kv: FakeKV, onList: (prefix: string) => Promise<void> | void): FakeKV {
  const list = kv.list.bind(kv);
  return Object.assign(kv, {
    list: async (opts?: { prefix?: string }) => {
      await onList(opts?.prefix ?? "");
      return list(opts);
    },
  }) as FakeKV;
}

async function seed(kv: KVNamespace): Promise<void> {
  await setProject(kv, project("p1", "repo-a"), logger);
  await setProject(kv, project("p2", "repo-b"), logger);
  await setWorkspace(kv, "p1", workspace("ws-1", "p1"), logger);
  await setWorkspace(kv, "p1", workspace("ws-2", "p1"), logger);
  await setWorkspace(kv, "p2", workspace("ws-3", "p2"), logger);
}

describe("exportKvIdentity while keys change", () => {
  it("dumps what each key holds when it is read, and leaves out a key gone before then", async () => {
    const kv = makeFakeKV();
    await seed(kv);
    const list = kv.list.bind(kv);
    // Once the backup has listed p1's workspace names, and before it reads
    // them: one of them is deleted, p2's workspace moves to another branch, and
    // a project appears after the projects were listed.
    kv.list = (async (opts?: { prefix?: string }) => {
      const page = await list(opts);
      if (opts?.prefix === "workspace:p1:") {
        await kv.delete("workspace:p1:ws-2");
        await setWorkspace(kv, "p2", workspace("ws-3", "p2", "renamed"), logger);
        await setProject(kv, project("p3", "repo-late"), logger);
      }
      return page;
    }) as FakeKV["list"];
    const hooked = kv;

    const dump = await exportKvIdentity(hooked, logger);

    expect(dump.success).toBe(true);
    if (!dump.success) return;
    expect(dump.data.partial).toBe(false);
    expect(dump.data.projectCount).toBe(2);
    expect(
      decode<ProjectEntry[]>(dump.data.projects)
        .map((p) => p.id)
        .sort(),
    ).toEqual(["p1", "p2"]);
    const workspaces = decode<WorkspaceEntry[]>(dump.data.workspaces);
    expect(workspaces.map((w) => w.name).sort()).toEqual(["ws-1", "ws-3"]);
    expect(dump.data.workspaceCount).toBe(2);
    expect(workspaces.find((w) => w.name === "ws-3")?.branchName).toBe("renamed");
  });

  it("marks the dump partial when one project's workspaces can't be listed", async () => {
    const kv = makeFakeKV();
    await seed(kv);
    const hooked = withListHook(kv, (prefix) => {
      if (prefix === "workspace:p1:") throw new Error("KV list timed out");
    });

    const dump = await exportKvIdentity(hooked, logger);

    expect(dump.success).toBe(true);
    if (!dump.success) return;
    expect(dump.data.partial).toBe(true);
    expect(dump.data.projectCount).toBe(2);
    expect(decode<WorkspaceEntry[]>(dump.data.workspaces).map((w) => w.name)).toEqual(["ws-3"]);
    expect(logger.warn).toHaveBeenCalledWith("Skipping workspaces for a project during backup", {
      projectId: "p1",
    });
  });

  it("fails when the projects can't be listed", async () => {
    const hooked = withListHook(makeFakeKV(), () => {
      throw new Error("KV unavailable");
    });
    const dump = await exportKvIdentity(hooked, logger);
    expect(dump.success).toBe(false);
    if (dump.success) return;
    expect(dump.error.code).toBe("STORAGE_ERROR");
  });

  it("keeps a large value whole", async () => {
    const kv = makeFakeKV();
    const description = "x".repeat(200_000);
    await setProject(kv, project("p1", "big", { description } as Partial<ProjectEntry>), logger);
    const dump = await exportKvIdentity(kv, logger);
    expect(dump.success).toBe(true);
    if (!dump.success) return;
    const [entry] = decode<Array<ProjectEntry & { description?: string }>>(dump.data.projects);
    expect(entry?.description).toHaveLength(200_000);
  });
});

describe("restoreKvIdentity", () => {
  it("puts back keys deleted since the backup and leaves newer keys alone", async () => {
    const kv = makeFakeKV();
    await seed(kv);
    const dump = await exportKvIdentity(kv, logger);
    if (!dump.success) throw dump.error;
    const before = new Map(kv.store);

    kv.store.delete("project:@owner:repo-a");
    kv.store.delete("project-id:p1");
    kv.store.delete("workspace:p1:ws-2");
    await setProject(kv, project("p9", "made-after"), logger);

    const restored = await restoreKvIdentity(kv, dump.data.projects, dump.data.workspaces, logger);

    expect(restored).toEqual({ success: true, data: { projects: 2, workspaces: 3 } });
    for (const [key, value] of before) expect(kv.store.get(key)).toBe(value);
    expect(kv.store.has("project:@owner:made-after")).toBe(true);
    const byId = await getProjectById(kv, "p1", logger);
    expect(byId.success && byId.data?.slug).toBe("repo-a");
    const ws = await getWorkspace(kv, "p1", "ws-2", logger);
    expect(ws.success && ws.data?.branchName).toBe("ws-2");
  });

  it("restores into an empty namespace, the id index included", async () => {
    const source = makeFakeKV();
    await seed(source);
    const dump = await exportKvIdentity(source, logger);
    if (!dump.success) throw dump.error;

    const target = makeFakeKV();
    const restored = await restoreKvIdentity(
      target,
      dump.data.projects,
      dump.data.workspaces,
      logger,
    );
    expect(restored.success).toBe(true);
    expect(new Map(target.store)).toEqual(new Map(source.store));
  });

  it("stops at a value KV refuses as too large, reporting the failure", async () => {
    // KV's limit is 25 MiB a value; this fake's limit is 1 KiB to keep the test small.
    const limit = 1024;
    const kv = makeFakeKV();
    const put = kv.put.bind(kv);
    kv.put = (async (key: string, value: string, opts?: KVNamespacePutOptions) => {
      if (value.length > limit) throw new Error("Value length exceeds limit");
      return put(key, value, opts);
    }) as FakeKV["put"];
    const big = project("p-big", "big", {
      description: "y".repeat(limit),
    } as Partial<ProjectEntry>);
    const projects = new TextEncoder().encode(
      JSON.stringify([project("p1", "small"), big, project("p2", "after")]),
    );
    const workspaces = new TextEncoder().encode(JSON.stringify([workspace("ws-1", "p1")]));

    const restored = await restoreKvIdentity(kv, projects, workspaces, logger);

    expect(restored.success).toBe(false);
    if (restored.success) return;
    expect(restored.error.code).toBe("STORAGE_ERROR");
    expect(kv.store.has("project:@owner:small")).toBe(true);
    expect(kv.store.has("project:@owner:big")).toBe(false);
    // Nothing after the refused value is written.
    expect(kv.store.has("project:@owner:after")).toBe(false);
    expect(kv.store.has("workspace:p1:ws-1")).toBe(false);
  });

  it("refuses a workspace whose remote is not an Artifacts remote", async () => {
    const kv = makeFakeKV();
    const projects = new TextEncoder().encode(JSON.stringify([project("p1", "a")]));
    const workspaces = new TextEncoder().encode(
      JSON.stringify([{ ...workspace("ws-1", "p1"), remote: "https://evil.example.com/x.git" }]),
    );
    const restored = await restoreKvIdentity(kv, projects, workspaces, logger);
    expect(restored.success).toBe(false);
    if (restored.success) return;
    expect(restored.error.code).toBe("INVALID_REMOTE");
    expect(kv.store.has("workspace:p1:ws-1")).toBe(false);
  });

  it("fails on a dump that is not JSON, writing nothing", async () => {
    const kv = makeFakeKV();
    const restored = await restoreKvIdentity(
      kv,
      new TextEncoder().encode("[{"),
      new TextEncoder().encode("[]"),
      logger,
    );
    expect(restored.success).toBe(false);
    if (restored.success) return;
    expect(restored.error.code).toBe("STORAGE_ERROR");
    expect(kv.store.size).toBe(0);
  });

  it("fails on a dump whose entries are not objects", async () => {
    const kv = makeFakeKV();
    const restored = await restoreKvIdentity(
      kv,
      new TextEncoder().encode("[]"),
      new TextEncoder().encode("[null]"),
      logger,
    );
    expect(restored.success).toBe(false);
    if (restored.success) return;
    expect(restored.error.code).toBe("STORAGE_ERROR");
  });
});
