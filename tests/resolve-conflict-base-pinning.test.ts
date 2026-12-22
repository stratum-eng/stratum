/**
 * #337: a manual conflict resolution is evaluated against one clone of the
 * project and committed by `resolveConflict` from a second, later clone. Without
 * a pin those can be different revisions, so the resolution lands on top of a
 * push no evaluator saw — cleanly, because the second clone's HEAD *is* the new
 * tip — and the audit record names a parent the commit does not have.
 *
 * Exercises the real git logic (isomorphic-git over MemoryFS); only the network
 * legs are stubbed — `git.clone` builds a scripted project history with
 * deterministic oids, `git.push` records what would have been pushed. Same
 * harness shape as tests/fastpath-sha-pinning.test.ts, which covers the
 * equivalent pin on the merge path (#124).
 */
import git from "isomorphic-git";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryFS } from "../src/storage/memory-fs";
import { createLogger } from "../src/utils/logger";
import { fakeCredential } from "./helpers/fake-credential";

const state = vi.hoisted(() => ({
  build: undefined as undefined | ((fs: unknown, dir: string) => Promise<unknown>),
  pushes: [] as { url?: string; ref?: string; oid?: string }[],
  /** Reject the push the way a remote whose ref moved on does. */
  rejectPush: undefined as
    | undefined
    | "not-fast-forward"
    | "tag-exists"
    | "other"
    | "message-only"
    | "message-auth",
  /** Refuse the push with this HTTP status, the way a remote answering non-200 does. */
  httpStatus: undefined as undefined | number,
  /** The response body the refusing remote sends with `httpStatus`. */
  httpBody: "",
  /** Make staging this path fail, before any push. */
  failAddFor: undefined as undefined | string,
}));

vi.mock("isomorphic-git", async (importActual) => {
  const actual = await importActual<typeof import("isomorphic-git")>();
  const real = actual.default;
  return {
    ...actual,
    default: {
      ...real,
      add: vi.fn(async (args: Parameters<typeof real.add>[0]) => {
        if (state.failAddFor !== undefined && args.filepath === state.failAddFor) {
          throw new Error("index write failed");
        }
        return real.add(args);
      }),
      clone: vi.fn(async (args: { fs: unknown; dir: string }) => {
        if (!state.build) throw new Error("no repo builder configured for git.clone");
        await state.build(args.fs, args.dir);
      }),
      push: vi.fn(async (args: { fs: never; dir: string; url?: string; ref?: string }) => {
        if (state.httpStatus !== undefined) {
          // The library's own error for a non-200 answer (SI-371), so the auth
          // mapping is exercised on the real shape (code + data.statusCode).
          throw new actual.Errors.HttpError(state.httpStatus, "Refused", state.httpBody);
        }
        if (state.rejectPush === "other") throw new Error("remote hung up unexpectedly");
        if (state.rejectPush === "message-auth") {
          // Auth wording and status numbers with no HTTP status behind them.
          throw new Error("hook said: 401 Unauthorized, 403 Forbidden");
        }
        if (state.rejectPush === "message-only") {
          // A plain Error carrying the library's wording but none of its
          // structure — what a proxy or hook echoing git's text produces.
          throw new Error("Push rejected because it was not a simple fast-forward.");
        }
        if (state.rejectPush !== undefined) {
          // The library's own error, so the mapping is exercised on the real
          // shape (code + data.reason) rather than on a hand-rolled lookalike.
          throw new actual.Errors.PushRejectedError(state.rejectPush);
        }
        const oid = await real.resolveRef({
          fs: args.fs,
          dir: args.dir,
          ref: args.ref ?? "HEAD",
        });
        state.pushes.push({ url: args.url, ref: args.ref, oid });
        return { ok: true, error: null, refs: {} };
      }),
    },
  };
});

import { resolveConflict } from "../src/storage/git-ops";

const logger = createLogger({ component: "test" });
const AUTHOR = { name: "Stratum", email: "system@usestratum.dev" };

type AnyFS = never;

/**
 * Deterministic project history: commit 0 is the base a resolution would be
 * evaluated against, commit 1 is a push that landed afterwards and moved the
 * tip. Fixed author timestamps -> identical oids on every build, so a test can
 * precompute the shas the mocked `git.clone` will produce.
 */
async function buildHistory(fsAny: unknown, dir: string, commits: number): Promise<string[]> {
  const fs = fsAny as AnyFS;
  const oids: string[] = [];
  await git.init({ fs, dir, defaultBranch: "main" });
  const prefix = dir === "/" ? "" : dir;
  for (let i = 0; i < commits; i++) {
    const path = i === 0 ? "README.md" : `later-${i}.txt`;
    await (
      fsAny as { promises: { writeFile(p: string, d: string): Promise<void> } }
    ).promises.writeFile(`${prefix}/${path}`, `content ${i}\n`);
    await git.add({ fs, dir, filepath: path });
    oids.push(
      await git.commit({
        fs,
        dir,
        message: `c${i}`,
        author: { ...AUTHOR, timestamp: 1700000000 + i, timezoneOffset: 0 },
      }),
    );
  }
  return oids;
}

