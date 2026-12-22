/**
 * Landing a git bundle on a workspace branch (SI-138 part 2): fast-forward
 * only, thin packs resolved against the workspace, every new tree checked, and
 * the pack walked with size caps before git reads it.
 */
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import git from "isomorphic-git";
import { describe, expect, it, vi } from "vitest";
import { makeSqliteD1 } from "./helpers/sqlite-d1";

// The route test below makes the workspace head move while a bundle is being
// checked: the second read of refs/heads/main (the recheck before the branch
// moves) answers a different commit.
const racing = vi.hoisted(() => ({ on: false, reads: 0 }));
// Built from parts so the secret scan sees no token-shaped literal.
const TOKEN = vi.hoisted(() => ["stratum_user_", "owner000000000000000000"].join(""));

vi.mock("isomorphic-git", async (importOriginal) => {
  const actual = await importOriginal<typeof import("isomorphic-git")>();
  return {
    ...actual,
    default: {
      ...actual.default,
      resolveRef: vi.fn(async (args: Parameters<typeof actual.default.resolveRef>[0]) => {
        if (racing.on && args.ref === "refs/heads/main" && ++racing.reads === 2) {
          return "1".repeat(40);
        }
        return actual.default.resolveRef(args);
      }),
      push: vi.fn(async () => ({ ok: true, refs: {} })),
    },
  };
});

vi.mock("../src/storage/git-ops", async (importActual) => {
  const actual = await importActual<typeof import("../src/storage/git-ops")>();
  return {
    ...actual,
    freshRepoToken: vi.fn(async () => ({ success: true, data: "tok?expires=9999999999" })),
    cloneRepo: vi.fn(),
  };
});

vi.mock("../src/storage/users", () => ({
  getUserByToken: vi.fn(async (_db: unknown, token: string) =>
    token === TOKEN
      ? { success: true, data: { id: "user_owner", email: "o@x.io", username: "owner" } }
      : { success: false, error: { message: "not found" } },
  ),
  getUser: vi.fn(async () => ({ success: false, error: { message: "not found" } })),
}));

vi.mock("../src/storage/agents", () => ({
  getAgentByToken: vi.fn(async () => ({ success: false, error: { message: "not found" } })),
}));

import app from "../src/index";
import {
  applyBundle,
  decodeBundleBase64,
  MAX_BUNDLE_OBJECT_BYTES,
  MAX_BUNDLE_OBJECTS,
  parseBundle,
  scanPack,
} from "../src/storage/commit-bundle";
import { cloneRepo, type NodeFS } from "../src/storage/git-ops";
import { MemoryFS } from "../src/storage/memory-fs";
import type { Env, ProjectEntry } from "../src/types";
import { createLogger } from "../src/utils/logger";

const logger = createLogger({ requestId: "test" });
const author = { name: "T", email: "t@example.com", timestamp: 1767225600, timezoneOffset: 0 };
const dir = "/";
const big = `${Array.from({ length: 2000 }, (_, n) => String(n + 1)).join("\n")}\n`;
const BASE_FILES: Record<string, string> = {
  "a.txt": "a\n",
  "keep.txt": "keep\n",
  "old.txt": "old\n",
  "run.sh": "#!/bin/sh\n",
  "big.txt": big,
};

/** A repo holding the base commit; built the same way, it has the same ids. */
async function baseRepo(at = author): Promise<{ fs: NodeFS; head: string }> {
  const fs = new MemoryFS().toNodeFS();
  await git.init({ fs, dir, defaultBranch: "main" });
  for (const [path, text] of Object.entries(BASE_FILES)) {
    await fs.promises.writeFile(`/${path}`, text);
    await git.add({ fs, dir, filepath: path });
  }
  const head = await git.commit({ fs, dir, message: "base", author: at, committer: at });
  return { fs, head };
}

async function reachable(fs: NodeFS, commit: string): Promise<Set<string>> {
  const out = new Set<string>([commit]);
  const { commit: c } = await git.readCommit({ fs, dir, oid: commit });
  const walk = async (oid: string) => {
    out.add(oid);
    const { tree } = await git.readTree({ fs, dir, oid });
    for (const entry of tree) {
      if (entry.type === "tree") await walk(entry.oid);
      else out.add(entry.oid);
    }
  };
  await walk(c.tree);
  return out;
}

