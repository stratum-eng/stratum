import { describe, expect, it, vi } from "vitest";
import { MAX_FILES, MAX_FILE_BYTES, MAX_TOTAL_BYTES } from "../src/deploy/limits";
import {
  DeployTree,
  MAX_CONFIG_BYTES,
  MAX_DIRS,
  MAX_TREE_BYTES,
  deployDirKey,
  deployLimitFailure,
  deployTreeFromFiles,
  readDeployTreeNative,
} from "../src/deploy/native-tree";
import type { ArtifactsNamespace, ArtifactsTreeEntry } from "../src/types";
import type { Logger } from "../src/utils/logger";

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: vi.fn(() => logger),
};

const REMOTE = "https://acct.artifacts.cloudflare.net/git/ns/app.git";
const SHA = "c".repeat(40);
const CONFIG = [".stratum/policy.yaml", ".stratum/ci.yaml"];

/** Bytes read from fake blobs, so a test can show a large blob never was. */
let blobReads = 0;

/** A blob of `text`, reporting `size` (its real length unless given). */
function fakeBlob(text: string, size?: number): Blob {
  const bytes = new TextEncoder().encode(text);
  return {
    size: size ?? bytes.byteLength,
    arrayBuffer: async () => {
      blobReads++;
      return bytes.buffer;
    },
  } as unknown as Blob;
}

type Node = { [name: string]: Node | string | { gitlink: true } | { size: number } };

/**
 * An Artifacts binding over a tree described as nested objects: a string is a
 * file's text, `{ size }` a file of that size, `{ gitlink: true }` a submodule.
 * Paths double as object ids, so the tree needs no hashing.
 */
function binding(root: Node, opts: { commitMissing?: boolean } = {}) {
  const trees = new Map<string, ArtifactsTreeEntry[]>();
  const blobs = new Map<string, Blob>();
  const walk = (node: Node, id: string) => {
    const entries: ArtifactsTreeEntry[] = [];
    for (const [name, child] of Object.entries(node)) {
      const childId = `${id}/${name}`;
      if (typeof child === "string") {
        blobs.set(childId, fakeBlob(child));
        entries.push({ name, mode: "100644", hash: childId, type: "blob" });
      } else if ("gitlink" in child) {
        entries.push({ name, mode: "160000", hash: childId, type: "gitlink" });
      } else if ("size" in child && typeof child.size === "number") {
        blobs.set(childId, fakeBlob("x", child.size));
        entries.push({ name, mode: "100644", hash: childId, type: "blob" });
      } else {
        walk(child as Node, childId);
        entries.push({ name, mode: "40000", hash: childId, type: "tree" });
      }
    }
    trees.set(id, entries);
  };
  walk(root, "root");
  const readTree = vi.fn(async (hash: string) => trees.get(hash) ?? null);
  const artifacts = {
    get: async () => ({
      info: async () => ({ name: "app", remote: REMOTE, defaultBranch: "main" }),
      readCommit: async (hash: string) => (opts.commitMissing ? null : { hash, treeHash: "root" }),
      readTree,
      readBlob: async (hash: string) => blobs.get(hash) ?? null,
      readFile: async ({ path }: { path: string }) => blobs.get(`root/${path}`) ?? null,
    }),
  } as unknown as ArtifactsNamespace;
  return { artifacts, readTree };
}

const text = (bytes: Uint8Array | undefined) =>
  bytes === undefined ? undefined : new TextDecoder().decode(bytes);

