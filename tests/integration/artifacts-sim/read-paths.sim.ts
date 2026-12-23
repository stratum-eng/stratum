/**
 * SI-417: the native read paths against the clone paths, both reading one
 * fixture repository in the local Artifacts simulator. Continues SI-412
 * (`native-diff-parity.sim.ts`).
 *
 * One project repo is pushed with real `git` before the cases run: a linear
 * `main` with a lightweight and an annotated tag, a branch with a slash in its
 * name, a branch without a policy file and one with a policy file over the
 * policy check's size limit, and a branch whose history has merges (SI-425).
 * Each case asks a native reader (through the
 * production-shaped binding) and the clone reader it replaces (through the
 * simulator's own git smart HTTP) the same question and requires the same
 * answer. Where the clone path cannot take the ref at all, real `git` in the
 * work tree that pushed the history is the reference instead.
 *
 * Every case also checks that the native read stayed native: nothing tried to
 * reach a host other than 127.0.0.1 (a fallback clone of a production-form
 * remote would), and every repo handle the code under test opened was
 * disposed. Run with `npm run test:artifacts-sim`; see README.md.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { POLICY_CHECK_MAX_BYTES } from "../../../src/evaluation/policy-check";
import { loadPolicy } from "../../../src/evaluation/policy-loader";
import {
  getCommitLogPreferNative,
  readRepoViewNative,
  walkCommitLogNative,
} from "../../../src/storage/artifacts-reads";
import {
  createHttpClient,
  getCommitLog,
  type HttpClient,
  listRepoBranches,
  listRepoTags,
  loadRepoView,
  readAdvertisedRefs,
  type TagDetailCache,
  type TagDetails,
} from "../../../src/storage/git-ops";
import {
  type RepoToken,
  readFilesAtBranchNative,
  readRefsNative,
  toArtifactsRef,
  withNativeRepo,
} from "../../../src/storage/native-reads";
import { resolveTagDetailsNative } from "../../../src/storage/native-repo-checks";
import { getFileContent } from "../../../src/ui/file-content";
import { AppError } from "../../../src/utils/errors";
import type { Logger } from "../../../src/utils/logger";
import { err, ok } from "../../../src/utils/result";
import { productionRemote, type Simulator, startSimulator, type WorkTree } from "./simulator";

const REPO = "read-paths";
const NATIVE_REMOTE = productionRemote(REPO);
/** Passed where a native read takes a token it must not need. */
const NO_TOKEN = "native-reads-need-no-token";

/** Log lines the code under test wrote in the current case, as `level: message`. */
let logged: string[] = [];
const logger: Logger = {
  trace: () => {},
  debug: () => {},
  info: (msg) => logged.push(`info: ${msg}`),
  warn: (msg) => logged.push(`warn: ${msg}`),
  error: (msg) => logged.push(`error: ${msg}`),
  fatal: (msg) => logged.push(`fatal: ${msg}`),
  child: () => logger,
};

let sim: Simulator;
let tree: WorkTree;
let remote: string;
let token: string;

/** Hosts other than 127.0.0.1 something tried to fetch in the current case. */
let refusedHosts: string[] = [];
const realFetch = globalThis.fetch;

/** The shas real git gave the fixture's commits and tags. */
const sha: Record<string, string> = {};

const lines = (n: number, tag: string) =>
  `${Array.from({ length: n }, (_, i) => `${tag} line ${i}`).join("\n")}\n`;

const POLICY = "evaluators:\n  - type: diff\nminScore: 0.8\nrequireAll: true\n";
/** Valid YAML over the policy check's limit: a long comment, then a stricter policy. */
const BIG_POLICY = `${"# padding to push the file over the size limit\n".repeat(
  Math.ceil((POLICY_CHECK_MAX_BYTES + 4096) / 48),
)}evaluators:\n  - type: diff\nminScore: 0.9\nrequireAll: true\n`;