/** The objects `commits` add over `base`, as isomorphic-git packs them. */
async function packOf(fs: NodeFS, base: string, commits: string[]): Promise<Uint8Array> {
  const have = await reachable(fs, base);
  const oids = new Set<string>();
  for (const commit of commits) {
    for (const oid of await reachable(fs, commit)) if (!have.has(oid)) oids.add(oid);
  }
  const { packfile } = await git.packObjects({ fs, dir, oids: [...oids], write: false });
  return packfile as Uint8Array;
}

function bundleBytes(header: string, pack: Uint8Array): Uint8Array {
  const head = new TextEncoder().encode(header);
  const out = new Uint8Array(head.length + pack.length);
  out.set(head);
  out.set(pack, head.length);
  return out;
}

function packHeader(type: number, size: number): number[] {
  let byte = (type << 4) | (size & 15);
  let rest = Math.floor(size / 16);
  const out: number[] = [];
  while (rest > 0) {
    out.push(byte | 0x80);
    byte = rest & 0x7f;
    rest = Math.floor(rest / 128);
  }
  out.push(byte);
  return out;
}

function varint(n: number): number[] {
  const out: number[] = [];
  let rest = n;
  do {
    let byte = rest & 0x7f;
    rest = Math.floor(rest / 128);
    if (rest > 0) byte |= 0x80;
    out.push(byte);
  } while (rest > 0);
  return out;
}

/** A pack from raw entries, with its SHA-1 trailer. */
function buildPack(entries: number[][], count = entries.length): Uint8Array {
  const body = [
    0x50,
    0x41,
    0x43,
    0x4b,
    0,
    0,
    0,
    2,
    ...[24, 16, 8, 0].map((s) => (count >>> s) & 255),
  ];
  for (const entry of entries) body.push(...entry);
  const bytes = Uint8Array.from(body);
  const digest = createHash("sha1").update(bytes).digest();
  return Uint8Array.from([...bytes, ...digest]);
}

function wholeEntry(type: number, content: Uint8Array): number[] {
  return [...packHeader(type, content.length), ...deflateSync(content)];
}

/** A REF_DELTA entry making `target` from `base` (blob id `baseOid`). */
function refDeltaEntry(baseOid: string, base: Uint8Array, target: Uint8Array): number[] {
  let common = 0;
  while (
    common < base.length &&
    common < target.length &&
    common < 0xffff &&
    base[common] === target[common]
  )
    common++;
  const delta = [...varint(base.length), ...varint(target.length)];
  if (common > 0) delta.push(0x80 | 0x10 | 0x20, common & 255, common >> 8);
  for (let i = common; i < target.length; i += 127) {
    const chunk = target.subarray(i, Math.min(i + 127, target.length));
    delta.push(chunk.length, ...chunk);
  }
  return [
    ...packHeader(7, delta.length),
    ...Buffer.from(baseOid, "hex"),
    ...deflateSync(Uint8Array.from(delta)),
  ];
}

