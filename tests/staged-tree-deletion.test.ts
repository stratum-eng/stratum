import { describe, expect, it } from "vitest";
import { deleteStagedTrees, stagedTreeKey, stagedTreeShaKey } from "../src/storage/git-ops";
import { makeFakeR2 } from "./helpers/fake-r2";

const bytes = new Uint8Array([1]);

function seed(bucket: ReturnType<typeof makeFakeR2>): void {
  for (const key of [
    stagedTreeKey("proj_1", "a"),
    stagedTreeKey("proj_1", "a-b"),
    stagedTreeShaKey("proj_1", "a", "sha1"),
    stagedTreeShaKey("proj_1", "a", "sha2"),
    stagedTreeShaKey("proj_1", "a-b", "sha3"),
    "repos/proj_1/ws/a/sha/old1",
    stagedTreeKey("proj_10", "a"),
    stagedTreeShaKey("proj_10", "a", "sha4"),
    "objects/abc",
  ]) {
    bucket.store.set(key, bytes);
  }
}

describe("deleteStagedTrees (SI-186)", () => {
  it("deletes every staged tree of a project, across pages, and nothing of a project whose id it prefixes", async () => {
    const bucket = makeFakeR2(2);
    seed(bucket);

    const deleted = await deleteStagedTrees(bucket, "proj_1");

    expect(deleted).toBe(6);
    expect([...bucket.store.keys()].sort()).toEqual(
      [
        stagedTreeKey("proj_10", "a"),
        stagedTreeShaKey("proj_10", "a", "sha4"),
        "objects/abc",
      ].sort(),
    );
  });

  it("deletes one workspace's trees and leaves a workspace whose name it prefixes", async () => {
    const bucket = makeFakeR2(2);
    seed(bucket);

    await deleteStagedTrees(bucket, "proj_1", "a");

    expect([...bucket.store.keys()].sort()).toEqual(
      [
        stagedTreeKey("proj_1", "a-b"),
        stagedTreeShaKey("proj_1", "a-b", "sha3"),
        stagedTreeKey("proj_10", "a"),
        stagedTreeShaKey("proj_10", "a", "sha4"),
        "objects/abc",
      ].sort(),
    );
  });

  it("is a no-op on an empty bucket", async () => {
    expect(await deleteStagedTrees(makeFakeR2(), "proj_1")).toBe(0);
    expect(await deleteStagedTrees(makeFakeR2(), "proj_1", "a")).toBe(0);
  });
});