/** Builds the fixture history in `tree` and pushes every branch and tag. */
async function pushFixture(): Promise<void> {
  tree.write("README.md", "# Read paths\n\nFirst version.\n");
  tree.write("src/index.ts", lines(20, "index"));
  tree.write("docs/guide.md", lines(10, "guide"));
  tree.write(".stratum/policy.yaml", POLICY);
  sha.c1 = await tree.commit("Initial commit");
  tree.write("src/lib/util.ts", "export const util = 1;\n");
  sha.c2 = await tree.commit("Add the lib");
  await tree.git(["tag", "v1.0"]);
  tree.write("docs/guide.md", lines(12, "guide"));
  sha.c3 = await tree.commit("Extend the guide\n\nWith a body that the log trims.");
  await tree.git(["tag", "-a", "v2.0", "-m", "Second release\n\nRelease notes."]);
  sha.tagObject = (await tree.git(["rev-parse", "v2.0"])).trim();
  tree.write("src/index.ts", lines(24, "index"));
  sha.c4 = await tree.commit("Grow the index");
  tree.write("README.md", "# Read paths\n\nSecond version.\n");
  sha.c5 = await tree.commit("Edit the readme");
  tree.write("src/lib/util.ts", "export const util = 2;\n");
  sha.c6 = await tree.commit("Bump util");

  await tree.git(["checkout", "-q", "-b", "feature/login", sha.c2]);
  tree.write("src/login.ts", "export const login = true;\n");
  tree.write("README.md", "# Read paths\n\nOn the login branch.\n");
  sha.login = await tree.commit("Add login");

  await tree.git(["checkout", "-q", "-b", "no-policy", sha.c6]);
  await tree.git(["rm", "-q", ".stratum/policy.yaml"]);
  sha.noPolicy = await tree.commit("Remove the policy");

  await tree.git(["checkout", "-q", "-b", "big-policy", sha.c6]);
  tree.write(".stratum/policy.yaml", BIG_POLICY);
  sha.bigPolicy = await tree.commit("A policy over the size limit");

  await pushMergeHistory();

  await tree.git(["checkout", "-q", "main"]);
  await tree.push(remote, token, "refs/heads/*:refs/heads/*");
  await tree.push(remote, token, "refs/tags/*:refs/tags/*");
}

/** Commits everything staged, with `at` as its author and committer date. */
async function commitAt(message: string, at: string): Promise<string> {
  await tree.git(["add", "-A"]);
  await tree.git(["commit", "-q", "-m", message], dated(at));
  return tree.head();
}

const dated = (at: string) => ({ GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at });

/**
 * The branch `merged` (SI-425): off `c3`, a side line of two commits whose
 * dates interleave with the branch's own, merged in with `--no-ff`; then
 * `main` merged in, which brings `c4` to `c6`, all dated like `c1` to `c3`
 * (every fixture commit above shares one date), so equal dates are ordered by
 * the walk's tie rule. The side commits are made on a detached HEAD, so no
 * other branch is pushed.
 */
async function pushMergeHistory(): Promise<void> {
  await tree.git(["checkout", "-q", "-b", "merged", sha.c3 as string]);
  tree.write("merged/one.txt", "one\n");
  sha.m1 = await commitAt("Merged branch: one", "2026-12-01T12:10:00Z");
  await tree.git(["checkout", "-q", "--detach", sha.c3 as string]);
  tree.write("side/a.txt", "a\n");
  sha.s1 = await commitAt("Side: a", "2026-12-01T12:05:00Z");
  tree.write("side/b.txt", "b\n");
  sha.s2 = await commitAt("Side: b", "2026-12-01T12:15:00Z");
  await tree.git(["checkout", "-q", "merged"]);
  tree.write("merged/two.txt", "two\n");
  sha.m2 = await commitAt("Merged branch: two", "2026-12-01T12:20:00Z");
  await tree.git(
    ["merge", "-q", "--no-ff", "-m", "Merge the side line", sha.s2 as string],
    dated("2026-12-01T12:30:00Z"),
  );
  sha.mergeSide = await tree.head();
  tree.write("merged/three.txt", "three\n");
  sha.m3 = await commitAt("Merged branch: three", "2026-12-01T12:40:00Z");
  await tree.git(
    ["merge", "-q", "--no-ff", "-m", "Merge main", "main"],
    dated("2026-12-01T12:50:00Z"),
  );
  sha.mergeMain = await tree.head();
  tree.write("merged/four.txt", "four\n");
  sha.m4 = await commitAt("Merged branch: four", "2026-12-01T13:00:00Z");
}