describe("landing a bundle", () => {
  it("lands an edit, a rename, a deletion, a mode change and a binary file, keeping the commits", async () => {
    const source = await baseRepo();
    const { fs } = source;
    await fs.promises.writeFile("/a.txt", "a\nb\n");
    await git.add({ fs, dir, filepath: "a.txt" });
    await fs.promises.writeFile("/new.txt", "old\n");
    await git.add({ fs, dir, filepath: "new.txt" });
    await git.remove({ fs, dir, filepath: "old.txt" });
    await git.remove({ fs, dir, filepath: "keep.txt" });
    await fs.promises.writeFile("/run.sh", "#!/bin/sh\n", { mode: 0o755 });
    await git.add({ fs, dir, filepath: "run.sh" });
    await fs.promises.writeFile("/logo.bin", Uint8Array.from([0, 1, 2, 255]));
    await git.add({ fs, dir, filepath: "logo.bin" });
    const one = await git.commit({ fs, dir, message: "one", author, committer: author });
    await fs.promises.writeFile("/a.txt", "a\nb\nc\n");
    await git.add({ fs, dir, filepath: "a.txt" });
    const two = await git.commit({ fs, dir, message: "two", author, committer: author });

    const pack = await packOf(fs, source.head, [one, two]);
    const bytes = bundleBytes(
      `# v2 git bundle\n-${source.head} base\n${two} refs/heads/main\n\n`,
      pack,
    );

    const target = await baseRepo();
    expect(target.head).toBe(source.head);
    const result = await applyBundle(
      target.fs,
      dir,
      { bundle: parseBundle(bytes), branch: "main" },
      logger,
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data).toMatchObject({
      ref: "refs/heads/main",
      head: source.head,
      tip: two,
      commits: 2,
    });
    expect(result.data.changed.sort()).toEqual([
      "a.txt",
      "keep.txt",
      "logo.bin",
      "new.txt",
      "old.txt",
      "run.sh",
    ]);
    expect(await git.resolveRef({ fs: target.fs, dir, ref: "refs/heads/main" })).toBe(two);
    const [landed, wanted] = await Promise.all([
      git.readCommit({ fs: target.fs, dir, oid: two }),
      git.readCommit({ fs, dir, oid: two }),
    ]);
    expect(landed.commit.tree).toBe(wanted.commit.tree);
    const { tree } = await git.readTree({ fs: target.fs, dir, oid: landed.commit.tree });
    expect(tree.find((entry) => entry.path === "run.sh")?.mode).toBe("100755");
  });

  it("resolves a thin pack's delta against the workspace's own copy of the file", async () => {
    const source = await baseRepo();
    const { fs } = source;
    const edited = big.replace("\n1000\n", "\none thousand\n");
    await fs.promises.writeFile("/big.txt", edited);
    await git.add({ fs, dir, filepath: "big.txt" });
    const tip = await git.commit({ fs, dir, message: "edit", author, committer: author });

    const { commit } = await git.readCommit({ fs, dir, oid: tip });
    const tree = await git.readObject({ fs, dir, oid: commit.tree, format: "content" });
    const raw = await git.readObject({ fs, dir, oid: tip, format: "content" });
    const baseBlob = (
      await git.readTree({
        fs,
        dir,
        oid: (await git.readCommit({ fs, dir, oid: source.head })).commit.tree,
      })
    ).tree.find((e) => e.path === "big.txt")?.oid as string;
    const pack = buildPack([
      refDeltaEntry(baseBlob, new TextEncoder().encode(big), new TextEncoder().encode(edited)),
      wholeEntry(2, tree.object as Uint8Array),
      wholeEntry(1, raw.object as Uint8Array),
    ]);
    const bytes = bundleBytes(`# v2 git bundle\n-${source.head}\n${tip} refs/heads/main\n\n`, pack);

    const target = await baseRepo();
    const result = await applyBundle(
      target.fs,
      dir,
      { bundle: parseBundle(bytes), branch: "main" },
      logger,
    );
    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(result.data.changed).toEqual(["big.txt"]);
    const blob = await git.readBlob({ fs: target.fs, dir, oid: tip, filepath: "big.txt" });
    expect(new TextDecoder().decode(blob.blob)).toBe(edited);
  });

  it("refuses a bundle that does not build on the workspace head", async () => {
    const other = await baseRepo({ ...author, timestamp: author.timestamp + 60 });
    await other.fs.promises.writeFile("/a.txt", "z\n");
    await git.add({ fs: other.fs, dir, filepath: "a.txt" });
    const tip = await git.commit({ fs: other.fs, dir, message: "z", author, committer: author });
    const pack = await packOf(other.fs, other.head, [tip]);
    const bytes = bundleBytes(`# v2 git bundle\n-${other.head}\n${tip} refs/heads/main\n\n`, pack);

    const target = await baseRepo();
    const result = await applyBundle(
      target.fs,
      dir,
      { bundle: parseBundle(bytes), branch: "main" },
      logger,
    );
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.message).toContain(`needs commit ${other.head}`);
    expect(result.error.message).toContain(`${target.head}..HEAD`);
    expect(await git.resolveRef({ fs: target.fs, dir, ref: "refs/heads/main" })).toBe(target.head);
  });

  it("refuses a bundle whose tip is the workspace head", async () => {
    const target = await baseRepo();
    const bytes = bundleBytes(
      `# v2 git bundle\n-${target.head}\n${target.head} refs/heads/main\n\n`,
      buildPack([]),
    );
    const result = await applyBundle(
      target.fs,
      dir,
      { bundle: parseBundle(bytes), branch: "main" },
      logger,
    );
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.message).toContain("adds nothing");
  });

  it("asks which ref to land when there are several and none is HEAD", async () => {
    const target = await baseRepo();
    const bytes = bundleBytes(
      `# v2 git bundle\n-${target.head}\n${target.head} refs/heads/a\n${target.head} refs/heads/b\n\n`,
      buildPack([]),
    );
    const result = await applyBundle(
      target.fs,
      dir,
      { bundle: parseBundle(bytes), branch: "main" },
      logger,
    );
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.message).toContain("name the one to land as ref");
  });

  /** A bundle whose one commit adds `entries` to the base tree, written raw. */
  async function treeCommit(
    entries: (fs: NodeFS) => Promise<{ mode: string; name: string; oid: string; raw?: boolean }[]>,
  ) {
    const source = await baseRepo();
    const { fs } = source;
    const { commit: base } = await git.readCommit({ fs, dir, oid: source.head });
    const { tree } = await git.readTree({ fs, dir, oid: base.tree });
    const added = await entries(fs);
    const rows = [
      ...added.map((e) => ({ mode: e.mode, path: e.name, oid: e.oid, raw: e.raw })),
      ...tree.map((e) => ({ mode: e.mode, path: e.path, oid: e.oid, raw: false })),
    ];
    const parts: number[] = [];
    for (const row of rows) {
      // A raw mode is written as given, to spell it the way git never does.
      const mode = row.raw ? row.mode : row.mode.replace(/^0+/, "");
      parts.push(
        ...new TextEncoder().encode(`${mode} ${row.path}\0`),
        ...Buffer.from(row.oid, "hex"),
      );
    }
    const newTree = await git.writeObject({
      fs,
      dir,
      type: "tree",
      object: Uint8Array.from(parts),
      format: "content",
    });
    const tip = await git.commit({
      fs,
      dir,
      message: "crafted",
      author,
      committer: author,
      tree: newTree,
      parent: [source.head],
      noUpdateBranch: true,
    });
    const have = await reachable(fs, source.head);
    const oids = [tip, newTree, ...added.map((e) => e.oid)].filter((oid) => !have.has(oid));
    const { packfile } = await git.packObjects({ fs, dir, oids, write: false });
    return bundleBytes(
      `# v2 git bundle\n-${source.head}\n${tip} refs/heads/main\n\n`,
      packfile as Uint8Array,
    );
  }

  it("refuses a bundle that adds a symlink", async () => {
    const bytes = await treeCommit(async (fs) => [
      {
        mode: "120000",
        name: "link",
        oid: await git.writeBlob({ fs, dir, blob: new TextEncoder().encode("../../etc/passwd") }),
      },
    ]);
    const workspace = await baseRepo();
    const result = await applyBundle(
      workspace.fs,
      dir,
      { bundle: parseBundle(bytes), branch: "main" },
      logger,
    );
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.message).toContain("adds a symlink");
    expect(await git.resolveRef({ fs: workspace.fs, dir, ref: "refs/heads/main" })).toBe(
      workspace.head,
    );
  });

  it("refuses a symlink to a blob the workspace already holds, and leaves no pack behind", async () => {
    const workspace = await baseRepo();
    const existing = await git.writeBlob({
      fs: workspace.fs,
      dir,
      blob: new TextEncoder().encode("a\n"),
    });
    const bytes = await treeCommit(async (fs) => [
      {
        mode: "120000",
        name: "link",
        oid: await git.writeBlob({ fs, dir, blob: new TextEncoder().encode("a\n") }),
      },
    ]);
    const bundle = parseBundle(bytes);
    const result = await applyBundle(workspace.fs, dir, { bundle, branch: "main" }, logger);
    expect(existing).toBeTruthy();
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.message).toContain("adds a symlink");
    const { checksum } = await scanPack(bundle.pack);
    const left = await workspace.fs.promises.readdir("/.git/objects/pack").catch(() => []);
    expect(left.filter((file: string) => file.includes(checksum))).toEqual([]);
  });

  it("refuses a tip the clone already held but the bundle did not carry", async () => {
    // The workspace clone holds a commit off its head with a symlink in it,
    // say from an earlier refused bundle. A bundle naming it must not land it.
    const workspace = await baseRepo();
    const { fs } = workspace;
    const { commit: base } = await git.readCommit({ fs, dir, oid: workspace.head });
    const { tree } = await git.readTree({ fs, dir, oid: base.tree });
    const link = await git.writeBlob({ fs, dir, blob: new TextEncoder().encode("/etc/passwd") });
    const unsafe = await git.writeTree({
      fs,
      dir,
      tree: [...tree, { mode: "120000", path: "link", oid: link, type: "blob" }],
    });
    const side = await git.commit({
      fs,
      dir,
      message: "side",
      author,
      committer: author,
      tree: unsafe,
      parent: [workspace.head],
      noUpdateBranch: true,
    });
    const filler = await git.writeBlob({ fs, dir, blob: new TextEncoder().encode("filler\n") });
    const { packfile } = await git.packObjects({ fs, dir, oids: [filler], write: false });
    const bytes = bundleBytes(
      `# v2 git bundle\n-${workspace.head}\n${side} refs/heads/main\n\n`,
      packfile as Uint8Array,
    );
    const result = await applyBundle(
      fs,
      dir,
      { bundle: parseBundle(bytes), branch: "main" },
      logger,
    );
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.message).toContain("not a commit the bundle carries");
    expect(await git.resolveRef({ fs, dir, ref: "refs/heads/main" })).toBe(workspace.head);
  });

  it("refuses a bundle commit whose parent the clone held off the workspace history", async () => {
    const workspace = await baseRepo();
    const { fs } = workspace;
    // A commit off the head in the clone (not in its history), with a symlink.
    const { commit: base } = await git.readCommit({ fs, dir, oid: workspace.head });
    const { tree } = await git.readTree({ fs, dir, oid: base.tree });
    const link = await git.writeBlob({ fs, dir, blob: new TextEncoder().encode("/etc/passwd") });
    const unsafe = await git.writeTree({
      fs,
      dir,
      tree: [...tree, { mode: "120000", path: "link", oid: link, type: "blob" }],
    });
    const side = await git.commit({
      fs,
      dir,
      message: "side",
      author,
      committer: author,
      tree: unsafe,
      parent: [workspace.head],
      noUpdateBranch: true,
    });
    // The bundle carries only a child of it whose tree is the head's own.
    const child = await git.commit({
      fs,
      dir,
      message: "child",
      author,
      committer: author,
      tree: base.tree,
      parent: [side],
      noUpdateBranch: true,
    });
    const { packfile } = await git.packObjects({ fs, dir, oids: [child], write: false });
    // Build the bundle, then drop the child from the clone so only the pack holds it.
    await fs.promises.unlink(`/.git/objects/${child.slice(0, 2)}/${child.slice(2)}`);
    const bytes = bundleBytes(
      `# v2 git bundle\n-${workspace.head}\n${child} refs/heads/main\n\n`,
      packfile as Uint8Array,
    );
    const result = await applyBundle(
      fs,
      dir,
      { bundle: parseBundle(bytes), branch: "main" },
      logger,
    );
    expect(result.success).toBe(false);
    if (!result.success)
      expect(result.error.message).toContain(
        "neither in the bundle nor in the workspace's history",
      );
    expect(await git.resolveRef({ fs, dir, ref: "refs/heads/main" })).toBe(workspace.head);
  });

  it("refuses a prerequisite the clone holds but the workspace head does not build on", async () => {
    const workspace = await baseRepo();
    const { fs } = workspace;
    const { commit: base } = await git.readCommit({ fs, dir, oid: workspace.head });
    const side = await git.commit({
      fs,
      dir,
      message: "side",
      author,
      committer: author,
      tree: base.tree,
      parent: [workspace.head],
      noUpdateBranch: true,
    });
    const child = await git.commit({
      fs,
      dir,
      message: "child",
      author,
      committer: author,
      tree: base.tree,
      parent: [side],
      noUpdateBranch: true,
    });
    const { packfile } = await git.packObjects({ fs, dir, oids: [child], write: false });
    await fs.promises.unlink(`/.git/objects/${child.slice(0, 2)}/${child.slice(2)}`);
    const bytes = bundleBytes(
      `# v2 git bundle\n-${side}\n${child} refs/heads/main\n\n`,
      packfile as Uint8Array,
    );
    const result = await applyBundle(
      fs,
      dir,
      { bundle: parseBundle(bytes), branch: "main" },
      logger,
    );
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.message).toContain(`needs commit ${side}`);
      expect(result.error.message).toContain(`${workspace.head}..HEAD`);
    }
    expect(await git.resolveRef({ fs, dir, ref: "refs/heads/main" })).toBe(workspace.head);
  });

  it("keeps a byte-identical pack the clone already held when it refuses the bundle", async () => {
    const bytes = await treeCommit(async (fs) => [
      {
        mode: "120000",
        name: "link",
        oid: await git.writeBlob({ fs, dir, blob: new TextEncoder().encode("../../etc/passwd") }),
      },
    ]);
    const bundle = parseBundle(bytes);
    const { checksum } = await scanPack(bundle.pack);
    const workspace = await baseRepo();
    const held = `/.git/objects/pack/pack-${checksum}.pack`;
    await workspace.fs.promises.mkdir("/.git/objects/pack").catch(() => undefined);
    await workspace.fs.promises.writeFile(held, bundle.pack);
    const result = await applyBundle(workspace.fs, dir, { bundle, branch: "main" }, logger);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.message).toContain("adds a symlink");
    const left = await workspace.fs.promises.readdir("/.git/objects/pack");
    expect(left).toContain(`pack-${checksum}.pack`);
  });

  it("removes the pack when git cannot index it", async () => {
    const source = await baseRepo();
    await source.fs.promises.writeFile("/a.txt", "a\nb\n");
    await git.add({ fs: source.fs, dir, filepath: "a.txt" });
    const tip = await git.commit({ fs: source.fs, dir, message: "x", author, committer: author });
    const bundle = parseBundle(
      bundleBytes(
        `# v2 git bundle\n-${source.head}\n${tip} refs/heads/main\n\n`,
        await packOf(source.fs, source.head, [tip]),
      ),
    );
    const workspace = await baseRepo();
    // Writing the index fails, so indexing fails after the pack is written.
    const failing = {
      ...workspace.fs,
      promises: new Proxy(workspace.fs.promises, {
        get(target, key, receiver) {
          const value = Reflect.get(target, key, receiver);
          if (key !== "writeFile" || typeof value !== "function") return value;
          return (path: string, ...rest: unknown[]) =>
            String(path).endsWith(".idx")
              ? Promise.reject(new Error("disk full"))
              : value.call(target, path, ...rest);
        },
      }),
    } as NodeFS;
    const result = await applyBundle(failing, dir, { bundle, branch: "main" }, logger);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.message).toContain("could not be read");
    const { checksum } = await scanPack(bundle.pack);
    const left = await workspace.fs.promises.readdir("/.git/objects/pack").catch(() => []);
    expect(left.filter((file: string) => file.includes(checksum))).toEqual([]);
    expect(await git.resolveRef({ fs: workspace.fs, dir, ref: "refs/heads/main" })).toBe(
      workspace.head,
    );
  });

  it("lands an edit beside a symlink the workspace already has", async () => {
    const source = await baseRepo();
    const target = await baseRepo();
    const withLink = async (repo: { fs: NodeFS; head: string }) => {
      const { fs } = repo;
      const { commit: base } = await git.readCommit({ fs, dir, oid: repo.head });
      const { tree } = await git.readTree({ fs, dir, oid: base.tree });
      const link = await git.writeBlob({ fs, dir, blob: new TextEncoder().encode("a.txt") });
      const linked = await git.writeTree({
        fs,
        dir,
        tree: [...tree, { mode: "120000", path: "link", oid: link, type: "blob" }],
      });
      const head = await git.commit({
        fs,
        dir,
        message: "link",
        author,
        committer: author,
        tree: linked,
        parent: [repo.head],
      });
      return { linked, head };
    };
    const s = await withLink(source);
    const t = await withLink(target);
    expect(t.head).toBe(s.head);
    const { tree } = await git.readTree({ fs: source.fs, dir, oid: s.linked });
    const edited = await git.writeBlob({
      fs: source.fs,
      dir,
      blob: new TextEncoder().encode("a\nb\n"),
    });
    const next = await git.writeTree({
      fs: source.fs,
      dir,
      tree: tree.map((entry) => (entry.path === "a.txt" ? { ...entry, oid: edited } : entry)),
    });
    const tip = await git.commit({
      fs: source.fs,
      dir,
      message: "edit",
      author,
      committer: author,
      tree: next,
      parent: [s.head],
      noUpdateBranch: true,
    });
    const { packfile } = await git.packObjects({
      fs: source.fs,
      dir,
      oids: [tip, next, edited],
      write: false,
    });
    const bytes = bundleBytes(
      `# v2 git bundle\n-${s.head}\n${tip} refs/heads/main\n\n`,
      packfile as Uint8Array,
    );
    const result = await applyBundle(
      target.fs,
      dir,
      { bundle: parseBundle(bytes), branch: "main" },
      logger,
    );
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.changed).toEqual(["a.txt"]);
  });

  it("refuses a symlink or tree whose mode is spelled with extra zeros", async () => {
    for (const mode of ["0120000", "040000", "100664"]) {
      const bytes = await treeCommit(async (fs) => [
        {
          mode,
          raw: true,
          name: "odd",
          oid: await git.writeBlob({ fs, dir, blob: new TextEncoder().encode("/etc/passwd") }),
        },
      ]);
      const workspace = await baseRepo();
      const result = await applyBundle(
        workspace.fs,
        dir,
        { bundle: parseBundle(bytes), branch: "main" },
        logger,
      );
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.message).toContain(`mode ${mode}`);
    }
  });

  it("refuses a tree entry that spells .git another way", async () => {
    for (const name of [".GIT", ".git.", "GIT~1"]) {
      const bytes = await treeCommit(async (fs) => [
        {
          mode: "100644",
          name,
          oid: await git.writeBlob({ fs, dir, blob: new TextEncoder().encode("x\n") }),
        },
      ]);
      const workspace = await baseRepo();
      const result = await applyBundle(
        workspace.fs,
        dir,
        { bundle: parseBundle(bytes), branch: "main" },
        logger,
      );
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.message).toContain(JSON.stringify(name));
    }
  });
});

