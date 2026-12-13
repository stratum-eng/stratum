import { describe, expect, it, vi } from "vitest";
import { forgetHotIndexTree, stagedTreeOwnerGone } from "../src/storage/staged-tree-fence";
import { markWorkspaceDeleting } from "../src/storage/workspace-deletions";
import type { Env } from "../src/types";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

const KEY = "workspace:proj_1:ws";
const CREATED = "2026-01-01T00:00:00.000Z";
const userProject = { id: "proj_1", ownerType: "user", ownerId: "usr_1" };
const orgProject = { id: "proj_1", ownerType: "org", ownerId: "org_1" };

function setup(owner: "present" | "deleting" | "missing" = "present") {
  const { db, raw } = makeSqliteD1();
  if (owner !== "missing") {
    raw
      .prepare(
        "INSERT INTO users (id, email, username, token_hash, deleting_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run("usr_1", "u@example.com", "u", "h", owner === "deleting" ? "2026-01-02" : null);
  }
  return { db, raw };
}

describe("stagedTreeOwnerGone (SI-197)", () => {
  it("is false for a live workspace, project and owner", async () => {
    const { db } = setup();
    expect(await stagedTreeOwnerGone(db, userProject, KEY, CREATED)).toBe(false);
    expect(await stagedTreeOwnerGone(db, orgProject, KEY, CREATED)).toBe(false);
  });

  it("is true once the workspace is marked for deletion, however long ago", async () => {
    const { db } = setup();
    await markWorkspaceDeleting(db, KEY, CREATED, new Date("2026-01-01T00:00:00.000Z"));
    expect(await stagedTreeOwnerGone(db, orgProject, KEY, CREATED)).toBe(true);
  });

  it("ignores a mark for an earlier workspace of the same name", async () => {
    const { db } = setup();
    await markWorkspaceDeleting(db, KEY, "2025-06-01T00:00:00.000Z");
    expect(await stagedTreeOwnerGone(db, orgProject, KEY, CREATED)).toBe(false);
  });

  it("is true when the project has a deletion job, in any state", async () => {
    const { db, raw } = setup();
    raw
      .prepare(
        "INSERT INTO deletion_jobs (id, kind, target, target_id, state, created_at) VALUES ('del_1', 'project', '{}', 'proj_1', 'completed', '2026-01-02')",
      )
      .run();
    expect(await stagedTreeOwnerGone(db, orgProject, KEY, CREATED)).toBe(true);
  });

  it("does not count another project's job or an account job with the same id", async () => {
    const { db, raw } = setup();
    raw
      .prepare(
        "INSERT INTO deletion_jobs (id, kind, target, target_id, state, created_at) VALUES ('del_1', 'project', '{}', 'proj_2', 'pending', '2026-01-02'), ('del_2', 'account', '{}', 'proj_1', 'pending', '2026-01-02')",
      )
      .run();
    expect(await stagedTreeOwnerGone(db, orgProject, KEY, CREATED)).toBe(false);
  });

  it("is true for a user-owned project whose owner is being deleted or is gone", async () => {
    expect(await stagedTreeOwnerGone(setup("deleting").db, userProject, KEY, CREATED)).toBe(true);
    expect(await stagedTreeOwnerGone(setup("missing").db, userProject, KEY, CREATED)).toBe(true);
  });
});

describe("forgetHotIndexTree (SI-197)", () => {
  it("drops the workspace's tree from its project's RepoDO", async () => {
    const gcStagedTrees = vi.fn(async () => {});
    const idFromName = vi.fn((n: string) => `id:${n}`);
    const get = vi.fn(() => ({ gcStagedTrees }));
    const env = { REPO_DO: { idFromName, get } } as unknown as Env;

    await forgetHotIndexTree(env, "proj_1", "ws");

    expect(idFromName).toHaveBeenCalledWith("proj_1");
    expect(get).toHaveBeenCalledWith("id:proj_1");
    expect(gcStagedTrees).toHaveBeenCalledWith(["ws"]);
  });

  it("does nothing without the binding", async () => {
    await expect(forgetHotIndexTree({} as Env, "proj_1", "ws")).resolves.toBeUndefined();
  });
});