beforeAll(async () => {
  sim = await startSimulator();
  // A native read that fell back would clone `https://sim.artifacts.cloudflare.net`.
  // Refuse it, and anything else off this machine, and record it.
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
      refusedHosts.push(url.origin);
      return Promise.reject(new Error(`artifacts-sim: refusing to fetch ${url.origin}`));
    }
    return realFetch(input, init);
  }) as typeof fetch;
  const created = await sim.artifacts.create(REPO);
  remote = created.remote;
  token = created.token;
  tree = await sim.workTree(REPO);
  await pushFixture();
}, 60_000);

afterAll(async () => {
  globalThis.fetch = realFetch;
  await sim?.dispose();
});

/** The handle counts when the current case started. */
let handlesAtStart = { opened: 0, disposed: 0 };

beforeEach(() => {
  handlesAtStart = { ...sim.handles };
  refusedHosts = [];
  logged = [];
});

afterEach(() => {
  // The native reads stayed native: no clone of a production-form remote...
  expect(refusedHosts).toEqual([]);
  // ...and every repo handle this case's reads opened was released.
  expect(sim.handles.disposed - handlesAtStart.disposed).toBe(
    sim.handles.opened - handlesAtStart.opened,
  );
});

/** A clone-path fallback the native read must not have logged. */
const fellBack = () => logged.filter((line) => /falling back/i.test(line));

describe("the policy file read (loadPolicy)", () => {
  const both = async (branch: string) => {
    const native = await loadPolicy(NATIVE_REMOTE, NO_TOKEN, logger, branch, undefined, {
      artifacts: sim.productionShaped,
    });
    expect(fellBack()).toEqual([]);
    const cloned = await loadPolicy(remote, token, logger, branch);
    expect(native).toEqual(cloned);
    return native;
  };

  it("present", async () => {
    const policy = await both("main");
    expect(policy.source).toBe("repository");
    expect(policy.minScore).toBe(0.8);
    expect(policy.absent).toBeUndefined();
  });

  it("absent", async () => {
    const policy = await both("no-policy");
    expect(policy.absent).toBe(true);
    expect(policy.source).toBe("none");
  });

  it("over the policy check's size limit", async () => {
    expect(new TextEncoder().encode(BIG_POLICY).byteLength).toBeGreaterThan(POLICY_CHECK_MAX_BYTES);
    const policy = await both("big-policy");
    // The loader itself has no size limit: the whole file is read and parsed.
    expect(policy.source).toBe("repository");
    expect(policy.minScore).toBe(0.9);
    expect(policy.configError).toBeUndefined();
  });
});

/** What real git says the repo view at `ref` is: the reference for refs a clone cannot take. */
async function viewByGit(ref: string, depth = 20) {
  const headSha = (await tree.git(["rev-parse", `${ref}^{commit}`])).trim();
  const files = (await tree.git(["ls-tree", "-r", "--name-only", headSha]))
    .split("\n")
    .filter(Boolean)
    .sort();
  // Full history, as the readers list it since SI-425 (these refs are linear).
  const commits = (await tree.git(["log", `-n${depth}`, "--format=%H", headSha]))
    .split("\n")
    .filter(Boolean);
  const readme = await tree.git(["show", `${headSha}:README.md`]);
  return { headSha, files, commits, readme };
}