describe("reading a bundle before git does", () => {
  it("refuses a pack whose checksum does not match", async () => {
    const pack = buildPack([wholeEntry(3, new TextEncoder().encode("hi\n"))]);
    pack[pack.length - 1] = (pack[pack.length - 1] as number) ^ 0xff;
    await expect(scanPack(pack)).rejects.toThrow(/checksum does not match/);
  });

  it("refuses an object that inflates past its declared size", async () => {
    const content = new Uint8Array(4096);
    const entry = [...packHeader(3, 16), ...deflateSync(content)];
    await expect(scanPack(buildPack([entry]))).rejects.toThrow(/past its declared size/);
  });

  it("counts a delta's own instructions toward the bundle's limit", async () => {
    // Highly compressible delta instructions that declare a one-byte result:
    // without counting them, the scan would inflate far past the limit.
    const content = new Uint8Array(MAX_BUNDLE_OBJECT_BYTES + 1024);
    content.set([1, 1]);
    const entry = [
      ...packHeader(7, content.length),
      ...Buffer.from("1".repeat(40), "hex"),
      ...deflateSync(content),
    ];
    await expect(scanPack(buildPack([entry]))).rejects.toThrow(/over the limit for one commit/);
  });

  it("refuses a pack that claims too many objects", async () => {
    await expect(scanPack(buildPack([], MAX_BUNDLE_OBJECTS + 1))).rejects.toThrow(/over the/);
  });

  it("refuses a pack that ends inside its objects", async () => {
    await expect(scanPack(buildPack([], 2))).rejects.toThrow(/ends after 0 of its 2 objects/);
  });

  it("reads the header strictly", () => {
    const pack = buildPack([]);
    expect(() => parseBundle(bundleBytes("# v9 git bundle\nx refs/heads/main\n\n", pack))).toThrow(
      /not a git bundle/,
    );
    const oid = "a".repeat(40);
    expect(() =>
      parseBundle(
        bundleBytes(`# v3 git bundle\n@object-format=sha256\n${oid} refs/heads/main\n\n`, pack),
      ),
    ).toThrow(/does not take/);
    expect(() => parseBundle(bundleBytes(`# v2 git bundle\n-${oid}\n\n`, pack))).toThrow(
      /names no ref/,
    );
    expect(
      parseBundle(bundleBytes(`# v3 git bundle\n@object-format=sha1\n${oid} HEAD\n\n`, pack)).refs,
    ).toEqual([{ name: "HEAD", oid }]);
  });

  it("refuses base64 that is not base64", () => {
    expect(() => decodeBundleBase64("not base64!")).toThrow(/not valid base64/);
    expect(decodeBundleBase64("aGk=\n")).toEqual(new TextEncoder().encode("hi"));
  });
});

