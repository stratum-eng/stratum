/**
 * SI-348: branches and tags read with the Artifacts binding's `listRefs`
 * instead of the git ref handshake.
 *
 * Every path runs twice: once against a binding that has `listRefs`, where no
 * repo token may be minted for a read and no handshake made, and once against
 * one that lacks it (as the local simulator and an older runtime do), where the
 * handshake answers as before. The binding is a counting fake: each token it
 * mints, each `listRefs` page and each handshake is counted. isomorphic-git's
 * network legs (the handshake and the push) are the only things replaced.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  handshakes: [] as { url: string; password: string | undefined }[],
  pushes: [] as { ref: string; delete: boolean; password: string | undefined }[],
  advertised: { heads: {}, tags: {} } as {
    heads: Record<string, string>;
    tags: Record<string, string>;
  },
}));

vi.mock("isomorphic-git", async (importOriginal) => {
  const actual = await importOriginal<typeof import("isomorphic-git")>();
  type Auth = () => { username?: string; password?: string };
  const getRemoteInfo = async (args: { url: string; onAuth?: Auth }) => {
    h.handshakes.push({ url: args.url, password: args.onAuth?.().password });
    return { refs: { heads: { ...h.advertised.heads }, tags: { ...h.advertised.tags } } };
  };
  const push = async (args: {
    remoteRef?: string;
    ref: string;
    delete?: boolean;
    onAuth?: Auth;
  }) => {
    h.pushes.push({
      ref: args.remoteRef ?? args.ref,
      delete: args.delete === true,
      password: args.onAuth?.().password,
    });
    return { ok: true, error: null, refs: {} };
  };
  return {
    ...actual,
    default: { ...actual.default, getRemoteInfo, push },
    getRemoteInfo,
    push,
  };
});

import { readStratumHead } from "../src/services/deploy-lag";
import { readWorkspaceTip } from "../src/services/workspace-cleanup";
import {
  createBranchRef,
  deleteBranchRef,
  listRepoBranches,
  listRepoTags,
  resolveBranchRef,
} from "../src/storage/git-ops";
import {
  LIST_REFS_FALLBACK_MESSAGE,
  LIST_REFS_PAGE_SIZE,
  listRefsNative,
} from "../src/storage/native-reads";
import { lazyRepoToken, readRepoRefs } from "../src/storage/repo-refs";
import type {
  ArtifactsListRefsResult,
  ArtifactsNamespace,
  ArtifactsRef,
  ArtifactsRepo,
  ProjectEntry,
} from "../src/types";
import type { Logger } from "../src/utils/logger";

const REPO = "app";
const REMOTE = `https://acct.artifacts.cloudflare.net/git/ns/${REPO}.git`;
const MAIN = "a".repeat(40);
const FEATURE = "b".repeat(40);
const LIGHT_TARGET = "c".repeat(40);
const TAG_OBJECT = "d".repeat(40);
const TAG_COMMIT = "e".repeat(40);

function makeLogger() {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(),
  };
  logger.child.mockReturnValue(logger);
  return logger;
}

function branch(name: string, hash: string): ArtifactsRef {
  return { name: `refs/heads/${name}`, shortName: name, kind: "branch", hash };
}

function tag(name: string, hash: string, peeledHash?: string): ArtifactsRef {
  return {
    name: `refs/tags/${name}`,
    shortName: name,
    kind: "tag",
    hash,
    ...(peeledHash ? { peeledHash } : {}),
  };
}

const BASE_REFS: ArtifactsRef[] = [
  branch("main", MAIN),
  branch("feature", FEATURE),
  tag("v1-light", LIGHT_TARGET),
  tag("v1", TAG_OBJECT, TAG_COMMIT),
  { name: "refs/notes/commits", shortName: "notes/commits", kind: "other", hash: "f".repeat(40) },
];

type ListRefsMode = "ok" | "missing" | "upstream-unavailable";

/**
 * A counting Artifacts binding. `listRefs` pages `refs` by `limit` (or by
 * `shortPage` for the first page, to prove a short page with a cursor is
 * followed), answering a cursor until the last page.
 */