describe("the repo view and file content at each kind of ref", () => {
  /** The native view at `ref`, with its file list sorted (order is not significant). */
  const nativeView = async (ref: string) => {
    const view = await readRepoViewNative(sim.productionShaped, NATIVE_REMOTE, logger, ref);
    if (!view.success) throw new Error(`native view at ${ref} failed: ${view.error.message}`);
    return { ...view.data, files: [...(view.data.files ?? [])].sort() };
  };
  const clonedView = async (ref: string) => {
    const view = await loadRepoView(remote, token, logger, ref);
    if (!view.success) throw new Error(`clone view at ${ref} failed: ${view.error.message}`);
    return { ...view.data, files: [...(view.data.files ?? [])].sort() };
  };
  const nativeFile = (path: string, ref: string) =>
    getFileContent(NATIVE_REMOTE, NO_TOKEN, path, logger, ref, sim.productionShaped);
  const clonedFile = (path: string, ref: string) =>
    getFileContent(remote, token, path, logger, ref);

  /**
   * Native and clone agree on the view at `ref`, and on the content of each of
   * `paths` there (the README is already in the view).
   */
  const sameAtRef = async (ref: string, expectedHead: string, paths: string[]) => {
    const native = await nativeView(ref);
    const cloned = await clonedView(ref);
    expect(native).toEqual(cloned);
    expect(native.headSha).toBe(expectedHead);
    expect(native.complete).toBe(true);
    for (const path of paths) {
      expect(await nativeFile(path, ref)).toEqual(await clonedFile(path, ref));
    }
    expect(fellBack()).toEqual([]);
    return native;
  };

  it("the default branch", async () => {
    const view = await sameAtRef("main", sha.c6 as string, ["src/index.ts", "no/such/file.ts"]);
    expect(await nativeFile("no/such/file.ts", "main")).toEqual({
      success: true,
      data: { kind: "not-found" },
    });
    expect(view.readme).toBe("# Read paths\n\nSecond version.\n");
    expect(view.commits.map((c) => c.sha)).toEqual((await viewByGit("main")).commits);
  });

  it("a branch name with a slash", async () => {
    const view = await sameAtRef("feature/login", sha.login as string, ["src/login.ts"]);
    expect(view.files).toContain("src/login.ts");
    expect(view.readme).toContain("login branch");
  });

  it("a lightweight and an annotated tag", async () => {
    await sameAtRef("v1.0", sha.c2 as string, []);
    const view = await sameAtRef("v2.0", sha.c3 as string, ["docs/guide.md"]);
    // The annotated tag reads as the commit it peels to, never the tag object.
    expect(view.headSha).not.toBe(sha.tagObject);
    expect(view.commits[0]?.message).toBe("Extend the guide\n\nWith a body that the log trims.");
  });

  it("a full commit hash", async () => {
    // The clone path cannot clone a commit hash (it clones a named ref), so real
    // git, which pushed the history, is the reference here.
    const hash = sha.c4 as string;
    const native = await nativeView(hash);
    const git = await viewByGit(hash);
    expect(native.headSha).toBe(git.headSha);
    expect(native.files).toEqual(git.files);
    expect(native.commits.map((c) => c.sha)).toEqual(git.commits);
    expect(native.readme).toBe(git.readme);
    const content = await nativeFile("src/index.ts", hash);
    expect(content).toEqual({
      success: true,
      data: { kind: "content", value: lines(24, "index") },
    });
    expect(await nativeFile("no/such/file.ts", hash)).toEqual({
      success: true,
      data: { kind: "not-found" },
    });
    expect(fellBack()).toEqual([]);
  });
});

/**
 * An HTTP client for the native side of the tag listing: a production-form
 * remote's clone is sent to the simulator instead (same repo, same path), so
 * the listing's own clone step runs for real. Every other host is refused.
 */
function routedToSimulator(): { client: HttpClient; requests: string[] } {
  const base = createHttpClient();
  const sim = new URL(remote);
  const requests: string[] = [];
  return {
    requests,
    client: {
      request(args) {
        const url = new URL(args.url);
        if (url.origin !== new URL(NATIVE_REMOTE).origin) {
          throw new Error(`artifacts-sim: not routing ${url.origin}`);
        }
        url.protocol = sim.protocol;
        url.host = sim.host;
        requests.push(url.pathname);
        return base.request({ ...args, url: url.toString() });
      },
    },
  };
}