describe("readDeployTreeNative", () => {
  it("reads the config files and each deploy's dir, and nothing else", async () => {
    const { artifacts } = binding({
      ".stratum": { "policy.yaml": "deploys: []", "ci.yaml": "deploy: []" },
      dist: { "index.html": "<h1>hi</h1>", assets: { "app.js": "run()" } },
      src: { "huge.ts": "never read" },
      vendor: { lib: { gitlink: true } },
    });
    let seen: string[] = [];
    const dirsFor = (config: ReadonlyMap<string, Uint8Array>) => {
      seen = [...config.keys()].sort();
      return ["dist/"];
    };
    const result = await readDeployTreeNative(artifacts, REMOTE, SHA, CONFIG, dirsFor, logger);
    if (!result.success) throw result.error;
    const tree = result.data;
    expect(tree).toBeInstanceOf(DeployTree);
    expect([...tree.keys()].sort()).toEqual([
      ".stratum/ci.yaml",
      ".stratum/policy.yaml",
      "dist/assets/app.js",
      "dist/index.html",
    ]);
    expect(text(tree.get("dist/index.html"))).toBe("<h1>hi</h1>");
    // The dirs are found from the config files, read first.
    expect(seen).toEqual(CONFIG.slice().sort());
    expect(tree.limitFailures.size).toBe(0);
  });

  it("reads the whole tree, without submodules, for a deploy with no dir", async () => {
    const { artifacts } = binding({
      "index.html": "hi",
      sub: { "a.txt": "a" },
      vendor: { gitlink: true },
    });
    const result = await readDeployTreeNative(
      artifacts,
      REMOTE,
      SHA,
      CONFIG,
      () => [undefined],
      logger,
    );
    if (!result.success) throw result.error;
    expect([...result.data.keys()].sort()).toEqual(["index.html", "sub/a.txt"]);
  });

  it("reads no files for a dir that is not in the tree, and records no failure", async () => {
    const { artifacts } = binding({ "index.html": "hi" });
    const result = await readDeployTreeNative(
      artifacts,
      REMOTE,
      SHA,
      CONFIG,
      () => ["build"],
      logger,
    );
    if (!result.success) throw result.error;
    expect(result.data.size).toBe(0);
    expect(result.data.limitFailures.size).toBe(0);
  });

  it("stops listing a dir past the file limit and records it", async () => {
    const many: Node = {};
    for (let i = 0; i <= MAX_FILES; i++) many[`f${i}.txt`] = "x";
    const { artifacts } = binding({ dist: many });
    blobReads = 0;
    const result = await readDeployTreeNative(
      artifacts,
      REMOTE,
      SHA,
      CONFIG,
      () => ["dist"],
      logger,
    );
    if (!result.success) throw result.error;
    expect(deployLimitFailure(result.data, "dist/")).toContain(`more than ${MAX_FILES}`);
    expect(blobReads).toBe(0);
  });

  it("names the directory limit, not the file limit, for a deeply nested dir", async () => {
    let nested: Node = { "only.txt": "x" };
    for (let i = 0; i < MAX_DIRS; i++) nested = { [`d${i}`]: nested };
    const { artifacts } = binding({ dist: nested });
    const result = await readDeployTreeNative(
      artifacts,
      REMOTE,
      SHA,
      CONFIG,
      () => ["dist"],
      logger,
    );
    if (!result.success) throw result.error;
    expect(deployLimitFailure(result.data, "dist")).toBe(
      `too many directories: more than ${MAX_DIRS} under "dist", over the ${MAX_DIRS}-directory deploy limit`,
    );
  });

  it("refuses a wide dir as soon as the directories it lists pass the limit", async () => {
    const wide: Node = {};
    for (let i = 0; i < MAX_DIRS; i++) wide[`d${i}`] = { "x.txt": "x" };
    const { artifacts, readTree } = binding({ dist: wide });
    const result = await readDeployTreeNative(
      artifacts,
      REMOTE,
      SHA,
      CONFIG,
      () => ["dist"],
      logger,
    );
    if (!result.success) throw result.error;
    expect(deployLimitFailure(result.data, "dist")).toContain("too many directories");
    // This fake has no recursive listing (SI-349), so one listing attempt
    // answers null and the walk reads the root, then "dist" itself: none of
    // its 2,000 children is read.
    expect(readTree).toHaveBeenCalledTimes(3);
  });

  it("records a config file over its limit and reads no dir", async () => {
    const { artifacts, readTree } = binding({
      ".stratum": { "policy.yaml": { size: MAX_CONFIG_BYTES + 1 } },
      dist: { "index.html": "hi" },
    });
    const dirsFor = vi.fn(() => ["dist"]);
    const result = await readDeployTreeNative(artifacts, REMOTE, SHA, CONFIG, dirsFor, logger);
    if (!result.success) throw result.error;
    expect(result.data.configFailure).toBe(
      `.stratum/policy.yaml is ${MAX_CONFIG_BYTES + 1} bytes, over the ${MAX_CONFIG_BYTES}-byte limit for a config file`,
    );
    expect(dirsFor).not.toHaveBeenCalled();
    expect(readTree).not.toHaveBeenCalled();
  });

  it("refuses a file over the per-file limit without reading its bytes", async () => {
    const { artifacts } = binding({ dist: { "big.bin": { size: MAX_FILE_BYTES + 1 } } });
    blobReads = 0;
    const result = await readDeployTreeNative(
      artifacts,
      REMOTE,
      SHA,
      CONFIG,
      () => ["dist"],
      logger,
    );
    if (!result.success) throw result.error;
    expect(deployLimitFailure(result.data, "dist")).toBe(
      `"big.bin" is ${MAX_FILE_BYTES + 1} bytes, over the ${MAX_FILE_BYTES}-byte per-file deploy limit`,
    );
    expect(blobReads).toBe(0);
  });

  it("stops reading once the dir is over the total size limit", async () => {
    const files: Node = {};
    const each = MAX_FILE_BYTES;
    for (let i = 0; i < Math.ceil(MAX_TOTAL_BYTES / each) + 2; i++) files[`f${i}`] = { size: each };
    const { artifacts } = binding({ dist: files });
    const result = await readDeployTreeNative(
      artifacts,
      REMOTE,
      SHA,
      CONFIG,
      () => ["dist"],
      logger,
    );
    if (!result.success) throw result.error;
    expect(deployLimitFailure(result.data, "dist")).toContain(
      `over the ${MAX_TOTAL_BYTES}-byte total limit`,
    );
  });

  it("keeps one dir's limit failure from touching another dir", async () => {
    const { artifacts } = binding({
      big: { "huge.bin": { size: MAX_FILE_BYTES + 1 } },
      site: { "index.html": "hi" },
    });
    const result = await readDeployTreeNative(
      artifacts,
      REMOTE,
      SHA,
      CONFIG,
      () => ["big", "site"],
      logger,
    );
    if (!result.success) throw result.error;
    expect(deployLimitFailure(result.data, "big")).toBeDefined();
    expect(deployLimitFailure(result.data, "site")).toBeUndefined();
    expect(text(result.data.get("site/index.html"))).toBe("hi");
  });

  it("caps the bytes read across every dir, and shares files two dirs both hold", async () => {
    const dir = (count: number): Node => {
      const files: Node = {};
      for (let i = 0; i < count; i++) files[`f${i}`] = { size: MAX_FILE_BYTES };
      return files;
    };
    const perDir = Math.floor(MAX_TOTAL_BYTES / MAX_FILE_BYTES);
    const { artifacts } = binding({ a: dir(perDir), b: dir(perDir), c: dir(perDir) });
    const result = await readDeployTreeNative(
      artifacts,
      REMOTE,
      SHA,
      CONFIG,
      // "a" twice (once with a slash) is one read, not two.
      () => ["a", "a/", "b", "c"],
      logger,
    );
    if (!result.success) throw result.error;
    expect(deployLimitFailure(result.data, "a")).toBeUndefined();
    expect(deployLimitFailure(result.data, "b")).toBeUndefined();
    expect(deployLimitFailure(result.data, "c")).toContain(`over the ${MAX_TREE_BYTES}-byte limit`);
    expect(result.data.bytesRead).toBeLessThanOrEqual(MAX_TREE_BYTES);
  });

  it("fails, so the runner clones, when the commit is not in the repository", async () => {
    const { artifacts } = binding({ "index.html": "hi" }, { commitMissing: true });
    const result = await readDeployTreeNative(
      artifacts,
      REMOTE,
      SHA,
      CONFIG,
      () => [undefined],
      logger,
    );
    expect(result.success).toBe(false);
  });

  it("fails for a remote that is not an Artifacts repo", async () => {
    const { artifacts } = binding({ "index.html": "hi" });
    const result = await readDeployTreeNative(
      artifacts,
      "https://github.com/acme/app.git",
      SHA,
      CONFIG,
      () => [undefined],
      logger,
    );
    expect(result.success).toBe(false);
  });
});