async function precomputeOids(commits: number): Promise<string[]> {
  return buildHistory(new MemoryFS().toNodeFS(), "/pre", commits);
}

describe("resolveConflict — evaluated-base pinning (#337)", () => {
  beforeEach(() => {
    state.build = undefined;
    state.pushes = [];
    state.rejectPush = undefined;
    state.httpStatus = undefined;
    state.httpBody = "";
    state.failAddFor = undefined;
  });

  const resolveManual = (expectedBaseSha?: string) =>
    resolveConflict(
      {
        projectRemote: "https://proj.example/repo.git",
        projectToken: "ptok",
        workspaceRemote: "https://ws.example/repo.git",
        workspaceToken: "wtok",
        strategy: "manual",
        branch: "main",
        manualResolutions: [{ file: "conflicted.txt", content: "resolved by hand\n" }],
        ...(expectedBaseSha !== undefined ? { expectedBaseSha } : {}),
      },
      logger,
    );

  it("commits when the project is still at the evaluated base", async () => {
    const [base] = await precomputeOids(1);
    state.build = (fs, dir) => buildHistory(fs, dir, 1);

    const result = await resolveManual(base as string);

    expect(result.success).toBe(true);
    if (!result.success) return;
    expect(state.pushes).toHaveLength(1);
    expect(state.pushes[0]).toMatchObject({ ref: "main", url: "https://proj.example/repo.git" });
    // The resolution commit, parented on the evaluated base.
    expect(state.pushes[0]?.oid).toBe(result.data.commitSha);
    expect(result.data.commitSha).not.toBe(base);
  });

  it("refuses with 409 STALE_PROJECT when a push moved the base, and pushes nothing", async () => {
    // Evaluated against commit 0; by the time resolveConflict clones, the tip is
    // commit 1. Before the pin this committed onto commit 1 and succeeded.
    const [base, newer] = await precomputeOids(2);
    state.build = (fs, dir) => buildHistory(fs, dir, 2);

    const result = await resolveManual(base as string);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("STALE_PROJECT");
    expect(result.error.statusCode).toBe(409);
    expect(result.error.message).toMatch(/re-resolve/);
    expect(state.pushes).toHaveLength(0);
    // The unevaluated commit is still the tip; nothing was layered on top of it.
    expect(newer).toBeDefined();
  });

  it("an unpinned call keeps its previous behavior (accept-* strategies pass no pin)", async () => {
    state.build = (fs, dir) => buildHistory(fs, dir, 2);

    const result = await resolveManual(undefined);

    expect(result.success).toBe(true);
    expect(state.pushes).toHaveLength(1);
  });

  it("#337: a push rejected as non-fast-forward under a pin reports STALE_PROJECT", async () => {
    // The residual race the pin cannot close by itself: the clone was at the
    // evaluated base, and the project moved between that check and the push. The
    // commit's parent is the evaluated base, so the remote refuses it — nothing
    // lands either way, but the caller's remedy is to re-resolve, not to retry a
    // "the remote is broken" 502.
    const [base] = await precomputeOids(1);
    state.build = (fs, dir) => buildHistory(fs, dir, 1);
    state.rejectPush = "not-fast-forward";

    const result = await resolveManual(base as string);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("STALE_PROJECT");
    expect(result.error.statusCode).toBe(409);
    expect(state.pushes).toHaveLength(0);
  });

  it("#337: an unpinned call still reports a rejected push as an upstream failure", async () => {
    // No pin means no claim about what the base should have been, so there is
    // nothing to tell the caller to re-resolve against.
    state.build = (fs, dir) => buildHistory(fs, dir, 1);
    state.rejectPush = "not-fast-forward";

    const result = await resolveManual(undefined);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("EXTERNAL_SERVICE_ERROR");
    expect(result.error.statusCode).toBe(502);
  });

  it("#337: wording alone does not make a failure a stale base", async () => {
    // Classification reads PushRejectedError's `code`/`data.reason`, never the
    // message: an unrelated failure that merely mentions fast-forwards (a proxy
    // or server hook echoing git's text) must not tell the caller to re-resolve
    // over something re-resolving cannot fix.
    const [base] = await precomputeOids(1);
    state.build = (fs, dir) => buildHistory(fs, dir, 1);
    state.rejectPush = "message-only";

    const result = await resolveManual(base as string);

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.code).toBe("EXTERNAL_SERVICE_ERROR");
    expect(result.error.statusCode).toBe(502);
    expect(state.pushes).toHaveLength(0);
  });

  it("#337: a rejection that is not about the base keeps its own status", async () => {
    // `tag-exists` is the PushRejectedError's other reason and says nothing
    // about the project having moved; neither does an unrelated push failure.
    const [base] = await precomputeOids(1);
    state.build = (fs, dir) => buildHistory(fs, dir, 1);

    state.rejectPush = "tag-exists";
    const tagResult = await resolveManual(base as string);
    expect(tagResult.success).toBe(false);
    if (tagResult.success) return;
    expect(tagResult.error.code).toBe("EXTERNAL_SERVICE_ERROR");

    state.rejectPush = "other";
    const otherResult = await resolveManual(base as string);
    expect(otherResult.success).toBe(false);
    if (otherResult.success) return;
    expect(otherResult.error.code).toBe("EXTERNAL_SERVICE_ERROR");
  });

  describe("SI-371: a refused credential reports AUTH_ERROR from the push's HTTP status", () => {
    it.each([401, 403])("a push refused with HTTP %i maps to AUTH_ERROR 401", async (status) => {
      // Before SI-371 the mapping read commitAndPush's fixed message ("Failed to
      // push to remote"), which never carries the status, so this was a 502.
      const [base] = await precomputeOids(1);
      state.build = (fs, dir) => buildHistory(fs, dir, 1);
      state.httpStatus = status;

      const result = await resolveManual(base as string);

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error.code).toBe("AUTH_ERROR");
      expect(result.error.statusCode).toBe(401);
      expect(state.pushes).toHaveLength(0);
    });

    it("an unpinned strategy maps a refused credential the same way", async () => {
      state.build = (fs, dir) => buildHistory(fs, dir, 1);
      state.httpStatus = 403;

      const result = await resolveConflict(
        {
          projectRemote: "https://proj.example/repo.git",
          projectToken: "ptok",
          workspaceRemote: "https://ws.example/repo.git",
          workspaceToken: "wtok",
          strategy: "accept-project",
          branch: "main",
          conflictingFiles: ["README.md"],
        },
        logger,
      );

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error.code).toBe("AUTH_ERROR");
      expect(result.error.statusCode).toBe(401);
    });

    it("never echoes the remote's response body or a credential in the message", async () => {
      const [base] = await precomputeOids(1);
      state.build = (fs, dir) => buildHistory(fs, dir, 1);
      state.httpStatus = 401;
      const leaked = fakeCredential("stratum_user_", "a".repeat(32));
      state.httpBody = `denied for ${leaked}`;

      const result = await resolveManual(base as string);

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error.code).toBe("AUTH_ERROR");
      expect(result.error.message).not.toContain(leaked);
      expect(result.error.message).not.toContain("ptok");
      expect(JSON.stringify(result.error.context ?? {})).not.toContain(leaked);
    });

    it("another HTTP failure from the remote stays an upstream 502", async () => {
      const [base] = await precomputeOids(1);
      state.build = (fs, dir) => buildHistory(fs, dir, 1);
      state.httpStatus = 500;

      const result = await resolveManual(base as string);

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error.code).toBe("EXTERNAL_SERVICE_ERROR");
      expect(result.error.statusCode).toBe(502);
    });

    it("auth wording with no HTTP 401 or 403 behind it is not an auth error", async () => {
      const [base] = await precomputeOids(1);
      state.build = (fs, dir) => buildHistory(fs, dir, 1);
      state.rejectPush = "message-auth";

      const result = await resolveManual(base as string);

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error.code).toBe("EXTERNAL_SERVICE_ERROR");
      expect(result.error.statusCode).toBe(502);
    });

    it("a staging failure for a file named like an auth error keeps its own error", async () => {
      // Fails before any push; its message carries the path, which the old
      // wording match read as "token expired".
      const [base] = await precomputeOids(1);
      state.build = (fs, dir) => buildHistory(fs, dir, 1);
      state.failAddFor = "forbidden-401.txt";

      const result = await resolveConflict(
        {
          projectRemote: "https://proj.example/repo.git",
          projectToken: "ptok",
          workspaceRemote: "https://ws.example/repo.git",
          workspaceToken: "wtok",
          strategy: "manual",
          branch: "main",
          manualResolutions: [{ file: "forbidden-401.txt", content: "x\n" }],
          expectedBaseSha: base as string,
        },
        logger,
      );

      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error.code).toBe("EXTERNAL_SERVICE_ERROR");
      expect(result.error.statusCode).toBe(502);
      expect(result.error.message).toMatch(/stage file: forbidden-401\.txt/);
      expect(state.pushes).toHaveLength(0);
    });
  });

  it("fails closed when the project tip cannot be resolved at all", async () => {
    // An empty repo: initialized, no commits, so `main` resolves to nothing.
    // "We could not tell" must not read as "it matches".
    state.build = async (fsAny, dir) => {
      await git.init({ fs: fsAny as AnyFS, dir, defaultBranch: "main" });
    };

    const result = await resolveManual("0123456789abcdef0123456789abcdef01234567");

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.statusCode).toBe(500);
    expect(result.error.message).toMatch(/verify the evaluated base/);
    expect(state.pushes).toHaveLength(0);
  });
});