describe("branch and tag listing", () => {
  it("the refs: listRefs against the ref handshake", async () => {
    const native = await readRefsNative(sim.productionShaped, NATIVE_REMOTE, logger);
    const handshake = await readAdvertisedRefs(remote, token, logger);
    if (!native.success || !handshake.success) throw new Error("a ref read failed");
    const { native: flag, ...refs } = native.data;
    expect(flag).toBe(true);
    expect(refs).toEqual(handshake.data);
    expect(refs.branches).toEqual({
      main: sha.c6,
      "feature/login": sha.login,
      "no-policy": sha.noPolicy,
      "big-policy": sha.bigPolicy,
      merged: sha.m4,
    });
    expect(refs.tags).toEqual({ "v1.0": sha.c2, "v2.0": sha.tagObject });
    expect(refs.peeledTags).toEqual({ "v2.0": sha.c3 });
  });

  it("branches", async () => {
    // Read with listRefs alone: the handshake fallback would need a token and HTTP.
    const noMint: RepoToken = async () =>
      err(new AppError("a native branch listing must not mint a token", "TEST", 500));
    const noHttp: HttpClient = {
      request: () => {
        throw new Error("a native branch listing must not make a git request");
      },
    };
    const native = await listRepoBranches(NATIVE_REMOTE, noMint, logger, "main", noHttp, {
      artifacts: sim.productionShaped,
    });
    const cloned = await listRepoBranches(remote, token, logger, "main");
    expect(native).toEqual(cloned);
    expect(native.success && native.data.branches.map((b) => b.name)).toEqual([
      "big-policy",
      "feature/login",
      "main",
      "merged",
      "no-policy",
    ]);
    expect(logged.filter((line) => line.includes("listRefs unavailable"))).toEqual([]);
  });

  it("tags, one of them annotated", async () => {
    const stored = new Map<string, TagDetails>();
    const cache: TagDetailCache = {
      get: async (oid) => stored.get(oid) ?? null,
      put: async (oid, details) => {
        stored.set(oid, details);
      },
    };
    const resolved: string[] = [];
    const routed = routedToSimulator();
    const mint: RepoToken = async () => ok(token);
    const listNatively = () =>
      listRepoTags(NATIVE_REMOTE, mint, logger, routed.client, {
        artifacts: sim.productionShaped,
        detailCache: cache,
        resolveDetails: async (oids) => {
          const result = await resolveTagDetailsNative(
            sim.productionShaped,
            NATIVE_REMOTE,
            oids,
            logger,
          );
          if (!result.success) return null;
          resolved.push(...result.data.keys());
          return result.data;
        },
      });
    const native = await listNatively();
    const cloned = await listRepoTags(remote, token, logger);
    expect(native).toEqual(cloned);
    if (!native.success) throw new Error(native.error.message);
    const [light, annotated] = native.data.tags;
    expect(light).toMatchObject({ name: "v1.0", annotated: false, targetSha: sha.c2 });
    expect(annotated).toMatchObject({
      name: "v2.0",
      oid: sha.tagObject,
      annotated: true,
      targetSha: sha.c3,
      message: "Second release\n\nRelease notes.",
      tagger: "Sim Author <author@sim.invalid>",
    });
    // The simulator does not hand over the tag object (see README.md), so the
    // annotated tag was resolved by the listing's own clone, routed to the
    // simulator, and stored; the lightweight one never needed reading.
    expect(resolved).toEqual([]);
    expect(routed.requests.length).toBeGreaterThan(0);
    expect(stored.get(sha.tagObject as string)).toMatchObject({ annotated: true });
    // A second listing is answered from listRefs and the cache: no clone.
    routed.requests.length = 0;
    expect(await listNatively()).toEqual(native);
    expect(routed.requests).toEqual([]);
  });
});

describe("the commit log", () => {
  it("with a limit, on two branches", async () => {
    for (const [branch, depth] of [
      ["main", 4],
      ["feature/login", 10],
    ] as const) {
      const native = await getCommitLogPreferNative(
        sim.productionShaped,
        NATIVE_REMOTE,
        NO_TOKEN,
        logger,
        depth,
        branch,
      );
      const cloned = await getCommitLog(remote, token, logger, depth, branch);
      expect(native).toEqual(cloned);
      expect(fellBack()).toEqual([]);
      if (!native.success) throw new Error(native.error.message);
      const git = await tree.git(["log", `-n${depth}`, "--format=%H", branch]);
      expect(native.data.map((c) => c.sha)).toEqual(git.split("\n").filter(Boolean));
    }
  });

  it("with an offset", async () => {
    const page = async (offset: number, limit: number) => {
      const read = await withNativeRepo(sim.productionShaped, NATIVE_REMOTE, logger, async (repo) =>
        (await repo.log({ ref: await toArtifactsRef(repo, "main"), limit, offset })).map(
          (c) => c.hash,
        ),
      );
      if (!read.success) throw new Error(read.error.message);
      return read.data;
    };
    const cloned = await getCommitLog(remote, token, logger, 50, "main");
    if (!cloned.success) throw new Error(cloned.error.message);
    const all = cloned.data.map((c) => c.sha);
    expect(all).toHaveLength(6);
    for (const [offset, limit] of [
      [0, 2],
      [2, 2],
      [4, 5],
      [40, 3],
    ] as const) {
      const native = await page(offset, limit);
      expect(native).toEqual(all.slice(offset, offset + limit));
      const git = (
        await tree.git([
          "log",
          "--first-parent",
          `--skip=${offset}`,
          `-n${limit}`,
          "--format=%H",
          "main",
        ])
      )
        .split("\n")
        .filter(Boolean);
      expect(native).toEqual(git);
    }
  });
});

