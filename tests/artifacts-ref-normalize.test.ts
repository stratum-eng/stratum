/**
 * SI-356: the Artifacts binding's `log`, `readFile` and `readTree` take a short
 * branch name or a full commit hash, and read `HEAD`, `refs/heads/<name>` and
 * `refs/tags/<name>` as not found. `toArtifactsRef` turns a caller's ref into
 * one the binding reads.
 */
import { describe, expect, it, vi } from "vitest";
import { readLiveTip } from "../src/events/repo-events";
import { readFilesAtBranchNative, toArtifactsRef } from "../src/storage/native-reads";
import type { ArtifactsListRefsResult, ArtifactsNamespace, ArtifactsRepo } from "../src/types";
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

const REMOTE = "https://acct.artifacts.cloudflare.net/git/ns/repo.git";
const sha = (c: string) => c.repeat(40);
const TAG_OBJECT = sha("a");
const TAG_COMMIT = sha("b");
const LIGHT_COMMIT = sha("c");
const MAIN = sha("d");

/** A repo whose `listRefs` serves these refs, sorted by name, as the binding does. */
function withRefs(refs: ArtifactsListRefsResult["refs"]) {
  const listRefs = vi.fn(async ({ prefix }: { prefix?: string }) => ({
    refs: refs
      .filter((ref) => ref.name.startsWith(prefix ?? ""))
      .sort((a, b) => (a.name < b.name ? -1 : 1)),
  }));
  return { listRefs } as unknown as Partial<Pick<ArtifactsRepo, "listRefs" | "info">> & {
    listRefs: typeof listRefs;
  };
}

const repo = withRefs([
  { name: "refs/heads/main", hash: MAIN },
  { name: "refs/tags/v1", hash: TAG_OBJECT, peeledHash: TAG_COMMIT },
  { name: "refs/tags/v1.1", hash: LIGHT_COMMIT },
  { name: "refs/tags/light", hash: LIGHT_COMMIT, peeledHash: null },
] as ArtifactsListRefsResult["refs"]);