describe("deployTreeFromFiles (the clone fallback)", () => {
  const enc = (n: number) => new Uint8Array(n);
  const config = new Map([[".stratum/policy.yaml", new TextEncoder().encode("p")]]);

  it("keeps the config files and each dir, and drops everything else", () => {
    const files = new Map([
      ...config,
      ["dist/index.html", enc(3)],
      ["dist/a/b.js", enc(2)],
      ["src/huge.ts", enc(5)],
    ]);
    const tree = deployTreeFromFiles(files, CONFIG, () => ["dist/"]);
    expect([...tree.keys()].sort()).toEqual([
      ".stratum/policy.yaml",
      "dist/a/b.js",
      "dist/index.html",
    ]);
    expect(tree.bytesRead).toBe(5);
  });

  it("applies the same limits, with the same reasons, as the native read", () => {
    const many = new Map<string, Uint8Array>();
    for (let i = 0; i <= MAX_FILES; i++) many.set(`dist/f${i}`, enc(1));
    expect(
      deployLimitFailure(
        deployTreeFromFiles(many, CONFIG, () => ["dist"]),
        "dist",
      ),
    ).toBe(
      `too many files: more than ${MAX_FILES} under "dist", over the ${MAX_FILES}-file deploy limit`,
    );

    const deep = `dist/${Array.from({ length: MAX_DIRS }, (_, i) => `d${i}`).join("/")}/x`;
    const nested = deployTreeFromFiles(new Map([[deep, enc(1)]]), CONFIG, () => ["dist"]);
    expect(deployLimitFailure(nested, "dist")).toContain("too many directories");

    const big = new Map([["big.bin", enc(MAX_FILE_BYTES + 1)]]);
    expect(
      deployLimitFailure(
        deployTreeFromFiles(big, CONFIG, () => [undefined]),
        "",
      ),
    ).toBe(
      `"big.bin" is ${MAX_FILE_BYTES + 1} bytes, over the ${MAX_FILE_BYTES}-byte per-file deploy limit`,
    );
  });

  it("records a config file over its limit, as the native read does", () => {
    const files = new Map([[".stratum/ci.yaml", enc(MAX_CONFIG_BYTES + 1)]]);
    const tree = deployTreeFromFiles(files, CONFIG, () => ["dist"]);
    expect(tree.configFailure).toContain("over the 1048576-byte limit for a config file");
  });

  it("caps the bytes across every dir at one merge", () => {
    const files = new Map<string, Uint8Array>();
    const perDir = Math.floor(MAX_TOTAL_BYTES / MAX_FILE_BYTES);
    for (const d of ["a", "b", "c"])
      for (let i = 0; i < perDir; i++) files.set(`${d}/f${i}`, enc(MAX_FILE_BYTES));
    const tree = deployTreeFromFiles(files, CONFIG, () => ["a", "b", "c"]);
    expect(deployLimitFailure(tree, "b")).toBeUndefined();
    expect(deployLimitFailure(tree, "c")).toContain(`over the ${MAX_TREE_BYTES}-byte limit`);
    expect(tree.has("c/f0")).toBe(false);
  });
});

describe("deployDirKey and deployLimitFailure", () => {
  it("treats a trailing slash and no dir the way the targets do", () => {
    expect(deployDirKey("dist/")).toBe("dist");
    expect(deployDirKey(undefined)).toBe("");
    const tree = new DeployTree();
    tree.limitFailures.set("", "too big");
    expect(deployLimitFailure(tree, undefined)).toBe("too big");
    expect(deployLimitFailure(new Map(), undefined)).toBeUndefined();
  });
});