describe("the commit log on a history with merges (SI-425)", () => {
  /**
   * `merged`'s whole history as all three readers list it: by date, the side
   * commits between the branch's own, and the equal dates (c1 to c6) in the
   * order they were queued.
   */
  const MERGED_ORDER = [
    "m4",
    "mergeMain",
    "m3",
    "mergeSide",
    "m2",
    "s2",
    "m1",
    "s1",
    "c6",
    "c3",
    "c5",
    "c2",
    "c4",
    "c1",
  ];

  /** `git log`'s own answer: every reachable commit, not only first parents. */
  const gitLog = async (ref: string, limit: number, skip = 0) =>
    (await tree.git(["log", `--skip=${skip}`, `-n${limit}`, "--format=%H", ref]))
      .split("\n")
      .filter(Boolean);

  it("lists the merged-in commits, in the clone path's and git's order", async () => {
    const native = await getCommitLogPreferNative(
      sim.productionShaped,
      NATIVE_REMOTE,
      NO_TOKEN,
      logger,
      50,
      "merged",
    );
    const cloned = await getCommitLog(remote, token, logger, 50, "merged");
    expect(native).toEqual(cloned);
    expect(fellBack()).toEqual([]);
    if (!native.success) throw new Error(native.error.message);
    const order = native.data.map((c) => c.sha);
    expect(order).toEqual(await gitLog("merged", 50));
    expect(order).toEqual(MERGED_ORDER.map((label) => sha[label]));
  });

  it("gives the same page as the clone path and git at each limit and offset", async () => {
    const page = async (limit: number, offset: number) => {
      const read = await withNativeRepo(sim.productionShaped, NATIVE_REMOTE, logger, async (repo) =>
        (await walkCommitLogNative(repo, await toArtifactsRef(repo, "merged"), limit, offset)).map(
          (c) => c.hash,
        ),
      );
      if (!read.success) throw new Error(read.error.message);
      return read.data;
    };
    // The clone path's whole list, as the case above checks it.
    const all = MERGED_ORDER.map((label) => sha[label]);
    // A page above the side line, one across both merges, and two deeper in.
    for (const [limit, offset] of [
      [1, 0],
      [6, 0],
      [3, 4],
      [5, 9],
    ] as const) {
      const native = await page(limit, offset);
      expect(native).toEqual(all.slice(offset, offset + limit));
      expect(native).toEqual(await gitLog("merged", limit, offset));
    }
    expect(fellBack()).toEqual([]);
  });

  it("gives the repo view the same commits as the clone path's view", async () => {
    const native = await readRepoViewNative(sim.productionShaped, NATIVE_REMOTE, logger, "merged", {
      commitDepth: 8,
    });
    const cloned = await loadRepoView(remote, token, logger, "merged", 8);
    if (!native.success || !cloned.success) throw new Error("a view did not read");
    expect(native.data.commits).toEqual(cloned.data.commits);
    expect(native.data.commits.map((c) => c.sha)).toEqual(await gitLog("merged", 8));
    expect(fellBack()).toEqual([]);
  });
});

