import git from "isomorphic-git";
import { afterEach, describe, expect, it, vi } from "vitest";
import { looseObjectBytes, reconstructRepo } from "../src/backup/repo-restore";
import { type RepoManifest, walkRepoObjects } from "../src/backup/repo-snapshot";
import { extractTreeObjects, type NodeFS, readWrappedObject } from "../src/storage/git-ops";
import { MemoryFS } from "../src/storage/memory-fs";
import { packObjects, placeLooseObject } from "../src/storage/object-loader";
import type { ProjectEntry } from "../src/types";
import type { Logger } from "../src/utils/logger";
import { commitFiles } from "./helpers/fake-artifacts-namespace";
import { FakeGitNetwork } from "./helpers/fake-git-network";

const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => logger,
} as unknown as Logger;

async function sha1(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-1", bytes));
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** A clone of a two-commit origin: everything it holds sits in a packfile. */
async function clonedRepo() {
  const network = new FakeGitNetwork();
  const origin = await network.repo("origin");
  await commitFiles(origin, { "a.txt": "one", "dir/b.txt": "two" }, "first");
  await commitFiles(origin, { "dir/c.txt": "three" }, "second", 1_700_000_100);
  vi.stubGlobal("fetch", vi.fn(network.fetch));
  const clone = await network.clone("origin");
  const [head] = await git.log({ fs: clone.fs, dir: clone.dir, depth: 1 });
  if (!head) throw new Error("expected a commit");
  return { origin, clone, head };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("readWrappedObject", () => {
  it("answers the bytes an oid hashes, for a packed object from a clone as for a loose one", async () => {
    const { origin, clone, head } = await clonedRepo();
    // isomorphic-git answers content for a packed object even when wrapped is asked for.
    const packed = await git.readObject({ ...clone, oid: head.oid, format: "wrapped" });
    expect(packed.format).toBe("content");

    const tree = await git.readTree({ ...clone, oid: head.commit.tree });
    for (const oid of [head.oid, head.commit.tree, ...tree.tree.map((e) => e.oid)]) {
      expect(await sha1(await readWrappedObject(clone.fs, clone.dir, oid))).toBe(oid);
    }
    const { fs, dir } = origin.repo;
    expect(await sha1(await readWrappedObject(fs as unknown as NodeFS, dir, head.oid))).toBe(
      head.oid,
    );
  });

  it("refuses a format it cannot turn into wrapped bytes", async () => {
    vi.spyOn(git, "readObject").mockResolvedValue({
      oid: "0".repeat(40),
      type: "blob",
      format: "deflated",
      object: new Uint8Array([1, 2, 3]),
    } as never);
    const fs = new MemoryFS().toNodeFS();
    await expect(readWrappedObject(fs, "/", "0".repeat(40))).rejects.toThrow(
      /came back as deflated/,
    );
  });
});

describe("objects taken from a clone", () => {
  it("walkRepoObjects gives every object of a cloned repo as bytes that hash to its oid", async () => {
    const { clone } = await clonedRepo();
    const walk = await walkRepoObjects(clone.fs, clone.dir, 10_000_000, logger);
    if (!walk.success || !("objects" in walk.data)) throw new Error("walk failed");
    expect(walk.data.objects.length).toBeGreaterThan(0);
    for (const o of walk.data.objects) expect(await sha1(o.bytes)).toBe(o.oid);
  });

  it("extractTreeObjects gives a tree that can be placed in another repo and read back", async () => {
    const { clone, head } = await clonedRepo();
    const objects = await extractTreeObjects(clone.fs, clone.dir, head.commit.tree);
    for (const o of objects) expect(await sha1(o.bytes)).toBe(o.oid);

    const fs = new MemoryFS().toNodeFS();
    await git.init({ fs, dir: "/" });
    for (const o of objects) await placeLooseObject(fs, "/.git", o.oid, o.bytes);
    const tree = await git.readTree({ fs, dir: "/", oid: head.commit.tree });
    expect(tree.tree.map((e) => e.path).sort()).toEqual(["a.txt", "dir"]);
    const dir = tree.tree.find((e) => e.path === "dir");
    if (!dir) throw new Error("expected dir");
    const sub = await git.readTree({ fs, dir: "/", oid: dir.oid });
    expect(sub.tree.map((e) => e.path).sort()).toEqual(["b.txt", "c.txt"]);
    const blob = await git.readBlob({ fs, dir: "/", oid: sub.tree[0]?.oid as string });
    expect(new TextDecoder().decode(blob.blob)).toBe("two");
  });
});

describe("restoring a snapshot taken before the fix", () => {
  const project: ProjectEntry = {
    id: "p1",
    name: "repo",
    slug: "repo",
    namespace: "@owner",
    ownerId: "u1",
    ownerType: "user",
    remote: "https://acct.artifacts.cloudflare.net/git/@owner/repo.git",
    createdAt: "2026-01-01T00:00:00.000Z",
  };

  /** Every object of the clone as the old walk stored it: bare content, no header. */
  async function legacyPack() {
    const { clone, head } = await clonedRepo();
    const walk = await walkRepoObjects(clone.fs, clone.dir, 10_000_000, logger);
    if (!walk.success || !("objects" in walk.data)) throw new Error("walk failed");
    const objects = [];
    for (const { oid } of walk.data.objects) {
      const read = await git.readObject({ ...clone, oid, format: "content" });
      objects.push({ oid, bytes: read.object as Uint8Array });
    }
    const manifest: RepoManifest = {
      projectId: project.id,
      project,
      tipSha: head.oid,
      objectCount: objects.length,
      byteCount: 0,
      capturedAt: "2026-12-01T00:00:00Z",
    };
    return { pack: packObjects(objects), manifest, head };
  }

  it("rebuilds the repo from bare content bytes, every file intact", async () => {
    const { pack, manifest, head } = await legacyPack();
    const rebuilt = await reconstructRepo(pack, manifest, logger);
    if (!rebuilt.success) throw rebuilt.error;
    const { fs, dir } = rebuilt.data;
    const log = await git.log({ fs, dir, depth: -1 });
    expect(log.map((c) => c.commit.message.trim())).toEqual(["second", "first"]);
    const files = await git.listFiles({ fs, dir, ref: head.oid });
    expect(files.sort()).toEqual(["a.txt", "dir/b.txt", "dir/c.txt"]);
    const { blob } = await git.readBlob({ fs, dir, oid: head.oid, filepath: "dir/c.txt" });
    expect(new TextDecoder().decode(blob)).toBe("three");
  });

  it("keeps bytes that already hash to their oid, and bytes that match no type, as they are", async () => {
    const wrapped = new TextEncoder().encode("blob 3\0one");
    const oid = await (async () => {
      const d = new Uint8Array(await crypto.subtle.digest("SHA-1", wrapped));
      return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
    })();
    expect(await looseObjectBytes(oid, wrapped)).toBe(wrapped);
    const stray = new TextEncoder().encode("not an object");
    expect(await looseObjectBytes("f".repeat(40), stray)).toBe(stray);
  });

  it("still fails a restore whose tip bytes match no object", async () => {
    const { pack, manifest } = await legacyPack();
    const broken = { ...manifest, tipSha: "f".repeat(40) };
    const rebuilt = await reconstructRepo(pack, broken, logger);
    expect(rebuilt.success).toBe(false);
  });
});