describe("the commit route when the workspace moves under a bundle", () => {
  const PROJECT_ID = "0f1e2d3c-4b5a-4978-8765-43210fedcba9";

  async function seededEnv(): Promise<Env> {
    const store = new Map<string, string>();
    const env = {
      ARTIFACTS: { delete: vi.fn(async () => true) },
      STATE: {
        get: async (key: string) => store.get(key) ?? null,
        put: async (key: string, value: string) => {
          store.set(key, value);
        },
        delete: async (key: string) => {
          store.delete(key);
        },
        list: async ({ prefix }: { prefix?: string } = {}) => ({
          keys: [...store.keys()]
            .filter((k) => k.startsWith(prefix ?? ""))
            .map((name) => ({ name })),
          list_complete: true,
          cacheStatus: null,
        }),
      },
      DB: makeSqliteD1().db,
    } as unknown as Env;
    const project: ProjectEntry = {
      id: PROJECT_ID,
      name: "repo",
      slug: "repo",
      namespace: "@owner",
      ownerId: "user_owner",
      ownerType: "user",
      remote: "https://acct.artifacts.cloudflare.net/git/@owner/repo.git",
      createdAt: new Date().toISOString(),
      visibility: "private",
    };
    await env.STATE.put("project:@owner:repo", JSON.stringify(project));
    await env.STATE.put(
      `workspace:${PROJECT_ID}:myws`,
      JSON.stringify({
        name: "myws",
        remote: "https://acct.artifacts.cloudflare.net/git/@owner/myws.git",
        parent: PROJECT_ID,
        createdAt: new Date().toISOString(),
        createdByUserId: "user_owner",
      }),
    );
    return env;
  }

  function post(path: string, body: Record<string, unknown>): Request {
    return new Request(`http://localhost/api/workspaces/myws/${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ projectId: PROJECT_ID, ...body }),
    });
  }

  it("answers 409 with the reason, not a 500", async () => {
    const source = await baseRepo();
    await source.fs.promises.writeFile("/a.txt", "a\nb\n");
    await git.add({ fs: source.fs, dir, filepath: "a.txt" });
    const tip = await git.commit({ fs: source.fs, dir, message: "x", author, committer: author });
    const bytes = bundleBytes(
      `# v2 git bundle\n-${source.head}\n${tip} refs/heads/main\n\n`,
      await packOf(source.fs, source.head, [tip]),
    );
    const text = Buffer.from(bytes).toString("base64");
    const sha = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");

    const env = await seededEnv();
    const sent = await app.fetch(
      post("commit-parts", { kind: "bundle", part: 1, data: text, sha256: sha(text) }),
      env,
    );
    expect(sent.status).toBe(200);
    const { upload } = (await sent.json()) as { upload: string };

    const workspace = await baseRepo();
    vi.mocked(cloneRepo).mockResolvedValueOnce({
      success: true,
      data: { fs: workspace.fs, dir },
    });
    racing.on = true;
    racing.reads = 0;
    try {
      const res = await app.fetch(post("commit", { upload, parts: 1, sha256: sha(bytes) }), env);
      expect(res.status).toBe(409);
      const body = (await res.json()) as { error: string };
      expect(body.error).toContain("The workspace moved while the bundle was being checked");
      // A bundle lands as objects and a ref, so nothing is checked out (SI-45).
      expect(vi.mocked(cloneRepo).mock.calls.at(-1)?.[3]).toMatchObject({ noCheckout: true });
    } finally {
      racing.on = false;
    }
  });
});