describe("ref forms since SI-356 give the same commit", () => {
  /** The commit the native log resolves `ref` to: the cheapest native read (one `log`). */
  const logHead = async (ref: string) => {
    const log = await getCommitLogPreferNative(
      sim.productionShaped,
      NATIVE_REMOTE,
      NO_TOKEN,
      logger,
      1,
      ref,
    );
    if (!log.success) throw new Error(`the native log at ${ref} failed: ${log.error.message}`);
    return log.data[0]?.sha;
  };

  /**
   * Every other native reader that takes a caller's ref, at a form production
   * reads as not found (so each reader's own `toArtifactsRef` is what makes it
   * work): each must land on `commit`, and read the README git has there.
   * Kept to one such form per kind of conversion: each simulator read takes
   * 50 to 150 ms.
   */
  const everyReaderAt = async (ref: string, commit: string) => {
    const [files, view, readme] = await Promise.all([
      readFilesAtBranchNative(sim.productionShaped, NATIVE_REMOTE, ["README.md"], logger, ref),
      readRepoViewNative(sim.productionShaped, NATIVE_REMOTE, logger, ref, { commitDepth: 1 }),
      getFileContent(NATIVE_REMOTE, NO_TOKEN, "README.md", logger, ref, sim.productionShaped),
    ]);
    if (!files.success || !view.success || !readme.success) {
      throw new Error(`a native read at ${ref} failed`);
    }
    const git = await viewByGit(commit, 1);
    expect(files.data.commit).toBe(commit);
    expect(files.data.files.get("README.md")).toBe(git.readme);
    expect(view.data.headSha).toBe(commit);
    expect({ ...view.data, files: [...(view.data.files ?? [])].sort() }).toMatchObject({
      files: git.files,
      readme: git.readme,
    });
    expect(readme.data).toEqual({ kind: "content", value: git.readme });
    expect(fellBack()).toEqual([]);
  };

  it("the production-shaped binding reads these forms as production does", async () => {
    // The simulator resolves `HEAD` and `refs/...` itself; production reads them
    // as not found (SI-356). The wrapper keeps to production, so the cases below
    // exercise `toArtifactsRef` rather than the simulator's leniency.
    const raw = await sim.artifacts.get(REPO);
    expect((await raw.log({ ref: "refs/heads/main", limit: 1 }))[0]?.hash).toBe(sha.c6);
    const shaped = await sim.productionShaped.get(REPO);
    try {
      expect(await shaped.log({ ref: "refs/heads/main", limit: 1 })).toEqual([]);
      expect(await shaped.log({ ref: "HEAD", limit: 1 })).toEqual([]);
      expect(await shaped.readFile({ ref: "refs/tags/v1.0", path: "README.md" })).toBeNull();
    } finally {
      (shaped as unknown as Record<symbol, () => void>)[
        (Symbol as unknown as { dispose: symbol }).dispose
      ]?.();
    }
  });

  it("the default branch: HEAD, refs/heads/main, main and its hash", async () => {
    for (const ref of ["HEAD", "refs/heads/main", "main", sha.c6 as string]) {
      expect(await logHead(ref)).toBe(sha.c6);
    }
    await everyReaderAt("HEAD", sha.c6 as string);
    // The clone path names the same commit for the full form (it cannot clone
    // `HEAD` by name or a commit hash; `main` is compared above).
    const cloned = await getCommitLog(remote, token, logger, 1, "refs/heads/main");
    expect(cloned.success && cloned.data[0]?.sha).toBe(sha.c6);
  });

  it("a branch with a slash: refs/heads/feature/login, feature/login and its hash", async () => {
    for (const ref of ["refs/heads/feature/login", "feature/login", sha.login as string]) {
      expect(await logHead(ref)).toBe(sha.login);
    }
    await everyReaderAt("refs/heads/feature/login", sha.login as string);
  });

  it("tags: refs/tags/<name> and the bare name, lightweight and annotated", async () => {
    for (const [name, commit] of [
      ["v1.0", sha.c2 as string],
      ["v2.0", sha.c3 as string],
    ] as const) {
      // The clone path's answer for the bare names is compared above.
      for (const ref of [`refs/tags/${name}`, name, commit]) {
        expect(await logHead(ref)).toBe(commit);
      }
    }
    // The annotated tag through every reader: its commit, not its tag object.
    await everyReaderAt("refs/tags/v2.0", sha.c3 as string);
  });
});

describe("disposal", () => {
  it("leaves no handle undisposed and no warning in Miniflare's log", async () => {
    // The cases above opened handles through the code under test.
    expect(sim.handles.opened).toBeGreaterThan(20);
    expect(sim.handles.disposed).toBe(sim.handles.opened);
    // The capture does see workerd's warnings...
    await sim.warnThroughWorker("artifacts-sim log canary");
    expect(sim.log().some((line) => line.includes("artifacts-sim log canary"))).toBe(true);
    // ...and none of them is the runtime's "not disposed" warning.
    expect(sim.log().filter((line) => /not disposed/i.test(line))).toEqual([]);
  });
});