describe("toArtifactsRef", () => {
  it("maps each form of ref to one the binding reads", async () => {
    expect(await toArtifactsRef(repo, "refs/heads/main")).toBe("main");
    expect(await toArtifactsRef(repo, "refs/heads/feature/x")).toBe("feature/x");
    expect(await toArtifactsRef(repo, "HEAD")).toBe("main");
    expect(await toArtifactsRef(repo, "HEAD", { defaultBranch: "trunk" })).toBe("trunk");
    expect(await toArtifactsRef(repo, MAIN)).toBe(MAIN);
    expect(await toArtifactsRef(repo, "e".repeat(64))).toBe("e".repeat(64));
    expect(await toArtifactsRef(repo, " main ")).toBe("main");
    expect(await toArtifactsRef(repo, "feature/x")).toBe("feature/x");
    // Branch names and short hashes never touch listRefs.
    expect(repo.listRefs).not.toHaveBeenCalled();
  });

  it("reads HEAD as the repository's own default branch when none is given", async () => {
    const trunk = {
      ...repo,
      info: vi.fn(async () => ({ name: "r", remote: REMOTE, defaultBranch: "trunk" })),
    };
    expect(await toArtifactsRef(trunk, "HEAD")).toBe("trunk");
    expect(await toArtifactsRef(trunk, "HEAD", { defaultBranch: "dev" })).toBe("dev");
    const qualified = {
      info: async () => ({ name: "r", remote: REMOTE, defaultBranch: "refs/heads/master" }),
    };
    expect(await toArtifactsRef(qualified, "HEAD")).toBe("master");
    const failing = {
      info: async () => {
        throw new Error("down");
      },
    };
    expect(await toArtifactsRef(failing, "HEAD")).toBe("main");
    expect(
      await toArtifactsRef(
        { info: async () => ({ name: "r", remote: REMOTE, defaultBranch: "" }) },
        "HEAD",
      ),
    ).toBe("main");
  });

  it("reads a tag to its commit: the peeled hash of an annotated tag, the target otherwise", async () => {
    expect(await toArtifactsRef(repo, "refs/tags/v1")).toBe(TAG_COMMIT);
    expect(await toArtifactsRef(repo, "refs/tags/light")).toBe(LIGHT_COMMIT);
    // "v1" is a prefix of "v1.1": only the exact name counts.
    expect(await toArtifactsRef(repo, "refs/tags/v1.1")).toBe(LIGHT_COMMIT);
    expect(repo.listRefs).toHaveBeenCalledWith({ prefix: "refs/tags/v1", limit: 100 });
  });

  it("leaves a tag it can't resolve as given, so the read reports it not found", async () => {
    expect(await toArtifactsRef(repo, "refs/tags/nope")).toBe("refs/tags/nope");
    expect(await toArtifactsRef(repo, "refs/tags/")).toBe("refs/tags/");
    const failing = {
      listRefs: vi.fn(async () => {
        throw new Error("binding down");
      }),
    } as unknown as Pick<ArtifactsRepo, "listRefs">;
    expect(await toArtifactsRef(failing, "refs/tags/v1")).toBe("refs/tags/v1");
    const missing = {} as Pick<ArtifactsRepo, "listRefs">;
    expect(await toArtifactsRef(missing, "refs/tags/v1")).toBe("refs/tags/v1");
    const odd = {
      listRefs: vi.fn(async () => ({ refs: [{ name: "refs/tags/v1", hash: "not-a-hash" }] })),
    } as unknown as Pick<ArtifactsRepo, "listRefs">;
    expect(await toArtifactsRef(odd, "refs/tags/v1")).toBe("refs/tags/v1");
    const noList = {
      listRefs: vi.fn(async () => ({})),
    } as unknown as Pick<ArtifactsRepo, "listRefs">;
    expect(await toArtifactsRef(noList, "refs/tags/v1")).toBe("refs/tags/v1");
  });
});

/** A binding whose `log` answers only for `main` and the tag's commit, as the real one does. */
function binding() {
  const log = vi.fn(async ({ ref }: { ref: string }) =>
    ref === "main" || ref === TAG_COMMIT ? [{ hash: ref === "main" ? MAIN : TAG_COMMIT }] : [],
  );
  const readFile = vi.fn(async ({ ref, path }: { ref: string; path: string }) =>
    ref === MAIN && path === "README.md" ? new Blob(["# hi"]) : null,
  );
  const stub = {
    info: async () => ({ name: "repo", remote: REMOTE, defaultBranch: "main" }),
    log,
    readFile,
    listRefs: repo.listRefs,
  };
  return { artifacts: { get: async () => stub } as unknown as ArtifactsNamespace, log, readFile };
}

describe("reads that take a caller's ref (SI-356)", () => {
  it("readLiveTip reads a fully qualified branch or a tag", async () => {
    const { artifacts } = binding();
    const env = { ARTIFACTS: artifacts };
    expect(await readLiveTip(env, REMOTE, "refs/heads/main", logger)).toBe(MAIN);
    expect(await readLiveTip(env, REMOTE, "HEAD", logger)).toBe(MAIN);
    expect(await readLiveTip(env, REMOTE, "refs/tags/v1", logger)).toBe(TAG_COMMIT);
    expect(await readLiveTip(env, REMOTE, "refs/heads/gone", logger)).toBeNull();
  });

  it("readFilesAtBranchNative reads a fully qualified branch", async () => {
    const { artifacts, log } = binding();
    const result = await readFilesAtBranchNative(
      artifacts,
      REMOTE,
      ["README.md"],
      logger,
      "refs/heads/main",
    );
    expect(result).toMatchObject({ success: true, data: { commit: MAIN } });
    if (result.success) expect(result.data.files.get("README.md")).toBe("# hi");
    expect(log).toHaveBeenCalledWith({ ref: "main", limit: 1 });
  });
});
