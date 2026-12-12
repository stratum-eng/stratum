import { describe, expect, it, vi } from "vitest";
import { runTtlSweep } from "../src/queue/ttl-sweep";
import type { Env } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { makeFakeKV } from "./helpers/fake-kv";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

const PROJECT = "proj-1";
const OLD = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();

function setup(
  changes: { workspace: string; status: string; projectId?: string | null }[],
  onKvDelete?: (raw: ReturnType<typeof makeSqliteD1>["raw"]) => void,
  artifactsDelete?: (name: string) => Promise<void>,
) {
  const { db, raw } = makeSqliteD1();
  changes.forEach((c, i) =>
    raw
      .prepare(
        "INSERT INTO changes (id, project, project_id, workspace, status) VALUES (?, '@acme/app', ?, ?, ?)",
      )
      .run(`chg_${i}`, c.projectId === undefined ? PROJECT : c.projectId, c.workspace, c.status),
  );
  const kv = makeFakeKV();
  if (onKvDelete) {
    const del = kv.delete.bind(kv);
    kv.delete = async (key: string) => {
      await del(key);
      onKvDelete(raw);
    };
  }
  const deleted: string[] = [];
  const env = {
    STATE: kv,
    DB: db,
    ARTIFACTS: {
      delete: async (name: string) => {
        if (artifactsDelete) await artifactsDelete(name);
        deleted.push(name);
      },
    },
  } as unknown as Env;
  const addWorkspace = (name: string, createdAt = OLD) =>
    kv.store.set(
      `workspace:${PROJECT}:${name}`,
      JSON.stringify({ name, remote: `https://x/${name}.git`, parent: PROJECT, createdAt }),
    );
  return { env, kv, deleted, addWorkspace };
}

describe("runTtlSweep", () => {
  it("keeps an old workspace whose change is still open, evaluating or accepted", async () => {
    const { env, kv, deleted, addWorkspace } = setup([
      { workspace: "ws-open", status: "open" },
      { workspace: "ws-eval", status: "evaluating" },
      { workspace: "ws-accepted", status: "accepted" },
    ]);
    for (const name of ["ws-open", "ws-eval", "ws-accepted"]) addWorkspace(name);

    expect(await runTtlSweep(env, logger)).toEqual({ deleted: 0 });
    expect(deleted).toEqual([]);
    expect(kv.store.size).toBe(3);
  });

  it("keeps it when the change row predates the project id column", async () => {
    const { env, deleted, addWorkspace } = setup([
      { workspace: "ws-legacy", status: "open", projectId: null },
    ]);
    addWorkspace("ws-legacy");
    expect(await runTtlSweep(env, logger)).toEqual({ deleted: 0 });
    expect(deleted).toEqual([]);
  });

  it("deletes an old workspace whose changes are all finished, or that has none", async () => {
    const { env, kv, deleted, addWorkspace } = setup([
      { workspace: "ws-merged", status: "merged" },
      { workspace: "ws-rejected", status: "rejected" },
      // Same name in another project does not hold this one back.
      { workspace: "ws-none", status: "open", projectId: "other-project" },
    ]);
    for (const name of ["ws-merged", "ws-rejected", "ws-none"]) addWorkspace(name);

    expect(await runTtlSweep(env, logger)).toEqual({ deleted: 3 });
    expect(deleted.sort()).toEqual(["ws-merged", "ws-none", "ws-rejected"]);
    expect(kv.store.size).toBe(0);
  });

  it("keeps the workspace when a change is opened between the check and the delete", async () => {
    const { env, kv, deleted, addWorkspace } = setup([], (raw) =>
      raw
        .prepare(
          "INSERT INTO changes (id, project, project_id, workspace, status) VALUES ('chg_late', '@acme/app', ?, 'ws-race', 'open')",
        )
        .run(PROJECT),
    );
    addWorkspace("ws-race");

    expect(await runTtlSweep(env, logger)).toEqual({ deleted: 0 });
    expect(deleted).toEqual([]);
    expect(kv.store.has(`workspace:${PROJECT}:ws-race`)).toBe(true);
  });

  it("keeps the entry when the repository cannot be deleted, so the next sweep retries", async () => {
    const { env, kv, addWorkspace } = setup([], undefined, async () => {
      throw new Error("internal error");
    });
    addWorkspace("ws-stuck");
    expect(await runTtlSweep(env, logger)).toEqual({ deleted: 0 });
    expect(kv.store.has(`workspace:${PROJECT}:ws-stuck`)).toBe(true);
  });

  it("puts the entry back when the second check fails", async () => {
    const { env, kv, deleted, addWorkspace } = setup([], (raw) =>
      raw.exec("ALTER TABLE changes RENAME TO changes_gone"),
    );
    addWorkspace("ws-d1-down");
    expect(await runTtlSweep(env, logger)).toEqual({ deleted: 0 });
    expect(deleted).toEqual([]);
    expect(kv.store.has(`workspace:${PROJECT}:ws-d1-down`)).toBe(true);
  });

  it("counts a repository that is already gone as deleted", async () => {
    const { env, kv, addWorkspace } = setup([], undefined, async () => {
      throw new Error("Repository not found");
    });
    addWorkspace("ws-gone");
    expect(await runTtlSweep(env, logger)).toEqual({ deleted: 1 });
    expect(kv.store.size).toBe(0);
  });

  it("leaves a workspace younger than thirty days alone", async () => {
    const { env, deleted, addWorkspace } = setup([]);
    addWorkspace("ws-new", new Date().toISOString());
    expect(await runTtlSweep(env, logger)).toEqual({ deleted: 0 });
    expect(deleted).toEqual([]);
  });
});