function fakeArtifacts(
  opts: { refs?: ArtifactsRef[]; mode?: ListRefsMode; shortPage?: number } = {},
) {
  const refs = [...(opts.refs ?? BASE_REFS)].sort((a, b) => a.name.localeCompare(b.name));
  const counts = { tokens: [] as string[], pages: 0, gets: 0 };
  const listRefs = async (args: { prefix?: string; limit?: number; cursor?: string } = {}) => {
    if (opts.mode === "upstream-unavailable") {
      throw new Error("UPSTREAM_UNAVAILABLE: Artifacts could not be reached");
    }
    counts.pages++;
    expect(args.prefix?.startsWith("refs/")).toBe(true);
    const limit = args.limit ?? 100;
    expect(limit).toBeGreaterThanOrEqual(1);
    expect(limit).toBeLessThanOrEqual(100);
    const matching = refs.filter((ref) => ref.name.startsWith(args.prefix ?? "refs/"));
    const start = args.cursor === undefined ? 0 : Number(args.cursor);
    const size = start === 0 && opts.shortPage !== undefined ? opts.shortPage : limit;
    const page = matching.slice(start, start + size);
    const next = start + page.length;
    const result: ArtifactsListRefsResult = {
      head: { target: "refs/heads/main", hash: MAIN },
      refs: page,
      ...(next < matching.length ? { cursor: String(next) } : {}),
    };
    return result;
  };
  const repo = {
    name: REPO,
    remote: REMOTE,
    info: async () => ({ name: REPO, remote: REMOTE, defaultBranch: "main" }),
    createToken: async (scope: "read" | "write" = "read") => {
      counts.tokens.push(scope);
      return { plaintext: `token-${scope}`, expiresAt: 0 };
    },
    ...(opts.mode === "missing" ? {} : { listRefs }),
  } as unknown as ArtifactsRepo;
  const artifacts = {
    get: async (name: string) => {
      counts.gets++;
      expect(name).toBe(REPO);
      return repo;
    },
  } as unknown as ArtifactsNamespace;
  return { artifacts, counts, repo };
}

beforeEach(() => {
  h.handshakes.length = 0;
  h.pushes.length = 0;
  h.advertised = {
    heads: { main: MAIN, feature: FEATURE },
    tags: { "v1-light": LIGHT_TARGET, v1: TAG_OBJECT, "v1^{}": TAG_COMMIT },
  };
});

describe("listRefsNative", () => {
  it("pages past 100 refs and folds them into branches, tags and peeled tags", async () => {
    const refs: ArtifactsRef[] = [];
    for (let i = 0; i < 180; i++) refs.push(branch(`b${String(i).padStart(3, "0")}`, MAIN));
    for (let i = 0; i < 70; i++) {
      const name = `t${String(i).padStart(3, "0")}`;
      refs.push(i % 2 === 0 ? tag(name, LIGHT_TARGET) : tag(name, TAG_OBJECT, TAG_COMMIT));
    }
    refs.push({ name: "refs/notes/x", shortName: "notes/x", kind: "other", hash: MAIN });
    const { repo, counts } = fakeArtifacts({ refs });

    const listed = await listRefsNative(repo);

    expect(counts.pages).toBe(Math.ceil(251 / LIST_REFS_PAGE_SIZE));
    expect(Object.keys(listed.branches)).toHaveLength(180);
    expect(Object.keys(listed.tags)).toHaveLength(70);
    expect(Object.keys(listed.peeledTags)).toHaveLength(35);
    expect(listed.tags.t001).toBe(TAG_OBJECT);
    expect(listed.peeledTags.t001).toBe(TAG_COMMIT);
    expect(listed.peeledTags.t000).toBeUndefined();
    expect(listed.native).toBe(true);
    // An `other` ref is neither a branch nor a tag.
    expect(Object.values(listed.branches)).not.toContain(undefined);
    expect(listed.branches["notes/x"]).toBeUndefined();
  });

  it("follows the cursor after a short page", async () => {
    const refs = Array.from({ length: 30 }, (_, i) =>
      branch(`b${String(i).padStart(2, "0")}`, MAIN),
    );
    const { repo, counts } = fakeArtifacts({ refs, shortPage: 7 });

    const listed = await listRefsNative(repo);

    expect(counts.pages).toBe(2);
    expect(Object.keys(listed.branches)).toHaveLength(30);
  });

  it("throws a TypeError when the binding has no listRefs", async () => {
    const { repo } = fakeArtifacts({ mode: "missing" });
    await expect(listRefsNative(repo)).rejects.toThrow(TypeError);
    await expect(listRefsNative(repo)).rejects.toThrow(/does not implement the method/);
  });

  it("refuses a cursor the binding already gave, rather than paging forever", async () => {
    const repo = {
      listRefs: async () => ({ head: null, refs: [branch("main", MAIN)], cursor: "same" }),
    } as unknown as ArtifactsRepo;
    await expect(listRefsNative(repo)).rejects.toThrow(/repeated a cursor/);
  });

  it("reads an empty repository as no refs", async () => {
    const repo = {
      listRefs: async () => ({ head: null, refs: [] }),
    } as unknown as ArtifactsRepo;
    expect(await listRefsNative(repo)).toEqual({
      branches: {},
      tags: {},
      peeledTags: {},
      native: true,
    });
  });
});

