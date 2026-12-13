import { describe, expect, it, vi } from "vitest";
import { runTtlSweep } from "../src/queue/ttl-sweep";
import { isWorkspaceDeleting, markWorkspaceDeleting } from "../src/storage/workspace-deletions";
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
  return { env, kv, deleted, addWorkspace, raw, db };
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

  describe("deletion mark (SI-147)", () => {
    const key = (name: string) => `workspace:${PROJECT}:${name}`;
    const marks = (raw: ReturnType<typeof makeSqliteD1>["raw"]) =>
      raw.prepare("SELECT workspace_key FROM workspace_deletions").all() as {
        workspace_key: string;
      }[];

    it("marks the workspace before its entry goes, and a change opened after the last check sees it", async () => {
      let markedAtKvDelete = false;
      let seenByLateChange = false;
      const holder: { db?: D1Database } = {};
      const { env, deleted, addWorkspace, raw, db } = setup(
        [],
        (r) => {
          markedAtKvDelete = marks(r).some((m) => m.workspace_key === key("ws-late"));
        },
        async () => {
          // A change written now, after the sweep's second check, is the case
          // the KV re-read can miss; the mark is what it must find.
          if (holder.db)
            seenByLateChange = await isWorkspaceDeleting(holder.db, key("ws-late"), OLD);
        },
      );
      holder.db = db;
      addWorkspace("ws-late");

      expect(await runTtlSweep(env, logger)).toEqual({ deleted: 1 });
      expect(deleted).toEqual(["ws-late"]);
      expect(markedAtKvDelete).toBe(true);
      expect(seenByLateChange).toBe(true);
      expect(marks(raw)).toEqual([{ workspace_key: key("ws-late") }]);
    });

    it("clears the mark when a change opened during the sweep keeps the workspace", async () => {
      const { env, kv, addWorkspace, raw } = setup([], (r) =>
        r
          .prepare(
            "INSERT INTO changes (id, project, project_id, workspace, status) VALUES ('chg_late', '@acme/app', ?, 'ws-race', 'open')",
          )
          .run(PROJECT),
      );
      addWorkspace("ws-race");
      expect(await runTtlSweep(env, logger)).toEqual({ deleted: 0 });
      expect(kv.store.has(key("ws-race"))).toBe(true);
      expect(marks(raw)).toEqual([]);
    });

    it("leaves another delete's mark when it keeps the workspace", async () => {
      // A workspace delete running at the same time keeps its own mark, so a
      // change opened during it is still caught.
      const { env, addWorkspace, raw, db } = setup([], (r) =>
        r
          .prepare(
            "INSERT INTO changes (id, project, project_id, workspace, status) VALUES ('chg_late', '@acme/app', ?, 'ws-both', 'open')",
          )
          .run(PROJECT),
      );
      addWorkspace("ws-both");
      await markWorkspaceDeleting(db, key("ws-both"), OLD);
      expect(await runTtlSweep(env, logger)).toEqual({ deleted: 0 });
      expect(marks(raw)).toEqual([{ workspace_key: key("ws-both") }]);
      expect(await isWorkspaceDeleting(db, key("ws-both"), OLD)).toBe(true);
    });

    it("clears the mark when the repository can't be deleted", async () => {
      const { env, kv, addWorkspace, raw } = setup([], undefined, async () => {
        throw new Error("internal error");
      });
      addWorkspace("ws-stuck");
      expect(await runTtlSweep(env, logger)).toEqual({ deleted: 0 });
      expect(kv.store.has(key("ws-stuck"))).toBe(true);
      expect(marks(raw)).toEqual([]);
    });

    it("clears the mark when the entry can't be removed", async () => {
      const { env, kv, deleted, addWorkspace, raw } = setup([]);
      kv.delete = async () => {
        throw new Error("KV unavailable");
      };
      addWorkspace("ws-kv-down");
      expect(await runTtlSweep(env, logger)).toEqual({ deleted: 0 });
      expect(deleted).toEqual([]);
      expect(kv.store.has(key("ws-kv-down"))).toBe(true);
      expect(marks(raw)).toEqual([]);
    });

    it("keeps the workspace, entry and repository when the mark can't be written", async () => {
      const { env, kv, deleted, addWorkspace, raw } = setup([]);
      raw.exec("DROP TABLE workspace_deletions");
      addWorkspace("ws-no-mark");
      expect(await runTtlSweep(env, logger)).toEqual({ deleted: 0 });
      expect(deleted).toEqual([]);
      expect(kv.store.has(key("ws-no-mark"))).toBe(true);
    });

    it("purges marks older than a day and keeps recent ones", async () => {
      const { env, raw, db } = setup([]);
      const now = Date.now();
      await markWorkspaceDeleting(db, key("old"), OLD, new Date(now - 2 * 24 * 60 * 60 * 1000));
      await markWorkspaceDeleting(db, key("recent"), OLD, new Date(now - 60 * 60 * 1000));
      await runTtlSweep(env, logger);
      expect(marks(raw)).toEqual([{ workspace_key: key("recent") }]);
    });
  });

  it("leaves a workspace younger than thirty days alone", async () => {
    const { env, deleted, addWorkspace } = setup([]);
    addWorkspace("ws-new", new Date().toISOString());
    expect(await runTtlSweep(env, logger)).toEqual({ deleted: 0 });
    expect(deleted).toEqual([]);
  });
});
