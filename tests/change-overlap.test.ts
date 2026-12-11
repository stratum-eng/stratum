import { beforeEach, describe, expect, it } from "vitest";
import {
  MAX_RECORDED_PATHS,
  findOverlappingChanges,
  recordChangedPaths,
} from "../src/storage/change-overlap";
import { overlapLine, toChangeRowView } from "../src/ui/change-list-view";
import { createLogger } from "../src/utils/logger";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

/**
 * Open changes that edit the same files (SI-59), against the real schema:
 * what an evaluation records, which changes count as overlapping, and the
 * line the Changes list shows.
 */
const logger = createLogger({ path: "test" });
const PROJECT = "proj-1";

let db: D1Database;
let raw: ReturnType<typeof makeSqliteD1>["raw"];

function addChange(change: {
  id: string;
  status?: string;
  title?: string;
  projectId?: string;
  prState?: string;
  createdAt?: string;
}): void {
  raw
    .prepare(
      `INSERT INTO changes (id, project, project_id, workspace, title, status, created_at, github_pr_state)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      change.id,
      "web",
      change.projectId ?? PROJECT,
      `ws-${change.id}`,
      change.title ?? null,
      change.status ?? "accepted",
      change.createdAt ?? "2026-12-11T10:00:00.000Z",
      change.prState ?? null,
    );
}

async function touch(changeId: string, paths: string[], projectId = PROJECT): Promise<void> {
  await recordChangedPaths(db, logger, { changeId, projectId, paths });
}

beforeEach(() => {
  ({ db, raw } = makeSqliteD1());
});

describe("recordChangedPaths", () => {
  function pathsOf(changeId: string): string[] {
    return (
      raw
        .prepare("SELECT path FROM change_paths WHERE change_id = ? ORDER BY path")
        .all(changeId) as Array<{ path: string }>
    ).map((row) => row.path);
  }

  it("keeps each path once and replaces an earlier evaluation's set", async () => {
    addChange({ id: "a" });
    await touch("a", ["src/b.ts", "src/a.ts", "src/b.ts"]);
    expect(pathsOf("a")).toEqual(["src/a.ts", "src/b.ts"]);
    await touch("a", ["src/c.ts", "src/a.ts"]);
    expect(pathsOf("a")).toEqual(["src/a.ts", "src/c.ts"]);
    await touch("a", []);
    expect(pathsOf("a")).toEqual([]);
  });

  it("keeps at most the cap, across many insert statements", async () => {
    addChange({ id: "a" });
    const many = Array.from(
      { length: MAX_RECORDED_PATHS + 5 },
      (_, i) => `f/${String(i).padStart(5, "0")}.ts`,
    );
    await touch("a", many);
    const kept = pathsOf("a");
    expect(kept).toHaveLength(MAX_RECORDED_PATHS);
    expect(kept).toEqual(many.slice(0, MAX_RECORDED_PATHS));
  });
});

describe("findOverlappingChanges", () => {
  it("shows two open changes that edit the same file to each other", async () => {
    addChange({ id: "a", title: "Fix login" });
    addChange({ id: "b", title: "Rework sessions", createdAt: "2026-12-11T11:00:00.000Z" });
    await touch("a", ["src/auth.ts", "src/a-only.ts"]);
    await touch("b", ["src/auth.ts", "src/b-only.ts"]);

    const overlaps = await findOverlappingChanges(db, logger, ["a", "b"]);
    expect(overlaps.get("a")).toEqual([
      {
        changeId: "b",
        title: "Rework sessions",
        workspace: "ws-b",
        status: "accepted",
        paths: ["src/auth.ts"],
        sharedPathCount: 1,
      },
    ]);
    expect(overlaps.get("b")?.map((overlap) => overlap.changeId)).toEqual(["a"]);
  });

  it("leaves out changes that share no file", async () => {
    addChange({ id: "a" });
    addChange({ id: "b" });
    await touch("a", ["src/a.ts"]);
    await touch("b", ["src/b.ts"]);
    expect((await findOverlappingChanges(db, logger, ["a"])).get("a")).toBeUndefined();
  });

  it("ignores merged and closed changes, on either side", async () => {
    addChange({ id: "open" });
    addChange({ id: "merged", status: "merged" });
    addChange({ id: "rejected", status: "rejected" });
    addChange({ id: "pr-closed", status: "promoted", prState: "closed" });
    addChange({ id: "pr-merged", status: "promoted", prState: "merged" });
    for (const id of ["open", "merged", "rejected", "pr-closed", "pr-merged"]) {
      await touch(id, ["src/shared.ts"]);
    }
    const overlaps = await findOverlappingChanges(db, logger, ["open", "merged"]);
    expect(overlaps.get("open")).toBeUndefined();
    expect(overlaps.get("merged")).toBeUndefined();
  });

  it("counts a promoted change whose pull request is still open as open", async () => {
    addChange({ id: "a" });
    addChange({ id: "b", status: "promoted", prState: "open" });
    await touch("a", ["src/shared.ts"]);
    await touch("b", ["src/shared.ts"]);
    expect((await findOverlappingChanges(db, logger, ["a"])).get("a")?.[0]?.changeId).toBe("b");
  });

  it("never reaches across projects", async () => {
    addChange({ id: "a" });
    addChange({ id: "elsewhere", projectId: "proj-2" });
    await touch("a", ["src/shared.ts"]);
    await touch("elsewhere", ["src/shared.ts"], "proj-2");
    expect((await findOverlappingChanges(db, logger, ["a"])).get("a")).toBeUndefined();
  });

  it("lists at most ten shared paths but counts them all", async () => {
    addChange({ id: "a" });
    addChange({ id: "b" });
    const shared = Array.from({ length: 14 }, (_, i) => `src/f${String(i).padStart(2, "0")}.ts`);
    await touch("a", shared);
    await touch("b", shared);
    const [overlap] = (await findOverlappingChanges(db, logger, ["a"])).get("a") ?? [];
    expect(overlap?.paths).toEqual(shared.slice(0, 10));
    expect(overlap?.sharedPathCount).toBe(14);
  });

  it("counts every shared path exactly, however large the other diffs are", async () => {
    const many = Array.from({ length: MAX_RECORDED_PATHS }, (_, i) => `f/${i}.ts`);
    for (const id of ["a", "b", "c", "d"]) {
      addChange({ id, createdAt: `2026-12-11T1${["a", "b", "c", "d"].indexOf(id)}:00:00.000Z` });
      await touch(id, many);
    }
    const overlaps = (await findOverlappingChanges(db, logger, ["a", "b"])).get("a") ?? [];
    expect(overlaps.map((overlap) => [overlap.changeId, overlap.sharedPathCount])).toEqual([
      ["b", MAX_RECORDED_PATHS],
      ["c", MAX_RECORDED_PATHS],
      ["d", MAX_RECORDED_PATHS],
    ]);
    for (const overlap of overlaps) expect(overlap.paths).toHaveLength(10);
  });

  it("lists the oldest twenty overlapping changes", async () => {
    addChange({ id: "me", createdAt: "2026-12-01T00:00:00.000Z" });
    await touch("me", ["shared.ts"]);
    for (let i = 0; i < 25; i++) {
      const id = `o${String(i).padStart(2, "0")}`;
      addChange({ id, createdAt: `2026-12-11T10:${String(i).padStart(2, "0")}:00.000Z` });
      await touch(id, ["shared.ts"]);
    }
    const overlaps = (await findOverlappingChanges(db, logger, ["me"])).get("me") ?? [];
    expect(overlaps.map((overlap) => overlap.changeId)).toEqual(
      Array.from({ length: 20 }, (_, i) => `o${String(i).padStart(2, "0")}`),
    );
  });

  it("reads a long id list in batches, under D1's bound-parameter cap", async () => {
    const ids = Array.from({ length: 120 }, (_, i) => `c${String(i).padStart(3, "0")}`);
    for (const id of ids) {
      addChange({ id });
      await touch(id, [`${id}.ts`, "shared.ts"]);
    }
    const prepared: string[] = [];
    const counting = new Proxy(db, {
      get(target, key, receiver) {
        if (key === "prepare") {
          return (sql: string) => {
            prepared.push(sql);
            return target.prepare(sql);
          };
        }
        return Reflect.get(target, key, receiver);
      },
    });
    const overlaps = await findOverlappingChanges(counting, logger, ids);
    expect(prepared).toHaveLength(3);
    for (const sql of prepared) expect(sql.split("?").length - 1).toBeLessThanOrEqual(100);
    expect(overlaps.get("c000")).toHaveLength(20);
    expect(overlaps.get("c119")).toHaveLength(20);
  });

  it("falls back to the workspace name for an untitled change", async () => {
    addChange({ id: "a" });
    addChange({ id: "b" });
    await touch("a", ["x.ts"]);
    await touch("b", ["x.ts"]);
    expect((await findOverlappingChanges(db, logger, ["a"])).get("a")?.[0]?.title).toBe("ws-b");
  });

  it("answers nothing, without throwing, when the read fails", async () => {
    const broken = {
      prepare: () => {
        throw new Error("d1 down");
      },
    } as unknown as D1Database;
    expect((await findOverlappingChanges(broken, logger, ["a"])).size).toBe(0);
    await expect(
      recordChangedPaths(broken, logger, { changeId: "a", projectId: PROJECT, paths: ["x"] }),
    ).resolves.toBeUndefined();
  });
});

describe("the Changes list's overlap line", () => {
  it("names up to two changes and counts the rest", () => {
    expect(overlapLine(undefined)).toBeUndefined();
    expect(overlapLine([])).toBeUndefined();
    expect(overlapLine([{ title: "A" }])).toBe("Also edited by A");
    expect(overlapLine([{ title: "A" }, { title: "B" }])).toBe("Also edited by A and B");
    expect(overlapLine([{ title: "A" }, { title: "B" }, { title: "C" }, { title: "D" }])).toBe(
      "Also edited by A, B and 2 more",
    );
  });

  it("is on the row when the facts carry an overlap", () => {
    const row = {
      id: "a",
      workspace: "ws-a",
      status: "accepted" as const,
      touchesProtectedConfig: false,
      createdAt: "2026-12-11T10:00:00.000Z",
      updatedAt: "2026-12-11T10:00:00.000Z",
    };
    const overlap = {
      changeId: "b",
      title: "Rework sessions",
      workspace: "ws-b",
      status: "accepted",
      paths: ["src/auth.ts"],
      sharedPathCount: 1,
    };
    const view = toChangeRowView(
      row,
      { gates: new Map(), reviews: new Map(), overlaps: new Map([["a", [overlap]]]) },
      { now: new Date("2026-12-11T12:00:00.000Z"), layerMode: true },
    );
    expect(view.overlap).toBe("Also edited by Rework sessions");
  });
});