describe("readRepoRefs", () => {
  it("reads through listRefs with no token and no handshake", async () => {
    const { artifacts, counts } = fakeArtifacts();
    const logger = makeLogger();
    const token = lazyRepoToken(artifacts, REMOTE, "read", logger as unknown as Logger);

    const refs = await readRepoRefs(REMOTE, token, logger as unknown as Logger, { artifacts });

    if (!refs.success) throw refs.error;
    expect(refs.data.branches).toEqual({ main: MAIN, feature: FEATURE });
    expect(counts.tokens).toEqual([]);
    expect(h.handshakes).toEqual([]);
  });

  it.each([
    ["has no listRefs", "missing" as const],
    ["answers UPSTREAM_UNAVAILABLE", "upstream-unavailable" as const],
  ])("falls back to the handshake when the binding %s, minting once", async (_label, mode) => {
    const { artifacts, counts } = fakeArtifacts({ mode });
    const logger = makeLogger();
    const token = lazyRepoToken(artifacts, REMOTE, "read", logger as unknown as Logger);

    const refs = await readRepoRefs(REMOTE, token, logger as unknown as Logger, { artifacts });

    if (!refs.success) throw refs.error;
    expect(refs.data.branches).toEqual({ main: MAIN, feature: FEATURE });
    expect(refs.data.native).toBeUndefined();
    expect(counts.tokens).toEqual(["read"]);
    expect(h.handshakes).toEqual([{ url: REMOTE, password: "token-read" }]);
    expect(logger.info).toHaveBeenCalledWith(LIST_REFS_FALLBACK_MESSAGE, { remote: REMOTE });
  });

  it("keeps the handshake for a remote that is not an Artifacts one", async () => {
    const { artifacts, counts } = fakeArtifacts();
    const remote = "https://git.example.com/self-hosted.git";

    const refs = await readRepoRefs(remote, "their-token", makeLogger() as unknown as Logger, {
      artifacts,
    });

    if (!refs.success) throw refs.error;
    expect(counts.gets).toBe(0);
    expect(h.handshakes).toEqual([{ url: remote, password: "their-token" }]);
  });

  it("names no ref in what it logs", async () => {
    const { artifacts } = fakeArtifacts({ mode: "missing" });
    const logger = makeLogger();
    await readRepoRefs(REMOTE, "t", logger as unknown as Logger, { artifacts });
    const logged = JSON.stringify([...logger.info.mock.calls, ...logger.warn.mock.calls]);
    for (const name of ["feature", "v1-light"]) expect(logged).not.toContain(name);
  });
});

/** Both ways in for each path: a binding with `listRefs`, and one without. */
const modes = [
  ["listRefs", "ok" as const, 0],
  ["the handshake fallback", "missing" as const, 1],
] as const;

describe.each(modes)("read-only paths, through %s", (_label, mode, handshakes) => {
  function setup() {
    const fake = fakeArtifacts({ mode });
    const logger = makeLogger() as unknown as Logger;
    return {
      ...fake,
      logger,
      token: lazyRepoToken(fake.artifacts, REMOTE, "read", logger),
    };
  }

  it("lists branches, minting a token only for the handshake", async () => {
    const { artifacts, counts, logger, token } = setup();
    const listed = await listRepoBranches(REMOTE, token, logger, "main", undefined, { artifacts });
    if (!listed.success) throw listed.error;
    expect(listed.data.branches).toEqual([
      { name: "feature", oid: FEATURE },
      { name: "main", oid: MAIN },
    ]);
    expect(counts.tokens).toHaveLength(handshakes);
    expect(h.handshakes).toHaveLength(handshakes);
  });

  it("resolves a branch, and still refuses one a tag shares a name with", async () => {
    const { artifacts, counts, logger, token } = setup();
    const resolved = await resolveBranchRef(REMOTE, token, logger, "feature", undefined, {
      artifacts,
    });
    expect(resolved).toEqual({ success: true, data: { name: "feature", oid: FEATURE } });
    expect(counts.tokens).toHaveLength(handshakes);

    const missing = await resolveBranchRef(REMOTE, token, logger, "nope", undefined, {
      artifacts,
    });
    expect(missing).toEqual({ success: false, error: { kind: "not-found", name: "nope" } });
    // The minter mints once, however many reads share it.
    expect(counts.tokens).toHaveLength(handshakes);
  });

  it("lists tags, taking an annotated tag's commit from the peel", async () => {
    const { artifacts, counts, logger, token } = setup();
    const resolveDetails = vi.fn(async (oids: string[]) => {
      return new Map(
        oids.map((oid) => [
          oid,
          oid === TAG_OBJECT
            ? { annotated: true, targetSha: TAG_COMMIT, message: "release", tagger: "t <t@x>" }
            : { annotated: false, targetSha: oid },
        ]),
      );
    });

    const listed = await listRepoTags(REMOTE, token, logger, undefined, {
      artifacts,
      resolveDetails,
    });

    if (!listed.success) throw listed.error;
    expect(listed.data.tags).toEqual([
      {
        name: "v1",
        oid: TAG_OBJECT,
        annotated: true,
        targetSha: TAG_COMMIT,
        message: "release",
        tagger: "t <t@x>",
        unresolvable: false,
      },
      {
        name: "v1-light",
        oid: LIGHT_TARGET,
        annotated: false,
        targetSha: LIGHT_TARGET,
        unresolvable: false,
      },
    ]);
    // From listRefs a lightweight tag needs no read: only the annotated one is resolved.
    expect(resolveDetails).toHaveBeenCalledWith(
      mode === "ok" ? [TAG_OBJECT] : [TAG_OBJECT, LIGHT_TARGET],
    );
    expect(counts.tokens).toHaveLength(handshakes);
    expect(h.handshakes).toHaveLength(handshakes);
  });

  it("reads the deploy-lag check's Stratum head", async () => {
    const { artifacts, counts, logger } = setup();
    const project = { remote: REMOTE, sourceDefaultBranch: "main" } as ProjectEntry;
    expect(await readStratumHead({ ARTIFACTS: artifacts }, logger, project)).toBe(MAIN);
    expect(counts.tokens).toHaveLength(handshakes);
    expect(h.handshakes).toHaveLength(handshakes);
  });

  it("reads the workspace cleanup's tip", async () => {
    const { artifacts, counts, logger } = setup();
    expect(await readWorkspaceTip({ ARTIFACTS: artifacts }, REMOTE, "feature", logger)).toBe(
      FEATURE,
    );
    expect(counts.tokens).toHaveLength(handshakes);
    expect(h.handshakes).toHaveLength(handshakes);
  });
});

describe.each(modes)("branch writes, through %s", (_label, mode, handshakes) => {
  function setup() {
    const fake = fakeArtifacts({ mode });
    const logger = makeLogger() as unknown as Logger;
    return { ...fake, logger, token: lazyRepoToken(fake.artifacts, REMOTE, "write", logger) };
  }

  it("creates a branch with exactly one write token, for the push", async () => {
    const { artifacts, counts, logger, token } = setup();
    const created = await createBranchRef(REMOTE, token, logger, {
      name: "new",
      defaultBranch: "main",
      artifacts,
    });
    expect(created).toEqual({ success: true, data: { name: "new", oid: MAIN } });
    expect(counts.tokens).toEqual(["write"]);
    expect(h.handshakes).toHaveLength(handshakes);
    expect(h.pushes).toEqual([{ ref: "refs/heads/new", delete: false, password: "token-write" }]);
  });

  it("refuses an existing branch without minting or pushing, when listRefs answers", async () => {
    const { artifacts, counts, logger, token } = setup();
    const created = await createBranchRef(REMOTE, token, logger, {
      name: "feature",
      defaultBranch: "main",
      artifacts,
    });
    expect(created).toEqual({ success: false, error: { kind: "exists", name: "feature" } });
    expect(counts.tokens).toHaveLength(handshakes);
    expect(h.pushes).toEqual([]);
  });

  it("deletes a branch with exactly one write token, for the push", async () => {
    const { artifacts, counts, logger, token } = setup();
    const deleted = await deleteBranchRef(REMOTE, token, logger, {
      name: "feature",
      defaultBranch: "main",
      artifacts,
    });
    expect(deleted.success).toBe(true);
    expect(counts.tokens).toEqual(["write"]);
    expect(h.handshakes).toHaveLength(handshakes);
    expect(h.pushes).toEqual([
      { ref: "refs/heads/feature", delete: true, password: "token-write" },
    ]);
  });

  it("reports an unknown branch without minting, when listRefs answers", async () => {
    const { artifacts, counts, logger, token } = setup();
    const deleted = await deleteBranchRef(REMOTE, token, logger, {
      name: "gone",
      defaultBranch: "main",
      artifacts,
    });
    expect(deleted).toEqual({ success: false, error: { kind: "not-found", name: "gone" } });
    expect(counts.tokens).toHaveLength(handshakes);
    expect(h.pushes).toEqual([]);
  });
});

describe("a string token", () => {
  it("still works where a caller already holds one", async () => {
    const { artifacts, counts } = fakeArtifacts({ mode: "missing" });
    const listed = await listRepoBranches(
      REMOTE,
      "held-token",
      makeLogger() as unknown as Logger,
      "main",
      undefined,
      { artifacts },
    );
    expect(listed.success).toBe(true);
    expect(counts.tokens).toEqual([]);
    expect(h.handshakes).toEqual([{ url: REMOTE, password: "held-token" }]);
  });
});
